import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TurnUsageReport } from '../../src/provider/turnUsageReport';
import { loadTokenHistory } from '../../src/view/tokenHistoryLoader';
import { TurnUsageStore } from '../../src/view/turnUsageHistory';

const DAY = 24 * 60 * 60 * 1000;
// 2026-12-18 12:00 UTC
const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);

function report(overrides: Partial<TurnUsageReport> = {}): TurnUsageReport {
  return {
    cli: 'claude',
    account: 'default',
    conversation: 'c1',
    turnId: 't1',
    at: NOW,
    status: 'final',
    models: [{ model: 'm1', inputTokens: 10, outputTokens: 5, totalTokens: 15 }],
    ...overrides,
  };
}

describe('loadTokenHistory（Issue #2432）', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'token-history-loader-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('保存領域の記録を、指定した期間・タイムゾーンの日別に集計する', async () => {
    const store = new TurnUsageStore(dir, () => undefined);
    await store.append(report());
    await store.append(report({ turnId: 't2', at: NOW - DAY }));
    // 期間の外の日
    await store.append(report({ turnId: 't3', at: NOW - 10 * DAY }));
    const result = await loadTokenHistory(
      dir,
      { from: '2026-12-17', to: '2026-12-18', timeZone: 'UTC' },
      [],
      NOW,
      30,
    );
    expect(result.buckets.map((b) => [b.day, b.model, b.total])).toEqual([
      ['2026-12-17', 'm1', 15],
      ['2026-12-18', 'm1', 15],
    ]);
    expect(result.models).toEqual(['m1']);
  });

  it('モデルを絞っても、選べるモデルの一覧は絞らない', async () => {
    const store = new TurnUsageStore(dir, () => undefined);
    await store.append(report());
    await store.append(
      report({
        turnId: 't2',
        models: [{ model: 'm2', inputTokens: 1, outputTokens: 1, totalTokens: 2 }],
      }),
    );
    const result = await loadTokenHistory(
      dir,
      { from: '2026-12-18', to: '2026-12-18', timeZone: 'UTC', modelId: 'm2' },
      [],
      NOW,
      30,
    );
    expect(result.buckets.map((b) => b.model)).toEqual(['m2']);
    expect(result.models).toEqual(['m1', 'm2']);
  });

  it('同じターンの確定値が数日後に再送されても、一度だけ数える', async () => {
    const store = new TurnUsageStore(dir, () => undefined);
    await store.append(report({ turnId: 'late', at: NOW - 5 * DAY }));
    await store.append(report({ turnId: 'late', at: NOW }));
    // 最初に確定した12/13の分として1件。再送の12/18には数えない
    const result = await loadTokenHistory(
      dir,
      { from: '2026-12-18', to: '2026-12-18', timeZone: 'UTC' },
      [],
      NOW,
      30,
    );
    expect(result.totals.turns).toBe(0);
  });

  it('読めない日のファイルがあれば、その数を返す', async () => {
    const store = new TurnUsageStore(dir, () => undefined);
    await store.append(report());
    await mkdir(join(dir, 'turn-usage', '2026-12-17.jsonl'));
    const result = await loadTokenHistory(
      dir,
      { from: '2026-12-17', to: '2026-12-18', timeZone: 'UTC' },
      [],
      NOW,
      30,
    );
    expect(result.unreadableFiles).toBe(1);
    expect(result.totals.turns).toBe(1);
  });

  it('記録が無ければ空で、記録の開始日も無い', async () => {
    const result = await loadTokenHistory(
      dir,
      { from: '2026-12-18', to: '2026-12-18', timeZone: 'UTC' },
      [],
      NOW,
      30,
    );
    expect(result.buckets).toEqual([]);
    expect(result.coverageStart).toBeUndefined();
  });
});
