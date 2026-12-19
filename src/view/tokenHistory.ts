import type { ModelTurnUsage, TurnUsageRecord } from '../provider/turnUsageReport';

/**
 * 閉じた会話も含む期間別のトークン・費用の集計（Issue #2432）。vscodeに依らない。
 *
 * - 同じターン（CLI・アカウント参照・会話・ターンIDが同じ）は1件にする。確定値を暫定値・欠測より
 *   優先し、確定値どうしは後の行の値を使う。日付は最初に確定した時刻で決める
 * - 日付は指定したタイムゾーンの暦日。期間は開始日の0時から終了日の翌日0時の前まで
 * - トークンと費用は混ぜない。費用は通貨ごとに分け、換算できないターンは合計に足さず件数で示す
 * - 導入前の記録は無い。記録の始まり（`coverageStart`）より前の日は対象外として返す
 */

/** 100万トークンあたりの単価（設定`agent.missionControl.tokenPrices`の1件）。 */
export interface TokenPrice {
  model: string;
  /** 適用開始日（`YYYY-MM-DD`、含む）。ターンの日に有効なうち最も新しい単価を使う。 */
  effectiveFrom: string;
  /** 通貨コード（`USD`など）。 */
  currency: string;
  input: number;
  output: number;
  /** キャッシュ読み取り。省略時は`input`と同じ。 */
  cachedInput?: number | undefined;
  /** キャッシュ書き込み。省略時は`input`と同じ。 */
  cacheWrite?: number | undefined;
}

export interface TokenCounts {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** キャッシュを含む入力と出力の和。 */
  total: number;
}

export interface TokenHistoryBucket extends TokenCounts {
  /** `YYYY-MM-DD`（指定したタイムゾーン）。 */
  day: string;
  model: string;
  turns: number;
  /** 通貨ごとの費用。 */
  costs: Record<string, number>;
  /** 費用を出せなかったターンの数（合計に足していない）。 */
  unknownCostTurns: number;
}

export interface TokenHistoryResult {
  from: string;
  to: string;
  timeZone: string;
  days: string[];
  buckets: TokenHistoryBucket[];
  totals: TokenCounts & {
    turns: number;
    costs: Record<string, number>;
    unknownCostTurns: number;
  };
  currencies: string[];
  /** 利用量を取れなかったターン。モデルの指定に関わらず数える。 */
  missing: { turns: number };
  /** 途中で切れて、最後に見えた値（暫定値）だけで数えたターンの数。 */
  provisionalTurns: number;
  /** 記録の始まりより前にかかる日。一部または全部が記録前で、実際より少なく出る。 */
  uncoveredDays: string[];
}

/** 画面へ返す集計。期間内のモデル（絞り込みの選択肢）と記録の始まりを足したもの。 */
export interface LoadedTokenHistory extends TokenHistoryResult {
  models: string[];
  /** 記録の始まり（ms）。記録が無ければ`undefined`。 */
  coverageStart: number | undefined;
  /** 読めなかった日のファイルの数（権限・サイズ上限など）。その日の分は実際より少なく出る。 */
  unreadableFiles: number;
  /** この起動以降に、保存できなかった記録（追記の失敗）の数。期間に関わらず数える。 */
  unrecordedTurns: number;
}

