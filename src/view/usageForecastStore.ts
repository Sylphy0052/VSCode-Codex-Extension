import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageCli } from '../provider/turnUsageReport';
import {
  errorText,
  finiteCost,
  ID_MAX,
  MODEL_MAX,
  pruneDayFiles,
  readDayJsonl,
  type ReadTurnUsageOptions,
} from './turnUsageHistory';
import type { CostEstimate, ForecastRange, TokenEstimate, UsageForecast } from './usageForecast';
import { cleanText, dayFileName } from './workHistory';

/**
 * 会話の終了時の予測の保存（Issue #2440）。保存領域（`globalStorageUri`）の
 * `usage-forecast/YYYY-MM-DD.jsonl`へ、ターンが記録されるたびに1行追記する。
 *
 * - 書いた行は変えない。終わった会話は、最初に予測を出せた行と実績を比べて差を確かめる
 * - 保持日数は利用量の履歴（`turn-usage/`）と同じ。消す側も同じ設定を渡す
 * - 会話の本文・タイトル・アカウント名は残さない。残すのはID・モデル名・数値と、理由の種類だけ
 *
 * vscodeに依らない部分。
 */

export const USAGE_FORECAST_DIR_NAME = 'usage-forecast';
export const USAGE_FORECAST_VERSION = 1;

const CLIS: readonly UsageCli[] = ['claude', 'codex', 'antigravity'];
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
/** 保存できる件数・ターン数の上限。これを超える値は壊れた行とみなす。 */
const COUNT_MAX = 1_000_000_000;

/** jsonlの1行。 */
export interface StoredUsageForecast extends UsageForecast {
  v: 1;
}

export function usageForecastDir(globalStorageDir: string): string {
  return join(globalStorageDir, USAGE_FORECAST_DIR_NAME);
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= COUNT_MAX
    ? value
    : undefined;
}

function normalizeRange(raw: unknown): ForecastRange | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const f = raw as Record<string, unknown>;
  const q1 = finiteCost(f['q1']);
  const median = finiteCost(f['median']);
  const q3 = finiteCost(f['q3']);
  if (q1 === undefined || median === undefined || q3 === undefined) return undefined;
  // 四分位は小さい順に並ぶはず。崩れた行は捨てる
  return q1 <= median && median <= q3 ? { q1, median, q3 } : undefined;
}

function normalizeTokens(raw: unknown): TokenEstimate | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const f = raw as Record<string, unknown>;
  switch (f['kind']) {
    case 'forecast': {
      const range = normalizeRange(f['range']);
      const sampleSize = count(f['sampleSize']);
      return range === undefined || sampleSize === undefined
        ? undefined
        : { kind: 'forecast', range, sampleSize };
    }
    case 'insufficient': {
      const sampleSize = count(f['sampleSize']);
      return sampleSize === undefined ? undefined : { kind: 'insufficient', sampleSize };
    }
    case 'noUsage':
      return { kind: 'noUsage' };
    default:
      return undefined;
  }
}

function normalizeCost(raw: unknown): CostEstimate | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const f = raw as Record<string, unknown>;
  switch (f['kind']) {
    case 'forecast':
    case 'insufficient': {
      const currency = f['currency'];
      const actual = finiteCost(f['actual']);
      const sampleSize = count(f['sampleSize']);
      if (
        typeof currency !== 'string' ||
        !CURRENCY_PATTERN.test(currency) ||
        actual === undefined ||
        sampleSize === undefined
      ) {
        return undefined;
      }
      if (f['kind'] === 'insufficient') {
        return { kind: 'insufficient', currency, actual, sampleSize };
      }
      const range = normalizeRange(f['range']);
      return range === undefined
        ? undefined
        : { kind: 'forecast', currency, actual, range, sampleSize };
    }
    case 'noPrice':
      return { kind: 'noPrice' };
    case 'mixedCurrency':
      return { kind: 'mixedCurrency' };
    case 'noUsage':
      return { kind: 'noUsage' };
    default:
      return undefined;
  }
}

