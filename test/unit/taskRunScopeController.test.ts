import { seedLegacyRoadmapRun } from '../helpers/legacyRoadmapRun';
import { describe, expect, it, vi } from 'vitest';
import {
  TaskRunController,
  type TaskRunControllerDeps,
} from '../../src/orchestrator/taskRunController';
import { tallyTaskRun } from '../../src/orchestrator/taskRunDigest';
import { buildEndReviewJudgeState } from '../../src/orchestrator/taskRunEndReview';
import { diffRoadmapSnapshots } from '../../src/orchestrator/taskRunRoadmap';
import { listStagesAwaitingDecision } from '../../src/orchestrator/taskRunScheduler';
import { findOpenGate } from '../../src/orchestrator/taskRunGates';
import {
  createTaskRun,
  listTasks,
  proposeTaskPlan,
  type TaskRun,
} from '../../src/orchestrator/taskRunState';
import { TaskRunStore } from '../../src/orchestrator/taskRunStore';
import type { TaskRunLeasePort } from '../../src/orchestrator/taskRunLease';
import type { MementoLike } from '../../src/util/memento';
import { FIXTURE_NOW, runningTask } from '../helpers/taskRunFixture';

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
  const started = await seedLegacyRoadmapRun(h.controller, input);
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
    const started = await seedLegacyRoadmapRun(h.controller, dependentInput, false);
    if (!started.ok) {
      throw new Error(started.message);
    }
    const { runId } = started;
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

  it('範囲の無い旧runは承認だけでは終えない（従来どおり）', async () => {
    const h = setup();
    const legacy = createTaskRun({
      runId: 'legacy',
      workspaceRoot: doneInScope.workspaceRoot,
      engine: doneInScope.engine,
      maxParallel: doneInScope.maxParallel,
      now: FIXTURE_NOW,
      roadmap: {
        issueNumber: doneInScope.roadmapIssueNumber,
        title: doneInScope.roadmapTitle,
        snapshot: {
          children: [{ issueNumber: 101, title: '子1', completed: true }],
          plan: undefined,
          readAt: FIXTURE_NOW.toISOString(),
        },
      },
    });
    const { id: taskId, ...task } = draft('T1', 101);
    await h.store.update(legacy.runId, () =>
      proposeTaskPlan(
        legacy,
        [{ ...task, taskId, completedInRoadmap: true }],
        () => 'legacy-task',
        FIXTURE_NOW,
      ),
    );
    expect((await h.controller.approvePlan(legacy.runId, undefined, 'human')).ok).toBe(true);
    expect(h.store.find(legacy.runId)?.finishedAt).toBeUndefined();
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

describe('範囲を使い直す・再開するときの着手条件の確認（Issue #2226 再現手順2）', () => {
  /** #101は本文に着手条件がある。#102は無い。依存は無い。 */
  const conditionInput = {
    workspaceRoot: '/repo',
    engine: 'claude' as const,
    maxParallel: 2,
    roadmapIssueNumber: 100,
    roadmapTitle: 'RM',
    children: [
      { issueNumber: 101, title: '子1', checked: false },
      { issueNumber: 102, title: '子2', checked: false },
    ],
    planNodes: [
      { issueNumber: 101, dependsOn: [], wave: undefined },
      { issueNumber: 102, dependsOn: [], wave: undefined },
    ],
    planSectionHash: 'h',
  };
  const bodies: Record<number, string> = {
    100: '## P2\n\n- [ ] #101\n- [ ] #102\n',
    101: '着手条件: データが溜まったら\n',
    102: '本文',
  };

  /**
   * 同じ保存先を読む別のControllerを作る。`readIssue`の無いControllerは着手条件を確かめないので、
   * #2222より前の版で作ったrunの代わりにする。
   */
  function controllerOn(
    mem: MementoLike,
    options: {
      readIssue: boolean;
      autoResume?: boolean;
      beforeRead?: () => Promise<void>;
      lease?: TaskRunLeasePort;
    },
  ): { controller: TaskRunController; store: TaskRunStore } {
    const store = new TaskRunStore(mem);
    let seq = 0;
    const controller = new TaskRunController({
      store,
      runner: {
        pump: vi.fn().mockResolvedValue(true),
        stopStage: vi.fn().mockResolvedValue(true),
        cleanupRestoredTask: vi.fn().mockResolvedValue(undefined),
      } as never,
      modelCatalog: () => ({ models: [], fallbackEfforts: [] }),
      recommendStageSettings: () => Promise.resolve(undefined),
      observation: {
        fetchIssueState: () => Promise.resolve('open'),
        fetchPullRequestState: () => Promise.resolve('open'),
      } as unknown as TaskRunControllerDeps['observation'],
      pathExists: () => Promise.resolve(true),
      log: () => undefined,
      now: () => FIXTURE_NOW,
      newId: () => `id-${options.readIssue ? 'b' : 'a'}-${String((seq += 1))}`,
      planAutoApprove: () => undefined,
      ...(options.readIssue
        ? {
            readIssue: async (_root: string, n: number) => {
              await options.beforeRead?.();
              return {
                kind: 'read' as const,
                issue: { title: `#${String(n)}`, state: 'OPEN' as const, body: bodies[n] ?? '' },
              };
            },
          }
        : {}),
      ...(options.autoResume === undefined
        ? {}
        : { autoResumeAfterReload: () => options.autoResume === true }),
      ...(options.lease === undefined ? {} : { lease: options.lease }),
    });
    return { controller, store };
  }

  /** 着手条件を確かめずに作った（#2222より前の版の）承認済みのrun。 */
  async function legacyRun(
    mem: MementoLike,
    scope: number[] | undefined,
  ): Promise<{ runId: string; t101: string }> {
    const old = controllerOn(mem, { readIssue: false });
    const runId = await startRun(old, {
      ...conditionInput,
      ...(scope === undefined ? {} : { scope }),
    });
    await old.controller.approvePlan(runId, undefined, 'human');
    const run = old.store.find(runId)!;
    expect(findOpenGate(taskOf(run, 101))).toBeUndefined();
    return { runId, t101: taskOf(run, 101).taskId };
  }

  function startStageCall(taskId: string): Parameters<TaskRunController['startStage']>[1] {
    return {
      tool: 'start_stage',
      taskId,
      stage: 'implement',
      model: 'm',
      effort: '',
      reason: '始める',
      instruction: undefined,
    };
  }

  async function expectGated(
    h: { controller: TaskRunController; store: TaskRunStore },
    runId: string,
    t101: string,
  ): Promise<void> {
    const run = h.store.find(runId)!;
    expect(findOpenGate(taskOf(run, 101))?.kind).toBe('startCondition');
    expect(findOpenGate(taskOf(run, 102))).toBeUndefined();
    expect((await h.controller.startStage(runId, startStageCall(t101))).ok).toBe(false);
  }

  it('範囲の無いrunを範囲つきで使い直すと、範囲内の未確認のタスクに関門が立つ', async () => {
    const mem = memento();
    const { runId, t101 } = await legacyRun(mem, undefined);
    const h = controllerOn(mem, { readIssue: true });
    expect((await h.controller.setRoadmapScope(runId, [101, 102])).ok).toBe(true);
    await expectGated(h, runId, t101);
  });

  it('同じ範囲を渡して使い直しても関門が立つ', async () => {
    const mem = memento();
    const { runId, t101 } = await legacyRun(mem, [101, 102]);
    const h = controllerOn(mem, { readIssue: true });
    expect((await h.controller.setRoadmapScope(runId, [101, 102])).ok).toBe(true);
    await expectGated(h, runId, t101);
  });

  it('範囲を省いて使い直すと関門が立つ', async () => {
    const mem = memento();
    const { runId, t101 } = await legacyRun(mem, [101, 102]);
    const h = controllerOn(mem, { readIssue: true });
    expect((await h.controller.checkStartConditionsInScope(runId)).ok).toBe(true);
    await expectGated(h, runId, t101);
  });

  it('範囲を省いて使い直すとき専有権が無ければ確認を後回しにし、専有権を取って工程を選ぶ前に関門が立つ（Issue #2231）', async () => {
    const mem = memento();
    const { runId, t101 } = await legacyRun(mem, [101, 102]);
    let free = false;
    const lease: TaskRunLeasePort = {
      holds: () => false,
      acquire: () =>
        Promise.resolve(free ? { ok: true as const } : { ok: false as const, holder: undefined }),
      peek: () => Promise.resolve(undefined),
      forceAcquire: () => Promise.resolve(),
      release: () => Promise.resolve(),
    };
    const h = controllerOn(mem, { readIssue: true, lease });

    const checked = await h.controller.checkStartConditionsInScope(runId);

    expect(checked).toMatchObject({ ok: true, deferred: true });
    // 専有権の無いウィンドウは状態を書き換えない
    expect(findOpenGate(taskOf(h.store.find(runId)!, 101))).toBeUndefined();

    // `pump`は専有権を取ってから、工程を選ぶ前にこの反映を呼ぶ
    free = true;
    await h.controller.applyPendingReload(runId);
    await expectGated(h, runId, t101);
  });

  it('中断中のrunを再開すると関門が立つ', async () => {
    const mem = memento();
    const { runId, t101 } = await legacyRun(mem, undefined);
    await controllerOn(mem, { readIssue: false }).controller.suspendRun(runId);
    const h = controllerOn(mem, { readIssue: true });
    expect((await h.controller.resumeRun(runId)).ok).toBe(true);
    await expectGated(h, runId, t101);
  });

  it('Reload後に自動で再開するときも、工程を選ぶ前に関門が立つ', async () => {
    const mem = memento();
    const { runId, t101 } = await legacyRun(mem, [101, 102]);
    const h = controllerOn(mem, { readIssue: true, autoResume: true });
    await h.controller.restore();
    await expectGated(h, runId, t101);
    h.controller.dispose();
  });

  it('終わったrunを使い直すと関門が立つ', async () => {
    const mem = memento();
    const { runId, t101 } = await legacyRun(mem, undefined);
    await controllerOn(mem, { readIssue: false }).controller.finishRun(runId);
    const h = controllerOn(mem, { readIssue: true });
    expect((await h.controller.reopenRun(runId)).ok).toBe(true);
    await expectGated(h, runId, t101);
  });

  it('一時停止を解くと関門が立つ', async () => {
    const mem = memento();
    const { runId, t101 } = await legacyRun(mem, undefined);
    await controllerOn(mem, { readIssue: false }).controller.setHalted(runId, true);
    const h = controllerOn(mem, { readIssue: true });
    expect((await h.controller.setHalted(runId, false)).ok).toBe(true);
    await expectGated(h, runId, t101);
  });

  it('承認待ちのrunを承認すると関門が立つ', async () => {
    const mem = memento();
    const runId = await startRun(controllerOn(mem, { readIssue: false }), conditionInput);
    const h = controllerOn(mem, { readIssue: true });
    expect((await h.controller.approvePlan(runId, undefined, 'human')).ok).toBe(true);
    await expectGated(h, runId, taskOf(h.store.find(runId)!, 101).taskId);
  });

  /** 着手条件の読み取りを、`release`を呼ぶまで止めるController。 */
  function blockedOn(
    mem: MementoLike,
    options: { autoResume?: boolean } = {},
  ): {
    h: ReturnType<typeof controllerOn>;
    reading: Promise<void>;
    release: () => void;
  } {
    let started: () => void = () => undefined;
    let release: () => void = () => undefined;
    const reading = new Promise<void>((resolve) => (started = resolve));
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const h = controllerOn(mem, {
      ...options,
      readIssue: true,
      beforeRead: () => {
        started();
        return blocked;
      },
    });
    return { h, reading, release: () => release() };
  }

  it('一時停止を解く途中の一時停止は打ち消さない', async () => {
    const mem = memento();
    const { runId } = await legacyRun(mem, undefined);
    await controllerOn(mem, { readIssue: false }).controller.setHalted(runId, true);
    const { h, reading, release } = blockedOn(mem);
    const unhalt = h.controller.setHalted(runId, false);
    await reading;
    await h.controller.setHalted(runId, true);
    release();
    expect((await unhalt).ok).toBe(false);
    expect(h.store.find(runId)?.haltedByUser).toBe(true);
  });

  it('着手条件を読む間にウィンドウを閉じたら、関門も自動再開の操作も保存しない（Issue #2233）', async () => {
    const mem = memento();
    const { runId } = await legacyRun(mem, [101, 102]);
    const { h, reading, release } = blockedOn(mem, { autoResume: true });
    const restoring = h.controller.restore();
    await reading;
    const before = h.store.find(runId);
    h.controller.dispose();
    release();
    await restoring;

    expect(h.store.find(runId)).toEqual(before);
  });

  it('Reload後の自動再開で着手条件を読む間に一時停止したrunには、自動再開の操作を当てない（Issue #2233）', async () => {
    const mem = memento();
    const { runId } = await legacyRun(mem, [101, 102]);
    // #102の工程が実行中のまま再読み込みした（会話が無いので開き直せず、自動再開なら始め直す）
    await new TaskRunStore(mem).update(runId, (current) => {
      const r = current!;
      const t102 = taskOf(r, 102);
      const running = runningTask(t102.taskId, 'implement');
      return {
        ...r,
        tasks: {
          ...r.tasks,
          [t102.taskId]: {
            ...t102,
            stages: running.stages,
            currentAttemptId: running.currentAttemptId,
          },
        },
      };
    });
    const { h, reading, release } = blockedOn(mem, { autoResume: true });
    const restoring = h.controller.restore();
    await reading;
    expect((await h.controller.setHalted(runId, true)).ok).toBe(true);
    release();
    await restoring;

    const held = () => taskOf(h.store.find(runId)!, 102);
    expect(held().stages.implement.status).toBe('halted');
    expect(held().haltCause).toBe('reloadRetry');
    expect(held().reloadAttempts).toBeUndefined();

    // 人が再開した後の`pump`の前処理でも、捨てた操作は当たらない
    expect((await h.controller.setHalted(runId, false)).ok).toBe(true);
    expect(await h.controller.applyPendingReload(runId)).toBe(true);
    expect(held().stages.implement.status).toBe('halted');
    expect(held().reloadAttempts).toBeUndefined();
    h.controller.dispose();
  });

  it('中断中のrunの再開の途中で一時停止を指示すると、一時停止のまま再開する', async () => {
    const mem = memento();
    const { runId } = await legacyRun(mem, undefined);
    await controllerOn(mem, { readIssue: false }).controller.suspendRun(runId);
    const { h, reading, release } = blockedOn(mem);
    const resume = h.controller.resumeRun(runId);
    await reading;
    await h.controller.setHalted(runId, true);
    release();
    expect((await resume).message).toContain('一時停止のまま');
    const run = h.store.find(runId)!;
    expect(run.suspendedAt).toBeUndefined();
    expect(run.haltedByUser).toBe(true);
  });

  it('中断中のrunの再開の途中で中断を指示すると、再開しない', async () => {
    const mem = memento();
    const { runId } = await legacyRun(mem, undefined);
    await controllerOn(mem, { readIssue: false }).controller.suspendRun(runId);
    const { h, reading, release } = blockedOn(mem);
    const resume = h.controller.resumeRun(runId);
    await reading;
    await h.controller.suspendRun(runId);
    release();
    expect((await resume).ok).toBe(false);
    expect(h.store.find(runId)?.suspendedAt).toBeDefined();
  });

  it('中断中のrunの再開の途中で終了を指示すると、再開しない', async () => {
    const mem = memento();
    const { runId } = await legacyRun(mem, undefined);
    await controllerOn(mem, { readIssue: false }).controller.suspendRun(runId);
    const { h, reading, release } = blockedOn(mem);
    const resume = h.controller.resumeRun(runId);
    await reading;
    await h.controller.finishRun(runId);
    release();
    expect((await resume).ok).toBe(false);
    expect(h.store.find(runId)?.finishedAt).toBeDefined();
  });
});
