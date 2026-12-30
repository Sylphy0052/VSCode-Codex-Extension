/** Gitを1回だけ動かす。 */
import { execFile } from 'node:child_process';
import { devNull } from 'node:os';
import { env as hostEnv } from 'node:process';
import { findCommand } from './adapters/command';

const LIMIT_MS = 10_000;
const MAX_OUTPUT = 64 * 1024 * 1024;

/** Gitで管理していないか、Gitが無い。 */
export class NoGitError extends Error {}

interface GitOptions {
  /** 足す環境変数。 */
  vars?: Record<string, string>;
  /** 標準入力に渡す文。 */
  input?: string;
}

/** 出力を返す。Gitが断ったら、その理由を投げる。 */
export function git(cwd: string, args: string[], options: GitOptions = {}): Promise<Buffer> {
  // 名前だけで呼ぶと、Windowsではフォルダーの中の同じ名前の物が動くことがある
  const command = findCommand('git');
  if (command === undefined) return Promise.reject(new NoGitError('Gitが入っていない'));
  // 拡張機能を起動した所の設定で、別のリポジトリを見ない
  const clean = Object.fromEntries(
    Object.entries(hostEnv).filter(([key]) => !key.startsWith('GIT_')),
  );
  const env = { ...clean, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', ...options.vars };
  // 見張りとフックは、repoの設定で決めたコマンドを動かす。索引や参照を書いただけで動かさない
  const safe = ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`, ...args];
  const limits = { timeout: LIMIT_MS, maxBuffer: MAX_OUTPUT };
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, stdout: Buffer, stderr: Buffer): void => {
      const said = stderr.toString('utf8');
      if (error === null) resolve(stdout);
      // 壊れたworktreeは「not a git repository: <場所>」と言う。これは読めない側に入れる
      else if (said.includes('not a git repository (or any')) {
        reject(new NoGitError('Gitで管理していないフォルダー'));
      } else if ('killed' in error && error.killed === true) {
        reject(new Error('Gitが時間内に終わらない'));
      } else reject(new Error(said.trim().split('\n')[0] || error.message));
    };
    const child = execFile(command, safe, { cwd, env, ...limits, encoding: 'buffer' }, done);
    child.stdin?.on('error', () => undefined); // 読まずに終わったGitへの書き込み
    child.stdin?.end(options.input ?? '');
  });
}
