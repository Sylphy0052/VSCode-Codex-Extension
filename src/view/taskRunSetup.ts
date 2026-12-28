import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import * as vscode from 'vscode';
import type { AskUserQuestionItem } from '../claude/askUserQuestion';
import { isValidProfileId } from '../claude/profileStore';
import type { SupersededSessionHolder } from '../orchestrator/restoredTaskPanelHold';
import { ClaudeSandboxProbe, nodeSandboxProbePorts } from '../claude/sandbox';
import { CLAUDE_EFFORTS } from '../claude/types';
import { FALLBACK_EFFORTS } from '../codex/modelCatalog';
import {
  readAnswererJudgeConfig,
  readClaudeConfig,
  readConfig,
  readReflexEnabled,
  readPluginRoadmapSettings,
  readSelfImproveBudgetRaw,
  readSelfImproveSourcesRaw,
  readTaskRunLowPriorityEnabled,
  readTaskRunMaxParallelPerFolder,
  readTaskRunOptimizeLimits,
  readTaskRunOptimizeRefuter,
  readTaskRunAutoResumeAfterReloadEnabled,
  readTaskRunAutoStartStagesEnabled,
  readTaskRunEndReviewConfig,
  readTaskRunPlanApprovalMode,
  readTaskRunPlanAutoApproveEnabled,
  readTaskRunResourceIntervalMs,
  readTaskRunResourceThresholds,
  readToolUsageMetricsEnabled,
} from '../config';
import { htmlReportEnabled, reportRun } from '../htmlReport';
import type { Logger } from '../log';
import { nodeForgeFileSystem, type CliCommandRunner } from '../orchestrator/forge';
import { parseIssueNumbersInput } from '../orchestrator/messaging';
import { DEFAULT_PLAN_APPROVE_THRESHOLD } from '../orchestrator/planReflexReview';
import {
  describeResourceChange,
  formatResourceLines,
  ResourceMonitor,
  type StartPolicy,
} from '../orchestrator/resourceMonitor';
import { ResourceSampler } from '../orchestrator/resourceSampler';
import { RoadmapQuestionMcpServer } from '../orchestrator/roadmapQuestionMcp';
import {
  resolveRoadmapBaseCommit,
  type RoadmapRunForgePorts,
} from '../orchestrator/roadmapRunForge';
import type { RunNotesStore } from '../orchestrator/runNotes';
import { parseGithubRepo, RunRetrospective } from '../orchestrator/runRetrospective';
import { normalizeRetrospectiveSources, taskRunSummary } from '../orchestrator/runSummary';
import {
  createGithubPluginRoadmapForge,
  isPluginRepoName,
  readSyncedCommit,
} from '../orchestrator/pluginRoadmapForge';
import { createGithubRetrospectiveForge } from '../orchestrator/runRetrospectiveForge';
import { normalizeConfig } from '../orchestrator/selfImproveBudget';
import { OptimizeLoopHost } from '../orchestrator/optimizeLoopHost';
import { createRefuter, REFUTER_TIMEOUT_MS } from '../orchestrator/optimizeRefute';
import { codexSpawnEnv } from '../codex/spawnEnv';
import { runHeadlessPromptDetailed } from '../loop/headlessCli';
import type { ExtensionSafetyBaseline } from '../orchestrator/taskConfig';
import {
  TaskRunController,
  type ControllerResult,
  type QuestionAwaitingAnswer,
} from '../orchestrator/taskRunController';
import {
  computeHostIdentity,
  TASK_LEASE_DIR_NAME,
  TaskRunLeaseManager,
} from '../orchestrator/taskRunLease';
import { createRunMetricsRecorder, RUN_METRICS_DIR_NAME } from '../orchestrator/runMetricsStore';
import { setupChatRetrospective, type ChatConversationHost } from './chatRetrospectiveSetup';
import { createWorkflowRunMetricsRecorder } from '../orchestrator/retrospectiveMetrics/workflowRunMetrics';
import type { WorkflowRunStore } from '../orchestrator/runStore';
import {
  MAX_AUTO_RETRIES,
  MAX_GATES_PER_TASK,
  MAX_REVIEW_ROUNDS,
} from '../orchestrator/taskRunGates';
import { judgeEndReview } from '../orchestrator/taskRunEndReview';
import { TaskRunMergeKeys } from '../orchestrator/taskRunMergeKey';
import { TaskRunOrchestrator } from '../orchestrator/taskRunOrchestrator';
import { createIssueReader, createTaskRunRoadmapPort } from '../orchestrator/taskRunRoadmapForge';
import { buildTaskRunReport } from '../orchestrator/taskRunReport';
import { assessTaskRun, describeStalled } from '../orchestrator/taskRunScheduler';
import {
  getTask,
  isTaskRunActive,
  listTasks,
  MAX_TASK_RUN_PARALLEL,
  type TaskRun,
  type TaskRunEngine,
  validateTaskRunTitleInput,
} from '../orchestrator/taskRunState';
import type { TaskRunStore } from '../orchestrator/taskRunStore';
import type { TaskSessionConfig, TaskSessionHost } from '../orchestrator/taskSession';
import { checkSelfImproveMerge } from '../orchestrator/selfImproveMergeCheck';
import { createIssueFilingPorts } from '../orchestrator/taskStageIssueCreate';
import { createStageObservationPorts } from '../orchestrator/taskStageObservation';
import { TaskStageRunner } from '../orchestrator/taskStageRunner';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import { GOAL_REASON_MAX_LENGTH, parseGoalInput } from '../orchestrator/taskRunGoal';
import {
  nodeWorktreeFileSystem,
  type GitCommandRunner,
  type WorktreeCreationQueue,
} from '../orchestrator/worktree';
import {
  ANSWERER_USER_FALLBACK,
  judgeQuestionAnswerer,
  judgeTurnEndAnswerer,
  type AnswererVerdict,
} from '../reflex/answererJudge';
import { reflexJudgeDeps } from '../reflex/reflexJudge';
import { proposeHandoffModelSettings } from './handoffModelChoice';
import type { SettingsProvider } from './settingsProvider';
import { taskRunLabel } from './taskRunKanbanModel';
import { currentWorkspaceFolders, TaskRunKanbanViewManager } from './taskRunKanbanView';
import { createStageReflexJudges } from './taskRunStageJudges';
import { sessionHubRoot } from './sessionHub';
import { listTaskRunPendingItems, type TaskRunPendingPort } from './taskRunPending';
import type { McRunsPort } from './missionControlRuns';
import { createMcRunsPort, type FailedConversationTarget } from './missionControlRunsPort';
import { importChecklistCommand } from './checklistImportCommand';
import {
  startRoadmapRunCommand,
  startRoadmapRunFromChat,
  type RoadmapRunStartDeps,
  type RunSettings,
} from './taskRunRoadmapStart';

/** 1つの工程セッションで送る指示の上限（引き継ぎを含む）。 */
const TASK_STAGE_MAX_ITERATIONS = 10;
const CONFIRM_TITLE_MAX_LENGTH = 200;
const CONFIRM_TEXT_MAX_LENGTH = 1000;
const NOTIFY_TITLE_MAX_LENGTH = 80;
const OPEN_KANBAN = 'Kanbanを開く';

export type { SupersededSessionHolder };

