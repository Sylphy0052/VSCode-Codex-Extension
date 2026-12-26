import { seedLegacyRoadmapRun } from '../helpers/legacyRoadmapRun';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MementoLike } from '../../src/util/memento';
import type { ReflexJudgeDeps } from '../../src/orchestrator/planReflexReview';
import {
  TaskRunController,
  type TaskRunControllerDeps,
} from '../../src/orchestrator/taskRunController';
import type { TaskRunLease, TaskRunLeasePort } from '../../src/orchestrator/taskRunLease';
import type { OptimizationSpec } from '../../src/orchestrator/optimizeSpec';
import {
  findStageGate,
  openOptimizeGate,
  resolveStageGate,
} from '../../src/orchestrator/taskRunGates';
import { RETAIN_MERGE_LABEL } from '../../src/orchestrator/taskMergeRetention';
import { reviewGateResolution } from '../../src/orchestrator/taskRunGateReview';
import { reviewTaskRunPlanProposal } from '../../src/orchestrator/taskRunPlanReview';
import {
  addStageQuestion,
  findStageQuestion,
  markQuestionAwaitingUser,
} from '../../src/orchestrator/taskRunQuestions';
import { TaskRunStore } from '../../src/orchestrator/taskRunStore';
import {
  MAX_TASK_RUN_PARALLEL,
  approveTaskPlan,
  createTaskRun,
  getTask,
  finishTaskRunIfDone,
  closeTaskBeforeStart,
  isTaskOutOfScope,
  listTasks,
  proposeTaskPlan,
  type OptimizeGateReason,
  type OrchestratedTask,
  type StageGate,
  type StageQuestion,
  type StageGateChoice,
  type TaskRun,
} from '../../src/orchestrator/taskRunState';
import type { PauseStageOutcome, TaskStageRunner } from '../../src/orchestrator/taskStageRunner';
import {
  FIXTURE_NOW,
  haltedTask,
  makeRun,
  makeTask,
  reviewResult,
  runningTask,
  withOpenGate,
} from '../helpers/taskRunFixture';
import {
  listResumingStages,
  listStagesAwaitingDecision,
  pickStagesToStart,
  unmetTaskDependencies,
} from '../../src/orchestrator/taskRunScheduler';
import { RELOAD_STALE_TEXT } from '../../src/orchestrator/taskRunReloadNotice';
import { MAX_RELOAD_RESUMES } from '../../src/orchestrator/reloadResumePrompt';
import {
  buildRoadmapInitialPlan,
  buildRoadmapPlanNodes,
} from '../../src/orchestrator/taskRunRoadmap';
import { formatTaskRunState } from '../../src/orchestrator/taskRunOrchestratorTools';
import { createTaskRunRoadmapPort } from '../../src/orchestrator/taskRunRoadmapForge';
import {
  extractRoadmapChildren,
  formatRoadmapPlanSection,
  replaceRoadmapPlanSection,
  validateRoadmapPlan,
} from '../../src/orchestrator/roadmapImport';

/**
 * Issue #1854・#1856: `TaskRunController`の単体テスト。storeは実物の`TaskRunStore`（メモリ上の
 * memento）、runner・観測・専有権・ロードマップはモックにする。Reflexの審査（`taskRunPlanReview`・
 * `taskRunGateReview`）は審査の中身ではなくControllerの扱いを見るためモックにする。
 */

vi.mock('../../src/orchestrator/taskRunPlanReview', () => ({
  reviewTaskRunPlanProposal: vi.fn(),
}));
vi.mock('../../src/orchestrator/taskRunGateReview', () => ({
  reviewGateResolution: vi.fn(),
}));

const reviewPlan = vi.mocked(reviewTaskRunPlanProposal);
const reviewGate = vi.mocked(reviewGateResolution);

const REFLEX = {} as ReflexJudgeDeps;
const RUN_ID = 'run-1';
const ROOT = '/tmp/ws';

function createMemento(): MementoLike {
  const data = new Map<string, unknown>();
  return {
    get: <T>(key: string, defaultValue: T): T =>
      data.has(key) ? (data.get(key) as T) : defaultValue,
    update: (key, value) => {
      data.set(key, value);
      return Promise.resolve();
    },
  };
}

type RunnerMock = {
  [K in keyof TaskRunControllerDeps['runner']]: ReturnType<typeof vi.fn<TaskStageRunner[K]>>;
};

interface Harness {
  controller: TaskRunController;
  store: TaskRunStore;
  runner: RunnerMock;
  logs: string[];
  observation: {
    fetchIssueState: ReturnType<
      typeof vi.fn<TaskRunControllerDeps['observation']['fetchIssueState']>
    >;
    fetchMergeEvidence: ReturnType<
      typeof vi.fn<NonNullable<TaskRunControllerDeps['observation']['fetchMergeEvidence']>>
    >;
    fetchPullRequestState: ReturnType<
      typeof vi.fn<TaskRunControllerDeps['observation']['fetchPullRequestState']>
    >;
  };
}

async function setup(
  runs: readonly TaskRun[] = [],
  overrides: Partial<TaskRunControllerDeps> = {},
): Promise<Harness> {
  const store = new TaskRunStore(createMemento());
  for (const run of runs) {
    await store.update(run.runId, () => run);
  }
  const runner: RunnerMock = {
    pump: vi.fn<TaskStageRunner['pump']>().mockResolvedValue(true),
    stopStage: vi.fn<TaskStageRunner['stopStage']>().mockResolvedValue(true),
    stopLiveStagesOfRun: vi.fn<TaskStageRunner['stopLiveStagesOfRun']>().mockResolvedValue(0),
    pauseStage: vi
      .fn<TaskStageRunner['pauseStage']>()
      .mockResolvedValue({ ok: true, waitingForTurn: false }),
    resumeStage: vi.fn<TaskStageRunner['resumeStage']>().mockResolvedValue(true),
    instructStage: vi.fn<TaskStageRunner['instructStage']>().mockResolvedValue(true),
    answerQuestion: vi.fn<TaskStageRunner['answerQuestion']>().mockResolvedValue(true),
    cleanupRestoredTask: vi
      .fn<TaskStageRunner['cleanupRestoredTask']>()
      .mockResolvedValue(undefined),
  };
  const observation: Harness['observation'] = {
    fetchMergeEvidence: vi.fn(),
    fetchIssueState: vi
      .fn<TaskRunControllerDeps['observation']['fetchIssueState']>()
      .mockResolvedValue('open'),
    fetchPullRequestState: vi
      .fn<TaskRunControllerDeps['observation']['fetchPullRequestState']>()
      .mockResolvedValue('open'),
  };
  const logs: string[] = [];
  let seq = 0;
  const controller = new TaskRunController({
    store,
    runner,
    modelCatalog: () => ({ models: [], fallbackEfforts: [] }),
    recommendStageSettings: () => Promise.resolve(undefined),
    observation,
    pathExists: () => Promise.resolve(true),
    log: (message) => logs.push(message),
    now: () => FIXTURE_NOW,
    newId: () => `id-${String((seq += 1))}`,
    planAutoApprove: () => undefined,
    ...overrides,
  });
  return { controller, store, runner, logs, observation };
}

function stored(h: Harness, runId = RUN_ID, taskId?: string): TaskRun | OrchestratedTask {
  const run = h.store.find(runId);
  if (run === undefined) {
    throw new Error('runが無い');
  }
  if (taskId === undefined) {
    return run;
  }
  const task = getTask(run, taskId);
  if (task === undefined) {
    throw new Error('タスクが無い');
  }
  return task;
}

const runOf = (h: Harness, runId = RUN_ID): TaskRun => stored(h, runId) as TaskRun;
const taskOf = (h: Harness, taskId: string): OrchestratedTask =>
  stored(h, RUN_ID, taskId) as OrchestratedTask;

function planArgs(...ids: string[]): { tasks: object[] } {
  return {
    tasks: ids.map((id) => ({
      id,
      title: `タスク${id}`,
      summary: '概要',
      acceptanceCriteria: ['基準を満たす'],
      dependsOn: [],
    })),
  };
}

function drafting(): TaskRun {
  return createTaskRun({
    runId: RUN_ID,
    workspaceRoot: ROOT,
    engine: 'claude',
    maxParallel: 2,
    now: FIXTURE_NOW,
  });
}

function lease(overrides: Partial<TaskRunLease> = {}): TaskRunLease {
  return {
    version: 1,
    windowId: 'window-other',
    runId: RUN_ID,
    hostname: 'host-b',
    hostIdentity: '',
    pid: 4242,
    acquiredAt: FIXTURE_NOW.toISOString(),
    heartbeatAt: FIXTURE_NOW.toISOString(),
    ...overrides,
  } as TaskRunLease;
}

function leasePort(overrides: Partial<NonNullable<TaskRunControllerDeps['lease']>> = {}) {
  return {
    holds: vi.fn(() => false),
    acquire: vi.fn(() => Promise.resolve({ ok: true as const })),
    peek: vi.fn(() => Promise.resolve<TaskRunLease | undefined>(undefined)),
    forceAcquire: vi.fn(() => Promise.resolve()),
    release: vi.fn(() => Promise.resolve()),
    ...overrides,
  } as unknown as NonNullable<TaskRunControllerDeps['lease']>;
}

beforeEach(() => {
  reviewPlan.mockReset();
  reviewGate.mockReset();
});

// ---------------------------------------------------------------------------
// run の開始・一覧
// ---------------------------------------------------------------------------

describe('startRun', () => {
  it('動いているrunが無ければ新しく作って永続化し、購読者へ通知する', async () => {
    const h = await setup();
    const seen: (TaskRun | undefined)[] = [];
    h.controller.onTransition((prev, next) => seen.push(prev, next));

    const outcome = await h.controller.startRun({
      workspaceRoot: ROOT,
      engine: 'codex',
      maxParallel: 3,
      title: '  名前  ',
    });

    expect(outcome).toEqual({ ok: true, runId: 'id-1', reused: false });
    const run = runOf(h, 'id-1');
    expect(run.engine).toBe('codex');
    expect(run.maxParallel).toBe(3);
    expect(run.title).toBe('名前');
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBeUndefined();
    expect(seen[1]?.runId).toBe('id-1');
  });

  it('最適化の依頼を新しいrunの状態に保存する（Issue #2109）', async () => {
    const h = await setup();
    await h.controller.startRun({
      workspaceRoot: ROOT,
      engine: 'codex',
      maxParallel: 2,
      optimizeRequest: { objective: '起動を速くする', metric: 'bench' },
    });
    expect(runOf(h, 'id-1').optimizeRequest).toEqual({
      objective: '起動を速くする',
      metric: 'bench',
    });
  });

  it('同じフォルダに動いているrunがあれば再利用する。parallelなら新しく作る', async () => {
    const h = await setup([makeRun([])]);

    const reused = await h.controller.startRun({
      workspaceRoot: ROOT,
      engine: 'claude',
      maxParallel: 2,
    });
    const parallel = await h.controller.startRun({
      workspaceRoot: ROOT,
      engine: 'claude',
      maxParallel: 2,
      parallel: true,
    });

    expect(reused).toEqual({ ok: true, runId: RUN_ID, reused: true });
    expect(parallel).toEqual({ ok: true, runId: 'id-1', reused: false });
    expect(
      h.controller
        .listActive(ROOT)
        .map((r) => r.runId)
        .sort(),
    ).toEqual(['id-1', RUN_ID]);
    expect(h.controller.listInFolder(ROOT)).toHaveLength(2);
    expect(h.controller.listInFolder('/other')).toEqual([]);
  });

  it('並列上限が範囲外なら作らずに断る', async () => {
    const h = await setup();

    const outcome = await h.controller.startRun({
      workspaceRoot: ROOT,
      engine: 'claude',
      maxParallel: MAX_TASK_RUN_PARALLEL + 1,
    });

    expect(outcome.ok).toBe(false);
    expect(h.store.list()).toHaveLength(0);
  });
});

