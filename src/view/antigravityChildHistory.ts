import { isSentMessage, type AntigravityChildRead } from '../antigravity/childTranscript';
import type { Logger } from '../log';
import {
  childHistoryFailure,
  childHistoryPage,
  type ChildHistoryResult,
} from '../provider/childHistory';
import { INVALID, isId } from './antigravityControl';

/**
 * Mission ControlからAntigravityの子の会話の全文を読む要求の受け口（Issue #2714）。
 *
 * ページの切り方・件数と文字数の上限は、Claude Code・Codexの`childHistory`と同じ関数で決める。
 */

/** 子の記録を持つ側（`AntigravityChats`）。この会話の子でなければ`denied`を返す。 */
export type AntigravityChildPort = (target: {
  threadId: string;
  cwd: string;
  childId: string;
}) => Promise<AntigravityChildRead>;

export type AntigravityChildHistoryReply =
  { ok: true; childHistory: ChildHistoryResult } | { ok: false; error: string };

const NO_ITEMS: ReadonlySet<string> = new Set();

/** 要求を確かめて、求められたページを返す。ログにも応答にも、本文・パス・例外の生の文を書かない。 */
export async function runAntigravityChildHistory(
  message: Record<string, unknown>,
  port: AntigravityChildPort,
  log: Pick<Logger, 'warn'>,
): Promise<AntigravityChildHistoryReply> {
  const { threadId, cwd, childId, cursor, limit } = message;
  if (
    !isId(threadId) ||
    typeof cwd !== 'string' ||
    cwd === '' ||
    !isId(childId) ||
    (cursor !== undefined && !isId(cursor)) ||
    typeof limit !== 'number'
  ) {
    return { ok: false, error: INVALID };
  }
  const warn = (reason: string): void =>
    log.warn(
      `Mission Control: Antigravityの子の全文を読めなかった（会話${threadId.slice(0, 8)}）: ${reason}`,
    );
  let read: AntigravityChildRead;
  try {
    read = await port({ threadId, cwd, childId });
  } catch (e: unknown) {
    warn(e instanceof Error ? e.name : 'unknown');
    return { ok: true, childHistory: childHistoryFailure('failed') };
  }
  if (!read.ok) {
    warn(read.code);
    return { ok: true, childHistory: childHistoryFailure(read.code) };
  }
  const result = childHistoryPage(read.items, cursor, limit, {
    itemIds: NO_ITEMS,
    rootTexts: read.reports,
  });
  if (!result.ok) return { ok: true, childHistory: result };
  // 送っていない発言が、送った連絡の1行と同じ文でも、親に届いたとは扱わない
  const messages = result.page.messages.map((message) => ({
    ...message,
    inParent: message.inParent && isSentMessage(message.id),
  }));
  const coverage = {
    ...result.page.coverage,
    ...(read.isReportsComplete ? {} : { originIncomplete: true }),
  };
  return { ok: true, childHistory: { ok: true, page: { ...result.page, messages, coverage } } };
}
