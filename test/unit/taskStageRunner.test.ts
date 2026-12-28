import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatState } from '../../src/appserver/chatState';
import type { LoopPlan, LoopStopReason } from '../../src/loop/loopController';
import type { AnswererQuestion, AnswererVerdict } from '../../src/reflex/answererJudge';
import type { RoadmapAskOutcome } from '../../src/orchestrator/roadmapQuestionMcp';
import { ROADMAP_ASK_ORCHESTRATOR_TOOL } from '../../src/orchestrator/roadmapQuestionMcp';
import { applyReloadAutoResume, RELOAD_HALT_REASON } from '../../src/orchestrator/taskRunReload';
import { SessionRecordMissingError } from '../../src/orchestrator/taskSession';
import { TaskRunMergeKeys } from '../../src/orchestrator/taskRunMergeKey';
import {
  completeMergedTask,
  currentStage,
  haltStage,
  isTaskRunActive,
  markStageReloadResuming,
  setTaskRunHaltedByUser,
  type OrchestratedTask,
  type StageDecision,
  type TaskRun,
  type TaskRunEngine,
  type TaskStage,
  resetStageForRetry,
} from '../../src/orchestrator/taskRunState';
import type {
  ApprovalHandler,
  LockedTabAction,
  TaskHandoffRequest,
  TaskSession,
  TaskSessionInput,
} from '../../src/orchestrator/taskSession';
import { MAX_REVIEW_ROUNDS } from '../../src/orchestrator/taskRunGates';
import { REPORT_STAGE_RESULT_TOOL } from '../../src/orchestrator/taskStagePrompts';
import { REPORT_STAGE_RESULT_DEFINITION } from '../../src/orchestrator/taskStageReportMcp';
import {
  ISSUE_COMMENT_READ_TIMEOUT_MS,
  TaskStageRunner,
  type TaskStageRunnerDeps,
} from '../../src/orchestrator/taskStageRunner';
import type { FetchIssueOptions } from '../../src/orchestrator/forge';
import type { IssueReader } from '../../src/orchestrator/taskRunRoadmapForge';
import { approveMergeRetention } from '../../src/orchestrator/taskMergeRetention';
import type { MergeEvidence, MergeRepository } from '../../src/orchestrator/taskMergeEvidence';
import { resolveStageGate } from '../../src/orchestrator/taskRunGates';
import type { FiledIssue } from '../../src/orchestrator/taskStageIssueCreate';
import {
  FIXTURE_NOW,
  makeRun,
  makeTask,
  resolvedRetryGate,
  runningTask,
} from '../helpers/taskRunFixture';

/**
 * `TaskStageRunner`の工程の実行・状態遷移・エラー処理（Issue #1854）。依存（`TaskStageRunnerDeps`）は
 * すべてモックにし、状態の保存先はメモリ上のストアにする。工程セッションは`FakeSession`で、
 * ループの開始・状態の通知・終了を試験側から起こす。判定（関門・質問の振り分け）は
 * `taskStageRunnerJudge.test.ts`が担うため、ここでは判定の口を渡さない既定の経路だけを通す。
 */

// ---------------------------------------------------------------------------
// 部品
// ---------------------------------------------------------------------------

const MAX_ITERATIONS = 7;

const DECISION: StageDecision = {
  model: 'opus',
  effort: '',
  reason: '理由',
  instruction: undefined,
  recommended: undefined,
  decidedAt: FIXTURE_NOW.toISOString(),
};

/** 設定を受け付け、空きを待っている工程（`pendingDecision`あり）を現在の工程に持つタスク。 */
function queuedTask(
  taskId: string,
  stage: TaskStage,
  overrides: Partial<OrchestratedTask> = {},
): OrchestratedTask {
  const base = makeTask(taskId, stage, 'notStarted', overrides);
  return {
    ...base,
    stages: { ...base.stages, [stage]: { ...base.stages[stage], pendingDecision: DECISION } },
  };
}

/** worktree・ブランチ・PRを持つタスクの上書き。 */
const WORKTREE_TASK: Partial<OrchestratedTask> = {
  worktreePath: '/tmp/ws/.worktrees/T1',
  branch: 'feat/1/x',
  pullRequest: { number: 5, url: 'https://example.com/pull/5' },
  issueNumber: 1,
};

class FakeSession {
  readonly plans: LoopPlan[] = [];
  readonly stateListeners: ((state: ChatState) => void)[] = [];
  readonly finishedListeners: ((reason: LoopStopReason, state: ChatState) => void)[] = [];
  readonly lockedListeners: ((action: LockedTabAction) => void)[] = [];
  transform: ((text: string) => string) | undefined;
  approval: ApprovalHandler | undefined;
  reflex: boolean | undefined;
  process: { pid: number; shared: boolean } | undefined;
  releaseForPause: (() => Promise<{ memoryFreed: boolean }>) | undefined;
  haltProcess:
    ((options: { graceMs: number }) => Promise<{ forced: boolean } | undefined>) | undefined;

  runLoop = vi.fn((plan: LoopPlan) => {
    this.plans.push(plan);
  });
  pauseLoop = vi.fn();
  resumeLoop = vi.fn();
  stopLoop = vi.fn(() => true);
  interrupt = vi.fn(async () => undefined);
  open = vi.fn();
  reveal = vi.fn();
  dispose = vi.fn();
  note = vi.fn();
  setApprovalHandler = vi.fn((handler: ApprovalHandler) => {
    this.approval = handler;
  });
  setMcpElicitationHandler = vi.fn();
  setPromptTransform = vi.fn((fn: (text: string) => string) => {
    this.transform = fn;
  });
  onStateChanged = vi.fn((listener: (state: ChatState) => void) => {
    this.stateListeners.push(listener);
  });
  onFinished = vi.fn((listener: (reason: LoopStopReason, state: ChatState) => void) => {
    this.finishedListeners.push(listener);
  });
  onLockedAction = vi.fn((listener: (action: LockedTabAction) => void) => {
    this.lockedListeners.push(listener);
  });

  constructor(readonly sessionId: string) {}

  reflexEnabled(): boolean | undefined {
    return this.reflex;
  }

  processInfo(): { pid: number; shared: boolean } | undefined {
    return this.process;
  }

  emitState(busy: boolean, itemIds: readonly string[] = []): void {
    const items = itemIds.map((id) => ({ id }));
    this.stateListeners.forEach((l) => l({ busy, items } as unknown as ChatState));
  }

  emitFinished(reason: LoopStopReason): void {
    this.finishedListeners.forEach((l) => l(reason, {} as ChatState));
  }

  emitLocked(action: LockedTabAction): void {
    this.lockedListeners.forEach((l) => l(action));
  }

  asSession(): TaskSession {
    return this as unknown as TaskSession;
  }
}

type ToolCall = (name: string, rawArgs: unknown) => Promise<RoadmapAskOutcome>;

interface Channel {
  connectionId: string;
  call: ToolCall;
  token: string;
}

interface HarnessOptions {
  deps?: Partial<TaskStageRunnerDeps>;
  /** セッションを作った直後（`openTaskSession`が解決する前）に呼ぶ。 */
  sessionSetup?: (session: FakeSession, index: number) => void;
}

const OK_GIT = { code: 0, stdout: '', stderr: '' };

/** `build`が作ったrunner。assertが落ちてもafterEachでdisposeする。 */
const runners: TaskStageRunner[] = [];

function build(initial: readonly TaskRun[], options: HarnessOptions = {}) {
  const runs = new Map(initial.map((r) => [r.runId, r]));
  const store = {
    find: (runId: string) => runs.get(runId),
    update: async (runId: string, fn: (run: TaskRun | undefined) => TaskRun) => {
      const next = fn(runs.get(runId));
      runs.set(runId, next);
      return next;
    },
    list: () => [...runs.values()],
    listActive: (root: string) =>
      [...runs.values()].filter((r) => r.workspaceRoot === root && isTaskRunActive(r)),
    listInFolder: (root: string) => [...runs.values()].filter((r) => r.workspaceRoot === root),
  };
  const sessions: FakeSession[] = [];
  const ctl: { openError: Error | undefined } = { openError: undefined };
  const openImpl = async (_input: TaskSessionInput): Promise<TaskSession> => {
    if (ctl.openError !== undefined) {
      throw ctl.openError;
    }
    const session = new FakeSession(`sess-${String(sessions.length + 1)}`);
    sessions.push(session);
    options.sessionSetup?.(session, sessions.length - 1);
    return session.asSession();
  };
  const openClaude = vi.fn(openImpl);
  const openCodex = vi.fn(openImpl);
  const channels: Channel[] = [];
  const mcpServer = {
    registerTools: vi.fn(
      async (connectionId: string, _tools: unknown, call: ToolCall, _usageLabel?: unknown) => {
        const token = `tok-${String(channels.length + 1)}`;
        channels.push({ connectionId, call, token });
        return { url: `http://mcp.local/${token}`, token };
      },
    ),
    unregister: vi.fn(),
  };
  const git = { run: vi.fn(async (_args: readonly string[], _cwd: string) => OK_GIT) };
  const fs = { pathExists: vi.fn(async (_path: string) => true) };
  const worktreeQueue = {
    create: vi.fn(async (_request: unknown, _git: unknown, _fs: unknown) => ({
      ok: true as const,
      cwd: '/tmp/ws/.worktrees/T1',
      branch: 'feat/1/x',
    })),
    remove: vi.fn(async (..._args: unknown[]) => ({ ok: true as const })),
  };
  const observation = {
    fetchIssueTitle: vi.fn(async (_root: string, _n: number): Promise<string | undefined> => '題'),
    fetchIssueState: vi.fn(async () => 'open'),
    fetchMergeEvidence: vi.fn(async (): Promise<MergeEvidence> => ({
      ok: true,
      repository: { forge: 'github', host: 'github.com', path: 'owner/repo' },
    })),
    findPullRequest: vi.fn(async () => undefined),
    fetchPullRequestState: vi.fn(async () => 'open'),
    remoteBranchHead: vi.fn(async (): Promise<string | null | undefined> => 'sha1'),
    localHead: vi.fn(async (): Promise<string | undefined> => 'sha1'),
  };
  const issueFiling = {
    resolveRepository: vi.fn(async (_root: string): Promise<MergeRepository | undefined> => ({
      forge: 'github',
      host: 'github.com',
      path: 'owner/repo',
    })),
    listIssuesSince: vi.fn(
      async (
        _root: string,
        _repo: MergeRepository,
        _since: Date,
      ): Promise<FiledIssue[] | undefined> => [],
    ),
    currentUser: vi.fn(async (): Promise<string | undefined> => 'me'),
    createIssue: vi.fn(
      async (
        _root: string,
        _repo: MergeRepository,
        _issue: { title: string; body: string },
      ): Promise<{ ok: true; issueNumber: number } | { ok: false; message: string }> => ({
        ok: true,
        issueNumber: 5,
      }),
    ),
    wait: vi.fn(async (_ms: number): Promise<void> => undefined),
  };
  const warnings: string[] = [];
  const onWarning = vi.fn((_runId: string, _taskId: string, message: string) => {
    warnings.push(message);
  });
  const onRunChanged = vi.fn();
  const onTaskMerged = vi.fn();
  let idCounter = 0;
  const deps = {
    hosts: { claude: { openTaskSession: openClaude }, codex: { openTaskSession: openCodex } },
    store,
    mergeKeys: new TaskRunMergeKeys(),
    worktreeQueue,
    git,
    fs,
    observation,
    issueFiling,
    resolveBaseCommit: vi.fn(async (_repoRoot: string): Promise<string | undefined> => 'abc1234'),
    sessionConfig: () => ({
      config: { model: 'default-model', effort: 'default-effort', approvalMode: 'auto' },
      sandbox: 'sandbox-x',
    }),
    autoApprove: () => true,
    maxIterations: MAX_ITERATIONS,
    mcpServer,
    onRunChanged,
    onWarning,
    onTaskMerged,
    now: () => FIXTURE_NOW,
    newId: () => {
      idCounter += 1;
      return `id-${String(idCounter)}`;
    },
    ...options.deps,
  } as unknown as TaskStageRunnerDeps;
  const runner = new TaskStageRunner(deps);
  runners.push(runner);
  const run = (runId = 'run-1'): TaskRun => {
    const found = runs.get(runId);
    if (found === undefined) {
      throw new Error(`runが無い: ${runId}`);
    }
    return found;
  };
  return {
    runner,
    deps,
    runs,
    store,
    sessions,
    ctl,
    openClaude,
    openCodex,
    channels,
    mcpServer,
    git,
    fs,
    worktreeQueue,
    observation,
    issueFiling,
    warnings,
    onRunChanged,
    onTaskMerged,
    run,
    task: (taskId = 'T1'): OrchestratedTask => {
      const task = run().tasks[taskId];
      if (task === undefined) {
        throw new Error(`タスクが無い: ${taskId}`);
      }
      return task;
    },
    session: (index = 0): FakeSession => {
      const session = sessions[index];
      if (session === undefined) {
        throw new Error(`セッションが無い: ${String(index)}`);
      }
      return session;
    },
  };
}

type Harness = ReturnType<typeof build>;

