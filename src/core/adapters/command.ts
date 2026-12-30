import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { env as hostEnv } from 'node:process';

/** PATHの次に探す場所。VS Codeから起動すると、シェルの設定で足したPATHが無いことがある。 */
const EXTRA = ['.local/bin', '.claude/local', '.npm-global/bin', '.bun/bin'];

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 使えないときに画面へ出す理由。 */
export function missingReason(command: string): string | undefined {
  return findCommand(command) === undefined
    ? `${command} が見つからない。導入するか、設定で場所を指定する`
    : undefined;
}

/** CLIの実行ファイルの場所。見つからなければundefined。 */
export function findCommand(command: string): string | undefined {
  if (isAbsolute(command)) return isExecutable(command) ? command : undefined;
  const folders = [
    ...(hostEnv['PATH'] ?? '').split(delimiter).filter((f) => f !== ''),
    ...EXTRA.map((f) => join(homedir(), f)),
  ];
  const names = process.platform === 'win32' ? [`${command}.exe`, `${command}.cmd`] : [command];
  for (const folder of folders) {
    for (const name of names) {
      if (isExecutable(join(folder, name))) return join(folder, name);
    }
  }
  return undefined;
}

/** Claude Codeの中から起動したVS Codeでも、入れ子とみなされないようにする。 */
export function claudeEnv(): NodeJS.ProcessEnv {
  const entries = Object.entries(hostEnv).filter(
    ([name]) => name !== 'CLAUDECODE' && name !== 'CLAUDE_CODE_ENTRYPOINT',
  );
  return Object.fromEntries(entries);
}