export interface SumHistoryOptions {
  /** 開始日（`YYYY-MM-DD`、含む）。 */
  from: string;
  /** 終了日（`YYYY-MM-DD`、含む）。 */
  to: string;
  timeZone: string;
  /** 指定すると、そのモデルの行だけ数える。 */
  modelId?: string | undefined;
  prices?: readonly TokenPrice[] | undefined;
  /** 記録の始まり（ms）。分からなければ未指定（対象外の日を返さない）。 */
  coverageStart?: number | undefined;
}

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
/** 1回に集計できる日数の上限。 */
export const MAX_RANGE_DAYS = 3660;

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** `YYYY-MM-DD`として実在する日付か。 */
export function isValidDay(day: string): boolean {
  const m = DAY_PATTERN.exec(day);
  if (m === null) {
    return false;
  }
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === day;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

function zonedParts(ms: number, timeZone: string): Record<string, number> {
  const parts: Record<string, number> = {};
  for (const p of formatterFor(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return parts;
}

/** 時刻（ms）の、指定したタイムゾーンの暦日。 */
export function dayInZone(ms: number, timeZone: string): string {
  const p = zonedParts(ms, timeZone);
  return `${String(p['year']).padStart(4, '0')}-${String(p['month']).padStart(2, '0')}-${String(p['day']).padStart(2, '0')}`;
}

function offsetMs(ms: number, timeZone: string): number {
  const p = zonedParts(ms, timeZone);
  const asUtc = Date.UTC(
    p['year'] ?? 0,
    (p['month'] ?? 1) - 1,
    p['day'] ?? 1,
    p['hour'],
    p['minute'],
    p['second'],
  );
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** 指定したタイムゾーンで、その日の0時（ms）。 */
export function dayStartInZone(day: string, timeZone: string): number {
  const m = DAY_PATTERN.exec(day);
  const utc = Date.UTC(Number(m?.[1]), Number(m?.[2]) - 1, Number(m?.[3]));
  const first = utc - offsetMs(utc, timeZone);
  const second = utc - offsetMs(first, timeZone);
  return second;
}

function addDays(day: string, n: number): string {
  const m = DAY_PATTERN.exec(day);
  const d = new Date(Date.UTC(Number(m?.[1]), Number(m?.[2]) - 1, Number(m?.[3]) + n));
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): string[] {
  const days: string[] = [];
  // 上限を超えたか判れるよう、上限より1日多く数えて止める
  for (let day = from; day <= to && days.length <= MAX_RANGE_DAYS; day = addDays(day, 1)) {
    days.push(day);
  }
  return days;
}

const STATUS_RANK = { final: 2, provisional: 1, missing: 0 } as const;

export interface Turn {
  best: TurnUsageRecord;
  /** 日付を決める時刻。確定値があれば最初に確定した時刻、無ければ最初の行の時刻。 */
  at: number;
  firstFinalAt: number | undefined;
  firstAt: number;
}

/** 同じターンの行を1件にする。入力は時刻の古い順でなくてよい。 */
export function dedupe(records: readonly TurnUsageRecord[]): Turn[] {
  const turns = new Map<string, Turn>();
  const ordered = [...records].sort((a, b) => a.at - b.at);
  for (const record of ordered) {
    const key = JSON.stringify([record.cli, record.account, record.conversation, record.turnId]);
    const turn = turns.get(key);
    if (turn === undefined) {
      turns.set(key, {
        best: record,
        at: record.at,
        firstFinalAt: record.status === 'final' ? record.at : undefined,
        firstAt: record.at,
      });
      continue;
    }
    if (record.status === 'final') turn.firstFinalAt ??= record.at;
    // 同じ優先度なら後の行（時刻順に並べてあるので、`>=`で置き換える）
    if (STATUS_RANK[record.status] >= STATUS_RANK[turn.best.status]) turn.best = record;
  }
  return [...turns.values()].map((t) => ({ ...t, at: t.firstFinalAt ?? t.firstAt }));
}

function emptyCounts(): TokenCounts {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 };
}

export function rowCounts(row: ModelTurnUsage): TokenCounts {
  const input = row.inputTokens ?? 0;
  const cacheRead = row.cachedInputTokens ?? 0;
  const cacheWrite = row.cacheWriteInputTokens ?? 0;
  const output = row.outputTokens ?? 0;
  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    total: row.totalTokens ?? input + cacheRead + cacheWrite + output,
  };
}

function addCounts(into: TokenCounts, add: TokenCounts): void {
  into.input += add.input;
  into.cacheRead += add.cacheRead;
  into.cacheWrite += add.cacheWrite;
  into.output += add.output;
  into.total += add.total;
}

function addCost(costs: Record<string, number>, currency: string, amount: number): void {
  costs[currency] = (costs[currency] ?? 0) + amount;
}

/** ターンの日に有効な単価。モデルが同じで適用開始日が最も新しいもの。 */
export function priceFor(
  prices: readonly TokenPrice[],
  model: string,
  day: string,
): TokenPrice | undefined {
  let found: TokenPrice | undefined;
  for (const price of prices) {
    if (price.model !== model || price.effectiveFrom > day) continue;
    if (found === undefined || price.effectiveFrom > found.effectiveFrom) found = price;
  }
  return found;
}

/** 費用を出す。CLIが返した費用（USD）を優先し、無ければ単価で換算する。出せなければ`undefined`。 */
export function costOf(
  row: ModelTurnUsage,
  day: string,
  prices: readonly TokenPrice[],
): { currency: string; amount: number } | undefined {
  if (row.costUsd !== undefined) {
    return { currency: 'USD', amount: row.costUsd };
  }
  const price = priceFor(prices, row.model, day);
  if (price === undefined || row.inputTokens === undefined || row.outputTokens === undefined) {
    return undefined;
  }
  const amount =
    (row.inputTokens * price.input +
      (row.cachedInputTokens ?? 0) * (price.cachedInput ?? price.input) +
      (row.cacheWriteInputTokens ?? 0) * (price.cacheWrite ?? price.input) +
      row.outputTokens * price.output) /
    1_000_000;
  // 巨大な単価で桁あふれした値は、誤った金額を出さず費用不明に回す
  return Number.isFinite(amount) ? { currency: price.currency, amount } : undefined;
}

export function sumHistory(
  records: readonly TurnUsageRecord[],
  options: SumHistoryOptions,
): TokenHistoryResult {
  const { from, to, timeZone, modelId } = options;
  const prices = options.prices ?? [];
  // 呼び出し側の検証をすり抜けても、上限を超えて数えない
  const days = daysBetween(from, to).slice(0, MAX_RANGE_DAYS);
  const dayStart = days[0];
  const dayEnd = days[days.length - 1];
  const buckets = new Map<string, TokenHistoryBucket>();
  const totals: TokenHistoryResult['totals'] = {
    ...emptyCounts(),
    turns: 0,
    costs: {},
    unknownCostTurns: 0,
  };
  let missing = 0;
  let provisionalTurns = 0;
  for (const turn of dedupe(records)) {
    const day = dayInZone(turn.at, timeZone);
    if (dayStart === undefined || dayEnd === undefined || day < dayStart || day > dayEnd) {
      continue;
    }
    const { best } = turn;
    if (best.status === 'missing') {
      missing++;
      continue;
    }
    let counted = false;
    let unknownCost = false;
    for (const row of best.models) {
      if (modelId !== undefined && row.model !== modelId) continue;
      counted = true;
      const key = `${day}\n${row.model}`;
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = {
          day,
          model: row.model,
          ...emptyCounts(),
          turns: 0,
          costs: {},
          unknownCostTurns: 0,
        };
        buckets.set(key, bucket);
      }
      const counts = rowCounts(row);
      addCounts(bucket, counts);
      addCounts(totals, counts);
      bucket.turns++;
      const cost = costOf(row, day, prices);
      if (cost === undefined) {
        bucket.unknownCostTurns++;
        unknownCost = true;
      } else {
        addCost(bucket.costs, cost.currency, cost.amount);
        addCost(totals.costs, cost.currency, cost.amount);
      }
    }
    if (counted) {
      totals.turns++;
      if (unknownCost) totals.unknownCostTurns++;
      if (best.status === 'provisional') provisionalTurns++;
    }
  }
  const coverageStart = options.coverageStart;
  const uncoveredDays =
    coverageStart === undefined
      ? []
      : days.filter((day) => dayStartInZone(day, timeZone) < coverageStart);
  return {
    from,
    to,
    timeZone,
    days,
    buckets: [...buckets.values()].sort(
      (a, b) => a.day.localeCompare(b.day) || a.model.localeCompare(b.model),
    ),
    totals,
    currencies: Object.keys(totals.costs).sort(),
    missing: { turns: missing },
    provisionalTurns,
    uncoveredDays,
  };
}

const PRICE_MODEL_MAX = 80;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * 設定`agent.missionControl.tokenPrices`を読む。形の合わない項目は捨てる（単価が無いものとして
 * 費用不明に回る。0円とは扱わない）。
 */
export function parseTokenPrices(raw: unknown): TokenPrice[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const prices: TokenPrice[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const f = item as Record<string, unknown>;
    const model = typeof f['model'] === 'string' ? f['model'].trim() : '';
    const effectiveFrom = typeof f['effectiveFrom'] === 'string' ? f['effectiveFrom'] : '';
    const currency = typeof f['currency'] === 'string' ? f['currency'].trim().toUpperCase() : '';
    const input = nonNegative(f['input']);
    const output = nonNegative(f['output']);
    if (
      model === '' ||
      model.length > PRICE_MODEL_MAX ||
      !isValidDay(effectiveFrom) ||
      !CURRENCY_PATTERN.test(currency) ||
      input === undefined ||
      output === undefined
    ) {
      continue;
    }
    prices.push({
      model,
      effectiveFrom,
      currency,
      input,
      output,
      cachedInput: nonNegative(f['cachedInput']),
      cacheWrite: nonNegative(f['cacheWrite']),
    });
  }
  return prices;
}
