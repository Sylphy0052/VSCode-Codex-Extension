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
 * 1行目でサーバーのグループを受け取り、拡張ホストが消えて標準入力が閉じたら止める。
 * 全プロセスへSIGTERMが届いても、拡張ホストが消えるまで残る。
 */
const WATCH = `trap "" TERM INT HUP
read -r group && { read -r _ || kill -s KILL -- "-$group"; }`;

/**
 * 拡張ホストが後始末をせずに終わっても、サーバーを残さないための見張り（Issue #2694）。
 *
 * サーバーをシェル経由で起動すると、環境変数の一部が消え、標準入力も取り合うので、別に起動する。
 */
function startWatcher(): ChildProcess {
  // ファイル記述子が足りないと`stdin`が無いので、`ChildProcess`として扱う
  const watcher: ChildProcess = spawn('/bin/sh', ['-c', WATCH], {
    cwd: '/',
    env: {},
    stdio: ['pipe', 'ignore', 'ignore'],
    detached: true,
  });
  // 見張りを起動できなくても、サーバーは使える
  watcher.on('error', () => undefined);
  watcher.stdin?.on('error', () => undefined);
  return watcher;
}

/** シェルを通さず、引数を分けて起動する。 */
function startServer(command: DevCommand, cwd: string): ChildProcess {
  return spawn(command.executable, [...command.args], {
    cwd,
    env: devServerEnv(process.env, command.port),
    // 標準入力が閉じると終わるツールがあるので、開いたまま持つ
    stdio: ['pipe', 'pipe', 'pipe'],
    // 子孫までまとめて止められるよう、独立したグループにする
    detached: true,
  });
}

/** 開発サーバーを見張りと一緒に起動する。Windowsでは呼ばない（見張りの`/bin/sh`が無い）。 */
export function spawnDevServer(command: DevCommand, cwd: string): ChildProcess {
  // サーバーだけが動いている時間を短くするため、先に起動する
  const watcher = startWatcher();
  let server: ChildProcess | undefined;
  try {
    server = startServer(command, cwd);
  } finally {
    if (server?.pid === undefined) watcher.kill('SIGKILL');
  }
  if (server.pid === undefined) return server;
  watcher.stdin?.write(`${String(server.pid)}\n`);
  // 番号が別のグループに使い回される前に終わらせる
  server.once('exit', () => watcher.kill('SIGKILL'));
  return server;
}
