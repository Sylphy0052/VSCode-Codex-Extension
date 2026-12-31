/** 止めたCLIが、起動した子も含めて、本当にいなくなったかを確かめる。 */
import { KILL_AFTER_MS } from './lineProcess';

/** 止めるよう頼んでから、いなくなるのを待つ長さ。強く止めるまでの時間より長くする。 */
export const GONE_WITHIN_MS = KILL_AFTER_MS + 3_000;
const LOOK_MS = 50;

/** pidが率いる組に、動いている物が残っているか。確かめられないときは、残っているとみなす。 */
export function isGroupAlive(pid: number): boolean {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** 全部の組がいなくなったか。時間内に確かめられなければfalse。 */
export async function waitGone(pids: readonly number[]): Promise<boolean> {
  const until = Date.now() + GONE_WITHIN_MS;
  while (pids.some(isGroupAlive)) {
    if (Date.now() >= until) return false;
    await new Promise((done) => setTimeout(done, LOOK_MS));
  }
  return true;
}
