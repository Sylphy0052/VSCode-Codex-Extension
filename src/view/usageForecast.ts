import type { ModelTurnUsage, TurnUsageRecord, UsageCli } from '../provider/turnUsageReport';
import { costOf, dayInZone, dedupe, rowCounts, type TokenPrice } from './tokenHistory';

/**
 * 会話が終わるときのトークン数・費用の予測（Issue #2440）。vscodeにもファイルにも依らない。
 *
 * 予測の単位は会話（CLI・アカウント参照・会話IDの組）。いま終わったターンの数をkとし、
 * 過去の会話が「k+1ターン目から最後まで」に使った量（残り）の中央値と四分位範囲を、
 * いまの会話のここまでの実績に足す。
 *
 * - 事例にするのは、同じCLIで、kターン目までに最も多くトークンを使ったモデルが同じ会話。
 *   アカウントは問わない。いまの会話自身は入れない
 * - 最後のターンから24時間たった会話を、終わったものとして事例にする
 * - 予測時点（`asOf`）より後の記録は、重複除去の前に捨てる。後から大きな消費が増えても、
 *   その時点の予測は変わらない
 * - 事例は予測時点の90日前までの記録に限る。記録の始まり（導入時・保持日数の境目・90日前の
 *   うち最も新しい時刻）から24時間以内に最初のターンがある会話は、先頭のターンが欠けて
 *   kがずれている可能性があるので入れない
 * - k+1ターン目以降に欠測がある会話は入れない。欠測のターンもkには数える
 * - 会話IDが`unknown`の記録は別々の会話が混ざるので、対象にも事例にも入れない
 * - トークンと費用は別々に予測し、別々に理由を持つ。費用は、事例の残りの費用が全部分かり、
 *   通貨がいまの会話と同じものだけを使う
 */

/** 予測を出すのに要る事例の件数。これ未満は「事例不足」。 */
export const MIN_FORECAST_SAMPLES = 5;
/** 事例にする記録の範囲（予測時点から何日前まで）。 */
export const FORECAST_WINDOW_DAYS = 90;
/** 最後のターンからこれだけたった会話を、終わったものとする。 */
export const ENDED_AFTER_MS = 24 * 60 * 60 * 1000;
/** 記録の始まりからこの時間以内に最初のターンがある会話は、事例にしない。 */
export const COVERAGE_MARGIN_MS = 24 * 60 * 60 * 1000;
/** 別々の会話が混ざるので扱わない会話ID。 */
export const UNKNOWN_CONVERSATION = 'unknown';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ForecastTarget {
  cli: UsageCli;
  account: string;
  conversation: string;
}

/** 実績に残りを足した、終了時の値の範囲。 */
export interface ForecastRange {
  q1: number;
  median: number;
  q3: number;
}

export type TokenEstimate =
  | { kind: 'forecast'; range: ForecastRange; sampleSize: number }
  /** 事例が`MIN_FORECAST_SAMPLES`件に満たない。 */
  | { kind: 'insufficient'; sampleSize: number }
  /** 利用量を1件も取れていない（全部欠測。Antigravityなど）。 */
  | { kind: 'noUsage' };

export type CostEstimate =
  | {
      kind: 'forecast';
      currency: string;
      /** ここまでの費用。 */
      actual: number;
      range: ForecastRange;
      sampleSize: number;
    }
  | { kind: 'insufficient'; currency: string; actual: number; sampleSize: number }
  /** いまの会話に、CLIの費用も単価も無いターンがある。 */
  | { kind: 'noPrice' }
  /** いまの会話の費用が複数の通貨にまたがる。混ぜない。 */
  | { kind: 'mixedCurrency' }
  | { kind: 'noUsage' };

