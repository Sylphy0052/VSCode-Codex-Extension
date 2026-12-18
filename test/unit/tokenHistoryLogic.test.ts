import { describe, expect, it } from 'vitest';
import {
  defaultRange,
  formatCost,
  formatCosts,
  formatTokenCount,
  timeZoneChoices,
} from '../../src/webview/missionControl/tokenHistoryLogic';

describe('tokenHistoryLogic（Issue #2432）', () => {
  it('トークン数を桁区切りで出す', () => {
    expect(formatTokenCount(1234567)).toBe('1,234,567');
    expect(formatTokenCount(0)).toBe('0');
  });

  it('通貨ごとに分けて出し、無ければ「—」', () => {
    expect(formatCosts({})).toBe('—');
    const text = formatCosts({ USD: 1.5, JPY: 200 });
    expect(text).toContain(' / ');
    expect(text.indexOf('JPY') >= 0 || text.includes('¥') || text.includes('￥')).toBe(true);
    expect(text).toContain('$1.50');
  });

  it('通貨コードとして使えない値は数値とコードをそのまま並べる', () => {
    expect(formatCost('not-a-code', 1.23456)).toBe('1.2346 not-a-code');
  });

  it('既定の期間は、指定したタイムゾーンの今日を終了日にして7日分', () => {
    // UTCでは12/18 20:00、東京では12/19 05:00
    const now = Date.UTC(2026, 11, 18, 20, 0, 0);
    expect(defaultRange(now, 'UTC')).toEqual({ from: '2026-12-12', to: '2026-12-18' });
    expect(defaultRange(now, 'Asia/Tokyo')).toEqual({ from: '2026-12-13', to: '2026-12-19' });
    expect(defaultRange(now, 'UTC', 1)).toEqual({ from: '2026-12-18', to: '2026-12-18' });
  });

  it('選べるタイムゾーンは現在の値を先頭に、重複なく並べる', () => {
    const choices = timeZoneChoices('Asia/Tokyo');
    expect(choices[0]).toBe('Asia/Tokyo');
    expect(choices).toContain('UTC');
    expect(new Set(choices).size).toBe(choices.length);
  });
});
