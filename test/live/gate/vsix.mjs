// 隔離したVS Codeへ、vsixを入れる。利用者のVS Codeへ入れないよう、置き場所とHOMEの両方を専用にする。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';

function serverCli() {
  if (env.SERVER_CLI) return env.SERVER_CLI;
  const root = join(homedir(), '.vscode-server/bin');
  const found = readdirSync(root).map((name) => join(root, name, 'bin/code-server'));
  const cli = found.find((path) => existsSync(path));
  if (cli === undefined) throw new Error('VS Code Serverが無い。SERVER_CLIで指定する');
  return cli;
}

/** dirは、`launch`へ渡すのと同じ、試験用のフォルダー。 */
export function installVsix(dir, vsix) {
  const clean = Object.entries(env).filter(([name]) => !/^(ELECTRON_|VSCODE_)/.test(name));
  execFileSync(
    serverCli(),
    [
      ...['--install-extension', vsix, '--force'],
      ...[`--extensions-dir=${join(dir, 'ext')}`, `--server-data-dir=${join(dir, 'server')}`],
    ],
    { env: { ...Object.fromEntries(clean), HOME: join(dir, 'home') }, stdio: 'pipe' },
  );
}

/** 結果の行に書く、vsixのsha256。 */
export const hashOf = (vsix) => createHash('sha256').update(readFileSync(vsix)).digest('hex');