export interface UsageForecast extends ForecastTarget {
  /** 予測時点で終わっていたターンの数。欠測も数える。 */
  k: number;
  /** 予測した時刻（ms）。`asOf`と同じ。 */
  estimatedAt: number;
  /** kターン目までに最も多くトークンを使ったモデル。基準にした事例の絞り込みに使う。 */
  model?: string | undefined;
  /** ここまでのトークン数（欠測のターンは含まない）。 */
  actualTokens: number;
  /** 実績に含んでいない（利用量を取れなかった）ターンの数。 */
  missingTurns: number;
  /** 途中で切れて、最後に見えた値（暫定値）で数えたターンの数。 */
  provisionalTurns: number;
  tokens: TokenEstimate;
  cost: CostEstimate;
}

export interface ForecastOptions {
  /** 予測時点（ms）。これより後の記録は捨てる。 */
  asOf: number;
  /** 単価の適用日の判定に使うタイムゾーン。実績はターンの日、過去の会話の残りは予測時点の日の単価を使う。 */
  timeZone: string;
  prices?: readonly TokenPrice[] | undefined;
  /** 記録の始まり（ms）。分からなければ未指定。 */
  coverageStart?: number | undefined;
}

export interface ConversationSummary extends ForecastTarget {
  turns: number;
  /** 最後のターンの時刻（ms）。 */
  lastAt: number;
}

export interface PreparedForecast {
  /** 予測時点までに記録のある会話。最後のターンが新しい順。 */
  conversations(): ConversationSummary[];
  /** 会話が無い・会話IDが`unknown`なら`undefined`。 */
  forecast(target: ForecastTarget): UsageForecast | undefined;
}

interface ForecastTurn {
  at: number;
  /** 利用量を取れなかった（欠測、またはモデルの行が無い）。 */
  missing: boolean;
  provisional: boolean;
  rows: readonly ModelTurnUsage[];
}

interface ConversationTurns extends ForecastTarget {
  turns: ForecastTurn[];
}

function conversationKey(target: ForecastTarget): string {
  return JSON.stringify([target.cli, target.account, target.conversation]);
}

function groupConversations(
  records: readonly TurnUsageRecord[],
  asOf: number,
  windowStart: number,
): Map<string, ConversationTurns> {
  // 予測時点より後の行は、確定値の再送であっても重複除去の前に捨てる
  const visible = records.filter(
    (r) => r.at <= asOf && r.at >= windowStart && r.conversation !== UNKNOWN_CONVERSATION,
  );
  const groups = new Map<string, ConversationTurns>();
  for (const turn of dedupe(visible)) {
    const { cli, account, conversation } = turn.best;
    const key = conversationKey({ cli, account, conversation });
    let group = groups.get(key);
    if (group === undefined) {
      group = { cli, account, conversation, turns: [] };
      groups.set(key, group);
    }
    const missing = turn.best.status === 'missing' || turn.best.models.length === 0;
    group.turns.push({
      at: turn.at,
      missing,
      provisional: !missing && turn.best.status === 'provisional',
      rows: turn.best.models,
    });
  }
  for (const group of groups.values()) group.turns.sort((a, b) => a.at - b.at);
  return groups;
}

function turnTokens(turn: ForecastTurn): number {
  return turn.rows.reduce((sum, row) => sum + rowCounts(row).total, 0);
}

/** 先頭から並べたターンのうち、最も多くトークンを使ったモデル。同じ量なら名前の順が先のもの。 */
function dominantModel(turns: readonly ForecastTurn[]): string | undefined {
  const totals = new Map<string, number>();
  for (const turn of turns) {
    if (turn.missing) continue;
    for (const row of turn.rows) {
      totals.set(row.model, (totals.get(row.model) ?? 0) + rowCounts(row).total);
    }
  }
  let best: string | undefined;
  let bestTotal = -1;
  for (const [model, total] of totals) {
    if (total > bestTotal || (total === bestTotal && best !== undefined && model < best)) {
      best = model;
      bestTotal = total;
    }
  }
  return best;
}

