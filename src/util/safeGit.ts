import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import type {
  GitCommandOptions,
  GitCommandResult,
  GitCommandRunner,
} from '../orchestrator/worktree';

/**
 * 画面の表示などのために裏で走らせるgitの先頭へ付ける設定。信頼できないrepoの`.git/config`にある
 * `core.fsmonitor`（任意のコマンド）や`core.hooksPath`で、状態を読むだけのgitが
 * コマンドを走らせないようにする。
 */
export const SAFE_GIT_CONFIG_ARGS: readonly string[] = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  // git diffはGIT_OPTIONAL_LOCKS=0でも内容が同じファイルのstat情報を書き戻すことがある。
  '-c',
  'diff.autoRefreshIndex=false',
  // 署名の確認は`gpg.program`（任意のコマンド）を動かす。
  '-c',
  'log.showSignature=false',
];

/**
 * 足りないオブジェクトをリモートへ取りに行かせない。取得に使うコマンドも、repoの設定で
 * 差し替えられるため。`GIT_NO_LAZY_FETCH`を知らない版のgitでも、空の`GIT_ALLOW_PROTOCOL`が
 * すべての通信方法を断る。
 */
const NO_FETCH_ENV = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' } as const;

/** 通信を断ってよい、読むだけのサブコマンド。利用者が確認してから動かす操作は含めない。 */
const READ_COMMANDS: ReadonlySet<string> = new Set([
  'check-ignore',
  'check-ref-format',
  'diff',
  'for-each-ref',
  'log',
  'ls-files',
  'merge-base',
  'rev-parse',
  'status',
  'symbolic-ref',
]);

/** 利用者か管理者が書いた設定とみなす出所。`local`と`worktree`はrepoの中にあるので含めない。 */
const TRUSTED_SCOPES: ReadonlySet<string> = new Set(['system', 'global', 'command']);
/** 打ち消すときの値。空のコマンドは「変換しない」になる。 */
const FILTER_DEFAULTS = { clean: '', process: '', required: 'false' } as const;
type FilterKey = keyof typeof FILTER_DEFAULTS;
const GITLINK_PREFIX = '160000 ';
/** 大きなrepoの`ls-files --stage`（1件100バイト強）も受け取れる大きさ。 */
const INDEX_MAX_BUFFER_BYTES = 256 * 1024 * 1024;

/** 設定を確かめるためのgit。どのコマンドの失敗も例外にする。 */
interface Inspector {
  (args: readonly string[], cwd: string, env: GitCommandOptions['env']): Promise<string>;
}

function createInspector(git: GitCommandRunner, options: GitCommandOptions | undefined): Inspector {
  return async (args, cwd, env) => {
    const result = await git.run([...SAFE_GIT_CONFIG_ARGS, ...args], cwd, {
      ...options,
      env: { ...env, ...NO_FETCH_ENV },
      maxBufferBytes: INDEX_MAX_BUFFER_BYTES,
    });
    if (result.code !== 0) {
      throw new Error(`gitの設定を確かめられません: ${result.stderr.trim()}`);
    }
    return result.stdout;
  };
}

/** repo側の設定が定義する`filter.*`を、repoの外の設定の値（無ければ変換なし）へ戻す上書き。 */
function filterOverrides(listing: string): Map<string, string> {
  const trusted = new Map<string, string>();
  const untrusted = new Map<string, string>();
  // `--null --show-scope`の1件は`出所\0キー\n値\0`。値の無いキーには改行も付かない
  const parts = listing.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const entry = parts[i + 1]!;
    const newline = entry.indexOf('\n');
    const key = newline < 0 ? entry : entry.slice(0, newline);
    if (TRUSTED_SCOPES.has(parts[i]!)) {
      trusted.set(key, newline < 0 ? 'true' : entry.slice(newline + 1));
      continue;
    }
    // 全体設定の`git-lfs clean`が、repoの設定から拡張のコマンドを読んで動かす。1件ずつは打ち消せない
    if (key.startsWith('lfs.extension.')) {
      throw new Error('リポジトリの設定にGit LFSの拡張があるため、状態を読みません');
    }
    const name = /^filter\..*\.(clean|process|required)$/u.exec(key)?.[1];
    if (name !== undefined) untrusted.set(key, FILTER_DEFAULTS[name as FilterKey]);
  }
  // 上書きはrepo側が定義したキーだけにする。`process`は空でも定義があると、gitが`clean`を使わなくなる
  return new Map([...untrusted].map(([key, fallback]) => [key, trusted.get(key) ?? fallback]));
}

