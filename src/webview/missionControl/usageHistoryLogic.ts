import { formatElapsed, formatSkillTime } from './logic';
import type { McUsageHistoryPoint, McUsageHistorySeries } from './protocol';

/**
 * 利用枠の推移グラフ（Issue #2176）の座標と表記。DOMに依らない計算だけを置き、単体テストから
 * 呼べるようにする。
 */

/** 描画範囲（SVGのviewBox上の座標）。 */
export interface PlotArea {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** `YYYY-MM-DD`を`M/D`にする。形が違えばそのまま返す。 */
export function formatDayLabel(day: string): string {
  const match = /^\d{4}-(\d{2})-(\d{2})$/u.exec(day);
  if (match === null) {
    return day;
  }
  return `${String(Number(match[1]))}/${String(Number(match[2]))}`;
}

/** 時刻を`M/D HH:MM`（地方時）にする。 */
export function formatPointTime(at: number): string {
  const date = new Date(at);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${String(date.getMonth() + 1)}/${String(date.getDate())} ${hh}:${mm}`;
}

/** 時刻のx座標。期間の外は端へ寄せる。 */
export function timeToX(at: number, since: number, until: number, area: PlotArea): number {
  const span = until - since;
  if (span <= 0) {
    return area.left + area.width;
  }
  const ratio = Math.min(Math.max((at - since) / span, 0), 1);
  return round1(area.left + ratio * area.width);
}

/** 使用率（%）のy座標。0〜100%の外は端へ寄せる。 */
export function percentToY(percent: number, area: PlotArea): number {
  const ratio = Math.min(Math.max(percent / 100, 0), 1);
  return round1(area.top + (1 - ratio) * area.height);
}

/** 区切り1つ分の折れ線（`<polyline points>`の値）。 */
export function segmentPoints(
  segment: readonly McUsageHistoryPoint[],
  since: number,
  until: number,
  area: PlotArea,
): string {
  return segment
    .map(
      (p) =>
        `${String(timeToX(p.at, since, until, area))},${String(percentToY(p.usedPercent, area))}`,
    )
    .join(' ');
}

/** 最後の点。点が無ければ`undefined`。 */
export function latestPoint(series: McUsageHistorySeries): McUsageHistoryPoint | undefined {
  for (let i = series.segments.length - 1; i >= 0; i -= 1) {
    const segment = series.segments[i];
    const last = segment?.[segment.length - 1];
    if (last !== undefined) {
      return last;
    }
  }
  return undefined;
}

/** 期間内の使用率の最大値。点が無ければ`undefined`。 */
export function maxPercent(series: McUsageHistorySeries): number | undefined {
  let max: number | undefined;
  for (const segment of series.segments) {
    for (const point of segment) {
      if (max === undefined || point.usedPercent > max) {
        max = point.usedPercent;
      }
    }
  }
  return max;
}

/** 日別の棒の高さの基準。最大値を10%刻みで切り上げる（小さな値を大きく見せすぎない）。 */
export function dailyScale(daily: readonly number[]): number {
  const max = Math.max(0, ...daily);
  return Math.max(10, Math.ceil(max / 10) * 10);
}

/** 期間内の日別の使用量の合計（小数1桁）。 */
export function dailyTotal(daily: readonly number[]): number {
  return round1(daily.reduce((sum, value) => sum + value, 0));
}

/** `12.5%`のような表記。整数は小数を付けない。 */
export function formatPercent(value: number): string {
  return `${String(round1(value))}%`;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 曜日・時刻ごとの傾向からの到達予測（Issue #2181）。保存した履歴から「曜日×時」ごとの使用率の
 * 上がり方（%/時間）を学び、最新の点から先へ1時間ずつ足して100%に届く時刻を探す。
 */

const HOUR_MS = 60 * 60 * 1000;
/** 傾向を出すのに要る履歴の長さ。取得は28日分（27日前の0時から今）なので、実データのspanは28日に届かない。ほぼ4週間分あれば出す。 */
export const MIN_TREND_SPAN_MS = 26 * 24 * HOUR_MS;
/** 傾向を出すのに要る、観測のある「曜日×時」の枠の数（全168枠のうち）。 */
export const MIN_TREND_BUCKETS = 24;
/** 点の間隔がこれを超えたら（記録が途切れている）、その間は学習に使わない。 */
const MAX_LEARN_GAP_MS = 6 * HOUR_MS;

/** 傾向からの到達予測。 */
export interface McTrendForecast {
  /** 100%に届く見込みの時刻（ms）。窓が終わるまでに届かない見込みなら無い。 */
  reachAt?: number | undefined;
  /** 窓の終わりの使用率の見込み（%）。窓の長さが分からなければ無い。 */
  atEndPercent?: number | undefined;
}

function bucketOf(at: number): number {
  const date = new Date(at);
  return date.getDay() * 24 + date.getHours();
}

/** 「曜日×時」ごとの使用率の上がり方（%/時間）。観測の無い枠は`undefined`。 */
export function learnHourlyRates(series: McUsageHistorySeries): (number | undefined)[] {
  const gained = new Array<number>(168).fill(0);
  const hours = new Array<number>(168).fill(0);
  for (const segment of series.segments) {
    for (let i = 1; i < segment.length; i += 1) {
      const a = segment[i - 1];
      const b = segment[i];
      if (a === undefined || b === undefined) {
        continue;
      }
      const gap = b.at - a.at;
      if (!(gap > 0) || gap > MAX_LEARN_GAP_MS) {
        continue;
      }
      const delta = Math.max(0, b.usedPercent - a.usedPercent);
      // 間を1時間刻みで区切り、時間に比例して配る
      let cursor = a.at;
      while (cursor < b.at) {
        const next = Math.min(b.at, (Math.floor(cursor / HOUR_MS) + 1) * HOUR_MS);
        const share = (next - cursor) / gap;
        const bucket = bucketOf(cursor);
        gained[bucket] = (gained[bucket] ?? 0) + delta * share;
        hours[bucket] = (hours[bucket] ?? 0) + (next - cursor) / HOUR_MS;
        cursor = next;
      }
    }
  }
  return gained.map((g, i) => {
    const h = hours[i] ?? 0;
    return h >= 1 ? g / h : undefined;
  });
}

/**
 * 最新の点から、窓の終わりまでの傾向を足して100%に届く時刻を予測する。履歴が足りない
 * （期間が4週間未満、観測のある枠が少ない）、窓の長さが分からない、最新の点が古い、
 * もう100%以上のときは`undefined`（段階18の見込みだけを出す）。
 */
export function forecastFromTrend(
  series: McUsageHistorySeries,
  now: number,
): McTrendForecast | undefined {
  const { windowMs } = series;
  const latest = latestPoint(series);
  if (windowMs === undefined || !(windowMs > 0) || latest === undefined) {
    return undefined;
  }
  const firstAt = series.segments.find((s) => s.length > 0)?.[0]?.at;
  if (firstAt === undefined || latest.at - firstAt < MIN_TREND_SPAN_MS) {
    return undefined;
  }
  const rates = learnHourlyRates(series);
  const known = rates.filter((r): r is number => r !== undefined);
  if (known.length < MIN_TREND_BUCKETS) {
    return undefined;
  }
  if (latest.usedPercent >= 100 || now - latest.at > MAX_LEARN_GAP_MS) {
    return undefined;
  }
  const lastSegment = series.segments[series.segments.length - 1];
  const windowStart = lastSegment?.[0]?.at ?? latest.at;
  const windowEnd = windowStart + windowMs;
  if (windowEnd <= latest.at) {
    return undefined;
  }
  const mean = known.reduce((sum, r) => sum + r, 0) / known.length;
  let percent = latest.usedPercent;
  let reachAt: number | undefined;
  let cursor = latest.at;
  while (cursor < windowEnd) {
    const next = Math.min(windowEnd, (Math.floor(cursor / HOUR_MS) + 1) * HOUR_MS);
    const rate = rates[bucketOf(cursor)] ?? mean;
    const step = rate * ((next - cursor) / HOUR_MS);
    if (reachAt === undefined && step > 0 && percent + step >= 100) {
      reachAt = cursor + ((100 - percent) / step) * (next - cursor);
    }
    percent += step;
    cursor = next;
  }
  return { reachAt, atEndPercent: percent };
}

/** 傾向予測の表示。出せなければ空文字。 */
export function formatTrendForecast(forecast: McTrendForecast | undefined, now: number): string {
  if (forecast === undefined) {
    return '';
  }
  const end =
    forecast.atEndPercent === undefined
      ? ''
      : `リセット時${String(Math.round(forecast.atEndPercent))}%`;
  if (forecast.reachAt === undefined) {
    return `傾向の予測 ${end}`.trim();
  }
  const at = formatSkillTime(forecast.reachAt, now);
  const rest =
    forecast.reachAt <= now
      ? '（予測の時刻を過ぎた）'
      : `（あと${formatElapsed(forecast.reachAt - now)}）`;
  return `傾向の予測 ${end}・100%到達 ${at}${rest}`;
}