/** 非公開メソッドを呼ぶための型。 */
interface RunnerInternals {
  judgeMergeCommand(entry: unknown, command: string): Promise<boolean>;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function refArgs(t: Harness, taskId = 'T1'): Record<string, unknown> {
  const task = t.task(taskId);
  return {
    taskId,
    executionId: task.executionId,
    stage: currentStage(task),
    attemptId: task.currentAttemptId,
  };
}

function lastChannel(t: Harness, index = -1): Channel {
  const channel = t.channels.at(index);
  if (channel === undefined) {
    throw new Error('MCPの接続が無い');
  }
  return channel;
}

function callTool(
  t: Harness,
  name: string,
  args: Record<string, unknown>,
  channelIndex = -1,
): Promise<RoadmapAskOutcome> {
  return lastChannel(t, channelIndex).call(name, args);
}

const ISSUE_BODY = '## 受入基準\n- 動くこと';

function reportDone(
  t: Harness,
  extra: Record<string, unknown> = {},
  channelIndex = -1,
): Promise<RoadmapAskOutcome> {
  return callTool(
    t,
    REPORT_STAGE_RESULT_TOOL,
    {
      ...refArgs(t),
      outcome: 'done',
      summary: '要約',
      issueTitle: '題',
      issueBody: ISSUE_BODY,
      ...extra,
    },
    channelIndex,
  );
}

const ASK = { question: 'どちらにするか', reason: '迷った', blocking: true, options: ['A', 'B'] };

function ask(t: Harness, extra: Record<string, unknown> = {}): Promise<RoadmapAskOutcome> {
  return callTool(t, ROADMAP_ASK_ORCHESTRATOR_TOOL.name, { ...ASK, ...extra });
}

/** 「Issue計画」の工程を1つ始めた状態。 */
async function startedHarness(options: HarnessOptions = {}): Promise<Harness> {
  const t = build([makeRun([queuedTask('T1', 'issuePlan')])], options);
  await t.runner.pump('run-1');
  return t;
}

afterEach(() => {
  runners.splice(0).forEach((r) => r.dispose());
  vi.restoreAllMocks();
});

async function started(options: HarnessOptions = {}): Promise<Harness> {
  const t = await startedHarness(options);
  return t;
}

// ---------------------------------------------------------------------------
// 工程の開始（pump）
// ---------------------------------------------------------------------------

describe('TaskStageRunner.pump 工程の開始', () => {
  it('設定を受け付けた工程のセッションを開き、実行回とセッションを記録してループを始める', async () => {
    const t = await started();
    expect(t.openClaude).toHaveBeenCalledTimes(1);
    expect(t.openClaude.mock.calls[0]?.[0]).toMatchObject({
      role: 'task',
      taskId: 'T1',
      cwd: '/tmp/ws',
      cliSandbox: 'read-only',
      sandbox: 'sandbox-x',
      inputLock: true,
      lowPriority: false,
      // Orchestratorが決めたModelは上書きし、空のEffortは既定値のまま
      config: { model: 'opus', effort: 'default-effort', approvalMode: 'auto' },
    });
    const record = t.task().stages.issuePlan;
    expect(record.status).toBe('running');
    expect(record.pendingDecision).toBeUndefined();
    expect(record.attempts).toHaveLength(1);
    expect(record.attempts[0]).toMatchObject({ kind: 'initial', sessionRef: 'sess-1' });
    expect(t.task().currentAttemptId).toBe(record.attempts[0]?.attemptId);
    expect(t.session().open).toHaveBeenCalledWith({ preserveFocus: true, viewColumn: 2 });
    const plan = t.session().plans[0];
    expect(plan).toMatchObject({ maxIterations: MAX_ITERATIONS, backgroundWaitLimitMs: 1_800_000 });
    expect(plan?.continuePrompt.startsWith('続けて。')).toBe(true);
    expect(t.onRunChanged).toHaveBeenCalled();
    // ツール利用の計測の見出しに工程名とtaskIdを渡す（Issue #2188）
    expect(t.mcpServer.registerTools.mock.calls[0]?.[3]).toEqual({
      runId: 'run-1',
      connection: 'stage-issuePlan:T1',
    });
  });

  it('runにprofileIdがあれば工程セッションの入力へ載せ、引き継ぎ先にも引き継ぐ（Issue #2427）', async () => {
    const run = { ...makeRun([queuedTask('T1', 'issuePlan')]), profileId: 'p1' };
    const t = build([run]);
    await t.runner.pump('run-1');
    expect(t.openClaude.mock.calls[0]?.[0]).toMatchObject({ claudeProfileId: 'p1' });
    expect(await delegateOf(t)(HANDOFF)).toBe(true);
    expect(t.openClaude.mock.calls[1]?.[0]).toMatchObject({ claudeProfileId: 'p1' });
    t.runner.dispose();
  });

  it('profileIdが無いrunや、Codexのrunでは入力へ載せない（Issue #2427）', async () => {
    const plain = build([makeRun([queuedTask('T1', 'issuePlan')])]);
    await plain.runner.pump('run-1');
    expect(plain.openClaude.mock.calls[0]?.[0]).not.toHaveProperty('claudeProfileId');
    plain.runner.dispose();

    const codex = build([
      {
        ...makeRun([queuedTask('T1', 'issuePlan')]),
        engine: 'codex' as TaskRunEngine,
        profileId: 'p1',
      },
    ]);
    await codex.runner.pump('run-1');
    expect(codex.openCodex.mock.calls[0]?.[0]).not.toHaveProperty('claudeProfileId');
    codex.runner.dispose();
  });

  it('同じ工程の過去の失敗があれば、開始時のプロンプトへ前回までの失敗として載せる', async () => {
    const prior = {
      ...resolvedRetryGate('old1', 'issuePlan', 'reflex'),
      detail: '型エラーで落ちた',
    };
    const t = build([makeRun([queuedTask('T1', 'issuePlan', { gates: [prior] })])]);
    await t.runner.pump('run-1');
    const prompt = t.session().plans[0]?.initialPrompt ?? '';
    expect(prompt).toContain('前回までの失敗');
    expect(prompt).toContain('型エラーで落ちた');
  });

  it('同じタスクの工程を二重に始めない', async () => {
    const t = await started();
    await t.runner.pump('run-1');
    expect(t.openClaude).toHaveBeenCalledTimes(1);
  });

  it('runのエンジンに合うホストでセッションを開く', async () => {
    const run = { ...makeRun([queuedTask('T1', 'issuePlan')]), engine: 'codex' as TaskRunEngine };
    const t = build([run]);
    await t.runner.pump('run-1');
    expect(t.openCodex).toHaveBeenCalledTimes(1);
    expect(t.openClaude).not.toHaveBeenCalled();
    t.runner.dispose();
  });

  it('工程セッションのツール承認・MCPの確認・プロンプト変換・終了の口を取り付ける', async () => {
    const t = await started();
    const s = t.session();
    expect(s.setApprovalHandler).toHaveBeenCalledTimes(1);
    expect(s.setMcpElicitationHandler).toHaveBeenCalledTimes(1);
    expect(s.setPromptTransform).toHaveBeenCalledTimes(1);
    expect(s.onStateChanged).toHaveBeenCalledTimes(1);
    expect(s.onFinished).toHaveBeenCalledTimes(1);
    expect(s.onLockedAction).toHaveBeenCalledTimes(1);
    expect(t.channels).toHaveLength(1);
    expect(lastChannel(t).connectionId).toBe('task:run-1#T1:' + t.task().currentAttemptId);
  });

  it('承認ハンドラは質問ツールを拒否し、通常のコマンドは自動で許可する', async () => {
    const t = await started();
    const handler = t.session().approval;
    expect(await handler?.({ kind: 'askUserQuestion' } as never, {})).toMatchObject({
      kind: 'auto',
      decision: 'decline',
    });
    expect(await handler?.({ kind: 'command' } as never, { input: { command: 'ls' } })).toEqual({
      kind: 'auto',
      decision: 'accept',
    });
  });

  it('finishedAt・suspendedAtのあるrun、存在しないrunからは始めない', async () => {
    const finished = {
      ...makeRun([queuedTask('T1', 'issuePlan')]),
      finishedAt: '2026-09-30T01:00:00Z',
    };
    const suspended = {
      ...makeRun([queuedTask('T1', 'issuePlan')]),
      runId: 'run-2',
      suspendedAt: '2026-09-30T01:00:00Z',
    };
    const t = build([finished, suspended]);
    await t.runner.pump('run-1');
    await t.runner.pump('run-2');
    await t.runner.pump('none');
    expect(t.openClaude).not.toHaveBeenCalled();
  });

  it('disposeした後は始めない', async () => {
    const t = build([makeRun([queuedTask('T1', 'issuePlan')])]);
    t.runner.dispose();
    await t.runner.pump('run-1');
    expect(t.openClaude).not.toHaveBeenCalled();
  });

  it('別のウィンドウが専有権を持つrunは始めない', async () => {
    const canDrive = vi.fn(async () => false);
    const t = build([makeRun([queuedTask('T1', 'issuePlan')])], {
      deps: { drive: { canDrive, holds: () => true } },
    });
    await t.runner.pump('run-1');
    expect(canDrive).toHaveBeenCalledWith('run-1');
    expect(t.openClaude).not.toHaveBeenCalled();
  });

  it('ロックの中で専有権を失っていたら始めない', async () => {
    const t = build([makeRun([queuedTask('T1', 'issuePlan')])], {
      deps: { drive: { canDrive: async () => true, holds: () => false } },
    });
    await t.runner.pump('run-1');
    expect(t.openClaude).not.toHaveBeenCalled();
    expect(t.task().stages.issuePlan.status).toBe('notStarted');
  });

  it('資源の監視がholdなら何も始めない', async () => {
    const t = build([makeRun([queuedTask('T1', 'issuePlan')])], {
      deps: {
        startGate: {
          policy: () => 'hold',
          tryAcquireLivenessLane: vi.fn(() => true),
          releaseLivenessLane: vi.fn(),
        },
      },
    });
    await t.runner.pump('run-1');
    expect(t.openClaude).not.toHaveBeenCalled();
  });

  it('limit_to_1ならウィンドウ全体で1本までにする', async () => {
    const t = build([makeRun([queuedTask('T1', 'issuePlan'), queuedTask('T2', 'issuePlan')])], {
      deps: {
        startGate: {
          policy: () => 'limit_to_1',
          tryAcquireLivenessLane: vi.fn(() => true),
          releaseLivenessLane: vi.fn(),
        },
      },
    });
    await t.runner.pump('run-1');
    expect(t.openClaude).toHaveBeenCalledTimes(1);
    t.runner.dispose();
  });

  it('livenessなら例外の1本を低い優先度で始める', async () => {
    const gate = {
      policy: () => 'liveness' as const,
      tryAcquireLivenessLane: vi.fn(() => true),
      releaseLivenessLane: vi.fn(),
    };
    const t = build([makeRun([queuedTask('T1', 'issuePlan'), queuedTask('T2', 'issuePlan')])], {
      deps: { startGate: gate },
    });
    await t.runner.pump('run-1');
    expect(t.openClaude).toHaveBeenCalledTimes(1);
    expect(t.openClaude.mock.calls[0]?.[0].lowPriority).toBe(true);
    expect(gate.releaseLivenessLane).not.toHaveBeenCalled();
    // 動いている工程があるあいだは例外の枠を使わない
    await t.runner.pump('run-1');
    expect(t.openClaude).toHaveBeenCalledTimes(1);
    t.runner.dispose();
  });

  it('livenessの枠が取れなければ始めず、始められなかったら枠を返す', async () => {
    const gate = {
      policy: () => 'liveness' as const,
      tryAcquireLivenessLane: vi.fn(() => false),
      releaseLivenessLane: vi.fn(),
    };
    const t = build([makeRun([queuedTask('T1', 'issuePlan')])], { deps: { startGate: gate } });
    await t.runner.pump('run-1');
    expect(t.openClaude).not.toHaveBeenCalled();

    gate.tryAcquireLivenessLane.mockReturnValue(true);
    t.ctl.openError = new Error('起動不可');
    await t.runner.pump('run-1');
    expect(gate.releaseLivenessLane).toHaveBeenCalledTimes(1);
  });

  it('同じフォルダの並列上限を超えて始めない', async () => {
    const tasks = [queuedTask('T1', 'issuePlan'), queuedTask('T2', 'issuePlan')];
    const none = build([makeRun(tasks)], { deps: { maxParallelPerFolder: () => 0 } });
    await none.runner.pump('run-1');
    expect(none.openClaude).not.toHaveBeenCalled();

    const one = build([makeRun(tasks)], { deps: { maxParallelPerFolder: () => 1 } });
    await one.runner.pump('run-1');
    expect(one.openClaude).toHaveBeenCalledTimes(1);
    one.runner.dispose();
  });

  it('設定でlowPriorityが有効なら通常の工程も低い優先度で起動する', async () => {
    const t = build([makeRun([queuedTask('T1', 'issuePlan')])], {
      deps: { lowPriority: () => true },
    });
    await t.runner.pump('run-1');
    expect(t.openClaude.mock.calls[0]?.[0].lowPriority).toBe(true);
    t.runner.dispose();
  });

  it('pumpAllは動いているすべてのrunの工程を始める', async () => {
    const second = { ...makeRun([queuedTask('T1', 'issuePlan')]), runId: 'run-2' };
    const finished = {
      ...makeRun([queuedTask('T1', 'issuePlan')]),
      runId: 'run-3',
      finishedAt: '2026-09-30T01:00:00Z',
    };
    const t = build([makeRun([queuedTask('T1', 'issuePlan')]), second, finished]);
    await t.runner.pumpAll();
    expect(t.openClaude).toHaveBeenCalledTimes(2);
    t.runner.dispose();
  });

  it('工程が終わると、同じフォルダで空きを待っていた工程を始める', async () => {
    const t = build([makeRun([queuedTask('T1', 'issuePlan'), queuedTask('T2', 'issuePlan')])], {
      deps: { maxParallelPerFolder: () => 1 },
    });
    await t.runner.pump('run-1');
    expect(t.openClaude).toHaveBeenCalledTimes(1);
    await reportDone(t);
    t.session().emitState(false);
    await flush();
    expect(t.openClaude).toHaveBeenCalledTimes(2);
    expect(t.task('T2').stages.issuePlan.status).toBe('running');
  });

  it('動いている工程のプロセスを一覧にする', async () => {
    const t = await started({
      sessionSetup: (s) => {
        s.process = { pid: 4242, shared: true };
      },
    });
    expect(t.runner.listStageProcesses()).toEqual([
      { runId: 'run-1', taskId: 'T1', stage: 'issuePlan', pid: 4242, shared: true },
    ]);
  });

  it('タブを前面に出せるのは動いている工程だけ', async () => {
    const t = await started();
    expect(t.runner.revealStageSession('run-1', 'T1')).toBe(true);
    expect(t.session().reveal).toHaveBeenCalledTimes(1);
    expect(t.runner.revealStageSession('run-1', 'T9')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// worktree
// ---------------------------------------------------------------------------

describe('TaskStageRunner worktreeの用意', () => {
  it('「実装とPR作成」はworktreeを作って記録し、そこで書き込める設定で動かす', async () => {
    const t = build([makeRun([queuedTask('T1', 'implement', { issueNumber: 12 })])]);
    await t.runner.pump('run-1');
    expect(t.worktreeQueue.create).toHaveBeenCalledWith(
      expect.objectContaining({
        repoRoot: '/tmp/ws',
        runId: 'run-1',
        taskId: 'T1',
        headCommit: 'abc1234',
        branchNaming: { naming: 'conventional', type: 'feat', issue: 12 },
      }),
      t.deps.git,
      t.deps.fs,
    );
    expect(t.task()).toMatchObject({
      worktreePath: '/tmp/ws/.worktrees/T1',
      branch: 'feat/1/x',
    });
    expect(t.openClaude.mock.calls[0]?.[0]).toMatchObject({
      cwd: '/tmp/ws/.worktrees/T1',
      cliSandbox: 'workspace-write',
      issue: 12,
    });
  });

  it('記録済みのworktreeがあれば作らずに使う', async () => {
    const t = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])]);
    await t.runner.pump('run-1');
    expect(t.worktreeQueue.create).not.toHaveBeenCalled();
    expect(t.openClaude.mock.calls[0]?.[0].cwd).toBe('/tmp/ws/.worktrees/T1');
  });

  it.each([
    [
      '記録済みのworktreeが無くなっている',
      (t: Harness) => t.fs.pathExists.mockResolvedValue(false),
      'implement' as TaskStage,
      WORKTREE_TASK,
      'worktreeが見つかりません',
    ],
    [
      '分岐元のcommitを解決できない',
      (t: Harness) =>
        (t.deps.resolveBaseCommit as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
          undefined,
        ),
      'implement' as TaskStage,
      {},
      '分岐元のcommitを解決できませんでした',
    ],
    [
      'worktreeの作成に失敗する',
      (t: Harness) =>
        t.worktreeQueue.create.mockResolvedValue({
          ok: false,
          reason: 'gitError',
          message: 'boom',
        } as never),
      'implement' as TaskStage,
      {},
      'gitError',
    ],
    [
      '「実装とPR作成」以降でworktreeが記録されていない',
      () => undefined,
      'review' as TaskStage,
      {},
      'worktreeが記録されていません',
    ],
  ])('%sと、工程を止めて失敗の関門を開く', async (_label, arrange, stage, overrides, message) => {
    const t = build([makeRun([queuedTask('T1', stage, overrides)])]);
    arrange(t);
    await t.runner.pump('run-1');
    await flush();
    expect(t.openClaude).not.toHaveBeenCalled();
    expect(t.task().stages[stage].status).toBe('halted');
    expect(t.task().attention).toBe('failed');
    expect(t.task().failure).toContain(message);
    expect(t.task().gates?.[0]).toMatchObject({ kind: 'stageFailed', status: 'awaitingUser' });
    t.runner.dispose();
  });
});

describe('TaskStageRunner セッションを開けないとき', () => {
  it('MCPの登録を外し、工程を止めて失敗の関門を開く', async () => {
    const t = build([makeRun([queuedTask('T1', 'issuePlan')])]);
    t.ctl.openError = new Error('起動に失敗');
    await t.runner.pump('run-1');
    await flush();
    expect(t.mcpServer.unregister).toHaveBeenCalledWith('tok-1');
    expect(t.task().stages.issuePlan.status).toBe('halted');
    expect(t.task().failure).toContain('セッションを開けませんでした');
    expect(t.task().failure).toContain('起動に失敗');
    expect(t.task().gates?.[0]?.kind).toBe('stageFailed');
    // 再び始めない（止まっているため）
    t.ctl.openError = undefined;
    await t.runner.pump('run-1');
    expect(t.sessions).toHaveLength(0);
  });

  it('開く途中でdisposeされたら、開いたセッションを閉じて始めない', async () => {
    const t = build([makeRun([queuedTask('T1', 'issuePlan')])], {
      sessionSetup: () => t.runner.dispose(),
    });
    await t.runner.pump('run-1');
    expect(t.session().dispose).toHaveBeenCalledTimes(1);
    expect(t.session().runLoop).not.toHaveBeenCalled();
    expect(t.runner.revealStageSession('run-1', 'T1')).toBe(false);
  });

  it('開く途中に届いた報告・質問は準備中として拒否する', async () => {
    let early: Promise<RoadmapAskOutcome[]> | undefined;
    const t = build([makeRun([queuedTask('T1', 'issuePlan')])], {
      sessionSetup: () => {
        early = Promise.all([
          callTool(t, REPORT_STAGE_RESULT_TOOL, {
            ...refArgs(t),
            outcome: 'failed',
            summary: '早すぎる報告',
          }),
          ask(t),
        ]);
      },
    });
    await t.runner.pump('run-1');
    const [report, question] = (await early) ?? [];
    expect(report).toMatchObject({ isError: true });
    expect(report?.text).toContain('準備中');
    expect(question).toMatchObject({ isError: true });
    expect(question?.text).toContain('準備中');
  });
});

describe('TaskStageRunner mergeの鍵', () => {
  it('「mergeとcleanup」はmergeの鍵を持って動かし、失敗したら鍵を放す', async () => {
    const t = build([makeRun([queuedTask('T1', 'mergeCleanup', WORKTREE_TASK)])]);
    await t.runner.pump('run-1');
    expect(t.openClaude).toHaveBeenCalledTimes(1);
    expect((t.deps.mergeKeys as TaskRunMergeKeys).isBusy('/tmp/ws')).toBe(true);
    t.runner.dispose();

    const failing = build([makeRun([queuedTask('T1', 'mergeCleanup', WORKTREE_TASK)])]);
    failing.ctl.openError = new Error('起動不可');
    await failing.runner.pump('run-1');
    await flush();
    expect((failing.deps.mergeKeys as TaskRunMergeKeys).isBusy('/tmp/ws')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 報告（report_stage_result）
// ---------------------------------------------------------------------------

describe('TaskStageRunner 工程の報告', () => {
  it('完了の報告を観測で確かめて工程を確定し、ターンが終わったらセッションを閉じる', async () => {
    const t = await started();
    const outcome = await reportDone(t);
    expect(outcome).toMatchObject({ isError: false });
    expect(outcome.text).toContain('完了を受け付けました');
    expect(t.task().stages.issuePlan.status).toBe('done');
    expect(t.task().issueDraft).toEqual({
      title: '題',
      body: ISSUE_BODY,
      repository: { forge: 'github', host: 'github.com', path: 'owner/repo' },
    });
    expect(t.session().pauseLoop).toHaveBeenCalledTimes(1);
    // ターンの途中ではまだ閉じない
    t.session().emitState(true);
    await flush();
    expect(t.session().dispose).not.toHaveBeenCalled();
    t.session().emitState(false);
    await flush();
    expect(t.session().dispose).toHaveBeenCalledTimes(1);
    expect(t.mcpServer.unregister).toHaveBeenCalledWith('tok-1');
    expect(t.runner.revealStageSession('run-1', 'T1')).toBe(false);
  });

  it('失敗の報告は工程を止めて関門を開く', async () => {
    const t = await started();
    t.session().emitState(true, ['item-1', 'item-2']);
    const outcome = await callTool(t, REPORT_STAGE_RESULT_TOOL, {
      ...refArgs(t),
      outcome: 'failed',
      summary: 'テストが通らない',
    });
    expect(outcome).toMatchObject({ isError: false });
    expect(outcome.text).toContain('失敗の報告を受け付けました');
    await flush();
    expect(t.task().stages.issuePlan.status).toBe('halted');
    expect(t.task().attention).toBe('needsAction');
    expect(t.task().failure).toContain('テストが通らない');
    expect(t.task().gates?.[0]).toMatchObject({ kind: 'stageFailed', status: 'awaitingUser' });
    // 失敗を実行回に残し、止めた時点の会話の最後の項目を呼び出しとして指す（Issue #2413）
    expect(t.task().stages.issuePlan.attempts[0]?.failure).toMatchObject({
      reason: expect.stringContaining('テストが通らない') as unknown,
      callId: 'item-2',
    });
    t.session().emitState(false);
    await flush();
    expect(t.session().dispose).toHaveBeenCalledTimes(1);
  });

  it('完了条件を満たさない報告は理由を返して続けさせる', async () => {
    const t = await started();
    const outcome = await reportDone(t, { issueBody: '受入基準の節が無い本文' });
    expect(outcome).toMatchObject({ isError: true });
    expect(outcome.text).toContain('完了条件を満たしていません');
    expect(t.task().stages.issuePlan.status).toBe('running');
    expect(t.session().pauseLoop).not.toHaveBeenCalled();
  });

  it('観測が例外を投げても理由として返す', async () => {
    const run = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])]);
    await run.runner.pump('run-1');
    run.observation.findPullRequest.mockRejectedValue(new Error('forgeに届かない'));
    const outcome = await callTool(run, REPORT_STAGE_RESULT_TOOL, {
      ...refArgs(run),
      outcome: 'done',
      summary: '実装した',
      pullRequestNumber: 5,
      pullRequestUrl: 'https://example.com/pull/5',
    });
    expect(outcome).toMatchObject({ isError: true });
    expect(outcome.text).toContain('観測に失敗しました: forgeに届かない');
  });

  it('引数が不正な報告・担当の違う報告・未知のツールは拒否する', async () => {
    const t = await started();
    expect(await callTool(t, REPORT_STAGE_RESULT_TOOL, { outcome: 'done' })).toMatchObject({
      isError: true,
    });
    const mismatch = await callTool(t, REPORT_STAGE_RESULT_TOOL, {
      ...refArgs(t),
      attemptId: 'other',
      outcome: 'failed',
      summary: 's',
    });
    expect(mismatch.text).toContain('担当と異なる');
    expect(await callTool(t, 'unknown_tool', {})).toEqual({
      text: '未知のツールです: unknown_tool',
      isError: true,
    });
  });

  it('報告を受け付けた後の報告と、runが無くなった後の報告は受け付けない', async () => {
    const t = await started();
    await reportDone(t);
    // 完了済みで`currentAttemptId`が空のため、実行回の記録から取る
    const second = await callTool(t, REPORT_STAGE_RESULT_TOOL, {
      taskId: 'T1',
      executionId: 'exec-T1',
      attemptId: lastAttemptId(t),
      stage: 'issuePlan',
      outcome: 'failed',
      summary: 's',
    });
    expect(second.text).toContain('受け付けを終えています');

    const gone = await started();
    const goneAttemptId = lastAttemptId(gone);
    gone.runs.delete('run-1');
    const outcome = await callTool(gone, REPORT_STAGE_RESULT_TOOL, {
      taskId: 'T1',
      executionId: 'exec-T1',
      stage: 'issuePlan',
      attemptId: goneAttemptId,
      outcome: 'failed',
      summary: 's',
    });
    expect(outcome.text).toContain('unknownRun');
  });

  it('報告ツールの説明は、指摘の欄に不具合だけを書かせ、確認の未実施と効果の未達の書き先を示す（Issue #2885）', () => {
    const schema = JSON.stringify(REPORT_STAGE_RESULT_DEFINITION.inputSchema);
    expect(schema).toContain('差分の不具合で直さずに残した指摘');
    expect(schema).toContain('効果の未達のどれも残っていなければtrue');
    expect(schema).toContain('確認の未実施は台帳の場面、効果の未達はreviewSummaryの先頭に書く');
  });

  it('reviewの報告は残った指摘を残件へ積み、レビュー後の関門を開く', async () => {
    const runNotes = { recordRemaining: vi.fn(async () => ({ ok: true as const })) };
    const t = build([makeRun([queuedTask('T1', 'review', WORKTREE_TASK)])], { deps: { runNotes } });
    await t.runner.pump('run-1');
    const outcome = await callTool(t, REPORT_STAGE_RESULT_TOOL, {
      ...refArgs(t),
      outcome: 'done',
      summary: 'レビューした',
      reviewSummary: '指摘が残った',
      reviewPassed: false,
      remainingFindings: ['指摘A'],
    });
    expect(outcome).toMatchObject({ isError: false });
    expect(runNotes.recordRemaining).toHaveBeenCalledWith('/tmp/ws', [
      { runId: 'run-1', runKind: 'taskRun', source: 'reviewFinding', text: '指摘A', taskId: 'T1' },
    ]);
    await flush();
    expect(t.task().review).toMatchObject({ passed: false, remainingFindings: ['指摘A'] });
    // Issue #2192: doneの報告のsummaryを保存し、台帳を読めない報告も完了として「台帳なし」にする
    expect(t.task().stageSummaries?.review).toBe('レビューした');
    expect(t.task().review?.ledger).toEqual({ kind: 'none' });
    expect(t.task().gates?.[0]).toMatchObject({ kind: 'reviewFindings', status: 'awaitingUser' });
  });

  it.each([
    ['上限前は、通過しなかった理由を関門の詳細に載せる', 0, true],
    ['上限に達した後は、載せない', MAX_REVIEW_ROUNDS, false],
  ])('不具合の無い不合格の報告で、差し戻しの%s（Issue #2885）', async (_label, rounds, shown) => {
    const task = { ...WORKTREE_TASK, reviewRounds: rounds };
    const t = build([makeRun([queuedTask('T1', 'review', task)])]);
    await t.runner.pump('run-1');
    await callTool(t, REPORT_STAGE_RESULT_TOOL, {
      ...refArgs(t),
      outcome: 'done',
      summary: 'レビューした',
      reviewSummary: '実機が無い\n対象: 基準1\nS1 再接続 | 種別: 本来の場面 | 状態: 未確認',
      reviewPassed: false,
      remainingFindings: [],
    });
    await flush();
    const detail = t.task().gates?.[0]?.detail ?? '';
    expect(detail).toContain('S1 再接続');
    expect(detail.includes('実機が無い')).toBe(shown);
  });

  it('reviewが指摘を残さなければ残件へ積まない', async () => {
    const runNotes = { recordRemaining: vi.fn(async () => ({ ok: true as const })) };
    const t = build([makeRun([queuedTask('T1', 'review', WORKTREE_TASK)])], { deps: { runNotes } });
    await t.runner.pump('run-1');
    await callTool(t, REPORT_STAGE_RESULT_TOOL, {
      ...refArgs(t),
      outcome: 'done',
      summary: 'レビューした',
      reviewSummary: '問題なし',
      reviewPassed: true,
      remainingFindings: [],
    });
    expect(runNotes.recordRemaining).not.toHaveBeenCalled();
    expect(t.task().gates).toBeUndefined();
  });

  // Issue #2247: 合格の申告と台帳の未実測の食い違いを、報告の受付で拒否する
  describe('reviewPassedと台帳の食い違い', () => {
    const UNSETTLED_LEDGER = [
      '要約',
      '対象: 機密めいた対象の語',
      '場面:',
      '  S1 秘密の場面A | 種別: 本来の場面 | 状態: 未確認 | 根拠: -',
      '  S2 秘密の場面B | 種別: 本来の場面 | 状態: 推論のみ | 根拠: -',
      '  S3 場面C | 種別: 本来の場面 | 状態: 実測済み | 根拠: npm test',
      '指摘:',
    ].join('\n');
    const SETTLED_LEDGER = [
      '要約',
      '対象: x',
      '場面:',
      '  S1 場面A | 種別: 本来の場面 | 状態: 実測済み | 根拠: npm test',
      '  S2 場面B | 種別: 自明に通る場面 | 状態: 未確認 | 根拠: -',
      '指摘:',
    ].join('\n');

    async function reviewReport(
      t: Harness,
      reviewSummary: string,
      reviewPassed: boolean,
      ref: Record<string, unknown> = refArgs(t),
    ): Promise<RoadmapAskOutcome> {
      return callTool(t, REPORT_STAGE_RESULT_TOOL, {
        ...ref,
        outcome: 'done',
        summary: 'レビューした',
        reviewSummary,
        reviewPassed,
        remainingFindings: [],
      });
    }

    async function startReview(): Promise<Harness> {
      const t = build([makeRun([queuedTask('T1', 'review', WORKTREE_TASK)])]);
      await t.runner.pump('run-1');
      return t;
    }

    it('trueで未実測が残る報告は、固定文と件数だけで拒否する (台帳の本文は入れない)', async () => {
      const t = await startReview();
      const outcome = await reviewReport(t, UNSETTLED_LEDGER, true);
      expect(outcome.isError).toBe(true);
      expect(outcome.text).toContain('2件');
      expect(outcome.text).toContain('reviewPassedをfalseにして報告し直す');
      expect(outcome.text).not.toContain('秘密の場面');
      expect(outcome.text).not.toContain('機密めいた対象の語');
      await flush();
      expect(t.task().stages.review.status).toBe('running');
      expect(t.task().review).toBeUndefined();
      expect(t.task().metricsTally?.reviewRejected).toBe(1);
    });

    it('trueで未実測が0件の報告は受け付ける', async () => {
      const t = await startReview();
      const outcome = await reviewReport(t, SETTLED_LEDGER, true);
      expect(outcome).toMatchObject({ isError: false });
      await flush();
      expect(t.task().review).toMatchObject({ passed: true });
      expect(t.task().metricsTally?.reviewRejected).toBeUndefined();
    });

    it('trueでも台帳を読めない報告は今のまま受け付ける', async () => {
      const t = await startReview();
      const outcome = await reviewReport(t, '問題なし', true);
      expect(outcome).toMatchObject({ isError: false });
      await flush();
      expect(t.task().review?.ledger).toEqual({ kind: 'none' });
      expect(t.task().metricsTally?.reviewRejected).toBeUndefined();
    });

    it('trueで未実測が0件なら、未対応の指摘が残っていても受け付ける', async () => {
      const t = await startReview();
      const ledger = [
        '要約',
        '対象: x',
        '場面:',
        '  S1 場面A | 種別: 本来の場面 | 状態: 実測済み | 根拠: npm test',
        '指摘:',
        '  F1 未対応の指摘 | 由来の場面: S1 | 状態: 未対応',
      ].join('\n');
      const outcome = await reviewReport(t, ledger, true);
      expect(outcome).toMatchObject({ isError: false });
      await flush();
      expect(t.task().review).toMatchObject({ passed: true });
      // 台帳を読めない報告（kind: 'none'）の経路を通っていないことを、集計の値で確かめる
      expect(t.task().review?.ledger).toMatchObject({
        kind: 'parsed',
        digest: { genuineSceneCount: 1, unsettledSceneCount: 0, openFindingCount: 1 },
      });
      expect(t.task().metricsTally?.reviewRejected).toBeUndefined();
    });

    it('falseの報告は台帳に未実測が残っていても受け付ける', async () => {
      const t = await startReview();
      const outcome = await reviewReport(t, UNSETTLED_LEDGER, false);
      expect(outcome).toMatchObject({ isError: false });
      await flush();
      expect(t.task().review).toMatchObject({ passed: false });
      expect(t.task().metricsTally?.reviewRejected).toBeUndefined();
    });

    it('拒否のあとにfalseで報告し直せて、受け付け後の報告は拒否の回数に数えない', async () => {
      const t = await startReview();
      const ref = refArgs(t);
      expect((await reviewReport(t, UNSETTLED_LEDGER, true)).isError).toBe(true);
      expect((await reviewReport(t, UNSETTLED_LEDGER, true)).isError).toBe(true);
      expect(await reviewReport(t, UNSETTLED_LEDGER, false)).toMatchObject({ isError: false });
      await flush();
      expect(t.task().metricsTally?.reviewRejected).toBe(2);
      // 受け付けを終えた実行回の報告は、照合で先に捨てて数えない
      const late = await reviewReport(t, UNSETTLED_LEDGER, true, ref);
      expect(late.text).toContain('受け付けを終えています');
      await flush();
      expect(t.task().metricsTally?.reviewRejected).toBe(2);
    });
  });
});

function lastAttemptId(t: Harness): string {
  const attempts = t.task().stages.issuePlan.attempts;
  return attempts.at(-1)?.attemptId ?? '';
}

// ---------------------------------------------------------------------------
// mergeとcleanupの後片付け
// ---------------------------------------------------------------------------

async function mergeCleanupDone(options: HarnessOptions = {}): Promise<Harness> {
  const t = build([makeRun([queuedTask('T1', 'mergeCleanup', WORKTREE_TASK)])], options);
  await t.runner.pump('run-1');
  t.observation.fetchPullRequestState.mockResolvedValue('merged');
  t.observation.remoteBranchHead.mockResolvedValue(null);
  const outcome = await callTool(t, REPORT_STAGE_RESULT_TOOL, {
    ...refArgs(t),
    outcome: 'done',
    summary: 'mergeした',
  });
  expect(outcome).toMatchObject({ isError: false });
  t.session().emitState(false);
  await flush();
  return t;
}

describe('TaskStageRunner merge後の後片付け', () => {
  it('worktree・ローカルのブランチを片付け、鍵を放してタスクのmergeを通知する', async () => {
    const t = await mergeCleanupDone();
    expect(t.session().dispose).toHaveBeenCalledTimes(1);
    expect(t.worktreeQueue.remove).toHaveBeenCalledTimes(1);
    const gitCalls = t.git.run.mock.calls.map((c) => c[0].join(' '));
    expect(gitCalls).toContain('branch -D feat/1/x');
    expect(gitCalls).toContain('fetch origin');
    expect(gitCalls).toContain('pull --ff-only');
    expect(t.onTaskMerged).toHaveBeenCalledWith('run-1', 'T1');
    expect((t.deps.mergeKeys as TaskRunMergeKeys).isBusy('/tmp/ws')).toBe(false);
    expect(t.warnings).toEqual([]);
  });

  it.each([
    ['残っている', 'sha1'],
    ['既にない', null],
  ] as const)(
    '保持承認を再試行に引き継ぎ、リモート参照が%s場合も報告後に削除せず同期する',
    async (_refState, remoteHead) => {
      const previous = queuedTask('T1', 'mergeCleanup', WORKTREE_TASK);
      const prior = runningTask('T1', 'mergeCleanup', undefined, WORKTREE_TASK);
      previous.stages.mergeCleanup.attempts = prior.stages.mergeCleanup.attempts;
      const approved = approveMergeRetention(
        makeRun([previous]),
        'T1',
        { number: 5, url: 'https://example.com/pull/5' },
        FIXTURE_NOW,
      );
      const t = build([approved]);
      t.observation.remoteBranchHead.mockResolvedValue(remoteHead);
      await t.runner.pump('run-1');
      expect(t.task().stages.mergeCleanup.attempts.at(-1)?.kind).toBe('retry');
      expect(JSON.stringify(t.session().plans)).toContain('ブランチ削除オプションは使わず');
      expect(JSON.stringify(t.session().plans)).not.toContain('リモートブランチを消す');
      const report = { ...refArgs(t), outcome: 'done', summary: 'mergeした' };
      expect(await callTool(t, REPORT_STAGE_RESULT_TOOL, report)).toMatchObject({ isError: true });
      expect(t.task().stages.mergeCleanup.status).toBe('running');
      t.observation.fetchIssueState.mockResolvedValue('closed');
      expect(await callTool(t, REPORT_STAGE_RESULT_TOOL, report)).toMatchObject({ isError: false });
      expect(t.task().stages.mergeCleanup.status).toBe('done');
      expect(await callTool(t, REPORT_STAGE_RESULT_TOOL, report)).toMatchObject({ isError: true });
      t.session().emitState(false);
      await flush();
      expect(t.worktreeQueue.remove).not.toHaveBeenCalled();
      expect(t.observation.remoteBranchHead).not.toHaveBeenCalled();
      const gitCalls = t.git.run.mock.calls.map(([args]) => args.join(' '));
      expect(gitCalls).toEqual(['fetch origin', 'pull --ff-only']);
      expect(t.onTaskMerged).toHaveBeenCalledExactlyOnceWith('run-1', 'T1');
      expect((t.deps.mergeKeys as TaskRunMergeKeys).isBusy('/tmp/ws')).toBe(false);
    },
  );

  it('復元で保持を承認した完了タスクは削除せず同期して通知する', async () => {
    const retained = approveMergeRetention(
      makeRun([makeTask('T1', 'mergeCleanup', 'halted', WORKTREE_TASK)]),
      'T1',
      { number: 5, url: 'https://example.com/pull/5' },
      FIXTURE_NOW,
    ).tasks.T1;
    const t = build([
      makeRun([
        makeTask('T1', 'mergeCleanup', 'done', {
          ...WORKTREE_TASK,
          ...(retained?.mergeRetentionApproval === undefined
            ? {}
            : {
                mergeRetentionApproval: retained.mergeRetentionApproval,
              }),
        }),
      ]),
    ]);
    await t.runner.cleanupRestoredTask('run-1', 'T1');
    expect(t.worktreeQueue.remove).not.toHaveBeenCalled();
    expect(t.git.run.mock.calls.map(([args]) => args.join(' '))).toEqual([
      'fetch origin',
      'pull --ff-only',
    ]);
    expect(t.onTaskMerged).toHaveBeenCalledExactlyOnceWith('run-1', 'T1');
  });

  it('保持付きの報告を観測中に復元が先に完了を保存しても、同期と通知は1回にする', async () => {
    const approved = approveMergeRetention(
      makeRun([queuedTask('T1', 'mergeCleanup', WORKTREE_TASK)]),
      'T1',
      { number: 5, url: 'https://example.com/pull/5' },
      FIXTURE_NOW,
    );
    const t = build([approved]);
    await t.runner.pump('run-1');
    t.observation.fetchIssueState.mockImplementationOnce(async () => {
      await t.store.update('run-1', () => completeMergedTask(t.run(), 'T1', FIXTURE_NOW));
      return 'closed';
    });

    expect(
      await callTool(t, REPORT_STAGE_RESULT_TOOL, {
        ...refArgs(t),
        outcome: 'done',
        summary: 'mergeした',
      }),
    ).toMatchObject({ isError: false });
    await t.runner.cleanupRestoredTask('run-1', 'T1');
    t.session().emitState(false);
    await flush();

    expect(t.onTaskMerged).toHaveBeenCalledExactlyOnceWith('run-1', 'T1');
    expect(t.git.run.mock.calls.map(([args]) => args.join(' '))).toEqual([
      'fetch origin',
      'pull --ff-only',
    ]);
  });

  it('後片付けの失敗は警告にとどめ、鍵は放す', async () => {
    const t = build([makeRun([queuedTask('T1', 'mergeCleanup', WORKTREE_TASK)])]);
    t.worktreeQueue.remove.mockResolvedValue({ ok: false, message: '使用中' } as never);
    await t.runner.pump('run-1');
    t.observation.fetchPullRequestState.mockResolvedValue('merged');
    t.observation.remoteBranchHead.mockResolvedValue(null);
    await callTool(t, REPORT_STAGE_RESULT_TOOL, {
      ...refArgs(t),
      outcome: 'done',
      summary: 'mergeした',
    });
    t.session().emitState(false);
    await flush();
    expect(t.warnings.some((w) => w.includes('merge後の後片付けに失敗しました'))).toBe(true);
    expect(t.warnings.some((w) => w.includes('使用中'))).toBe(true);
    expect(t.onTaskMerged).toHaveBeenCalledWith('run-1', 'T1');
    expect((t.deps.mergeKeys as TaskRunMergeKeys).isBusy('/tmp/ws')).toBe(false);
  });

  it('メインのworking treeを進められなければ警告する', async () => {
    const t = build([makeRun([queuedTask('T1', 'mergeCleanup', WORKTREE_TASK)])]);
    t.git.run.mockImplementation(async (args) =>
      args[0] === 'fetch' ? { code: 1, stdout: '', stderr: 'network' } : OK_GIT,
    );
    await t.runner.pump('run-1');
    t.observation.fetchPullRequestState.mockResolvedValue('merged');
    t.observation.remoteBranchHead.mockResolvedValue(null);
    await callTool(t, REPORT_STAGE_RESULT_TOOL, {
      ...refArgs(t),
      outcome: 'done',
      summary: 'mergeした',
    });
    t.session().emitState(false);
    await flush();
    expect(t.warnings.some((w) => w.includes('git fetch originに失敗しました'))).toBe(true);
  });

  it('再読み込みの間にmergeされたタスクを後から片付ける', async () => {
    const done = makeTask('T1', 'mergeCleanup', 'done', WORKTREE_TASK);
    const pending = makeTask('T2', 'mergeCleanup', 'notStarted', WORKTREE_TASK);
    const t = build([makeRun([done, pending])]);
    await t.runner.cleanupRestoredTask('run-1', 'T1');
    expect(t.worktreeQueue.remove).toHaveBeenCalledTimes(1);
    expect(t.onTaskMerged).toHaveBeenCalledWith('run-1', 'T1');
    // 終わっていないタスク・存在しないタスクには何もしない
    await t.runner.cleanupRestoredTask('run-1', 'T2');
    await t.runner.cleanupRestoredTask('run-1', 'T9');
    await t.runner.cleanupRestoredTask('none', 'T1');
    expect(t.onTaskMerged).toHaveBeenCalledTimes(1);
  });

  it('復元後の後片付けの失敗も警告する', async () => {
    const t = build([makeRun([makeTask('T1', 'mergeCleanup', 'done', WORKTREE_TASK)])]);
    t.worktreeQueue.remove.mockResolvedValue({ ok: false, message: '使用中' } as never);
    await t.runner.cleanupRestoredTask('run-1', 'T1');
    expect(t.warnings.some((w) => w.includes('使用中'))).toBe(true);
    expect(t.onTaskMerged).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// 質問（ask_orchestrator）と回答・指示
// ---------------------------------------------------------------------------

describe('TaskStageRunner 工程セッションからの質問', () => {
  it('blockingな質問は次の指示を止め、判定の口が無ければユーザーの回答待ちにする', async () => {
    const t = await started();
    const outcome = await ask(t);
    expect(outcome).toMatchObject({ isError: false });
    expect(outcome.text).toContain('回答を待つ');
    expect(t.session().pauseLoop).toHaveBeenCalledTimes(1);
    await flush();
    expect(t.task().questions).toHaveLength(1);
    expect(t.task().questions?.[0]).toMatchObject({
      question: 'どちらにするか',
      blocking: true,
      status: 'awaitingUser',
    });
  });

  it('blockingでない質問は止めずに受け付ける', async () => {
    const t = await started();
    const outcome = await ask(t, { blocking: false });
    expect(outcome.text).toContain('作業を続けてよい');
    expect(t.session().pauseLoop).not.toHaveBeenCalled();
  });

  it('引数が不正な質問は拒否する', async () => {
    const t = await started();
    expect(await ask(t, { question: '' })).toMatchObject({ isError: true });
    expect(t.task().questions).toBeUndefined();
  });

  it('1つの実行回で受け付ける質問の数に上限がある', async () => {
    const t = await started();
    for (let i = 0; i < 20; i += 1) {
      expect(await ask(t, { blocking: false, question: `質問${String(i)}` })).toMatchObject({
        isError: false,
      });
    }
    const over = await ask(t, { blocking: false });
    expect(over).toMatchObject({ isError: true });
    expect(over.text).toContain('上限');
  });

  it('報告を受け付けた後の質問は取り消す', async () => {
    const t = await started();
    await reportDone(t);
    const outcome = await ask(t);
    expect(outcome).toMatchObject({ isError: true });
    expect(outcome.text).toContain('取り消された');
  });

  it('回答を記録し、次の指示の頭へ付けて止めていた指示を再開する', async () => {
    const t = await started();
    await ask(t);
    await flush();
    const questionId = t.task().questions?.[0]?.questionId ?? '';
    expect(await t.runner.answerQuestion('run-1', 'T1', questionId, '案Aで進める')).toBe(true);
    expect(t.task().questions?.[0]).toMatchObject({
      status: 'answeredByUser',
      answer: '案Aで進める',
    });
    expect(t.session().resumeLoop).toHaveBeenCalledTimes(1);
    const prompt = t.session().transform?.('本文') ?? '';
    expect(prompt).toContain('ユーザーの回答');
    expect(prompt).toContain('案Aで進める');
    expect(prompt.endsWith('本文')).toBe(true);
    // 付けるのは1回だけ
    expect(t.session().transform?.('次')).toBe('次');
  });

  it('回答待ちのblockingな質問が残っているあいだは再開しない', async () => {
    const t = await started();
    await ask(t);
    await ask(t, { question: 'もう1つ' });
    await flush();
    const [first, second] = t.task().questions ?? [];
    await t.runner.answerQuestion('run-1', 'T1', first?.questionId ?? '', 'A');
    expect(t.session().resumeLoop).not.toHaveBeenCalled();
    await t.runner.answerQuestion('run-1', 'T1', second?.questionId ?? '', 'B');
    expect(t.session().resumeLoop).toHaveBeenCalledTimes(1);
  });

  it('存在しない質問・回答済みの質問への回答は受け付けない', async () => {
    const t = await started();
    await ask(t);
    await flush();
    const questionId = t.task().questions?.[0]?.questionId ?? '';
    expect(await t.runner.answerQuestion('run-1', 'T1', 'none', 'A')).toBe(false);
    expect(await t.runner.answerQuestion('run-1', 'T1', questionId, 'A')).toBe(true);
    expect(await t.runner.answerQuestion('run-1', 'T1', questionId, 'B')).toBe(false);
  });

  it('工程セッションが無くても回答は記録する', async () => {
    const t = await started();
    await ask(t);
    await flush();
    const questionId = t.task().questions?.[0]?.questionId ?? '';
    await t.runner.stopStage('run-1', 'T1');
    // 停止で未回答の質問は取り消される
    expect(t.task().questions?.[0]?.status).toBe('cancelled');
    expect(await t.runner.answerQuestion('run-1', 'T1', questionId, 'A')).toBe(false);
  });
});

describe('TaskStageRunner タブからの指示', () => {
  it('入力を閉じたタブからの指示を次の指示の頭へ付ける', async () => {
    const t = await started();
    expect(await t.runner.instructStage('run-1', 'T1', 'こちらを優先して')).toBe(true);
    expect(await t.runner.instructStage('run-1', 'T1', '次に別の件')).toBe(true);
    const prompt = t.session().transform?.('本文') ?? '';
    expect(prompt).toContain('ユーザーが送った追加の指示');
    expect(prompt).toContain('こちらを優先して');
    expect(prompt).toContain('次に別の件');
    expect(t.session().transform?.('次')).toBe('次');
  });

  it('動いていない工程への指示は受け付けない', async () => {
    const t = await started();
    expect(await t.runner.instructStage('run-1', 'T9', '指示')).toBe(false);
    await reportDone(t);
    expect(await t.runner.instructStage('run-1', 'T1', '指示')).toBe(false);
  });

  it('タブの指示操作は工程へ渡し、渡せなければ警告する', async () => {
    const t = await started();
    t.session().emitLocked({ kind: 'instruct', text: 'こっちを先に' });
    await flush();
    expect(t.session().transform?.('本文')).toContain('こっちを先に');
    await reportDone(t);
    t.session().emitLocked({ kind: 'instruct', text: '遅い指示' });
    await flush();
    expect(t.warnings.some((w) => w.includes('タブからの指示を渡せませんでした'))).toBe(true);
  });

  it('タブの停止操作は工程を止める', async () => {
    const t = await started();
    t.session().emitLocked({ kind: 'stop' });
    await flush();
    expect(t.task().stages.issuePlan.status).toBe('halted');
    expect(t.task().attention).toBe('stopped');
  });
});

// ---------------------------------------------------------------------------
// 停止
// ---------------------------------------------------------------------------

describe('TaskStageRunner 工程の停止', () => {
  it('動いている工程はループを止めて中断し、タブは残して状態を止める', async () => {
    const t = await started();
    expect(await t.runner.stopStage('run-1', 'T1')).toBe(true);
    const s = t.session();
    expect(s.stopLoop).toHaveBeenCalledTimes(1);
    expect(s.interrupt).toHaveBeenCalledTimes(1);
    expect(s.dispose).not.toHaveBeenCalled();
    expect(t.mcpServer.unregister).toHaveBeenCalledWith('tok-1');
    expect(t.task()).toMatchObject({ attention: 'stopped', failure: '人が止めました' });
    expect(t.task().stages.issuePlan.status).toBe('halted');
    expect(t.runner.revealStageSession('run-1', 'T1')).toBe(false);
    // 止めた後に届いたセッションの終了は工程を上書きしない
    s.emitFinished('manual');
    await flush();
    expect(t.task().attention).toBe('stopped');
  });

  it('理由を指定でき、中断が失敗しても止められる', async () => {
    const t = await started();
    t.session().interrupt.mockRejectedValue(new Error('既に終わっている'));
    expect(await t.runner.stopStage('run-1', 'T1', { reason: '依存が変わった' })).toBe(true);
    expect(t.task().failure).toBe('依存が変わった');
  });

  it('報告を受け付けた工程は止めない', async () => {
    const t = await started();
    await reportDone(t);
    expect(await t.runner.stopStage('run-1', 'T1')).toBe(false);
  });

  it('セッションの無い（空きを待つ）工程は状態だけ止め、liveOnlyなら触らない', async () => {
    const t = build([makeRun([queuedTask('T1', 'issuePlan')])], {
      deps: {
        startGate: {
          policy: () => 'hold',
          tryAcquireLivenessLane: vi.fn(() => true),
          releaseLivenessLane: vi.fn(),
        },
      },
    });
    expect(await t.runner.stopStage('run-1', 'T1', { liveOnly: true })).toBe(false);
    expect(t.task().stages.issuePlan.status).toBe('notStarted');
    expect(await t.runner.stopStage('run-1', 'T1')).toBe(true);
    expect(t.task().stages.issuePlan.status).toBe('halted');
    expect(t.task().attention).toBe('stopped');
    expect(await t.runner.stopStage('none', 'T1')).toBe(false);
  });

  it('専有権を失ったときは、このウィンドウで動いている工程をすべて止める', async () => {
    const t = build([makeRun([queuedTask('T1', 'issuePlan'), queuedTask('T2', 'issuePlan')])]);
    await t.runner.pump('run-1');
    expect(t.sessions).toHaveLength(2);
    expect(await t.runner.stopLiveStagesOfRun('run-1', '専有権を失った')).toBe(2);
    expect(t.task('T1').failure).toBe('専有権を失った');
    expect(t.task('T2').stages.issuePlan.status).toBe('halted');
    expect(await t.runner.stopLiveStagesOfRun('run-1', '再度')).toBe(0);
  });

  it('止められない工程があれば警告して数えない', async () => {
    const t = await started();
    t.session().stopLoop.mockImplementation(() => {
      throw new Error('止められない');
    });
    expect(await t.runner.stopLiveStagesOfRun('run-1', '専有権を失った')).toBe(0);
    expect(t.warnings.some((w) => w.includes('止められませんでした'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 一時停止・再開
// ---------------------------------------------------------------------------

describe('TaskStageRunner 一時停止と再開', () => {
  it('ターンの途中なら終わるのを待ち、終わったらセッションを閉じて並列枠を放す', async () => {
    const t = await started();
    const outcome = await t.runner.pauseStage('run-1', 'T1', '資源を空ける\n改行');
    expect(outcome).toEqual({ ok: true, waitingForTurn: true });
    expect(t.task().pause).toMatchObject({ phase: 'requested', reason: '資源を空ける 改行' });
    expect(t.session().pauseLoop).toHaveBeenCalledTimes(1);
    expect(t.session().dispose).not.toHaveBeenCalled();
    t.session().emitState(false);
    await flush();
    expect(t.session().dispose).toHaveBeenCalledTimes(1);
    expect(t.task().pause?.phase).toBe('paused');
    expect(t.task().stages.issuePlan.status).toBe('running');
    expect(await t.runner.pauseStage('run-1', 'T1', '再度')).toEqual({
      ok: false,
      reason: 'alreadyPaused',
    });
  });

  it('ターンの途中でなければすぐ閉じる。会話を残せるセッションは残す形で閉じる', async () => {
    const t = await started({
      sessionSetup: (s) => {
        s.releaseForPause = vi.fn(async () => ({ memoryFreed: true }));
      },
    });
    t.session().emitState(false);
    const outcome = await t.runner.pauseStage('run-1', 'T1', '休む');
    expect(outcome).toEqual({ ok: true, waitingForTurn: false });
    await flush();
    expect(t.session().releaseForPause).toHaveBeenCalledTimes(1);
    expect(t.session().dispose).not.toHaveBeenCalled();
    expect(t.task().pause?.phase).toBe('paused');
  });

  it('会話を残して閉じられなければ警告してdisposeする', async () => {
    const t = await started({
      sessionSetup: (s) => {
        s.releaseForPause = vi.fn(async () => {
          throw new Error('閉じられない');
        });
      },
    });
    t.session().emitState(false);
    await t.runner.pauseStage('run-1', 'T1', '休む');
    await flush();
    expect(t.warnings.some((w) => w.includes('一時停止でセッションを閉じられませんでした'))).toBe(
      true,
    );
    expect(t.session().dispose).toHaveBeenCalledTimes(1);
    expect(t.task().pause?.phase).toBe('paused');
  });

  it('受け付けられない一時停止は理由を返す', async () => {
    const t = await started();
    expect(await t.runner.pauseStage('run-1', 'T9', 'x')).toEqual({
      ok: false,
      reason: 'noSession',
    });
    await reportDone(t);
    expect(await t.runner.pauseStage('run-1', 'T1', 'x')).toEqual({
      ok: false,
      reason: 'finishing',
    });

    const merge = build([makeRun([queuedTask('T1', 'mergeCleanup', WORKTREE_TASK)])]);
    await merge.runner.pump('run-1');
    expect(await merge.runner.pauseStage('run-1', 'T1', 'x')).toEqual({
      ok: false,
      reason: 'mergeCleanup',
    });
  });

  it('一時停止した工程の再開は、同じ会話を開き直して続きを送る', async () => {
    const t = await started();
    await t.runner.pauseStage('run-1', 'T1', '休む');
    t.session().emitState(false);
    await flush();
    expect(await t.runner.resumeStage('run-1', 'T1')).toBe(true);
    expect(t.sessions).toHaveLength(2);
    expect(t.openClaude.mock.calls[1]?.[0]).toMatchObject({ resume: { sessionId: 'sess-1' } });
    expect(t.session(1).plans[0]?.initialPrompt).toContain('一時停止していた工程を再開した');
    expect(t.task().pause).toBeUndefined();
    expect(t.task().stages.issuePlan.status).toBe('running');
    // 開き直したセッションで報告できる
    expect(await reportDone(t)).toMatchObject({ isError: false });
  });

  it('ターンの終わりを待っているあいだの再開は、一時停止を取り消してそのまま続ける', async () => {
    const t = await started();
    await t.runner.pauseStage('run-1', 'T1', '休む');
    expect(await t.runner.resumeStage('run-1', 'T1')).toBe(true);
    expect(t.session().resumeLoop).toHaveBeenCalledTimes(1);
    expect(t.task().pause).toBeUndefined();
    t.session().emitState(false);
    await flush();
    expect(t.session().dispose).not.toHaveBeenCalled();
    expect(t.sessions).toHaveLength(1);
  });

  it('一時停止していない工程の再開は受け付けない', async () => {
    const t = await started();
    expect(await t.runner.resumeStage('run-1', 'T1')).toBe(false);
    expect(await t.runner.resumeStage('none', 'T1')).toBe(false);
  });

  it('再開で会話を開き直せなければ工程を止めて関門を開く', async () => {
    const t = await started();
    await t.runner.pauseStage('run-1', 'T1', '休む');
    t.session().emitState(false);
    await flush();
    t.ctl.openError = new Error('会話が無い');
    expect(await t.runner.resumeStage('run-1', 'T1')).toBe(true);
    await flush();
    expect(t.task().stages.issuePlan.status).toBe('halted');
    expect(t.task().failure).toContain('セッションを再開できませんでした: 会話が無い');
    expect(t.task().gates?.[0]?.kind).toBe('stageFailed');
  });

  it('一時停止を受け付けた後にループが終わったら、一時停止として閉じる', async () => {
    const t = await started();
    await t.runner.pauseStage('run-1', 'T1', '休む');
    t.session().emitFinished('maxReached');
    await flush();
    expect(t.task().pause?.phase).toBe('paused');
    expect(t.task().stages.issuePlan.status).toBe('running');
  });

  describe('再読み込みで終わった工程', () => {
    async function reloaded(): Promise<{ t: Harness; second: TaskStageRunner }> {
      const t = await started();
      await t.store.update('run-1', (r) => {
        if (r === undefined) {
          throw new Error('run-1が無い');
        }
        return markStageReloadResuming(r, 'T1', RELOAD_HALT_REASON, FIXTURE_NOW);
      });
      const second = new TaskStageRunner(t.deps);
      runners.push(second);
      return { t, second };
    }

    it('同じ会話を開き直して再読み込み後の指示を送る', async () => {
      const { t, second } = await reloaded();
      await second.pump('run-1');
      expect(t.sessions).toHaveLength(2);
      expect(t.openClaude.mock.calls[1]?.[0]).toMatchObject({ resume: { sessionId: 'sess-1' } });
      expect(t.session(1).plans[0]?.initialPrompt).not.toContain('一時停止していた工程を再開した');
      expect(t.task().pause).toBeUndefined();
    });

    it('開き直せなければ人が「やり直す」まで止め、関門は開かない', async () => {
      const { t, second } = await reloaded();
      t.ctl.openError = new Error('会話が無い');
      await second.pump('run-1');
      await flush();
      expect(t.warnings.some((w) => w.includes('セッションを再開できませんでした'))).toBe(true);
      expect(t.task()).toMatchObject({ attention: 'stopped', haltCause: 'reload' });
      expect(t.task().failure).toBe(
        `Issue計画のセッションを再開できませんでした: 会話が無い（${RELOAD_HALT_REASON}）`,
      );
      expect(t.task().gates).toBeUndefined();
    });

    it('自動再開が有効で会話の記録が無ければ、未着手へ戻して回数を数える（Issue #2225）', async () => {
      const { t } = await reloaded();
      const second = new TaskStageRunner({ ...t.deps, autoResumeAfterReload: () => true });
      runners.push(second);
      t.ctl.openError = new SessionRecordMissingError('記録が無い');
      await second.pump('run-1');
      await flush();
      expect(t.task().stages.issuePlan.status).toBe('notStarted');
      expect(t.task().reloadAttempts).toEqual({ issuePlan: 1 });
      expect(t.task().pause).toBeUndefined();
    });

    it('自動再開で数え済みの開き直しが記録の欠落で失敗しても、1回だけ数える（Issue #2231）', async () => {
      const { t } = await reloaded();
      await t.store.update('run-1', (r) => {
        if (r === undefined) {
          throw new Error('run-1が無い');
        }
        return applyReloadAutoResume(r, FIXTURE_NOW);
      });
      expect(t.task().reloadAttempts).toEqual({ issuePlan: 1 });
      expect(t.task().pause?.reloadCounted).toBe(true);
      const second = new TaskStageRunner({ ...t.deps, autoResumeAfterReload: () => true });
      runners.push(second);
      t.ctl.openError = new SessionRecordMissingError('記録が無い');
      await second.pump('run-1');
      await flush();
      expect(t.task().stages.issuePlan.status).toBe('notStarted');
      expect(t.task().reloadAttempts).toEqual({ issuePlan: 1 });
      expect(t.task().pause).toBeUndefined();
    });

    it('会話の記録が無い以外の失敗は、自動再開が有効でも止める（Issue #2225）', async () => {
      const { t } = await reloaded();
      const second = new TaskStageRunner({ ...t.deps, autoResumeAfterReload: () => true });
      runners.push(second);
      t.ctl.openError = new Error('別のタブで開かれています');
      await second.pump('run-1');
      await flush();
      expect(t.task()).toMatchObject({ attention: 'stopped', haltCause: 'reload' });
      expect(t.task().failure).toBe(
        `Issue計画のセッションを再開できませんでした: 別のタブで開かれています（${RELOAD_HALT_REASON}）`,
      );
    });

    it('自動再開が無効なら会話の記録が無くても止める（Issue #2225）', async () => {
      const { t, second } = await reloaded();
      t.ctl.openError = new SessionRecordMissingError('記録が無い');
      await second.pump('run-1');
      await flush();
      expect(t.task()).toMatchObject({ attention: 'stopped', haltCause: 'reload' });
      expect(t.task().failure).toBe(
        `Issue計画のセッションを再開できませんでした: 記録が無い（${RELOAD_HALT_REASON}）`,
      );
    });

    it('専有権を取れなければpumpはfalseを返して開き直さない（Issue #2225）', async () => {
      const { t } = await reloaded();
      const second = new TaskStageRunner({
        ...t.deps,
        drive: { canDrive: () => Promise.resolve(false), holds: () => false },
      });
      runners.push(second);
      expect(await second.pump('run-1')).toBe(false);
      expect(t.sessions).toHaveLength(1);
    });

    it('工程を選ぶ前に、未反映の自動再開の操作を反映する（Issue #2225）', async () => {
      const { t } = await reloaded();
      const second = new TaskStageRunner({
        ...t.deps,
        applyPendingReload: async () => {
          await t.store.update('run-1', (r) => {
            if (r === undefined) {
              throw new Error('run-1が無い');
            }
            return setTaskRunHaltedByUser(
              haltStage(r, 'T1', 'stopped', RELOAD_HALT_REASON, FIXTURE_NOW),
              false,
            );
          });
          return true;
        },
      });
      runners.push(second);

      await second.pump('run-1');

      expect(t.sessions).toHaveLength(1);
    });

    it('反映がfalseを返したら工程を選ばない（Issue #2233）', async () => {
      const { t } = await reloaded();
      const applyPendingReload = vi.fn(() => Promise.resolve(false));
      const second = new TaskStageRunner({ ...t.deps, applyPendingReload });
      runners.push(second);

      expect(await second.pump('run-1')).toBe(true);

      expect(applyPendingReload).toHaveBeenCalledWith('run-1');
      // 再開待ちの工程も開き直さない（最初の1本だけ）
      expect(t.sessions).toHaveLength(1);
      expect(t.task().pause?.reload).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// 引き継ぎ
// ---------------------------------------------------------------------------

const HANDOFF: TaskHandoffRequest = {
  model: 'next-model',
  effort: '',
  prompt: '引き継ぎの本文',
  trigger: 'auto',
};

function delegateOf(t: Harness, index = 0): (request: TaskHandoffRequest) => Promise<boolean> {
  const delegate = t.openClaude.mock.calls[index]?.[0].handoffDelegate;
  if (delegate === undefined) {
    throw new Error('引き継ぎの委譲先が無い');
  }
  return delegate;
}

describe('TaskStageRunner 引き継ぎ', () => {
  it('保持付きのmergeCleanupを引き継ぐときも保持と再マージの禁止を指示する', async () => {
    const approved = approveMergeRetention(
      makeRun([queuedTask('T1', 'mergeCleanup', WORKTREE_TASK)]),
      'T1',
      { number: 5, url: 'https://example.com/pull/5' },
      FIXTURE_NOW,
    );
    const t = build([approved]);
    await t.runner.pump('run-1');

    expect(await delegateOf(t)(HANDOFF)).toBe(true);

    const prompt = t.session(1).plans[0]?.initialPrompt;
    expect(prompt).toContain(HANDOFF.prompt);
    expect(prompt).toContain('ブランチ削除オプションは使わず');
    expect(prompt).toContain('マージ操作を繰り返さない');
  });

  it('新しいセッションを同じ工程のhandoffの実行回として開き、古いセッションは残す', async () => {
    const t = await started();
    const oldAttemptId = lastAttemptId(t);
    expect(await delegateOf(t)(HANDOFF)).toBe(true);
    expect(t.sessions).toHaveLength(2);
    expect(t.openClaude.mock.calls[1]?.[0]).toMatchObject({
      generation: 2,
      config: { model: 'next-model', effort: 'default-effort' },
    });
    const attempts = t.task().stages.issuePlan.attempts;
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toMatchObject({ kind: 'handoff', sessionRef: 'sess-2' });
    expect(t.task().currentAttemptId).toBe(attempts[1]?.attemptId);
    expect(t.session(0).pauseLoop).toHaveBeenCalledTimes(1);
    expect(t.session(0).note).toHaveBeenCalledTimes(1);
    expect(t.session(0).dispose).not.toHaveBeenCalled();
    expect(t.session(1).open).toHaveBeenCalledWith({ preserveFocus: true, viewColumn: 2 });
    expect(t.session(1).plans[0]?.initialPrompt).toContain('引き継ぎの本文');
    expect(t.mcpServer.unregister).toHaveBeenCalledWith('tok-1');

    // 古いタブからの報告・終了・状態の通知は受けない
    const stale = await callTool(
      t,
      REPORT_STAGE_RESULT_TOOL,
      {
        ...refArgs(t),
        attemptId: oldAttemptId,
        outcome: 'failed',
        summary: '古い報告',
      },
      0,
    );
    expect(stale.text).toContain('受け付けを終えています');
    t.session(0).emitFinished('failed');
    t.session(0).emitState(false);
    await flush();
    expect(t.task().stages.issuePlan.status).toBe('running');

    // 新しいセッションで完了できる
    expect(await reportDone(t)).toMatchObject({ isError: false });
  });

  it('引き継ぎの後に失敗したら、前の会話の項目idを失敗の呼び出しに付けない（Issue #2413）', async () => {
    const t = await started();
    t.session(0).emitState(true, ['item-1', 'item-2']);
    expect(await delegateOf(t)(HANDOFF)).toBe(true);
    const outcome = await callTool(t, REPORT_STAGE_RESULT_TOOL, {
      ...refArgs(t),
      outcome: 'failed',
      summary: '引き継ぎ後に失敗した',
    });
    expect(outcome).toMatchObject({ isError: false });
    await flush();
    const attempts = t.task().stages.issuePlan.attempts;
    expect(attempts[1]?.failure).toMatchObject({
      reason: expect.stringContaining('引き継ぎ後に失敗した') as unknown,
      callId: undefined,
    });
  });

  describe('前の世代のセッションを工程の終わりに閉じる（Issue #2183）', () => {
    it('報告で工程が終わると、今のセッションと一緒に前の世代もすべて閉じる', async () => {
      const t = await started();
      expect(await delegateOf(t)(HANDOFF)).toBe(true);
      expect(await delegateOf(t, 1)(HANDOFF)).toBe(true);
      expect(t.sessions).toHaveLength(3);
      // 閉じた前の世代が終了を通知しても、後片付けをやり直さない
      t.session(0).dispose.mockImplementation(() => t.session(0).emitFinished('manual'));
      expect(await reportDone(t)).toMatchObject({ isError: false });
      t.session(2).emitState(false);
      await flush();
      expect(t.session(2).dispose).toHaveBeenCalledTimes(1);
      expect(t.session(0).dispose).toHaveBeenCalledTimes(1);
      expect(t.session(1).dispose).toHaveBeenCalledTimes(1);
      await flush();
      expect(t.session(2).dispose).toHaveBeenCalledTimes(1);
      expect(t.task().stages.issuePlan.status).toBe('done');
    });

    it('工程を止めたら前の世代は閉じ、今のタブは残す', async () => {
      const t = await started();
      expect(await delegateOf(t)(HANDOFF)).toBe(true);
      expect(await t.runner.stopStage('run-1', 'T1')).toBe(true);
      expect(t.session(0).dispose).toHaveBeenCalledTimes(1);
      expect(t.session(1).dispose).not.toHaveBeenCalled();
    });

    it('拡張機能の終了でも前の世代を閉じ、1件が失敗しても残りの後片付けを続ける', async () => {
      const t = await started();
      expect(await delegateOf(t)(HANDOFF)).toBe(true);
      expect(await delegateOf(t, 1)(HANDOFF)).toBe(true);
      t.session(0).dispose.mockImplementation(() => {
        throw new Error('閉じられない');
      });
      t.runner.dispose();
      expect(t.session(1).dispose).toHaveBeenCalledTimes(1);
      expect(t.session(2).dispose).toHaveBeenCalledTimes(1);
      expect(t.warnings.some((w) => w.includes('前の世代のセッションを閉じられませんでした'))).toBe(
        true,
      );
    });
  });

  describe('前の世代のプロセスを止める', () => {
    const haltOn =
      (halt: FakeSession['haltProcess']) =>
      (s: FakeSession, index: number): void => {
        if (index === 0) {
          s.haltProcess = halt;
        }
      };

    it('新しい世代が最初の指示を受け取る前に、前の世代のプロセスを止める', async () => {
      const halt = vi.fn(async () => ({ forced: false }));
      const t = await started({ sessionSetup: haltOn(halt) });
      expect(await delegateOf(t)(HANDOFF)).toBe(true);
      expect(halt).toHaveBeenCalledTimes(1);
      expect(halt).toHaveBeenCalledWith({ graceMs: 5_000 });
      const haltOrder = halt.mock.invocationCallOrder[0] ?? 0;
      const runLoopOrder = t.session(1).runLoop.mock.invocationCallOrder[0] ?? 0;
      expect(haltOrder).toBeLessThan(runLoopOrder);
      // 正常に終わったら強制終了の記録は残さない
      expect(t.warnings).toEqual([]);
      expect(t.session(0).note).toHaveBeenCalledTimes(1);
    });

    it('終わらず強制終了したら警告と旧タブの記録へ残す', async () => {
      const t = await started({ sessionSetup: haltOn(async () => ({ forced: true })) });
      expect(await delegateOf(t)(HANDOFF)).toBe(true);
      expect(t.warnings.some((w) => w.includes('強制終了'))).toBe(true);
      expect(t.session(0).note).toHaveBeenCalledTimes(2);
      expect(t.session(1).runLoop).toHaveBeenCalledTimes(1);
    });

    it('止められなくても警告して引き継ぎは続ける', async () => {
      const t = await started({
        sessionSetup: haltOn(async () => {
          throw new Error('止められない');
        }),
      });
      expect(await delegateOf(t)(HANDOFF)).toBe(true);
      expect(t.warnings.some((w) => w.includes('止められませんでした'))).toBe(true);
      expect(t.session(1).runLoop).toHaveBeenCalledTimes(1);
    });

    it('止める処理が返らなくても上限で打ち切って引き継ぎを続ける', async () => {
      vi.useFakeTimers();
      try {
        const t = await started({ sessionSetup: haltOn(() => new Promise(() => undefined)) });
        const handedOff = delegateOf(t)(HANDOFF);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await handedOff).toBe(true);
        expect(t.warnings.some((w) => w.includes('待ちきれませんでした'))).toBe(true);
        expect(t.session(1).runLoop).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('止める口が無い（codex）なら何もせず引き継ぐ', async () => {
      const t = await started();
      expect(await delegateOf(t)(HANDOFF)).toBe(true);
      expect(t.warnings).toEqual([]);
    });
  });

  it('引き継ぎ先のModel・Effortが空なら元のセッションの設定を使う', async () => {
    const t = await started();
    await delegateOf(t)({ ...HANDOFF, model: '' });
    expect(t.openClaude.mock.calls[1]?.[0].config).toMatchObject({
      model: 'opus',
      effort: 'default-effort',
    });
  });

  it('引き継ぎ先を開けなければ元のセッションで続ける', async () => {
    const t = await started();
    t.ctl.openError = new Error('開けない');
    expect(await delegateOf(t)(HANDOFF)).toBe(false);
    expect(t.session(0).resumeLoop).toHaveBeenCalledTimes(1);
    expect(t.mcpServer.unregister).toHaveBeenCalledWith('tok-2');
    expect(t.warnings.some((w) => w.includes('引き継ぎに失敗しました'))).toBe(true);
    expect(t.task().stages.issuePlan.attempts).toHaveLength(1);
  });

  it('報告済み・停止中・一時停止中の工程は引き継がない', async () => {
    const reported = await started();
    await reportDone(reported);
    expect(await delegateOf(reported)(HANDOFF)).toBe(false);

    const paused = await started();
    await paused.runner.pauseStage('run-1', 'T1', '休む');
    expect(await delegateOf(paused)(HANDOFF)).toBe(false);
    expect(paused.sessions).toHaveLength(1);
  });

  it('runが無くなっていたら引き継がない', async () => {
    const t = await started();
    t.runs.delete('run-1');
    expect(await delegateOf(t)(HANDOFF)).toBe(false);
  });

  it('引き継ぎの途中でdisposeされたら、開いたセッションを閉じて元のセッションへ戻す', async () => {
    const t = await started({
      sessionSetup: (_s, index) => {
        if (index === 1) {
          // 引き継ぎ先のセッションを開く途中で拡張機能が終了する
          t.runner.dispose();
        }
      },
    });
    expect(await delegateOf(t)(HANDOFF)).toBe(false);
    expect(t.session(1).dispose).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// セッションの終了
// ---------------------------------------------------------------------------

describe('TaskStageRunner セッションの終了', () => {
  it.each([
    ['maxReached', `上限${String(MAX_ITERATIONS)}回に達した`],
    ['timedOut', '背景タスクの完了を30分待っても'],
    ['failed', '（failed）'],
  ] as const)(
    '報告なしに%sで終わったら工程を止め、理由を関門へ載せる',
    async (reason, expected) => {
      const t = await started();
      t.session().emitFinished(reason);
      await flush();
      expect(t.task().stages.issuePlan.status).toBe('halted');
      expect(t.task().attention).toBe('needsAction');
      expect(t.task().failure).toContain('報告なしに終わりました');
      expect(t.task().failure).toContain(expected);
      expect(t.task().gates?.[0]).toMatchObject({ kind: 'stageFailed', status: 'awaitingUser' });
      // タブは残して経緯を見られるようにする
      expect(t.session().dispose).not.toHaveBeenCalled();
      expect(t.mcpServer.unregister).toHaveBeenCalledWith('tok-1');
    },
  );

  it('報告を受け付けた後にループが終わったら、閉じて後片付けする', async () => {
    const t = await started();
    await reportDone(t);
    t.session().emitFinished('done');
    await flush();
    expect(t.session().dispose).toHaveBeenCalledTimes(1);
  });

  it('人の停止の結果としての終了は何もしない', async () => {
    const t = await started();
    await t.runner.stopStage('run-1', 'T1');
    t.session().emitFinished('taskStopped');
    await flush();
    expect(t.task().gates).toBeUndefined();
  });

  it('終わった工程の枠は同じフォルダの他の工程へ回る', async () => {
    const t = build([makeRun([queuedTask('T1', 'issuePlan'), queuedTask('T2', 'issuePlan')])], {
      deps: { maxParallelPerFolder: () => 1 },
    });
    await t.runner.pump('run-1');
    t.session().emitFinished('failed');
    await flush();
    expect(t.openClaude).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// mergeコマンドの回答者判定
// ---------------------------------------------------------------------------

describe('TaskStageRunner mergeコマンドの承認', () => {
  async function implementStarted(verdict: AnswererVerdict | Error | undefined) {
    const judgeAnswerer = vi.fn(
      async (
        _runId: string,
        _engine: TaskRunEngine,
        _question: AnswererQuestion,
        _reflex: boolean | undefined,
      ): Promise<AnswererVerdict> => {
        if (verdict === undefined) {
          return { kind: 'user', summary: undefined };
        }
        if (verdict instanceof Error) {
          throw verdict;
        }
        return verdict;
      },
    );
    const t = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])], {
      deps: { judgeAnswerer },
    });
    await t.runner.pump('run-1');
    return { t, judgeAnswerer };
  }

  const MERGE = { input: { command: 'gh pr merge 5' } };

  it('オーケストレーターが決めてよいと判定されたら承認なしで実行させ、警告で残す', async () => {
    const { t, judgeAnswerer } = await implementStarted({ kind: 'orchestrator', summary: '妥当' });
    const result = await t.session().approval?.({ kind: 'command' } as never, MERGE);
    expect(result).toEqual({ kind: 'auto', decision: 'accept' });
    expect(judgeAnswerer).toHaveBeenCalledWith(
      'run-1',
      'claude',
      expect.objectContaining({
        source: 'stageSession',
        route: 'mergeCommand',
        command: 'gh pr merge 5',
      }),
      undefined,
    );
    expect(t.warnings.some((w) => w.includes('回答者判定で承認なしに実行させた（妥当）'))).toBe(
      true,
    );
  });

  it('ユーザーへ回す判定・判定の失敗・対象外のコマンドは人の承認に回す', async () => {
    const user = await implementStarted({ kind: 'user', summary: '危険' });
    expect(await user.t.session().approval?.({ kind: 'command' } as never, MERGE)).toEqual({
      kind: 'ask',
    });

    const failing = await implementStarted(new Error('timeout'));
    expect(await failing.t.session().approval?.({ kind: 'command' } as never, MERGE)).toEqual({
      kind: 'ask',
    });

    const other = await implementStarted({ kind: 'orchestrator', summary: '妥当' });
    const result = await other.t
      .session()
      .approval?.({ kind: 'command' } as never, { input: { command: 'gh pr merge 99' } });
    expect(result).toEqual({ kind: 'ask' });
    expect(other.judgeAnswerer).not.toHaveBeenCalled();
  });

  it('判定の間に工程セッションが入れ替わったら人へ回す', async () => {
    const { t } = await implementStarted({ kind: 'orchestrator', summary: '妥当' });
    const internals = t.runner as unknown as RunnerInternals;
    const entry = {
      runId: 'run-1',
      ref: { taskId: 'T1', stage: 'implement' },
      closed: false,
      session: t.session(),
    };
    // 帳簿のエントリと別物
    expect(await internals.judgeMergeCommand(entry, 'gh pr merge 5')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 終了処理
// ---------------------------------------------------------------------------

describe('TaskStageRunner.dispose', () => {
  it('動いている工程セッションを閉じ、MCPの登録を外す', async () => {
    const t = await started();
    t.runner.dispose();
    expect(t.session().dispose).toHaveBeenCalledTimes(1);
    expect(t.mcpServer.unregister).toHaveBeenCalledWith('tok-1');
    expect(t.runner.listStageProcesses()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 最適化のループ（Issue #2111）
// ---------------------------------------------------------------------------

describe('TaskStageRunner 最適化タスクのimplement (Issue #2111)', () => {
  const OPT_SPEC = {
    metricSource: 'wallTime',
    metricCommand: 'bench',
    direction: 'minimize',
    minImprovement: { kind: 'absolute', value: 1 },
    significanceLevel: 0.05,
    correctnessCommand: 'test',
    allowedPaths: ['src'],
    budget: { maxTrials: 3, maxMinutes: 10 },
    measurementRuns: 5,
  } as unknown as NonNullable<OrchestratedTask['optimization']>;

  it('deps.optimizeLoop無しなら、ループを通さずにセッションを始めず、止めて関門を開く', async () => {
    const t = build([
      makeRun([queuedTask('T1', 'implement', { optimization: OPT_SPEC, ...WORKTREE_TASK })]),
    ]);
    await t.runner.pump('run-1');
    await flush();
    expect(t.openClaude).not.toHaveBeenCalled();
    expect(t.sessions).toHaveLength(0);
    expect(t.task().gates?.[0]).toMatchObject({ kind: 'stageFailed', status: 'awaitingUser' });
    expect(t.task().gates?.[0]?.detail).toContain('最適化のループを使えない');
  });

  it('基準値を測れなければ、試行もPRのセッションも始めずbaselineFailedの関門(人だけが決着)を開く', async () => {
    const runLoop = vi.fn(async (_args: { task: OrchestratedTask }) => ({
      kind: 'baselineFailed' as const,
      detail: '基準値の準備に失敗した: npm ci',
      state: {
        phase: 'baseline' as const,
        trials: 0,
        elapsedMs: 0,
        plateau: 0,
        rebuilt: false,
        inconclusiveStreak: 0,
      },
    }));
    const optimizeLoop = {
      runLoop,
      restoreWorkTree: vi.fn(),
      ledgerSummaryForPrompt: vi.fn(),
      checkPullRequestTree: vi.fn(),
      remeasureAfterReview: vi.fn(),
      checkMerge: vi.fn(),
      cleanup: vi.fn(),
    };
    const t = build(
      [makeRun([queuedTask('T1', 'implement', { optimization: OPT_SPEC, ...WORKTREE_TASK })])],
      { deps: { optimizeLoop } as unknown as Partial<TaskStageRunnerDeps> },
    );
    await t.runner.pump('run-1');
    await flush();
    expect(runLoop).toHaveBeenCalledTimes(1);
    expect(t.openClaude).not.toHaveBeenCalled();
    expect(t.task().gates?.[0]).toMatchObject({
      kind: 'optimization',
      optimizeReason: 'baselineFailed',
      status: 'awaitingUser',
    });
    expect(t.task().stages.implement.status).toBe('halted');
  });

  function optimizeHost(over: Record<string, unknown> = {}) {
    return {
      runLoop: vi.fn(),
      restoreWorkTree: vi.fn(),
      ledgerSummaryForPrompt: vi.fn(),
      checkPullRequestTree: vi.fn(),
      remeasureAfterReview: vi.fn(),
      checkMerge: vi.fn(),
      cleanup: vi.fn(),
      ...over,
    };
  }

  it('review後に測り直して有意に悪化していれば、worsenedAfterReviewの関門(人だけが決着)を開く', async () => {
    const optimizeLoop = optimizeHost({
      remeasureAfterReview: vi.fn(async () => ({
        worsened: true,
        detail: '最良より有意に悪化した',
        measuredTree: 'tree1',
      })),
    });
    const t = build(
      [makeRun([queuedTask('T1', 'review', { optimization: OPT_SPEC, ...WORKTREE_TASK })])],
      { deps: { optimizeLoop } as unknown as Partial<TaskStageRunnerDeps> },
    );
    await t.runner.pump('run-1');
    const outcome = await callTool(t, REPORT_STAGE_RESULT_TOOL, {
      ...refArgs(t),
      outcome: 'done',
      summary: 'レビューした',
      reviewSummary: '問題なし',
      reviewPassed: true,
      remainingFindings: [],
    });
    expect(outcome).toMatchObject({ isError: false });
    await flush();
    expect(optimizeLoop.remeasureAfterReview).toHaveBeenCalledTimes(1);
    expect(t.task().gates?.find((g) => g.kind === 'optimization')).toMatchObject({
      optimizeReason: 'worsenedAfterReview',
      status: 'awaitingUser',
    });
  });

  it.each([
    [{ match: false, detail: 'PRのHEADの木が最良の候補の木と一致しない' }, 'treeMismatch'],
    [{ match: true, detail: '一致した' }, undefined],
  ] as const)(
    'implement(PRを書くセッション)の完了で、PRのHEADの木を最良と照合する: %o',
    async (checked, reason) => {
      const optimizeLoop = optimizeHost({
        checkPullRequestTree: vi.fn(async () => checked),
        ledgerSummaryForPrompt: vi.fn(async () => '台帳の要約'),
        restoreWorkTree: vi.fn(async () => undefined),
      });
      const t = build(
        [
          makeRun([
            queuedTask('T1', 'implement', {
              optimization: OPT_SPEC,
              optimizeLoop: {
                phase: 'pr',
                trials: 3,
                elapsedMs: 0,
                plateau: 0,
                rebuilt: false,
                inconclusiveStreak: 0,
                baseline: { metric: 100, commit: 'a'.repeat(40) },
                best: { metric: 80, commit: 'b'.repeat(40), ref: 'r', trial: 2 },
              },
              ...WORKTREE_TASK,
            }),
          ]),
        ],
        { deps: { optimizeLoop } as unknown as Partial<TaskStageRunnerDeps> },
      );
      t.observation.findPullRequest.mockResolvedValue({
        number: 5,
        url: 'https://example.com/pull/5',
      } as never);
      await t.runner.pump('run-1');
      await flush();
      expect(t.openClaude).toHaveBeenCalledTimes(1);
      const outcome = await callTool(t, REPORT_STAGE_RESULT_TOOL, {
        ...refArgs(t),
        outcome: 'done',
        summary: 'PRを作った',
        pullRequestNumber: 5,
        pullRequestUrl: 'https://example.com/pull/5',
      });
      expect(outcome).toMatchObject({ isError: false });
      await flush();
      expect(optimizeLoop.checkPullRequestTree).toHaveBeenCalledTimes(1);
      const gate = t.task().gates?.find((g) => g.kind === 'optimization');
      if (reason === undefined) {
        expect(gate).toBeUndefined();
      } else {
        expect(gate).toMatchObject({ optimizeReason: reason, status: 'awaitingUser' });
      }
    },
  );

  it('review後に測り直して悪化していなければ関門を開かない', async () => {
    const optimizeLoop = optimizeHost({
      remeasureAfterReview: vi.fn(async () => ({ worsened: false, detail: '同等' })),
    });
    const t = build(
      [makeRun([queuedTask('T1', 'review', { optimization: OPT_SPEC, ...WORKTREE_TASK })])],
      { deps: { optimizeLoop } as unknown as Partial<TaskStageRunnerDeps> },
    );
    await t.runner.pump('run-1');
    await callTool(t, REPORT_STAGE_RESULT_TOOL, {
      ...refArgs(t),
      outcome: 'done',
      summary: 'レビューした',
      reviewSummary: '問題なし',
      reviewPassed: true,
      remainingFindings: [],
    });
    await flush();
    expect(optimizeLoop.remeasureAfterReview).toHaveBeenCalledTimes(1);
    expect(t.task().gates).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Issueのコメントの配線（Issue #2673）
// ---------------------------------------------------------------------------

describe('TaskStageRunner Issueのコメントを工程の指示文へ添える（Issue #2673）', () => {
  const COMMENT_OWNER = { author: 'owner', privileged: true, body: '方針Bで進める' };
  const COMMENT_OTHER = { author: 'guest', privileged: false, body: '通りすがりの意見' };
  const FAIL_SECTION = 'のコメントを取得できなかった。着手前にgh/glabで';

  function readOutcome(comments?: readonly (typeof COMMENT_OWNER)[]) {
    return {
      kind: 'read' as const,
      issue: {
        title: '題',
        state: 'OPEN',
        body: '本文',
        ...(comments === undefined ? {} : { comments: [...comments] }),
      },
    };
  }

  async function pumpWith(stage: TaskStage, readIssue: IssueReader) {
    const t = build([makeRun([queuedTask('T1', stage, WORKTREE_TASK)])], {
      deps: { readIssue },
    });
    await t.runner.pump('run-1');
    return { t, prompt: t.session().plans[0]?.initialPrompt ?? '' };
  }

  it.each(['implement', 'review'] as const)(
    '%s工程は、Issueを読んでコメント本文（権限の区別つき）を指示文へ入れる',
    async (stage) => {
      const readIssue = vi.fn(async () => readOutcome([COMMENT_OWNER, COMMENT_OTHER]));
      const { t, prompt } = await pumpWith(stage, readIssue);
      expect(readIssue).toHaveBeenCalledTimes(1);
      expect(readIssue).toHaveBeenCalledWith('/tmp/ws', 1, {
        comments: true,
        signal: expect.any(AbortSignal),
      });
      expect(prompt).toContain('方針Bで進める');
      expect(prompt).toContain('通りすがりの意見');
      expect(prompt).toContain('投稿者: owner、権限あり');
      expect(prompt).toContain('投稿者: guest、権限なし');
      expect(prompt.indexOf('方針Bで進める')).toBeLessThan(prompt.indexOf('通りすがりの意見'));
      expect(t.task().stages[stage].status).toBe('running');
    },
  );

  it('コメントが0件なら「なし」の1行だけを入れる', async () => {
    const { prompt } = await pumpWith(
      'implement',
      vi.fn(async () => readOutcome([])),
    );
    expect(prompt).toContain('Issue #1のコメント: なし');
  });

  it.each(['issuePlan', 'mergeCleanup'] as const)(
    '添えない工程（%s）はIssueを読まず、コメントの節も出さない',
    async (stage) => {
      const readIssue = vi.fn(async () => readOutcome([COMMENT_OWNER]));
      const { prompt } = await pumpWith(stage, readIssue);
      expect(readIssue).not.toHaveBeenCalled();
      expect(prompt).not.toContain('方針Bで進める');
      expect(prompt).not.toContain('Issue #1のコメント');
      expect(prompt).not.toContain(FAIL_SECTION);
    },
  );

  it('Issueの無いタスクではIssueを読まない', async () => {
    const readIssue = vi.fn(async () => readOutcome([COMMENT_OWNER]));
    const t = build(
      [makeRun([queuedTask('T1', 'review', { ...WORKTREE_TASK, issueNumber: undefined })])],
      {
        deps: { readIssue },
      },
    );
    await t.runner.pump('run-1');
    expect(readIssue).not.toHaveBeenCalled();
    expect(t.session().plans[0]?.initialPrompt).not.toContain('方針Bで進める');
  });

  it('一時的な失敗でも工程は止めず、gh/glabで直接読む指示を入れる', async () => {
    const warn = vi.fn();
    const readIssue = vi.fn(async () => ({ kind: 'failed' as const, message: 'network down' }));
    const t = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])], {
      deps: { readIssue, logInfo: warn },
    });
    await t.runner.pump('run-1');
    const prompt = t.session().plans[0]?.initialPrompt ?? '';
    expect(prompt).toContain(`Issue #1${FAIL_SECTION}`);
    expect(t.task().stages.implement.status).toBe('running');
    expect(t.task().gates ?? []).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('readIssueが例外を投げても工程は止めず、直接読む指示を入れる', async () => {
    const readIssue = vi.fn(async () => {
      throw new Error('boom');
    });
    const { t, prompt } = await pumpWith('review', readIssue);
    expect(prompt).toContain(`Issue #1${FAIL_SECTION}`);
    expect(t.task().stages.review.status).toBe('running');
  });

  it('本文は読めたがコメントだけ取れなかったときも、直接読む指示を入れる', async () => {
    const { prompt } = await pumpWith(
      'implement',
      vi.fn(async () => readOutcome()),
    );
    expect(prompt).toContain(`Issue #1${FAIL_SECTION}`);
  });

  it('試し直しても変わらない失敗（permanent）ではコメントの節を出さない', async () => {
    const readIssue = vi.fn(async () => ({
      kind: 'failed' as const,
      message: 'originがforgeでない',
      permanent: true as const,
    }));
    const { t, prompt } = await pumpWith('implement', readIssue);
    expect(readIssue).toHaveBeenCalledTimes(1);
    expect(prompt).not.toContain('Issue #1のコメント');
    expect(prompt).not.toContain(FAIL_SECTION);
    expect(t.task().stages.implement.status).toBe('running');
  });

  it('readIssueが無い環境では節を出さずに開始する', async () => {
    const t = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])]);
    await t.runner.pump('run-1');
    expect(t.task().stages.implement.status).toBe('running');
    expect(t.session().plans[0]?.initialPrompt).not.toContain('Issue #1のコメント');
  });

  it('Issueを読む間に拡張機能が終了したら、セッションを開かない', async () => {
    let release: (() => void) | undefined;
    const readIssue = vi.fn(
      () =>
        new Promise<ReturnType<typeof readOutcome>>((resolve) => {
          release = () => resolve(readOutcome([COMMENT_OWNER]));
        }),
    );
    const t = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])], {
      deps: { readIssue },
    });
    const pumping = t.runner.pump('run-1');
    await flush();
    expect(readIssue).toHaveBeenCalledTimes(1);
    t.runner.dispose();
    release?.();
    await pumping;
    await flush();
    expect(t.openClaude).not.toHaveBeenCalled();
    expect(t.sessions).toHaveLength(0);
  });

  it('Issueを読む間も、同じタスクのstopStageはロックを待たずに完了する', async () => {
    const readIssue = vi.fn(() => new Promise<ReturnType<typeof readOutcome>>(() => undefined));
    const t = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])], {
      deps: { readIssue },
    });
    void t.runner.pump('run-1');
    await flush();
    expect(readIssue).toHaveBeenCalledTimes(1);
    const stopped = await Promise.race([
      t.runner.stopStage('run-1', 'T1'),
      new Promise<'blocked'>((resolve) => {
        setTimeout(() => resolve('blocked'), 50);
      }),
    ]);
    expect(stopped).toBe(true);
    expect(t.sessions).toHaveLength(0);
    t.runner.dispose();
  });

  it('Issueを読む間にdisposeしたら、読み込みへ渡した中止の信号を中止する', async () => {
    let signal: AbortSignal | undefined;
    const readIssue = vi.fn((_root: string, _issue: number, passed?: FetchIssueOptions) => {
      signal = passed?.signal;
      return new Promise<ReturnType<typeof readOutcome>>(() => undefined);
    });
    const t = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])], {
      deps: { readIssue },
    });
    void t.runner.pump('run-1');
    await flush();
    expect(signal?.aborted).toBe(false);
    t.runner.dispose();
    expect(signal?.aborted).toBe(true);
  });

  it('Issueを読む間にdisposeして読み込みが中止で失敗しても、ログを書かず工程を失敗にしない', async () => {
    const warn = vi.fn();
    const readIssue = vi.fn(
      (_root: string, _issue: number, passed?: FetchIssueOptions) =>
        new Promise<ReturnType<typeof readOutcome>>((_resolve, reject) => {
          passed?.signal?.addEventListener('abort', () => {
            reject(new Error('中止された'));
          });
        }),
    );
    const t = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])], {
      deps: { readIssue, logInfo: warn },
    });
    const pumping = t.runner.pump('run-1');
    await flush();
    expect(readIssue).toHaveBeenCalledTimes(1);
    t.runner.dispose();
    await pumping;
    await flush();
    expect(warn).not.toHaveBeenCalled();
    expect(t.sessions).toHaveLength(0);
    expect(t.task().gates ?? []).toHaveLength(0);
    expect(t.task().stages.implement.status).not.toBe('halted');
  });

  it('Issueを読む間に工程を止めたら、読み込みが終わっても工程を開かない', async () => {
    let release: (() => void) | undefined;
    const readIssue = vi.fn(
      () =>
        new Promise<ReturnType<typeof readOutcome>>((resolve) => {
          release = () => resolve(readOutcome([COMMENT_OWNER]));
        }),
    );
    const t = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])], {
      deps: { readIssue },
    });
    const pumping = t.runner.pump('run-1');
    await flush();
    expect(await t.runner.stopStage('run-1', 'T1')).toBe(true);
    release?.();
    await pumping;
    await flush();
    expect(t.openClaude).not.toHaveBeenCalled();
    expect(t.sessions).toHaveLength(0);
    expect(t.task()).toMatchObject({ attention: 'stopped' });
    expect(t.task().stages.implement.status).toBe('halted');
  });

  it('Issueを読む間に止めて別の工程を受け付け直したら、読み込みが終わった後で新しい工程を始める', async () => {
    let release: (() => void) | undefined;
    let calls = 0;
    const readIssue = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<ReturnType<typeof readOutcome>>((resolve) => {
          release = () => resolve(readOutcome([COMMENT_OWNER]));
        });
      }
      return Promise.resolve(readOutcome([COMMENT_OTHER]));
    });
    const t = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])], {
      deps: { readIssue },
    });
    const pumping = t.runner.pump('run-1');
    await flush();
    expect(await t.runner.stopStage('run-1', 'T1')).toBe(true);
    // 止めた後、同じタスクを別の工程（review）として受け付け直す
    t.runs.set('run-1', makeRun([queuedTask('T1', 'review', WORKTREE_TASK)]));
    release?.();
    await pumping;
    await flush();
    expect(t.sessions).toHaveLength(1);
    expect(t.task().stages.review.status).toBe('running');
    expect(t.session().plans[0]?.initialPrompt).toContain('通りすがりの意見');
    // 選び直しは1回だけ（読み直し続けない）
    expect(readIssue).toHaveBeenCalledTimes(2);
  });

  describe('最適化のループの後', () => {
    const OPT_SPEC = {
      metricSource: 'wallTime',
      metricCommand: 'bench',
      direction: 'minimize',
      minImprovement: { kind: 'absolute', value: 1 },
      significanceLevel: 0.05,
      correctnessCommand: 'test',
      allowedPaths: ['src'],
      budget: { maxTrials: 3, maxMinutes: 10 },
      measurementRuns: 5,
    } as unknown as NonNullable<OrchestratedTask['optimization']>;

    function loopHost() {
      return {
        runLoop: vi.fn(async () => ({
          kind: 'stopped' as const,
          reason: 'trialBudget' as const,
          state: {
            phase: 'baseline' as const,
            trials: 0,
            elapsedMs: 0,
            plateau: 0,
            rebuilt: false,
            inconclusiveStreak: 0,
          },
        })),
        restoreWorkTree: vi.fn(),
        ledgerSummaryForPrompt: vi.fn(),
        checkPullRequestTree: vi.fn(),
        remeasureAfterReview: vi.fn(),
        checkMerge: vi.fn(),
        cleanup: vi.fn(),
      };
    }

    it('PRを書くセッションへ、Issueのコメントの節を渡す', async () => {
      const readIssue = vi.fn(async () => readOutcome([COMMENT_OWNER]));
      const t = build(
        [makeRun([queuedTask('T1', 'implement', { optimization: OPT_SPEC, ...WORKTREE_TASK })])],
        {
          deps: { readIssue, optimizeLoop: loopHost() } as unknown as Partial<TaskStageRunnerDeps>,
        },
      );
      await t.runner.pump('run-1');
      await flush();
      expect(readIssue).toHaveBeenCalledTimes(1);
      expect(t.sessions).toHaveLength(1);
      expect(t.session().plans[0]?.initialPrompt).toContain('方針Bで進める');
    });

    it('ループの後にコメントを読む間も、同じタスクのstopStageは待たされない', async () => {
      const readIssue = vi.fn(() => new Promise<ReturnType<typeof readOutcome>>(() => undefined));
      const t = build(
        [makeRun([queuedTask('T1', 'implement', { optimization: OPT_SPEC, ...WORKTREE_TASK })])],
        {
          deps: { readIssue, optimizeLoop: loopHost() } as unknown as Partial<TaskStageRunnerDeps>,
        },
      );
      void t.runner.pump('run-1');
      await flush();
      expect(readIssue).toHaveBeenCalledTimes(1);
      const stopped = await Promise.race([
        t.runner.stopStage('run-1', 'T1'),
        new Promise<'blocked'>((resolve) => {
          setTimeout(() => resolve('blocked'), 50);
        }),
      ]);
      expect(stopped).toBe(true);
      expect(t.sessions).toHaveLength(0);
      t.runner.dispose();
    });
  });

  it('Issueを読む待ちが上限を超えたら、一時的な失敗として扱い、工程を始める', async () => {
    vi.useFakeTimers();
    try {
      const warn = vi.fn();
      const readIssue = vi.fn(() => new Promise<ReturnType<typeof readOutcome>>(() => undefined));
      const t = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])], {
        deps: { readIssue, logInfo: warn },
      });
      const pumping = t.runner.pump('run-1');
      // 上限の1ms前は未解決（工程を始めない）、上限ちょうどで打ち切る
      await vi.advanceTimersByTimeAsync(ISSUE_COMMENT_READ_TIMEOUT_MS - 1);
      expect(t.sessions).toHaveLength(0);
      expect(warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pumping;
      expect(t.session().plans[0]?.initialPrompt).toContain(`Issue #1${FAIL_SECTION}`);
      expect(t.task().stages.implement.status).toBe('running');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('60秒以内に読めなかった');
    } finally {
      vi.useRealTimers();
    }
  });

  it('打ち切るとき、読み込みへ渡した中止の信号も中止する', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const readIssue = vi.fn((_root: string, _issue: number, passed?: FetchIssueOptions) => {
        signal = passed?.signal;
        return new Promise<ReturnType<typeof readOutcome>>(() => undefined);
      });
      const t = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])], {
        deps: { readIssue },
      });
      const pumping = t.runner.pump('run-1');
      await vi.advanceTimersByTimeAsync(ISSUE_COMMENT_READ_TIMEOUT_MS - 1);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pumping;
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('読み込みが失敗した（rejectした）ときもタイマーを残さない', async () => {
    vi.useFakeTimers();
    try {
      const readIssue = vi.fn(async () => {
        throw new Error('boom');
      });
      const { t, prompt } = await pumpWith('implement', readIssue);
      expect(prompt).toContain(`Issue #1${FAIL_SECTION}`);
      expect(t.task().stages.implement.status).toBe('running');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('上限の前に読めたらタイマーを残さない', async () => {
    vi.useFakeTimers();
    try {
      const { prompt } = await pumpWith(
        'implement',
        vi.fn(async () => readOutcome([COMMENT_OWNER])),
      );
      expect(prompt).toContain('方針Bで進める');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('投稿者の権限を確かめきれなかった印があれば、指示文へ1行足してログに残す', async () => {
    const warn = vi.fn();
    const readIssue = vi.fn(async () => ({
      kind: 'read' as const,
      issue: { ...readOutcome([COMMENT_OTHER]).issue, commentAuthorsUnverified: true as const },
    }));
    const t = build([makeRun([queuedTask('T1', 'implement', WORKTREE_TASK)])], {
      deps: { readIssue, logInfo: warn },
    });
    await t.runner.pump('run-1');
    const prompt = t.session().plans[0]?.initialPrompt ?? '';
    expect(prompt).toContain('投稿者の権限を確かめきれなかったため');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('issueCreateの工程はモデルを使わず起票する（Issue #2339）', () => {
  const REPO: MergeRepository = { forge: 'github', host: 'github.com', path: 'owner/repo' };
  const DRAFT = { title: '題', body: ISSUE_BODY, repository: REPO };
  const MARKER = '<!-- task-run-issue: run-1/T1 -->';
  const filedIssue = {
    number: 7,
    title: '題',
    body: `${ISSUE_BODY}\n\n${MARKER}\n`,
    createdAt: FIXTURE_NOW.toISOString(),
  };

  const createRun = (overrides: Partial<OrchestratedTask> = {}): TaskRun =>
    makeRun([makeTask('T1', 'issueCreate', 'notStarted', { issueDraft: DRAFT, ...overrides })]);

  const pumped = async (t: Harness): Promise<void> => {
    await t.runner.pump('run-1');
    await flush();
    await flush();
  };

  it('承認済みの下書きは、セッションを開かず1回だけ起票して工程を終える', async () => {
    const t = build([createRun()]);
    await pumped(t);
    expect(t.openClaude).not.toHaveBeenCalled();
    expect(t.openCodex).not.toHaveBeenCalled();
    expect(t.issueFiling.createIssue).toHaveBeenCalledTimes(1);
    expect(t.issueFiling.createIssue).toHaveBeenCalledWith('/tmp/ws', REPO, {
      title: '題',
      body: `${ISSUE_BODY}\n\n${MARKER}\n`,
    });
    expect(t.observation.fetchIssueTitle).toHaveBeenCalledWith('/tmp/ws', 5, REPO);
    expect(t.task().issueNumber).toBe(5);
    expect(t.task().stages.issueCreate.status).toBe('done');
    expect(t.task().stages.issueCreate.attempts).toHaveLength(1);
  });

  it('承認していない下書きは起票しない', async () => {
    const t = build([{ ...createRun(), planStatus: 'awaitingApproval' }]);
    await pumped(t);
    expect(t.issueFiling.createIssue).not.toHaveBeenCalled();
    expect(t.task().stages.issueCreate.status).toBe('notStarted');
  });

  it('下書きを作ったときとoriginが違えば起票せず止める', async () => {
    const t = build([createRun()]);
    t.issueFiling.resolveRepository.mockResolvedValue({ ...REPO, path: 'other/repo' });
    await pumped(t);
    expect(t.issueFiling.listIssuesSince).not.toHaveBeenCalled();
    expect(t.issueFiling.createIssue).not.toHaveBeenCalled();
    expect(t.task().stages.issueCreate.status).toBe('halted');
    expect(t.task().failure).toContain('owner/repo');
  });

  it('起票の応答を失っても、一覧にあれば同じIssueで完了する', async () => {
    const t = build([createRun()]);
    t.issueFiling.createIssue.mockResolvedValue({ ok: false, message: 'timeout' });
    t.issueFiling.listIssuesSince.mockResolvedValueOnce([]).mockResolvedValueOnce([filedIssue]);
    await pumped(t);
    expect(t.issueFiling.createIssue).toHaveBeenCalledTimes(1);
    expect(t.task().issueNumber).toBe(7);
    expect(t.task().stages.issueCreate.status).toBe('done');
  });

  it('止まった起票のやり直しは、起票済みなら作らない', async () => {
    const t = build([createRun()]);
    t.issueFiling.createIssue.mockResolvedValue({ ok: false, message: 'timeout' });
    t.issueFiling.listIssuesSince.mockResolvedValueOnce([]).mockResolvedValueOnce(undefined);
    await pumped(t);
    expect(t.task().stages.issueCreate.status).toBe('halted');
    expect(t.task().attention).toBe('needsAction');

    t.issueFiling.listIssuesSince.mockResolvedValue([filedIssue]);
    // 関門を「やり直し」で決着させた後の状態
    await t.store.update('run-1', (r) => {
      const reset = resetStageForRetry(r!, 'T1', FIXTURE_NOW);
      return { ...reset, tasks: { T1: { ...reset.tasks['T1']!, gates: [] } } };
    });
    await pumped(t);
    expect(t.issueFiling.createIssue).toHaveBeenCalledTimes(1);
    expect(t.task().issueNumber).toBe(7);
  });

  it('一覧を読めなければ起票しない', async () => {
    const t = build([createRun()]);
    t.issueFiling.listIssuesSince.mockResolvedValue(undefined);
    await pumped(t);
    expect(t.issueFiling.createIssue).not.toHaveBeenCalled();
    expect(t.task().stages.issueCreate.status).toBe('halted');
  });

  it('起票の前に工程を止めたら起票しない', async () => {
    const t = build([createRun()]);
    let release: (issues: FiledIssue[]) => void = () => undefined;
    t.issueFiling.listIssuesSince.mockReturnValue(
      new Promise<FiledIssue[]>((resolve) => {
        release = resolve;
      }),
    );
    await t.runner.pump('run-1');
    await flush();
    await t.runner.stopStage('run-1', 'T1');
    release([]);
    await flush();
    await flush();
    expect(t.issueFiling.createIssue).not.toHaveBeenCalled();
    expect(t.task().stages.issueCreate.status).not.toBe('done');
  });

  /** 関門を「やり直し」で決着させた後の状態にする。 */
  const retried = (t: Harness): Promise<unknown> =>
    t.store.update('run-1', (r) => {
      const reset = resetStageForRetry(r!, 'T1', FIXTURE_NOW);
      return { ...reset, tasks: { T1: { ...reset.tasks['T1']!, gates: [] } } };
    });

  /** 起票の応答を後から返せるようにする。 */
  const holdCreate = (t: Harness) => {
    const handle: {
      resolve: (issueNumber: number) => void;
      reject: (error: Error) => void;
    } = { resolve: () => undefined, reject: () => undefined };
    t.issueFiling.createIssue.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        handle.resolve = (issueNumber) => resolve({ ok: true, issueNumber });
        handle.reject = reject;
      }),
    );
    return handle;
  };

  it('起票中に止めてすぐやり直しても、2件作らない', async () => {
    const t = build([createRun()]);
    const create = holdCreate(t);
    await pumped(t);
    await t.runner.stopStage('run-1', 'T1');
    await retried(t);
    await pumped(t);
    expect(t.issueFiling.createIssue).toHaveBeenCalledTimes(1);

    t.issueFiling.listIssuesSince.mockResolvedValue([filedIssue]);
    create.resolve(7);
    await flush();
    await flush();
    expect(t.issueFiling.createIssue).toHaveBeenCalledTimes(1);
    expect(t.task().issueNumber).toBe(7);
    expect(t.task().stages.issueCreate.status).toBe('done');
    // 止めた実行回の番号を捨てずに残す
    expect(t.warnings.some((w) => w.includes('Issue #7'))).toBe(true);
  });

  it('止めた後に古い起票が例外で終わっても、やり直した工程を止めない', async () => {
    const t = build([createRun()]);
    const create = holdCreate(t);
    await pumped(t);
    await t.runner.stopStage('run-1', 'T1');
    await retried(t);
    await pumped(t);
    create.reject(new Error('古い失敗'));
    await flush();
    await flush();
    expect(t.task().failure).toBeUndefined();
    expect(t.task().stages.issueCreate.status).toBe('done');
  });

  it('起票が例外で落ちたら工程を止める', async () => {
    const t = build([createRun()]);
    t.issueFiling.createIssue.mockRejectedValue(new Error('書けない'));
    await pumped(t);
    expect(t.task().stages.issueCreate.status).toBe('halted');
    expect(t.task().failure).toContain('書けない');
  });

  it('起票した後の照合が合わなければ完了にしない', async () => {
    const t = build([createRun()]);
    t.observation.fetchIssueTitle.mockResolvedValue('別の題');
    await pumped(t);
    expect(t.task().stages.issueCreate.status).toBe('halted');
    expect(t.task().issueNumber).toBeUndefined();
  });

  it('起票中に専有権を失ったら、動作中のまま残さず止める', async () => {
    let holds = true;
    const t = build([createRun()], {
      deps: { drive: { canDrive: async () => holds, holds: () => holds } },
    });
    const create = holdCreate(t);
    await pumped(t);
    holds = false;
    expect(await t.runner.stopLiveStagesOfRun('run-1', '専有権を失った')).toBe(1);
    create.resolve(7);
    await flush();
    await flush();
    expect(t.task().stages.issueCreate.status).toBe('halted');
    expect(t.task().issueNumber).toBeUndefined();
  });

  it.each([
    { elapsedMs: 0, waits: [30_000] },
    { elapsedMs: 20_000, waits: [10_000] },
    { elapsedMs: 30_000, waits: [] },
  ])(
    'やり直しは、前の実行回の終了から30秒までの残り（$elapsedMsミリ秒後）を待って調べる',
    async ({ elapsedMs, waits }) => {
      let now = FIXTURE_NOW.getTime();
      const t = build([createRun()], { deps: { now: () => new Date(now) } });
      t.issueFiling.listIssuesSince.mockResolvedValueOnce(undefined);
      await pumped(t);
      expect(t.issueFiling.wait).not.toHaveBeenCalled();
      await retried(t);
      now += elapsedMs;
      await pumped(t);
      expect(t.issueFiling.wait.mock.calls.map((c) => c[0])).toEqual(waits);
      // どの実行回でも、runの開始の1時間前からを調べる
      expect(t.issueFiling.listIssuesSince.mock.calls.map((c) => c[2].getTime())).toEqual([
        FIXTURE_NOW.getTime() - 3_600_000,
        FIXTURE_NOW.getTime() - 3_600_000,
      ]);
    },
  );

  it('題に制御文字があっても、応答を失った後に起票済みのIssueを見つける', async () => {
    const t = build([createRun({ issueDraft: { ...DRAFT, title: '題\u0007A\u0007' } })]);
    t.observation.fetchIssueTitle.mockResolvedValue('題 A');
    t.issueFiling.createIssue.mockResolvedValue({ ok: false, message: 'timeout' });
    t.issueFiling.listIssuesSince
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...filedIssue, title: '題 A' }]);
    await pumped(t);
    expect(t.task().issueNumber).toBe(7);
    expect(t.task().stages.issueCreate.status).toBe('done');
  });

  it('単独のCRは改行にそろえて起票する（操作の行を隠させない）', async () => {
    const t = build([createRun({ issueDraft: { ...DRAFT, body: `${ISSUE_BODY}\r/\rclose` } })]);
    await pumped(t);
    expect(t.issueFiling.createIssue.mock.calls[0]?.[2].body).toBe(
      `${ISSUE_BODY}\n/\nclose\n\n${MARKER}\n`,
    );
  });

  it('題の制御文字は、起票と照合の両方で同じ形にそろえる', async () => {
    const t = build([createRun({ issueDraft: { ...DRAFT, title: '題\u0007A' } })]);
    t.observation.fetchIssueTitle.mockResolvedValue('題 A');
    await pumped(t);
    expect(t.issueFiling.createIssue.mock.calls[0]?.[2].title).toBe('題 A');
    expect(t.task().stages.issueCreate.status).toBe('done');
  });

  it.each([
    ['認証情報', { issueDraft: { ...DRAFT, body: `${ISSUE_BODY}\n-----BEGIN PRIVATE KEY` } }],
    ['起票先の記録が無い', { issueDraft: { title: '題', body: ISSUE_BODY } }],
    ['originが', { issueDraft: { ...DRAFT, repository: { ...REPO, path: 'other/repo' } } }],
  ])('人の確認が要る失敗（%s）はReflexに渡さない', async (reason, overrides) => {
    const judgeGate = vi.fn();
    const t = build([createRun(overrides)], { deps: { judgeGate } });
    await pumped(t);
    expect(judgeGate).not.toHaveBeenCalled();
    expect(t.issueFiling.createIssue).not.toHaveBeenCalled();
    expect(t.task().failure).toContain(reason);
    const gate = t.task().gates!.at(-1)!;
    expect(gate.status).toBe('awaitingUser');
    // Reflexが承認しても、オーケストレーターには決着させない
    const by = (decider: 'orchestrator' | 'user') =>
      resolveStageGate(
        t.run(),
        'T1',
        gate.gateId,
        { choice: 'retry', by: decider, reflexApproved: true },
        FIXTURE_NOW,
      ).tasks['T1']?.stages.issueCreate.status;
    expect(by('orchestrator')).toBe('halted');
    expect(by('user')).toBe('notStarted');
  });

  it('工程の記録が無くても、runの開始より後のIssueなら起票済みと分かる', async () => {
    const startedAt = new Date(FIXTURE_NOW.getTime() - 5 * 3_600_000).toISOString();
    const t = build([{ ...createRun(), startedAt }]);
    await pumped(t);
    expect(t.issueFiling.listIssuesSince.mock.calls[0]?.[2].getTime()).toBe(
      FIXTURE_NOW.getTime() - 6 * 3_600_000,
    );
  });

  it('以前の版のセッションより前に作られた同じ題のIssueは引き継がない', async () => {
    const t = build([createRun()]);
    t.issueFiling.listIssuesSince.mockResolvedValueOnce(undefined);
    await pumped(t);
    await retried(t);
    await t.store.update('run-1', (r) => {
      const task = r!.tasks['T1']!;
      const record = task.stages.issueCreate;
      const attempts = record.attempts.map((a) => ({ ...a, sessionRef: 'old-session' }));
      const stages = { ...task.stages, issueCreate: { ...record, attempts } };
      return { ...r!, tasks: { T1: { ...task, stages } } };
    });
    const createdAt = new Date(FIXTURE_NOW.getTime() - 5 * 60_000 - 1000).toISOString();
    t.issueFiling.listIssuesSince.mockResolvedValue([
      { number: 9, title: '題', body: '別の本文', createdAt, author: 'me' },
    ]);
    await pumped(t);
    expect(t.issueFiling.createIssue).toHaveBeenCalledTimes(1);
  });

  it('認証情報らしい文字列がある下書きは、書き直せる計画の工程で差し戻す', async () => {
    const t = await started();
    const rejected = await reportDone(t, { issueBody: `${ISSUE_BODY}\nUse Basic authentication` });
    expect(rejected).toMatchObject({ isError: true });
    expect(rejected.text).toContain('言い換え');
    expect(t.task().stages.issuePlan.status).toBe('running');
    expect(await reportDone(t)).toMatchObject({ isError: false });
  });

  it('認証情報らしい文字列を含む下書きは起票せず、値を理由に出さない', async () => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    const t = build([createRun({ issueDraft: { ...DRAFT, body: `${ISSUE_BODY}\n${token}` } })]);
    await pumped(t);
    expect(t.issueFiling.createIssue).not.toHaveBeenCalled();
    expect(t.task().stages.issueCreate.status).toBe('halted');
    expect(t.task().failure).toContain('認証情報');
    expect(t.task().failure).not.toContain(token);
  });

  it('起票先の記録が無い下書きは一度止め、やり直しで起票する', async () => {
    const t = build([createRun({ issueDraft: { title: '題', body: ISSUE_BODY } })]);
    await pumped(t);
    expect(t.issueFiling.createIssue).not.toHaveBeenCalled();
    expect(t.task().failure).toContain('github.com/owner/repo');
    await retried(t);
    await pumped(t);
    expect(t.issueFiling.createIssue).toHaveBeenCalledTimes(1);
  });

  it('題が同じだけのIssueは、以前の版のセッションが始めた工程でだけ引き継ぐ', async () => {
    const sameTitle = { ...filedIssue, number: 9, body: '別の本文', author: 'Me' };
    const fresh = build([createRun()]);
    fresh.issueFiling.listIssuesSince.mockResolvedValue([sameTitle]);
    await pumped(fresh);
    expect(fresh.issueFiling.createIssue).toHaveBeenCalledTimes(1);

    const legacy = build([createRun()]);
    legacy.issueFiling.listIssuesSince.mockResolvedValueOnce(undefined);
    await pumped(legacy);
    await retried(legacy);
    await legacy.store.update('run-1', (r) => {
      const task = r!.tasks['T1']!;
      const record = task.stages.issueCreate;
      const attempts = record.attempts.map((a) => ({ ...a, sessionRef: 'old-session' }));
      const stages = { ...task.stages, issueCreate: { ...record, attempts } };
      return { ...r!, tasks: { T1: { ...task, stages } } };
    });
    legacy.issueFiling.listIssuesSince.mockResolvedValue([sameTitle]);
    await pumped(legacy);
    expect(legacy.issueFiling.createIssue).not.toHaveBeenCalled();
    expect(legacy.task().issueNumber).toBe(9);
  });

  it('以前の版の工程でも、他人のIssueは引き継がず、自分を確かめられなければ起票しない', async () => {
    for (const { author, me, created } of [
      { author: 'other', me: 'me', created: 1 },
      { author: undefined, me: 'me', created: 1 },
      { author: 'me', me: undefined, created: 0 },
      { author: undefined, me: undefined, created: 0 },
    ]) {
      const t = build([createRun()]);
      t.issueFiling.listIssuesSince.mockResolvedValueOnce(undefined);
      await pumped(t);
      await retried(t);
      await t.store.update('run-1', (r) => {
        const task = r!.tasks['T1']!;
        const record = task.stages.issueCreate;
        const attempts = record.attempts.map((a) => ({ ...a, sessionRef: 'old-session' }));
        const stages = { ...task.stages, issueCreate: { ...record, attempts } };
        return { ...r!, tasks: { T1: { ...task, stages } } };
      });
      t.issueFiling.currentUser.mockResolvedValue(me);
      t.issueFiling.listIssuesSince.mockResolvedValue([
        { ...filedIssue, number: 9, body: '別の本文', author },
      ]);
      await pumped(t);
      expect(t.issueFiling.createIssue).toHaveBeenCalledTimes(created);
      expect(t.task().issueNumber).toBe(created === 1 ? 5 : undefined);
    }
  });

  it('GitLabでは題と本文の@allを通知にせず起票し、完了まで進む', async () => {
    const repository: MergeRepository = {
      forge: 'gitlab',
      host: 'gitlab.example.com',
      path: 'group/repo',
    };
    const issueDraft = { title: '@allへ', body: `${ISSUE_BODY}\n@all`, repository };
    const t = build([createRun({ issueDraft })]);
    t.issueFiling.resolveRepository.mockResolvedValue(repository);
    t.observation.fetchIssueTitle.mockResolvedValue('＠allへ');
    await pumped(t);
    expect(t.issueFiling.createIssue).toHaveBeenCalledWith('/tmp/ws', repository, {
      title: '＠allへ',
      body: `${ISSUE_BODY}\n＠all\n\n${MARKER}\n`,
    });
    expect(t.task().stages.issueCreate.status).toBe('done');
  });

  it('以前の版が@allのまま起票したIssueも引き継いで完了する', async () => {
    const repository: MergeRepository = {
      forge: 'gitlab',
      host: 'gitlab.example.com',
      path: 'group/repo',
    };
    const t = build([createRun({ issueDraft: { title: '@allへ', body: ISSUE_BODY, repository } })]);
    t.issueFiling.resolveRepository.mockResolvedValue(repository);
    t.observation.fetchIssueTitle.mockResolvedValue('@allへ');
    t.issueFiling.listIssuesSince.mockResolvedValueOnce(undefined);
    await pumped(t);
    await retried(t);
    await t.store.update('run-1', (r) => {
      const task = r!.tasks['T1']!;
      const record = task.stages.issueCreate;
      const attempts = record.attempts.map((a) => ({ ...a, sessionRef: 'old-session' }));
      const stages = { ...task.stages, issueCreate: { ...record, attempts } };
      return { ...r!, tasks: { T1: { ...task, stages } } };
    });
    t.issueFiling.listIssuesSince.mockResolvedValue([
      { ...filedIssue, number: 9, title: '@allへ', body: '別の本文', author: 'me' },
    ]);
    await pumped(t);
    expect(t.issueFiling.createIssue).not.toHaveBeenCalled();
    expect(t.task().stages.issueCreate.status).toBe('done');
    expect(t.task().issueNumber).toBe(9);
  });

  it('起票の結果を保存できなければ、保存できるまで繰り返す', async () => {
    for (const { prepare, status, failure } of [
      { prepare: () => undefined, status: 'done', failure: undefined },
      {
        prepare: (t: Harness) => {
          t.issueFiling.createIssue.mockResolvedValue({ ok: false, message: 'timeout' });
        },
        status: 'halted',
        failure: 'timeout',
      },
      {
        prepare: (t: Harness) => {
          t.issueFiling.resolveRepository.mockResolvedValue({ ...REPO, path: 'other/repo' });
        },
        status: 'halted',
        failure: 'リポジトリ',
      },
    ]) {
      const t = build([createRun()]);
      prepare(t);
      const { update } = t.store;
      let failures = 0;
      // 起票を始めた後の保存だけを2回失敗させる
      t.store.update = async (runId, fn) => {
        if (t.task().stages.issueCreate.status === 'running' && failures < 2) {
          failures += 1;
          throw new Error('保存できない');
        }
        return update(runId, fn);
      };
      await pumped(t);
      await flush();
      expect(failures).toBe(2);
      expect(t.issueFiling.wait.mock.calls.map((c) => c[0])).toEqual([30_000, 30_000]);
      expect(t.task().stages.issueCreate.status).toBe(status);
      if (failure === undefined) {
        expect(t.task().failure).toBeUndefined();
      } else {
        expect(t.task().failure).toContain(failure);
      }
      expect(t.issueFiling.createIssue.mock.calls.length).toBeLessThanOrEqual(1);
    }
  });

  it('保存し直すのを待つ間にやり直した工程・閉じたrunnerを、古い失敗で止めない', async () => {
    for (const next of ['retry', 'dispose'] as const) {
      const t = build([createRun()]);
      t.issueFiling.createIssue.mockResolvedValue({ ok: false, message: '古い失敗' });
      let resume: () => void = () => undefined;
      t.issueFiling.wait.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resume = resolve;
          }),
      );
      const { update } = t.store;
      let broken = true;
      t.store.update = async (runId, fn) => {
        if (broken && t.task().stages.issueCreate.status === 'running') {
          throw new Error('保存できない');
        }
        return update(runId, fn);
      };
      await pumped(t);
      expect(t.issueFiling.wait).toHaveBeenCalledTimes(1);
      broken = false;
      if (next === 'retry') {
        await t.runner.stopStage('run-1', 'T1');
        await retried(t);
        await t.runner.pump('run-1');
        // 新しい実行回の起票は、古い起票の後で始まり、応答を待ったままにする
        t.issueFiling.listIssuesSince.mockReturnValue(new Promise(() => undefined));
      } else {
        t.runner.dispose();
      }
      resume();
      await flush();
      await flush();
      expect(t.task().stages.issueCreate.status).toBe('running');
      expect(t.task().failure).toBeUndefined();
    }
  });

  it('保存の後の通知だけが失敗しても、止めた後の起票として知らせない', async () => {
    for (const { title, status } of [
      { title: '題', status: 'done' },
      { title: '別の題', status: 'halted' },
    ]) {
      let thrown = false;
      const t = build([createRun()], {
        deps: {
          onRunChanged: (run) => {
            if (!thrown && run.tasks['T1']?.stages.issueCreate.status === status) {
              thrown = true;
              throw new Error('通知の失敗');
            }
          },
        },
      });
      t.observation.fetchIssueTitle.mockResolvedValue(title);
      await pumped(t);
      await flush();
      expect(thrown).toBe(true);
      expect(t.task().stages.issueCreate.status).toBe(status);
      expect(t.warnings.some((w) => w.includes('通知の失敗'))).toBe(true);
      expect(t.warnings.some((w) => w.includes('工程を止めた後に'))).toBe(false);
      expect(t.issueFiling.wait).not.toHaveBeenCalled();
    }
  });

  it('保存の失敗に専有権の喪失が重なっても、起票した番号を知らせる', async () => {
    let holds = true;
    const t = build([createRun()], {
      deps: { drive: { canDrive: async () => holds, holds: () => holds } },
    });
    const { update } = t.store;
    t.store.update = async (runId, fn) => {
      if (t.task().stages.issueCreate.status === 'running') {
        holds = false;
        throw new Error('保存できない');
      }
      return update(runId, fn);
    };
    await pumped(t);
    await flush();
    expect(t.warnings.some((w) => w.includes('Issue #5'))).toBe(true);
    expect(t.warnings.some((w) => w.includes('通知に失敗'))).toBe(false);
  });

  it('保存し直すのを待つ間も人が止められ、止めた後は書き換えない', async () => {
    const t = build([createRun()]);
    let resume: () => void = () => undefined;
    t.issueFiling.wait.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resume = resolve;
        }),
    );
    const { update } = t.store;
    let broken = true;
    t.store.update = async (runId, fn) => {
      if (broken && t.task().stages.issueCreate.status === 'running') {
        throw new Error('保存できない');
      }
      return update(runId, fn);
    };
    await pumped(t);
    expect(t.issueFiling.wait).toHaveBeenCalledTimes(1);
    broken = false;
    expect(await t.runner.stopStage('run-1', 'T1')).toBe(true);
    resume();
    await flush();
    await flush();
    expect(t.task().stages.issueCreate.status).toBe('halted');
    expect(t.task().issueNumber).toBeUndefined();
    expect(t.issueFiling.wait).toHaveBeenCalledTimes(1);
  });

  it('Reflexが失敗の関門を「やり直し」で決着させたら、そのまま起票し直す', async () => {
    const judgeGate = vi.fn(
      async (_engine: unknown, question: { options?: readonly string[] | undefined }) => ({
        kind: 'answer' as const,
        answer: question.options?.find((o) => o.includes('やり直')) ?? '',
        summary: '一時的な失敗',
      }),
    );
    const t = build([createRun()], { deps: { judgeGate } });
    t.issueFiling.listIssuesSince.mockResolvedValueOnce(undefined);
    await pumped(t);
    await flush();
    await flush();
    expect(judgeGate).toHaveBeenCalledTimes(1);
    expect(t.task().stages.issueCreate.status).toBe('done');
  });

  it('起票先を判別できなければ、下書きの完了を受け付けない', async () => {
    const t = await started();
    t.issueFiling.resolveRepository.mockResolvedValue(undefined);
    const outcome = await reportDone(t);
    expect(outcome).toMatchObject({ isError: true });
    expect(t.task().stages.issuePlan.status).toBe('running');
  });
});