describe('通知と状態更新', () => {
  it('購読の解除後は通知しない。購読者が投げてもログに残して続ける', async () => {
    const h = await setup([makeRun([])]);
    const calls: string[] = [];
    const sub = h.controller.onTransition(() => calls.push('a'));
    h.controller.onTransition(() => {
      throw new Error('購読者の失敗');
    });

    h.controller.refreshKanban(RUN_ID);
    sub.dispose();
    h.controller.refreshKanban(RUN_ID);
    h.controller.refreshKanban('missing');

    expect(calls).toEqual(['a']);
    expect(h.logs).toHaveLength(2);
    expect(h.logs[0]).toContain('状態の通知に失敗しました');
  });

  it('updateRunは変化があったときだけ通知し、runが無ければundefinedを返す', async () => {
    const h = await setup([makeRun([])]);
    const listener = vi.fn();
    h.controller.onTransition(listener);

    expect(await h.controller.updateRun('missing', (r) => r)).toBeUndefined();
    await h.controller.updateRun(RUN_ID, (r) => r);
    expect(listener).not.toHaveBeenCalled();
    await h.controller.updateRun(RUN_ID, (r) => ({ ...r, maxParallel: 5 }));

    expect(listener).toHaveBeenCalledTimes(1);
    expect(h.controller.find(RUN_ID)?.maxParallel).toBe(5);
  });

  it('setTitleは表示名を付け替え、runが無ければfalse', async () => {
    const h = await setup([makeRun([])]);

    expect(await h.controller.setTitle(RUN_ID, '新しい名前')).toBe(true);
    expect(runOf(h).title).toBe('新しい名前');
    expect(await h.controller.setTitle('missing', 'x')).toBe(false);
  });

  it('boardは保存したrunから盤面を作る', async () => {
    const h = await setup([makeRun([haltedTask('T1')])]);

    const board = h.controller.board(RUN_ID, [ROOT]);

    expect(JSON.stringify(board)).toContain('T1');
  });

  it('forgetは推奨値のキャッシュを捨てる', async () => {
    const recommend = vi.fn().mockResolvedValue({ model: 'm', effort: '', reason: 'r' });
    const h = await setup([makeRun([makeTask('T1', 'implement', 'notStarted')])], {
      recommendStageSettings: recommend,
    });
    const ref = { taskId: 'T1', stage: 'implement' as const };

    await h.controller.recommend(RUN_ID, ref);
    expect(h.controller.recommendations(RUN_ID).size).toBe(1);
    h.controller.forget(RUN_ID);

    expect(h.controller.recommendations(RUN_ID).size).toBe(0);
    await h.controller.recommend(RUN_ID, ref);
    expect(recommend).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// 専有権
// ---------------------------------------------------------------------------

describe('専有権', () => {
  it('leaseが無ければ常に許可し、状態は他のウィンドウ保持なしと答える', async () => {
    const h = await setup([makeRun([])]);

    expect(await h.controller.ensureLease(RUN_ID)).toEqual({ ok: true, message: '' });
    expect(await h.controller.leaseStatus(RUN_ID)).toEqual({ heldByOther: false });
    expect((await h.controller.transferLease(RUN_ID)).ok).toBe(false);
  });

  it('持っていれば取り直さず、持っていなければ取る。取れなければ持ち主を示して断る', async () => {
    const port = leasePort();
    const h = await setup([makeRun([])], { lease: port });

    expect((await h.controller.ensureLease(RUN_ID)).ok).toBe(true);
    expect(port.acquire).toHaveBeenCalledTimes(1);

    vi.mocked(port.holds).mockReturnValue(true);
    expect((await h.controller.ensureLease(RUN_ID)).ok).toBe(true);
    expect(port.acquire).toHaveBeenCalledTimes(1);

    vi.mocked(port.holds).mockReturnValue(false);
    (port.acquire as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, holder: lease() });
    const rejected = await h.controller.ensureLease(RUN_ID);
    expect(rejected.ok).toBe(false);
    expect(rejected.message).toContain('専有権');
  });

  it('専有権を取れない間は、状態を書き換える操作を断る', async () => {
    const port = leasePort({
      acquire: vi.fn(() => Promise.resolve({ ok: false as const, holder: lease() })),
    } as never);
    const h = await setup([makeRun([haltedTask('T1')])], { lease: port });

    const results = [
      await h.controller.setHalted(RUN_ID, true),
      await h.controller.finishRun(RUN_ID),
      await h.controller.suspendRun(RUN_ID),
      await h.controller.retryStage(RUN_ID, 'T1'),
      await h.controller.setMaxParallel(RUN_ID, 3),
      await h.controller.stopStage(RUN_ID, 'T1'),
      await h.controller.instructTask(RUN_ID, 'T1', '指示'),
    ];

    expect(results.every((r) => !r.ok)).toBe(true);
    expect(h.runner.stopStage).not.toHaveBeenCalled();
    expect(runOf(h).haltedByUser).toBe(false);
  });

  it('leaseStatusは新しいheartbeatを持つ別のウィンドウだけを「他が保持」とする', async () => {
    const port = leasePort();
    const h = await setup([makeRun([])], { lease: port });
    const peek = port.peek as ReturnType<typeof vi.fn>;

    expect(await h.controller.leaseStatus(RUN_ID)).toEqual({ heldByOther: false });

    peek.mockResolvedValue(lease());
    const fresh = await h.controller.leaseStatus(RUN_ID);
    expect(fresh.heldByOther).toBe(true);
    expect(fresh.holderText).toBeTruthy();

    peek.mockResolvedValue(lease({ heartbeatAt: '2026-09-29T00:00:00Z' }));
    expect(await h.controller.leaseStatus(RUN_ID)).toEqual({ heldByOther: false });

    peek.mockResolvedValue(lease({ heartbeatAt: 'invalid' }));
    expect(await h.controller.leaseStatus(RUN_ID)).toEqual({ heldByOther: false });

    vi.mocked(port.holds).mockReturnValue(true);
    expect(await h.controller.leaseStatus(RUN_ID)).toEqual({ heldByOther: false });
  });

  it('transferLeaseは無条件で奪い、盤面を再通知する', async () => {
    const port = leasePort();
    const h = await setup([makeRun([])], { lease: port });
    const listener = vi.fn();
    h.controller.onTransition(listener);

    const result = await h.controller.transferLease(RUN_ID);

    expect(result.ok).toBe(true);
    expect(port.forceAcquire).toHaveBeenCalledWith(RUN_ID);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('専有権を失ったら動いていた工程を止めて記録する。止められなくてもログに残す', async () => {
    const h = await setup([makeRun([])]);
    h.runner.stopLiveStagesOfRun.mockResolvedValueOnce(2);
    h.controller.handleLeaseLost(RUN_ID, lease());
    await vi.waitFor(() => expect(h.logs.some((l) => l.includes('2件止めた'))).toBe(true));

    h.runner.stopLiveStagesOfRun.mockRejectedValueOnce(new Error('停止失敗'));
    h.controller.handleLeaseLost(RUN_ID, undefined);
    await vi.waitFor(() =>
      expect(h.logs.some((l) => l.includes('止められませんでした'))).toBe(true),
    );
    expect(h.runner.stopLiveStagesOfRun).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// 推奨値
// ---------------------------------------------------------------------------

describe('recommend', () => {
  const ref = { taskId: 'T1', stage: 'implement' as const };

  it('求めた推奨値を1回だけ求めて保存し、runやタスクが無ければundefined', async () => {
    const recommend = vi.fn().mockResolvedValue({ model: 'm1', effort: 'high', reason: '理由' });
    const h = await setup([makeRun([makeTask('T1', 'implement', 'notStarted')])], {
      recommendStageSettings: recommend,
    });

    const first = await h.controller.recommend(RUN_ID, ref);
    const second = await h.controller.recommend(RUN_ID, ref);

    expect(first).toEqual(second);
    expect(recommend).toHaveBeenCalledTimes(1);
    expect([...h.controller.recommendations(RUN_ID).values()]).toHaveLength(1);
    expect(await h.controller.recommend('missing', ref)).toBeUndefined();
    expect(await h.controller.recommend(RUN_ID, { ...ref, taskId: 'T9' })).toBeUndefined();
  });

  it('失敗はログに残して覚えず、次に求め直す', async () => {
    const recommend = vi
      .fn()
      .mockRejectedValueOnce(new Error('失敗'))
      .mockResolvedValueOnce({ model: 'm', effort: '', reason: 'r' });
    const h = await setup([makeRun([makeTask('T1', 'implement', 'notStarted')])], {
      recommendStageSettings: recommend,
    });

    expect(await h.controller.recommend(RUN_ID, ref)).toBeUndefined();
    expect(h.logs[0]).toContain('推奨値を求められませんでした');
    expect(await h.controller.recommend(RUN_ID, ref)).toMatchObject({ model: 'm' });
    expect(recommend).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// 計画
// ---------------------------------------------------------------------------

describe('proposePlan・approvePlan', () => {
  it('不正な引数は断り、正しい計画は採番して承認待ちにする', async () => {
    const h = await setup([drafting()]);

    expect((await h.controller.proposePlan(RUN_ID, { tasks: [] })).ok).toBe(false);
    const result = await h.controller.proposePlan(RUN_ID, planArgs('a', 'b'));

    expect(result.ok).toBe(true);
    expect(result.message).toContain('a → T1');
    expect(result.message).toContain('b → T2');
    expect(runOf(h).planStatus).toBe('awaitingApproval');
    expect(runOf(h).taskOrder).toEqual(['T1', 'T2']);
    expect(h.runner.pump).not.toHaveBeenCalled();
  });

  it('runが無ければ断る', async () => {
    const h = await setup();

    const result = await h.controller.proposePlan('missing', planArgs('a'));

    expect(result).toEqual({ ok: false, message: 'runが見つからない' });
  });

  it('既存のIssueがcloseされている・確かめられない計画は断る。openなら受け付ける', async () => {
    const h = await setup([drafting()]);
    const withIssue = (n: number): { tasks: object[] } => ({
      tasks: [{ ...planArgs('a').tasks[0], existingIssueNumber: n }],
    });
    h.observation.fetchIssueState.mockResolvedValueOnce('closed');
    const closed = await h.controller.proposePlan(RUN_ID, withIssue(11));
    h.observation.fetchIssueState.mockResolvedValueOnce('unknown');
    const unknown = await h.controller.proposePlan(RUN_ID, withIssue(12));
    const open = await h.controller.proposePlan(RUN_ID, withIssue(13));

    expect(closed.message).toContain('#11はcloseされている');
    expect(unknown.message).toContain('#12を確かめられない');
    expect(open.ok).toBe(true);
    expect(h.observation.fetchIssueState).toHaveBeenCalledWith(ROOT, 13);
  });

  it('同じフォルダの別のrunが扱っているIssueを含む計画は断る', async () => {
    const other = {
      ...makeRun([makeTask('T1', 'implement', 'running', { existingIssueNumber: 21 })]),
      runId: 'run-other',
    };
    const h = await setup([drafting(), other]);

    const result = await h.controller.proposePlan(RUN_ID, {
      tasks: [{ ...planArgs('a').tasks[0], existingIssueNumber: 21 }],
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain('#21は別のrun');
  });

  it('planAutoApproveが有効でReflexが妥当とすれば、自動承認して工程を回す', async () => {
    reviewPlan.mockResolvedValue({ kind: 'approved', summary: '妥当' });
    const h = await setup([drafting()], {
      planAutoApprove: () => ({ reflex: REFLEX, threshold: 0.8 }),
    });

    const result = await h.controller.proposePlan(RUN_ID, planArgs('a'));

    expect(result.message).toContain('自動承認');
    expect(runOf(h).planStatus).toBe('approved');
    expect(runOf(h).planReview).toMatchObject({ autoApproved: true, summary: '妥当' });
    expect(h.runner.pump).toHaveBeenCalledWith(RUN_ID);
  });

  it('manualApprovalならReflexに掛けず、承認待ちのまま採番の対応を返す（Issue #2423）', async () => {
    reviewPlan.mockResolvedValue({ kind: 'approved', summary: '妥当' });
    const h = await setup([drafting()], {
      planAutoApprove: () => ({ reflex: REFLEX, threshold: 0.8 }),
    });

    const result = await h.controller.proposePlan(RUN_ID, planArgs('a'), { manualApproval: true });

    expect(result.ok).toBe(true);
    expect(result.ok && [...(result.assigned ?? new Map()).keys()]).toEqual(['a']);
    expect(reviewPlan).not.toHaveBeenCalled();
    expect(runOf(h).planStatus).toBe('awaitingApproval');
    expect(h.runner.pump).not.toHaveBeenCalled();
  });

  it('Reflexが妥当としなければ承認待ちのまま、審査の結果だけ残す', async () => {
    reviewPlan.mockResolvedValue({ kind: 'needsUser', summary: '要確認' });
    const h = await setup([drafting()], {
      planAutoApprove: () => ({ reflex: REFLEX, threshold: 0.8 }),
    });

    await h.controller.proposePlan(RUN_ID, planArgs('a'));

    expect(runOf(h).planStatus).toBe('awaitingApproval');
    expect(runOf(h).planReview).toMatchObject({ autoApproved: false, summary: '要確認' });
  });

  it('approvePlanは承認待ちの計画だけを承認して工程を回す', async () => {
    const h = await setup([drafting()]);

    expect((await h.controller.approvePlan(RUN_ID)).ok).toBe(false);
    await h.controller.proposePlan(RUN_ID, planArgs('a'));
    const approved = await h.controller.approvePlan(RUN_ID);

    expect(approved).toEqual({ ok: true, message: '計画を承認した' });
    expect(runOf(h).planStatus).toBe('approved');
    expect(h.runner.pump).toHaveBeenCalledTimes(1);
    expect((await h.controller.approvePlan(RUN_ID)).ok).toBe(false);
  });

  it('審査した計画から変わっていれば承認しない', async () => {
    const h = await setup([drafting()]);
    await h.controller.proposePlan(RUN_ID, planArgs('a'));

    const result = await h.controller.approvePlan(RUN_ID, '[]');

    expect(result.ok).toBe(false);
    expect(result.message).toContain('計画が変わりました');
    expect(runOf(h).planStatus).toBe('awaitingApproval');
  });

  it('承認時に別のrunが同じIssueを扱い始めていれば承認しない', async () => {
    const h = await setup([drafting()]);
    await h.controller.proposePlan(RUN_ID, {
      tasks: [{ ...planArgs('a').tasks[0], existingIssueNumber: 31 }],
    });
    await h.store.update('run-other', () => ({
      ...makeRun([makeTask('T1', 'implement', 'running', { existingIssueNumber: 31 })]),
      runId: 'run-other',
    }));

    const result = await h.controller.approvePlan(RUN_ID);

    expect(result.ok).toBe(false);
    expect(result.message).toContain('#31');
    expect(runOf(h).planStatus).toBe('awaitingApproval');
  });
});

describe('approvePlanByReview', () => {
  async function awaiting(overrides: Partial<TaskRunControllerDeps> = {}): Promise<Harness> {
    const h = await setup([drafting()], overrides);
    await h.controller.proposePlan(RUN_ID, planArgs('a'));
    return h;
  }
  const config = { planReview: () => ({ reflex: REFLEX, threshold: 0.8 }) };

  it('承認待ちでなければ決着済みとして断る', async () => {
    const h = await setup([makeRun([])]);

    const result = await h.controller.approvePlanByReview(RUN_ID);

    expect(result).toEqual({ decided: { ok: false, message: '承認待ちの計画がありません' } });
  });

  it('Reflexの審査が無効なら人に確かめる（reviewedPlanを返す）', async () => {
    const h = await awaiting();

    const result = await h.controller.approvePlanByReview(RUN_ID);

    expect(result).toMatchObject({ needsUser: { summary: undefined } });
    expect(reviewPlan).not.toHaveBeenCalled();
  });

  it('妥当と判定されれば承認する', async () => {
    reviewPlan.mockResolvedValue({ kind: 'approved', summary: '妥当' });
    const h = await awaiting(config);

    const result = await h.controller.approvePlanByReview(RUN_ID);

    expect(result).toEqual({ decided: { ok: true, message: '計画を承認した' } });
    expect(runOf(h).planReview).toMatchObject({ autoApproved: true });
  });

  it('妥当でなければ人に回し、同じ計画は審査し直さない。判定失敗は覚えず審査し直す', async () => {
    reviewPlan.mockResolvedValue({ kind: 'needsUser', summary: '要確認' });
    const h = await awaiting(config);

    const first = await h.controller.approvePlanByReview(RUN_ID);
    const second = await h.controller.approvePlanByReview(RUN_ID);

    expect(first).toMatchObject({ needsUser: { summary: '要確認' } });
    expect(second).toMatchObject({ needsUser: { summary: '要確認' } });
    expect(reviewPlan).toHaveBeenCalledTimes(1);

    const h2 = await awaiting(config);
    reviewPlan.mockResolvedValue({ kind: 'needsUser', summary: '判定なし', failed: true });
    await h2.controller.approvePlanByReview(RUN_ID);
    await h2.controller.approvePlanByReview(RUN_ID);
    expect(reviewPlan).toHaveBeenCalledTimes(3);
  });

  it('承認を拒まれたら審査の記録を自動承認でなくす', async () => {
    reviewPlan.mockResolvedValue({ kind: 'approved', summary: '妥当' });
    const h = await setup([drafting()], config);
    await h.controller.proposePlan(RUN_ID, {
      tasks: [{ ...planArgs('a').tasks[0], existingIssueNumber: 41 }],
    });
    await h.store.update('run-other', () => ({
      ...makeRun([makeTask('T1', 'implement', 'running', { existingIssueNumber: 41 })]),
      runId: 'run-other',
    }));

    const result = await h.controller.approvePlanByReview(RUN_ID);

    expect(result).toMatchObject({ decided: { ok: false } });
    expect(runOf(h).planReview?.autoApproved).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// run の停止・終了・中断・再開
// ---------------------------------------------------------------------------

describe('setHalted', () => {
  it('一時停止して、解くと工程を回す。runが無ければ断る', async () => {
    const h = await setup([makeRun([])]);

    expect((await h.controller.setHalted(RUN_ID, true)).message).toBe('runを一時停止した');
    expect(runOf(h).haltedByUser).toBe(true);
    expect(h.runner.pump).not.toHaveBeenCalled();
    expect((await h.controller.setHalted(RUN_ID, false)).message).toBe('runの一時停止を解いた');
    expect(h.runner.pump).toHaveBeenCalledTimes(1);
    expect((await h.controller.setHalted('missing', true)).ok).toBe(false);
  });
});

describe('finishRun', () => {
  it('実行中の工程を止めてからrunを終え、専有権を手放す', async () => {
    const port = leasePort({ holds: vi.fn(() => true) });
    const h = await setup([makeRun([makeTask('T1', 'implement', 'running')])], { lease: port });

    const result = await h.controller.finishRun(RUN_ID);

    expect(result).toEqual({ ok: true, message: 'runを終えた' });
    expect(h.runner.stopStage).toHaveBeenCalledWith(RUN_ID, 'T1');
    expect(runOf(h).finishedAt).toBeDefined();
    expect(port.release).toHaveBeenCalledWith(RUN_ID);
  });

  it('止め損ねてもログに残して終える。終わっていれば何もしない。runが無ければ断る', async () => {
    const h = await setup([makeRun([makeTask('T1', 'implement', 'running')])]);
    h.runner.stopStage.mockRejectedValueOnce(new Error('止まらない'));

    expect((await h.controller.finishRun(RUN_ID)).ok).toBe(true);
    expect(h.logs.some((l) => l.includes('T1の工程を止められませんでした'))).toBe(true);
    expect(await h.controller.finishRun(RUN_ID)).toEqual({
      ok: true,
      message: 'runは終わっている',
    });
    expect((await h.controller.finishRun('missing')).ok).toBe(false);
  });
});

describe('suspendRun・resumeRun・reopenRun', () => {
  it('中断すると工程を止め、再び中断しても成功扱い（冪等）', async () => {
    const h = await setup([makeRun([makeTask('T1', 'implement', 'running')])]);

    expect(await h.controller.suspendRun(RUN_ID)).toEqual({ ok: true, message: 'runを中断した' });
    expect(runOf(h).suspendedAt).toBeDefined();
    expect(h.runner.stopStage).toHaveBeenCalledTimes(1);
    expect(await h.controller.suspendRun(RUN_ID)).toEqual({
      ok: true,
      message: 'runは中断している',
    });
    expect((await h.controller.suspendRun('missing')).ok).toBe(false);
  });

  it('終わったrunは中断できない', async () => {
    const h = await setup([{ ...makeRun([]), finishedAt: FIXTURE_NOW.toISOString() }]);

    expect(await h.controller.suspendRun(RUN_ID)).toEqual({
      ok: false,
      message: 'runは終わっている',
    });
  });

  it('一時停止中でない再開待ちの工程は、中断で一時停止へ戻す', async () => {
    const task = makeTask('T1', 'implement', 'running', {
      currentAttemptId: 'a1',
      pause: { phase: 'resuming', reason: '理由', requestedAt: FIXTURE_NOW.toISOString() },
    } as Partial<OrchestratedTask>);
    const h = await setup([makeRun([task])]);

    await h.controller.suspendRun(RUN_ID);

    expect(taskOf(h, 'T1').pause?.phase).toBe('paused');
    expect(h.runner.stopStage).not.toHaveBeenCalled();
  });

  it('中断したrunを再開し、工程を回す', async () => {
    const h = await setup([makeRun([makeTask('T1', 'implement', 'halted')])]);
    await h.controller.suspendRun(RUN_ID);

    const result = await h.controller.resumeRun(RUN_ID);

    expect(result).toEqual({ ok: true, message: 'runを再開した' });
    expect(runOf(h).suspendedAt).toBeUndefined();
    expect(h.runner.pump).toHaveBeenCalled();
  });

  it('再開できない場合は理由を返す', async () => {
    const suspended = { ...makeRun([]), suspendedAt: FIXTURE_NOW.toISOString() };
    const active = { ...makeRun([]), runId: 'run-active' };
    const h = await setup([
      suspended,
      active,
      { ...makeRun([]), runId: 'run-done', finishedAt: 'x' },
    ]);

    expect((await h.controller.resumeRun('missing')).message).toBe('runが見つからない');
    expect((await h.controller.resumeRun('run-done')).message).toBe('runは終わっている');
    expect((await h.controller.resumeRun('run-active')).message).toBe('runは中断していない');
    const blocked = await h.controller.resumeRun(RUN_ID);
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toContain('先にそのrunを中断する');
    expect((await h.controller.resumeRun(RUN_ID, { parallel: true })).ok).toBe(true);
  });

  it('終わったrunを再び動かす。動いているrunは断る', async () => {
    const done = {
      ...makeRun([makeTask('T1', 'implement', 'halted')]),
      finishedAt: FIXTURE_NOW.toISOString(),
    };
    const h = await setup([done, { ...makeRun([]), runId: 'run-active' }]);

    expect((await h.controller.reopenRun('missing')).ok).toBe(false);
    expect((await h.controller.reopenRun('run-active')).message).toBe('runは動いている');
    expect(await h.controller.reopenRun(RUN_ID)).toEqual({ ok: true, message: 'runを再開した' });
    expect(runOf(h).finishedAt).toBeUndefined();
    expect(h.runner.pump).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// やり直し・完了にする
// ---------------------------------------------------------------------------

describe('retryStage', () => {
  it('止まった工程を未着手へ戻す', async () => {
    const h = await setup([makeRun([haltedTask('T1')])]);

    const result = await h.controller.retryStage(RUN_ID, 'T1');

    expect(result.ok).toBe(true);
    expect(taskOf(h, 'T1').stages.implement.status).toBe('notStarted');
  });

  it('上限で止めた工程を人がやり直すと、再読み込みの回数を消す（Issue #2231）', async () => {
    const h = await setup([
      makeRun([haltedTask('T1', { reloadAttempts: { implement: MAX_RELOAD_RESUMES } })]),
    ]);

    await h.controller.retryStage(RUN_ID, 'T1');

    expect(taskOf(h, 'T1').reloadAttempts).toBeUndefined();
  });

  it('失敗の関門が開いていれば、ユーザーの「やり直す」で決着させる', async () => {
    const run = withOpenGate(makeRun([haltedTask('T1')]), 'T1', 'g1', 'stageFailed');
    const h = await setup([run]);

    const result = await h.controller.retryStage(RUN_ID, 'T1');

    expect(result.ok).toBe(true);
    expect(findStageGate(runOf(h), 'T1', 'g1')?.resolution).toMatchObject({
      choice: 'retry',
      by: 'user',
    });
  });

  it('止まっていない・終わった・中断した・停止処理中・runが無いときは断る', async () => {
    const h = await setup([
      makeRun([
        makeTask('T1', 'implement', 'running'),
        haltedTask('T2', { attention: 'stopping' }),
      ]),
      { ...makeRun([haltedTask('T1')]), runId: 'run-done', finishedAt: FIXTURE_NOW.toISOString() },
      {
        ...makeRun([haltedTask('T1')]),
        runId: 'run-suspended',
        suspendedAt: FIXTURE_NOW.toISOString(),
      },
    ]);

    expect((await h.controller.retryStage(RUN_ID, 'T1')).message).toContain(
      '止まっている工程が無い',
    );
    expect((await h.controller.retryStage(RUN_ID, 'T9')).message).toContain(
      '止まっている工程が無い',
    );
    expect((await h.controller.retryStage(RUN_ID, 'T2')).message).toContain('停止処理中');
    expect((await h.controller.retryStage('run-done', 'T1')).message).toContain('終わっている');
    expect((await h.controller.retryStage('run-suspended', 'T1')).message).toContain(
      '中断している',
    );
    expect((await h.controller.retryStage('missing', 'T1')).message).toBe('runが見つからない');
  });
});

describe('closeTask', () => {
  const REASON = '重複Issueのため取り下げ';

  it('正常系: 理由付きでmergeせずに完了にし、記録を残して工程を回す', async () => {
    const h = await setup([makeRun([haltedTask('T1'), makeTask('T2', 'implement', 'notStarted')])]);

    const result = await h.controller.closeTask(RUN_ID, 'T1', REASON);

    expect(result).toEqual({ ok: true, message: 'T1をmergeせずに完了にした' });
    const task = taskOf(h, 'T1');
    expect(task.closedWithoutMerge).toMatchObject({ reason: REASON, by: 'user' });
    expect(task.attention).toBe('none');
    expect(
      Object.values(task.stages).every((s) => s.status === 'done' || s.status === 'skipped'),
    ).toBe(true);
    // 他のタスクが残っているのでrunは終わらない
    expect(runOf(h).finishedAt).toBeUndefined();
    expect(h.runner.pump).toHaveBeenCalledWith(RUN_ID);
  });

  it('正常系: 全タスクが終わればrunも終える', async () => {
    const h = await setup([makeRun([haltedTask('T1')])]);

    await h.controller.closeTask(RUN_ID, 'T1', REASON);

    expect(runOf(h).finishedAt).toBeDefined();
  });

  it('正常系: 失敗の関門が開いていれば、ユーザーの「mergeせずに完了にする」判断として決着させる', async () => {
    const run = withOpenGate(makeRun([haltedTask('T1')]), 'T1', 'g1', 'stageFailed');
    const h = await setup([run]);

    const result = await h.controller.closeTask(RUN_ID, 'T1', REASON);

    expect(result.ok).toBe(true);
    expect(findStageGate(runOf(h), 'T1', 'g1')).toMatchObject({
      status: 'resolved',
      resolution: { choice: 'close', by: 'user' },
    });
    expect(taskOf(h, 'T1').closedWithoutMerge?.reason).toBe(REASON);
  });

  it('異常系: 存在しないタスクは完了にできない', async () => {
    const h = await setup([makeRun([haltedTask('T1')])]);

    const result = await h.controller.closeTask(RUN_ID, 'T9', REASON);

    expect(result).toEqual({ ok: false, message: 'T9を完了にできない: 止まっている工程が無い' });
    expect(h.runner.pump).not.toHaveBeenCalled();
  });

  it('異常系: 存在しないrunは断る', async () => {
    const h = await setup();

    const result = await h.controller.closeTask('missing', 'T1', REASON);

    expect(result).toEqual({ ok: false, message: 'runが見つからない' });
  });

  it('異常系: 理由が空・空白だけなら断り、状態を変えない', async () => {
    const h = await setup([makeRun([haltedTask('T1')])]);

    for (const reason of ['', '   ', '\n\t']) {
      const result = await h.controller.closeTask(RUN_ID, 'T1', reason);
      expect(result).toEqual({ ok: false, message: 'T1を完了にできない: 理由が空' });
    }
    expect(taskOf(h, 'T1').closedWithoutMerge).toBeUndefined();
    expect(taskOf(h, 'T1').stages.implement.status).toBe('halted');
    expect(h.runner.pump).not.toHaveBeenCalled();
  });

  it('異常系: すでに完了済みのタスクは完了にできない（2回目の完了も断る）', async () => {
    const h = await setup([
      makeRun([makeTask('T1', 'mergeCleanup', 'done'), haltedTask('T2'), haltedTask('T3')]),
    ]);

    const merged = await h.controller.closeTask(RUN_ID, 'T1', REASON);
    expect(merged).toEqual({ ok: false, message: 'T1を完了にできない: 止まっている工程が無い' });

    expect((await h.controller.closeTask(RUN_ID, 'T2', REASON)).ok).toBe(true);
    const again = await h.controller.closeTask(RUN_ID, 'T2', REASON);
    expect(again).toEqual({ ok: false, message: 'T2を完了にできない: 止まっている工程が無い' });
    expect(taskOf(h, 'T2').closedWithoutMerge?.reason).toBe(REASON);
  });

  it('異常系: 止まっていない工程・停止処理中のタスクは完了にできない', async () => {
    const h = await setup([
      makeRun([
        makeTask('T1', 'implement', 'running'),
        haltedTask('T2', { attention: 'stopping' }),
      ]),
    ]);

    expect((await h.controller.closeTask(RUN_ID, 'T1', REASON)).message).toContain(
      '止まっている工程が無い',
    );
    expect((await h.controller.closeTask(RUN_ID, 'T2', REASON)).message).toContain('停止処理中');
  });

  it('異常系: 終わったrun・中断したrunでは完了にできない', async () => {
    const h = await setup([
      { ...makeRun([haltedTask('T1')]), runId: 'run-done', finishedAt: FIXTURE_NOW.toISOString() },
      {
        ...makeRun([haltedTask('T1')]),
        runId: 'run-suspended',
        suspendedAt: FIXTURE_NOW.toISOString(),
      },
    ]);

    expect((await h.controller.closeTask('run-done', 'T1', REASON)).message).toContain(
      '終わっている',
    );
    expect((await h.controller.closeTask('run-suspended', 'T1', REASON)).message).toContain(
      '中断している',
    );
  });

  it('異常系: レビュー指摘の関門が開いていれば先に決着させるよう断る', async () => {
    const gate: StageGate = {
      gateId: 'g1',
      kind: 'reviewFindings',
      stage: 'review',
      status: 'awaitingUser',
      detail: '指摘',
      reflexSummary: undefined,
      resolution: undefined,
      openedAt: FIXTURE_NOW.toISOString(),
    };
    const task = makeTask('T1', 'mergeCleanup', 'halted', {
      review: reviewResult(false, ['指摘']),
      gates: [gate],
    });
    const h = await setup([makeRun([task])]);

    const result = await h.controller.closeTask(RUN_ID, 'T1', REASON);

    expect(result.ok).toBe(false);
    expect(result.message).toContain('レビューの関門を先に決着させる');
  });
});

// ---------------------------------------------------------------------------
// 復元
// ---------------------------------------------------------------------------

const RECOVERY_RUN = 'a0b28bc0-40c0-47c7-bc3a-a40d522e9814';
const ORIGINAL_REPO = 'Sylphy0052/VSCode-Codex-Extension';

function recoveryTask(
  taskId: string,
  issueNumber: number,
  number: number,
  status: 'halted' | 'done' = 'halted',
): OrchestratedTask {
  return makeTask(taskId, 'mergeCleanup', status, {
    issueNumber,
    branch: `feature/${String(issueNumber)}/${taskId.toLowerCase()}-a0b28bc0`,
    pullRequest: { number, url: `https://github.com/${ORIGINAL_REPO}/pull/${String(number)}` },
  });
}

describe('保持指定のあるタスクの復元', () => {
  it('旧版で修正PRの完了が保留された場合も、対象PRの明示承認まで復元と削除を保留する', async () => {
    const runId = '115cce85-9833-4123-8a31-023bd6441a64';
    const pullRequest = { number: 2300, url: `https://github.com/${ORIGINAL_REPO}/pull/2300` };
    const task = makeTask('T1', 'mergeCleanup', 'halted', {
      issueNumber: 2299,
      branch: 'feature/2299/t1-115cce85',
      pullRequest,
    });
    const h = await setup([{ ...makeRun([task]), runId }]);
    h.observation.fetchPullRequestState.mockResolvedValue('merged');
    h.observation.fetchMergeEvidence.mockResolvedValue({
      ok: true,
      repository: { forge: 'github', host: 'github.com', path: ORIGINAL_REPO },
    });
    h.observation.fetchIssueState.mockResolvedValue('closed');

    await h.controller.restore();
    expect(stored(h, runId, 'T1')).toMatchObject({
      stages: { mergeCleanup: { status: 'halted' } },
      failure: expect.stringContaining('保持を承認'),
    });
    expect(h.runner.cleanupRestoredTask).not.toHaveBeenCalled();

    expect((await h.controller.approveTaskMergeRetention(runId, 'T1', pullRequest)).ok).toBe(true);
    await h.controller.restore();
    expect(stored(h, runId, 'T1')).toMatchObject({ stages: { mergeCleanup: { status: 'done' } } });
    expect(h.runner.cleanupRestoredTask).toHaveBeenCalledExactlyOnceWith(runId, 'T1');
  });

  it('修正runの同じブランチでも別のPRには保持承認を保存できない', async () => {
    const runId = '115cce85-9833-4123-8a31-023bd6441a64';
    const pullRequest = { number: 2400, url: `https://github.com/${ORIGINAL_REPO}/pull/2400` };
    const task = makeTask('T1', 'mergeCleanup', 'halted', {
      issueNumber: 2299,
      branch: 'feature/2299/t1-115cce85',
      pullRequest,
    });
    const h = await setup([{ ...makeRun([task]), runId }]);

    expect((await h.controller.approveTaskMergeRetention(runId, 'T1', pullRequest)).ok).toBe(false);
    await h.controller.restore();
    expect(h.observation.fetchMergeEvidence).not.toHaveBeenCalled();
    expect(h.runner.cleanupRestoredTask).not.toHaveBeenCalled();
  });

  it('旧runは承認がそろうまで保留し、正規の承認と観測で4件を一度ずつ完了にする', async () => {
    const tasks = [
      recoveryTask('T2', 2288, 2297),
      recoveryTask('T3', 2289, 2298),
      recoveryTask('T4', 2290, 2296),
    ];
    const h = await setup([
      {
        ...makeRun([makeTask('T1', 'mergeCleanup', 'done'), ...tasks]),
        runId: RECOVERY_RUN,
      },
    ]);
    h.observation.fetchPullRequestState.mockResolvedValue('merged');
    h.observation.fetchMergeEvidence.mockResolvedValue({
      ok: true,
      repository: { forge: 'github', host: 'github.com', path: ORIGINAL_REPO },
    });
    h.observation.fetchIssueState.mockResolvedValue('closed');

    await h.controller.restore();
    for (const task of tasks) {
      expect(stored(h, RECOVERY_RUN, task.taskId)).toMatchObject({
        stages: { mergeCleanup: { status: 'halted' } },
        failure: expect.stringContaining('保持を承認'),
      });
    }
    expect(h.observation.fetchMergeEvidence).not.toHaveBeenCalled();
    expect(h.runner.cleanupRestoredTask).not.toHaveBeenCalled();
    expect((await h.controller.retryStage(RECOVERY_RUN, 'T2')).ok).toBe(false);
    expect(
      (
        await h.controller.approveTaskMergeRetention(RECOVERY_RUN, 'T2', {
          number: 2298,
          url: `https://github.com/${ORIGINAL_REPO}/pull/2298`,
        })
      ).ok,
    ).toBe(false);
    for (const task of tasks) {
      if (task.pullRequest === undefined) {
        throw new Error('復旧用PRが無い');
      }
      expect(
        (await h.controller.approveTaskMergeRetention(RECOVERY_RUN, task.taskId, task.pullRequest))
          .ok,
      ).toBe(true);
    }
    // 同時に復元が要求されても、完了へ遷移した呼び出しだけが後片付けと通知に進む。
    await Promise.all([h.controller.restore(), h.controller.restore()]);
    await h.controller.restore();
    expect(runOf(h, RECOVERY_RUN).finishedAt).toBeDefined();
    for (const taskId of ['T1', 'T2', 'T3', 'T4']) {
      expect(stored(h, RECOVERY_RUN, taskId)).toMatchObject({
        stages: { mergeCleanup: { status: 'done' } },
      });
    }
    expect(h.runner.cleanupRestoredTask.mock.calls).toEqual([
      [RECOVERY_RUN, 'T2'],
      [RECOVERY_RUN, 'T3'],
      [RECOVERY_RUN, 'T4'],
    ]);
  });

  it('旧runが既に4件とも完了していれば、保持承認と復元による再判定の対象外になる', async () => {
    const task = recoveryTask('T2', 2288, 2297, 'done');
    const run = {
      ...makeRun([
        makeTask('T1', 'mergeCleanup', 'done'),
        task,
        recoveryTask('T3', 2289, 2298, 'done'),
        recoveryTask('T4', 2290, 2296, 'done'),
      ]),
      runId: RECOVERY_RUN,
      finishedAt: FIXTURE_NOW.toISOString(),
    };
    const h = await setup([run]);

    if (task.pullRequest === undefined) {
      throw new Error('復旧用PRが無い');
    }
    expect(
      await h.controller.approveTaskMergeRetention(RECOVERY_RUN, 'T2', task.pullRequest),
    ).toMatchObject({ ok: false, message: expect.stringContaining('完了しています') });
    await h.controller.restore();

    expect(runOf(h, RECOVERY_RUN)).toEqual(run);
    expect(h.observation.fetchPullRequestState).not.toHaveBeenCalled();
    expect(h.observation.fetchMergeEvidence).not.toHaveBeenCalled();
    expect(h.runner.cleanupRestoredTask).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'answeredByUser', question: '別のPR #2001の後片付け' },
    { status: 'answeredByOrchestrator' },
    { status: 'answeredByUser', answer: 'ブランチはそのままで' },
    { status: 'answeredByUser', attemptId: '別の実行回' },
  ] as const)('旧runで対象PRを記録していない質問は明示承認を要する（%j）', async (sample) => {
    const old = recoveryTask('T2', 2288, 2297);
    const { stages, currentAttemptId } = runningTask('T2', 'mergeCleanup');
    const question: StageQuestion = {
      questionId: 'q1',
      stage: 'mergeCleanup',
      attemptId: currentAttemptId ?? '',
      question: '後片付けの選択',
      reason: '',
      options: [RETAIN_MERGE_LABEL, '削除する'],
      recommended: undefined,
      blocking: true,
      evidence: undefined,
      reflexSummary: undefined,
      userOnly: true,
      answer: RETAIN_MERGE_LABEL,
      askedAt: FIXTURE_NOW.toISOString(),
      answeredAt: FIXTURE_NOW.toISOString(),
      ...sample,
    };
    const task: OrchestratedTask = {
      ...old,
      stages,
      currentAttemptId,
      questions: [question],
      stageSummaries: { mergeCleanup: RETAIN_MERGE_LABEL },
    };
    const h = await setup([{ ...makeRun([task]), runId: RECOVERY_RUN }]);
    h.observation.fetchMergeEvidence.mockResolvedValue({
      ok: true,
      repository: { forge: 'github', host: 'github.com', path: ORIGINAL_REPO },
    });
    h.observation.fetchIssueState.mockResolvedValue('closed');

    await h.controller.restore();

    expect(stored(h, RECOVERY_RUN, 'T2')).toMatchObject({
      stages: { mergeCleanup: { status: 'halted' } },
      failure: expect.stringContaining('保持を承認'),
    });
    expect(h.observation.fetchMergeEvidence).not.toHaveBeenCalled();
    expect(h.runner.cleanupRestoredTask).not.toHaveBeenCalled();
  });

  it('保持承認後に未マージのPRをレビュー中なら同じ会話の再開待ちにする', async () => {
    const pullRequest = { number: 42, url: `https://github.com/${ORIGINAL_REPO}/pull/42` };
    const task = runningTask('T1', 'review', 'review-session', {
      issueNumber: 8,
      branch: 'feature/8/t1',
      worktreePath: '/tmp/ws/wt',
      pullRequest,
    });
    const h = await setup([makeRun([task])]);
    h.observation.fetchMergeEvidence.mockResolvedValue({ ok: false, reason: 'PRは未マージ' });
    expect((await h.controller.approveTaskMergeRetention(RUN_ID, 'T1', pullRequest)).ok).toBe(true);

    await h.controller.restore();

    expect(taskOf(h, 'T1')).toMatchObject({
      stages: { review: { status: 'running' } },
      currentAttemptId: task.currentAttemptId,
      pause: { reload: true, phase: 'resuming' },
    });
    expect(h.runner.cleanupRestoredTask).not.toHaveBeenCalled();
  });

  it.each([
    { by: 'orchestrator' },
    { runId: '別のrun' },
    { taskId: 'T1' },
    { pullRequestNumber: 2298 },
    { pullRequestUrl: `https://github.com/${ORIGINAL_REPO}/pull/2298` },
    { at: '不明' },
  ])('保存済み承認の主体・対象が一致しなければ復元時に保留する（%j）', async (mismatch) => {
    const task = recoveryTask('T2', 2288, 2297);
    const h = await setup([
      {
        ...makeRun([task]),
        runId: RECOVERY_RUN,
        tasks: {
          T2: {
            ...task,
            mergeRetentionApproval: {
              by: 'user',
              choice: 'retain',
              at: FIXTURE_NOW.toISOString(),
              runId: RECOVERY_RUN,
              taskId: 'T2',
              pullRequestNumber: 2297,
              pullRequestUrl: `https://github.com/${ORIGINAL_REPO}/pull/2297`,
              ...mismatch,
            } as NonNullable<OrchestratedTask['mergeRetentionApproval']>,
          },
        },
      },
    ]);
    h.observation.fetchPullRequestState.mockResolvedValue('merged');

    await h.controller.restore();

    expect(stored(h, RECOVERY_RUN, 'T2')).toMatchObject({
      stages: { mergeCleanup: { status: 'halted' } },
      failure: expect.stringContaining('保持を承認'),
    });
    expect(h.observation.fetchMergeEvidence).not.toHaveBeenCalled();
    expect(h.runner.cleanupRestoredTask).not.toHaveBeenCalled();
  });

  it.each(['open', 'unknown'] as const)(
    '保持承認後もIssueが%sなら復元で完了と削除を保留する',
    async (issueState) => {
      const task = recoveryTask('T2', 2288, 2297);
      const h = await setup([{ ...makeRun([task]), runId: RECOVERY_RUN }]);
      h.observation.fetchMergeEvidence.mockResolvedValue({
        ok: true,
        repository: { forge: 'github', host: 'github.com', path: ORIGINAL_REPO },
      });
      h.observation.fetchIssueState.mockResolvedValue(issueState);
      if (task.pullRequest === undefined) {
        throw new Error('復旧用PRが無い');
      }
      expect(
        (await h.controller.approveTaskMergeRetention(RECOVERY_RUN, 'T2', task.pullRequest)).ok,
      ).toBe(true);
      await h.controller.restore();
      expect(stored(h, RECOVERY_RUN, 'T2')).toMatchObject({
        stages: { mergeCleanup: { status: 'halted' } },
        failure: expect.stringContaining('クローズを確認できない'),
      });
      expect(h.runner.cleanupRestoredTask).not.toHaveBeenCalled();
    },
  );
});

describe('restore', () => {
  it('終わったrunは復元の対象にせず、動いていたrunは止めたまま外部の状態と突き合わせる', async () => {
    const done = { ...makeRun([]), runId: 'run-done', finishedAt: FIXTURE_NOW.toISOString() };
    const running = makeRun([
      makeTask('T1', 'implement', 'running', {
        worktreePath: '/tmp/ws/wt',
        issueNumber: 5,
      }),
    ]);
    const h = await setup([done, running]);
    h.controller.onTransition(() => undefined);

    await h.controller.restore();

    const task = taskOf(h, 'T1');
    expect(task.stages.implement.status).toBe('halted');
    expect(h.observation.fetchIssueState).toHaveBeenCalledWith(ROOT, 5);
    expect(h.runner.cleanupRestoredTask).not.toHaveBeenCalled();
  });

  it('再読み込みの間にmergeされたタスクは後片付けまで行う。失敗しても続ける', async () => {
    const task = makeTask('T1', 'review', 'running', {
      pullRequest: { number: 7, url: 'https://example.com/pull/7' },
    });
    const h = await setup([makeRun([task])]);
    h.observation.fetchPullRequestState.mockResolvedValue('merged');
    h.runner.cleanupRestoredTask.mockRejectedValueOnce(new Error('後片付け失敗'));

    await h.controller.restore();

    expect(h.runner.cleanupRestoredTask).toHaveBeenCalledWith(RUN_ID, 'T1');
    expect(h.logs.some((l) => l.includes('後片付けに失敗しました'))).toBe(true);
  });

  it('外部の状態を取れなくても復元を止めない', async () => {
    const task = makeTask('T1', 'implement', 'running', {
      pullRequest: { number: 7, url: 'https://example.com/pull/7' },
      worktreePath: '/tmp/ws/wt',
    });
    const h = await setup([makeRun([task])], {
      pathExists: () => Promise.reject(new Error('NFS')),
    });
    h.observation.fetchPullRequestState.mockRejectedValue(new Error('forge'));

    await h.controller.restore();

    expect(taskOf(h, 'T1').stages.implement.status).toBe('halted');
  });
});

describe('restore（再読み込み後の自動再開。Issue #2225）', () => {
  const autoResume = { autoResumeAfterReload: () => true };

  const leasePort = (acquired: () => boolean): TaskRunLeasePort => ({
    holds: () => false,
    acquire: vi.fn(() =>
      Promise.resolve(
        acquired() ? { ok: true as const } : { ok: false as const, holder: undefined },
      ),
    ),
    peek: () => Promise.resolve(undefined),
    forceAcquire: () => Promise.resolve(),
    release: () => Promise.resolve(),
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('一時停止にせず、開き直せない工程を未着手へ戻して工程を進め、再開を通知する', async () => {
    const h = await setup([makeRun([runningTask('T1', 'implement')])], autoResume);
    const onResumed = vi.fn();

    await h.controller.restore({ onResumed });

    expect(runOf(h).haltedByUser).toBe(false);
    expect(taskOf(h, 'T1').stages.implement.status).toBe('notStarted');
    expect(taskOf(h, 'T1').reloadAttempts).toEqual({ implement: 1 });
    expect(h.runner.pump).toHaveBeenCalledWith(RUN_ID);
    expect(onResumed).toHaveBeenCalledWith(RUN_ID);
    h.controller.dispose();
  });

  it('計画の承認前のrunも専有権を取れたら再開を通知する', async () => {
    const run: TaskRun = { ...makeRun([]), planStatus: 'drafting' };
    const h = await setup([run], autoResume);
    const onResumed = vi.fn();

    await h.controller.restore({ onResumed });

    expect(onResumed).toHaveBeenCalledWith(RUN_ID);
  });

  it('人が止めていたrunは一時停止のまま残し、再開を通知しない', async () => {
    const run: TaskRun = { ...makeRun([runningTask('T1', 'implement')]), haltedByUser: true };
    const h = await setup([run], autoResume);
    const onResumed = vi.fn();

    await h.controller.restore({ onResumed });

    expect(runOf(h).haltedByUser).toBe(true);
    expect(taskOf(h, 'T1').stages.implement.status).toBe('halted');
    expect(taskOf(h, 'T1').haltCause).toBe('reload');
    expect(taskOf(h, 'T1').reloadAttempts).toBeUndefined();
    expect(onResumed).not.toHaveBeenCalled();
    expect(h.runner.pump).not.toHaveBeenCalled();
  });

  it('設定が無効なら承認済みのrunを一時停止にし、工程を始め直さない', async () => {
    const h = await setup([makeRun([runningTask('T1', 'implement')])], {
      autoResumeAfterReload: () => false,
    });
    const onResumed = vi.fn();

    await h.controller.restore({ onResumed });

    expect(runOf(h).haltedByUser).toBe(true);
    expect(taskOf(h, 'T1').stages.implement.status).toBe('halted');
    expect(taskOf(h, 'T1').haltCause).toBe('reload');
    expect(onResumed).not.toHaveBeenCalled();
    expect(h.runner.pump).not.toHaveBeenCalled();
  });

  it('中断したrunは操作せず、再開を通知しない', async () => {
    const run: TaskRun = {
      ...makeRun([runningTask('T1', 'implement')]),
      suspendedAt: FIXTURE_NOW.toISOString(),
    };
    const h = await setup([run], autoResume);
    const onResumed = vi.fn();

    await h.controller.restore({ onResumed });

    expect(taskOf(h, 'T1').stages.implement.status).toBe('halted');
    expect(taskOf(h, 'T1').haltCause).toBe('reload');
    expect(onResumed).not.toHaveBeenCalled();
    expect(h.runner.pump).not.toHaveBeenCalled();
  });

  it('専有権を取れない間は操作せずに待ち、取れても自動再開せず理由つきで一時停止にする（Issue #2231）', async () => {
    vi.useFakeTimers();
    let free = false;
    const lease = leasePort(() => free);
    const h = await setup(
      [makeRun([runningTask('T1', 'implement'), runningTask('T2', 'review', 'session-2')])],
      { ...autoResume, lease },
    );
    const onResumed = vi.fn();

    await h.controller.restore({ onResumed });

    expect(taskOf(h, 'T1').stages.implement.status).toBe('halted');
    expect(taskOf(h, 'T1').haltCause).toBe('reloadRetry');
    expect(h.runner.pump).not.toHaveBeenCalled();
    expect((await h.controller.leaseStatus(RUN_ID)).awaitingResume).toBe(true);

    // 10秒、20秒、40秒、60秒、60秒と間隔を延ばして試し直す
    let calls = 1;
    for (const delay of [10_000, 20_000, 40_000, 60_000, 60_000]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(lease.acquire).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      calls += 1;
      expect(lease.acquire).toHaveBeenCalledTimes(calls);
    }
    expect(onResumed).not.toHaveBeenCalled();

    free = true;
    await vi.advanceTimersByTimeAsync(60_000);

    // 待つ間に別のウィンドウが進めた状態は見えないので、工程を戻さず・開き直さずに人へ渡す
    expect(lease.acquire).toHaveBeenCalledTimes(calls + 1);
    expect(runOf(h).haltedByUser).toBe(true);
    expect(taskOf(h, 'T1').stages.implement.status).toBe('halted');
    expect(taskOf(h, 'T1').haltCause).toBe('reloadRetry');
    expect(taskOf(h, 'T1').reloadAttempts).toBeUndefined();
    expect(taskOf(h, 'T2').pause).toMatchObject({ phase: 'paused' });
    expect(taskOf(h, 'T2').pause?.reload).toBeUndefined();
    expect(listResumingStages(runOf(h))).toEqual([]);
    expect(h.runner.pump).not.toHaveBeenCalled();
    expect(onResumed).not.toHaveBeenCalled();
    const status = await h.controller.leaseStatus(RUN_ID);
    expect(status.awaitingResume).toBeUndefined();
    expect(status.reloadText).toBe(RELOAD_STALE_TEXT);

    // 人が「再開」すると理由は消える
    expect((await h.controller.setHalted(RUN_ID, false)).ok).toBe(true);
    expect((await h.controller.leaseStatus(RUN_ID)).reloadText).toBeUndefined();
    h.controller.dispose();
  });

  it('待たずに専有権を取れたrunは今までどおり自動再開する（Issue #2231）', async () => {
    const lease = leasePort(() => true);
    const h = await setup([makeRun([runningTask('T1', 'implement')])], { ...autoResume, lease });
    const onResumed = vi.fn();

    await h.controller.restore({ onResumed });

    expect(runOf(h).haltedByUser).toBe(false);
    expect(taskOf(h, 'T1').stages.implement.status).toBe('notStarted');
    expect(onResumed).toHaveBeenCalledWith(RUN_ID);
    expect((await h.controller.leaseStatus(RUN_ID)).reloadText).toBeUndefined();
  });

  it('専有権と関係のない例外では待機をやめ、失敗の文を出して人の再開に回す（Issue #2231）', async () => {
    vi.useFakeTimers();
    const h = await setup([makeRun([runningTask('T1', 'implement')])], autoResume);
    h.runner.pump.mockRejectedValue(new Error('保存に失敗'));
    const onResumed = vi.fn();

    await h.controller.restore({ onResumed });

    const status = await h.controller.leaseStatus(RUN_ID);
    expect(status.awaitingResume).toBeUndefined();
    expect(status.reloadText).toContain('自動再開に失敗した（保存に失敗）');
    expect(runOf(h).haltedByUser).toBe(true);
    expect(onResumed).not.toHaveBeenCalled();
    // 試し直さない（同じ失敗をログへ並べない）
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.runner.pump).toHaveBeenCalledTimes(1);
    expect(h.logs.filter((l) => l.includes('自動で再開できませんでした'))).toHaveLength(1);
    h.controller.dispose();
  });

  it('pumpが専有権を取れなければ試し直し、回数は二重に数えない', async () => {
    vi.useFakeTimers();
    const h = await setup([makeRun([runningTask('T1', 'implement', 'session-1')])], autoResume);
    h.runner.pump.mockResolvedValueOnce(false);
    const onResumed = vi.fn();

    await h.controller.restore({ onResumed });
    expect(onResumed).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);

    expect(taskOf(h, 'T1').reloadAttempts).toEqual({ implement: 1 });
    expect(onResumed).toHaveBeenCalledTimes(1);
  });

  it('待機中に他の経路が反映を呼んでも、自動再開せずに一時停止にし、回数を数えない（Issue #2231）', async () => {
    vi.useFakeTimers();
    let free = false;
    const lease = leasePort(() => free);
    const h = await setup([makeRun([runningTask('T1', 'implement', 'session-1')])], {
      ...autoResume,
      lease,
    });
    await h.controller.restore();

    await Promise.all([
      h.controller.applyPendingReload(RUN_ID),
      h.controller.applyPendingReload(RUN_ID),
    ]);
    free = true;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(runOf(h).haltedByUser).toBe(true);
    expect(taskOf(h, 'T1').reloadAttempts).toBeUndefined();
    expect((await h.controller.leaseStatus(RUN_ID)).reloadText).toBe(RELOAD_STALE_TEXT);
    h.controller.dispose();
  });

  /** 専有権を待たせてから復元する。`pump`は実物と同じく工程を選ぶ前に反映を呼ぶ。 */
  async function restoreWaiting(run: TaskRun) {
    vi.useFakeTimers();
    const lease = { free: false };
    const h = await setup([run], { ...autoResume, lease: leasePort(() => lease.free) });
    h.runner.pump.mockImplementation(async (id) => {
      await h.controller.applyPendingReload(id);
      return true;
    });
    const onResumed = vi.fn();
    await h.controller.restore({ onResumed });
    return { h, lease, onResumed };
  }

  const twoRunning = () =>
    makeRun([runningTask('T1', 'implement'), runningTask('T2', 'review', 'session-2')]);

  /** 待った後の古い状態のまま工程を戻さず、会話も開き直していないことを確かめる。 */
  function expectStagesHeld(h: Awaited<ReturnType<typeof setup>>) {
    expect(taskOf(h, 'T1').stages.implement.status).toBe('halted');
    expect(taskOf(h, 'T1').haltCause).toBe('reloadRetry');
    expect(taskOf(h, 'T1').reloadAttempts).toBeUndefined();
    expect(taskOf(h, 'T2').pause).toMatchObject({ phase: 'paused' });
    expect(listResumingStages(runOf(h))).toEqual([]);
  }

  it('待機中に人が一時停止を解いても、古い状態のまま工程を戻さず開き直さない（Issue #2231）', async () => {
    const { h, lease, onResumed } = await restoreWaiting(twoRunning());
    lease.free = true;

    expect((await h.controller.setHalted(RUN_ID, false)).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);

    expect(runOf(h).haltedByUser).toBe(false);
    expectStagesHeld(h);
    expect(onResumed).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  it('待った後の一時停止の保存に失敗しても、人の再開で工程を戻さず開き直さない（Issue #2231）', async () => {
    const { h, lease } = await restoreWaiting(twoRunning());
    vi.spyOn(h.store, 'update').mockRejectedValueOnce(new Error('保存に失敗'));
    lease.free = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await h.controller.leaseStatus(RUN_ID)).reloadText).toContain('自動再開に失敗した');

    expect((await h.controller.setHalted(RUN_ID, false)).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(10);

    expect(runOf(h).haltedByUser).toBe(false);
    expectStagesHeld(h);
    expect((await h.controller.leaseStatus(RUN_ID)).reloadText).toBeUndefined();
    h.controller.dispose();
  });

  it('待った後に中断から再開したrunには、一時停止の理由を出さない（Issue #2231）', async () => {
    const { h, lease } = await restoreWaiting(twoRunning());
    lease.free = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await h.controller.leaseStatus(RUN_ID)).reloadText).toBe(RELOAD_STALE_TEXT);

    expect((await h.controller.suspendRun(RUN_ID)).ok).toBe(true);
    expect((await h.controller.leaseStatus(RUN_ID)).reloadText).toBe(RELOAD_STALE_TEXT);
    expect((await h.controller.resumeRun(RUN_ID)).ok).toBe(true);
    expect(runOf(h).haltedByUser).toBe(false);
    expect((await h.controller.leaseStatus(RUN_ID)).reloadText).toBeUndefined();
    h.controller.dispose();
  });

  it('待った後に終えたrunには、一時停止の理由を出さない（Issue #2231）', async () => {
    const { h, lease } = await restoreWaiting(twoRunning());
    lease.free = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runOf(h).haltedByUser).toBe(true);

    await h.controller.finishRun(RUN_ID);

    expect(runOf(h).finishedAt).toBeDefined();
    expect((await h.controller.leaseStatus(RUN_ID)).reloadText).toBeUndefined();
    h.controller.dispose();
  });

  it('承認待ちの計画のrunも、待った後は一時停止にして再開を通知しない（Issue #2231）', async () => {
    const run: TaskRun = { ...twoRunning(), planStatus: 'awaitingApproval' };
    const { h, lease, onResumed } = await restoreWaiting(run);
    lease.free = true;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(runOf(h).haltedByUser).toBe(true);
    expectStagesHeld(h);
    expect((await h.controller.leaseStatus(RUN_ID)).reloadText).toBe(RELOAD_STALE_TEXT);
    expect(onResumed).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  it('失敗で人へ回した間に他の経路のpumpが入っても、自動再開の操作を残して再開後に当てる（Issue #2231）', async () => {
    vi.useFakeTimers();
    const h = await setup([twoRunning()], autoResume);
    h.runner.pump.mockImplementation(async (id) => {
      await h.controller.applyPendingReload(id);
      return true;
    });
    const update = h.store.update.bind(h.store);
    let calls = 0;
    vi.spyOn(h.store, 'update').mockImplementation((id, fn) => {
      calls += 1;
      // 1回目は復元の保存。2回目（着手条件の関門の保存）を失敗させる
      return calls === 2 ? Promise.reject(new Error('保存に失敗')) : update(id, fn);
    });
    await h.controller.restore();
    expect(runOf(h).haltedByUser).toBe(true);

    await h.runner.pump(RUN_ID);
    expect(taskOf(h, 'T1').stages.implement.status).toBe('halted');
    expect(taskOf(h, 'T1').reloadAttempts).toBeUndefined();

    expect((await h.controller.setHalted(RUN_ID, false)).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(10);

    expect(taskOf(h, 'T1').stages.implement.status).toBe('notStarted');
    expect(taskOf(h, 'T1').reloadAttempts).toEqual({ implement: 1 });
    h.controller.dispose();
  });

  it('待つ間に無効にした後で他の経路が反映を呼んでも、先に一時停止にする', async () => {
    vi.useFakeTimers();
    let enabled = true;
    const lease = leasePort(() => false);
    const h = await setup([makeRun([runningTask('T1', 'implement', 'session-1')])], {
      autoResumeAfterReload: () => enabled,
      lease,
    });
    await h.controller.restore();

    enabled = false;
    await h.controller.applyPendingReload(RUN_ID);

    expect(runOf(h).haltedByUser).toBe(true);
    expect(taskOf(h, 'T1').reloadAttempts).toBeUndefined();
    h.controller.dispose();
  });

  it('工程を進める間に中断したrunは、再開を通知しない', async () => {
    const h = await setup([makeRun([runningTask('T1', 'implement')])], autoResume);
    h.runner.pump.mockImplementationOnce(async () => {
      await h.controller.updateRun(RUN_ID, (r) => ({
        ...r,
        suspendedAt: FIXTURE_NOW.toISOString(),
      }));
      return true;
    });
    const onResumed = vi.fn();

    await h.controller.restore({ onResumed });

    expect(onResumed).not.toHaveBeenCalled();
  });

  it('待つ間に設定を無効にしても、専有権を取るまで待ち、待った後と同じく一時停止にして開き直さない（Issue #2233）', async () => {
    vi.useFakeTimers();
    let enabled = true;
    const lease = { free: false };
    const h = await setup([twoRunning()], {
      autoResumeAfterReload: () => enabled,
      lease: leasePort(() => lease.free),
    });
    h.runner.pump.mockImplementation(async (id) => {
      await h.controller.applyPendingReload(id);
      return true;
    });
    const onResumed = vi.fn();
    await h.controller.restore({ onResumed });

    enabled = false;
    await vi.advanceTimersByTimeAsync(10_000);
    // 専有権を取れないうちは待ち続ける（待った印を捨てて古い会話を開き直さない）
    expect(runOf(h).haltedByUser).toBe(false);
    expect((await h.controller.leaseStatus(RUN_ID)).awaitingResume).toBe(true);

    lease.free = true;
    await vi.advanceTimersByTimeAsync(120_000);

    expect(runOf(h).haltedByUser).toBe(true);
    expectStagesHeld(h);
    const status = await h.controller.leaseStatus(RUN_ID);
    expect(status.reloadText).toBe(RELOAD_STALE_TEXT);
    expect(status.awaitingResume).toBeUndefined();
    expect(onResumed).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  it('待機中に人が一時停止したら、その場で待った後と同じく工程を残し、待機を止める（Issue #2233）', async () => {
    const { h, lease, onResumed } = await restoreWaiting(twoRunning());
    lease.free = true;

    expect((await h.controller.setHalted(RUN_ID, true)).ok).toBe(true);

    expect(runOf(h).haltedByUser).toBe(true);
    expectStagesHeld(h);
    const status = await h.controller.leaseStatus(RUN_ID);
    expect(status.reloadText).toBe(RELOAD_STALE_TEXT);
    expect(status.awaitingResume).toBeUndefined();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.runner.pump).not.toHaveBeenCalled();

    // 人が再開しても、古い状態のまま工程を戻さず開き直さない
    expect((await h.controller.setHalted(RUN_ID, false)).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(runOf(h).haltedByUser).toBe(false);
    expect(taskOf(h, 'T1').stages.implement.status).toBe('halted');
    expect(taskOf(h, 'T2').pause).toMatchObject({ phase: 'paused' });
    expect(listResumingStages(runOf(h))).toEqual([]);
    expect(onResumed).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  /**
   * 自動再開を失敗させ、runの一時停止の保存だけを`state.broken`の間失敗させる（Issue #2233）。
   * `picked`は`pump`が工程を選ぶ段まで進んだ回数（実物の`pump`は反映が`false`なら工程を選ばない）。
   */
  async function restoreWithUnsavedHold(run: TaskRun) {
    vi.useFakeTimers();
    const h = await setup([run], autoResume);
    const picked = vi.fn();
    h.runner.pump.mockImplementation(async (id) => {
      if (await h.controller.applyPendingReload(id)) {
        picked(id);
      }
      return true;
    });
    h.runner.pump.mockRejectedValueOnce(new Error('保存に失敗'));
    const state = { broken: true };
    const update = h.store.update.bind(h.store);
    vi.spyOn(h.store, 'update').mockImplementation((id, fn) =>
      update(id, (current) => {
        const next = fn(current);
        if (state.broken && next.haltedByUser && current?.haltedByUser !== true) {
          throw new Error('一時停止の保存に失敗');
        }
        return next;
      }),
    );
    const onResumed = vi.fn();
    await h.controller.restore({ onResumed });
    return { h, picked, state, onResumed };
  }

  const failureLogs = (h: Awaited<ReturnType<typeof setup>>) => ({
    failed: h.logs.filter((l) => l.includes('自動で再開できませんでした')).length,
    unsaved: h.logs.filter((l) => l.includes('一時停止にできませんでした')).length,
  });

  it('自動再開に失敗して一時停止を保存できないrunは、承認やpumpの後も工程を選ばず、保存できたら一時停止にする（Issue #2233）', async () => {
    const run: TaskRun = { ...twoRunning(), planStatus: 'awaitingApproval' };
    const { h, picked, state, onResumed } = await restoreWithUnsavedHold(run);

    expect(runOf(h).haltedByUser).toBe(false);
    const held = await h.controller.leaseStatus(RUN_ID);
    expect(held.reloadHeld).toBe(true);
    expect(held.reloadText).toContain('自動再開に失敗した（保存に失敗）');

    // 人の承認と、そのrun自身のpump（別のrunのpumpFolderも同じ前処理を通る）
    expect((await h.controller.approvePlan(RUN_ID, undefined, 'human')).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(await h.controller.applyPendingReload(RUN_ID)).toBe(false);
    await h.runner.pump(RUN_ID);
    expect(picked).not.toHaveBeenCalled();
    expect(taskOf(h, 'T1').stages.implement.status).toBe('notStarted');
    expect(taskOf(h, 'T1').stages.implement.attempts).toHaveLength(1);
    // 失敗のログは1回だけ（試し直しのたびに並べない）
    expect(failureLogs(h)).toEqual({ failed: 1, unsaved: 1 });

    state.broken = false;
    await h.runner.pump(RUN_ID);

    expect(runOf(h).haltedByUser).toBe(true);
    // 保存できた後も、人の再開までは再開待ちの工程を含めて選ばない
    expect(await h.controller.applyPendingReload(RUN_ID)).toBe(false);
    expect(picked).not.toHaveBeenCalled();
    const status = await h.controller.leaseStatus(RUN_ID);
    expect(status.reloadHeld).toBeUndefined();
    expect(status.reloadText).toContain('自動再開に失敗した（保存に失敗）');
    expect(failureLogs(h)).toEqual({ failed: 1, unsaved: 1 });
    expect(onResumed).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  it('一時停止を保存できないまま保留したrunは、「再開」で保存を伴わずに保留を解ける（Issue #2233）', async () => {
    const { h, picked, state } = await restoreWithUnsavedHold(twoRunning());
    expect((await h.controller.leaseStatus(RUN_ID)).reloadHeld).toBe(true);
    expect(await h.controller.applyPendingReload(RUN_ID)).toBe(false);

    const released = await h.controller.setHalted(RUN_ID, false);
    await vi.advanceTimersByTimeAsync(10);

    expect(released).toEqual({ ok: true, message: 'runの保留を解いた' });
    // 一時停止の保存は失敗したままでも、保留は解け、人の再開として工程を選ぶ
    expect(state.broken).toBe(true);
    expect(runOf(h).haltedByUser).toBe(false);
    const status = await h.controller.leaseStatus(RUN_ID);
    expect(status.reloadHeld).toBeUndefined();
    expect(status.reloadText).toBeUndefined();
    expect(picked).toHaveBeenCalledWith(RUN_ID);
    expect(await h.controller.applyPendingReload(RUN_ID)).toBe(true);
    expect(failureLogs(h)).toEqual({ failed: 1, unsaved: 1 });
    h.controller.dispose();
  });

  it('反映する前に失敗して保留したrunを「再開」で解いたら、再開待ちの工程は開き直さず一時停止にする（Issue #2233）', async () => {
    vi.useFakeTimers();
    const h = await setup(
      [
        makeRun([
          runningTask('T1', 'implement', 'session-1', { reloadAttempts: { implement: 3 } }),
        ]),
      ],
      autoResume,
    );
    const update = h.store.update.bind(h.store);
    // 回数の上限の反映と一時停止の保存を失敗させる
    vi.spyOn(h.store, 'update').mockImplementation((id, fn) =>
      update(id, (current) => {
        const next = fn(current);
        const stopped = next.tasks['T1']?.stages.implement.status === 'halted';
        if (stopped || (next.haltedByUser && current?.haltedByUser !== true)) {
          throw new Error('保存に失敗');
        }
        return next;
      }),
    );
    await h.controller.restore();
    expect((await h.controller.leaseStatus(RUN_ID)).reloadHeld).toBe(true);

    expect((await h.controller.setHalted(RUN_ID, false)).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(await h.controller.applyPendingReload(RUN_ID)).toBe(true);

    expect(taskOf(h, 'T1').pause).toMatchObject({ phase: 'paused' });
    expect(listResumingStages(runOf(h))).toEqual([]);
    expect(taskOf(h, 'T1').reloadAttempts).toEqual({ implement: 3 });
    h.controller.dispose();
  });

  it.each([
    { label: '一時停止して解いた', pausedWhileReading: true },
    { label: '一時停止しなかった', pausedWhileReading: false },
  ])(
    '自動再開の前処理で着手条件を読む間に$labelときの操作の扱い（Issue #2235）',
    async ({ pausedWhileReading }) => {
      let started: () => void = () => undefined;
      let release: () => void = () => undefined;
      const reading = new Promise<void>((resolve) => (started = resolve));
      const blocked = new Promise<void>((resolve) => (release = resolve));
      let reads = 0;
      const run = makeRun([
        runningTask('T1', 'implement', 'session-1'),
        runningTask('T2', 'implement'),
        makeTask('T3', 'issuePlan', 'notStarted', { existingIssueNumber: 101 }),
      ]);
      const h = await setup([run], {
        ...autoResume,
        // 前処理の読み取りだけを止める。一時停止を解く側の読み取りは先に終わる
        readIssue: async (_root, n) => {
          reads += 1;
          if (reads === 1) {
            started();
            await blocked;
          }
          return {
            kind: 'read',
            issue: { title: `#${String(n)}`, state: 'OPEN', body: '' },
          };
        },
      });

      const restoring = h.controller.restore();
      await reading;
      if (pausedWhileReading) {
        expect((await h.controller.setHalted(RUN_ID, true)).ok).toBe(true);
        expect((await h.controller.setHalted(RUN_ID, false)).ok).toBe(true);
      }
      release();
      await restoring;

      expect(runOf(h).haltedByUser).toBe(false);
      if (pausedWhileReading) {
        expect(taskOf(h, 'T1').pause).toMatchObject({ phase: 'paused' });
        expect(listResumingStages(runOf(h))).toEqual([]);
        expect(taskOf(h, 'T1').reloadAttempts).toBeUndefined();
        expect(taskOf(h, 'T2').stages.implement.status).toBe('halted');
        expect(taskOf(h, 'T2').reloadAttempts).toBeUndefined();
      } else {
        expect(taskOf(h, 'T1').pause).toMatchObject({ phase: 'resuming' });
        expect(taskOf(h, 'T1').reloadAttempts).toEqual({ implement: 1 });
        expect(taskOf(h, 'T2').stages.implement.status).toBe('notStarted');
        expect(taskOf(h, 'T2').reloadAttempts).toEqual({ implement: 1 });
      }
      h.controller.dispose();
    },
  );

  it('disposeの後は試し直さない', async () => {
    vi.useFakeTimers();
    const lease = leasePort(() => false);
    const h = await setup([makeRun([runningTask('T1', 'implement')])], { ...autoResume, lease });

    await h.controller.restore();
    h.controller.dispose();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(lease.acquire).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// 工程の操作
// ---------------------------------------------------------------------------

describe('startStage', () => {
  const call = (overrides: Record<string, unknown> = {}) =>
    ({
      tool: 'start_stage',
      taskId: 'T1',
      stage: 'implement',
      model: 'm1',
      effort: 'high',
      reason: '理由',
      instruction: undefined,
      ...overrides,
    }) as never;

  it('設定を記録して受け付け、工程を回す', async () => {
    const h = await setup([makeRun([makeTask('T1', 'implement', 'notStarted')])]);

    const result = await h.controller.startStage(RUN_ID, call());

    expect(result.ok).toBe(true);
    expect(result.message).toContain('model=m1 effort=high');
    expect(taskOf(h, 'T1').stages.implement.pendingDecision).toMatchObject({
      model: 'm1',
      effort: 'high',
      reason: '理由',
    });
    expect(h.runner.pump).toHaveBeenCalledTimes(1);
  });

  it('止まっている工程はやり直しとして受け付ける。effortが空なら既定と表示する', async () => {
    const h = await setup([makeRun([haltedTask('T1')])]);

    const result = await h.controller.startStage(RUN_ID, call({ effort: '' }));

    expect(result.message).toContain('（既定）');
    expect(taskOf(h, 'T1').stages.implement.pendingDecision?.model).toBe('m1');
  });

  it('やり直しとして受け付けると、再読み込みの回数を消す（Issue #2231）', async () => {
    const h = await setup([
      makeRun([haltedTask('T1', { reloadAttempts: { implement: MAX_RELOAD_RESUMES } })]),
    ]);

    await h.controller.startStage(RUN_ID, call());

    expect(taskOf(h, 'T1').reloadAttempts).toBeUndefined();
  });

  it('推奨値があれば決定へ添える', async () => {
    const recommend = vi.fn().mockResolvedValue({ model: 'rec', effort: 'low', reason: 'r' });
    const h = await setup([makeRun([makeTask('T1', 'implement', 'notStarted')])], {
      recommendStageSettings: recommend,
    });
    await h.controller.recommend(RUN_ID, { taskId: 'T1', stage: 'implement' });

    await h.controller.startStage(RUN_ID, call());

    expect(taskOf(h, 'T1').stages.implement.pendingDecision?.recommended).toEqual({
      model: 'rec',
      effort: 'low',
    });
    expect(h.controller.recommendations(RUN_ID).size).toBe(0);
  });

  it('不正な設定・存在しないrun・判定を通らない工程は断る', async () => {
    const h = await setup([makeRun([makeTask('T1', 'implement', 'notStarted')])]);

    expect((await h.controller.startStage(RUN_ID, call({ model: '' }))).ok).toBe(false);
    expect((await h.controller.startStage('missing', call())).message).toBe('runが見つからない');
    const unknown = await h.controller.startStage(RUN_ID, call({ taskId: 'T9' }));
    expect(unknown.message).toContain('そのタスクは計画に無い');
    const wrongStage = await h.controller.startStage(RUN_ID, call({ stage: 'review' }));
    expect(wrongStage.message).toContain('現在の工程ではない');
    expect(h.runner.pump).not.toHaveBeenCalled();
  });

  it('依存先が終わっていなければ、未完了の依存先を示して断る', async () => {
    const h = await setup([
      makeRun([
        makeTask('T1', 'implement', 'notStarted', { dependsOn: ['T2'] }),
        makeTask('T2', 'implement', 'running'),
      ]),
    ]);

    const result = await h.controller.startStage(RUN_ID, call());

    expect(result.ok).toBe(false);
    expect(result.message).toContain('依存先のタスクが終わっていない（T2）');
  });
});

describe('工程の停止・一時停止・再開・指示', () => {
  it('stopStageはrunnerの結果で成否を返す', async () => {
    const h = await setup([makeRun([])]);

    expect((await h.controller.stopStage(RUN_ID, 'T1')).ok).toBe(true);
    h.runner.stopStage.mockResolvedValueOnce(false);
    expect((await h.controller.stopStage(RUN_ID, 'T1')).ok).toBe(false);
  });

  it('pauseStageは進行中のターンの有無とエンジンで案内を変える', async () => {
    const claude = await setup([makeRun([])]);
    const codex = await setup([{ ...makeRun([]), engine: 'codex' }]);
    codex.runner.pauseStage.mockResolvedValue({ ok: true, waitingForTurn: true });

    const a = await claude.controller.pauseStage(RUN_ID, 'T1', '理由');
    const b = await codex.controller.pauseStage(RUN_ID, 'T1', '理由');

    expect(a.message).toContain('セッションを閉じた');
    expect(a.message).toContain('CLIと子プロセスを終了');
    expect(b.message).toContain('進行中のターンが終わったところ');
    expect(b.message).toContain('app-serverを工程間で共有');
  });

  it('pauseStageは一時停止できない理由を示す。runが無ければ断る', async () => {
    const h = await setup([makeRun([])]);
    h.runner.pauseStage.mockResolvedValue({
      ok: false,
      reason: 'alreadyPaused',
    } satisfies PauseStageOutcome);

    expect((await h.controller.pauseStage(RUN_ID, 'T1', '理由')).message).toContain(
      '既に一時停止している',
    );
    expect((await h.controller.pauseStage('missing', 'T1', '理由')).message).toBe(
      'runが見つからない',
    );
  });

  it('resumeStageは受け付けを返し、開き直せず失敗した理由があれば返す', async () => {
    const h = await setup([makeRun([makeTask('T1', 'implement', 'running')])]);

    expect((await h.controller.resumeStage(RUN_ID, 'T1')).ok).toBe(true);

    h.runner.resumeStage.mockImplementationOnce(async () => {
      await h.controller.updateRun(RUN_ID, (r) => ({
        ...r,
        tasks: {
          ...r.tasks,
          T1: { ...taskOf(h, 'T1'), attention: 'failed', failure: '会話が無い' },
        },
      }));
      return true;
    });
    const failed = await h.controller.resumeStage(RUN_ID, 'T1');
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain('会話が無い');

    h.runner.resumeStage.mockResolvedValueOnce(false);
    expect((await h.controller.resumeStage(RUN_ID, 'T1')).message).toContain('一時停止していない');
  });

  it('instructTaskはrunnerの結果で成否を返す', async () => {
    const h = await setup([makeRun([])]);

    expect((await h.controller.instructTask(RUN_ID, 'T1', '指示')).ok).toBe(true);
    expect(h.runner.instructStage).toHaveBeenCalledWith(RUN_ID, 'T1', '指示');
    h.runner.instructStage.mockResolvedValueOnce(false);
    expect((await h.controller.instructTask(RUN_ID, 'T1', '指示')).ok).toBe(false);
  });

  it('setMaxParallelは範囲を検証して反映し、工程を回す', async () => {
    const h = await setup([makeRun([])]);

    expect((await h.controller.setMaxParallel(RUN_ID, 0)).ok).toBe(false);
    expect((await h.controller.setMaxParallel('missing', 3)).message).toBe('runが見つからない');
    expect((await h.controller.setMaxParallel(RUN_ID, 4)).message).toBe('並列上限を4にした');
    expect(runOf(h).maxParallel).toBe(4);
    expect(h.runner.pump).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// 質問
// ---------------------------------------------------------------------------

describe('質問', () => {
  const ASK = {
    question: 'どちらの案で進めるか',
    reason: '仕様が2通り',
    options: ['案A', '案B'],
    recommended: '案A',
    blocking: true,
    evidence: '設計メモ',
    escalation: [],
  };

  async function withQuestion(userOnly = false): Promise<Harness> {
    const task = haltedTask('T1');
    const ref = {
      taskId: 'T1',
      executionId: task.executionId,
      stage: 'implement' as const,
      attemptId: 'a1',
    };
    let run = addStageQuestion(makeRun([task]), ref, 'q1', ASK, FIXTURE_NOW);
    run = markQuestionAwaitingUser(run, 'T1', 'q1', 'Reflex要約', FIXTURE_NOW, userOnly);
    return setup([run]);
  }

  it('findQuestionAwaitingAnswerは回答待ちの質問だけを返す', async () => {
    const h = await withQuestion();

    expect(h.controller.findQuestionAwaitingAnswer(RUN_ID, 'T1', 'q1')).toMatchObject({
      engine: 'claude',
      question: ASK.question,
      awaitingOrchestrator: false,
      userOnly: false,
    });
    expect(h.controller.findQuestionAwaitingAnswer(RUN_ID, 'T1', 'q9')).toBeUndefined();
    expect(h.controller.findQuestionAwaitingAnswer(RUN_ID, 'T9', 'q1')).toBeUndefined();
    expect(h.controller.findQuestionAwaitingAnswer('missing', 'T1', 'q1')).toBeUndefined();
  });

  it('ユーザーの判断待ちの質問をオーケストレーターの判断待ちへ移す', async () => {
    const h = await withQuestion();

    const result = await h.controller.delegateQuestionToOrchestrator(RUN_ID, 'T1', 'q1', '要約');

    expect(result.ok).toBe(true);
    expect(findStageQuestion(runOf(h), 'T1', 'q1')?.status).toBe('awaitingOrchestrator');
    expect(h.controller.findQuestionAwaitingAnswer(RUN_ID, 'T1', 'q1')?.awaitingOrchestrator).toBe(
      true,
    );
  });

  it('ユーザーだけが答える質問は移さない', async () => {
    const h = await withQuestion(true);

    const result = await h.controller.delegateQuestionToOrchestrator(RUN_ID, 'T1', 'q1', '要約');

    expect(result.ok).toBe(false);
  });

  it('オーケストレーターの判断待ちの質問をユーザーへ回し、ユーザーだけが答える印を付ける', async () => {
    const h = await withQuestion();
    await h.controller.delegateQuestionToOrchestrator(RUN_ID, 'T1', 'q1', '要約');

    const result = await h.controller.escalateToUser(
      RUN_ID,
      'T1',
      { questionId: 'q1' },
      '決められない',
    );

    expect(result.ok).toBe(true);
    const question = findStageQuestion(runOf(h), 'T1', 'q1');
    expect(question?.status).toBe('awaitingUser');
    expect(question?.userOnly).toBe(true);
  });

  it('元からユーザーの判断待ちの質問はユーザーへ回さず、ok:falseを返す', async () => {
    const h = await withQuestion();

    const result = await h.controller.escalateToUser(
      RUN_ID,
      'T1',
      { questionId: 'q1' },
      '決められない',
    );

    expect(result.ok).toBe(false);
    const question = findStageQuestion(runOf(h), 'T1', 'q1');
    expect(question?.status).toBe('awaitingUser');
    expect(question?.userOnly).not.toBe(true);
  });

  it('answerQuestionはrunnerの結果で成否を返し、回答者を渡す', async () => {
    const h = await withQuestion();

    expect((await h.controller.answerQuestion(RUN_ID, 'T1', 'q1', '案A')).ok).toBe(true);
    expect(h.runner.answerQuestion).toHaveBeenCalledWith(RUN_ID, 'T1', 'q1', '案A', 'user');
    h.runner.answerQuestion.mockResolvedValueOnce(false);
    expect((await h.controller.answerQuestion(RUN_ID, 'T1', 'q1', '案A', 'orchestrator')).ok).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// 関門
// ---------------------------------------------------------------------------

describe('関門', () => {
  const stageFailedRun = (status: StageGate['status'] = 'judging'): TaskRun => {
    const run = withOpenGate(makeRun([haltedTask('T1')]), 'T1', 'g1', 'stageFailed', '詳細');
    const task = getTask(run, 'T1');
    if (task === undefined) {
      throw new Error('タスクが無い');
    }
    return {
      ...run,
      tasks: {
        ...run.tasks,
        T1: { ...task, gates: (task.gates ?? []).map((g) => ({ ...g, status })) },
      },
    };
  };

  it('findOpenGateForUserは決着待ちの関門だけを返す', async () => {
    const h = await setup([stageFailedRun('awaitingOrchestrator')]);

    expect(h.controller.findOpenGateForUser(RUN_ID, 'T1', 'g1')).toEqual({
      title: 'T1のタイトル',
      detail: '詳細',
      awaitingOrchestrator: true,
      humanOnly: false,
    });
    expect(h.controller.findOpenGateForUser(RUN_ID, 'T1', 'g9')).toBeUndefined();
    expect(h.controller.findOpenGateForUser('missing', 'T1', 'g1')).toBeUndefined();
  });

  it('resolveGateはユーザーの「やり直す」で決着し、工程を回す', async () => {
    const h = await setup([stageFailedRun('awaitingUser')]);

    const result = await h.controller.resolveGate(RUN_ID, 'T1', 'g1', 'retry');

    expect(result.ok).toBe(true);
    expect(findStageGate(runOf(h), 'T1', 'g1')?.status).toBe('resolved');
    expect(h.runner.pump).toHaveBeenCalledTimes(1);
  });

  it('resolveGateの「mergeせずに完了にする」には理由が要る。理由があれば完了にする', async () => {
    const h = await setup([stageFailedRun('awaitingUser')]);

    const noReason = await h.controller.resolveGate(RUN_ID, 'T1', 'g1', 'close');
    expect(noReason.message).toContain('理由が要る');
    const closed = await h.controller.resolveGate(
      RUN_ID,
      'T1',
      'g1',
      'close',
      'user',
      undefined,
      '重複',
    );

    expect(closed.ok).toBe(true);
    expect(taskOf(h, 'T1').closedWithoutMerge?.reason).toBe('重複');
    expect(runOf(h).finishedAt).toBeDefined();
  });

  it('resolveGateは種類に合わない決着・存在しない関門・終わった/中断したrunを断る', async () => {
    const h = await setup([
      stageFailedRun('awaitingUser'),
      {
        ...stageFailedRun('awaitingUser'),
        runId: 'run-done',
        finishedAt: FIXTURE_NOW.toISOString(),
      },
      {
        ...stageFailedRun('awaitingUser'),
        runId: 'run-suspended',
        suspendedAt: FIXTURE_NOW.toISOString(),
      },
    ]);

    expect((await h.controller.resolveGate(RUN_ID, 'T1', 'g1', 'proceed')).message).toContain(
      'この関門では',
    );
    expect((await h.controller.resolveGate(RUN_ID, 'T1', 'g9', 'retry')).message).toContain(
      '決着待ちの関門ではない',
    );
    expect((await h.controller.resolveGate('run-done', 'T1', 'g1', 'retry')).message).toContain(
      '終わっている',
    );
    expect(
      (await h.controller.resolveGate('run-suspended', 'T1', 'g1', 'retry')).message,
    ).toContain('中断している');
    expect((await h.controller.resolveGate('missing', 'T1', 'g1', 'retry')).message).toBe(
      'runが見つからない',
    );
  });

  it('オーケストレーターはReflexの承認が無ければユーザーの判断待ちの関門を決着できない', async () => {
    const h = await setup([stageFailedRun('awaitingUser')]);

    const rejected = await h.controller.resolveGate(RUN_ID, 'T1', 'g1', 'retry', 'orchestrator');
    expect(rejected.message).toContain('オーケストレーターの判断待ちの関門ではない');

    const approved = await h.controller.resolveGate(RUN_ID, 'T1', 'g1', 'retry', 'orchestrator', {
      summary: '妥当',
    });
    expect(approved.ok).toBe(true);
    expect(findStageGate(runOf(h), 'T1', 'g1')).toMatchObject({
      resolution: { by: 'orchestrator' },
    });
  });

  it('差し戻しの上限に達した関門は、ユーザー以外が差し戻せない', async () => {
    const task = makeTask('T1', 'mergeCleanup', 'notStarted', {
      review: reviewResult(true, []),
      reviewRounds: 3,
    } as Partial<OrchestratedTask>);
    const run = withOpenGate(makeRun([task]), 'T1', 'g1', 'reviewFindings');
    const h = await setup([
      {
        ...run,
        tasks: {
          ...run.tasks,
          T1: {
            ...(getTask(run, 'T1') as OrchestratedTask),
            gates: (getTask(run, 'T1')?.gates ?? []).map((g) => ({
              ...g,
              status: 'awaitingOrchestrator' as const,
            })),
          },
        },
      },
    ]);

    const result = await h.controller.resolveGate(RUN_ID, 'T1', 'g1', 'sendBack', 'orchestrator');

    expect(result.ok).toBe(false);
    expect(result.message).toContain('差し戻せるのはユーザーだけ');
  });

  it.each([
    ['ユーザーが進めると積む', 'proceed', 'user', 1],
    ['Orchestratorが進めると積む', 'proceed', 'orchestrator', 1],
    ['差し戻すと積まない', 'sendBack', 'user', 0],
  ] as const)(
    '不合格のレビューの関門を%s（残件への記録。Issue #2885）',
    async (_label, choice, by, times) => {
      const task = makeTask('T1', 'mergeCleanup', 'notStarted', {
        review: reviewResult(false, []),
      } as Partial<OrchestratedTask>);
      const run = withOpenGate(makeRun([task]), 'T1', 'g1', 'reviewFindings');
      const opened = getTask(run, 'T1') as OrchestratedTask;
      const gates = (opened.gates ?? []).map((g) => ({
        ...g,
        status: 'awaitingOrchestrator' as const,
      }));
      const h = await setup([{ ...run, tasks: { ...run.tasks, T1: { ...opened, gates } } }]);
      const record = vi.fn<TaskStageRunner['recordProceededReview']>();
      h.runner.recordProceededReview = record;

      const result = await h.controller.resolveGate(RUN_ID, 'T1', 'g1', choice, by);

      expect(result.ok).toBe(true);
      expect(record).toHaveBeenCalledTimes(times);
      if (times > 0) {
        expect(record.mock.calls[0]?.[1]).toBe('T1');
        expect(getTask(record.mock.calls[0]?.[0] as TaskRun, 'T1')?.gates?.[0]).toMatchObject({
          status: 'resolved',
          resolution: { choice: 'proceed', by },
        });
      }
    },
  );

  it('resolveGateByReview: Reflexが無効・対象外なら人に確かめる', async () => {
    const h = await setup([stageFailedRun('awaitingUser')]);

    expect(await h.controller.resolveGateByReview(RUN_ID, 'T1', 'g9', 'retry', undefined)).toEqual({
      needsUser: { summary: undefined },
    });
    expect(await h.controller.resolveGateByReview(RUN_ID, 'T1', 'g1', 'retry', undefined)).toEqual({
      needsUser: { summary: undefined },
    });
    expect(reviewGate).not.toHaveBeenCalled();
  });

  it('resolveGateByReview: 妥当と判定されれば決着させる', async () => {
    reviewGate.mockResolvedValue({ kind: 'approved', summary: '妥当' });
    const h = await setup([stageFailedRun('awaitingUser')], {
      gateReview: () => ({ reflex: REFLEX, threshold: 0.8 }),
    });

    const result = await h.controller.resolveGateByReview(RUN_ID, 'T1', 'g1', 'retry', '理由');

    expect(result).toMatchObject({ decided: { ok: true } });
    expect(findStageGate(runOf(h), 'T1', 'g1')?.resolution).toMatchObject({
      by: 'orchestrator',
    });
  });

  it('resolveGateByReview: 妥当でなければ覚えて審査し直さない。判定失敗は審査し直す。許されない決着は審査しない', async () => {
    reviewGate.mockResolvedValue({ kind: 'needsUser', summary: '要確認' });
    const h = await setup([stageFailedRun('awaitingUser')], {
      gateReview: () => ({ reflex: REFLEX, threshold: 0.8 }),
    });

    const first = await h.controller.resolveGateByReview(RUN_ID, 'T1', 'g1', 'retry', undefined);
    const second = await h.controller.resolveGateByReview(RUN_ID, 'T1', 'g1', 'retry', undefined);
    expect(first).toEqual({ needsUser: { summary: '要確認' } });
    expect(second).toEqual({ needsUser: { summary: '要確認' } });
    expect(reviewGate).toHaveBeenCalledTimes(1);

    reviewGate.mockResolvedValue({ kind: 'needsUser', summary: '判定なし', failed: true });
    await h.controller.resolveGateByReview(RUN_ID, 'T1', 'g1', 'close', '理由');
    await h.controller.resolveGateByReview(RUN_ID, 'T1', 'g1', 'close', '理由');
    expect(reviewGate).toHaveBeenCalledTimes(3);

    await h.controller.resolveGateByReview(RUN_ID, 'T1', 'g1', 'proceed', undefined);
    expect(reviewGate).toHaveBeenCalledTimes(3);
  });

  it('元からユーザーの判断待ちの関門はユーザーへ回さず、ok:falseを返す', async () => {
    const h = await setup([stageFailedRun('awaitingUser')]);

    const result = await h.controller.escalateToUser(
      RUN_ID,
      'T1',
      { gateId: 'g1' },
      '決められない',
    );

    expect(result.ok).toBe(false);
    expect(findStageGate(runOf(h), 'T1', 'g1')?.status).toBe('awaitingUser');
  });

  it('オーケストレーターの判断待ちの関門をユーザーへ回す。runが無ければ断る', async () => {
    const h = await setup([stageFailedRun('awaitingOrchestrator')]);

    const result = await h.controller.escalateToUser(
      RUN_ID,
      'T1',
      { gateId: 'g1' },
      '決められない',
    );

    expect(result.ok).toBe(true);
    expect(findStageGate(runOf(h), 'T1', 'g1')?.status).toBe('awaitingUser');
    expect((await h.controller.escalateToUser('missing', 'T1', { gateId: 'g1' }, '理由')).ok).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// ロードマップ
// ---------------------------------------------------------------------------

describe('ロードマップ', () => {
  const input = {
    workspaceRoot: ROOT,
    engine: 'claude' as const,
    maxParallel: 2,
    roadmapIssueNumber: 100,
    roadmapTitle: 'ロードマップ',
    children: [
      { issueNumber: 101, title: '子1', checked: false },
      { issueNumber: 102, title: '子2', checked: true },
    ],
    planNodes: undefined,
    planSectionHash: undefined,
  };

  it('ポート無しではsyncできず、handleTaskMergedは何もしない', async () => {
    const h = await setup([makeRun([])]);

    expect((await h.controller.syncRoadmap(RUN_ID)).ok).toBe(false);
    expect(() => h.controller.handleTaskMerged(RUN_ID, 'T1')).not.toThrow();
  });

  it('子Issueを候補として読み込み、同じロードマップのrunは再利用する', async () => {
    const h = await setup();

    const started = await h.controller.startRoadmapRun(input);

    expect(started).toMatchObject({ ok: true, reused: false });
    if (!started.ok) {
      throw new Error('開始できなかった');
    }
    const run = runOf(h, started.runId);
    expect(run.roadmap?.issueNumber).toBe(100);
    expect(run.planStatus).toBe('drafting');
    expect(run.taskOrder).toHaveLength(0);
    expect(h.runner.pump).not.toHaveBeenCalled();
    expect(h.controller.findRoadmapRun(ROOT, 100)?.runId).toBe(started.runId);
    expect(h.controller.findRoadmapRun(ROOT, 999)).toBeUndefined();

    const again = await h.controller.startRoadmapRun(input);
    expect(again).toEqual({ ok: true, runId: started.runId, reused: true });
  });

  it('profileIdを渡したときだけrunへ保存する（Issue #2427）', async () => {
    const h = await setup();
    const withProfile = await h.controller.startRoadmapRun({ ...input, profileId: 'p1' });
    if (!withProfile.ok) throw new Error('開始できなかった');
    expect(runOf(h, withProfile.runId).profileId).toBe('p1');

    const h2 = await setup();
    const plain = await h2.controller.startRoadmapRun(input);
    if (!plain.ok) throw new Error('開始できなかった');
    expect(runOf(h2, plain.runId)).not.toHaveProperty('profileId');
  });

  const checklist = '- [x] #101: A\n- [ ] #102: B\n- [ ] #103: C\n';
  const completedChildrenInput = {
    ...input,
    children: extractRoadmapChildren(checklist).children,
    planNodes: [
      { issueNumber: 101, dependsOn: [], wave: undefined },
      { issueNumber: 102, dependsOn: [101], wave: undefined },
      { issueNumber: 103, dependsOn: [101, 102], wave: undefined },
    ],
  };

  async function completedChildrenHarness(overrides: Partial<TaskRunControllerDeps> = {}) {
    const h = await setup([], overrides);
    h.observation.fetchIssueState.mockImplementation(async (_root, issueNumber) =>
      issueNumber === 102 ? 'closed' : 'open',
    );
    return h;
  }

  function kanbanCards(h: Harness, runId: string) {
    const { run: board } = h.controller.board(runId, [ROOT]);
    if (board === undefined) {
      throw new Error('Kanbanにrunが無い');
    }
    return Object.values(board.columns).flat();
  }

  function startImplementation(h: Harness, runId: string, taskId: string) {
    return h.controller.startStage(runId, {
      tool: 'start_stage',
      taskId,
      stage: 'implement',
      model: 'm1',
      effort: 'high',
      reason: '固定データで工程開始を確認する',
      instruction: undefined,
    });
  }

  const selectionPlan = {
    roadmapScope: {
      objective: '成果を再現できる',
      completionCriteria: '固定データで結果を確認する',
      deferredReason: '#105は次回の改善',
    },
    tasks: planArgs('c', 'd').tasks.map((t, i) => ({ ...t, existingIssueNumber: 103 + i })),
  };
  const scopeInput = {
    ...completedChildrenInput,
    children: [
      ...completedChildrenInput.children,
      ...extractRoadmapChildren('- [ ] #104: D\n- [ ] #105: E').children,
    ],
    planNodes: [
      ...completedChildrenInput.planNodes,
      { issueNumber: 104, dependsOn: [103], wave: undefined },
      { issueNumber: 105, dependsOn: [], wave: undefined },
    ],
  };

  it('#2308: 範囲承認時だけタスクを作り、後続追加後も範囲と履歴を保って終了する', async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'read',
        children: scopeInput.children,
        plan: { kind: 'valid', nodes: scopeInput.planNodes, sectionHash: undefined },
      })
      .mockResolvedValue({
        kind: 'read',
        children: [...scopeInput.children, { issueNumber: 106, title: '追加', checked: false }],
        plan: {
          kind: 'valid',
          nodes: [...scopeInput.planNodes, { issueNumber: 106, dependsOn: [104] }],
          sectionHash: 'updated',
        },
      });
    const writePlan = vi.fn();
    const planAutoApprove = vi.fn(() => ({ reflex: REFLEX, threshold: 0.8 }));
    const h = await completedChildrenHarness({
      roadmap: { read, edit: vi.fn(), writePlan },
      planAutoApprove,
    });
    const started = await h.controller.startRoadmapRun(scopeInput);
    if (!started.ok) {
      throw new Error(started.message);
    }
    const { runId } = started;
    expect((await h.controller.proposePlan(runId, selectionPlan)).ok).toBe(true);
    const pending = runOf(h, runId);
    const proposal = pending.roadmap!.selection!.proposal!;
    expect(pending.planStatus).toBe('awaitingApproval');
    expect(listTasks(pending)).toHaveLength(0);
    const before = h.controller.board(runId, [ROOT]).run?.roadmap;
    expect(before?.selection).toMatchObject({
      objective: '成果を再現できる',
      completionCriteria: '固定データで結果を確認する',
      deferredReason: '#105は次回の改善',
      targets: [
        {
          issueNumber: 103,
          summary: '概要',
          acceptanceCriteria: ['基準を満たす'],
          dependsOn: [101, 102],
        },
        { issueNumber: 104, dependsOn: [103] },
      ],
    });
    expect(before?.children).toHaveLength(5);
    expect(await startImplementation(h, runId, 'T1')).toMatchObject({
      ok: false,
      message: expect.stringContaining('そのタスクは計画に無い'),
    });
    expect(listStagesAwaitingDecision(runOf(h, runId))).toEqual([]);
    expect(pickStagesToStart(runOf(h, runId), new Set(), false)).toEqual([]);
    expect(h.runner.pump).not.toHaveBeenCalled();
    expect(await h.controller.approvePlanByReview(runId)).toMatchObject({ decided: { ok: false } });
    expect(planAutoApprove).not.toHaveBeenCalled();
    expect((await h.controller.approvePlan(runId, proposal.id, 'human')).ok).toBe(true);
    const approved = runOf(h, runId);
    expect(approved.roadmap?.scope).toEqual([103, 104]);
    const [first, second] = listTasks(approved);
    expect([first!.issueNumber, second!.issueNumber]).toEqual([103, 104]);
    expect(second!.dependsOn).toEqual([first!.taskId]);
    expect(approved.roadmap?.snapshot.plan).toContainEqual({
      issueNumber: 103,
      dependsOn: [101, 102],
    });
    expect(listStagesAwaitingDecision(approved)).toEqual([
      { taskId: first!.taskId, stage: 'implement' },
    ]);
    expect((await h.controller.syncRoadmap(runId)).ok).toBe(true);
    expect(writePlan).not.toHaveBeenCalled();
    expect(listTasks(runOf(h, runId))).toHaveLength(2);
    expect(await startImplementation(h, runId, 'T3')).toMatchObject({
      ok: false,
      message: expect.stringContaining('そのタスクは計画に無い'),
    });
    expect(pickStagesToStart(runOf(h, runId), new Set(), false)).toEqual([]);
    expect(h.runner.pump).toHaveBeenCalledTimes(1);
    expect(
      (
        await h.controller.proposePlan(runId, {
          tasks: [
            ...selectionPlan.tasks,
            { ...selectionPlan.tasks[0], id: 'extra', existingIssueNumber: 106 },
          ],
        })
      ).ok,
    ).toBe(false);

    const attempt = runningTask(first!.taskId, 'implement', 'trial-session').stages.implement
      .attempts[0]!;
    const after = await h.controller.updateRun(runId, (r) => {
      const withAttempt = {
        ...r,
        tasks: {
          ...r.tasks,
          [first!.taskId]: {
            ...first!,
            stages: {
              ...first!.stages,
              implement: { ...first!.stages.implement, attempts: [attempt] },
            },
          },
        },
      };
      const closure = { reason: '固定再生で未達', by: 'user' as const };
      const closedFirst = closeTaskBeforeStart(withAttempt, first!.taskId, closure, FIXTURE_NOW);
      const closedBoth = closeTaskBeforeStart(closedFirst, second!.taskId, closure, FIXTURE_NOW);
      return finishTaskRunIfDone(closedBoth, FIXTURE_NOW);
    });
    expect(after?.finishedAt).toBe(FIXTURE_NOW.toISOString());
    expect(after?.tasks[first!.taskId]?.stages.implement.attempts).toEqual([attempt]);
    const end = h.controller.board(runId, [ROOT]).run?.roadmap;
    expect(end?.children).toHaveLength(6);
    expect(end?.selection?.result).toBe('完了条件は未達');
  });

  it.each([
    { scope: [104], blocked: false, reason: '範囲外の#103' },
    { scope: [103, 104], blocked: true, reason: '#103 着手条件待ち' },
  ])('#2308: 上限と着手条件の確認で工程を止める $reason', async ({ scope, blocked, reason }) => {
    const h = await completedChildrenHarness({
      readIssue: async (_root, n) => ({
        kind: 'read',
        issue: {
          title: '固定データ',
          state: 'OPEN',
          body: blocked && n === 103 ? '着手条件: 先行検証が通るまで' : '',
        },
      }),
    });
    const started = await h.controller.startRoadmapRun({ ...scopeInput, scope });
    if (!started.ok) {
      throw new Error(started.message);
    }
    const { runId } = started;
    expect(
      await h.controller.proposePlan(runId, {
        ...selectionPlan,
        tasks: blocked ? selectionPlan.tasks : selectionPlan.tasks.slice(1),
      }),
    ).toMatchObject({ ok: false, message: expect.stringContaining(reason) });
    const problem = h.controller.board(runId, [ROOT]).run?.roadmap?.selection?.problem;
    expect(problem).toContain(reason);
    if (!blocked) {
      expect(problem).toContain('新しいrun');
      expect(problem).not.toContain('同じロードマップと広げたissueNumbersで呼び直す');
    }
    expect((await h.controller.approvePlan(runId, undefined, 'human')).ok).toBe(false);
    expect(listTasks(runOf(h, runId))).toHaveLength(0);
    expect(h.runner.pump).not.toHaveBeenCalled();
  });

  it('#2308: 提案後に完了済みの必須依存が再開されたら古い提案を承認しない', async () => {
    const read = vi.fn().mockResolvedValue({
      kind: 'read',
      children: scopeInput.children,
      plan: { kind: 'valid', nodes: scopeInput.planNodes, sectionHash: undefined },
    });
    const h = await completedChildrenHarness({
      roadmap: { read, edit: vi.fn(), writePlan: vi.fn() },
    });
    const started = await h.controller.startRoadmapRun(scopeInput);
    if (!started.ok) {
      throw new Error(started.message);
    }
    const { runId } = started;
    expect((await h.controller.proposePlan(runId, selectionPlan)).ok).toBe(true);
    const proposalId = runOf(h, runId).roadmap!.selection!.proposal!.id;
    h.observation.fetchIssueState.mockResolvedValue('open');
    const result = await h.controller.approvePlan(runId, proposalId, 'human');
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('範囲外の#102') });
    expect(h.controller.board(runId, [ROOT]).run?.roadmap?.selection?.problem).toContain(
      '範囲外の#102',
    );
    expect(listTasks(runOf(h, runId))).toHaveLength(0);
    expect(h.runner.pump).not.toHaveBeenCalled();
  });

  it('#2308: 承認時の着手条件確認中に提案が変わったら新旧どちらも承認しない', async () => {
    const issue = {
      kind: 'read' as const,
      issue: { title: '固定データ', state: 'OPEN', body: '' },
    };
    const readIssue = vi.fn().mockResolvedValue(issue);
    const h = await completedChildrenHarness({ readIssue });
    const started = await h.controller.startRoadmapRun(scopeInput);
    if (!started.ok) {
      throw new Error(started.message);
    }
    const { runId } = started;
    expect((await h.controller.proposePlan(runId, selectionPlan)).ok).toBe(true);
    const proposal = () => runOf(h, runId).roadmap!.selection!.proposal!;
    const oldId = proposal().id;
    let resumeRead!: () => void;
    let signalRead!: () => void;
    const readPending = new Promise<void>((resolve) => {
      signalRead = resolve;
    });
    const waitForResume = new Promise<void>((resolve) => {
      resumeRead = resolve;
    });
    readIssue.mockImplementationOnce(async () => {
      signalRead();
      await waitForResume;
      return issue;
    });
    const approving = h.controller.approvePlan(runId, oldId, 'human');
    await readPending;
    try {
      expect(
        (
          await h.controller.proposePlan(runId, {
            ...selectionPlan,
            roadmapScope: { ...selectionPlan.roadmapScope, objective: '修正した成果' },
          })
        ).ok,
      ).toBe(true);
    } finally {
      resumeRead();
    }
    expect(await approving).toMatchObject({
      ok: false,
      message: expect.stringContaining('最新の提案'),
    });
    expect(proposal()).toMatchObject({ goal: { objective: '修正した成果' } });
    expect(proposal().id).not.toBe(oldId);
    expect(listTasks(runOf(h, runId))).toHaveLength(0);
    expect(h.runner.pump).not.toHaveBeenCalled();
  });

  it('#2307: 完了済みのチェックがあるopen Issueを再計画に足せない', async () => {
    const h = await completedChildrenHarness();
    const started = await seedLegacyRoadmapRun(h.controller, completedChildrenInput);
    if (!started.ok) {
      throw new Error(started.message);
    }
    const result = await h.controller.proposePlan(started.runId, {
      tasks: [
        { ...planArgs('T1').tasks[0], existingIssueNumber: 103 },
        { ...planArgs('completed-a').tasks[0], existingIssueNumber: 101 },
      ],
    });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('#101') });
    expect(kanbanCards(h, started.runId).map((c) => c.issueNumber)).toEqual([103]);
  });

  const legacyChecklist = '- [ ] #101: A\n- [x] #102: B\n- [ ] #103: C\n';
  const legacyPlan = [
    { issueNumber: 101, dependsOn: [], wave: undefined },
    { issueNumber: 102, dependsOn: [101], wave: undefined },
    { issueNumber: 103, dependsOn: [102], wave: undefined },
  ];

  function roadmapBodyFixture(original: string) {
    let body = original;
    const writes: string[] = [];
    const roadmap = createTaskRunRoadmapPort({
      cli: {
        run: async (_command, args) => {
          if (args[1] === 'edit') {
            const bodyFile = args[3]?.replace(/^--body-file=/u, '');
            if (bodyFile === undefined) {
              throw new Error('Issue本文の書き戻しファイルが無い');
            }
            body = await readFile(bodyFile, 'utf8');
            writes.push(body);
          }
          return { code: 0, stdout: JSON.stringify({ body }), stderr: '' };
        },
      },
      git: {
        run: async () => ({ code: 0, stdout: 'git@github.com:example/repo.git', stderr: '' }),
      },
    });
    return {
      roadmap,
      writes,
      editPlanRemotely: (remoteBody: string) => {
        body = remoteBody;
      },
      readRemoteBody: () => body,
      readRemote: () => roadmap.read(ROOT, input.roadmapIssueNumber),
    };
  }

  async function legacyReplanFixture(autoApprove = false) {
    const remote = roadmapBodyFixture(
      legacyChecklist + formatRoadmapPlanSection(legacyPlan).join('\n'),
    );
    const read = await remote.readRemote();
    if (read.kind !== 'read' || read.plan.kind !== 'valid') {
      throw new Error('元の計画区画を読めない');
    }
    const h = await setup([], {
      roadmap: remote.roadmap,
      ...(autoApprove ? { planAutoApprove: () => ({ reflex: REFLEX, threshold: 0.8 }) } : {}),
    });
    const started = await seedLegacyRoadmapRun(h.controller, {
      ...input,
      children: read.children,
      planNodes: read.plan.nodes,
      planSectionHash: read.plan.sectionHash,
    });
    if (!started.ok) {
      throw new Error(started.message);
    }
    expect(listTasks(runOf(h, started.runId)).map((task) => task.issueNumber)).toEqual([101, 103]);
    return {
      ...h,
      ...remote,
      runId: started.runId,
      propose: (cyclic: boolean) =>
        h.controller.proposePlan(started.runId, {
          tasks: [
            {
              ...planArgs('T1').tasks[0],
              existingIssueNumber: 101,
              dependsOn: cyclic ? ['T2'] : [],
            },
            {
              ...planArgs('T2').tasks[0],
              existingIssueNumber: 103,
              dependsOn: cyclic ? [] : ['T1'],
            },
          ],
        }),
      approve: () => h.controller.approvePlan(started.runId, undefined, 'human'),
    };
  }

  it.each([false, true])(
    '#2316: 旧runの循環を承認前に拒む（Reflex自動承認=%s）',
    async (autoApprove) => {
      const h = await legacyReplanFixture(autoApprove);
      if (autoApprove) {
        reviewPlan.mockResolvedValueOnce({ kind: 'approved', summary: '妥当' });
      }
      const proposed = await h.propose(true);
      if (!autoApprove) {
        expect(proposed.ok).toBe(true);
      }
      const rejected = autoApprove ? proposed : await h.approve();
      expect(rejected).toMatchObject({ ok: false, message: expect.stringContaining('循環') });
      expect(rejected.message.match(/#\d+/gu)?.sort()).toEqual(['#101', '#102', '#103']);
      expect(runOf(h, h.runId).planStatus).toBe('awaitingApproval');
      expect(await startImplementation(h, h.runId, 'T1')).toMatchObject({ ok: false });
      expect(listStagesAwaitingDecision(runOf(h, h.runId))).toEqual([]);
      expect(pickStagesToStart(runOf(h, h.runId), new Set(), false)).toEqual([]);
      expect(h.runner.pump).not.toHaveBeenCalled();
      expect((await h.controller.syncRoadmap(h.runId)).ok).toBe(true);
      expect(h.writes).toHaveLength(0);
    },
  );

  it('#2316: 旧runの非循環案を承認し、完了行と依存を保って書き戻す', async () => {
    const h = await legacyReplanFixture();
    expect((await h.propose(false)).ok).toBe(true);
    expect((await h.approve()).ok).toBe(true);
    expect(runOf(h, h.runId).planStatus).toBe('approved');
    expect(h.runner.pump).toHaveBeenCalledTimes(1);
    expect(await startImplementation(h, h.runId, 'T1')).toMatchObject({ ok: true });
    expect(pickStagesToStart(runOf(h, h.runId), new Set(), false)).toEqual([
      { taskId: 'T1', stage: 'implement' },
    ]);
    expect((await h.controller.syncRoadmap(h.runId)).ok).toBe(true);
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0]?.startsWith(legacyChecklist)).toBe(true);
    expect(await h.readRemote()).toMatchObject({
      kind: 'read',
      plan: {
        kind: 'valid',
        nodes: [
          { issueNumber: 101, dependsOn: [] },
          { issueNumber: 102, dependsOn: [101] },
          { issueNumber: 103, dependsOn: [102, 101] },
        ],
      },
    });
  });

  it('#2316: 再計画の提案後に計画区画が手で変わったら上書きしない', async () => {
    const h = await legacyReplanFixture();
    expect((await h.propose(false)).ok).toBe(true);
    const remotePlan = [{ ...legacyPlan[0]!, wave: 2 }, ...legacyPlan.slice(1)];
    const remoteBody = legacyChecklist + formatRoadmapPlanSection(remotePlan).join('\n');
    h.editPlanRemotely(remoteBody);
    expect((await h.approve()).ok).toBe(true);
    expect((await h.controller.syncRoadmap(h.runId)).ok).toBe(true);
    expect(h.writes).toHaveLength(0);
    expect(h.readRemoteBody()).toBe(remoteBody);
    expect(runOf(h, h.runId).roadmap?.notices).toContainEqual(
      expect.objectContaining({
        kind: 'warning',
        body: expect.stringContaining('区画が手で直されています'),
      }),
    );
  });

  it.each([false, true])('#2307: 計画変更=%s の承認で完了行と依存を維持する', async (editPlan) => {
    const checklistWithD = checklist + '- [ ] #104: D\n';
    const original =
      checklistWithD +
      formatRoadmapPlanSection([
        ...completedChildrenInput.planNodes,
        { issueNumber: 104, dependsOn: [], wave: 5 },
      ]).join('\n');
    const remote = roadmapBodyFixture(original);
    const read = await remote.readRemote();
    if (read.kind !== 'read' || read.plan.kind !== 'valid') {
      throw new Error('元の計画区画を読めない');
    }
    const h = await completedChildrenHarness({ roadmap: remote.roadmap });
    const started = await seedLegacyRoadmapRun(h.controller, {
      ...input,
      children: read.children,
      planNodes: read.plan.nodes,
      planSectionHash: read.plan.sectionHash,
    });
    if (!started.ok) {
      throw new Error(started.message);
    }
    if (editPlan) {
      const changed = await h.controller.proposePlan(started.runId, {
        tasks: [
          { ...planArgs('T1').tasks[0], existingIssueNumber: 103, dependsOn: ['T2'] },
          { ...planArgs('T2').tasks[0], existingIssueNumber: 104 },
        ],
      });
      expect(changed.ok).toBe(true);
    }
    expect((await h.controller.approvePlan(started.runId, undefined, 'human')).ok).toBe(true);
    // 読み直しは承認に伴う書き戻しと同じキューを通る。
    expect((await h.controller.syncRoadmap(started.runId)).ok).toBe(true);
    expect(remote.writes).toHaveLength(editPlan ? 1 : 0);
    expect(remote.readRemoteBody().startsWith(checklistWithD)).toBe(true);
    expect(runOf(h, started.runId).roadmap?.snapshot.plan).toEqual([
      { issueNumber: 101, dependsOn: [] },
      { issueNumber: 102, dependsOn: [101] },
      { issueNumber: 103, dependsOn: editPlan ? [101, 102, 104] : [101, 102] },
      { issueNumber: 104, dependsOn: [] },
    ]);
    if (!editPlan) {
      expect(remote.readRemoteBody()).toBe(original);
    }
  });

  it.each([[undefined], [[103]]] as const)(
    '#2307: 対象範囲 %j の初期計画・盤面・進捗',
    async (scope) => {
      const h = await completedChildrenHarness();
      const started = await seedLegacyRoadmapRun(h.controller, {
        ...completedChildrenInput,
        scope,
      });
      if (!started.ok) {
        throw new Error(started.message);
      }
      const run = runOf(h, started.runId);
      expect.soft(listTasks(run).map((t) => t.issueNumber)).toEqual([103]);
      expect.soft(kanbanCards(h, run.runId).map((c) => c.issueNumber)).toEqual([103]);
      const taskC = listTasks(run).find((t) => t.issueNumber === 103)!;
      expect(taskC.dependsOn).toEqual([]);
      expect(unmetTaskDependencies(run, taskC)).toEqual([]);
      const state = formatTaskRunState(run, new Map()).text;
      expect(state).toContain('子Issue 3件、うち完了2件');
      expect.soft(state).toContain('タスク1件（完了0件）');

      const nodes = buildRoadmapPlanNodes(run, completedChildrenInput.children);
      expect(validateRoadmapPlan(nodes, completedChildrenInput.children)).toEqual([]);
      const before =
        checklist + formatRoadmapPlanSection(completedChildrenInput.planNodes).join('\n');
      const written = replaceRoadmapPlanSection(before, formatRoadmapPlanSection(nodes));
      expect(written?.startsWith(checklist)).toBe(true);
      expect.soft(nodes.find((n) => n.issueNumber === 102)?.dependsOn).toEqual([101]);
      expect.soft(nodes.find((n) => n.issueNumber === 103)?.dependsOn).toEqual([101, 102]);
      expect((await h.controller.approvePlan(run.runId, undefined, 'human')).ok).toBe(true);
      expect(listStagesAwaitingDecision(runOf(h, run.runId))).toEqual([
        { taskId: taskC.taskId, stage: 'implement' },
      ]);
    },
  );

  it.each([[undefined], [[103]]] as const)(
    '#2307: 対象範囲 %j でCは未完了のDを待つ',
    async (scope) => {
      const h = await completedChildrenHarness();
      const started = await seedLegacyRoadmapRun(h.controller, {
        ...completedChildrenInput,
        children: [
          ...completedChildrenInput.children,
          { issueNumber: 104, title: 'D', checked: false },
        ],
        planNodes: [
          ...completedChildrenInput.planNodes.slice(0, 2),
          { issueNumber: 104, dependsOn: [], wave: undefined },
          { issueNumber: 103, dependsOn: [101, 102, 104], wave: undefined },
        ],
        scope,
      });
      if (!started.ok) {
        throw new Error(started.message);
      }
      const run = runOf(h, started.runId);
      const tasks = listTasks(run);
      const taskC = tasks.find((t) => t.issueNumber === 103)!;
      const taskD = tasks.find((t) => t.issueNumber === 104)!;
      expect(isTaskOutOfScope(run, taskD)).toBe(scope !== undefined);
      expect(taskC.dependsOn).toEqual([taskD.taskId]);
      expect(unmetTaskDependencies(run, taskC)).toEqual([taskD.taskId]);
      expect((await h.controller.approvePlan(run.runId, undefined, 'human')).ok).toBe(true);
      expect(listStagesAwaitingDecision(runOf(h, run.runId))).toEqual(
        scope === undefined ? [{ taskId: taskD.taskId, stage: 'implement' }] : [],
      );
    },
  );

  it('#2307: 読み直しで完了を知った未完了タスクは引き続き出し直し待ちになる（#1632）', async () => {
    const h = await completedChildrenHarness({
      roadmap: {
        read: vi.fn().mockResolvedValue({
          kind: 'read',
          children: completedChildrenInput.children,
          plan: { kind: 'valid', nodes: completedChildrenInput.planNodes, sectionHash: 'fixed' },
        }),
        edit: vi.fn(),
        writePlan: vi.fn(),
      },
    });
    const started = await seedLegacyRoadmapRun(h.controller, completedChildrenInput);
    if (!started.ok) {
      throw new Error(started.message);
    }
    expect(formatTaskRunState(runOf(h, started.runId), new Map()).text).toContain(
      '子Issue 3件、うち完了2件',
    );
    h.observation.fetchIssueState.mockResolvedValue('closed');
    expect((await h.controller.syncRoadmap(started.runId)).ok).toBe(true);
    const state = formatTaskRunState(runOf(h, started.runId), new Map()).text;
    expect(state).toContain('子Issue 3件、うち完了3件');
    expect(state).toContain('タスク1件（完了0件）');
    expect(state).toContain('計画の出し直し待ち: #103');
  });

  it('#2307: 旧run自身で完了した履歴を保存し、外部の完了済みカードを数えない', async () => {
    const { snapshot } = buildRoadmapInitialPlan({
      ...completedChildrenInput,
      closedIssueNumbers: new Set([102]),
      now: FIXTURE_NOW,
    });
    const legacy = approveTaskPlan(
      proposeTaskPlan(
        { ...makeRun([]), roadmap: { issueNumber: 100, title: 'ロードマップ', snapshot } },
        [101, 102, 103].map((n, i) => ({
          taskId: `T${String(i + 1)}`,
          title: `子Issue #${String(n)}`,
          summary: '',
          acceptanceCriteria: [],
          existingIssueNumber: n,
          dependsOn: n === 103 ? ['T1', 'T2'] : [],
          ...(n === 103 ? {} : { completedInRoadmap: true as const }),
        })),
        (id) => `exec-${id}`,
        FIXTURE_NOW,
      ),
    );
    const finished = makeTask('T3', 'mergeCleanup', 'done', {
      existingIssueNumber: 103,
      issueNumber: 103,
      dependsOn: ['T1', 'T2'],
      pullRequest: { number: 201, url: 'https://example.com/pull/201' },
    });
    const implement = runningTask('T3', 'implement', 'legacy-session').stages.implement;
    finished.stages.implement = {
      ...implement,
      status: 'done',
      completedAt: FIXTURE_NOW.toISOString(),
      attempts: implement.attempts.map((a) => ({ ...a, endedAt: FIXTURE_NOW.toISOString() })),
    };
    const h = await setup([{ ...legacy, tasks: { ...legacy.tasks, T3: finished } }]);
    const restored = runOf(h);
    expect(restored.tasks['T3']).toEqual(finished);
    const cards = kanbanCards(h, restored.runId);
    expect.soft(cards.map((c) => c.issueNumber)).toEqual([103]);
    expect(cards.find((c) => c.issueNumber === 103)).toMatchObject({
      column: 'done',
      dependsOn: [],
      pullRequest: finished.pullRequest,
    });
    const state = formatTaskRunState(restored, new Map()).text;
    expect(state).toContain('子Issue 3件、うち完了2件');
    expect.soft(state).toContain('タスク1件（完了1件）');
    expect.soft(state).not.toMatch(/^- T[12] /mu);
    const nodes = buildRoadmapPlanNodes(restored, completedChildrenInput.children);
    expect.soft(nodes.find((n) => n.issueNumber === 102)?.dependsOn).toEqual([101]);
  });

  it.each([[undefined], [[101, 102]]] as const)(
    '#2307: 全件完了の対象範囲 %j は何も起動しない',
    async (scope) => {
      const h = await completedChildrenHarness();
      const write = vi.spyOn(h.store, 'update');
      const started = await h.controller.startRoadmapRun({
        ...completedChildrenInput,
        children:
          scope === undefined
            ? completedChildrenInput.children.slice(0, 2)
            : completedChildrenInput.children,
        planNodes:
          scope === undefined
            ? completedChildrenInput.planNodes.slice(0, 2)
            : completedChildrenInput.planNodes,
        scope,
      });
      expect.soft(started).toEqual({ ok: false, message: expect.stringContaining('着手対象') });
      expect.soft(h.store.list()).toHaveLength(0);
      expect.soft(write).not.toHaveBeenCalled();
      expect(h.runner.pump).not.toHaveBeenCalled();
    },
  );

  it('範囲外の子はstart_stageでも自動開始でも始まらず、足す提案を拒む（Issue #2221）', async () => {
    const h = await setup();
    const started = await seedLegacyRoadmapRun(h.controller, {
      ...input,
      children: [
        { issueNumber: 101, title: '子1', checked: false },
        { issueNumber: 103, title: '子3', checked: false },
      ],
      scope: [101],
    });
    if (!started.ok) {
      throw new Error('開始できなかった');
    }
    expect((await h.controller.approvePlan(started.runId, undefined, 'human')).ok).toBe(true);
    const run = runOf(h, started.runId);
    expect(run.roadmap?.scope).toEqual([101]);
    expect(listStagesAwaitingDecision(run)).toEqual([{ taskId: 'T1', stage: 'implement' }]);

    const rejected = await h.controller.startStage(started.runId, {
      tool: 'start_stage',
      taskId: 'T2',
      stage: 'implement',
      model: 'm1',
      effort: 'high',
      reason: '理由',
      instruction: undefined,
    } as never);
    expect(rejected.ok).toBe(false);
    expect(rejected.message).toContain('範囲外');

    const added = await h.controller.proposePlan(started.runId, {
      tasks: [
        ...planArgs('T1', 'T2').tasks.map((t, i) => ({
          ...t,
          existingIssueNumber: i === 0 ? 101 : 103,
        })),
        { ...planArgs('new1').tasks[0], existingIssueNumber: 104 },
      ],
    });
    expect(added.ok).toBe(false);
    expect(added.message).toContain('範囲外の既存のIssue');

    expect((await h.controller.setRoadmapScope(started.runId, [103])).ok).toBe(true);
    expect(listStagesAwaitingDecision(runOf(h, started.runId))).toEqual([
      { taskId: 'T2', stage: 'implement' },
    ]);
  });

  it('範囲外の子Issueは別のrunと重なってよく、範囲へ入れるときは拒む（Issue #2221）', async () => {
    const h = await setup();
    const children = [
      { issueNumber: 101, title: '子1', checked: false },
      { issueNumber: 103, title: '子3', checked: false },
    ];
    const first = await seedLegacyRoadmapRun(h.controller, { ...input, children, scope: [101] });
    const second = await seedLegacyRoadmapRun(h.controller, {
      ...input,
      roadmapIssueNumber: 200,
      children,
      scope: [103],
    });
    if (!first.ok || !second.ok) {
      throw new Error('開始できなかった');
    }

    const widened = await h.controller.setRoadmapScope(first.runId, [101, 103]);
    expect(widened.ok).toBe(false);
    expect(runOf(h, first.runId).roadmap?.scope).toEqual([101]);
  });

  it('goalを渡さなければrunにgoalを置かず、渡せば記録する（Issue #2193）', async () => {
    const h = await setup();
    const plain = await h.controller.startRoadmapRun(input);
    if (!plain.ok) {
      throw new Error('開始できなかった');
    }
    expect(runOf(h, plain.runId).goal).toBeUndefined();

    const goal = { objective: '目的', completionCriteria: '条件', source: 'start' as const };
    const withGoal = await h.controller.startRoadmapRun({
      ...input,
      roadmapIssueNumber: 101,
      goal,
    });
    if (!withGoal.ok) {
      throw new Error('開始できなかった');
    }
    expect(runOf(h, withGoal.runId).goal).toEqual(goal);
  });

  it('setGoalは理由と前のgoalを記録する（Issue #2193）', async () => {
    const h = await setup([makeRun([])]);
    const goal = { objective: '目的', completionCriteria: '条件', source: 'orchestrator' as const };

    expect((await h.controller.setGoal('missing', goal, '理由')).ok).toBe(false);
    expect((await h.controller.setGoal(RUN_ID, goal, '観測できる条件にした')).ok).toBe(true);
    expect(runOf(h).goal).toEqual(goal);
    expect(runOf(h).goalRevisions).toEqual([
      { reason: '観測できる条件にした', at: expect.any(String) as string },
    ]);
  });

  it('並列上限が範囲外なら始めない', async () => {
    const h = await setup();

    const outcome = await h.controller.startRoadmapRun({ ...input, maxParallel: 0 });

    expect(outcome.ok).toBe(false);
    expect(h.store.list()).toHaveLength(0);
  });

  it('ポートがあれば読み直せない理由を返す', async () => {
    const roadmap = {
      read: vi.fn().mockResolvedValue({ kind: 'failed', message: '取得できない' }),
      edit: vi.fn(),
      writePlan: vi.fn(),
    };
    const h = await setup([], { roadmap });
    const started = await h.controller.startRoadmapRun(input);
    if (!started.ok) {
      throw new Error('開始できなかった');
    }

    const result = await h.controller.syncRoadmap(started.runId);

    expect(result.ok).toBe(false);
    expect(result.message).toContain('取得できない');
  });
});

describe('最適化の仕様と人だけの承認・関門（Issue #2106）', () => {
  const SPEC = {
    setupCommand: 'npm ci',
    metricSource: 'file',
    metricCommand: 'node bench/run.js',
    metricFile: 'bench/out.json',
    direction: 'minimize',
    minImprovement: { kind: 'percent', value: 2 },
    significanceLevel: 0.05,
    correctnessCommand: 'npm test',
    allowedPaths: ['src/hot'],
    budget: { maxTrials: 20, maxMinutes: 120 },
    measurementRuns: 7,
  };
  const withSpec = (optimization: unknown): { tasks: object[] } => ({
    tasks: [{ ...planArgs('a').tasks[0], optimization }],
  });
  const reflexOn = { planAutoApprove: () => ({ reflex: REFLEX, threshold: 0.8 }) };

  it('propose_planがoptimizationを受け取り、型に合わない値を理由付きで拒否する', async () => {
    const h = await setup([drafting()]);

    expect((await h.controller.proposePlan(RUN_ID, withSpec(SPEC))).ok).toBe(true);
    expect(getTask(runOf(h), 'T1')?.optimization).toMatchObject({
      metricCommand: 'node bench/run.js',
      allowedPaths: ['src/hot'],
    });
    const bad = [
      [{ ...SPEC, metricSource: 'regex' }, 'metricSource'],
      [{ ...SPEC, allowedPaths: [] }, 'allowedPaths'],
      [{ ...SPEC, allowedPaths: ['../x'] }, '..'],
      [{ ...SPEC, allowedPaths: ['.'] }, 'リポジトリ全体'],
      [{ ...SPEC, measurementRuns: 2 }, 'measurementRuns'],
      [{ ...SPEC, metricCommand: 'a\nb' }, '1行'],
      [{ ...SPEC, extra: 1 }, '未知のキー'],
      [{ ...SPEC, metricFile: undefined }, 'metricFile'],
      [{ ...SPEC, secondaryMetrics: 'x' }, 'secondaryMetrics'],
    ] as const;
    for (const [spec, word] of bad) {
      const result = await h.controller.proposePlan(RUN_ID, withSpec(spec));
      expect(result.ok).toBe(false);
      expect(result.message).toContain(word);
    }
  });

  it('Reflexが妥当としても自動承認せず、approve_planでも承認されない。人の承認だけが通る', async () => {
    reviewPlan.mockResolvedValue({ kind: 'approved', summary: '妥当' });
    for (const mode of ['human', 'orchestrator'] as const) {
      const h = await setup([drafting()], {
        ...reflexOn,
        planApprovalMode: () => mode,
        planReview: () => ({ reflex: REFLEX, threshold: 0.8 }),
      });
      const proposed = await h.controller.proposePlan(RUN_ID, withSpec(SPEC));
      expect(proposed.message).not.toContain('自動承認した');
      expect(runOf(h).planStatus).toBe('awaitingApproval');

      const byTool = await h.controller.approvePlanByReview(RUN_ID, 'x'.repeat(40));
      expect(byTool).toMatchObject({ decided: { ok: false } });
      const direct = await h.controller.approvePlan(RUN_ID);
      expect(direct.ok).toBe(false);
      expect(direct.message).toContain('最適化の仕様');
      expect(runOf(h).planStatus).toBe('awaitingApproval');

      const human = await h.controller.approvePlan(RUN_ID, undefined, 'human');
      expect(human.ok).toBe(true);
      expect(runOf(h).planStatus).toBe('approved');
    }
  });

  it('optimizationの無い計画は従来どおりapprove_planで承認される', async () => {
    const h = await setup([drafting()]);
    await h.controller.proposePlan(RUN_ID, planArgs('a'));

    expect((await h.controller.approvePlan(RUN_ID)).ok).toBe(true);
  });

  it('optimizationを変えても外しても承認が外れ、外した後も人の承認が要る', async () => {
    const h = await setup([drafting()]);
    await h.controller.proposePlan(RUN_ID, withSpec(SPEC));
    await h.controller.approvePlan(RUN_ID, undefined, 'human');
    // 同じ内容の出し直しは承認済みのまま
    await h.controller.proposePlan(RUN_ID, { tasks: [{ ...withSpec(SPEC).tasks[0], id: 'T1' }] });
    expect(getTask(runOf(h), 'T1')?.planApproved).toBe(true);

    await h.controller.proposePlan(RUN_ID, {
      tasks: [{ ...withSpec({ ...SPEC, measurementRuns: 9 }).tasks[0], id: 'T1' }],
    });
    expect(getTask(runOf(h), 'T1')?.planApproved).toBeUndefined();
    expect(runOf(h).planStatus).toBe('awaitingApproval');
    await h.controller.approvePlan(RUN_ID, undefined, 'human');

    await h.controller.proposePlan(RUN_ID, { tasks: [{ ...planArgs('a').tasks[0], id: 'T1' }] });
    const removed = getTask(runOf(h), 'T1');
    expect(removed?.planApproved).toBeUndefined();
    expect(removed?.optimization).toBeUndefined();
    expect(removed?.hadOptimization).toBe(true);
    expect((await h.controller.approvePlan(RUN_ID)).ok).toBe(false);
    expect((await h.controller.approvePlan(RUN_ID, undefined, 'human')).ok).toBe(true);
  });

  describe('最適化の関門', () => {
    const optRun = (): TaskRun =>
      makeRun([haltedTask('T1', { optimization: SPEC as unknown as OptimizationSpec })]);
    const opened = (reason: OptimizeGateReason = 'preMergeFailed'): TaskRun =>
      openOptimizeGate(optRun(), 'T1', { gateId: 'g1', reason, detail: '悪化' }, FIXTURE_NOW);

    it('awaitingUserで開き、仕様の無いタスクには開かない', () => {
      const gate = findStageGate(opened(), 'T1', 'g1');
      expect(gate).toMatchObject({ kind: 'optimization', status: 'awaitingUser' });
      const plain = makeRun([haltedTask('T1')]);
      expect(
        openOptimizeGate(
          plain,
          'T1',
          { gateId: 'g1', reason: 'baselineFailed', detail: '' },
          FIXTURE_NOW,
        ),
      ).toBe(plain);
    });

    it('Reflexとオーケストレーターは決着させられず、人はproceed・sendBack・closeだけ選べる', () => {
      const run = opened();
      const by = (choice: StageGateChoice, who: 'reflex' | 'orchestrator' | 'user', extra = {}) =>
        resolveStageGate(run, 'T1', 'g1', { choice, by: who, ...extra }, FIXTURE_NOW);
      expect(by('proceed', 'reflex')).toBe(run);
      expect(by('proceed', 'orchestrator')).toBe(run);
      expect(by('proceed', 'orchestrator', { reflexApproved: true })).toBe(run);
      expect(by('retry', 'user')).toBe(run);
      expect(by('close', 'user')).toBe(run);
      expect(findStageGate(by('proceed', 'user'), 'T1', 'g1')?.resolution).toMatchObject({
        choice: 'proceed',
        by: 'user',
      });
      expect(findStageGate(by('sendBack', 'user'), 'T1', 'g1')?.status).toBe('resolved');
      const closed = by('close', 'user', { closeReason: '不要' });
      expect(getTask(closed, 'T1')?.closedWithoutMerge).toMatchObject({ by: 'user' });
    });

    it('基準値の計測失敗ではsendBackを選べない', () => {
      const run = opened('baselineFailed');
      expect(
        resolveStageGate(run, 'T1', 'g1', { choice: 'sendBack', by: 'user' }, FIXTURE_NOW),
      ).toBe(run);
      const proceeded = resolveStageGate(
        run,
        'T1',
        'g1',
        { choice: 'proceed', by: 'user' },
        FIXTURE_NOW,
      );
      expect(findStageGate(proceeded, 'T1', 'g1')?.status).toBe('resolved');
    });

    it('resolve_gateの経路（by: orchestrator）は理由付きで失敗する。Kanbanからのuserは通る', async () => {
      const h = await setup([opened()]);

      expect(h.controller.findOpenGateForUser(RUN_ID, 'T1', 'g1')?.humanOnly).toBe(true);
      const byOrchestrator = await h.controller.resolveGate(
        RUN_ID,
        'T1',
        'g1',
        'proceed',
        'orchestrator',
        { summary: 'ok' },
      );
      expect(byOrchestrator.ok).toBe(false);
      expect(byOrchestrator.message).toContain('人だけ');
      expect(findStageGate(runOf(h), 'T1', 'g1')?.status).toBe('awaitingUser');
      const review = await h.controller.resolveGateByReview(
        RUN_ID,
        'T1',
        'g1',
        'proceed',
        undefined,
      );
      expect(review).toEqual({ needsUser: { summary: undefined } });
      expect(reviewGate).not.toHaveBeenCalled();

      const byUser = await h.controller.resolveGate(RUN_ID, 'T1', 'g1', 'proceed');
      expect(byUser.ok).toBe(true);
    });
  });
});

describe('終了レビューからの再計画（Issue #2194）', () => {
  const finished = (reopens: number, sentAt = FIXTURE_NOW.toISOString()): TaskRun => ({
    ...makeRun([makeTask('T1', 'mergeCleanup', 'done')]),
    finishedAt: FIXTURE_NOW.toISOString(),
    endReview: { finishedAt: FIXTURE_NOW.toISOString(), sentAt, reopens },
  });
  const config = { enabled: true, replanWindowSeconds: 600, maxReopens: 2 };

  it('受付時間内のpropose_planでrunが再開し、足したタスクが承認待ちの計画に入る', async () => {
    const h = await setup([finished(0)], { endReview: () => config });
    const result = await h.controller.proposePlan(RUN_ID, planArgs('new1'));
    expect(result.ok).toBe(true);
    expect(result.message).toContain('終わったrunを再開した');
    const run = runOf(h);
    expect(run.finishedAt).toBeUndefined();
    expect(run.reopenedAt).toBeUndefined();
    expect(run.planStatus).toBe('awaitingApproval');
    expect(run.taskOrder).toContain('T2');
    expect(run.endReview?.reopens).toBe(1);
  });

  it('設定がOFF・受付時間切れ・再開の上限では断り、runは終わったまま', async () => {
    const cases: [TaskRun, typeof config | undefined, string][] = [
      [finished(0), undefined, 'このrunは終わっている'],
      [finished(0, new Date(FIXTURE_NOW.getTime() - 601_000).toISOString()), config, '受付時間'],
      [finished(2), config, '上限の2回'],
    ];
    for (const [run, cfg, expected] of cases) {
      const h = await setup([run], cfg === undefined ? {} : { endReview: () => cfg });
      const result = await h.controller.proposePlan(RUN_ID, planArgs('new1'));
      expect(result.ok).toBe(false);
      expect(result.message).toContain(expected);
      expect(runOf(h).finishedAt).toBe(FIXTURE_NOW.toISOString());
      expect(runOf(h).taskOrder).toEqual(['T1']);
    }
  });

  it('同じロードマップIssueを扱う終わっていない別のrunがあれば断る', async () => {
    const roadmap = { issueNumber: 7 } as NonNullable<TaskRun['roadmap']>;
    const other = { ...drafting(), runId: 'run-2', roadmap };
    const h = await setup([{ ...finished(0), roadmap }, other], { endReview: () => config });
    const result = await h.controller.proposePlan(RUN_ID, planArgs('new1'));
    expect(result.ok).toBe(false);
    expect(result.message).toContain('同じロードマップIssue');
    expect(runOf(h).finishedAt).toBe(FIXTURE_NOW.toISOString());
  });
});

describe('着手条件を読む間にウィンドウを閉じた人の操作（Issue #2235）', () => {
  const waiting = makeTask('T1', 'issuePlan', 'notStarted', { existingIssueNumber: 101 });
  const operations: {
    name: string;
    run: TaskRun;
    operate: (controller: TaskRunController) => Promise<{ ok: boolean }>;
  }[] = [
    {
      name: '一時停止を解く',
      run: { ...makeRun([waiting]), haltedByUser: true },
      operate: (c) => c.setHalted(RUN_ID, false),
    },
    {
      name: '中断したrunの再開',
      run: { ...makeRun([waiting]), haltedByUser: true, suspendedAt: FIXTURE_NOW.toISOString() },
      operate: (c) => c.resumeRun(RUN_ID),
    },
    {
      name: '計画の承認',
      run: { ...makeRun([waiting]), planStatus: 'awaitingApproval' },
      operate: (c) => c.approvePlan(RUN_ID, undefined, 'human'),
    },
    {
      // 人の「開始」（`startRoadmapRun`）が初期計画を置くのと同じ受け付けの経路
      name: '計画の受け付け',
      run: drafting(),
      operate: (c) =>
        c.proposePlan(RUN_ID, {
          tasks: planArgs('a').tasks.map((t) => ({ ...t, existingIssueNumber: 101 })),
        }),
    },
  ];

  it.each(operations)('$nameは失敗し、関門も操作も保存しない', async ({ run, operate }) => {
    let sleeping: () => void = () => undefined;
    const retrying = new Promise<void>((resolve) => (sleeping = resolve));
    const h = await setup([run], {
      readIssue: () => Promise.resolve({ kind: 'failed', message: '一時的な失敗' }),
      startConditionReadRetry: {
        // 試し直しの待ちは、ウィンドウを閉じるまで戻らない
        sleep: (_ms, signal) =>
          new Promise<void>((resolve) => {
            signal?.addEventListener('abort', () => resolve(), { once: true });
            sleeping();
          }),
      },
    });
    const before = runOf(h);

    const operating = operate(h.controller);
    await retrying;
    h.controller.dispose();

    expect((await operating).ok).toBe(false);
    expect(runOf(h)).toEqual(before);
    expect(h.logs.some((l) => l.includes('操作を保存しなかった'))).toBe(true);
  });
});
