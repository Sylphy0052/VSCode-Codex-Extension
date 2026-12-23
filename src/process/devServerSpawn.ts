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
 * 拡張ホストが後始末をせずに終わっても、サーバーを残さないための見張り（Issue #2694）。
 *
 * 拡張ホストが消えると標準入力が閉じるので、それを待ってグループごと止める。裏で動かす処理の
 * 標準入力は`/dev/null`になるため、先に3番へ写して渡す。止める操作のSIGTERMでは見張りを終わらせない。
 * サーバーは`exec`で起動するので、PID・終了コード・シグナルは直接起動したときと同じになる。
 */
const WATCHED_EXEC = `exec 3<&0
(trap "" TERM INT HUP; cat <&3; kill -KILL 0) >/dev/null 2>&1 &
exec "$@" 3<&-`;

/** コマンドと引数はシェルに解釈させず、分けたまま渡す。Windowsでは呼ばない（`/bin/sh`が無い）。 */
export function spawnDevServer(command: DevCommand, cwd: string): ChildProcess {
  return spawn('/bin/sh', ['-c', WATCHED_EXEC, 'sh', command.executable, ...command.args], {
    cwd,
    env: devServerEnv(process.env, command.port),
    // 標準入力が閉じると終わるツールがあるので、開いたまま持つ。見張りもこれで拡張ホストの終了を知る
    stdio: ['pipe', 'pipe', 'pipe'],
    // 子孫までまとめて止められるよう、独立したグループにする
    detached: true,
  });
}
