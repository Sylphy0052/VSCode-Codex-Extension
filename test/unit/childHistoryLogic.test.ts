import { describe, expect, it } from 'vitest';
import type { ChildHistoryMessage, ChildHistoryResult } from '../../src/provider/childHistoryTypes';
import {
  applyChildHistoryReply,
  describeCoverage,
  EMPTY_CHILD_HISTORY,
  type ChildHistoryState,
} from '../../src/webview/missionControl/childHistoryLogic';

const msg = (id: string): ChildHistoryMessage => ({
  id,
  role: 'agent',
  text: id,
  truncated: false,
  inParent: false,
});

const okPage = (ids: string[], start: number, end: number, next?: string): ChildHistoryResult => ({
  ok: true,
  page: {
    messages: ids.map(msg),
    nextCursor: next,
    coverage: { start, end, total: 10, omittedReasoning: 0, requestMissing: false },
  },
});

describe('applyChildHistoryReply', () => {
  const loaded = applyChildHistoryReply(
    EMPTY_CHILD_HISTORY,
    'latest',
    okPage(['m8', 'm9'], 8, 10, 'm8'),
  );

  it('latestは置き換える', () => {
    expect(loaded.messages.map((m) => m.id)).toEqual(['m8', 'm9']);
    expect(loaded.nextCursor).toBe('m8');
    const again = applyChildHistoryReply(loaded, 'latest', okPage(['m9'], 9, 10));
    expect(again.messages.map((m) => m.id)).toEqual(['m9']);
  });

  it('olderは前に足し、重複を除き、末尾側の範囲を保つ', () => {
    const next = applyChildHistoryReply(loaded, 'older', okPage(['m6', 'm7', 'm8'], 6, 9, 'm6'));
    expect(next.messages.map((m) => m.id)).toEqual(['m6', 'm7', 'm8', 'm9']);
    expect(next.coverage).toMatchObject({ start: 6, end: 10 });
    expect(next.nextCursor).toBe('m6');
  });

  it.each([
    [true, false],
    [false, true],
  ])('照合が一部だけの範囲が残る間は、続きを読んでも印を保つ（前%s・後%s）', (before, after) => {
    const page = (ids: string[], start: number, isPartial: boolean): ChildHistoryResult => {
      const result = okPage(ids, start, start + 1);
      if (!result.ok || !isPartial) return result;
      const coverage = { ...result.page.coverage, originIncomplete: true };
      return { ok: true, page: { ...result.page, coverage } };
    };
    const first = applyChildHistoryReply(EMPTY_CHILD_HISTORY, 'latest', page(['m9'], 9, before));
    const next = applyChildHistoryReply(first, 'older', page(['m8'], 8, after));
    expect(next.coverage?.originIncomplete).toBe(true);
    const latest = applyChildHistoryReply(next, 'latest', page(['m9'], 9, false));
    expect(latest.coverage?.originIncomplete).toBeUndefined();
  });

  it('先頭まで届けばnextCursorが消える', () => {
    const next = applyChildHistoryReply(loaded, 'older', okPage(['m0'], 0, 1));
    expect(next.nextCursor).toBeUndefined();
  });

  it('deniedは本文を消す', () => {
    const next = applyChildHistoryReply(loaded, 'older', {
      ok: false,
      code: 'denied',
      reason: '拒否',
    });
    expect(next.messages).toEqual([]);
    expect(next.notice).toMatchObject({ code: 'denied' });
  });

  it.each(['unsupported', 'error'] as const)('%sも本文を消す', (code) => {
    const next = applyChildHistoryReply(loaded, 'latest', { ok: false, code, reason: 'x' });
    expect(next.messages).toEqual([]);
  });

  it('failedとstaleは本文を残して知らせる', () => {
    for (const code of ['failed', 'stale'] as const) {
      const next: ChildHistoryState = applyChildHistoryReply(loaded, 'older', {
        ok: false,
        code,
        reason: 'x',
      });
      expect(next.messages.map((m) => m.id)).toEqual(['m8', 'm9']);
      expect(next.notice?.code).toBe(code);
    }
  });

  it('成功すると知らせが消える', () => {
    const failed = applyChildHistoryReply(loaded, 'older', {
      ok: false,
      code: 'failed',
      reason: 'x',
    });
    expect(applyChildHistoryReply(failed, 'latest', okPage(['m9'], 9, 10)).notice).toBeUndefined();
  });
});

describe('describeCoverage', () => {
  it('範囲を1始まりの件数で示す', () => {
    expect(
      describeCoverage({
        start: 8,
        end: 10,
        total: 10,
        omittedReasoning: 0,
        requestMissing: false,
      }),
    ).toBe('全10件のうち9〜10件目');
  });
  it('0件のとき', () => {
    expect(
      describeCoverage({ start: 0, end: 0, total: 0, omittedReasoning: 0, requestMissing: false }),
    ).toBe('記録された発言はありません');
  });
});
