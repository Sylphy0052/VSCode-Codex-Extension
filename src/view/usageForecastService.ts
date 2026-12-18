import type { TurnUsageReport } from '../provider/turnUsageReport';
import type { TokenPrice } from './tokenHistory';
import { firstTurnUsageAt, readTurnUsage } from './turnUsageHistory';
import {
  ENDED_AFTER_MS,
  FORECAST_WINDOW_DAYS,
  forecastUsage,
  prepareForecast,
  UNKNOWN_CONVERSATION,
  type LoadedUsageForecast,
  type UsageForecast,
  type UsageForecastItem,
  type UsageForecastLimits,
} from './usageForecast';
import { readUsageForecasts, type UsageForecastStore } from './usageForecastStore';
import { retentionCutoff } from './workHistory';

/**
 * 終了時の予測の計算・保存・画面への返し方（Issue #2440）。vscodeに依らない。
 * 予測は表示だけに使い、作業の停止や通知の条件にしない。
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** ホストのタイムゾーン。単価の適用日の判定に使う。取れなければUTC。 */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export interface UsageForecastSettings {
  prices: readonly TokenPrice[];
  retentionDays: number;
}

export interface UsageForecastRunnerDeps {
  globalStorageDir: string;
  store: UsageForecastStore;
  settings: () => UsageForecastSettings;
  onError: (message: string) => void;
  timeZone?: string | undefined;
}

/**
 * ターンの利用量が記録されるたびに、その時点の予測を計算して保存する。
 * 利用量の記録（同期の追記）の後に非同期で、1本の列に並べて走らせる。失敗は`onError`に渡すだけで、
 * ターンの処理も利用量の記録も止めない。同じ会話の待ちが重なったら、最新の1件だけ計算する
 * （計算は走るときに最新の記録を読むので、古い待ちを捨ててよい）。
 */
export class UsageForecastRunner {
  private chain: Promise<void> = Promise.resolve();
  private readonly pending = new Map<string, TurnUsageReport>();
  private stopped = false;

  constructor(private readonly deps: UsageForecastRunnerDeps) {}

  enqueue(report: TurnUsageReport): void {
    if (this.stopped || report.conversation === UNKNOWN_CONVERSATION) return;
    const key = JSON.stringify([report.cli, report.account, report.conversation]);
    const waiting = this.pending.has(key);
    this.pending.set(key, report);
    if (waiting) return;
    this.chain = this.chain.then(() => this.run(key));
  }

  /** 以後は計算も保存もしない。走っている分は、書き込みの前に止まる。 */
  stop(): void {
    this.stopped = true;
    this.pending.clear();
  }

  /** 待っている計算が全部終わるまで待つ（テストと終了処理用）。 */
  idle(): Promise<void> {
    return this.chain;
  }

  private async run(key: string): Promise<void> {
    const report = this.pending.get(key);
    this.pending.delete(key);
    if (report === undefined || this.stopped) return;
    try {
      const { globalStorageDir, store } = this.deps;
      const settings = this.deps.settings();
      const asOf = report.at;
      const [records, first] = await Promise.all([
        readTurnUsage(globalStorageDir, {
          since: asOf - FORECAST_WINDOW_DAYS * DAY_MS,
          until: asOf + 1,
        }),
        firstTurnUsageAt(globalStorageDir),
      ]);
      const cutoff = retentionCutoff(asOf, settings.retentionDays);
      const forecast = forecastUsage(records, report, {
        asOf,
        timeZone: this.deps.timeZone ?? localTimeZone(),
        prices: settings.prices,
        coverageStart: first === undefined ? undefined : Math.max(first, cutoff),
      });
      if (forecast === undefined || this.stopped) return;
      await store.append(forecast);
    } catch (e: unknown) {
      this.deps.onError(
        `終了時の予測を計算できませんでした: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

export const DEFAULT_FORECAST_LIMITS: UsageForecastLimits = { active: 50, ended: 20 };

function keyOf(f: { cli: string; account: string; conversation: string }): string {
  return JSON.stringify([f.cli, f.account, f.conversation]);
}

/**
 * 進行中の会話（最後のターンから24時間未満）は現在時刻で計算し直し、終わった会話は保存した
 * 予測から、最初に出せた予測と最終の実績を返す。保存行が無い終わった会話は出さない。
 */
export async function loadUsageForecasts(
  globalStorageDir: string,
  settings: UsageForecastSettings,
  now: number,
  options: { timeZone?: string | undefined; limits?: UsageForecastLimits | undefined } = {},
): Promise<LoadedUsageForecast> {
  const limits = options.limits ?? DEFAULT_FORECAST_LIMITS;
  const since = now - FORECAST_WINDOW_DAYS * DAY_MS;
  const [records, stored, first] = await Promise.all([
    readTurnUsage(globalStorageDir, { since, until: now + 1 }),
    readUsageForecasts(globalStorageDir, { since }),
    firstTurnUsageAt(globalStorageDir),
  ]);
  const cutoff = retentionCutoff(now, settings.retentionDays);
  const prepared = prepareForecast(records, {
    asOf: now,
    timeZone: options.timeZone ?? localTimeZone(),
    prices: settings.prices,
    coverageStart: first === undefined ? undefined : Math.max(first, cutoff),
  });
  const conversations = prepared.conversations();
  const lastAtOf = new Map<string, number>(conversations.map((c) => [keyOf(c), c.lastAt]));

  const activeAll = conversations.filter((c) => now - c.lastAt < ENDED_AFTER_MS);
  const items: UsageForecastItem[] = [];
  for (const summary of activeAll.slice(0, limits.active)) {
    const forecast = prepared.forecast(summary);
    if (forecast !== undefined) {
      items.push({ state: 'active', lastAt: summary.lastAt, forecast });
    }
  }

  const rowsByKey = new Map<string, UsageForecast[]>();
  for (const row of stored) {
    const rows = rowsByKey.get(keyOf(row));
    if (rows === undefined) rowsByKey.set(keyOf(row), [row]);
    else rows.push(row);
  }
  const ended: Array<Extract<UsageForecastItem, { state: 'ended' }>> = [];
  for (const [key, rows] of rowsByKey) {
    const last = rows[rows.length - 1];
    if (last === undefined) continue;
    const lastAt = lastAtOf.get(key) ?? last.estimatedAt;
    if (now - lastAt < ENDED_AFTER_MS) continue;
    // 最後のターンの予測は、閉じる・Reloadと重なると保存されない。実績は利用量の記録から数え直す。
    // 記録が保持期間や90日の境目で欠けてターンが減っていれば、保存行の方を使う
    const recounted = prepared.forecast(last);
    ended.push({
      state: 'ended',
      lastAt,
      first: rows.find((r) => r.tokens.kind === 'forecast'),
      last,
      final: recounted !== undefined && recounted.k >= last.k ? recounted : last,
    });
  }
  ended.sort((a, b) => b.lastAt - a.lastAt);
  items.push(...ended.slice(0, limits.ended));
  return {
    items,
    omitted: {
      active: Math.max(0, activeAll.length - limits.active),
      ended: Math.max(0, ended.length - limits.ended),
    },
  };
}
