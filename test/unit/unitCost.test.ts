import { describe, expect, it } from 'vitest';
import { unitCost, type UnitCostTask, type UnitCostUsage } from '../../src/view/unitCost';
import { formatUnitCostLines } from '../../src/webview/missionControl/workUnitsLogic';

const DONE = Date.UTC(2026, 11, 10);

function task(issue: number | undefined, extra: Partial<UnitCostTask> = {}): UnitCostTask {
  return {
    issue,
    key: `run:${String(issue)}`,
    taskType: 'task',
    completedAt: DONE,
    retries: 0,
    ...extra,
  };
}

function usage(entries: [number, UnitCostUsage][]): Map<number, UnitCostUsage> {
  return new Map(entries);
}

describe('unitCost', () => {
  it('完了2件に再試行を含め計300トークンなら150。未完了の消費は加算しない', () => {
    const result = unitCost({
      tasks: [task(1, { retries: 1 }), task(2), task(3, { completedAt: undefined })],
      usageByIssue: usage([
        [1, { tokens: 200 }],
        [2, { tokens: 100 }],
        [3, { tokens: 9999 }],
      ]),
    });
    expect(result.completed).toBe(2);
    expect(result.retries).toBe(1);
    const tokens = result.units.find((u) => u.unit === 'tokens');
    expect(tokens?.perTask).toBe(150);
    expect(tokens?.unfinishedTotal).toBe(9999);
    expect(formatUnitCostLines(result).join('\n')).toContain('完了1件あたり 150（2件）');
  });

  it('完了0件はゼロ除算せず算出不能', () => {
    const result = unitCost({
      tasks: [task(1, { completedAt: undefined })],
      usageByIssue: usage([[1, { tokens: 10 }]]),
    });
    expect(result.units[0]?.perTask).toBeUndefined();
    expect(result.units[0]?.unavailable).toBe('noCompleted');
    expect(formatUnitCostLines(result).join('\n')).toContain('完了0件のため算出不能');
  });

  it('使用量が欠測の完了タスクがあれば、算出せず欠測件数を示す', () => {
    const result = unitCost({
      tasks: [task(1), task(2), task(undefined)],
      usageByIssue: usage([[1, { tokens: 10 }]]),
    });
    expect(result.missing).toBe(2);
    expect(result.units[0]?.unavailable).toBe('missing');
    expect(formatUnitCostLines(result).join('\n')).toContain('欠測2件');
  });

  it('費用とトークンの単位を混ぜない', () => {
    const result = unitCost({
      tasks: [task(1), task(2)],
      usageByIssue: usage([
        [1, { tokens: 100 }],
        [2, { costUsd: 1.5 }],
      ]),
    });
    const tokens = result.units.find((u) => u.unit === 'tokens');
    const usd = result.units.find((u) => u.unit === 'usd');
    expect(tokens?.perTask).toBe(100);
    expect(tokens?.otherUnitTasks).toBe(1);
    expect(usd?.perTask).toBe(1.5);
    expect(usd?.otherUnitTasks).toBe(1);
  });

  it('期間は完了時刻で判定し、同じIssue番号の記録は1件にまとめて再試行へ足す', () => {
    const result = unitCost({
      tasks: [
        task(1, { completedAt: DONE - 1000 }),
        task(1, { completedAt: DONE, retries: 2 }),
        task(2, { completedAt: DONE - 10_000_000 }),
      ],
      usageByIssue: usage([
        [1, { tokens: 60 }],
        [2, { tokens: 40 }],
      ]),
      from: DONE - 5000,
    });
    expect(result.completed).toBe(1);
    expect(result.retries).toBe(3);
    expect(result.units[0]?.perTask).toBe(60);
  });
});
