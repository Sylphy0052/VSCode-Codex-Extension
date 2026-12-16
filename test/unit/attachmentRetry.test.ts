import { describe, expect, it } from 'vitest';
import {
  attachmentLimits,
  dataUrlSize,
  measureAttachments,
  retryAttachments,
  type PendingSend,
  type RetryItem,
} from '../../src/provider/attachmentRetry';
import { MAX_ATTACHMENT_BYTES, MAX_TOTAL_BYTES } from '../../src/provider/attachments';

const MB = 1024 * 1024;
/** base64は4文字で3バイト。 */
const pngUrl = (bytes: number): string =>
  `data:image/png;base64,${'A'.repeat(Math.ceil(bytes / 3) * 4)}`;
const item = (id: string, bytes: number): RetryItem => ({
  id,
  name: `${id}.png`,
  dataUrl: pngUrl(bytes),
});
const limits = attachmentLimits('claude');

describe('attachmentLimits', () => {
  it('3つのCLIともホストの添付箱と同じ値を返す', () => {
    for (const provider of ['claude', 'codex', 'antigravity'] as const) {
      const l = attachmentLimits(provider);
      expect(l.perFileBytes).toBe(MAX_ATTACHMENT_BYTES);
      expect(l.totalBytes).toBe(MAX_TOTAL_BYTES);
    }
  });
});

describe('dataUrlSize', () => {
  it('base64の長さから大きさを出す', () => {
    expect(dataUrlSize('data:image/png;base64,QUJD')).toEqual({ bytes: 3, estimated: false });
    expect(dataUrlSize('data:image/png;base64,QUI=')).toEqual({ bytes: 2, estimated: false });
  });

  it('読めない形なら長さから見積もり、見積もりと示す', () => {
    const size = dataUrlSize('not a data url!!');
    expect(size.estimated).toBe(true);
    expect(size.bytes).toBe(12);
  });
});

describe('measureAttachments', () => {
  it('上限内なら理由が無い', () => {
    const r = measureAttachments([item('a', 1 * MB), item('b', 2 * MB)], limits);
    expect(r.reasons).toEqual([]);
    expect(r.sizes.map((s) => s.overLimit)).toEqual([false, false]);
  });

  it('1枚の上限を超えたものに印を付け、合計の超過も理由にする', () => {
    const r = measureAttachments([item('a', 4 * MB), item('b', 6 * MB), item('c', 1 * MB)], limits);
    expect(r.sizes.map((s) => s.overLimit)).toEqual([false, true, false]);
    expect(r.reasons.some((m) => m.startsWith('b.png: 1枚あたり'))).toBe(true);
    expect(r.reasons.some((m) => m.startsWith('合計'))).toBe(true);
  });

  it('枚数の超過を理由にする', () => {
    const many = Array.from({ length: limits.count + 1 }, (_, i) => item(`i${String(i)}`, 10));
    expect(measureAttachments(many, limits).reasons[0]).toContain('枚までです');
  });
});

describe('retryAttachments', () => {
  const pending: PendingSend = {
    sendId: 's1',
    text: '元の本文',
    items: [item('a', 4 * MB), item('b', 4 * MB), item('c', 4 * MB)],
    revision: 'r3',
  };

  it('3つのうち1つを外すと、残り2つを元の順で送れる', () => {
    const plan = retryAttachments(pending, ['c', 'a'], 'r3', limits);
    expect(plan.accepted).toBe(true);
    expect(plan.sendId).toBe('s1');
    expect(plan.keep.map((k) => k.id)).toEqual(['a', 'c']);
    expect(plan.totalBytes).toBe(plan.sizes.reduce((sum, s) => sum + s.bytes, 0));
  });

  it('外さなければ合計の超過で送れない', () => {
    const plan = retryAttachments(pending, ['a', 'b', 'c'], 'r3', limits);
    expect(plan.accepted).toBe(false);
    expect(plan.reasons.some((m) => m.startsWith('合計'))).toBe(true);
  });

  it('指示欄の版が進んでいたら古い計画として送らない', () => {
    const plan = retryAttachments(pending, ['a'], 'r4', limits);
    expect(plan.stale).toBe(true);
    expect(plan.accepted).toBe(false);
  });

  it('本文が空で添付を全部外したら送らない', () => {
    const plan = retryAttachments({ ...pending, text: '  ' }, [], 'r3', limits);
    expect(plan.accepted).toBe(false);
  });

  it('本文があれば添付を全部外しても送れる', () => {
    expect(retryAttachments(pending, new Set<string>(), 'r3', limits).accepted).toBe(true);
  });
});
