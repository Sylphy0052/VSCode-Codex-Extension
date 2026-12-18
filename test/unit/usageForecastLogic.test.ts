import { describe, expect, it } from 'vitest';
import type { UsageForecast, UsageForecastItem } from '../../src/view/usageForecast';
import {
  conversationName,
  describeCostEstimate,
  describeItem,
  describeOmitted,
  describeTokenEstimate,
  describeTurnNotes,
} from '../../src/webview/missionControl/usageForecastLogic';

const AT = Date.UTC(2026, 11, 18, 3, 0, 0);

function forecast(overrides: Partial<UsageForecast> = {}): UsageForecast {
  return {
    cli: 'claude',
    account: 'a1',
    conversation: '0123456789abcdef',
    k: 3,
    estimatedAt: AT,
    model: 'm1',
    actualTokens: 1000,
    missingTurns: 0,
    provisionalTurns: 0,
    tokens: { kind: 'forecast', range: { q1: 1500, median: 2000, q3: 3000 }, sampleSize: 7 },
    cost: {
      kind: 'forecast',
      currency: 'USD',
      actual: 1,
      range: { q1: 1.5, median: 2, q3: 3 },
      sampleSize: 6,
    },
    ...overrides,
  };
}

describe('会話の名前', () => {
  const titles = [
    { provider: 'claude', threadId: 'abc', title: '  設計の\n相談  ' },
    { provider: 'codex', threadId: 'abc', title: '別のCLI' },
  ];
  it('CLIと会話IDの一致でタイトルを引き、1行にする', () => {
    expect(conversationName('claude', 'abc', titles)).toBe('設計の 相談');
    expect(conversationName('codex', 'abc', titles)).toBe('別のCLI');
  });
  it('一致が無ければCLI名と会話IDの先頭8文字', () => {
    expect(conversationName('claude', '0123456789abcdef', titles)).toBe('Claude Code 01234567');
    expect(conversationName('antigravity', 'abc', titles)).toBe('Antigravity abc');
  });
  it('長いタイトルは切る', () => {
    const long = [{ provider: 'claude', threadId: 'x', title: 'あ'.repeat(200) }];
    expect(conversationName('claude', 'x', long)).toBe(`${'あ'.repeat(60)}…`);
  });
});

