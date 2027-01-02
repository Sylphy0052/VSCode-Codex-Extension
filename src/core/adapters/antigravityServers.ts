/**
 * Antigravityが自分で起動する、利用者のMCPサーバーの登録を読む。書き換えない。
 *
 * agyは、会話を開く側が渡したサーバーと登録を、同じ名前でも別の物として両方起動し、登録に書いた道具の制限は、渡した側には
 * 効かない。会話ごとに登録を止める手段は無い。`disabled`と書いた登録も起動することがある（どれも1.6.7で確かめた）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isMissing } from '../files';
import { isRecord, list, record, text, type Raw } from './raw';

/** 作業場所に置く設定のフォルダー。どれも読まれる。 */
const DOT_FOLDERS = ['.agents', '.agent', '_agents', '_agent'];

/** 登録を確かめられなかった。pathは、読めなかったファイルかフォルダー。 */
export class UnreadableServers extends Error {
  constructor(readonly path: string) {
    super(`読めない: ${path}`);
  }
}

const isNone = (error: unknown): boolean =>
  isMissing(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR';

/** 無いか、中身が空なら、空の組。中身を、失敗の文に載せない（認証情報を書く欄がある）。 */
function readSettings(path: string): Raw {
  try {
    const written = readFileSync(path, 'utf8').trim();
    const value: unknown = written === '' ? {} : JSON.parse(written);
    if (isRecord(value)) return value;
  } catch (error) {
    if (isNone(error)) return {};
  }
  throw new UnreadableServers(path);
}
function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch (error) {
    if (isNone(error)) return [];
    throw new UnreadableServers(folder);
  }
}

/** Gitの根元か。worktreeでは`.git`がファイルになる。中身の無い`.git`フォルダーは、リポジトリではない。 */
function isRepository(folder: string): boolean {
  const git = join(folder, '.git');
  return (
    existsSync(join(git, 'HEAD')) || statSync(git, { throwIfNoEntry: false })?.isFile() === true
  );
}

/** 作業場所から、リポジトリの根元までのフォルダー。リポジトリの外なら、作業場所だけ。 */
function foldersOf(cwd: string): string[] {
  const folders = [cwd];
  for (let dir = cwd; !isRepository(dir); folders.push(dir)) {
    const parent = dirname(dir);
    if (parent === dir) return [cwd];
    dir = parent;
  }
  return folders;
}

/** agyが、この作業場所の会話で起動する登録の名前。確かめられなければ投げる。 */
export function registeredServers(cwd: string, home = homedir()): ReadonlySet<string> {
  const own = join(home, '.gemini', 'config');
  const folders = foldersOf(cwd);
  const roots = [own, ...folders.flatMap((at) => DOT_FOLDERS.map((name) => join(at, name)))];
  const plugins = record(readSettings(join(own, 'config.json'))['plugins']);
  const names = new Set<string>();
  const add = (folder: string): void => {
    const path = join(folder, 'mcp_config.json');
    const servers = readSettings(path)['mcpServers'] ?? {};
    if (!isRecord(servers)) throw new UnreadableServers(path);
    for (const name of Object.keys(servers)) names.add(name);
  };
  /** 切ってあるプラグインは、読まれない。 */
  const addPlugins = (folder: string): void => {
    for (const name of namesIn(folder)) {
      if (record(plugins[name])['enabled'] !== false) add(join(folder, name));
    }
  };
  const seen = new Set<string>();
  /** プラグインの置き場所の一覧。絞り込みの指定は見ず、置いてある物の全部を登録とみなす。 */
  const addListed = (path: string): void => {
    if (seen.has(path)) return;
    seen.add(path);
    const { entries, inherits } = readSettings(path);
    // 相対の場所は、置いたフォルダーから探し、無ければ、リポジトリの根元から探す
    const placesOf = (given: string): string[] => {
      if (given === '') return [];
      if (given.startsWith('~/')) return [join(home, given.slice(2))];
      if (isAbsolute(given)) return [given];
      return [dirname(dirname(path)), folders.at(-1) ?? cwd].map((base) => join(base, given));
    };
    for (const each of list(entries)) placesOf(text(each['path'])).forEach(addPlugins);
    for (const each of list(inherits)) placesOf(text(each['path'])).forEach(addListed);
  };
  for (const root of roots) {
    add(root);
    addPlugins(join(root, 'plugins'));
    addListed(join(root, 'plugins.json'));
  }
  return names;
}