export interface TaskRunSetupDeps {
  reportTarget?: { kanban?: () => { runId: string | undefined } | undefined };
  supersededSessions?: SupersededSessionHolder;
  /**
   * `extension.ts`が先に作って渡す。リロード後の汎用復元が工程セッションとOrchestratorの
   * タブを見分けるために、チャット画面の組み立てより前から要る。
   */
  store: TaskRunStore;
  /**
   * Claudeのプロファイルが登録済みか（Issue #2427）。`start_roadmap_orchestrator`のprofile指定を
   * 起動の直前に確かめ直すために使う。渡さなければprofile指定は受けない。
   */
  claudeProfileExists?: (id: string) => Promise<boolean>;
  /** このウィンドウの識別子（`extension.ts`が起動時に1回作る）。runの専有権（Issue #1628）の持ち主に使う。 */
  windowId: string;
  /** 専有権ファイルの置き場を決める（`sessionHubRoot`の下）。`context.globalStorageUri.fsPath`。 */
  globalStorageDir: string;
  /** 実行中の拡張機能の版。runごとの指標の群分けの鍵にする（Issue #2081）。 */
  extensionVersion: string;
  hosts: Record<TaskRunEngine, TaskSessionHost>;
  worktreeQueue: WorktreeCreationQueue;
  git: GitCommandRunner;
  cli: CliCommandRunner;
  sessionConfig(engine: TaskRunEngine): { config: TaskSessionConfig; sandbox: string };
  /** 工程セッションとOrchestratorセッションの権限の上限。 */
  readBaseline(): ExtensionSafetyBaseline;
  /** エンジンごとのモデル一覧（工程の推奨値を求めるのに使う）。 */
  settings: Pick<SettingsProvider, 'snapshot' | 'claudeSnapshot'>;
  log: Logger;
  /**
   * runをまたいで教訓を蓄積する仕組み（Issue #1599）。**省略可能**で、省略時は
   * `record_lesson`ツール自体を出さない。`extension.ts`が拡張機能全体で共有する
   * 1インスタンスを渡す。
   */
  runNotes?: RunNotesStore;
  /**
   * エンジンの週次使用率（%）。自律改善の予算（Issue #2084）の判断に使う。省略時・分からないときは
   * `undefined`で、使用率では止めない。
   */
  weeklyUsagePct?: (engine: TaskRunEngine) => Promise<number | undefined>;
  /** `package.json`の`repository.url`。自己改善（Issue #2086）はこのrepoのrunでだけ行う。 */
  extensionRepositoryUrl?: string | undefined;
  /**
   * task runの質問をsession-hubへ公開する口の置き場（Issue #2135）。渡すと実体を入れる。
   * `extension.ts`はsession-hubを組み立てる時点でこの箱から読む。
   */
  pendingPort?: { current?: TaskRunPendingPort | undefined };
  /**
   * Mission ControlのRunsタブ（Issue #2150）の口の置き場。渡すと実体を入れる。`extension.ts`は
   * Mission Controlを組み立てる時点でこの箱から読む。
   */
  missionControlRuns?: { current?: McRunsPort | undefined };
  /** 失敗した実行回の会話を開く口（Issue #2413）。省略時はMission Controlから開けない。 */
  openFailedConversation?: (target: FailedConversationTarget) => Promise<string | undefined>;
  /** Markdownのチェックリストの取込（Issue #2423）の対応表の置き場。省略時はコマンドを登録しない。 */
  checklistState?: vscode.Memento;
  /** 通常チャットの会話を区切って振り返る画面（Issue #2123）。省略時は追わない。 */
  chatConversationHosts?: readonly ChatConversationHost[];
  /**
   * ワークフロー（YAML）のrun（Issue #2122）。渡すと、runの終了時に`kind: 'workflow'`の指標を
   * 記録し、task runと同じ振り返りに掛ける。
   */
  workflowRuns?: {
    store: Pick<WorkflowRunStore, 'onRunFinished'>;
    /** runのノードのprovider。週次使用率の判断に使う。 */
    providers(runId: string): readonly TaskRunEngine[];
    /** ワークフローの上限値（群分けの鍵）。ジョブごとのYAMLの値は入れない。 */
    limits(): Readonly<Record<string, number>>;
  };
}

/** 振り返り（Issue #2086）の状態・予算・記録の置き場。`<globalStorage>`の下。 */
const SELF_IMPROVE_DIR_NAME = 'self-improve';

/** 開けなかったOrchestratorを1件の通知にまとめる長さ。 */
const REOPEN_NOTICE_WAIT_MS = 3_000;

/**
 * オーケストレータモード（Issue #1505）の組み立てとコマンド登録。`extension.ts`はここを
 * 呼ぶだけにする。返したDisposableは呼び出し側が`context.subscriptions`へ積む。
 */
