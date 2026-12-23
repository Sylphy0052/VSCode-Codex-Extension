import { describe, expect, it } from 'vitest';
import {
  chooseModel,
  classifyNextRequest,
  priceOfModel,
  type AutoModelInput,
} from '../../src/view/autoModel';
import type { TaskAssessment } from '../../src/view/handoffRouter';
import type { TokenPrice } from '../../src/view/tokenHistory';

const DAY = '2026-12-20';
const price = (model: string, input: number, over: Partial<TokenPrice> = {}): TokenPrice => ({
  model,
  effectiveFrom: '2026-01-01',
  currency: 'USD',
  input,
  output: input * 5,
  cachedInput: input / 10,
  cacheWrite: input * 1.25,
  ...over,
});
const LIGHT = 'claude-sonnet-5-5';
const HEAVY = 'claude-opus-5-5';
const prices = [price(LIGHT, 2), price(HEAVY, 10)];

const task = (score: 0 | 2): TaskAssessment =>
  ({
    taskType: 'implementation',
    difficulty: score,
    scope: score,
    ambiguity: score,
    risk: 0,
    autonomy: 0,
    confidence: 0.9,
    reasons: [],
  }) as unknown as TaskAssessment;

const input = (over: Partial<AutoModelInput> = {}): AutoModelInput => ({
  settings: { light: LIGHT, heavy: HEAVY, budget: { amount: 5, currency: 'USD' } },
  current: LIGHT,
  assessment: task(0),
  contextTokens: 100_000,
  currentWindow: undefined,
  lastTurn: undefined,
  textLength: 0,
  usedPercent: undefined,
  prices,
  day: DAY,
  ...over,
});

