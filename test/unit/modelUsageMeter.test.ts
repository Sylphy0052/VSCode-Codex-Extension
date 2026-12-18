import { describe, expect, it } from 'vitest';
import { ModelUsageMeter, readModelUsage } from '../../src/claude/modelUsageMeter';

/** 実CLI 2.1.351で確かめた`modelUsage`の形（模擬APIへ接続。実際のAPIへは送信していない）。 */
function usage(
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  costUSD: number,
  model = 'claude-opus-5-5',
): Record<string, unknown> {
  return {
    [model]: {
      inputTokens: input,
      outputTokens: output,
      cacheReadInputTokens: cacheRead,
      cacheCreationInputTokens: cacheWrite,
      costUSD,
      webSearchRequests: 0,
    },
  };
}

describe('readModelUsage', () => {
  it('オブジェクトでなければ累計が分からない', () => {
    expect(readModelUsage(undefined)).toBeUndefined();
    expect(readModelUsage([])).toBeUndefined();
    expect(readModelUsage('x')).toBeUndefined();
  });

  it('空のオブジェクトはまだ0', () => {
    expect(readModelUsage({})?.size).toBe(0);
  });
});

describe('ModelUsageMeter', () => {
  it('新しい会話は0から数え、2ターン目は累計との差になる', () => {
    const meter = new ModelUsageMeter();
    meter.setBaseline({});
    const first = meter.take(usage(100, 5, 30, 20, 0.5), undefined);
    expect(first.approximate).toBe(false);
    expect(first.models).toEqual([
      {
        model: 'claude-opus-5-5',
        inputTokens: 100,
        cachedInputTokens: 30,
        cacheWriteInputTokens: 20,
        outputTokens: 5,
        totalTokens: 155,
        costUsd: 0.5,
      },
    ]);
    const second = meter.take(usage(200, 10, 60, 40, 1.0), undefined);
    expect(second.models[0]).toMatchObject({ inputTokens: 100, totalTokens: 155, costUsd: 0.5 });
  });

  it('再開は起動直後の累計を起点にし、再開前の分を数えない（受入基準: 二重計上しない）', () => {
    const meter = new ModelUsageMeter();
    meter.setBaseline(usage(200, 10, 60, 40, 1.0));
    const turn = meter.take(usage(300, 15, 90, 60, 1.5), undefined);
    expect(turn.models).toHaveLength(1);
    expect(turn.models[0]).toMatchObject({ inputTokens: 100, outputTokens: 5, costUsd: 0.5 });
  });

  it('CLIを起動し直したら起点を取り直す（前のプロセスの累計は使わない）', () => {
    const meter = new ModelUsageMeter();
    meter.setBaseline({});
    meter.take(usage(100, 5, 30, 20, 0.5), undefined);
    meter.reset();
    meter.setBaseline(usage(100, 5, 30, 20, 0.5));
    const turn = meter.take(usage(200, 10, 60, 40, 1.0), undefined);
    expect(turn.models[0]).toMatchObject({ inputTokens: 100, costUsd: 0.5 });
  });

  it('累計が0へ戻った（/clear）ら、減った後の値をそのまま1ターン分とする', () => {
    const meter = new ModelUsageMeter();
    meter.setBaseline(usage(300, 15, 90, 60, 1.5));
    const turn = meter.take(usage(100, 5, 30, 20, 0.5), undefined);
    expect(turn.models[0]).toMatchObject({ inputTokens: 100, costUsd: 0.5 });
  });

  it('中断したターンは`usage`が0でも`modelUsage`の差で数える', () => {
    const meter = new ModelUsageMeter();
    meter.setBaseline({});
    const turn = meter.take(usage(100, 5, 0, 0, 0.4), {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
    expect(turn.models[0]).toMatchObject({ inputTokens: 100, outputTokens: 5 });
  });

  it('差が無いモデルは出さず、モデルが増えたら増えた分だけ出す', () => {
    const meter = new ModelUsageMeter();
    meter.setBaseline(usage(100, 5, 0, 0, 0.5, 'a'));
    const turn = meter.take(
      { ...usage(100, 5, 0, 0, 0.5, 'a'), ...usage(7, 1, 0, 0, 0.1, 'b') },
      undefined,
    );
    expect(turn.models.map((m) => m.model)).toEqual(['b']);
  });

  it('起点が分からないターンは`usage`のトークンだけを使い、費用は不明にする', () => {
    const meter = new ModelUsageMeter();
    const turn = meter.take(usage(100, 5, 30, 20, 0.5), {
      inputTokens: 10,
      cachedInputTokens: 3,
      cacheWriteInputTokens: 2,
      outputTokens: 1,
      totalTokens: 16,
    });
    expect(turn.approximate).toBe(true);
    expect(turn.models).toEqual([
      {
        model: 'claude-opus-5-5',
        inputTokens: 10,
        cachedInputTokens: 3,
        cacheWriteInputTokens: 2,
        outputTokens: 1,
        totalTokens: 16,
      },
    ]);
    // 起点が無かったターンの累計を、次のターンの起点にする
    const next = meter.take(usage(200, 10, 60, 40, 1.0), undefined);
    expect(next.approximate).toBe(false);
    expect(next.models[0]).toMatchObject({ inputTokens: 100, costUsd: 0.5 });
  });

  it('最初のターンの後に届いた`get_usage`の応答は起点にしない', () => {
    const meter = new ModelUsageMeter();
    meter.take(usage(100, 5, 30, 20, 0.5), undefined);
    meter.setBaseline(usage(999, 99, 99, 99, 9));
    const turn = meter.take(usage(200, 10, 60, 40, 1.0), undefined);
    expect(turn.models[0]).toMatchObject({ inputTokens: 100 });
  });

  it('費用の引き算の誤差を丸める', () => {
    const meter = new ModelUsageMeter();
    meter.setBaseline(usage(1, 1, 0, 0, 0.1));
    const turn = meter.take(usage(2, 2, 0, 0, 0.3), undefined);
    expect(turn.models[0]?.costUsd).toBe(0.2);
  });
});
