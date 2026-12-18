import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TurnUsageReport } from '../../src/provider/turnUsageReport';
import {
  normalizeTurnUsageRecord,
  readTurnUsage,
  TURN_USAGE_DIR_NAME,
  TurnUsageStore,
} from '../../src/view/turnUsageHistory';
import { dayFileName } from '../../src/view/workHistory';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 11, 18, 12, 0, 0).getTime();

function report(overrides: Partial<TurnUsageReport> = {}): TurnUsageReport {
  return {
    cli: 'claude',
    account: 'default',
    conversation: 'c1',
    turnId: 't1',
    at: NOW,
    status: 'final',
    models: [{ model: 'm1', inputTokens: 1, outputTokens: 2, totalTokens: 3 }],
    ...overrides,
  };
}

describe('turnUsageHistory', () => {
  let dir: string;
  const errors: string[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'turn-usage-test-'));
    errors.length = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('1ターン1行で日別のファイルへ追記し、読み出せる', async () => {
    const store = new TurnUsageStore(dir, (m) => errors.push(m));
    await store.append(report());
    await store.append(report({ turnId: 't2', at: NOW + DAY }));
    store.appendSync(report({ turnId: 't3', at: NOW + 1000 }));
    const names = await readdir(join(dir, TURN_USAGE_DIR_NAME));
    expect(names.sort()).toEqual([dayFileName(NOW), dayFileName(NOW + DAY)].sort());
    const records = await readTurnUsage(dir);
    expect(records.map((r) => r.turnId)).toEqual(['t1', 't3', 't2']);
    expect(errors).toEqual([]);
  });

  it('読めない日のファイル（ディレクトリなど）は飛ばして、残りの日を読む', async () => {
    const store = new TurnUsageStore(dir, (m) => errors.push(m));
    await store.append(report());
    await mkdir(join(dir, TURN_USAGE_DIR_NAME, dayFileName(NOW - DAY)));
    const skipped: string[] = [];
    const records = await readTurnUsage(dir, { onSkip: (name) => skipped.push(name) });
    expect(records.map((r) => r.turnId)).toEqual(['t1']);
    expect(skipped).toEqual([dayFileName(NOW - DAY)]);
  });

  it('日付として表せない時刻の行は残さない', () => {
    expect(normalizeTurnUsageRecord({ ...report(), at: 1e300 })).toBeUndefined();
    expect(normalizeTurnUsageRecord({ ...report(), at: 8.64e15 + 1 })).toBeUndefined();
  });

  it('前回の書き込みが途中で切れて改行が無くても、次の行は読める', async () => {
    const store = new TurnUsageStore(dir, (m) => errors.push(m));
    await store.append(report());
    const file = join(dir, TURN_USAGE_DIR_NAME, dayFileName(NOW));
    await appendFile(file, '{"v":1,"cli":"claude"', 'utf8');
    await store.append(report({ turnId: 't2' }));
    const records = await readTurnUsage(dir);
    expect(records.map((r) => r.turnId)).toEqual(['t1', 't2']);
  });

  it('会話の本文やアカウント名のような余分な項目は残さない', () => {
    const normalized = normalizeTurnUsageRecord({
      ...report(),
      text: '本文',
      accountName: 'someone@example.com',
      models: [{ model: 'm1', inputTokens: 1, prompt: '本文' }],
    });
    expect(JSON.stringify(normalized)).not.toContain('本文');
    expect(JSON.stringify(normalized)).not.toContain('someone');
  });

  it('形の合わない行・壊れた行は捨て、数値は検証する', async () => {
    const store = new TurnUsageStore(dir, (m) => errors.push(m));
    await store.append(report());
    const file = join(dir, TURN_USAGE_DIR_NAME, dayFileName(NOW));
    await writeFile(
      file,
      `{broken\n${JSON.stringify({ cli: 'x', status: 'final', at: NOW })}\n` +
        `${JSON.stringify({ ...report({ turnId: 't9' }), models: [{ model: 'm', inputTokens: -1, costUsd: -2 }] })}\n`,
      { flag: 'a' },
    );
    const records = await readTurnUsage(dir);
    expect(records.map((r) => r.turnId)).toEqual(['t1', 't9']);
    expect(records[1]?.models).toEqual([{ model: 'm' }]);
  });

  it('期間で絞って読む', async () => {
    const store = new TurnUsageStore(dir, (m) => errors.push(m));
    await store.append(report({ turnId: 'old', at: NOW - 10 * DAY }));
    await store.append(report({ turnId: 'new', at: NOW }));
    const records = await readTurnUsage(dir, { since: NOW - DAY, until: NOW + DAY });
    expect(records.map((r) => r.turnId)).toEqual(['new']);
  });

  it('保持期間を過ぎた日のファイルだけを消す', async () => {
    const store = new TurnUsageStore(dir, (m) => errors.push(m));
    await store.append(report({ turnId: 'old', at: NOW - 100 * DAY }));
    await store.append(report({ turnId: 'new', at: NOW }));
    await mkdir(join(dir, TURN_USAGE_DIR_NAME), { recursive: true });
    await writeFile(join(dir, TURN_USAGE_DIR_NAME, 'notes.txt'), 'x');
    expect(await store.prune(NOW, 90)).toBe(1);
    const names = await readdir(join(dir, TURN_USAGE_DIR_NAME));
    expect(names.sort()).toEqual([dayFileName(NOW), 'notes.txt'].sort());
  });

  it('保存先が無くても読み出し・整理は空で返る', async () => {
    expect(await readTurnUsage(join(dir, 'none'))).toEqual([]);
    expect(await new TurnUsageStore(join(dir, 'none'), () => undefined).prune(NOW, 90)).toBe(0);
  });
});
