import { describe, expect, it } from 'vitest';
import type { ModelTurnUsage, TurnUsageRecord, UsageCli } from '../../src/provider/turnUsageReport';
import type { TokenPrice } from '../../src/view/tokenHistory';
import {
  forecastUsage,
  prepareForecast,
  type ForecastOptions,
  type ForecastTarget,
} from '../../src/view/usageForecast';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ASOF = Date.UTC(2026, 11, 18, 0, 0, 0);
const TARGET: ForecastTarget = { cli: 'claude', account: 'a1', conversation: 'target' };
const OPTIONS: ForecastOptions = { asOf: ASOF, timeZone: 'UTC' };

/** 1ターン分。`null`は欠測。`usd`を渡すとCLIの費用（USD）を持つ。 */
type Spec = number | null | { tokens: number; model?: string; usd?: number | null };

interface ConvOptions {
  cli?: UsageCli;
  account?: string;
  conversation: string;
  /** 最後のターンの時刻。ターンは1分おき。 */
  end: number;
  turns: Spec[];
  model?: string;
}

function conv(options: ConvOptions): TurnUsageRecord[] {
  const { cli = 'claude', account = 'a1', conversation, end, turns, model = 'm1' } = options;
  return turns.map((spec, i) => {
    const at = end - (turns.length - 1 - i) * MIN;
    const base = { v: 1 as const, cli, account, conversation, turnId: `t${String(i)}`, at };
    if (spec === null) {
      return { ...base, status: 'missing' as const, models: [] };
    }
    const tokens = typeof spec === 'number' ? spec : spec.tokens;
    const row: ModelTurnUsage = {
      model: typeof spec === 'number' ? model : (spec.model ?? model),
      inputTokens: tokens,
      outputTokens: 0,
      totalTokens: tokens,
    };
    if (typeof spec !== 'number' && typeof spec.usd === 'number') row.costUsd = spec.usd;
    return { ...base, status: 'final' as const, models: [row] };
  });
}

/** 終わって久しい会話。最初の2ターンが100トークンずつで、残りが`remaining`の合計になる。 */
function pastCase(name: string, remaining: number, extra: Partial<ConvOptions> = {}) {
  return conv({
    conversation: name,
    end: ASOF - 5 * DAY,
    turns: [100, 100, remaining / 2, remaining / 2],
    ...extra,
  });
}

const REMAINING = [100, 200, 300, 400, 500];
function fiveCases(): TurnUsageRecord[] {
  return REMAINING.flatMap((r, i) => pastCase(`p${String(i)}`, r));
}
const targetTurns = (turns: Spec[] = [100, 100]): TurnUsageRecord[] =>
  conv({ conversation: 'target', end: ASOF - 10 * MIN, turns });

describe('forecastUsage: 予測の値', () => {
  it('残りの中央値と四分位範囲を実績に足す。事例5件は四分位が端の値と中間の値になる', () => {
    const f = forecastUsage([...fiveCases(), ...targetTurns()], TARGET, OPTIONS);
    // 実績200。残り[100..500]の四分位は200・300・400
    expect(f).toMatchObject({ k: 2, actualTokens: 200, estimatedAt: ASOF, model: 'm1' });
    expect(f?.tokens).toEqual({
      kind: 'forecast',
      range: { q1: 400, median: 500, q3: 600 },
      sampleSize: 5,
    });
  });

  it('6件では線形補間する（両端を含む方式）', () => {
    const records = [...fiveCases(), ...pastCase('p5', 600), ...targetTurns()];
    const f = forecastUsage(records, TARGET, OPTIONS);
    // 残り[100..600]。位置1.25→225、2.5→350、3.75→475。実績200を足す
    expect(f?.tokens).toEqual({
      kind: 'forecast',
      range: { q1: 425, median: 550, q3: 675 },
      sampleSize: 6,
    });
  });

  it('同じターンの再送は1ターンと数える', () => {
    const turns = targetTurns();
    const f = forecastUsage([...fiveCases(), ...turns, ...turns], TARGET, OPTIONS);
    expect(f?.k).toBe(2);
    expect(f?.actualTokens).toBe(200);
  });

  it('いまの会話自身は事例に入れない', () => {
    // 終わった会話と同じ形でも、対象の会話は事例にならない
    const old = conv({ conversation: 'target', end: ASOF - 5 * DAY, turns: [100, 100, 50, 50] });
    const f = forecastUsage([...fiveCases().slice(0, 12), ...old], TARGET, OPTIONS);
    expect(f?.tokens).toEqual({ kind: 'insufficient', sampleSize: 3 });
  });
});

