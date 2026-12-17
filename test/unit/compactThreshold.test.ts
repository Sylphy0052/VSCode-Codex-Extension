import { describe, expect, it } from 'vitest';
import type { ContextUsage } from '../../src/appserver/chatState';
import {
  configureCompaction,
  isCompactThresholdPercent,
  nativeCompactPercentOf,
  usedPercentOf,
  type CompactDecisionInput,
} from '../../src/view/compactThreshold';

function usage(usedTokens: number, modelWindow = 200_000, compactLimit?: number): ContextUsage {
  const window = compactLimit ?? modelWindow;
  return {
    usedTokens,
    contextWindow: window,
    remainingPercent: Math.round(((window - usedTokens) / window) * 100),
    autoCompact: compactLimit !== undefined,
    modelWindow,
  };
}

function input(over: Partial<CompactDecisionInput>): CompactDecisionInput {
  return {
    thresholdPercent: 50,
    usage: usage(120_000),
    turnId: 3,
    latch: undefined,
    busy: false,
    backgroundRunning: false,
    handoffStarted: false,
    ...over,
  };
}

describe('isCompactThresholdPercent', () => {
  it('1〜99の整数だけを通す', () => {
    expect(isCompactThresholdPercent(1)).toBe(true);
    expect(isCompactThresholdPercent(99)).toBe(true);
    for (const v of [0, 100, 50.5, -1, '50', null, undefined, Number.NaN]) {
      expect(isCompactThresholdPercent(v)).toBe(false);
    }
  });
});

describe('usedPercentOf / nativeCompactPercentOf', () => {
  it('使用率はモデル本来の上限で割る（auto-compactの上限ではない）', () => {
    const u = usage(100_000, 200_000, 160_000);
    expect(usedPercentOf(u)).toBe(50);
    expect(nativeCompactPercentOf(u)).toBe(80);
  });
  it('上限が判らなければ出さない', () => {
    const u: ContextUsage = {
      usedTokens: 10,
      contextWindow: undefined,
      remainingPercent: undefined,
    };
    expect(usedPercentOf(u)).toBeUndefined();
    expect(usedPercentOf(undefined)).toBeUndefined();
  });
  it('auto-compactの上限が判らなければネイティブの発火点は出さない', () => {
    expect(nativeCompactPercentOf(usage(100_000))).toBeUndefined();
  });
});

describe('configureCompaction', () => {
  it('しきい値を越えた最初のターンで1回だけ要求し、抑止を返す', () => {
    const first = configureCompaction(input({}));
    expect(first).toMatchObject({ effective: 'extension', triggered: true, usedPercent: 60 });
    expect(first.latch).toEqual({ firedTurn: 3, thresholdPercent: 50 });
    // 同じ通知の再送・次のターンでも、使用率が下がるまでは要求しない
    const again = configureCompaction(input({ latch: first.latch }));
    expect(again.triggered).toBe(false);
    expect(configureCompaction(input({ turnId: 4, latch: first.latch })).triggered).toBe(false);
  });

  it('圧縮が失敗して使用率が下がらなくても繰り返さない', () => {
    const first = configureCompaction(input({}));
    const failed = configureCompaction(
      input({ turnId: 5, usage: usage(150_000), latch: first.latch }),
    );
    expect(failed.triggered).toBe(false);
    expect(failed.latch).toEqual(first.latch);
  });

  it('使用率がしきい値未満へ下がったら抑止を解き、再び越えたら要求する', () => {
    const first = configureCompaction(input({}));
    const dropped = configureCompaction(
      input({ turnId: 4, usage: usage(40_000), latch: first.latch }),
    );
    expect(dropped.latch).toBeUndefined();
    const again = configureCompaction(input({ turnId: 9, latch: dropped.latch }));
    expect(again.triggered).toBe(true);
    expect(again.latch?.firedTurn).toBe(9);
  });

  it('しきい値を外したら要求せず、抑止も消す', () => {
    const first = configureCompaction(input({}));
    const cleared = configureCompaction(input({ thresholdPercent: undefined, latch: first.latch }));
    expect(cleared).toMatchObject({ effective: 'default', triggered: false, latch: undefined });
  });

  it('しきい値を変えたら抑止をやめる', () => {
    const first = configureCompaction(input({}));
    const changed = configureCompaction(input({ thresholdPercent: 55, latch: first.latch }));
    expect(changed.triggered).toBe(true);
  });

  it('ターン実行中・バックグラウンド実行中・引き継ぎ中は要求しない', () => {
    expect(configureCompaction(input({ busy: true })).triggered).toBe(false);
    expect(configureCompaction(input({ backgroundRunning: true })).triggered).toBe(false);
    expect(configureCompaction(input({ handoffStarted: true })).triggered).toBe(false);
    // 待っている間は抑止を作らない（区切りで要求できるように）
    expect(configureCompaction(input({ busy: true })).latch).toBeUndefined();
  });

  it('しきい値がCLIの発火点以上ならCLIに任せる', () => {
    const d = configureCompaction(
      input({ thresholdPercent: 85, usage: usage(170_000, 200_000, 160_000) }),
    );
    expect(d).toMatchObject({ effective: 'native', triggered: false, nativePercent: 80 });
  });

  it('使用率を出せなければ適用不能で要求しない', () => {
    const d = configureCompaction(
      input({ usage: { usedTokens: 10, contextWindow: undefined, remainingPercent: undefined } }),
    );
    expect(d).toMatchObject({ effective: 'unavailable', triggered: false });
    expect(configureCompaction(input({ usage: undefined })).effective).toBe('unavailable');
  });
});
