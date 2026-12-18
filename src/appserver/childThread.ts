import type { ChildItemsRead } from '../provider/childHistory';
import { readInitialItems } from './chatSession';

/**
 * Codexの`thread/read`（`includeTurns: true`）の応答から、子（subagent）の会話の項目を作る
 * （Issue #2438）。応答のthreadが子ID本人で、`parentThreadId`が親のthreadIdと一致するときだけ
 * 使う。ずれていれば別の会話の本文なので読まない（`denied`）。
 */
export function childItemsFromThreadRead(
  result: unknown,
  childId: string,
  parentThreadId: string | undefined,
): ChildItemsRead {
  const root =
    typeof result === 'object' && result !== null ? (result as Record<string, unknown>) : {};
  const thread = root['thread'];
  if (typeof thread !== 'object' || thread === null) {
    return { ok: false, code: 'failed' };
  }
  const t = thread as Record<string, unknown>;
  if (
    parentThreadId === undefined ||
    t['id'] !== childId ||
    t['parentThreadId'] !== parentThreadId
  ) {
    return { ok: false, code: 'denied' };
  }
  return { ok: true, items: readInitialItems(result) };
}