export function setupTaskRun(deps: TaskRunSetupDeps): vscode.Disposable[] {
  const { log, store } = deps;
  const ports: RoadmapRunForgePorts = { git: deps.git, cli: deps.cli };
  // Controller・Runner・View・Orchestratorは互いを参照するため、後から入れる箱を介して繋ぐ
  const holder: {
    controller?: TaskRunController;
    view?: TaskRunKanbanViewManager;
    orchestrator?: TaskRunOrchestrator;
    monitor?: ResourceMonitor;
  } = {};

  const executableFor = (engine: TaskRunEngine): string =>
    engine === 'claude' ? readClaudeConfig().executablePath : readConfig().executablePath;
  const warn = (message: string): void => log.warn(`[task run] ${message}`);
  // 工程・計画のReflex判定には中断の口が無い
  const reflexDeps = (engine: TaskRunEngine) =>
    // オーケストレータの工程は特定の会話の内容を送らない
    reflexJudgeDeps(engine, 'cloud', executableFor(engine), warn, undefined);
  const modelCatalog = (engine: TaskRunEngine) =>
    engine === 'claude'
      ? { models: deps.settings.claudeSnapshot().models, fallbackEfforts: CLAUDE_EFFORTS }
      : { models: deps.settings.snapshot().models, fallbackEfforts: FALLBACK_EFFORTS };

  // 回答者判定の結果（Issue #1819）。基準の文言・閾値を実際の判定結果から調整できるよう残す
  const logAnswerer = (message: string): void => log.info(`[task run] ${message}`);
  const { judgeByReflex, judgeStageQuestionByReflex, judgeAnswerer } = createStageReflexJudges({
    reflexDeps,
    canDecide: (runId) => orchestrator.canDecide(runId),
    logInfo: logAnswerer,
  });
  const judgeTurnEnd = async (
    runId: string,
    lastMessage: string,
    completionReport?: string,
  ): Promise<AnswererVerdict> => {
    const settings = readAnswererJudgeConfig();
    const engine = controller.find(runId)?.engine;
    return settings.enabled && engine !== undefined
      ? judgeTurnEndAnswerer(
          reflexDeps(engine),
          lastMessage,
          settings.threshold,
          logAnswerer,
          completionReport,
        )
      : ANSWERER_USER_FALLBACK;
  };
  // OrchestratorのAskUserQuestion（Issue #1763）。1回に複数の問いがあれば1問ずつ判定し、
  // すべてオーケストレーターが決めてよいときだけ`orchestrator`とする
  const judgeAskUserQuestion = async (
    runId: string,
    questions: readonly AskUserQuestionItem[],
  ): Promise<AnswererVerdict> => {
    const settings = readAnswererJudgeConfig();
    const engine = controller.find(runId)?.engine;
    if (!settings.enabled || engine === undefined || questions.length === 0) {
      return ANSWERER_USER_FALLBACK;
    }
    const verdicts = await Promise.all(
      questions.map((q) =>
        judgeQuestionAnswerer(
          reflexDeps(engine),
          {
            source: 'orchestrator',
            route: 'askUserQuestion',
            question: q.question,
            options: q.options.map((o) =>
              o.description === '' ? o.label : `${o.label}（${o.description}）`,
            ),
          },
          settings.threshold,
          logAnswerer,
        ),
      ),
    );
    return verdicts.find((v) => v.kind !== 'orchestrator') ?? verdicts[0] ?? ANSWERER_USER_FALLBACK;
  };
  // ユーザーの判断待ちの質問にOrchestratorが答えようとしたとき（Issue #1763）。回答案を根拠へ添えて
  // 工程セッションの質問として判定し直す。危険語を含めば判定器がユーザーを返す
  const judgeQuestionAnswerByOrchestrator = async (
    target: QuestionAwaitingAnswer,
    answer: string,
  ): Promise<AnswererVerdict> => {
    const settings = readAnswererJudgeConfig();
    if (!settings.enabled) {
      return ANSWERER_USER_FALLBACK;
    }
    return judgeQuestionAnswerer(
      reflexDeps(target.engine),
      {
        source: 'stageSession',
        route: 'questionAnswer',
        question: target.question,
        reason: target.reason,
        options: target.options,
        evidence: [
          target.evidence,
          target.escalationNote,
          target.reflexSummary === undefined
            ? undefined
            : `これまでの判定: ${target.reflexSummary}`,
          `オーケストレーターの回答案: ${answer}`,
        ]
          .filter((line) => line !== undefined)
          .join('\n'),
      },
      settings.threshold,
      logAnswerer,
    );
  };

  // Orchestratorの`stop_stage`（Issue #1771）。worktreeとブランチは残るため、止めてよいかを
  // 回答者判定にかける。Orchestratorが書いた理由は判断の材料として渡す
  const judgeStopStage = async (
    runId: string,
    taskId: string,
    reason: string | undefined,
  ): Promise<AnswererVerdict> => {
    const settings = readAnswererJudgeConfig();
    const run = controller.find(runId);
    const task = run === undefined ? undefined : getTask(run, taskId);
    if (!settings.enabled || run === undefined || task === undefined) {
      return ANSWERER_USER_FALLBACK;
    }
    return judgeQuestionAnswerer(
      reflexDeps(run.engine),
      {
        source: 'orchestrator',
        route: 'stopStage',
        question:
          `タスク${taskId}「${sanitizeInlineText(task.title, 200)}」の工程を止めてよいか` +
          '（worktreeとブランチは残り、後でやり直せる）',
        reason,
        options: ['止める', '止めない'],
      },
      settings.threshold,
      logAnswerer,
    );
  };

  // オーケストレータモードの接続もツールの実利用率を数える（Issue #2188。通常の会話と同じ形）
  const questionServer = new RoadmapQuestionMcpServer({
    logWarn: warn,
    toolUsageMetrics: { enabled: readToolUsageMetricsEnabled, log: (line) => log.info(line) },
  });

  const observation = createStageObservationPorts(ports);

  // runごとのウィンドウ専有権（Issue #1628）。廃止したロードマップ実行の`roadmapRunLease.ts`をrunId単位へ移植
  const lease = new TaskRunLeaseManager({
    dir: path.join(sessionHubRoot(deps.globalStorageDir), TASK_LEASE_DIR_NAME),
    owner: {
      windowId: deps.windowId,
      hostname: os.hostname(),
      hostIdentity: computeHostIdentity(),
      pid: process.pid,
    },
    onLost: (runId, holderLease) => holder.controller?.handleLeaseLost(runId, holderLease),
    log: warn,
  });

  // runの終了時に指標を記録する（Issue #2081）。終了の経路はどれもstoreの更新を通る
  const recordRunMetrics = createRunMetricsRecorder({
    dir: path.join(deps.globalStorageDir, RUN_METRICS_DIR_NAME),
    extensionVersion: deps.extensionVersion,
    claudeHome: path.join(os.homedir(), '.claude'),
    limits: {
      stageMaxIterations: TASK_STAGE_MAX_ITERATIONS,
      maxReviewRounds: MAX_REVIEW_ROUNDS,
      maxAutoRetries: MAX_AUTO_RETRIES,
      maxGatesPerTask: MAX_GATES_PER_TASK,
    },
    log: warn,
  });
  // 指標を記録した後に振り返る（Issue #2086）。予算（Issue #2084）は振り返りの中で判断し、記録に残す
  const retrospective = new RunRetrospective({
    stateDir: path.join(deps.globalStorageDir, SELF_IMPROVE_DIR_NAME),
    metricsDir: path.join(deps.globalStorageDir, RUN_METRICS_DIR_NAME),
    runNotes: deps.runNotes,
    forge: createGithubRetrospectiveForge(ports),
    ownRepo: parseGithubRepo(deps.extensionRepositoryUrl),
    plugin: () => {
      const settings = readPluginRoadmapSettings();
      if (!isPluginRepoName(settings.repo)) {
        return undefined;
      }
      return {
        repo: settings.repo,
        forge: createGithubPluginRoadmapForge(ports, os.homedir()),
        installedCommit: () => readSyncedCommit(settings.syncedCommitFile),
      };
    },
    budgetConfig: () => normalizeConfig(readSelfImproveBudgetRaw()),
    sources: () => normalizeRetrospectiveSources(readSelfImproveSourcesRaw()),
    weeklyUsagePct: async (engine) => deps.weeklyUsagePct?.(engine),
    now: () => Date.now(),
    log: (message) => log.info(message),
  });
  store.onRunFinished = (run) => {
    void recordRunMetrics(run).then(() => retrospective.onRunFinished(taskRunSummary(run)));
  };
  store.onProgressSaved = (prev, next) => {
    if (!htmlReportEnabled()) return;
    const report = buildTaskRunReport(prev, next);
    if (report !== undefined) {
      reportRun(next.runId, report.events, report.summary);
    }
  };
  // 通常チャットの会話の区切りも同じ振り返りへ渡す（Issue #2123）
  const chatRetrospective = setupChatRetrospective({
    hosts: deps.chatConversationHosts ?? [],
    retrospective,
    runNotes: deps.runNotes,
    globalStorageDir: deps.globalStorageDir,
    extensionVersion: deps.extensionVersion,
    log: warn,
  });
  // ワークフローのrunも終了時に指標を記録して振り返る（Issue #2122）。振り返るのは新しい終わり
  // （finishedAt）の指標を書いたときだけ。再開して終わり直したrunは振り返り直し、同じ終わりの
  // 再通知では振り返らない（Issue #2129）
  const workflowRuns = deps.workflowRuns;
  if (workflowRuns !== undefined) {
    const recordWorkflowRunMetrics = createWorkflowRunMetricsRecorder({
      dir: path.join(deps.globalStorageDir, RUN_METRICS_DIR_NAME),
      extensionVersion: deps.extensionVersion,
      claudeHome: path.join(os.homedir(), '.claude'),
      limits: () => workflowRuns.limits(),
      providers: (runId) => workflowRuns.providers(runId),
      log: warn,
    });
    workflowRuns.store.onRunFinished = (run) => {
      void recordWorkflowRunMetrics(run).then((summary) =>
        summary === undefined ? undefined : retrospective.onRunFinished(summary),
      );
    };
  }

  // 最適化のループ（Issue #2111）。試行のセッションはClaudeならsandboxを確かめてから起動する
  const trialSandboxProbe = new ClaudeSandboxProbe(
    nodeSandboxProbePorts(() => executableFor('claude')),
    log,
  );
  const optimizeLoop = new OptimizeLoopHost({
    storageDir: deps.globalStorageDir,
    cli: deps.cli,
    trialEngine: async (engine, settings) => {
      const base = {
        engine,
        executable: executableFor(engine),
        model: settings.model,
        ...(settings.effort === undefined ? {} : { effort: settings.effort }),
      };
      if (engine !== 'claude') {
        // 設定`codexHome`を試行の`codex exec`にも効かせる（app-serverと同じホストを見る。Issue #2427）
        return {
          ...base,
          codexEnv: () => codexSpawnEnv({ configuredHome: readConfig().codexHome }),
        };
      }
      const probed = await trialSandboxProbe.check();
      if (!probed.ok) {
        throw new Error(`試行のセッションのsandboxを使えない: ${probed.reason}`);
      }
      return { ...base, claudeSandbox: probed.environment };
    },
    // 反証役（Issue #2108）。会話もツールも持たない新規のheadless CLIで判定させる
    refuter: (trialEngine) => {
      const settings = readTaskRunOptimizeRefuter();
      return createRefuter({
        trialEngine,
        setting: settings.engine,
        run: (engine, prompt, signal) =>
          runHeadlessPromptDetailed(
            {
              provider: engine,
              // 最適化の反証役は会話を持たない（会話の内容は送らない）
              conversationInference: 'cloud',
              executable: executableFor(engine),
              model: settings.model !== '' ? settings.model : engine === 'claude' ? 'sonnet' : '',
              timeoutMs: REFUTER_TIMEOUT_MS,
              logWarn: warn,
              kind: '最適化の反証役',
              // 長く走るので、工程を止めて待たせるReflexの判定を順番待ちで追い越させる
              priority: 'background',
              ...(signal === undefined ? {} : { signal }),
            },
            prompt,
          ),
      });
    },
    limits: () => readTaskRunOptimizeLimits(),
    usageThresholdPct: () => normalizeConfig(readSelfImproveBudgetRaw()).weeklyUsageThresholdPct,
    weeklyUsagePct: async (engine) => deps.weeklyUsagePct?.(engine),
    log: warn,
  });

  const runner = new TaskStageRunner({
    hosts: deps.hosts,
    optimizeLoop,
    store,
    drive: {
      canDrive: async (runId) => lease.holds(runId) || (await lease.acquire(runId)).ok,
      holds: (runId) => lease.holds(runId),
    },
    mergeKeys: new TaskRunMergeKeys(),
    worktreeQueue: deps.worktreeQueue,
    git: deps.git,
    fs: nodeWorktreeFileSystem,
    observation,
    issueFiling: createIssueFilingPorts(ports, nodeForgeFileSystem),
    // implement・reviewの工程へIssueのコメントを添える（Issue #2673）
    readIssue: createIssueReader(ports),
    resolveBaseCommit: (root) => resolveRoadmapBaseCommit(ports, root),
    sessionConfig: (engine) => deps.sessionConfig(engine),
    autoApprove: () => deps.readBaseline().allowAutoApprove,
    checkSelfImproveMerge: (root, prNumber, options) =>
      checkSelfImproveMerge(ports, root, prNumber, options),
    maxIterations: TASK_STAGE_MAX_ITERATIONS,
    maxParallelPerFolder: readTaskRunMaxParallelPerFolder,
    startGate: {
      policy: () => holder.monitor?.startPolicy ?? 'unrestricted',
      tryAcquireLivenessLane: () => holder.monitor?.tryAcquireLivenessLane() === true,
      releaseLivenessLane: () => holder.monitor?.releaseLivenessLane(),
    },
    lowPriority: readTaskRunLowPriorityEnabled,
    mcpServer: questionServer,
    // Reflexモードが無効なら判定せず、すべての質問と関門をユーザーへ回す
    judgeQuestion: judgeStageQuestionByReflex,
    judgeGate: judgeByReflex,
    judgeAnswerer,
    applyPendingReload: (runId) =>
      holder.controller?.applyPendingReload(runId) ?? Promise.resolve(true),
    onRunChanged: (run) => holder.controller?.handleRunChanged(run),
    onTaskMerged: (runId, taskId) => holder.controller?.handleTaskMerged(runId, taskId),
    onWarning: (runId, taskId, message) => warn(`${runId} ${taskId}: ${message}`),
    logInfo: logAnswerer,
    autoResumeAfterReload: readTaskRunAutoResumeAfterReloadEnabled,
    ...(deps.runNotes === undefined ? {} : { runNotes: deps.runNotes }),
  });

  // 設定が無効なら判定せず、計画提案は常に承認待ちにする（判定器と閾値は`planReflexReview.ts`のもの）。
  // 他のReflex判定と同じく、Reflexモードの親スイッチがOFFなら判定しない（Issue #1713）
  const planAutoApprove = (engine: TaskRunEngine) =>
    readTaskRunPlanAutoApproveEnabled()
      ? {
          reflex: reflexDeps(engine),
          threshold: DEFAULT_PLAN_APPROVE_THRESHOLD,
        }
      : undefined;
  // Orchestratorの`approve_plan`の審査（Issue #1763）。Reflexモードが有効なら`planAutoApprove`の設定に関わらず審査する
  const planReview = (engine: TaskRunEngine) =>
    readReflexEnabled()
      ? { reflex: reflexDeps(engine), threshold: DEFAULT_PLAN_APPROVE_THRESHOLD }
      : undefined;

  const controller = new TaskRunController({
    store,
    runner,
    modelCatalog,
    planAutoApprove,
    planReview,
    // 計画を承認する主体（Issue #2073）。既定のhumanでは従来どおり
    planApprovalMode: () => readTaskRunPlanApprovalMode(),
    // 終了レビューからの再計画の受付（Issue #2194）
    endReview: () => readTaskRunEndReviewConfig(),
    // 判断待ちの工程を推奨値で自動開始する（Issue #2031）。設定はエンジンに依らない
    autoStartStages: () => readTaskRunAutoStartStagesEnabled(),
    // 再読み込みの後、runを一時停止せず続きから進める（Issue #2225）
    autoResumeAfterReload: () => readTaskRunAutoResumeAfterReloadEnabled(),
    // 関門の判断の審査（Issue #1787）も計画の審査と同じReflexの設定で行う
    gateReview: planReview,
    recommendStageSettings: async (engine, input) => {
      const current =
        engine === 'claude'
          ? { model: readClaudeConfig().claude.model, effort: readClaudeConfig().claude.effort }
          : { model: readConfig().codex.model, effort: readConfig().codex.reasoningEffort };
      const { models, fallbackEfforts } = modelCatalog(engine);
      const choice = await proposeHandoffModelSettings(current, input, {
        provider: engine,
        // オーケストレータの工程の推奨で、特定の会話の内容は送らない
        conversationInference: 'cloud',
        executable: executableFor(engine),
        models,
        fallbackEfforts,
        logWarn: warn,
        target: 'stage',
      });
      return {
        model: choice.settings.model,
        effort: choice.settings.effort,
        reasons: choice.reasons,
      };
    },
    observation,
    roadmap: createTaskRunRoadmapPort(ports),
    readIssue: createIssueReader(ports),
    lease,
    pathExists: async (target) => {
      try {
        await fsPromises.stat(target);
        return true;
      } catch (e: unknown) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          return false;
        }
        // 一時的なI/Oエラー（NFSのESTALE等）を「消えた」と誤判定しない
        throw e;
      }
    },
    log: (message) => log.info(message),
  });
  holder.controller = controller;
  if (deps.pendingPort !== undefined) {
    deps.pendingPort.current = {
      list: (windowId) =>
        listTaskRunPendingItems(store.list(), (runId) => lease.holds(runId), windowId),
      answer: (runId, taskId, questionId, answer) =>
        controller.answerQuestion(runId, taskId, questionId, answer),
      onDidChange: (listener) => controller.onTransition(() => listener()),
    };
  }

  const orchestrator = new TaskRunOrchestrator({
    hosts: deps.hosts,
    controller,
    server: questionServer,
    confirmAnswer: confirmOrchestratorAnswer,
    confirmGateResolution: confirmOrchestratorGateResolution,
    confirmPlanApproval: confirmOrchestratorPlanApproval,
    // Orchestratorは`resume_run`・`start_run`の処理の中で自分で開く（Issue #1620）
    showKanban: (runId) => holder.view?.show(runId),
    onDidChange: () => holder.view?.refresh(),
    log: (message) => log.warn(message),
    judgeTurnEndAnswerer: judgeTurnEnd,
    judgeAskUserQuestionAnswerer: judgeAskUserQuestion,
    judgeQuestionAnswerByOrchestrator,
    judgeStopStageAnswerer: judgeStopStage,
    // 終了レビュー（Issue #2194）。判定は他のReflex判定と同じくReflexモードの親スイッチがOFFなら走らせない
    endReview: {
      config: () => readTaskRunEndReviewConfig(),
      judge: async (run) =>
        readReflexEnabled()
          ? judgeEndReview(reflexDeps(run.engine), run)
          : { kind: 'skipped' as const },
    },
    ...(deps.runNotes === undefined ? {} : { runNotes: deps.runNotes }),
    readIssue: createIssueReader(ports),
    startSelfImproveRun: (self, issueNumber) =>
      retrospective.startSelfImprove({
        workspaceRoot: self.workspaceRoot,
        engine: self.engine,
        issueNumber,
        runsInFolder: () => controller.listInFolder(self.workspaceRoot),
        start: async (title) => {
          const started = await controller.startRun({
            workspaceRoot: self.workspaceRoot,
            engine: self.engine,
            maxParallel: 1,
            title,
            parallel: true,
          });
          if (!started.ok) {
            return started;
          }
          const n = String(issueNumber);
          const plan = await controller.proposePlan(started.runId, {
            tasks: [
              {
                id: 'T1',
                title,
                summary: `自己改善Issue #${n}の本文（改善の内容・事前登録）に従って実装する。`,
                acceptanceCriteria: [
                  `Issue #${n}の改善の内容だけを入れ、保護パスに触れない`,
                  `PRにself-improveラベルを付け、本文に「Closes #${n}」を入れる`,
                ],
                dependsOn: [],
                existingIssueNumber: issueNumber,
              },
            ],
          });
          return {
            ok: true as const,
            runId: started.runId,
            message: plan.ok
              ? `自己改善#${n}のrun（runId=${started.runId}）を作り、計画を提案しました`
              : `自己改善#${n}のrun（runId=${started.runId}）を作りました。計画は受け付けられませんでした: ${plan.message}`,
          };
        },
      }),
    resourceLines: (runId) =>
      formatResourceLines(holder.monitor?.snapshot, runId, holder.monitor?.sampleFailure),
    startPolicy: () => holder.monitor?.startPolicy ?? 'unrestricted',
  });
  holder.orchestrator = orchestrator;

  // 動いているrunがある間だけCPUとメモリを計り、状態が変わったらOrchestratorへ知らせる（Issue #1629）
  let lastStartPolicy: StartPolicy = 'unrestricted';
  const monitor = new ResourceMonitor({
    sampler: new ResourceSampler(),
    hasActiveRuns: () => store.list().some((r) => isTaskRunActive(r)),
    listStageProcesses: () => runner.listStageProcesses(),
    thresholds: readTaskRunResourceThresholds,
    intervalMs: readTaskRunResourceIntervalMs,
    onLevelChanged: (prev, snapshot) => {
      log.info(
        `[task run] 資源の状態: CPU ${prev?.cpuLevel ?? 'ok'} -> ${snapshot.cpuLevel}` +
          `（${snapshot.cpu.method}） / メモリ ${prev?.memoryLevel ?? 'ok'} -> ${snapshot.memoryLevel}` +
          ` / 新規開始 ${snapshot.startPolicy}`,
      );
    },
    // 下がった側は続いてから知らせる（Issue #1981）。pauseの効果はrunの工程で変わるため、本文はrunごとに作る（Issue #1807）
    onNotify: (prev, snapshot) => {
      orchestrator.notifyResourcePressure((runId) => describeResourceChange(prev, snapshot, runId));
    },
    onSampled: (snapshot) => {
      // 保留していた開始（start_stageで受け付けた工程と再開待ちの工程）を、今の扱いで始められる分だけ
      // 始める。扱いが変わったときに加え、例外の1本の間は60秒の間隔が空くのを計測ごとに確かめる（Issue #1807）
      const policy = snapshot.startPolicy;
      const changed = policy !== lastStartPolicy;
      lastStartPolicy = policy;
      if (policy !== 'hold' && (changed || policy === 'liveness')) {
        void runner.pumpAll().catch((e: unknown) => warn(`保留した工程の開始に失敗: ${String(e)}`));
      }
    },
    log: (message) => log.warn(message),
  });
  holder.monitor = monitor;

  const finishRun = async (runId: string): Promise<ControllerResult> => {
    const result = await controller.finishRun(runId);
    if (result.ok) {
      await orchestrator.close(runId);
    }
    return result;
  };

  const suspendRun = async (runId: string): Promise<ControllerResult> => {
    const result = await controller.suspendRun(runId);
    if (result.ok) {
      await orchestrator.close(runId);
    }
    return result;
  };

  // Orchestratorは新しい世代で開く（リロード後の開き直しと同じ経路。新しい世代はget_run_stateで状態を取り直す）
  const resumeRun = async (
    runId: string,
    options?: { parallel?: boolean },
  ): Promise<ControllerResult> => {
    const result = await controller.resumeRun(runId, options);
    if (result.ok) {
      showRun(view, orchestrator, runId);
    }
    return result;
  };

  const view = new TaskRunKanbanViewManager({
    controller,
    orchestrator,
    revealStage: (runId, taskId) => runner.revealStageSession(runId, taskId),
    readOptimizeTrials: (runId, taskId) => optimizeLoop.readTrials(runId, taskId),
    finishRun,
    suspendRun,
    resumeRun,
    log,
  });
  holder.view = view;
  if (deps.reportTarget) deps.reportTarget.kanban = () => view.activeReportTarget();

  // 動いているrunはOrchestratorのタブも合わせる。中断中・終了したrunはKanbanだけに出す（Issue #1561）
  const switchToRun = (runId: string): void => {
    const run = controller.find(runId);
    if (run !== undefined && isTaskRunActive(run)) {
      showRun(view, orchestrator, runId);
    } else {
      view.show(runId);
    }
  };

  // 通知が出ただけでは見ているrunを変えない。「Kanbanを開く」を押したときだけ切り替える
  const transitions = controller.onTransition((prev, next) => {
    monitor.refresh();
    orchestrator.handleRunTransition(prev, next);
    view.refresh();
    notifyTransition(prev, next, () => switchToRun(next.runId));
  });

  const roadmapStartDeps = (engineHint: TaskRunEngine | undefined): RoadmapRunStartDeps => ({
    controller,
    git: deps.git,
    cli: deps.cli,
    log,
    askSettings: (defaultTitle) => askRunSettings(engineHint, defaultTitle, ROADMAP_TITLE_PROMPT),
    resumeRun: (runId) => resumeRun(runId, { parallel: true }),
    showRun: (runId) => showRun(view, orchestrator, runId),
    ...(deps.claudeProfileExists === undefined
      ? {}
      : { claudeProfileExists: deps.claudeProfileExists }),
  });

  if (deps.missionControlRuns !== undefined) {
    deps.missionControlRuns.current = createMcRunsPort({
      controller,
      view,
      orchestrator,
      git: deps.git,
      cli: deps.cli,
      log,
      switchToRun,
      roadmapStartDeps: (engine) => roadmapStartDeps(engine),
      defaultMaxParallel: readTaskRunMaxParallelPerFolder,
      ...(deps.openFailedConversation === undefined
        ? {}
        : { openFailedConversation: deps.openFailedConversation }),
    });
  }

  if (deps.supersededSessions !== undefined) {
    deps.supersededSessions.isSuperseded = (id) => orchestrator.isSupersededSessionRef(id);
  }
  // 自動再開したrunのOrchestratorを開き直す（Issue #2225）。開けなくてもrunは止めない
  // 失敗はrunごとに出さず、最初の失敗から短い間に続いた分を1件にまとめる（Issue #2338）。復元全体の
  // 完了は待たない。後片付けや他のrunが終わらないと、確定した失敗まで知らせられなくなるため
  let failedReopens = 0;
  let reopenNotice: ReturnType<typeof setTimeout> | undefined;
  const notifyNotReopened = (): void => {
    const subject = failedReopens === 1 ? 'Orchestrator' : `${failedReopens}件のOrchestrator`;
    failedReopens = 0;
    reopenNotice = undefined;
    void vscode.window.showWarningMessage(
      `再読み込み後に${subject}を開けませんでした。Kanbanから開き直してください。`,
    );
  };
  const reopenOrchestrator = async (runId: string): Promise<void> => {
    const opened = await orchestrator.openAfterReload(runId).catch((e: unknown) => {
      warn(`${runId}のOrchestratorの開き直しに失敗: ${String(e)}`);
      return false;
    });
    if (opened) return;
    warn(`${runId}のOrchestratorを再読み込み後に開けませんでした`);
    failedReopens += 1;
    reopenNotice ??= setTimeout(notifyNotReopened, REOPEN_NOTICE_WAIT_MS);
  };

  void controller
    .restore({ onResumed: (runId) => void reopenOrchestrator(runId) })
    .then(() => monitor.refresh())
    .catch((e: unknown) => {
      warn(`再読み込み後の復元に失敗: ${String(e)}`);
    });

  return [
    transitions,
    chatRetrospective,
    { dispose: () => monitor.dispose() },
    { dispose: () => clearTimeout(reopenNotice) },
    // 専有権の空きを待つ試し直しは、専有権を手放す前に止める
    { dispose: () => controller.dispose() },
    { dispose: () => lease.dispose() },
    { dispose: () => runner.dispose() },
    // Orchestratorはトークンを外してからセッションを閉じるため、サーバより先に片付ける
    { dispose: () => orchestrator.dispose() },
    { dispose: () => questionServer.dispose() },
    view,
    // ウィンドウを開き直した後にKanbanのタブを復元する（Issue #1775）
    vscode.window.registerWebviewPanelSerializer(TaskRunKanbanViewManager.viewType, {
      deserializeWebviewPanel: async (panel, state) => view.restorePanel(panel, state),
    }),
    vscode.commands.registerCommand('agent.taskRun.start', (engineHint?: unknown) =>
      startRunCommand(
        controller,
        view,
        orchestrator,
        { finish: finishRun, suspend: suspendRun },
        log,
        parseEngine(engineHint),
        (folder) =>
          startRoadmapRunCommand(roadmapStartDeps(parseEngine(engineHint)), folder, undefined),
      ),
    ),
    // ワークフローViewのロードマップ欄からはIssue番号を付けて呼ぶ（Issue #1623）
    vscode.commands.registerCommand(
      'agent.taskRun.startFromRoadmap',
      async (issueNumber?: unknown) => {
        const folder = await pickFolder();
        if (folder !== undefined) {
          await startRoadmapRunCommand(
            roadmapStartDeps(undefined),
            folder,
            parseIssueNumber(issueNumber),
          );
        }
      },
    ),
    // チャットのモデルが`start_roadmap_orchestrator`で起動する（Issue #2070）。QuickPickは出さない。
    // 引数は呼び出し元チャットのフォルダとengine。値は信用せず型を確かめる
    vscode.commands.registerCommand('agent.taskRun.startRoadmapFromChat', (raw?: unknown) => {
      const input = raw as
        | {
            folder?: unknown;
            engine?: unknown;
            issueNumber?: unknown;
            issueNumbers?: unknown;
            goal?: unknown;
            reason?: unknown;
            profileId?: unknown;
          }
        | undefined;
      const engine = parseEngine(input?.engine);
      if (typeof input?.folder !== 'string' || input.folder === '' || engine === undefined) {
        return { accepted: false, reason: 'フォルダとengineを指定してください' };
      }
      // 公開コマンドなので、開いているワークスペースフォルダの配下だけを受ける
      const folder = path.resolve(input.folder);
      const inWorkspace = (vscode.workspace.workspaceFolders ?? []).some((f) => {
        const rel = path.relative(f.uri.fsPath, folder);
        return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
      });
      if (!inWorkspace) {
        return { accepted: false, reason: '開いているワークスペースフォルダの外は指定できません' };
      }
      // goalは外部由来なので、ツール側で確かめていてもここで確かめ直して均す（Issue #2193）
      const goal = parseGoalInput(input.goal, 'start');
      if (!goal.ok) {
        return { accepted: false, reason: goal.message };
      }
      const issueNumbers = parseIssueNumbersInput(input.issueNumbers);
      if (!issueNumbers.ok) {
        return { accepted: false, reason: issueNumbers.reason };
      }
      // プロファイルはClaude Codeのrunだけ。値は信用せず、登録済みかを確かめ直す（Issue #2427）
      let profileId: string | undefined;
      if (input.profileId !== undefined) {
        if (
          engine !== 'claude' ||
          typeof input.profileId !== 'string' ||
          !isValidProfileId(input.profileId)
        ) {
          return {
            accepted: false,
            reason: 'profileはClaude CodeのプロファイルのIDで指定してください',
          };
        }
        profileId = input.profileId;
      }
      return startRoadmapRunFromChat(roadmapStartDeps(engine), {
        folder,
        engine,
        ...(profileId === undefined ? {} : { profileId }),
        issueNumber: parseIssueNumber(input.issueNumber),
        issueNumbers: issueNumbers.value,
        maxParallel: Math.min(readTaskRunMaxParallelPerFolder(), MAX_TASK_RUN_PARALLEL),
        goal: goal.value,
        goalReason:
          typeof input.reason === 'string'
            ? sanitizeInlineText(input.reason, GOAL_REASON_MAX_LENGTH)
            : undefined,
      });
    }),
    vscode.commands.registerCommand('agent.taskRun.kanban', () => view.show()),
    ...(deps.checklistState === undefined
      ? []
      : [
          vscode.commands.registerCommand('agent.taskRun.importChecklist', (target?: unknown) =>
            importChecklistCommand(
              {
                state: deps.checklistState!,
                find: (runId) => controller.find(runId),
                startRun: (input) => controller.startRun(input),
                proposePlan: (runId, raw, options) => controller.proposePlan(runId, raw, options),
                askSettings: (title) => askRunSettings(undefined, title),
                showKanban: (runId) => view.show(runId),
                pickFolder,
              },
              target instanceof vscode.Uri ? target : undefined,
            ),
          ),
        ]),
    vscode.commands.registerCommand('agent.taskRun.switch', () =>
      switchRunCommand(controller, view, switchToRun),
    ),
  ];
}

