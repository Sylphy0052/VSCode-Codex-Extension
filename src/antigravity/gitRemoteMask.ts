import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { reasonOf } from '../localInference/errorText';

/**
 * ローカルの会話で、Gitのリモートをagyから見えなくする写し（Issue #2762）。`vscode`に依存しない。
 *
 * agyは作業フォルダーと追加したリポジトリの`.git/config`を読み、リモートのホストの443番へ、
 * 会話の作成時とターンの終わり頃につなごうとする。ローカルの会話は推論先以外への接続を1回でも
 * 見つけると止まるため、そのままではリモートのあるリポジトリで使えない。止める条件は変えずに、
 * リモートの節を除いた写しで設定を覆い、つなごうとさせない。覆うのは`rootJail.ts`の`bwrap`。
 *
 * 会話中に隔離の外で`git config`などが設定を書き換えると、覆いは外れる。agyがリモートを読むのは
 * 会話を開くときだけなので（1.6.3で確かめた）、その会話が止まることはない。
 */

const GIT_TIMEOUT_MS = 5000;
/** `git config --get-regexp`が、1件も見つからないときに返す終了コード。 */
const NOT_FOUND_EXIT_CODE = 1;

/** `source`（写し）で`target`（リポジトリの設定）を覆う。どちらも絶対パス。 */
export interface GitMask {
  source: string;
  target: string;
}

export interface GitRemoteMasks {
  masks: readonly GitMask[];
  /** 調べられなかったか、写しを作れなかったリポジトリの理由。会話は始められる。 */
  problems: readonly string[];
}

function git(args: readonly string[]): Promise<string> {
  // 拡張機能がgitのhookなどから起動されていても、渡したフォルダーのリポジトリだけを見る
  const inherited = Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'));
  const env = { ...Object.fromEntries(inherited), LC_ALL: 'C' };
  return new Promise((resolve, reject) => {
    execFile('git', args, { env, timeout: GIT_TIMEOUT_MS }, (error, stdout) => {
      if (error === null) resolve(stdout);
      else reject(error);
    });
  });
}

/**
 * フォルダーのリポジトリの設定ファイル。Gitのリポジトリでなければ`undefined`。worktreeは
 * 元のリポジトリの設定、サブモジュールは`.git/modules/`の中の設定になる。
 */
async function findConfig(directory: string): Promise<string | undefined> {
  let commonDir: string;
  try {
    commonDir = await git([
      '-C',
      directory,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ]);
  } catch (error) {
    if (reasonOf(error).includes('not a git repository')) return undefined;
    throw error;
  }
  return realpath(join(commonDir.replace(/\n$/, ''), 'config'));
}

/** 設定にあるリモートの節の名前（例: `remote.origin`）。 */
async function remoteSections(config: string): Promise<string[]> {
  let listed: string;
  try {
    listed = await git([
      ...['config', '--file', config, '--no-includes', '-z', '--name-only'],
      ...['--get-regexp', '^remote\\..*\\.'],
    ]);
  } catch (error) {
    if ((error as { code?: unknown }).code === NOT_FOUND_EXIT_CODE) return [];
    throw error;
  }
  const keys = listed.split('\0').filter((key) => key !== '');
  return [...new Set(keys.map((key) => key.slice(0, key.lastIndexOf('.'))))];
}

/** 設定の写しからリモートの節を除く。リモートが無ければ写しを作らず`undefined`。 */
async function writeMask(target: string, source: string): Promise<GitMask | undefined> {
  if ((await remoteSections(target)).length === 0) return undefined;
  await copyFile(target, source);
  await chmod(source, 0o600);
  for (const section of await remoteSections(source)) {
    await git(['config', '--file', source, '--remove-section', section]);
  }
  if ((await remoteSections(source)).length > 0) throw new Error('リモートの設定を除けません');
  return { source, target };
}

/**
 * リモートのあるリポジトリごとに、リモートの節を除いた設定の写しを`directory`へ作り直す。
 * `directory`は会話の隔離HOMEの中の専用の場所で、前の写しは消す。
 */
export async function maskGitRemotes(
  repositories: readonly string[],
  directory: string,
): Promise<GitRemoteMasks> {
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const masks: GitMask[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const repository of repositories) {
    try {
      const target = await findConfig(repository);
      if (target === undefined || seen.has(target)) continue;
      seen.add(target);
      const mask = await writeMask(target, join(directory, String(seen.size)));
      if (mask !== undefined) masks.push(mask);
    } catch (error) {
      problems.push(`${repository}のGitのリモートを隠せませんでした（${reasonOf(error)}）`);
    }
  }
  return { masks, problems };
}
