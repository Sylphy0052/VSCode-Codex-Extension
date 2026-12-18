import { dayInZone } from '../../view/tokenHistory';

/** 期間別のトークン・費用（Issue #2432）の表示用の整形。 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** 既定の期間（今日を含む日数）。 */
export const DEFAULT_RANGE_DAYS = 7;

export function formatTokenCount(count: number): string {
  return Math.round(count).toLocaleString('ja-JP');
}

/** 通貨ごとの金額。コードが通貨として使えない場合は数値とコードをそのまま並べる。 */
export function formatCost(currency: string, amount: number): string {
  try {
    return new Intl.NumberFormat('ja-JP', {
      style: 'currency',
      currency,
      maximumFractionDigits: currency === 'JPY' ? 0 : 4,
    }).format(amount);
  } catch {
    return `${amount.toFixed(4)} ${currency}`;
  }
}

/** ブラウザーの既定のタイムゾーン。取れなければUTC。 */
export function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** 選べるタイムゾーン。実行環境の一覧に既定を足して重複を除く。 */
export function timeZoneChoices(current: string): string[] {
  let all: string[] = [];
  try {
    all =
      (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.(
        'timeZone',
      ) ?? [];
  } catch {
    all = [];
  }
  return [...new Set([current, 'UTC', 'Asia/Tokyo', ...all])];
}

/** 既定の期間: 指定したタイムゾーンの今日を終了日とし、`days`日分さかのぼる。 */
export function defaultRange(
  now: number,
  timeZone: string,
  days: number = DEFAULT_RANGE_DAYS,
): { from: string; to: string } {
  return {
    to: dayInZone(now, timeZone),
    from: dayInZone(now - (days - 1) * DAY_MS, timeZone),
  };
}

/** 費用を並べる。通貨ごとに分け、無ければ「—」。 */
export function formatCosts(costs: Record<string, number>): string {
  const entries = Object.entries(costs).sort(([a], [b]) => a.localeCompare(b));
  return entries.length === 0
    ? '—'
    : entries.map(([currency, amount]) => formatCost(currency, amount)).join(' / ');
}
