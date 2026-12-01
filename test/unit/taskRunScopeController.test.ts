import { describe, expect, it, vi } from 'vitest';
import {
  TaskRunController,
  type TaskRunControllerDeps,
} from '../../src/orchestrator/taskRunController';
import { tallyTaskRun } from '../../src/orchestrator/taskRunDigest';
import { buildEndReviewJudgeState } from '../../src/orchestrator/taskRunEndReview';
import { diffRoadmapSnapshots } from '../../src/orchestrator/taskRunRoadmap';
import { listStagesAwaitingDecision } from '../../src/orchestrator/taskRunScheduler';
import { listTasks, type TaskRun } from '../../src/orchestrator/taskRunState';
import { TaskRunStore } from '../../src/orchestrator/taskRunStore';
import type { MementoLike } from '../../src/util/memento';
import { FIXTURE_NOW } from '../helpers/taskRunFixture';

/** runの範囲（Issue #2221）をControllerの経路で確かめる。 */

function memento(): MementoLike {
  const map = new Map<string, unknown>();
  return {
    get: (key: string, fallback?: unknown) => (map.has(key) ? map.get(key) : fallback),
    update: (key: string, value: unknown) => {
      map.set(key, value);
      return Promise.resolve();
    },
  } as unknown as MementoLike;
}

function setup(
  fetchIssueState: (root: string, n: number) => Promise<'open' | undefined> = () =>
    Promise.resolve('open'),
): { controller: TaskRunController; store: TaskRunStore } {
  const store = new TaskRunStore(memento());
  let seq = 0;
  const controller = new TaskRunController({
    store,
    runner: {
      pump: vi.fn().mockResolvedValue(undefined),
      stopStage: vi.fn().mockResolvedValue(true),
    } as never,
    modelCatalog: () => ({ models: [], fallbackEfforts: [] }),
    recommendStageSettings: () => Promise.resolve(undefined),
    observation: {
      fetchIssueState,
      fetchPullRequestState: () => Promise.resolve('open'),
    } as unknown as TaskRunControllerDeps['observation'],
    pathExists: () => Promise.resolve(true),
    log: () => undefined,
    now: () => FIXTURE_NOW,
    newId: () => `id-${String((seq += 1))}`,
    planAutoApprove: () => undefined,
  });
  return { controller, store };
}

/** #101が範囲内で、範囲外の#103（未完了）に依存する。 */
const dependentInput = {
  workspaceRoot: '/repo',
  engine: 'claude' as const,
  maxParallel: 2,
  roadmapIssueNumber: 100,
  roadmapTitle: 'RM',
  children: [
    { issueNumber: 101, title: '子1', checked: false },
    { issueNumber: 103, title: '子3', checked: false },
  ],
  planNodes: [
    { issueNumber: 103, dependsOn: [], wave: undefined },
    { issueNumber: 101, dependsOn: [103], wave: undefined },
  ],
  planSectionHash: 'h',
  scope: [101],
};

const draft = (
  id: string,
  issueNumber: number,
  dependsOn: string[] = [],
): {
  id: string;
  title: string;
  summary: string;
  acceptanceCriteria: string[];
  dependsOn: string[];
  existingIssueNumber: number;
} => ({
  id,
  title: `タスク${id}`,
  summary: '概要',
  acceptanceCriteria: ['基準'],
  dependsOn,
  existingIssueNumber: issueNumber,
});

function taskOf(run: TaskRun, issueNumber: number): ReturnType<typeof listTasks>[number] {
  const task = listTasks(run).find((t) => t.existingIssueNumber === issueNumber);
  if (task === undefined) {
    throw new Error(`#${String(issueNumber)}のタスクが無い`);
  }
  return task;
}

async function startRun(
  h: ReturnType<typeof setup>,
  input: Parameters<TaskRunController['startRoadmapRun']>[0],
): Promise<string> {
  const started = await h.controller.startRoadmapRun(input);
  if (!started.ok) {
    throw new Error(started.message);
  }
  return started.runId;
}

