/** CLIに印を付けて起動し、親が先に消えた物も、どのCLIが起動したかを後から分かるようにする。 */
import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** CLIに付ける環境変数。CLIが起動した物にも伝わる。利用者がCodexの設定で環境変数を絞っていると、伝わらない。 */
const MARK = 'AGENT_EXTENSION_CLI_MARK';
/** 起動したCLIの番号と、付けた印。 */
const marks = new Map<number, string>();

export function spawnCli(
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
): ChildProcessWithoutNullStreams {
  const mark = randomUUID();
  const env = { ...(options.env ?? process.env), [MARK]: mark };
  const child = spawn(command, args, { ...options, env });
  if (child.pid !== undefined) marks.set(child.pid, mark);
  return child;
}

/** そのCLIに付けた印。番号は使い回されるので、CLIを手放す時に読む。 */
export const markOf = (cli: number): string | undefined => marks.get(cli);

/** 印が付いた物を、pidsから選ぶ。印を読めなければundefined（macOSと、印を付けずに起動した物）。 */
export function markedWith(mark: string | undefined, pids: Iterable<number>): number[] | undefined {
  if (process.platform !== 'linux' || mark === undefined) return undefined;
  return [...pids].filter((pid) => {
    try {
      const environment = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
      return environment.includes(`${MARK}=${mark}`);
    } catch {
      return false; // 読む前に終わったか、ほかの利用者の物。CLIは、ほかの利用者としては動かない
    }
  });
}