describe('forecastUsage: 件数と時間の境目', () => {
  it('事例が4件なら事例不足、5件なら予測を出す', () => {
    const four = forecastUsage([...fiveCases().slice(0, 16), ...targetTurns()], TARGET, OPTIONS);
    expect(four?.tokens).toEqual({ kind: 'insufficient', sampleSize: 4 });
    const five = forecastUsage([...fiveCases(), ...targetTurns()], TARGET, OPTIONS);
    expect(five?.tokens.kind).toBe('forecast');
  });

  it('最後のターンからちょうど24時間たった会話は事例にし、1ミリ秒足りなければ入れない', () => {
    const at = (end: number): number | undefined => {
      const records = [
        ...fiveCases().slice(0, 16),
        ...conv({ conversation: 'edge', end, turns: [100, 100, 100, 100] }),
        ...targetTurns(),
      ];
      const t = forecastUsage(records, TARGET, OPTIONS)?.tokens;
      return t?.kind === 'forecast' ? t.sampleSize : undefined;
    };
    expect(at(ASOF - DAY)).toBe(5);
    expect(at(ASOF - DAY + 1)).toBeUndefined();
  });

  it('記録の始まりからちょうど24時間以内に最初のターンがある会話は事例に入れない', () => {
    const coverageStart = ASOF - 20 * DAY;
    // 最初のターンが始まりのちょうど24時間後: 入れない。1ミリ秒後: 入れる
    const sample = (first: number): number | undefined => {
      const records = [
        ...fiveCases().slice(0, 16),
        ...conv({
          conversation: 'edge',
          end: first + 3 * MIN,
          turns: [100, 100, 100, 100],
        }),
        ...targetTurns(),
      ];
      const t = forecastUsage(records, TARGET, { ...OPTIONS, coverageStart })?.tokens;
      return t?.kind === 'forecast' ? t.sampleSize : undefined;
    };
    // 比較用の4件の最初のターンは、始まりから十分たっている
    expect(sample(coverageStart + DAY)).toBeUndefined();
    expect(sample(coverageStart + DAY + 1)).toBe(5);
  });

  it('90日前までの記録に限り、その境目からも24時間以内の最初のターンは事例に入れない', () => {
    const windowStart = ASOF - 90 * DAY;
    const sample = (first: number): number | undefined => {
      const records = [
        ...fiveCases().slice(0, 16),
        ...conv({ conversation: 'edge', end: first + 3 * MIN, turns: [100, 100, 100, 100] }),
        ...targetTurns(),
      ];
      const t = forecastUsage(records, TARGET, OPTIONS)?.tokens;
      return t?.kind === 'forecast' ? t.sampleSize : undefined;
    };
    expect(sample(windowStart + DAY)).toBeUndefined();
    expect(sample(windowStart + DAY + 1)).toBe(5);
    // 90日より前の記録は読まない（先頭が欠けるので、後ろだけ残った会話を事例にしない）
    expect(sample(windowStart - 2 * MIN)).toBeUndefined();
  });
});