/** 取り出してあり、gitが中の状態まで見に行くサブモジュールの場所。 */
async function populatedSubmodules(
  inspect: Inspector,
  cwd: string,
  env: GitCommandOptions['env'],
): Promise<string[]> {
  const index = await inspect(['ls-files', '--stage', '-z', '--full-name', '--', ':/'], cwd, {
    ...env,
    GIT_LITERAL_PATHSPECS: undefined,
  });
  const links = index.split('\0').filter((entry) => entry.startsWith(GITLINK_PREFIX));
  if (links.length === 0) return [];
  const top = (await inspect(['rev-parse', '--show-toplevel'], cwd, env)).replace(/\n$/u, '');
  const found = new Set<string>();
  for (const link of links) {
    const dir = path.resolve(top, link.slice(link.indexOf('\t') + 1));
    try {
      await fsPromises.lstat(path.join(dir, '.git'));
      found.add(await fsPromises.realpath(dir));
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // 取り出していないサブモジュール。gitも中を見ない
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }
  return [...found];
}

async function collectOverrides(
  inspect: Inspector,
  cwd: string,
  env: GitCommandOptions['env'],
  seen: Set<string>,
): Promise<Map<string, string>> {
  const [listing, submodules] = await Promise.all([
    inspect(['config', '--null', '--show-scope', '--list'], cwd, env),
    populatedSubmodules(inspect, cwd, env),
  ]);
  const overrides = filterOverrides(listing);
  for (const dir of submodules) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const submoduleEnv = {
      ...env,
      GIT_DIR: '.git',
      GIT_WORK_TREE: '.',
      GIT_COMMON_DIR: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_OBJECT_DIRECTORY: undefined,
    };
    for (const [key, value] of await collectOverrides(inspect, dir, submoduleEnv, seen)) {
      overrides.set(key, value);
    }
  }
  return overrides;
}

/**
 * 上書きをgitの引数と環境変数にする。`-c`は最初の`=`で区切るため、名前に`=`を含むキーを
 * 指定できない。`--config-env`は最後の`=`で区切り、これを知らない版のgitは何もせずに失敗する。
 */
function overrideArgs(overrides: ReadonlyMap<string, string>): {
  args: string[];
  env: Record<string, string>;
} {
  const entries = [...overrides].map(([key, value], i) => ({
    key,
    value,
    variable: `AGENT_SAFE_GIT_${i}`,
  }));
  return {
    args: entries.map(({ key, variable }) => `--config-env=${key}=${variable}`),
    env: Object.fromEntries(entries.map(({ variable, value }) => [variable, value])),
  };
}

/** `-c 名前=値`を読み飛ばした、サブコマンドの位置。 */
function subcommandIndex(args: readonly string[]): number {
  let index = 0;
  while (args[index] === '-c') index += 2;
  return index;
}

/**
 * 全呼び出しの引数の先頭へ{@link SAFE_GIT_CONFIG_ARGS}を付けたrunnerを返す。
 *
 * 読むだけのサブコマンドには通信もさせない。`status`と`diff`は、repo側（サブモジュールを含む）の
 * 設定にある変換・比較のコマンドも動かさない。設定を確かめられなければ、読まずに失敗を返す。
 * `add`や`switch`の変換は打ち消さない。暗号化などを通さない内容がコミットされうるため。
 */
export function withSafeGitConfig(git: GitCommandRunner): GitCommandRunner {
  return {
    run: async (args, cwd, options): Promise<GitCommandResult> => {
      const at = subcommandIndex(args);
      const subcommand = args[at] ?? '';
      if (subcommand.startsWith('-')) {
        // サブコマンドを見分けられないまま動かすと、読み取りの対策が黙って外れる
        return { code: 128, stdout: '', stderr: `対応していないgitの引数です: ${subcommand}` };
      }
      if (!READ_COMMANDS.has(subcommand)) {
        return git.run([...SAFE_GIT_CONFIG_ARGS, ...args], cwd, options);
      }
      const env = { ...options?.env, ...NO_FETCH_ENV };
      // 作業ツリーのファイルを読むため、変換のコマンドを動かしうるのはこの2つ
      if (subcommand !== 'diff' && subcommand !== 'status') {
        return git.run([...SAFE_GIT_CONFIG_ARGS, ...args], cwd, { ...options, env });
      }
      let overrides: Map<string, string>;
      try {
        overrides = await collectOverrides(
          createInspector(git, options),
          cwd,
          options?.env,
          new Set(),
        );
      } catch (error) {
        const stderr = error instanceof Error ? error.message : String(error);
        return { code: 128, stdout: '', stderr };
      }
      const extra = overrideArgs(overrides);
      // サブモジュールの差分を本文で出す設定だと、その中で動くgit diffへは--no-ext-diffが届かない
      const diffArgs =
        subcommand === 'diff' ? ['--no-ext-diff', '--no-textconv', '--submodule=short'] : [];
      return git.run(
        [
          ...SAFE_GIT_CONFIG_ARGS,
          ...extra.args,
          ...args.slice(0, at + 1),
          ...diffArgs,
          ...args.slice(at + 1),
        ],
        cwd,
        { ...options, env: { ...env, ...extra.env } },
      );
    },
  };
}
