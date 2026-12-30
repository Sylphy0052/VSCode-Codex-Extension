/** 利用枠の新しさ。 */
import type { Usage } from './model';

/** これより新しければ、読み直さずに使い回す。 */
export const USAGE_FRESH_MS = 5 * 60_000;
/** これより前に読んだ物は、古いと出す。 */
export const USAGE_STALE_MS = 10 * 60_000;

/** 今の値と違うかもしれないか。読んだ後に枠が戻っていれば、時間がたっていなくても古い。 */
export function isStale({ readAt, windows }: Usage, now: number): boolean {
  const read = Date.parse(readAt);
  return (
    now - read > USAGE_STALE_MS ||
    windows.some(({ resetsAt }) => resetsAt !== undefined && Date.parse(resetsAt) <= now)
  );
}