describe('forecastUsage: 事例の選び方', () => {
  it('残り（k+1ターン目以降）に欠測がある会話は入れず、最初のk件の欠測は数えて入れる', () => {
    const base = fiveCases().slice(0, 16);
    const withMissingRemaining = conv({
      conversation: 'miss-after',
      end: ASOF - 5 * DAY,
      turns: [100, 100, null, 100],
    });
    const withMissingFirst = conv({
      conversation: 'miss-first',
      end: ASOF - 5 * DAY,
      turns: [100, null, 100, 100],
    });
    const excluded = forecastUsage(
      [...base, ...withMissingRemaining, ...targetTurns()],
      TARGET,
      OPTIONS,
    );
    expect(excluded?.tokens).toEqual({ kind: 'insufficient', sampleSize: 4 });
    const included = forecastUsage(
      [...base, ...withMissingFirst, ...targetTurns()],
      TARGET,
      OPTIONS,
    );
    // k=2: 欠測のターンもkに数えるので、残りは3・4ターン目の200
    expect(included?.tokens.kind).toBe('forecast');
    expect(included?.tokens).toMatchObject({ sampleSize: 5 });
  });

  it('モデルが違う会話は入れない。kターン目までの合計で決め、その後のモデルは見ない', () => {
    const base = fiveCases().slice(0, 16);
    // 最初の2ターンの合計は m2 の方が多い → 対象（m1）の事例にならない
    const otherModel = conv({
      conversation: 'm2-first',
      end: ASOF - 5 * DAY,
      turns: [{ tokens: 50 }, { tokens: 300, model: 'm2' }, 100, 100],
    });
    // 最初の2ターンはm1が主で、3ターン目以降が別モデルでも事例になる
    const laterModel = conv({
      conversation: 'm2-later',
      end: ASOF - 5 * DAY,
      turns: [100, 100, { tokens: 999, model: 'm2' }, 1],
    });
    const f = forecastUsage([...base, ...otherModel, ...targetTurns()], TARGET, OPTIONS);
    expect(f?.tokens).toEqual({ kind: 'insufficient', sampleSize: 4 });
    const g = forecastUsage([...base, ...laterModel, ...targetTurns()], TARGET, OPTIONS);
    expect(g?.tokens.kind).toBe('forecast');
  });

  it('対象のモデルは、kターン目までに最も多く使ったモデルにする', () => {
    const turns: Spec[] = [{ tokens: 10 }, { tokens: 500, model: 'm2' }];
    const f = forecastUsage(targetTurns(turns), TARGET, OPTIONS);
    expect(f?.model).toBe('m2');
  });

  it('CLIが違う会話は入れないが、アカウントが違う会話は入れる', () => {
    const base = fiveCases().slice(0, 16);
    const otherCli = pastCase('codex-case', 300, { cli: 'codex' });
    const otherAccount = pastCase('account-case', 300, { account: 'someone-else' });
    const f1 = forecastUsage([...base, ...otherCli, ...targetTurns()], TARGET, OPTIONS);
    expect(f1?.tokens).toEqual({ kind: 'insufficient', sampleSize: 4 });
    const f2 = forecastUsage([...base, ...otherAccount, ...targetTurns()], TARGET, OPTIONS);
    expect(f2?.tokens).toMatchObject({ kind: 'forecast', sampleSize: 5 });
  });

  it('会話IDがunknownの記録は対象にも事例にも入れない', () => {
    const base = fiveCases().slice(0, 16);
    const unknown = pastCase('unknown', 300);
    expect(forecastUsage([...base, ...unknown, ...targetTurns()], TARGET, OPTIONS)?.tokens).toEqual(
      { kind: 'insufficient', sampleSize: 4 },
    );
    expect(forecastUsage(unknown, { ...TARGET, conversation: 'unknown' }, OPTIONS)).toBeUndefined();
  });

  it('記録の無い会話は予測しない', () => {
    expect(forecastUsage(fiveCases(), TARGET, OPTIONS)).toBeUndefined();
  });
});

describe('forecastUsage: 予測時点より後の記録', () => {
  it('後のターン・他の会話・確定値の再送を足しても、予測は変わらない', () => {
    const provisional = conv({
      conversation: 'p-prov',
      end: ASOF - 5 * DAY,
      turns: [100, 100, 100, 100],
    }).map((r, i) => (i === 3 ? { ...r, status: 'provisional' as const } : r));
    const baseline = [...fiveCases(), ...provisional, ...targetTurns()];
    const before = forecastUsage(baseline, TARGET, OPTIONS);
    expect(before?.provisionalTurns).toBe(0);

    const later: TurnUsageRecord[] = [
      // 対象の会話の後のターン（大きな消費）
      ...conv({ conversation: 'target', end: ASOF + 2 * HOUR, turns: [1e9, 1e9] }).map((r, i) => ({
        ...r,
        turnId: `later${String(i)}`,
      })),
      // 他の会話の後のターンと、予測時点で終わっていなかった新しい会話
      ...conv({ conversation: 'p0', end: ASOF + 3 * HOUR, turns: [1e9] }).map((r) => ({
        ...r,
        turnId: 'later-p0',
      })),
      ...pastCase('new-after', 1e9, { end: ASOF + 4 * HOUR }),
      // 暫定値だったターンの確定値の再送（予測時点より後）
      ...conv({ conversation: 'p-prov', end: ASOF + 5 * HOUR, turns: [1e9] }).map((r) => ({
        ...r,
        turnId: 't3',
      })),
    ];
    const after = forecastUsage([...baseline, ...later], TARGET, OPTIONS);
    expect(after).toEqual(before);
    // 同じ入力を使い回して別の時点を指定すると、予測時点の記録だけで結果が決まる
    const prepared = prepareForecast([...baseline, ...later], OPTIONS);
    expect(prepared.forecast(TARGET)).toEqual(before);
  });

  it('Antigravityの記録でも予測を出し、後の日時の大きな記録を足しても変わらない（Issue #2719）', () => {
    const agy = { cli: 'antigravity', account: 'agy-default', model: 'qwen3:1.7b' } as const;
    const target: ForecastTarget = {
      cli: agy.cli,
      account: agy.account,
      conversation: 'agy-target',
    };
    const baseline = [
      ...REMAINING.flatMap((r, i) => pastCase(`agy-p${String(i)}`, r, agy)),
      ...conv({ ...agy, conversation: 'agy-target', end: ASOF - 10 * MIN, turns: [100, 100] }),
    ];
    const before = forecastUsage(baseline, target, OPTIONS);
    // 実績200。残り[100..500]の四分位は200・300・400。agyは費用を返さないので単価不明
    expect(before).toMatchObject({
      k: 2,
      actualTokens: 200,
      missingTurns: 0,
      tokens: { kind: 'forecast', range: { q1: 400, median: 500, q3: 600 }, sampleSize: 5 },
      cost: { kind: 'noPrice' },
    });

    const later = [
      ...conv({
        ...agy,
        conversation: 'agy-target',
        end: ASOF + 2 * HOUR,
        turns: [1e9],
      }).map((r) => ({ ...r, turnId: 'later-target' })),
      ...pastCase('agy-new', 1e9, { ...agy, end: ASOF + 4 * HOUR }),
    ];
    expect(forecastUsage([...baseline, ...later], target, OPTIONS)).toEqual(before);
  });
});

