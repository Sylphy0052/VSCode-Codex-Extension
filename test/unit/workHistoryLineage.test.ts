import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IssueWork } from '../../src/view/issueWork';
import type { SharedSession } from '../../src/view/sessionHub';
import {
  dayFileName,
  readWorkHistory,
  WORK_HISTORY_DIR_NAME,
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

let dir: string;
let store: WorkHistoryStore;
/** 今の会話の状態から集まる着手とmerge。 */
let issueWork: IssueWork | undefined;

function recorder(
  lineageIdOf?: (threadId: string) => Promise<string | undefined>,
): WorkHistoryRecorder {
  return new WorkHistoryRecorder({
    store,
    windowId: 'w1',
    retentionDays: () => 90,
    now: () => NOW,
    issueWorkOf: () => issueWork,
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
  issueWork = undefined;
});

afterEach(async () => {
  await store.flush();
  await rm(dir, { recursive: true, force: true });
});

describe('WorkHistoryRecorder: 着手と系列のID', () => {
  /** 着手とmergeを差し替えてから一覧を見せ、できた記録を返す。 */
  function observe(
    r: WorkHistoryRecorder,
    events: IssueWork['events'],
    { restored = false, ...overrides }: Partial<SharedSession> & { restored?: boolean } = {},
  ) {
    issueWork = { restored, events };
    return r
      .observeSessions([session(overrides)])
      .flatMap((x) => (x.kind === 'session' ? [[x.event, x.startedIssue]] : []));
  }

  it('着手・merge・ターン・引き継ぎに、同じ系列のIDを載せる', async () => {
    const r = recorder(async () => 'root');
    observe(r, [], { activity: 'running' });
    observe(r, [start('a', 12), { itemId: 'b', kind: 'merge' }]);
    r.recordHandoff('claude', 't1', 't2', { trigger: 'threshold' });
    const records = await saved(5);
    expect(records.map((x) => [x.event, x.lineageId, x.startedIssue, x.trigger])).toEqual([
      ['start', undefined, undefined, undefined],
      ['issueStart', 'root', 12, undefined],
      ['merge', 'root', undefined, undefined],
      ['turn', 'root', undefined, undefined],
      ['handoff', 'root', undefined, 'threshold'],
    ]);
  });

  it('同じ操作は、一覧を何度見ても1回だけ記録する', () => {
    const r = recorder();
    observe(r, []);
    expect(observe(r, [start('a', 12)])).toEqual([['issueStart', 12]]);
    expect(observe(r, [start('a', 12)])).toEqual([]);
    expect(observe(r, [start('a', 12), start('b', 34)])).toEqual([['issueStart', 34]]);
  });

  it('履歴から開いた会話の過去の着手は、続きのターンが始まっても記録しない', () => {
    // 開いた直後に見えたときと、開いた後で会話の中身が読み込まれたとき
    const r = recorder();
    expect(observe(r, [start('a', 12)], { activity: 'running' })).toEqual([['start', undefined]]);
    expect(observe(r, [start('a', 12), start('b', 34)], { restored: true })).toEqual([
      ['turn', undefined],
    ]);
    expect(observe(r, [start('a', 12), start('b', 34)])).toEqual([]);
  });

  it('引き継ぎ先は、親子の記録がまだ無くても引き継ぎ元の系列に入れる', async () => {
    // t0 → t1 はファイルにある。t1 → t2 → t3 は書かれる前
    const r = recorder(async (threadId) => (threadId === 't1' ? 't0' : threadId));
    r.recordHandoff('claude', 't1', 't2', { trigger: 'threshold' });
    r.recordHandoff('claude', 't2', 't3', { trigger: 'threshold' });
    observe(r, [], { threadId: 't3' });
    observe(r, [start('a', 12)], { threadId: 't3' });
    const records = await saved(4);
    expect(records.map((x) => [x.event, x.threadId, x.lineageId])).toEqual([
      ['handoff', 't1', 't0'],
      ['handoff', 't2', 't0'],
      ['start', 't3', undefined],
      ['issueStart', 't3', 't0'],
    ]);
  });

  it('引き継ぎの記録より先に引き継ぎ先のターンが終わっていても、以後は引き継ぎ元の系列に入れる', async () => {
    const r = recorder(async (threadId) => threadId);
    observe(r, [], { threadId: 't2' });
    observe(r, [start('a', 12)], { threadId: 't2' });
    await saved(2);
    r.recordHandoff('claude', 't1', 't2', { trigger: 'threshold' });
    observe(r, [start('b', 34)], { threadId: 't2' });
    expect((await saved(4)).at(-1)).toMatchObject({ startedIssue: 34, lineageId: 't1' });
  });

  it('終了時に待っていた記録にも、確かめ終えた系列のIDを載せる', async () => {
    const r = recorder((id) =>
      id === 't1' ? Promise.resolve('root') : new Promise(() => undefined),
    );
    observe(r, []);
    observe(r, [start('a', 12)]);
    await saved(2);
    r.recordHandoff('claude', 'slow', 'x', { trigger: 'threshold' });
    observe(r, [start('b', 34)]);
    r.stop();
    const last = (await saved(5)).find((x) => x.startedIssue === 34);
    expect(last?.lineageId).toBe('root');
  });

  it('系列を確かめる速さが違っても、書いた順に残す', async () => {
    const slow = new Map<string, (id: string) => void>();
    const r = recorder((id) =>
      id === 'fast' ? Promise.resolve(id) : new Promise((resolve) => slow.set(id, resolve)),
    );
    r.recordHandoff('claude', 'slow', 'x', { trigger: 'threshold' });
    r.recordHandoff('claude', 'fast', 'y', { trigger: 'threshold' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    slow.get('slow')?.('slow');
    await saved(2);
    const raw = await readFile(join(dir, WORK_HISTORY_DIR_NAME, dayFileName(NOW)), 'utf8');
    const threadIds = raw
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as WorkHistorySessionRecord).threadId);
    expect(threadIds).toEqual(['slow', 'fast']);
  });

  it('系列を確かめられなければ、IDを付けずに残し、次の記録で確かめ直す', async () => {
    const answers: (() => Promise<string | undefined>)[] = [
      async () => undefined,
      () => Promise.reject(new Error('disk error')),
      async () => 'root',
    ];
    const r = recorder(() => answers.shift()!());
    observe(r, []);
    for (const [i, id] of ['a', 'b', 'c'].entries()) {
      observe(r, [start(id, 12)]);
      await saved(i + 2);
    }
    const lineageIds = (await saved(4)).map((x) => x.lineageId);
    expect(lineageIds).toEqual([undefined, undefined, undefined, 'root']);
  });

  it('系列を確かめている間に閉じても、待っていた記録を1回だけ残す', async () => {
    let answer: (id: string) => void = () => undefined;
    const r = recorder(() => new Promise((resolve) => (answer = resolve)));
    observe(r, []);
    observe(r, [start('a', 12)]);
    // 終了時の同期の追記は、先に積んだ追記を追い越すことがある
    await store.flush();
    r.stop();
    answer('root');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await sessionRecords()).map((x) => x.event)).toEqual(['start', 'issueStart', 'end']);
  });
});
