import { describe, expect, it } from 'vitest';
import {
  toAntigravityUsage,
  toClaudeUsage,
  toCodexUsage,
  usageAntigravity,
} from '../../src/core/adapters/usage';

// 返事の形は、Claude Code 2.1.358・Codex 0.179.0・Antigravity 1.6.5の実際の応答から取った
const at = '2026-12-31T22:00:00.000Z';

describe('利用枠', () => {
  it('Claude Codeは、細かい割合を使い、契約に無い枠と無効な枠を除く', () => {
    const seven_day = { utilization: 6, utilization_precise: 5.7, resets_at: at };
    const extra_usage = { is_enabled: false, utilization: 0 };
    const rate_limits = { five_hour: null, seven_day, tangelo: null, extra_usage };
    const { windows, missing } = toClaudeUsage({ rate_limits_available: true, rate_limits });
    expect(windows).toEqual([{ name: '1週間', usedPercent: 5.7, resetsAt: at }]);
    expect(missing).toBeUndefined();
  });

  it('Claude Codeの契約で出ないときは、理由を返す', () => {
    const found = { rate_limits_available: false, subscription_type: 'api' };
    const { windows, missing } = toClaudeUsage(found);
    expect(windows).toEqual([]);
    expect(missing).toMatch(/claude\.aiの契約.*api/);
  });

  it('Codexは、期間の長さから名前を付け、秒の時刻を直す', () => {
    const primary = { usedPercent: 10, windowDurationMins: 300, resetsAt: Date.parse(at) / 1000 };
    const secondary = { usedPercent: 20, windowDurationMins: 10_080, resetsAt: null };
    const main = { limitId: 'codex', limitName: null, primary, secondary };
    const other = { limitId: 'x', limitName: 'mini', primary, secondary: null };
    const unnamed = { limitId: 'y', limitName: null, primary, secondary: null };
    const rateLimitsByLimitId = { codex: main, x: other, y: unnamed };
    expect(toCodexUsage({ rateLimits: main, rateLimitsByLimitId }).windows).toEqual([
      { name: '5時間', usedPercent: 10, resetsAt: at },
      { name: '1週間', usedPercent: 20 },
      { name: 'mini 5時間', usedPercent: 10, resetsAt: at },
      { name: 'y 5時間', usedPercent: 10, resetsAt: at },
    ]);
  });

  it('Antigravityは、残りの割合を使った割合に直す', async () => {
    const buckets = [{ window: 'weekly', remaining_fraction: 0.75, reset_time: at }];
    const command = { data: { groups: [{ name: 'Gemini', buckets }] } };
    const calls: string[][] = [];
    const options = {
      command: () => 'agy',
      guard: { folder: '', script: '' },
      run: (_: string, args: string[]) => {
        calls.push(args);
        return Promise.resolve(JSON.stringify({ command }));
      },
    };
    expect((await usageAntigravity(options, '/work')).windows).toEqual([
      { name: 'Gemini 1週間', usedPercent: 25, resetsAt: at },
    ]);
    expect(calls).toEqual([['usage', '--json']]);
  });

  it.each([
    ['Claude Code', () => toClaudeUsage({})],
    [
      'Claude Codeの枠',
      () => toClaudeUsage({ rate_limits_available: true, rate_limits: { seven_day: {} } }),
    ],
    ['Codex', () => toCodexUsage({})],
    ['Codexの枠', () => toCodexUsage({ rateLimits: { primary: {} } })],
    ['Antigravity', () => toAntigravityUsage({})],
  ])('%sの返事の形が変わっていれば、枠が無いことにせず投げる', (_, read) => {
    expect(read).toThrow();
  });
});