/** 1ターンの費用を通貨ごとに。1行でも費用が分からなければ`undefined`。 */
function turnCosts(
  turn: ForecastTurn,
  day: string,
  prices: readonly TokenPrice[],
): Record<string, number> | undefined {
  const costs: Record<string, number> = {};
  for (const row of turn.rows) {
    const cost = costOf(row, day, prices);
    if (cost === undefined) return undefined;
    costs[cost.currency] = (costs[cost.currency] ?? 0) + cost.amount;
  }
  return costs;
}

/** 昇順に並べた値の分位点。線形補間（両端を含む方式）。 */
function quantile(sorted: readonly number[], p: number): number {
  const pos = (sorted.length - 1) * p;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  const lo = sorted[lower] ?? 0;
  const hi = sorted[upper] ?? lo;
  return lo + (hi - lo) * (pos - lower);
}

function rangeOf(remaining: readonly number[], actual: number): ForecastRange {
  const sorted = [...remaining].sort((a, b) => a - b);
  return {
    q1: actual + quantile(sorted, 0.25),
    median: actual + quantile(sorted, 0.5),
    q3: actual + quantile(sorted, 0.75),
  };
}

export function prepareForecast(
  records: readonly TurnUsageRecord[],
  options: ForecastOptions,
): PreparedForecast {
  const { asOf, timeZone } = options;
  const prices = options.prices ?? [];
  const windowStart = asOf - FORECAST_WINDOW_DAYS * DAY_MS;
  const effectiveStart = Math.max(options.coverageStart ?? windowStart, windowStart);
  const groups = groupConversations(records, asOf, windowStart);
  const day = dayInZone(asOf, timeZone);

  const forecast = (target: ForecastTarget): UsageForecast | undefined => {
    const own = groups.get(conversationKey(target));
    if (own === undefined || own.turns.length === 0) return undefined;
    const k = own.turns.length;
    const usable = own.turns.filter((t) => !t.missing);
    const base = {
      cli: target.cli,
      account: target.account,
      conversation: target.conversation,
      k,
      estimatedAt: asOf,
      missingTurns: k - usable.length,
      provisionalTurns: usable.filter((t) => t.provisional).length,
    };
    if (usable.length === 0) {
      return {
        ...base,
        actualTokens: 0,
        tokens: { kind: 'noUsage' },
        cost: { kind: 'noUsage' },
      };
    }
    const model = dominantModel(own.turns);
    const actualTokens = usable.reduce((sum, t) => sum + turnTokens(t), 0);

    // いまの会話の費用。費用の分からないターンがあれば単価不明、複数通貨なら混ぜない
    const ownCosts: Record<string, number> = {};
    let costUnknown = false;
    for (const turn of usable) {
      // 実績は期間別の集計（Issue #2432）と同じく、ターンの日の単価で換算する
      const costs = turnCosts(turn, dayInZone(turn.at, timeZone), prices);
      if (costs === undefined) {
        costUnknown = true;
        continue;
      }
      for (const [currency, amount] of Object.entries(costs)) {
        ownCosts[currency] = (ownCosts[currency] ?? 0) + amount;
      }
    }
    const currencies = Object.keys(ownCosts);
    const ownCurrency = currencies.length === 1 ? currencies[0] : undefined;
    const ownCurrencyAmount = ownCurrency === undefined ? 0 : (ownCosts[ownCurrency] ?? 0);

    const tokenSamples: number[] = [];
    const costSamples: number[] = [];
    for (const other of groups.values()) {
      const first = other.turns[0];
      const last = other.turns[other.turns.length - 1];
      if (
        first === undefined ||
        last === undefined ||
        conversationKey(other) === conversationKey(target) ||
        other.cli !== target.cli ||
        other.turns.length < k ||
        asOf - last.at < ENDED_AFTER_MS ||
        first.at <= effectiveStart + COVERAGE_MARGIN_MS ||
        dominantModel(other.turns.slice(0, k)) !== model
      ) {
        continue;
      }
      const remaining = other.turns.slice(k);
      if (remaining.some((t) => t.missing)) continue;
      tokenSamples.push(remaining.reduce((sum, t) => sum + turnTokens(t), 0));
      const remainingCosts: Record<string, number> = {};
      let known = true;
      for (const turn of remaining) {
        const costs = turnCosts(turn, day, prices);
        if (costs === undefined) {
          known = false;
          break;
        }
        for (const [currency, amount] of Object.entries(costs)) {
          remainingCosts[currency] = (remainingCosts[currency] ?? 0) + amount;
        }
      }
      if (!known || ownCurrency === undefined) continue;
      const remainingCurrencies = Object.keys(remainingCosts);
      if (remainingCurrencies.length === 0) {
        costSamples.push(0);
      } else if (remainingCurrencies.length === 1 && remainingCurrencies[0] === ownCurrency) {
        costSamples.push(remainingCosts[ownCurrency] ?? 0);
      }
    }

    const tokens: TokenEstimate =
      tokenSamples.length >= MIN_FORECAST_SAMPLES
        ? {
            kind: 'forecast',
            range: rangeOf(tokenSamples, actualTokens),
            sampleSize: tokenSamples.length,
          }
        : { kind: 'insufficient', sampleSize: tokenSamples.length };

    let cost: CostEstimate;
    if (costUnknown) {
      cost = { kind: 'noPrice' };
    } else if (ownCurrency === undefined) {
      cost = { kind: 'mixedCurrency' };
    } else if (costSamples.length >= MIN_FORECAST_SAMPLES) {
      cost = {
        kind: 'forecast',
        currency: ownCurrency,
        actual: ownCurrencyAmount,
        range: rangeOf(costSamples, ownCurrencyAmount),
        sampleSize: costSamples.length,
      };
    } else {
      cost = {
        kind: 'insufficient',
        currency: ownCurrency,
        actual: ownCurrencyAmount,
        sampleSize: costSamples.length,
      };
    }
    return { ...base, model, actualTokens, tokens, cost };
  };

  const conversations = (): ConversationSummary[] =>
    [...groups.values()]
      .flatMap((g) => {
        const last = g.turns[g.turns.length - 1];
        return last === undefined
          ? []
          : [
              {
                cli: g.cli,
                account: g.account,
                conversation: g.conversation,
                turns: g.turns.length,
                lastAt: last.at,
              },
            ];
      })
      .sort((a, b) => b.lastAt - a.lastAt);

  return { conversations, forecast };
}

