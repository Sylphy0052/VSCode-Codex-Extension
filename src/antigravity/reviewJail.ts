/**
 * Antigravityに文書を見直させるときの隔離（Issue #2636）。`agy acp`を`bwrap`の中で動かし、
 * ファイル全体を読み取り専用にする。`vscode`に依存しない。
 *
 * 利用者が承認なしの操作を許可していると、ACPの承認の要求は来ない。拒否だけでは変更を防げないため、
 * 書き込みはOSに止めさせる。`bwrap`は通信を止めないので、許可の設定がある環境ではそもそも使わない。
 */

import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';

/** 置き場の中で、会話の記録に要らないもの。書けると、隔離の外で後から実行・読み込みされうる。 */
const PROTECTED_STATE = ['bin', 'builtin', 'updater', 'mcp', 'skills'];
/** `/run`を隠しても名前解決に要る置き場。`/etc/resolv.conf`がここを指す環境がある。 */
export const RESOLVER_DIRS = ['/run/systemd/resolve', '/run/resolvconf', '/run/NetworkManager'];
const PROBE_TIMEOUT_MS = 5000;
/** 承認なしで通っても、ファイルの変更も外部の操作も起きない許可ルール。 */
const HARMLESS_RULE = /^read_file\(/u;
/** コマンドの前に承認を求める`toolPermission`の値。知らない値は、承認なしで通すものとして扱う。 */
const ASKING_PERMISSIONS: readonly unknown[] = [undefined, null, 'request-review', 'strict'];
const RULE_KINDS: readonly string[] = ['allow', 'deny', 'ask'];

export interface ReviewJail {
  readonly wrap: (file: string, args: readonly string[]) => { file: string; args: string[] };
  readonly dispose: () => void;
}

const stateDir = (home: string): string => join(home, '.gemini', 'antigravity-cli');

function fields(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 設定の1ファイルを読む。無いか空なら`{}`、形が想定と違えば例外を投げる。 */
function readSettings(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  if (text.trim() === '') return {};
  const value = fields(JSON.parse(text));
  if (value === undefined) throw new Error('設定の形が想定と違う');
  return value;
}

/** 許可ルールの入れ物から、危険なルールがあるかを見る。知らない項目や形は、あるものとして扱う。 */
function allowsChanges(container: unknown): boolean {
  if (container === undefined || container === null) return false;
  const rules = fields(container);
  if (rules === undefined) return true;
  if (Object.keys(rules).some((key) => !RULE_KINDS.includes(key))) return true;
  const allow = rules['allow'];
  if (allow === undefined) return false;
  if (!Array.isArray(allow)) return true;
  return allow.some((rule) => typeof rule !== 'string' || !HARMLESS_RULE.test(rule.trim()));
}

/**
 * 承認なしで操作を通す設定があれば、その理由を返す。設定が読めないときも理由を返す。
 * 会話を開く前と、依頼を送る直前に呼ぶ（`config`の下のルールは、開いた後に足しても効くため）。
 */
export function findPermissionGrant(home: string): string | undefined {
  const config = join(home, '.gemini', 'config');
  const unattended = (where: string): string =>
    `Antigravityの${where}に、承認なしで操作を通す設定がある`;
  try {
    const main = readSettings(join(stateDir(home), 'settings.json'));
    if (
      !ASKING_PERMISSIONS.includes(main['toolPermission']) ||
      allowsChanges(main['permissions'])
    ) {
      return unattended('settings.json');
    }
    const shared = readSettings(join(config, 'config.json'));
    const user = fields(shared['userSettings']);
    if (shared['userSettings'] !== undefined && user === undefined) {
      throw new Error('設定の形が想定と違う');
    }
    if (allowsChanges(user?.['globalPermissionGrants'])) return unattended('config.json');
    for (const name of projectFiles(join(config, 'projects'))) {
      const grants = readSettings(join(config, 'projects', name))['permissionGrants'];
      if (grants === undefined) continue;
      const inner = fields(grants);
      if (inner === undefined || allowsChanges(inner['permissionGrants'] ?? grants)) {
        return unattended('プロジェクトの設定');
      }
    }
  } catch {
    return 'Antigravityの設定を読めず、承認なしの操作が無いことを確かめられない';
  }
  return undefined;
}

function projectFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path));
}

/**
 * `bwrap`の引数。`state`と`tmp`だけ書け、設定と実行物は重ねて読み取り専用にする。
 * `/run`は空にする。読み取り専用でもソケットには接続でき、DockerやWSLの仲介役を通して
 * 隔離の外へ書けるため。
 */
