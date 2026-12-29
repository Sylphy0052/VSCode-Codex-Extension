import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SharedSession } from '../../src/view/sessionHub';
import {
  readWorkHistory,
  WorkHistoryStore,
  type WorkHistorySessionRecord,
} from '../../src/view/workHistory';
import { WorkHistoryRecorder } from '../../src/view/workHistoryRecorder';

/** 作業履歴へ、着手・mergeと系列のIDを残す（Issue #2935）。 */

const NOW = new Date(2026, 11, 29, 12, 0, 0).getTime();

function session(overrides: Partial<SharedSession> = {}): SharedSession {
  return {
    threadId: 't1',
    title: '題名',
    cwd: '/repo',
    provider: 'claude',
    activity: 'idle',
    ...overrides,
  };
}

const start = (itemId: string, issue: number) => ({ itemId, kind: 'issueStart' as const, issue });
const work = (
  events: NonNullable<SharedSession['issueWork']>['events'],
  restored = false,
): Partial<SharedSession> => ({ issueWork: { restored, events } });

let dir: string;
let store: WorkHistoryStore;

function recorder(
  lineageIdOf?: (threadId: string) => Promise<string | undefined>,
): WorkHistoryRecorder {
  return new WorkHistoryRecorder({
    store,
    windowId: 'w1',
    retentionDays: () => 90,
    now: () => NOW,
    ...(lineageIdOf === undefined ? {} : { lineageIdOf }),
  });
}

async function sessionRecords(): Promise<WorkHistorySessionRecord[]> {
  await store.flush();
  return (await readWorkHistory(dir, { kind: 'session' })) as WorkHistorySessionRecord[];
}

/** 系列のIDを確かめ終えて、`count`件が保存されるまで待つ。 */
function saved(count: number): Promise<WorkHistorySessionRecord[]> {
  return vi.waitFor(async () => {
    const records = await sessionRecords();
    expect(records).toHaveLength(count);
    return records;
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'work-history-lineage-'));
  store = new WorkHistoryStore(dir, () => undefined);
});

afterEach(async () => {
  await store.flush();
  await rm(dir, { recursive: true, force: true });
});

describe('WorkHistoryRecorder: 着手と系列のID', () => {
  it('着手・merge・ターン・引き継ぎに、同じ系列のIDを載せる', async () => {
    const r = recorder(async () => 'L1');
    r.observeSessions([session({ activity: 'running' })]);
    r.observeSessions([session(work([start('a', 12), { itemId: 'b', kind: 'merge' }]))]);
    r.recordHandoff('claude', 't1', 't2', { trigger: 'threshold', lineageId: 'L1' });
    const records = await saved(5);
    expect(records.map((x) => [x.event, x.lineageId, x.startedIssue, x.trigger])).toEqual([
      ['start', undefined, undefined, undefined],
      ['issueStart', 'L1', 12, undefined],
      ['merge', 'L1', undefined, undefined],
      ['turn', 'L1', undefined, undefined],
      ['handoff', 'L1', undefined, 'threshold'],
    ]);
  });

  it('同じ操作は、一覧を何度見ても1回だけ記録する', () => {
    const r = recorder();
    const startedIssues = (s: Partial<SharedSession>) =>
      r.observeSessions([session(s)]).map((x) => (x.kind === 'session' ? x.startedIssue : null));
    startedIssues({});
    expect(startedIssues(work([start('a', 12)]))).toEqual([12]);
    expect(startedIssues(work([start('a', 12)]))).toEqual([]);
    expect(startedIssues(work([start('a', 12), start('b', 34)]))).toEqual([34]);
  });

  it('履歴から開いた会話の過去の着手は、続きのターンが始まっても記録しない', () => {
    const r = recorder();
    const events = (s: Partial<SharedSession>) =>
      r.observeSessions([session(s)]).map((x) => (x.kind === 'session' ? x.event : null));
    expect(events(work([start('a', 12)], true))).toEqual(['start']);
    expect(events(work([start('a', 12)]))).toEqual([]);
  });

  it('引き継ぎ先は、親子の記録がまだ無くても引き継ぎ元の系列に入れる', async () => {
    const r = recorder(async (threadId) => threadId);
    r.recordHandoff('claude', 't1', 't2', { trigger: 'threshold', lineageId: 't1' });
    r.observeSessions([session({ threadId: 't2', ...work([start('a', 12)]) })]);
    const records = await saved(3);
    expect(records.map((x) => [x.event, x.threadId, x.lineageId])).toEqual([
      ['handoff', 't1', 't1'],
      ['start', 't2', undefined],
      ['issueStart', 't2', 't1'],
    ]);
  });

  it('系列を確かめられなければ、IDを付けずに残し、次の記録で確かめ直す', async () => {
    const answers: (() => Promise<string | undefined>)[] = [
      async () => undefined,
      () => Promise.reject(new Error('disk error')),
      async () => 'L1',
    ];
    const r = recorder(() => answers.shift()!());
    for (const [i, id] of ['a', 'b', 'c'].entries()) {
      r.observeSessions([session(work([start(id, 12)]))]);
      await saved(i + 2);
    }
    const lineageIds = (await saved(4)).map((x) => x.lineageId);
    expect(lineageIds).toEqual([undefined, undefined, undefined, 'L1']);
  });

  it('系列を確かめている間に閉じても、待っていた記録を1回だけ残す', async () => {
    let answer: (id: string) => void = () => undefined;
    const r = recorder(() => new Promise((resolve) => (answer = resolve)));
    r.observeSessions([session(work([start('a', 12)]))]);
    r.stop();
    answer('L1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await sessionRecords()).map((x) => x.event)).toEqual(['start', 'issueStart', 'end']);
  });
});