/** 1つの会話の予測。会話が無い・会話IDが`unknown`なら`undefined`。 */
export function forecastUsage(
  records: readonly TurnUsageRecord[],
  target: ForecastTarget,
  options: ForecastOptions,
): UsageForecast | undefined {
  if (target.conversation === UNKNOWN_CONVERSATION) return undefined;
  return prepareForecast(records, options).forecast(target);
}

/** 画面へ返す1会話。 */
export type UsageForecastItem =
  | {
      state: 'active';
      lastAt: number;
      /** 現在時刻で計算し直した予測。 */
      forecast: UsageForecast;
    }
  | {
      state: 'ended';
      lastAt: number;
      /** 最初にトークンの予測を出せた保存行。出せたことが無ければ`undefined`。 */
      first: UsageForecast | undefined;
      /** 最後の保存行。予測を出せたことが無い会話の、その理由に使う。 */
      last: UsageForecast;
      /**
       * 最終の実績。利用量の記録から数え直し、記録が消えていれば最後の保存行を使う。終わった後に
       * 計算した値なので、`tokens`・`cost`の見込みは画面に出さない（実績と欠測の数だけを使う）。
       */
      final: UsageForecast;
    };

export interface LoadedUsageForecast {
  /** 進行中を先に、それぞれ最後のターンが新しい順。 */
  items: UsageForecastItem[];
  /** 上限を超えて省いた会話の数。 */
  omitted: { active: number; ended: number };
}

export interface UsageForecastLimits {
  active: number;
  ended: number;
}
