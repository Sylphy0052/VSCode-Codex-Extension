import type { AntigravityTurnSource } from '../antigravity/turnLog';
import type { Logger } from '../log';
import { INVALID, isId } from './antigravityControl';
import { readTurnPage, type TurnPage } from './chatManagerBase';

/**
 * Mission ControlからAntigravityの会話のやり取りを読む要求の受け口（Issue #2712）。
 *
 * 項目の選び方・件数と文字数の上限・ツールの時間の形は、Claude Code・Codexの`recentTurns`と
 * 同じ関数で決める。
 */

/** 会話のやり取りを持つ側（`AntigravityChats`）。断るときは理由の文で例外にする。 */
export type AntigravityTurnsPort = (target: {
  threadId: string;
  cwd: string;
}) => AntigravityTurnSource | Promise<AntigravityTurnSource>;

export type AntigravityTurnsReply =
  | { ok: true; turns: TurnPage['turns']; turnStart: number; turnTotal: number }
  | { ok: false; error: string };

/** 要求を確かめて、求められた範囲のやり取りを返す。ログには本文を書かない。 */
export async function runAntigravityTurns(
  message: Record<string, unknown>,
  port: AntigravityTurnsPort,
  log: Pick<Logger, 'warn'>,
): Promise<AntigravityTurnsReply> {
  const { threadId, cwd, limit, before } = message;
  if (
    !isId(threadId) ||
    typeof cwd !== 'string' ||
    cwd === '' ||
    typeof limit !== 'number' ||
    (before !== undefined && typeof before !== 'number')
  ) {
    return { ok: false, error: INVALID };
  }
  try {
    const { items, timingOf } = await port({ threadId, cwd });
    const page = readTurnPage({ items: [...items] }, limit, before, timingOf);
    return { ok: true, turns: page.turns, turnStart: page.start, turnTotal: page.total };
  } catch (e: unknown) {
    const error = e instanceof Error ? e.message : String(e);
    log.warn(
      `Mission Control: Antigravityのやり取りを読めなかった（会話${threadId.slice(0, 8)}）: ${error}`,
    );
    return { ok: false, error };
  }
}