export function jailArgs(state: string, tmp: string, masks: readonly string[] = []): string[] {
  const settings = join(state, 'settings.json');
  return [
    ...['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/run'],
    ...RESOLVER_DIRS.flatMap((path) => ['--ro-bind-try', path, path]),
    ...['--bind', state, state, '--ro-bind', settings, settings],
    ...PROTECTED_STATE.flatMap((name) => {
      const path = join(state, name);
      return ['--ro-bind-try', path, path];
    }),
    ...['--bind', tmp, tmp, '--setenv', 'TMPDIR', tmp],
    ...masks,
    ...['--unshare-pid', '--unshare-ipc', '--die-with-parent', '--new-session', '--'],
  ];
}

/**
 * 会話を動かす隔離を用意する。`hideMcp`は担当CLIの交代先（Issue #2428）で、受領までMCPの
 * ツールを見せないために使う。
 */
export function createReviewJail(home: string, cwd: string, hideMcp = false): ReviewJail {
  const jail = buildJail(home, cwd, hideMcp);
  // 無いものは重ねられず、隔離の中で新しく作れてしまう
  for (const name of PROTECTED_STATE) mkdirSync(join(stateDir(home), name), { recursive: true });
  return jail;
}

/** `settings.json`が無ければ`bwrap`が重ねられず、起動に失敗する。 */
function buildJail(home: string, cwd: string, hideMcp = false): ReviewJail {
  const state = realpathSync(stateDir(home));
  if (contains(state, realpathSync(cwd))) {
    throw new Error('作業フォルダーがAntigravityの記録の置き場の中にあるため、隔離できません');
  }
  const remove = (dir: string): void => {
    void rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(
      () => undefined,
    );
  };
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'agy-review-')));
  let hidden: string | undefined;
  let masks: string[] = [];
  try {
    // 空の設定は書ける`tmp`の外に置く。中から書き換えて、覆った設定を差し替えられないように
    if (hideMcp) {
      hidden = realpathSync(mkdtempSync(join(tmpdir(), 'agy-takeover-')));
      masks = mcpMasks(home, cwd, hidden);
    }
  } catch (error) {
    // 隔離を返せないので、作った一時フォルダーはここで片付ける
    remove(tmp);
    if (hidden !== undefined) remove(hidden);
    throw error;
  }
  return {
    wrap: (file, args) => ({
      file: 'bwrap',
      args: [...jailArgs(state, tmp, masks), file, ...args],
    }),
    // 終わりかけのagyが書いている間は消せないことがある。残っても一時フォルダーなので害は無い
    dispose: () => {
      remove(tmp);
      if (hidden !== undefined) remove(hidden);
    },
  };
}

/**
 * 利用者とプロジェクトのMCPの設定を、空のファイルで覆う`bwrap`の引数（Issue #2428）。
 * 無い設定は覆わない（全体が読み取り専用なので、中から作ることもできない）。
 */
export function mcpMasks(home: string, cwd: string, hidden: string): string[] {
  const empty = join(hidden, 'mcp_config.json');
  writeFileSync(empty, '');
  const config = join(home, '.gemini', 'config');
  const files = [join(config, 'mcp_config.json'), join(cwd, '.agents', 'mcp_config.json')];
  const plugins = join(config, 'plugins');
  return [
    ...files.filter((path) => existsSync(path)).flatMap((path) => ['--ro-bind', empty, path]),
    ...(existsSync(plugins) ? ['--tmpfs', plugins] : []),
  ];
}

/** 隔離の中でコマンドを1つ動かし、隔離を使えない理由があれば返す。 */
export async function findJailProblem(home: string, cwd: string): Promise<string | undefined> {
  if (process.platform !== 'linux') {
    return '書き込みを止める隔離（bwrap）を、このOSでは使えない';
  }
  if (existsSync(stateDir(home)) && !existsSync(join(stateDir(home), 'settings.json'))) {
    return 'Antigravityの設定ファイルが無い（agyを一度起動すると作られる）';
  }
  let jail: ReviewJail;
  try {
    jail = buildJail(home, cwd);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'Antigravityの記録の置き場が無い（agyを一度も使っていない）'
      : 'Antigravityの作業場所を隔離できない';
  }
  try {
    const { file, args } = jail.wrap('true', []);
    await new Promise<void>((resolve, reject) => {
      execFile(file, args, { timeout: PROBE_TIMEOUT_MS }, (error) =>
        error === null ? resolve() : reject(error),
      );
    });
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? '書き込みを止めるツール（bwrap）が見つからない'
      : '書き込みを止める隔離（bwrap）を起動できない';
  } finally {
    jail.dispose();
  }
}
