import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({}));

import { agyContextUsage, agyTurnTokens } from '../../src/antigravity/autoModel';

describe('Antigravityの利用量の読み取り（Issue #2426）', () => {
  it('session/promptのusageを1ターン分の量として、キャッシュ読み取りを入力と分けて読む', () => {
    // agy 1.6.1の実測値（2ターン目）
    expect(
      agyTurnTokens({
        inputTokens: 2326,
        outputTokens: 38,
        cachedReadTokens: 10851,
        cachedWriteTokens: 0,
        thoughtTokens: 36,
        totalTokens: 13215,
      }),
    ).toEqual({
      inputTokens: 2326,
      cachedInputTokens: 10851,
      cacheWriteInputTokens: 0,
      outputTokens: 38,
      totalTokens: 13215,
    });
  });

  it('合計の無いusageと、負の値・小数は量として読まない', () => {
    expect(agyTurnTokens(undefined)).toBeUndefined();
    expect(agyTurnTokens({ inputTokens: 1 })).toBeUndefined();
    expect(agyTurnTokens({ totalTokens: 5, inputTokens: -1, outputTokens: 1.5 })).toMatchObject({
      inputTokens: undefined,
      outputTokens: undefined,
      totalTokens: 5,
    });
  });

  it('usage_updateから文脈量とモデルの上限を読み、ほかの通知と壊れた値は読まない', () => {
    expect(
      agyContextUsage({ sessionUpdate: 'usage_update', used: 13092, size: 1048576 }),
    ).toMatchObject({ usedTokens: 13092, contextWindow: 1048576, modelWindow: 1048576 });
    expect(agyContextUsage({ sessionUpdate: 'usage_update', used: 10, size: 0 })).toMatchObject({
      usedTokens: 10,
      contextWindow: undefined,
    });
    expect(agyContextUsage({ sessionUpdate: 'usage_update', used: 'x', size: 10 })).toBeUndefined();
    expect(agyContextUsage({ sessionUpdate: 'tool_call', used: 1, size: 10 })).toBeUndefined();
  });
});
