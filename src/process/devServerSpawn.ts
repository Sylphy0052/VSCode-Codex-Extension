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

/** シェルを通さず、引数を分けて起動する。 */
export function spawnDevServer(command: DevCommand, cwd: string): ChildProcess {
  return spawn(command.executable, [...command.args], {
    cwd,
    env: devServerEnv(process.env, command.port),
    // 標準入力が閉じると終わるツールがあるので、開いたまま持つ
    stdio: ['pipe', 'pipe', 'pipe'],
    // 子孫までまとめて止められるよう、独立したグループにする
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
}