/**
 * runの一覧（Kanbanと同じ並び）から選んだrunをKanbanとOrchestratorへ出す。中断中のrunを選んだら、
 * 続けて再開するかを尋ねる（Issue #1561）。
 */
async function switchRunCommand(
  controller: TaskRunController,
  view: TaskRunKanbanViewManager,
  switchToRun: (runId: string) => void,
): Promise<void> {
  const { runs } = controller.board(undefined, currentWorkspaceFolders());
  if (runs.length === 0) {
    void vscode.window.showInformationMessage(
      'オーケストレータモード: runがありません。「オーケストレータモードを開始」で始めてください',
    );
    return;
  }
  const items: (vscode.QuickPickItem & { runId?: string })[] = [];
  let separated = false;
  for (const r of runs) {
    if (!r.inCurrentFolder && !separated) {
      items.push({ label: '他のフォルダ', kind: vscode.QuickPickItemKind.Separator });
      separated = true;
    }
    items.push({
      label: escapeCodicons(r.label),
      description: r.status,
      detail: r.workspaceRoot,
      runId: r.runId,
    });
  }
  const chosen = await vscode.window.showQuickPick(items, {
    title: '表示するrun',
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (chosen?.runId === undefined) {
    return;
  }
  const run = controller.find(chosen.runId);
  if (run === undefined) {
    void vscode.window.showWarningMessage(
      'オーケストレータモード: 選んだrunが見つかりません。もう一度一覧を開いてください',
    );
    return;
  }
  if (run.finishedAt === undefined && run.suspendedAt !== undefined) {
    view.show(run.runId);
    const choice = await vscode.window.showInformationMessage(
      `オーケストレータモード: 「${taskRunLabel(run)}」は中断中です。再開しますか？`,
      '再開する',
    );
    if (choice === '再開する') {
      await view.resumeRun(run.runId);
    }
    return;
  }
  switchToRun(run.runId);
}

/**
 * QuickPickの項目名は`$(name)`をcodiconとして描くため、人が付けたrunの名前に含まれる`$(`を
 * ゼロ幅スペースで切って文字のまま出す（Issue #1567）。
 */
function escapeCodicons(text: string): string {
  return text.replaceAll('$(', '$\u200B(');
}

function parseIssueNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function parseEngine(value: unknown): TaskRunEngine | undefined {
  return value === 'codex' || value === 'claude' ? value : undefined;
}

/**
 * 人の対応が要る遷移を通知する: 計画の承認待ちになった、ユーザー判断待ちの質問が増えた、
 * runが止まった（`stalled`）。
 */
function notifyTransition(prev: TaskRun | undefined, next: TaskRun, open: () => void): void {
  if (!isTaskRunActive(next)) {
    return;
  }
  // どのrunの通知かを名前で示す（Issue #1561）
  const prefix = `オーケストレータモード「${taskRunLabel(next)}」`;
  if (prev?.planStatus !== 'awaitingApproval' && next.planStatus === 'awaitingApproval') {
    notify(`${prefix}: 計画の承認待ちです。Kanbanで確かめて承認してください`, open);
  }
  const asked = newQuestionsAwaitingUser(prev, next);
  if (asked.length > 0) {
    notify(`${prefix}: ユーザー判断待ちの質問があります（${asked.join(', ')}）`, open);
  }
  const before = prev === undefined ? undefined : assessTaskRun(prev);
  const after = assessTaskRun(next);
  if (after.kind === 'stalled' && before?.kind !== 'stalled') {
    notify(`${prefix}: 止まりました。${describeStalled(after)}`, open);
  }
}

/** ユーザー判断待ちへ新しく変わった質問を持つタスク（表示用の`taskId`とタイトル）。 */
function newQuestionsAwaitingUser(prev: TaskRun | undefined, next: TaskRun): string[] {
  const awaiting = new Set<string>();
  for (const task of prev === undefined ? [] : listTasks(prev)) {
    for (const q of task.questions ?? []) {
      if (q.status === 'awaitingUser') {
        awaiting.add(q.questionId);
      }
    }
  }
  return listTasks(next)
    .filter((task) =>
      (task.questions ?? []).some(
        (q) => q.status === 'awaitingUser' && !awaiting.has(q.questionId),
      ),
    )
    .map((task) => `${task.taskId} ${sanitizeInlineText(task.title, NOTIFY_TITLE_MAX_LENGTH)}`);
}

function notify(message: string, open: () => void): void {
  void vscode.window.showWarningMessage(message, OPEN_KANBAN).then((choice) => {
    if (choice === OPEN_KANBAN) {
      open();
    }
  });
}

async function startRunCommand(
  controller: TaskRunController,
  view: TaskRunKanbanViewManager,
  orchestrator: TaskRunOrchestrator,
  closeRun: {
    finish(runId: string): Promise<ControllerResult>;
    suspend(runId: string): Promise<ControllerResult>;
  },
  log: Logger,
  engineHint: TaskRunEngine | undefined,
  startFromRoadmap: (folder: string) => Promise<void>,
): Promise<void> {
  const folder = await pickFolder();
  if (folder === undefined) {
    return;
  }
  const source = await pick('始め方', [
    ['free', '自由な指示から始める（Orchestratorと話して計画を作ります）'],
    ['roadmap', 'ロードマップIssueから始める（今回の成果と対象を提案します）'],
  ] as const);
  if (source === undefined) {
    return;
  }
  if (source === 'roadmap') {
    await startFromRoadmap(folder);
    return;
  }
  // 動いているrunがあると`startRun`はそれを返すため、新しく始めたいなら並行して始めるか、先に終えるか
  // 中断する（Issue #1558、#1560、#1562）。入れ替えは動いているrunが1本のときだけ選べる
  const active = controller.listActive(folder);
  let startParallel = false;
  if (active.length > 0) {
    const only = active.length === 1 ? active[0] : undefined;
    const action = await pick(
      only === undefined
        ? `このフォルダには動いているrunが${String(active.length)}本あります`
        : 'このフォルダには動いているrunがあります',
      activeRunActions(active.length),
    );
    if (action === undefined) {
      return;
    }
    if (action === 'open') {
      const runId =
        only?.runId ??
        (await pick<string>(
          '開くrun',
          active.map((r): [string, string] => [r.runId, escapeCodicons(taskRunLabel(r))]),
        ));
      if (runId !== undefined) {
        showRun(view, orchestrator, runId);
      }
      return;
    }
    if (action === 'parallel') {
      startParallel = true;
    } else if (only !== undefined) {
      const closed = await closeRun[action](only.runId);
      if (!closed.ok) {
        log.warn(`[task run] ${closed.message}`);
        void vscode.window.showErrorMessage(`オーケストレータモード: ${closed.message}`);
        return;
      }
    }
  }
  const settings = await askRunSettings(engineHint, undefined);
  if (settings === undefined) {
    return;
  }
  const outcome = await controller.startRun({
    workspaceRoot: folder,
    ...settings,
    parallel: startParallel,
  });
  if (!outcome.ok) {
    log.warn(`[task run] ${outcome.message}`);
    void vscode.window.showErrorMessage(`オーケストレータモード: ${outcome.message}`);
    return;
  }
  if (outcome.reused) {
    void vscode.window.showInformationMessage(
      'このフォルダには動いているrunがあるため、それを開きます（選んだCLI・並列上限・名前は使いません）',
    );
  }
  showRun(view, orchestrator, outcome.runId);
}

const FREE_TITLE_PROMPT = '空のままEnterで開始時刻とCLIを名前にします。後でKanbanから変えられます';
const ROADMAP_TITLE_PROMPT =
  '番号と短縮IDの後に表示します。このままか空なら、成果の承認後はその成果を表示します。後でKanbanから変えられます';

/** 新しいrunのCLI・並列上限・名前を尋ねる。`defaultTitle`は名前の入力欄へ入れておく。 */
async function askRunSettings(
  engineHint: TaskRunEngine | undefined,
  defaultTitle: string | undefined,
  titlePrompt: string = FREE_TITLE_PROMPT,
): Promise<RunSettings | undefined> {
  const engines: [TaskRunEngine, string][] = [
    ['codex', 'Codex'],
    ['claude', 'Claude Code'],
  ];
  // 呼び出し元のチャットのエンジンを先頭に出す
  const ordered = engineHint === 'claude' ? [...engines].reverse() : engines;
  const engine = await pick<TaskRunEngine>('Orchestratorと工程セッションに使うCLI', ordered);
  if (engine === undefined) {
    return undefined;
  }
  const parallelItems = Array.from({ length: MAX_TASK_RUN_PARALLEL }, (_, i) => String(i + 1));
  const parallel = await vscode.window.showQuickPick(parallelItems, {
    title: '並列上限（同時に動かす工程セッションの数）',
  });
  if (parallel === undefined) {
    return undefined;
  }
  const title = await vscode.window.showInputBox({
    title: 'runの名前（Kanbanの一覧と通知に出します）',
    prompt: titlePrompt,
    ...(defaultTitle === undefined ? {} : { value: defaultTitle }),
    validateInput: validateTaskRunTitleInput,
  });
  if (title === undefined) {
    return undefined;
  }
  return { engine, maxParallel: Number(parallel), title };
}

function showRun(
  view: TaskRunKanbanViewManager,
  orchestrator: TaskRunOrchestrator,
  runId: string,
): void {
  view.show(runId);
  // Kanbanを左の列に出してから、右の列にOrchestratorを開く（開いていれば前面へ出す）
  void orchestrator.open(runId).then((opened) => {
    if (!opened) {
      void vscode.window.showWarningMessage(
        'オーケストレータモード: Orchestratorを開けませんでした。Kanbanの「Orchestratorを開く」で開き直せます',
      );
    }
  });
}

/** Orchestratorが`answer_question`で渡そうとしている回答を、人に確かめる。 */
async function confirmOrchestratorAnswer(input: {
  taskId: string;
  title: string;
  question: string;
  answer: string;
}): Promise<boolean> {
  const detail = [
    `${input.taskId} ${sanitizeInlineText(input.title, CONFIRM_TITLE_MAX_LENGTH)}`,
    '',
    `質問: ${sanitizeInlineText(input.question, CONFIRM_TEXT_MAX_LENGTH)}`,
    '',
    // 回答は渡す本文そのものを見せる（切り詰めると確かめていない部分が通る）
    `回答: ${input.answer}`,
  ].join('\n');
  const choice = await vscode.window.showWarningMessage(
    'Orchestratorがこの回答を工程セッションへ渡そうとしています。あなたの答えと一致していれば「回答する」を押してください',
    { modal: true, detail },
    '回答する',
  );
  return choice === '回答する';
}

/** Orchestratorが`resolve_gate`で渡そうとしている関門の判断を、人に確かめる。 */
async function confirmOrchestratorGateResolution(input: {
  taskId: string;
  title: string;
  detail: string;
  choiceLabel: string;
  reflexSummary: string | undefined;
}): Promise<boolean> {
  const detail = [
    `${input.taskId} ${sanitizeInlineText(input.title, CONFIRM_TITLE_MAX_LENGTH)}`,
    '',
    `関門: ${sanitizeInlineText(input.detail, CONFIRM_TEXT_MAX_LENGTH)}`,
    '',
    `判断: ${input.choiceLabel}`,
    '',
    input.reflexSummary === undefined
      ? 'Reflex: 審査していません（無効、または人だけが選べる判断）'
      : `Reflex: ${sanitizeInlineText(input.reflexSummary, CONFIRM_TEXT_MAX_LENGTH)}`,
  ].join('\n');
  const choice = await vscode.window.showWarningMessage(
    'Orchestratorがこの判断で関門を決着させようとしています。あなたの判断と一致していれば「決着させる」を押してください',
    { modal: true, detail },
    '決着させる',
  );
  return choice === '決着させる';
}

/** Orchestratorが`approve_plan`で承認しようとしている計画のうち、Reflexが妥当と判定しなかったものを人に確かめる。 */
async function confirmOrchestratorPlanApproval(input: {
  runLabel: string;
  taskCount: number;
  reflexSummary: string | undefined;
}): Promise<boolean> {
  const detail = [
    `${sanitizeInlineText(input.runLabel, CONFIRM_TITLE_MAX_LENGTH)}（タスク${String(input.taskCount)}件）`,
    '',
    input.reflexSummary === undefined
      ? 'Reflex: 無効のため審査していません'
      : `Reflex: ${sanitizeInlineText(input.reflexSummary, CONFIRM_TEXT_MAX_LENGTH)}`,
    '',
    '計画の中身はKanbanで確かめてください',
  ].join('\n');
  const choice = await vscode.window.showWarningMessage(
    'Orchestratorが計画を承認しようとしています。Kanbanの計画を確かめ、承認してよければ「承認する」を押してください',
    { modal: true, detail },
    '承認する',
  );
  return choice === '承認する';
}

type ActiveRunAction = 'parallel' | 'open' | 'suspend' | 'finish';

/**
 * 同じフォルダに動いているrunがあるときに、新しいrunの始め方として出す選択肢。
 * 既存のrunの中断・終了による入れ替えは、動いているrunが1本のときだけ出す。
 */
function activeRunActions(activeCount: number): [ActiveRunAction, string][] {
  const actions: [ActiveRunAction, string][] = [
    [
      'parallel',
      '既存のrunと並行して新しく始める（工程セッションの数はフォルダ全体で設定`agent.taskRun.maxParallelPerFolder`まで）',
    ],
    ['open', activeCount === 1 ? '既存のrunを開く' : '既存のrunを選んで開く'],
  ];
  if (activeCount === 1) {
    actions.push(
      [
        'suspend',
        '既存のrunを中断して新しく始める（動いている工程セッションとOrchestratorを止めます。中断したrunは後で再開できます）',
      ],
      [
        'finish',
        '既存のrunを終えて新しく始める（動いている工程セッションとOrchestratorを止めます）',
      ],
    );
  }
  return actions;
}

async function pickFolder(): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    void vscode.window.showErrorMessage(
      'オーケストレータモード: フォルダを開いてから実行してください',
    );
    return undefined;
  }
  if (folders.length === 1) {
    return folders[0]?.uri.fsPath;
  }
  const folder = await vscode.window.showWorkspaceFolderPick({ placeHolder: '実行するリポジトリ' });
  return folder?.uri.fsPath;
}

async function pick<T extends string>(
  title: string,
  options: readonly (readonly [T, string])[],
): Promise<T | undefined> {
  const items = options.map(([value, label]): vscode.QuickPickItem & { value: T } => ({
    label,
    value,
  }));
  const chosen = await vscode.window.showQuickPick(items, { title });
  return chosen?.value;
}
