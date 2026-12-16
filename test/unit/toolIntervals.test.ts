import { describe, expect, it } from 'vitest';

import { aggregateIntervals, toolIntervals, type ToolEvent } from '../../src/chat/toolIntervals';

const ev = (kind: ToolEvent['kind'], at: number, callId = 'c1', waitId?: string): ToolEvent => ({
  kind,
  at,
  callId,
  ...(waitId !== undefined ? { waitId } : {}),
});

describe('toolIntervals', () => {
  it('10秒の呼び出しに3秒の承認待ちがあれば、実行7秒・待機3秒', () => {
    const r = toolIntervals('c1', [
      ev('start', 0),
      ev('waitStart', 2000, 'c1', 'a1'),
      ev('waitEnd', 5000, 'c1', 'a1'),
      ev('end', 10_000),
    ]);
    expect(r.activeMs).toBe(7000);
    expect(r.waitingMs).toBe(3000);
    expect(r.partial).toBe(false);
    expect(r.missing).toEqual([]);
    expect(r.segments).toEqual([
      { kind: 'active', startAt: 0, endAt: 2000 },
      { kind: 'waiting', startAt: 2000, endAt: 5000 },
      { kind: 'active', startAt: 5000, endAt: 10_000 },
    ]);
  });

  it('終了が欠けたら実行時間を出さず未確定', () => {
    const r = toolIntervals('c1', [ev('start', 0)]);
    expect(r.activeMs).toBeUndefined();
    expect(r.partial).toBe(true);
    expect(r.missing).toContain('end');
  });

  it('開始が欠けたら未確定', () => {
    const r = toolIntervals('c1', [ev('end', 5000)]);
    expect(r.activeMs).toBeUndefined();
    expect(r.waitingMs).toBeUndefined();
    expect(r.partial).toBe(true);
    expect(r.missing).toContain('start');
  });

  it('終了が開始より前なら負の時間を出さず未確定', () => {
    const r = toolIntervals('c1', [ev('start', 5000), ev('end', 1000)]);
    expect(r.activeMs).toBeUndefined();
    expect(r.waitingMs).toBeUndefined();
    expect(r.partial).toBe(true);
    expect(r.missing).toContain('order');
  });

  it('待機の終わりが始まりより前なら捨てて未確定', () => {
    const r = toolIntervals('c1', [
      ev('start', 0),
      ev('waitStart', 4000, 'c1', 'a1'),
      ev('waitEnd', 3000, 'c1', 'a1'),
      ev('end', 10_000),
    ]);
    expect(r.activeMs).toBe(10_000);
    expect(r.waitingMs).toBe(0);
    expect(r.partial).toBe(true);
    expect(r.missing).toContain('order');
  });

  it('再送は1回に数える', () => {
    const r = toolIntervals('c1', [
      ev('start', 0),
      ev('start', 0),
      ev('waitStart', 2000, 'c1', 'a1'),
      ev('waitStart', 2000, 'c1', 'a1'),
      ev('waitEnd', 5000, 'c1', 'a1'),
      ev('waitEnd', 5000, 'c1', 'a1'),
      ev('end', 10_000),
      ev('end', 10_000),
    ]);
    expect(r.activeMs).toBe(7000);
    expect(r.waitingMs).toBe(3000);
    expect(r.partial).toBe(false);
  });

  it('重なった待機は合併してから引く', () => {
    const r = toolIntervals('c1', [
      ev('start', 0),
      ev('waitStart', 1000, 'c1', 'a1'),
      ev('waitStart', 2000, 'c1', 'q1'),
      ev('waitEnd', 4000, 'c1', 'a1'),
      ev('waitEnd', 6000, 'c1', 'q1'),
      ev('end', 10_000),
    ]);
    expect(r.waitingMs).toBe(5000);
    expect(r.activeMs).toBe(5000);
  });

  it('呼び出しの区間を外れた待機は切り詰める', () => {
    const r = toolIntervals('c1', [
      ev('waitStart', -2000, 'c1', 'a1'),
      ev('start', 0),
      ev('waitEnd', 1000, 'c1', 'a1'),
      ev('end', 5000),
    ]);
    expect(r.waitingMs).toBe(1000);
    expect(r.activeMs).toBe(4000);
  });

  it('待機の終わりが欠けたら呼び出しの終了までと見なし未確定', () => {
    const r = toolIntervals('c1', [
      ev('start', 0),
      ev('waitStart', 6000, 'c1', 'a1'),
      ev('end', 10_000),
    ]);
    expect(r.waitingMs).toBe(4000);
    expect(r.activeMs).toBe(6000);
    expect(r.partial).toBe(true);
    expect(r.missing).toContain('waitEnd');
  });

  it('実行中は now までの待機を数え、実行時間は出さない', () => {
    const r = toolIntervals('c1', [ev('start', 0), ev('waitStart', 1000, 'c1', 'a1')], 4000);
    expect(r.waitingMs).toBe(3000);
    expect(r.activeMs).toBeUndefined();
    expect(r.missing).toContain('end');
  });

  it('待機id無しは時刻順に対にする', () => {
    const r = toolIntervals('c1', [
      ev('start', 0),
      ev('waitStart', 1000),
      ev('waitEnd', 2000),
      ev('waitStart', 3000),
      ev('waitEnd', 5000),
      ev('end', 10_000),
    ]);
    expect(r.waitingMs).toBe(3000);
    expect(r.activeMs).toBe(7000);
    expect(r.partial).toBe(false);
  });

  it('他の呼び出しのイベントは無視する', () => {
    const r = toolIntervals('c1', [
      ev('start', 0),
      ev('waitStart', 1000, 'c2', 'a1'),
      ev('waitEnd', 3000, 'c2', 'a1'),
      ev('end', 5000),
    ]);
    expect(r.waitingMs).toBe(0);
    expect(r.activeMs).toBe(5000);
  });
});

describe('aggregateIntervals', () => {
  it('並行2本は経過時間（合併）と延べ時間（合計）を分ける', () => {
    const events = [
      ev('start', 0, 'a'),
      ev('end', 6000, 'a'),
      ev('start', 2000, 'b'),
      ev('waitStart', 3000, 'b', 'w'),
      ev('waitEnd', 4000, 'b', 'w'),
      ev('end', 8000, 'b'),
      ev('start', 9000, 'c'),
    ];
    const s = aggregateIntervals([
      toolIntervals('a', events),
      toolIntervals('b', events),
      toolIntervals('c', events),
    ]);
    // a: 0-6 実行、b: 2-3,4-8 実行 → 合併 0-8 = 8秒
    expect(s.elapsedMs).toBe(8000);
    // a 6秒 + b 5秒
    expect(s.totalMs).toBe(11_000);
    expect(s.waitingMs).toBe(1000);
    expect(s.unresolved).toBe(1);
  });
});