describe('モデルの自動選択（Issue #2426）', () => {
  it('軽い作業は軽い方、重い作業は重い方を選ぶ', () => {
    expect(chooseModel(input())).toMatchObject({ kind: 'use', model: LIGHT });
    expect(chooseModel(input({ assessment: task(2) }))).toMatchObject({
      kind: 'use',
      model: HEAVY,
    });
  });

  it('モデルを変えないなら文脈はキャッシュの読み取り、変えるなら全文の書き直しで見積もる', () => {
    // 100,000×0.2 + 出力2,000×10 = 0.04、100,000×12.5 + 出力2,000×50 = 1.35（100万トークンあたり）
    const kept = chooseModel(input());
    const changed = chooseModel(input({ assessment: task(2) }));
    expect(kept.kind === 'use' && kept.estimatedCost.amount).toBeCloseTo(0.04);
    expect(changed.kind === 'use' && changed.estimatedCost.amount).toBeCloseTo(1.35);
  });

  it('直前のターンの利用量があれば、それを候補の単価で換算する', () => {
    const lastTurn = {
      inputTokens: 1_000,
      cachedInputTokens: 1_000_000,
      cacheWriteInputTokens: 10_000,
      outputTokens: 20_000,
      totalTokens: undefined,
    };
    const result = chooseModel(input({ lastTurn }));
    // 1,000×2 + 1,000,000×0.2 + 10,000×2.5 + 20,000×10
    expect(result.kind === 'use' && result.estimatedCost.amount).toBeCloseTo(0.427);
  });

  it('直前のターンの利用量がすべて0なら（圧縮の直後など）、今の文脈で見積もる', () => {
    const lastTurn = {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
    const result = chooseModel(input({ lastTurn }));
    expect(result.kind === 'use' && result.estimatedCost.amount).toBeCloseTo(0.04);
  });

  it('重い方が上限を超えれば軽い方にし、理由に残す', () => {
    const settings = { light: LIGHT, heavy: HEAVY, budget: { amount: 1, currency: 'USD' } };
    expect(chooseModel(input({ assessment: task(2), settings }))).toMatchObject({
      kind: 'use',
      model: LIGHT,
      reason: expect.stringContaining('上限の1.00 USDを超える') as string,
    });
  });

  it('どちらも上限を超えれば、送信を止める', () => {
    const settings = { light: LIGHT, heavy: HEAVY, budget: { amount: 0.01, currency: 'USD' } };
    expect(chooseModel(input({ settings })).kind).toBe('stop');
  });

  it.each([
    ['片方の単価が無い', [price(LIGHT, 2)]],
    ['通貨が違う', [price(LIGHT, 2), price(HEAVY, 10, { currency: 'JPY' })]],
    ['適用の開始前', [price(LIGHT, 2), price(HEAVY, 10, { effectiveFrom: '2027-01-01' })]],
  ])('%sなら、もう一方が使えても止める', (_name, given) => {
    expect(chooseModel(input({ prices: given })).kind).toBe('stop');
  });

  it('文脈が収まらないモデルは選ばない', () => {
    // 今のモデルは上限が分かっていて収まる。もう一方は200,000とみなすので収まらない
    const over = { contextTokens: 250_000, currentWindow: 1_000_000 };
    expect(chooseModel(input({ ...over, assessment: task(2) }))).toMatchObject({ model: LIGHT });
    expect(chooseModel(input({ ...over, currentWindow: undefined })).kind).toBe('stop');
  });

  it('利用枠を90%使うまでは重い方、それ以上は軽い方を先に試す', () => {
    const heavy = { assessment: task(2) };
    expect(chooseModel(input({ ...heavy, usedPercent: 89.9 }))).toMatchObject({ model: HEAVY });
    expect(chooseModel(input({ ...heavy, usedPercent: 90 }))).toMatchObject({ model: LIGHT });
  });

  it.each([
    ['disabled', '作業の分類が無効（Reflexモードがオフ）のため'],
    ['unsupported', '作業の分類に対応していない会話のため'],
    ['failed', '作業の分類に失敗したため'],
  ] as const)(
    '分類が無ければ（%s）今の重い方を保つか軽い方にし、理由を分けて示す',
    (assessment, why) => {
      expect(chooseModel(input({ assessment, current: HEAVY }))).toMatchObject({
        model: HEAVY,
        reason: `${why}、今のモデルを優先`,
      });
      expect(chooseModel(input({ assessment, current: 'claude-haiku-5-5' }))).toMatchObject({
        model: LIGHT,
        reason: `${why}、軽い作業用を優先`,
      });
    },
  );

  it('別名の単価は、合うモデルが1つのときだけ使う', () => {
    expect(priceOfModel('opus', prices, DAY)?.model).toBe(HEAVY);
    expect(priceOfModel('opus[1m]', prices, DAY)?.model).toBe(HEAVY);
    expect(priceOfModel('opus', [...prices, price('claude-opus-4-8', 8)], DAY)).toBeUndefined();
    expect(priceOfModel('default', prices, DAY)).toBeUndefined();
    expect(priceOfModel('', prices, DAY)).toBeUndefined();
  });

  it('分類には指示文を渡し、失敗と読めない応答は分類なしにする', async () => {
    const prompts: string[] = [];
    const deps = (text: string | undefined) => ({
      provider: 'claude' as const,
      conversationInference: 'cloud' as const,
      executable: 'claude',
      run: (_deps: unknown, prompt: string) => {
        prompts.push(prompt);
        return Promise.resolve(
          text === undefined
            ? { ok: false as const, reason: 'timeout' as const }
            : { ok: true as const, text },
        );
      },
    });
    const answer =
      '{"task_type":"bugfix","difficulty":1,"scope":0,"ambiguity":0,"risk":0,"autonomy":0,"confidence":0.8,"reasons":[]}';
    expect(await classifyNextRequest(deps(answer), '誤字を直して')).toMatchObject({
      taskType: 'bugfix',
    });
    expect(prompts[0]).toContain('誤字を直して');
    expect(await classifyNextRequest(deps(undefined), 'a')).toBeUndefined();
    expect(await classifyNextRequest(deps('わからない'), 'b')).toBeUndefined();
  });
});
