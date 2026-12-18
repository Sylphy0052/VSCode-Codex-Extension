import {
  dayStartInZone,
  sumHistory,
  type LoadedTokenHistory,
  type TokenPrice,
} from './tokenHistory';
import { firstTurnUsageAt, readTurnUsage, unrecordedTurnCount } from './turnUsageHistory';
import { retentionCutoff } from './workHistory';

/** 期間別の集計の問い合わせ（Issue #2432）。日付・タイムゾーンは呼び出し側で検証済み。 */
export interface TokenHistoryQuery {
  from: string;
  to: string;
  timeZone: string;
  modelId?: string | undefined;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * 期間の前後に余分に読む日数。同じターンの再送が日をまたいで届いても、最初に確定した行を
 * 落とさないため（日付はその行の時刻で決める）。
 */
const READ_MARGIN_DAYS = 7;

/** 保存領域の`turn-usage/`を読み、指定した期間・タイムゾーンで日別・モデル別に集計する。 */
export async function loadTokenHistory(
  globalStorageDir: string,
  query: TokenHistoryQuery,
  prices: readonly TokenPrice[],
  now: number,
  retentionDays: number,
): Promise<LoadedTokenHistory> {
  const { from, to, timeZone, modelId } = query;
  const since = dayStartInZone(from, timeZone) - READ_MARGIN_DAYS * DAY_MS;
  const until = dayStartInZone(to, timeZone) + (READ_MARGIN_DAYS + 1) * DAY_MS;
  let unreadableFiles = 0;
  const [records, first] = await Promise.all([
    readTurnUsage(globalStorageDir, { since, until, onSkip: () => unreadableFiles++ }),
    firstTurnUsageAt(globalStorageDir),
  ]);
  const cutoff = retentionCutoff(now, retentionDays);
  const coverageStart = first === undefined ? undefined : Math.max(first, cutoff);
  const options = { from, to, timeZone, prices, coverageStart };
  const all = sumHistory(records, options);
  const models = [...new Set(all.buckets.map((b) => b.model))].sort();
  const result = modelId === undefined ? all : sumHistory(records, { ...options, modelId });
  return {
    ...result,
    models,
    coverageStart,
    unreadableFiles,
    unrecordedTurns: unrecordedTurnCount(),
  };
}
