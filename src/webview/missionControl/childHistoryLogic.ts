import type {
  ChildHistoryCoverage,
  ChildHistoryFailureCode,
  ChildHistoryMessage,
  ChildHistoryResult,
} from '../../provider/childHistoryTypes';

/**
 * 子（subagent）の全文の画面の状態の移り変わり（Issue #2438）。DOMに依らない純関数にして、
 * ページの追加・重複除去・拒否で本文を消す規則を単体で確かめられるようにする。
 */

/** 操作自体の失敗（宛先が閉じた・応答の形が不正・時間切れ）。応答の`code`に無い値を足したもの。 */
export type ChildHistoryReply = ChildHistoryResult | { ok: false; code: 'error'; reason: string };

export interface ChildHistoryNotice {
  code: ChildHistoryFailureCode | 'error';
  reason: string;
}

export interface ChildHistoryState {
  /** 古い順。 */
  messages: readonly ChildHistoryMessage[];
  coverage: ChildHistoryCoverage | undefined;
  /** これより古い発言を読む位置。無ければ先頭まで読み込み済み。 */
  nextCursor: string | undefined;
  notice: ChildHistoryNotice | undefined;
}

export const EMPTY_CHILD_HISTORY: ChildHistoryState = {
  messages: [],
  coverage: undefined,
  nextCursor: undefined,
  notice: undefined,
};

/** 読み込み方。`latest`は末尾のページで置き換え、`older`は前のページを足す。 */
export type ChildHistoryLoadMode = 'latest' | 'older';

/**
 * 応答を状態へ反映する。
 *
 * - 成功: `latest`は置き換え、`older`は前に足す（IDで重複を除く）
 * - `failed`: 表示済みの本文を残し、再試行の知らせを出す
 * - `stale`: 本文は残し、読み直しを促す
 * - `denied`・`unsupported`・操作自体の失敗: 表示した本文を消す
 */
export function applyChildHistoryReply(
  state: ChildHistoryState,
  mode: ChildHistoryLoadMode,
  reply: ChildHistoryReply,
): ChildHistoryState {
  if (!reply.ok) {
    const notice: ChildHistoryNotice = { code: reply.code, reason: reply.reason };
    if (reply.code === 'failed' || reply.code === 'stale') {
      return { ...state, notice };
    }
    return { ...EMPTY_CHILD_HISTORY, notice };
  }
  const { page } = reply;
  if (mode === 'latest') {
    return {
      messages: page.messages,
      coverage: page.coverage,
      nextCursor: page.nextCursor,
      notice: undefined,
    };
  }
  const known = new Set(state.messages.map((m) => m.id));
  const older = page.messages.filter((m) => !known.has(m.id));
  const previous = state.coverage;
  return {
    messages: [...older, ...state.messages],
    coverage: {
      ...page.coverage,
      // 末尾側は、最初に読んだ範囲のまま保つ（古い方へ足しても新しい側は変わらない）
      end: previous === undefined ? page.coverage.end : previous.end,
      // 照合が一部だけのページが1つでも残っていれば、注意書きを消さない
      ...(previous?.originIncomplete === true ? { originIncomplete: true } : {}),
    },
    nextCursor: page.nextCursor,
    notice: undefined,
  };
}

/** 取得済みの範囲の表示。`coverage.start`・`end`は0始まりで`end`を含まない。 */
export function describeCoverage(coverage: ChildHistoryCoverage): string {
  if (coverage.total === 0) {
    return '記録された発言はありません';
  }
  return `全${String(coverage.total)}件のうち${String(coverage.start + 1)}〜${String(coverage.end)}件目`;
}
