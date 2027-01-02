/**
 * Codexの囲いの中から、何を見せるか。
 *
 * 読む禁止（deny）が権限の組に1つでもあると、Codexは利用者が許したコマンドも囲いに残す。書ける場所は広がるが、
 * 通信は切れたままで、禁止した場所も読めない。許した`git push`も`gh`も必ず失敗する（0.180.0の
 * `sandbox_override_for_first_attempt`と実物で確かめた）。なので、禁止を書かずに、隠す物のほかを並べる。
 */
import { accessSync, constants, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { realOf } from '../review/paths';
import { codexHome } from './codexHistory';
import { list, record, text, type Raw } from './raw';

/** Codexが、囲いの中の物を自分で作る場所。並べると、外の物で上書きしてしまう。 */
const MADE = ['/dev', '/proc'];

/** Codexが、場所ではなく型紙として読む文字。読んでよい場所に1つでもあると、会話が始まらない。 */
const PATTERN = /[*?[\]]/;

/** 中身を見られないと決まっている失敗。ほかの失敗は、たまたま読めないだけかもしれない。 */
const CLOSED = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']);

const isIn = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);

/** 書いてある場所と、リンクをたどった先。 */
const bothOf = (path: string): string[] => [...new Set([path, realOf(path)])];

const isOpen = (path: string): boolean =>
  [constants.R_OK, constants.X_OK].some((way) => {
    try {
      accessSync(path, way);
      return true;
    } catch {
      return false;
    }
  });

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch (error) {
    if (CLOSED.has(text((error as NodeJS.ErrnoException).code))) return [];
    throw error;
  }
}

/**
 * 隠す物のほかの、読んでよい場所。隠す物の親だけを開いて、その中身を1つずつ並べる。
 * 後からできた物と、名前に`*?[]`がある物は並ばないので、囲いの中からは無いように見える。
 */
export function readable(hidden: readonly string[]): string[] {
  const all = [...new Set(hidden.flatMap(bothOf))];
  const isHidden = (path: string): boolean => all.some((each) => isIn(path, each));
  const isAbove = (path: string): boolean => all.some((each) => isIn(each, path));
  const open = (folder: string): string[] => {
    // 中身の一覧を読めない親（/homeなど）でも、隠す物へ続く道は開く
    const ways = all
      .filter((each) => each !== folder && isIn(each, folder))
      .map((each) => each.slice(folder.length).split(sep).filter(Boolean)[0] ?? '');
    return [...new Set([...namesIn(folder), ...ways])].flatMap((name) => {
      const path = join(folder, name);
      const real = realOf(path);
      if (MADE.includes(path) || isHidden(path) || isHidden(real)) return [];
      if (isAbove(path)) return open(path);
      // 隠す物の親へのリンクは、並べると中身が全部見える
      return isAbove(real) || PATTERN.test(path) || !isOpen(path) ? [] : [path];
    });
  };
  return open(sep);
}

/**
 * 「確認を省く」の囲いの、ファイルの範囲。作業場所と一時フォルダーだけに書ける。
 * 書ける場所の中に隠す物があると、並べないだけでは隠せないので、読む禁止で隠す。Linuxのほかは、並べる形を確かめていない。
 */
export function sightOf(
  cwd: string,
  hidden: readonly string[],
  platform: string = process.platform,
): { filesystem: Raw; isSealed: boolean } {
  const own = [cwd, tmpdir(), '/tmp'].flatMap(bothOf);
  const isSealed =
    platform !== 'linux' ||
    hidden.flatMap(bothOf).some((path) => own.some((folder) => isIn(path, folder)));
  const shown = isSealed ? [':root'] : [':minimal', ...readable(hidden)];
  return {
    isSealed,
    filesystem: {
      ...Object.fromEntries(shown.map((path) => [path, 'read'])),
      ...{ ':tmpdir': 'write', ':slash_tmp': 'write', [cwd]: 'write' },
      ...(isSealed ? Object.fromEntries(hidden.map((path) => [path, 'deny'])) : {}),
    },
  };
}

/** ルールの置き場所を持たない、設定の層。 */
const WITHOUT_RULES = new Set([
  'packagedDefaults',
  'mdm',
  'enterpriseManaged',
  'sessionFlags',
  'legacyManagedConfigTomlFromMdm',
]);

/**
 * 許可ルール（`.rules`）を置ける場所。Codexは、設定の層ごとの`rules`フォルダーを読む。
 * layers: `config/read`が返した層。知らない形が混ざっていれば、場所が分からないのでundefined。
 */
export function ruleFolders(layers: unknown, cwd: string): string[] | undefined {
  if (!Array.isArray(layers)) return undefined;
  const folders = [codexHome(), join(cwd, '.codex')];
  for (const { name } of list(layers)) {
    const { type, file, dotCodexFolder } = record(name);
    if (WITHOUT_RULES.has(text(type))) continue;
    const folder = text(dotCodexFolder) || dirname(text(file));
    if (folder === '.') return undefined;
    folders.push(folder);
  }
  return [...new Set(folders)].map((folder) => join(folder, 'rules'));
}

/**
 * 許可ルールがあるか。ルールで許したコマンドは、読む禁止が1つも無ければ、聞かれずに囲いを抜ける。
 * ルールの中身は読み解かず、あれば抜けうるとみなす。会話の途中でも増えるので、使うたびに見る。
 */
export const hasRules = (folders: readonly string[] | undefined): boolean =>
  folders === undefined ||
  folders.some((folder) => {
    try {
      return readdirSync(folder).some((name) => name.endsWith('.rules'));
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      return code !== 'ENOENT' && code !== 'ENOTDIR';
    }
  });