describe('forecastUsage: 費用', () => {
  const USD = (n: number): number => n / 100;
  const priced = (name: string, remaining: number): TurnUsageRecord[] =>
    conv({
      conversation: name,
      end: ASOF - 5 * DAY,
      turns: [
        { tokens: 100, usd: 1 },
        { tokens: 100, usd: 1 },
        { tokens: remaining / 2, usd: USD(remaining / 2) },
        { tokens: remaining / 2, usd: USD(remaining / 2) },
      ],
    });
  const pricedCases = REMAINING.flatMap((r, i) => priced(`c${String(i)}`, r));
  const pricedTarget = conv({
    conversation: 'target',
    end: ASOF - 10 * MIN,
    turns: [
      { tokens: 100, usd: 1 },
      { tokens: 100, usd: 1 },
    ],
  });

  it('CLIの費用を使い、トークンと同じ要領で予測する', () => {
    const f = forecastUsage([...pricedCases, ...pricedTarget], TARGET, OPTIONS);
    // 費用の実績は2ドル。残りは1〜5ドルで、四分位は2・3・4ドル
    expect(f?.cost).toEqual({
      kind: 'forecast',
      currency: 'USD',
      actual: 2,
      range: { q1: 4, median: 5, q3: 6 },
      sampleSize: 5,
    });
  });

  it('単価換算でも同じ。過去の会話の換算にも予測時点で有効な単価を使う', () => {
    const noCost = (name: string, remaining: number): TurnUsageRecord[] =>
      pastCase(name, remaining);
    const records = [...REMAINING.flatMap((r, i) => noCost(`c${String(i)}`, r)), ...targetTurns()];
    const prices: TokenPrice[] = [
      // 入力1トークン1円、出力は2円。古い単価は予測時点には使わない
      {
        model: 'm1',
        effectiveFrom: '2026-12-01',
        currency: 'JPY',
        input: 1_000_000,
        output: 2_000_000,
      },
      {
        model: 'm1',
        effectiveFrom: '2026-01-01',
        currency: 'JPY',
        input: 9_000_000,
        output: 9_000_000,
      },
      // 予測時点より後に始まる単価は使わない
      {
        model: 'm1',
        effectiveFrom: '2026-12-19',
        currency: 'JPY',
        input: 5_000_000,
        output: 5_000_000,
      },
    ];
    const f = forecastUsage(records, TARGET, { ...OPTIONS, prices });
    expect(f?.cost).toEqual({
      kind: 'forecast',
      currency: 'JPY',
      actual: 200,
      range: { q1: 400, median: 500, q3: 600 },
      sampleSize: 5,
    });
  });

  it('実績はターンの日の単価、残りは予測時点の日の単価で換算する', () => {
    const price = (effectiveFrom: string, perToken: number): TokenPrice => ({
      model: 'm1',
      effectiveFrom,
      currency: 'JPY',
      input: perToken * 1_000_000,
      output: perToken * 1_000_000,
    });
    // 対象の2ターンは12月17日（1円）、予測時点は12月18日（3円）
    const f = forecastUsage([...fiveCases(), ...targetTurns()], TARGET, {
      ...OPTIONS,
      prices: [price('2026-01-01', 1), price('2026-12-18', 3)],
    });
    expect(f?.cost).toMatchObject({ actual: 200, range: { q1: 800, median: 1100, q3: 1400 } });
  });

  it('費用の分からないターンがあれば単価不明にし、トークンの予測は出す', () => {
    const records = [...fiveCases(), ...targetTurns()];
    const f = forecastUsage(records, TARGET, OPTIONS);
    expect(f?.cost).toEqual({ kind: 'noPrice' });
    expect(f?.tokens.kind).toBe('forecast');
  });

  it('費用の事例が足りないときは、トークンの件数と別に数える', () => {
    // 5件のうち1件は残りの費用が分からない → 費用は4件で事例不足、トークンは5件で予測あり
    const cases = [
      ...REMAINING.slice(0, 4).flatMap((r, i) => priced(`c${String(i)}`, r)),
      ...conv({
        conversation: 'c-unpriced',
        end: ASOF - 5 * DAY,
        turns: [{ tokens: 100, usd: 1 }, { tokens: 100, usd: 1 }, 250, 250],
      }),
    ];
    const f = forecastUsage([...cases, ...pricedTarget], TARGET, OPTIONS);
    expect(f?.tokens).toMatchObject({ kind: 'forecast', sampleSize: 5 });
    expect(f?.cost).toEqual({ kind: 'insufficient', currency: 'USD', actual: 2, sampleSize: 4 });
  });

  it('通貨が違う事例は費用に入れない', () => {
    const jpyPrices: TokenPrice[] = [
      {
        model: 'm1',
        effectiveFrom: '2026-01-01',
        currency: 'JPY',
        input: 1_000_000,
        output: 1_000_000,
      },
    ];
    // 事例は円に換算できるが、対象のCLI費用はUSD
    const records = [...fiveCases(), ...pricedTarget];
    const f = forecastUsage(records, TARGET, { ...OPTIONS, prices: jpyPrices });
    expect(f?.cost).toEqual({ kind: 'insufficient', currency: 'USD', actual: 2, sampleSize: 0 });
    expect(f?.tokens.kind).toBe('forecast');
  });

  it('対象の会話の費用が複数の通貨にまたがるときは、混ぜずに費用を出さない', () => {
    const jpyPrices: TokenPrice[] = [
      {
        model: 'm1',
        effectiveFrom: '2026-01-01',
        currency: 'JPY',
        input: 1_000_000,
        output: 1_000_000,
      },
    ];
    const mixed = conv({
      conversation: 'target',
      end: ASOF - 10 * MIN,
      turns: [{ tokens: 100, usd: 1 }, 100],
    });
    const f = forecastUsage([...fiveCases(), ...mixed], TARGET, { ...OPTIONS, prices: jpyPrices });
    expect(f?.cost).toEqual({ kind: 'mixedCurrency' });
    expect(f?.tokens.kind).toBe('forecast');
  });
});