/** 形の合わない行は`undefined`。外部由来の文字列は1行化して長さを切る。 */
export function normalizeUsageForecast(input: unknown): StoredUsageForecast | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const raw = input as Record<string, unknown>;
  const cli = CLIS.find((c) => c === raw['cli']);
  const account =
    typeof raw['account'] === 'string' ? cleanText(raw['account'], ID_MAX) : undefined;
  const conversation =
    typeof raw['conversation'] === 'string' ? cleanText(raw['conversation'], ID_MAX) : undefined;
  const estimatedAt = raw['estimatedAt'];
  const k = count(raw['k']);
  const missingTurns = count(raw['missingTurns']);
  const provisionalTurns = count(raw['provisionalTurns']);
  const actualTokens = finiteCost(raw['actualTokens']);
  const tokens = normalizeTokens(raw['tokens']);
  const cost = normalizeCost(raw['cost']);
  if (
    cli === undefined ||
    account === undefined ||
    conversation === undefined ||
    typeof estimatedAt !== 'number' ||
    !Number.isFinite(estimatedAt) ||
    // 日付として表せない時刻は、日別のファイル名が作れない
    !Number.isFinite(new Date(estimatedAt).getTime()) ||
    k === undefined ||
    missingTurns === undefined ||
    provisionalTurns === undefined ||
    actualTokens === undefined ||
    tokens === undefined ||
    cost === undefined
  ) {
    return undefined;
  }
  const model = typeof raw['model'] === 'string' ? cleanText(raw['model'], MODEL_MAX) : undefined;
  return {
    v: USAGE_FORECAST_VERSION,
    cli,
    account,
    conversation,
    k,
    estimatedAt,
    model,
    actualTokens,
    missingTurns,
    provisionalTurns,
    tokens,
    cost,
  };
}

/** 予測の書き手。追記は1本の列に並べて順序を保ち、失敗は`onError`へ渡す（呼び出し側へ投げない）。 */
export class UsageForecastStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly globalStorageDir: string,
    private readonly onError: (message: string) => void,
  ) {}

  get dir(): string {
    return usageForecastDir(this.globalStorageDir);
  }

  append(forecast: UsageForecast): Promise<void> {
    let text: string;
    let fileName: string;
    try {
      const normalized = normalizeUsageForecast(forecast);
      if (normalized === undefined) {
        this.onError('終了時の予測を保存できませんでした: 形が合いません');
        return this.queue;
      }
      fileName = dayFileName(normalized.estimatedAt);
      // 先頭にも改行を置く。前回の書き込みが途中で切れて改行が無くても、この行を巻き込まない
      text = `\n${JSON.stringify(normalized)}\n`;
    } catch (e: unknown) {
      this.onError(`終了時の予測を保存できませんでした: ${errorText(e)}`);
      return this.queue;
    }
    this.queue = this.queue.then(async () => {
      try {
        await mkdir(this.dir, { recursive: true });
        await appendFile(join(this.dir, fileName), text, 'utf8');
      } catch (e: unknown) {
        this.onError(`終了時の予測を保存できませんでした: ${errorText(e)}`);
      }
    });
    return this.queue;
  }

  /** 保持期間を過ぎた日のファイルを消す。追記の列に並べて、消す前の追記を待つ。 */
  prune(now: number, retentionDays: number): Promise<number> {
    const result = this.queue.then(() =>
      pruneUsageForecasts(this.globalStorageDir, now, retentionDays),
    );
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export function pruneUsageForecasts(
  globalStorageDir: string,
  now: number,
  retentionDays: number,
): Promise<number> {
  return pruneDayFiles(usageForecastDir(globalStorageDir), now, retentionDays);
}

/** 保存した予測を読む。予測した時刻の古い順。壊れた行・形の合わない行は捨てる。 */
export function readUsageForecasts(
  globalStorageDir: string,
  options: ReadTurnUsageOptions = {},
): Promise<StoredUsageForecast[]> {
  return readDayJsonl(
    usageForecastDir(globalStorageDir),
    options,
    normalizeUsageForecast,
    (row) => row.estimatedAt,
  );
}
