import { describe, expect, it } from 'vitest';
import type { ModelTurnUsage, TurnUsageRecord } from '../../src/provider/turnUsageReport';
import {
  dayInZone,
  dayStartInZone,
  daysBetween,
  parseTokenPrices,
  sumHistory,
  type TokenPrice,
} from '../../src/view/tokenHistory';

const TOKYO = 'Asia/Tokyo';
const UTC = 'UTC';

function row(overrides: Partial<ModelTurnUsage> = {}): ModelTurnUsage {
  return {
    model: 'm1',
    inputTokens: 100,
    cachedInputTokens: 10,
    cacheWriteInputTokens: 0,
    outputTokens: 20,
    totalTokens: 130,
    ...overrides,
  };
}

function rec(overrides: Partial<TurnUsageRecord> = {}): TurnUsageRecord {
  return {
    v: 1,
    cli: 'claude',
    account: 'default',
    conversation: 'c1',
    turnId: 't1',
    at: Date.UTC(2026, 11, 10, 3, 0, 0),
    status: 'final',
    models: [row()],
    ...overrides,
  };
}

const RANGE = { from: '2026-12-10', to: '2026-12-10', timeZone: UTC };

describe('日付とタイムゾーン', () => {
  it('指定したタイムゾーンの暦日で判定する', () => {
    const at = Date.UTC(2026, 11, 10, 16, 0, 0); // UTC 16:00 = JST 翌1:00
    expect(dayInZone(at, UTC)).toBe('2026-12-10');
    expect(dayInZone(at, TOKYO)).toBe('2026-12-11');
  });

  it('日の0時は夏時間でも暦日の境目になる', () => {
    const ny = 'America/New_York';
    const start = dayStartInZone('2026-03-08', ny); // 夏時間の開始日（0時は東標準時）
    expect(dayInZone(start, ny)).toBe('2026-03-08');
    expect(dayInZone(start - 1, ny)).toBe('2026-03-07');
    const after = dayStartInZone('2026-03-09', ny); // この日は23時間
    expect(after - start).toBe(23 * 3600 * 1000);
  });

  it('開始日から終了日までの日を並べる。逆順は空', () => {
    expect(daysBetween('2026-02-27', '2026-03-01')).toEqual([
      '2026-02-27',
      '2026-02-28',
      '2026-03-01',
    ]);
    expect(daysBetween('2026-03-02', '2026-03-01')).toEqual([]);
  });
});