describe('forecastUsage: 利用量を取れない・欠測と暫定値', () => {
  it('全部欠測（失敗や中断だけの会話）なら、トークンも費用も「利用量を取れない」で、欠測のターン数を返す', () => {
    const turns = conv({
      cli: 'antigravity',
      conversation: 'agy',
      end: ASOF - 10 * MIN,
      turns: [null, null, null],
    });
    const f = forecastUsage(
      turns,
      { cli: 'antigravity', account: 'a1', conversation: 'agy' },
      OPTIONS,
    );
    expect(f).toMatchObject({
      k: 3,
      actualTokens: 0,
      missingTurns: 3,
      tokens: { kind: 'noUsage' },
      cost: { kind: 'noUsage' },
    });
    expect(f?.model).toBeUndefined();
  });

  it('対象の会話の欠測と暫定値のターン数を返す。欠測は実績に含まないがkには数える', () => {
    const turns = conv({
      conversation: 'target',
      end: ASOF - 10 * MIN,
      turns: [100, null, 50],
    }).map((r, i) => (i === 2 ? { ...r, status: 'provisional' as const } : r));
    const f = forecastUsage([...fiveCases(), ...turns], TARGET, OPTIONS);
    expect(f).toMatchObject({ k: 3, actualTokens: 150, missingTurns: 1, provisionalTurns: 1 });
  });
});
