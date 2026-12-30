import { useEffect, useState } from 'preact/hooks';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 前の時刻からの長さ。1分に満たなければ「今」。 */
export function lengthSince(from: string, now: number): string {
  const passed = now - Date.parse(from);
  if (passed < MINUTE) return '今';
  if (passed < HOUR) return `${Math.floor(passed / MINUTE)}分`;
  if (passed < DAY) return `${Math.floor(passed / HOUR)}時間`;
  return `${Math.floor(passed / DAY)}日`;
}

const TICK_MS = 30_000;

/** 今の時刻。待った時間の表示を進めるために、定期に変わる。 */
export function useNow(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}