describe('見込みの文言', () => {
  it('トークンは中央値と範囲、出せないときは理由を出す', () => {
    expect(
      describeTokenEstimate({
        kind: 'forecast',
        range: { q1: 1500, median: 2000, q3: 3000 },
        sampleSize: 7,
      }),
    ).toBe('2,000（1,500〜3,000）');
    expect(describeTokenEstimate({ kind: 'insufficient', sampleSize: 4 })).toBe(
      '出せません（似た会話が4件で、5件に足りません）',
    );
    expect(describeTokenEstimate({ kind: 'noUsage' })).toBe('出せません（利用量を取れていません）');
  });

  it('費用は単価不明・通貨の混在・事例不足を区別する', () => {
    expect(describeCostEstimate({ kind: 'noPrice' })).toContain('単価不明');
    expect(describeCostEstimate({ kind: 'mixedCurrency' })).toContain('複数の通貨');
    expect(
      describeCostEstimate({ kind: 'insufficient', currency: 'USD', actual: 1, sampleSize: 0 }),
    ).toContain('0件');
    expect(
      describeCostEstimate({
        kind: 'forecast',
        currency: 'USD',
        actual: 1,
        range: { q1: 1.5, median: 2, q3: 3 },
        sampleSize: 6,
      }),
    ).toMatch(/^\$2\.00.*（\$1\.50.*〜\$3\.00.*）$/);
  });

  it('欠測と暫定値のターン数を注記に出す', () => {
    expect(describeTurnNotes(forecast())).toEqual(['3ターン', '基準のモデル: m1']);
    expect(describeTurnNotes(forecast({ missingTurns: 2, provisionalTurns: 1 }))).toEqual([
      '3ターン',
      '基準のモデル: m1',
      '利用量を取れず実績に含まないターン: 2',
      '途中で切れた暫定値のターン: 1',
    ]);
  });

  it('日本語とASCIIの間に空白を入れず、絵文字を使わない', () => {
    const rows = [
      describeTokenEstimate({ kind: 'insufficient', sampleSize: 4 }),
      describeCostEstimate({ kind: 'noPrice' }),
      ...describeTurnNotes(forecast({ missingTurns: 2, provisionalTurns: 1 })),
      describeOmitted({ active: 1, ended: 2 }),
    ].join('\n');
    expect(rows).not.toMatch(/[\u3040-\u30ff\u4e00-\u9fff] [A-Za-z0-9]/u);
    expect(rows).not.toMatch(/[A-Za-z0-9] [\u3040-\u30ff\u4e00-\u9fff]/u);
    expect(rows).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});

describe('describeItem', () => {
  it('進行中は実績・見込み・件数・推定時刻を出し、差は出さない', () => {
    const item: UsageForecastItem = { state: 'active', lastAt: AT, forecast: forecast() };
    const row = describeItem(item, []);
    expect(row).toMatchObject({
      state: 'active',
      stateLabel: '進行中',
      actualTokens: '1,000',
      tokenForecast: '2,000（1,500〜3,000）',
      samples: 'トークン7件 / 費用6件',
      tokenDiff: '—',
      costDiff: '—',
    });
    expect(row.name).toBe('Claude Code 01234567');
  });

  it('予測を出せないときは実績と理由を出す。全部欠測の実績は0ではなく—にする', () => {
    const row = describeItem(
      {
        state: 'active',
        lastAt: AT,
        forecast: forecast({
          actualTokens: 0,
          missingTurns: 3,
          tokens: { kind: 'noUsage' },
          cost: { kind: 'noUsage' },
        }),
      },
      [],
    );
    expect(row.actualTokens).toBe('—');
    expect(row.tokenForecast).toContain('利用量を取れていません');
    expect(row.notes).toContain('利用量を取れず実績に含まないターン: 3');
  });

  it('終わった会話は、最初の予測と最終の実績の差（実績−中央値）と、範囲内かを出す', () => {
    const first = forecast();
    const inRange: UsageForecastItem = {
      state: 'ended',
      lastAt: AT,
      first,
      last: first,
      final: forecast({
        k: 8,
        estimatedAt: AT + 1000,
        actualTokens: 2600,
        cost: { kind: 'insufficient', currency: 'USD', actual: 2.5, sampleSize: 2 },
      }),
    };
    const row = describeItem(inRange, []);
    expect(row).toMatchObject({
      stateLabel: '終了',
      actualTokens: '2,600',
      tokenForecast: '2,000（1,500〜3,000）',
      tokenDiff: '+600（範囲内）',
    });
    expect(row.costDiff).toMatch(/^\+\$0\.50.*（範囲内）$/);

    const above = describeItem(
      { ...inRange, final: forecast({ actualTokens: 5000 }) } as UsageForecastItem,
      [],
    );
    expect(above.tokenDiff).toBe('+3,000（範囲より多かった）');
    const below = describeItem(
      { ...inRange, final: forecast({ actualTokens: 1200 }) } as UsageForecastItem,
      [],
    );
    expect(below.tokenDiff).toBe('-800（範囲より少なかった）');
  });

  it('終わった会話で予測を出せたことが無ければ、差は出さず理由を出す', () => {
    const last = forecast({
      tokens: { kind: 'insufficient', sampleSize: 1 },
      cost: { kind: 'noPrice' },
    });
    const row = describeItem(
      { state: 'ended', lastAt: AT, first: undefined, last, final: last },
      [],
    );
    expect(row.tokenDiff).toBe('—');
    expect(row.costDiff).toBe('—');
    expect(row.tokenForecast).toContain('足りません');
  });

  it('省いた件数は、あるときだけ出す', () => {
    expect(describeOmitted({ active: 0, ended: 0 })).toBe('');
    expect(describeOmitted({ active: 3, ended: 0 })).toContain('進行中の会話3件');
    expect(describeOmitted({ active: 0, ended: 4 })).toContain('終わった会話4件');
  });
});
