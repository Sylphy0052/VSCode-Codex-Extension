import { spawn, type ChildProcess } from 'node:child_process';
import type { DevCommand } from './devServerCommand';

/** VS Codeが拡張ホストに付けた変数を外す。残すと、サーバーから起動したツールの動きが変わる。 */
export function devServerEnv(
  base: Readonly<Record<string, string | undefined>>,
  port: number,
): Record<string, string | undefined> {
  const kept = Object.entries(base).filter(([key]) => !/^(?:ELECTRON_|VSCODE_)/u.test(key));
  return { ...Object.fromEntries(kept), PORT: String(port) };
}

/**
 * 拡張ホストが消えて標準入力が閉じたら、サーバーのグループを止める。全プロセスへSIGTERMが届いても、
 * 拡張ホストが消えるまで残る。
 */
const WATCH = 'trap "" TERM INT HUP; read -r _ || kill -s KILL -- "-$1"';

/**
 * 拡張ホストが後始末をせずに終わっても、サーバーを残さないための見張り（Issue #2694）。
 *
 * サーバーをシェル経由で起動すると、環境変数の一部が消え、標準入力も取り合うので、別に起動する。
 */
function watchHost(server: ChildProcess): void {
  if (server.pid === undefined) return;
  const watcher = spawn('/bin/sh', ['-c', WATCH, 'sh', String(server.pid)], {
    cwd: '/',
    env: {},
    stdio: ['pipe', 'ignore', 'ignore'],
    detached: true,
  });
  // 見張りを起動できなくても、サーバーは使える
  watcher.on('error', () => undefined);
  watcher.stdin.on('error', () => undefined);
  // 番号が別のグループに使い回される前に終わらせる
  server.once('exit', () => watcher.kill('SIGKILL'));
}

/** シェルを通さず、引数を分けて起動する。Windowsでは呼ばない（見張りの`/bin/sh`が無い）。 */
export function spawnDevServer(command: DevCommand, cwd: string): ChildProcess {
  const server = spawn(command.executable, [...command.args], {
    cwd,
    env: devServerEnv(process.env, command.port),
    // 標準入力が閉じると終わるツールがあるので、開いたまま持つ
    stdio: ['pipe', 'pipe', 'pipe'],
    // 子孫までまとめて止められるよう、独立したグループにする
    detached: true,
  });
  watchHost(server);
  return server;
}