describe('propose_plan（範囲外のタスクと依存）', () => {
  it('再提案で範囲外のタスクを省いても計画に残り、依存待ちのまま始まらない', async () => {
    const h = setup();
    const runId = await startRun(h, dependentInput);
    const t101 = taskOf(h.store.find(runId)!, 101);
    const t103 = taskOf(h.store.find(runId)!, 103);
    const omitted = await h.controller.proposePlan(runId, {
      tasks: [draft(t101.taskId, 101, [t103.taskId])],
    });
    expect(omitted.ok).toBe(true);
    const run = h.store.find(runId)!;
    expect(taskOf(run, 103).taskId).toBe(t103.taskId);
    await h.controller.approvePlan(runId, undefined, 'human');
    expect(listStagesAwaitingDecision(h.store.find(runId)!)).toEqual([]);
  });

  it('範囲外の終わっていない依存先への依存を外す提案を拒む', async () => {
    const h = setup();
    const runId = await startRun(h, dependentInput);
    const t101 = taskOf(h.store.find(runId)!, 101);
    const dropped = await h.controller.proposePlan(runId, {
      tasks: [draft(t101.taskId, 101)],
    });
    expect(dropped.ok).toBe(false);
    expect(dropped.message).toContain('#101はロードマップの計画区画で範囲外の#103に依存');
  });

  it('初期計画が落ちた後に、範囲外の依存先を除いた計画を拒む', async () => {
    const h = setup((_root, n) => Promise.resolve(n === 103 ? undefined : 'open'));
    const runId = await startRun(h, dependentInput);
    expect(listTasks(h.store.find(runId)!)).toEqual([]);
    const dropped = await h.controller.proposePlan(runId, { tasks: [draft('a', 101)] });
    expect(dropped.ok).toBe(false);
    expect(dropped.message).toContain('範囲を広げる');
  });

  it('依存先が終わっていれば外してよい', async () => {
    const h = setup();
    const runId = await startRun(h, {
      ...dependentInput,
      children: [
        { issueNumber: 101, title: '子1', checked: false },
        { issueNumber: 103, title: '子3', checked: true },
      ],
    });
    const t101 = taskOf(h.store.find(runId)!, 101);
    const result = await h.controller.proposePlan(runId, { tasks: [draft(t101.taskId, 101)] });
    expect(result.ok).toBe(true);
  });
});

describe('範囲内が終わったrunの終了', () => {
  const doneInScope = {
    ...dependentInput,
    children: [
      { issueNumber: 101, title: '子1', checked: true },
      { issueNumber: 103, title: '子3', checked: false },
    ],
    planNodes: undefined,
    planSectionHash: undefined,
    scope: undefined,
  };

  it('動いているrunの範囲を狭めると終える', async () => {
    const h = setup();
    const runId = await startRun(h, doneInScope);
    await h.controller.approvePlan(runId, undefined, 'human');
    const result = await h.controller.setRoadmapScope(runId, [101]);
    expect(result.message).toContain('runを終えた');
    expect(h.store.find(runId)?.finishedAt).toBeDefined();
  });

  it('中断中は終えず、再開で終える', async () => {
    const h = setup();
    const runId = await startRun(h, doneInScope);
    await h.controller.approvePlan(runId, undefined, 'human');
    await h.controller.suspendRun(runId);
    await h.controller.setRoadmapScope(runId, [101]);
    expect(h.store.find(runId)?.finishedAt).toBeUndefined();
    const resumed = await h.controller.resumeRun(runId);
    expect(resumed.message).toContain('終えた');
    expect(h.store.find(runId)?.finishedAt).toBeDefined();
  });

  it('承認前に狭めると、承認で終える', async () => {
    const h = setup();
    const runId = await startRun(h, doneInScope);
    await h.controller.setRoadmapScope(runId, [101]);
    const approved = await h.controller.approvePlan(runId, undefined, 'human');
    expect(approved.message).toContain('runを終えた');
    expect(h.store.find(runId)?.finishedAt).toBeDefined();
  });

  it('範囲の無いrunは承認だけでは終えない（従来どおり）', async () => {
    const h = setup();
    const runId = await startRun(h, {
      ...doneInScope,
      children: [{ issueNumber: 101, title: '子1', checked: true }],
    });
    await h.controller.approvePlan(runId, undefined, 'human');
    expect(h.store.find(runId)?.finishedAt).toBeUndefined();
  });
});

describe('集計と知らせ', () => {
  it('終了レビューの判定入力と集計は範囲外のタスクを数えない', async () => {
    const h = setup();
    const runId = await startRun(h, dependentInput);
    const run = h.store.find(runId)!;
    const t103 = taskOf(run, 103);
    expect(buildEndReviewJudgeState(run)).not.toContain(`${t103.taskId} `);
    expect(tallyTaskRun(run)).toMatchObject({ taskCount: 1, outOfScopeTaskCount: 1 });
  });

  it('範囲のあるrunでは、子Issueの追加をpropose_planで足すよう促さない', () => {
    const snapshot = {
      children: [{ issueNumber: 101, title: '子1', completed: false }],
      plan: undefined,
      readAt: FIXTURE_NOW.toISOString(),
    };
    const after = {
      ...snapshot,
      children: [...snapshot.children, { issueNumber: 104, title: '子4', completed: false }],
    };
    const own = { taskIssueNumbers: new Set<number>(), mergedIssueNumbers: new Set<number>() };
    const scoped = diffRoadmapSnapshots(snapshot, after, { ...own, scope: [101] });
    expect(scoped[0]?.body).toContain('propose_planでは足せません');
    const unscoped = diffRoadmapSnapshots(snapshot, after, own);
    expect(unscoped[0]?.body).toContain('propose_planで既存Issue');
  });
});