describe('sumHistory', () => {
  it('期間の端（開始日の0時・終了日の翌日0時の前）を地方日で判定する', () => {
    const justBefore = Date.UTC(2026, 11, 9, 14, 59, 59); // JST 12/9 23:59:59
    const start = Date.UTC(2026, 11, 9, 15, 0, 0); // JST 12/10 0:00
    const last = Date.UTC(2026, 11, 10, 14, 59, 59); // JST 12/10 23:59:59
    const next = Date.UTC(2026, 11, 10, 15, 0, 0); // JST 12/11 0:00
    const result = sumHistory(
      [
        rec({ turnId: 'a', at: justBefore }),
        rec({ turnId: 'b', at: start }),
        rec({ turnId: 'c', at: last }),
        rec({ turnId: 'd', at: next }),
      ],
      { from: '2026-12-10', to: '2026-12-10', timeZone: TOKYO },
    );
    expect(result.totals.turns).toBe(2);
    expect(result.buckets.map((b) => b.day)).toEqual(['2026-12-10']);
  });

  it('同じターンの確定値の再受信は1回だけ数える（受入基準）', () => {
    const result = sumHistory(
      [
        rec(),
        rec({ at: Date.UTC(2026, 11, 10, 4, 0, 0) }),
        rec({ at: Date.UTC(2026, 11, 10, 5, 0, 0) }),
      ],
      RANGE,
    );
    expect(result.totals.turns).toBe(1);
    expect(result.totals.total).toBe(130);
  });

  it('確定値は暫定値より優先し、確定値どうしは後の行の値を使う', () => {
    const result = sumHistory(
      [
        rec({
          status: 'provisional',
          models: [row({ totalTokens: 50 })],
          at: 1_000 + Date.UTC(2026, 11, 10),
        }),
        rec({
          status: 'final',
          models: [row({ totalTokens: 200 })],
          at: 2_000 + Date.UTC(2026, 11, 10),
        }),
        rec({
          status: 'provisional',
          models: [row({ totalTokens: 60 })],
          at: 3_000 + Date.UTC(2026, 11, 10),
        }),
        rec({
          status: 'final',
          models: [row({ totalTokens: 300 })],
          at: 4_000 + Date.UTC(2026, 11, 10),
        }),
      ],
      RANGE,
    );
    expect(result.totals.total).toBe(300);
    expect(result.provisionalTurns).toBe(0);
  });

  it('日付は最初に確定した時刻で決める（日をまたいで再受信しても移らない・二重にならない）', () => {
    const day1 = Date.UTC(2026, 11, 10, 23, 59, 0);
    const day2 = Date.UTC(2026, 11, 11, 0, 1, 0);
    const result = sumHistory([rec({ at: day1 }), rec({ at: day2 })], {
      from: '2026-12-10',
      to: '2026-12-11',
      timeZone: UTC,
    });
    expect(result.buckets.map((b) => [b.day, b.turns])).toEqual([['2026-12-10', 1]]);
  });

  it('会話を閉じて翌日に再開した続きのターンは、別のターンとして日ごとに数える（受入基準）', () => {
    const result = sumHistory(
      [
        rec({ turnId: 't1', at: Date.UTC(2026, 11, 10, 20, 0, 0) }),
        rec({ turnId: 't2', at: Date.UTC(2026, 11, 11, 9, 0, 0) }),
      ],
      { from: '2026-12-10', to: '2026-12-11', timeZone: UTC },
    );
    expect(result.buckets.map((b) => [b.day, b.turns])).toEqual([
      ['2026-12-10', 1],
      ['2026-12-11', 1],
    ]);
  });

  it('CLI・アカウント・会話が違えば同じターンIDでも別のターン', () => {
    const result = sumHistory(
      [
        rec({ cli: 'claude' }),
        rec({ cli: 'codex' }),
        rec({ account: 'p2' }),
        rec({ conversation: 'c2' }),
      ],
      RANGE,
    );
    expect(result.totals.turns).toBe(4);
  });

  it('暫定値だけのターンは暫定として数え、欠測は件数だけ数える', () => {
    const result = sumHistory(
      [
        rec({ turnId: 'p', status: 'provisional' }),
        rec({ turnId: 'm', status: 'missing', models: [] }),
        rec({ turnId: 'm2', status: 'missing', models: [] }),
      ],
      RANGE,
    );
    expect(result.provisionalTurns).toBe(1);
    expect(result.missing.turns).toBe(2);
    expect(result.totals.turns).toBe(1);
  });

  it('暫定値のあとに確定値が届けば欠測にも暫定にも数えない', () => {
    const result = sumHistory(
      [
        rec({ status: 'missing', models: [], at: 1_000 + Date.UTC(2026, 11, 10) }),
        rec({ status: 'final', at: 2_000 + Date.UTC(2026, 11, 10) }),
      ],
      RANGE,
    );
    expect(result.missing.turns).toBe(0);
    expect(result.totals.turns).toBe(1);
  });

  it('差が0の確定ターンは欠測ではない', () => {
    const result = sumHistory([rec({ models: [] })], RANGE);
    expect(result.missing.turns).toBe(0);
    expect(result.totals.turns).toBe(0);
  });

  it('モデルを指定するとそのモデルの行だけ数える。モデルごとの行は別バケット', () => {
    const records = [rec({ models: [row({ model: 'a' }), row({ model: 'b', totalTokens: 50 })] })];
    expect(sumHistory(records, RANGE).buckets.map((b) => b.model)).toEqual(['a', 'b']);
    const only = sumHistory(records, { ...RANGE, modelId: 'b' });
    expect(only.buckets.map((b) => b.model)).toEqual(['b']);
    expect(only.totals.total).toBe(50);
    expect(sumHistory(records, RANGE).totals.turns).toBe(1);
  });

  it('費用はCLIが返したUSDを優先し、通貨ごとに分けて合計する', () => {
    const prices: TokenPrice[] = [
      { model: 'g', effectiveFrom: '2026-01-01', currency: 'JPY', input: 100, output: 400 },
    ];
    const result = sumHistory(
      [
        rec({ turnId: 'a', models: [row({ costUsd: 0.25 })] }),
        rec({
          turnId: 'b',
          cli: 'codex',
          models: [
            row({
              model: 'g',
              inputTokens: 1_000_000,
              cachedInputTokens: 0,
              outputTokens: 500_000,
            }),
          ],
        }),
      ],
      { ...RANGE, prices },
    );
    expect(result.currencies).toEqual(['JPY', 'USD']);
    expect(result.totals.costs['USD']).toBeCloseTo(0.25);
    expect(result.totals.costs['JPY']).toBeCloseTo(300);
    expect(result.totals.unknownCostTurns).toBe(0);
  });

  it('単価換算は入力・キャッシュ読み取り・書き込み・出力をそれぞれの単価で足し、100万トークン単位にする', () => {
    const prices: TokenPrice[] = [
      {
        model: 'g',
        effectiveFrom: '2026-01-01',
        currency: 'JPY',
        input: 10,
        cachedInput: 4,
        cacheWrite: 20,
        output: 40,
      },
    ];
    const g = row({
      model: 'g',
      inputTokens: 1000,
      cachedInputTokens: 2000,
      cacheWriteInputTokens: 3000,
      outputTokens: 500,
    });
    const result = sumHistory([rec({ cli: 'codex', models: [g] })], { ...RANGE, prices });
    // (1000*10 + 2000*4 + 3000*20 + 500*40) / 1e6
    expect(result.totals.costs['JPY']).toBeCloseTo(0.098, 10);
  });

  it('キャッシュの単価が無ければ入力の単価で換算する', () => {
    const prices: TokenPrice[] = [
      { model: 'g', effectiveFrom: '2026-01-01', currency: 'JPY', input: 10, output: 40 },
    ];
    const g = row({
      model: 'g',
      inputTokens: 1000,
      cachedInputTokens: 2000,
      cacheWriteInputTokens: 3000,
      outputTokens: 500,
    });
    const result = sumHistory([rec({ cli: 'codex', models: [g] })], { ...RANGE, prices });
    // (1000*10 + 2000*10 + 3000*10 + 500*40) / 1e6
    expect(result.totals.costs['JPY']).toBeCloseTo(0.08, 10);
  });

  it('単価で桁あふれして有限でなくなった費用は、費用不明に数える', () => {
    const prices: TokenPrice[] = [
      { model: 'g', effectiveFrom: '2026-01-01', currency: 'JPY', input: 1e308, output: 1e308 },
    ];
    const g = row({ model: 'g', inputTokens: 1e10, outputTokens: 1e10 });
    const result = sumHistory([rec({ cli: 'codex', models: [g] })], { ...RANGE, prices });
    expect(result.totals.unknownCostTurns).toBe(1);
    expect(result.currencies).toEqual([]);
  });

  it('夏時間で0時が存在しない日も、その日の始まりは前の日より後になる', () => {
    // Asia/Beirutは2026-03-29に0時が飛ぶ（夏時間の開始）
    const before = dayStartInZone('2026-03-28', 'Asia/Beirut');
    const day = dayStartInZone('2026-03-29', 'Asia/Beirut');
    const after = dayStartInZone('2026-03-30', 'Asia/Beirut');
    expect(before).toBeLessThan(day);
    expect(day).toBeLessThan(after);
    expect(dayInZone(day, 'Asia/Beirut')).toBe('2026-03-29');
  });

  it('単価は適用開始日の新しいものを、ターンの日に有効な範囲で使う', () => {
    const prices: TokenPrice[] = [
      { model: 'g', effectiveFrom: '2026-01-01', currency: 'USD', input: 1, output: 1 },
      { model: 'g', effectiveFrom: '2026-12-11', currency: 'USD', input: 10, output: 10 },
    ];
    const g = row({ model: 'g', inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 });
    const result = sumHistory(
      [
        rec({ turnId: 'a', models: [g], at: Date.UTC(2026, 11, 10, 12) }),
        rec({ turnId: 'b', models: [g], at: Date.UTC(2026, 11, 11, 12) }),
      ],
      { from: '2026-12-10', to: '2026-12-11', timeZone: UTC, prices },
    );
    const byDay = Object.fromEntries(result.buckets.map((b) => [b.day, b.costs['USD']]));
    expect(byDay).toEqual({ '2026-12-10': 1, '2026-12-11': 10 });
  });

  it('単価も費用も無いターンは費用不明に数え、合計へ足さない（0円にしない）', () => {
    const result = sumHistory([rec({ cli: 'codex', models: [row({ model: 'unpriced' })] })], RANGE);
    expect(result.totals.unknownCostTurns).toBe(1);
    expect(result.currencies).toEqual([]);
    expect(result.totals.total).toBe(130);
  });

  it('記録の始まりより前にかかる日を対象外として返す', () => {
    const result = sumHistory([], {
      from: '2026-12-08',
      to: '2026-12-10',
      timeZone: UTC,
      coverageStart: Date.UTC(2026, 11, 9, 12, 0, 0),
    });
    expect(result.uncoveredDays).toEqual(['2026-12-08', '2026-12-09']);
    expect(sumHistory([], { ...RANGE }).uncoveredDays).toEqual([]);
  });
});

describe('parseTokenPrices', () => {
  it('形の合わない項目は捨てる', () => {
    const prices = parseTokenPrices([
      {
        model: 'a',
        effectiveFrom: '2026-12-01',
        currency: 'usd',
        input: 1,
        output: 2,
        cachedInput: 0.1,
      },
      { model: '', effectiveFrom: '2026-12-01', currency: 'USD', input: 1, output: 2 },
      { model: 'b', effectiveFrom: '2026-13-01', currency: 'USD', input: 1, output: 2 },
      { model: 'c', effectiveFrom: '2026-12-01', currency: 'US', input: 1, output: 2 },
      { model: 'd', effectiveFrom: '2026-12-01', currency: 'USD', input: -1, output: 2 },
      'x',
    ]);
    expect(prices).toEqual([
      {
        model: 'a',
        effectiveFrom: '2026-12-01',
        currency: 'USD',
        input: 1,
        output: 2,
        cachedInput: 0.1,
        cacheWrite: undefined,
      },
    ]);
    expect(parseTokenPrices('x')).toEqual([]);
  });
});
