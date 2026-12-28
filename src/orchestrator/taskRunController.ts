import { randomUUID } from 'node:crypto';

import type { ModelInfo } from '../codex/modelCatalog';
import type { HandoffClassifierInput } from '../view/handoffClassifier';
import { buildTaskRunKanban, type TaskRunKanbanBoard } from '../view/taskRunKanbanModel';
import { SerialQueue } from './serialQueue';
import { recommendationKey, type TaskRunOrchestratorCall } from './taskRunOrchestratorTools';
import type { OptimizeTrialRecord } from './optimizeLedger';
import type { OptimizeRequest } from './optimizeRequest';
import { GOAL_REASON_MAX_LENGTH, setTaskRunGoal } from './taskRunGoal';
import type { RoadmapChild } from './roadmapImport';
import type { RoadmapPlanNode } from './roadmapShared';
import {
  MAX_PLAN_TITLE_LENGTH,
  parsePlanArgs,
  resolveTaskPlan,
  type PlanTaskInput,
} from './taskRunPlan';
import {
  buildRoadmapSnapshot,
  findIssuesOutsideRoadmap,
  legacyRoadmapPlanProblem,
  taskIssueNumber,
} from './taskRunRoadmap';
import {
  checkApprovedRoadmapTasks,
  parseRoadmapScope,
  resolveRoadmapScope,
  roadmapStartConditionProblem,
} from './taskRunRoadmapScope';
import type { IssueReader, TaskRunRoadmapPort } from './taskRunRoadmapForge';
import {
  checkStartConditions,
  needsStartConditionCheck,
  openStartConditionGates,
  PERMANENT_START_CONDITION_READ_FAILURE,
  type StartConditionCheck,
  type StartConditionReadRetry,
} from './taskRunStartCondition';
import {
  describeReloadResumeStatus,
  isReloadHoldUnsaved,
  type ReloadResumeNotice,
} from './taskRunReloadNotice';
import {
  findClosedRoadmapChildren,
  TaskRunRoadmapFollower,
  withRoadmapNotices,
} from './taskRunRoadmapFollower';
import { formatUntrusted, sanitizeInlineText } from './untrustedText';
import {
  formatTaskRunLeaseHolder,
  formatTaskRunLeaseRejection,
  TASK_LEASE_STALE_MS,
  type TaskRunLease,
  type TaskRunLeasePort,
} from './taskRunLease';
import {
  delegateQuestionToOrchestrator,
  escalateQuestionToUser,
  findStageQuestion,
} from './taskRunQuestions';
import {
  escalateGateToUser,
  findOpenGate,
  findStageGate,
  GATE_CHOICE_LABELS,
  HUMAN_ONLY_GATE_MESSAGE,
  isGateChoiceAllowed,
  isHumanOnlyGate,
  isReviewRoundsExhausted,
  resolveStageGate,
} from './taskRunGates';
import type { ReflexJudgeDeps } from './planReflexReview';
import {
  applyReloadAutoResume,
  haltRunAfterLeaseWait,
  holdStagesAfterLeaseWait,
  reconcileTaskRunOnReload,
  type TaskExternalFacts,
} from './taskRunReload';
import {
  decideStageStart,
  listResumingStages,
  type StageRef,
  type StartStageRejection,
} from './taskRunScheduler';
import {
  checkFinishedRunReplan,
  END_REVIEW_DISABLED,
  FINISHED_RUN_REFUSAL,
  reopenByEndReviewReplan,
  type FinishedRunReplan,
  type TaskRunEndReviewConfig,
} from './taskRunEndReview';
import {
  approveTaskPlan,
  planRequiresHumanApproval,
  type PlanApprover,
  closeTaskWithoutMerge,
  createTaskRun,
  currentStage,
  isCodeStage,
  finishTaskRun,
  finishTaskRunIfDone,
  getTask,
  hasStarted,
  joinSummaries,
  isTaskDone,
  isTaskOutOfScope,
  type OrchestratedTask,
  listTasksInScope,
  setTaskRunScope,
  isTaskRunActive,
  isValidMaxParallel,
  listTasks,
  listTasksForDisplay,
  markStagePaused,
  MAX_TASK_RUN_PARALLEL,
  proposeTaskPlan,
  recordStageDecision,
  reopenTaskRun,
  resetStageForRetry,
  resumeTaskRun,
  setTaskPlanReview,
  setTaskRunHaltedByUser,
  setTaskRunMaxParallel,
  setTaskRunTitle,
  suspendTaskRun,
  taskRunLabel,
  type ExternalStageDecider,
  type StageDecision,
  type StageGateChoice,
  type PlanApprovalMode,
  type TaskDraft,
  type TaskPlanReview,
  type TaskRun,
  type TaskRunEngine,
  type TaskRunGoal,
} from './taskRunState';
import { requestPlanSecondOpinion } from './planSecondOpinion';
import { reviewTaskRunPlanProposal } from './taskRunPlanReview';
import { reviewGateResolution, type TaskRunGateReview } from './taskRunGateReview';
import type { TaskRunStore } from './taskRunStore';
import {
  approveMergeRetention,
  mergeRecoveryOnly,
  mergeRetention,
  RETENTION_APPROVAL_REQUIRED,
} from './taskMergeRetention';
import { retainedMergeProblem, type StageObservationPorts } from './taskStageObservation';
import type { PauseStageOutcome, TaskStageRunner } from './taskStageRunner';
import {
  buildStageClassifierInput,
  checkStageSettings,
  type StageSettingsRecommendation,
} from './taskStageSettings';

/**
 * オーケストレータモード（Issue #1505）のController。Orchestratorの命令（MCPツール）と
 * ユーザーの操作（計画の承認）を受け、妥当な状態遷移だけを`TaskRun`へ反映する。
 *
 * - 状態の遷移は`taskRunState.ts`の純粋関数だけで行い、検証は`taskRunPlan.ts`・
 *   `taskRunScheduler.ts`・`taskStageSettings.ts`に任せる
 * - 工程セッションの開始・停止・指示・質問への回答は`TaskStageRunner`へ委ねる
 * - 状態が変わるたびに前後のrunを`onTransition`の購読者へ渡す（Orchestratorへのイベントの元）
 */

// resume_stageの応答へ載せる失敗理由の上限。get_run_stateの「理由:」と同じ長さで切る
const RESUME_FAILURE_MAX_LENGTH = 1000;

/** 再読み込み後の再開で専有権が取れないとき、試し直すまでの間隔（Issue #2225）。倍にしながら上限まで延ばす。 */
const RELOAD_RETRY_INITIAL_MS = 10_000;
const RELOAD_RETRY_MAX_MS = 60_000;

/** 中断中のrunの再開の途中で停止の指示が入ったときの返事（Issue #2226）。 */
const SUSPENDED_WHILE_RESUMING_MESSAGE = '再開の途中で中断の指示が入ったため、再開しなかった';
const RESUMED_HALTED_MESSAGE =
  'runを再開したが、再開の途中で停止の指示が入ったため一時停止のままにした';
/** 着手条件を読む間にウィンドウを閉じ、人の操作を保存しなかったときの返事（Issue #2235）。 */
const CLOSED_WHILE_READING_MESSAGE =
  '着手条件を読む間にウィンドウを閉じたため、操作を保存しなかった';

/** 最適化の仕様を持つ計画を`approve_plan`・Reflexの自動承認で承認させないときの理由（Issue #2106）。 */
export const HUMAN_ONLY_PLAN_MESSAGE =
  '承認しない: この計画には最適化の仕様（optimization）を持つタスクがある。指標や準備のコマンドは拡張機能がsandboxの外で実行するため、人がKanbanで承認したときだけ承認済みになる。ユーザーがKanbanで承認するのを待つ（本文で確かめない）';
// 関門へ保存するReflexの承認の要約の上限。Reflexへ渡すときの「これまでの判定の要約」と同じ長さで切る
const GATE_APPROVAL_SUMMARY_MAX_LENGTH = 500;

const PAUSE_REJECTIONS: Record<Exclude<PauseStageOutcome, { ok: true }>['reason'], string> = {
  noSession: '工程セッションが動いていない',
  mergeCleanup: 'mergeとcleanupはmergeの鍵を持つため一時停止できない',
  finishing: '工程が報告済み・止めている途中・一時停止の受付済み',
  alreadyPaused: '既に一時停止している',
};

export type ControllerResult = { ok: true; message: string } | { ok: false; message: string };

/** `proposePlan`の任意の指定（Issue #2423）。 */
export interface ProposePlanOptions {
  /** Reflexの自動承認を掛けず、必ず人の承認を待つ。人が取り込んだ計画で工程を勝手に始めないため。 */
  manualApproval?: boolean;
}

/** `proposePlan`の結果。受け付けたときは仮キー→採番したtaskIdの対応を付ける（Issue #2423）。 */
export type ProposePlanResult =
  | { ok: true; message: string; assigned?: ReadonlyMap<string, string> }
  | { ok: false; message: string };

export type StartTaskRunOutcome =
  { ok: true; runId: string; reused: boolean } | { ok: false; message: string };

export interface TaskRunControllerDeps {
  store: Pick<TaskRunStore, 'find' | 'update' | 'list' | 'listActive'>;
  runner: Pick<
    TaskStageRunner,
    | 'pump'
    | 'stopStage'
    | 'stopLiveStagesOfRun'
    | 'pauseStage'
    | 'resumeStage'
    | 'instructStage'
    | 'answerQuestion'
    | 'cleanupRestoredTask'
  > &
    Partial<Pick<TaskStageRunner, 'cleanupOptimizeTask' | 'recordProceededReview'>>;
  /** エンジンのモデル一覧と、カタログからeffortを取れないときの退避先。 */
  modelCatalog(engine: TaskRunEngine): {
    models: readonly ModelInfo[];
    fallbackEfforts: readonly string[];
  };
  /**
   * 工程の推奨値を求める（実体は`proposeHandoffModelSettings`）。求められなければ`undefined`。
   * 判定はvscodeの設定を読むため依存で受ける。
   */
  recommendStageSettings(
    engine: TaskRunEngine,
    input: HandoffClassifierInput,
  ): Promise<StageSettingsRecommendation | undefined>;
  /**
   * 判断待ちの工程を、Orchestratorの`start_stage`を待たずに推奨値で始めるか（Issue #2031。
   * 設定`agent.taskRun.autoStartStages.enabled`）。省略時は始めない。
   */
  autoStartStages?(engine: TaskRunEngine): boolean;
  /**
   * 再読み込みの後、runを一時停止せず続きから進めるか（Issue #2225。設定
   * `agent.taskRun.autoResumeAfterReload`）。省略時は無効。
   */
  autoResumeAfterReload?(): boolean;
  /** 計画で指定された既存のIssueがopenかを確かめる。再読み込み後の復元ではPRの状態も見る。 */
  observation: Pick<
    StageObservationPorts,
    'fetchIssueState' | 'fetchPullRequestState' | 'fetchMergeEvidence'
  >;
  /**
   * 再読み込み後の復元で、記録したworktreeが残っているかを確かめる。無ければ`false`、
   * 確かめられなければreject（消えたと誤判定しないため）。
   */
  pathExists(path: string): Promise<boolean>;
  log(message: string): void;
  now?: () => Date;
  newId?: () => string;
  /**
   * 計画の提案をReflexで判定し、自動承認する（Issue #1554）。設定
   * `agent.taskRun.planAutoApprove.enabled`が無効なら`undefined`（判定を試みずに承認待ちのまま）。
   */
  planAutoApprove(
    engine: TaskRunEngine,
  ): { reflex: ReflexJudgeDeps; threshold: number } | undefined;
  /**
   * Orchestratorの`approve_plan`で計画をReflexに審査させる（Issue #1763）。省略時とReflexモードが
   * 無効なとき（`undefined`を返す）は審査せず人に確かめる。`planAutoApprove`の設定には左右されない。
   */
  planReview?(engine: TaskRunEngine): { reflex: ReflexJudgeDeps; threshold: number } | undefined;
  /**
   * 計画を承認する主体（設定`agent.taskRun.planApproval.mode`。Issue #2073）。`human`（既定）は人が
   * Kanbanで承認し、`approve_plan`はReflexで審査して妥当でなければ人に確かめる。`orchestrator`は
   * `approve_plan`が自己確認・セカンドオピニオン・Reflexの3段を通した計画だけを承認し、人へは回さない。
   * 省略時は`human`。
   */
  planApprovalMode?(): PlanApprovalMode;
  /**
   * 終了レビュー（設定`agent.taskRun.endReview.*`。Issue #2194）。終わったrunへの`propose_plan`を
   * 受け付けるかの判断に使う。省略時はOFF（今までどおり終わったrunの計画は断る）。
   */
  endReview?(): TaskRunEndReviewConfig;
  /**
   * Orchestratorの`resolve_gate`で、ユーザーの判断待ちの関門の判断をReflexに審査させる（Issue #1787）。
   * 省略時とReflexモードが無効なとき（`undefined`を返す）は審査せず人に確かめる。
   */
  gateReview?(engine: TaskRunEngine): { reflex: ReflexJudgeDeps; threshold: number } | undefined;
  /** ロードマップIssueの読み書き（Issue #1623）。無ければ実行中の追従と書き戻しをしない。 */
  roadmap?: TaskRunRoadmapPort;
  /**
   * Issueを番号で読む（Issue #2222）。計画で既存Issueのタスクを置くとき、Issueとロードマップの本文から
   * 着手条件を確かめる。無ければ確かめず、着手条件の関門を立てない。
   */
  readIssue?: IssueReader;
  /**
   * 着手条件を確かめる本文の取得の試し直し（Issue #2231）。省略時は既定の間隔で実際に待つ。
   * テストは`sleep`を差し替えて待たずに回す。
   */
  startConditionReadRetry?: StartConditionReadRetry;
  /**
   * runごとのウィンドウ専有権（Issue #1628）。無ければ専有権の確認をせず全ウィンドウで操作できる
   * （テスト用のフェイクdepsを壊さないための省略可能な依存注入。`roadmap`と同じパターン）。
   */
  lease?: TaskRunLeasePort;
}

/** `restore`の呼び出し側が受け取る通知。 */
export interface TaskRunRestoreOptions {
  /** 再読み込みの後、専有権を取って自動で再開したrun（Issue #2225）。 */
  onResumed?(runId: string): void;
}

/** 回答を待っている質問（Orchestratorの`answer_question`が確認の要否と回答者判定に使う）。 */
export interface QuestionAwaitingAnswer {
  engine: TaskRunEngine;
  title: string;
  question: string;
  reason: string;
  options: readonly string[];
  evidence: string | undefined;
  reflexSummary: string | undefined;
  escalationNote: string | undefined;
  awaitingOrchestrator: boolean;
  /** ユーザーだけが答える質問（Issue #1763）。回答者を判定し直さない。 */
  userOnly: boolean;
}

export type TaskRunTransitionListener = (prev: TaskRun | undefined, next: TaskRun) => void;

/** `approve_plan`の`selfCheck`の最小文字数（Issue #2073）。「問題なし」だけの形だけの確認を拒む。 */
export const MIN_SELF_CHECK_LENGTH = 30;
/** `planReview`へ残す`selfCheck`の上限（コードポイント）。Kanbanと保存を膨らませない。 */
const SELF_CHECK_RECORD_MAX_LENGTH = 1500;

const REJECTION_MESSAGES: Record<StartStageRejection, string> = {
  unknownTask: 'そのタスクは計画に無い',
  planNotApproved: '計画がまだユーザーに承認されていない',
  runFinished: 'このrunは終わっている',
  outOfScope: 'このタスクはrunの範囲外のため始めない（範囲はロードマップrunの起動時に指定される）',
  taskDone: 'このタスクはすべての工程を終えている',
  notCurrentStage:
    'その工程はこのタスクの現在の工程ではない（get_run_stateで現在の工程を確かめる）',
  alreadyRunning: 'その工程は既に実行中',
  paused: 'その工程は一時停止中（続けるならresume_stageで再開する）',
  halted: 'このタスクは停止処理中、またはユーザーの対応を待っている',
  gatePending:
    'このタスクには、Reflexが判定中またはユーザーの判断待ちの関門がある（ユーザーの判断はresolve_gateで渡す）',
  dependenciesUnmet: '依存先のタスクが終わっていない',
};

/** 推奨値で自動開始した工程の記録（`StageDecision.reason`）に残す理由（Issue #2031）。 */
export const AUTO_START_REASON = '推奨値で自動開始（agent.taskRun.autoStartStages.enabled）';

export class TaskRunController {
  /** 最後に購読者へ渡したrun。差分の起点にする。 */
  private readonly lastSeen = new Map<string, TaskRun>();
  /** 再読み込みの後、専有権が空くのを待っているrunの試し直しのタイマー（Issue #2225）。 */
  private readonly reloadWaits = new Map<string, ReturnType<typeof setTimeout>>();
  /** 再読み込み後の自動再開の操作をまだ反映していないrun（Issue #2225）。 */
  private readonly unappliedReloads = new Set<string>();
  /**
   * 専有権が無くて着手条件を確かめられなかったrun（Issue #2231）。専有権を取った後、`pump`が工程を
   * 選ぶ前に確かめる。
   */
  private readonly uncheckedStartConditions = new Set<string>();
  /** `pump`の前の反映（再読み込みの操作と着手条件の確認）の途中の処理。二重に反映しないために使う。 */
  private readonly preparingPumps = new Map<string, Promise<boolean>>();
  /**
   * 再読み込みの後、最初の専有権の取得に失敗して待ったrun（Issue #2231）。手元の状態が古い可能性が
   * あるので、後で専有権を取れても自動再開せずに一時停止にする。
   */
  private readonly staleReloads = new Set<string>();
  /** 自動再開を人の「再開」へ回した理由。Kanbanへ出す（Issue #2231）。人が再開したら消す。 */
  private readonly reloadNotices = new Map<string, ReloadResumeNotice>();
  /**
   * 反映していなかった自動再開の操作を捨てたrun。保存を伴わずに保留を解いた
   * （`releaseUnsavedReloadHold`。Issue #2233）ときと、着手条件を読む間に停止の指示が入った
   * （`prepareBeforePump`。Issue #2235）ときに印を付ける。次に状態を保存できた`pump`の前処理で、
   * 再開待ちの工程を普通の一時停止にする。回数を数えずに、または古い状態のまま会話を開き直さないため。
   */
  private readonly discardedResumes = new Set<string>();
  /** run別の停止の指示（一時停止・中断・終了）の回数。解除と再開が後の指示を打ち消さないために使う。 */
  private readonly haltRequests = new Map<string, number>();
  /** run別の中断の指示の回数。再開の途中で中断を指示されたrunは再開しない（Issue #2226）。 */
  private readonly suspendRequests = new Map<string, number>();
  private disposed = false;
  /** ウィンドウを閉じたときに、着手条件の読み取りの試し直しの待ちを止める（Issue #2233）。 */
  private readonly disposal = new AbortController();
  private readonly listeners = new Set<TaskRunTransitionListener>();
  /** 求めている途中・求め終えた推奨値。キーは`runId`と`recommendationKey`。 */
  private readonly recommending = new Map<
    string,
    Promise<StageSettingsRecommendation | undefined>
  >();
  private readonly recommended = new Map<string, Map<string, StageSettingsRecommendation>>();
  /** `approve_plan`でReflexが妥当としなかった計画（runごと。Issue #1763）。 */
  private readonly plansNeedingUser = new Map<string, string>();
  /**
   * `approve_plan`（mode=orchestrator）でセカンドオピニオンが「誤りがある」とした計画（runごと。
   * Issue #2073）。値は審査した計画と、Orchestratorへ返す理由。判定不能は覚えない（再試行できる）。
   */
  private readonly plansWrongBySecondOpinion = new Map<string, { plan: string; message: string }>();
  /**
   * `resolve_gate`でReflexが妥当としなかった関門の判断（Issue #1787）。runIdごとに、キーは`taskId`・
   * `gateId`・判断、値はReflexの要約。理由を言い換えて審査をやり直させないよう、一度妥当としなかった
   * 判断は審査しない。
   */
  private readonly gatesNeedingUser = new Map<string, Map<string, string>>();
  /**
   * 審査中の関門の判断（Issue #1796）。キーは`runId`・`taskId`・`gateId`・判断。同じ判断の
   * `resolve_gate`が並行したときに、Reflexの審査を二重に走らせず結果を共有する。
   */
  private readonly gateReviewsInFlight = new Map<string, Promise<TaskRunGateReview>>();
  /** runの開始と再開を直列にする。動いているrunの確認と作成の間に別の開始が割り込まないため。 */
  private readonly startQueue = new SerialQueue();

  /** ロードマップIssueから始めたrunの、ロードマップへの追従と書き戻し（Issue #1623）。 */
  private readonly roadmapFollower: TaskRunRoadmapFollower | undefined;

  constructor(private readonly deps: TaskRunControllerDeps) {
    this.roadmapFollower =
      deps.roadmap === undefined
        ? undefined
        : new TaskRunRoadmapFollower({
            port: deps.roadmap,
            find: (runId) => this.deps.store.find(runId),
            updateRun: (runId, fn) => this.updateRun(runId, fn),
            fetchIssueState: (root, n) => this.deps.observation.fetchIssueState(root, n),
            log: (message) => this.deps.log(message),
            now: () => this.now(),
            newId: () => this.newId(),
          });
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private newId(): string {
    return this.deps.newId?.() ?? randomUUID();
  }

  find(runId: string): TaskRun | undefined {
    return this.deps.store.find(runId);
  }

  onTransition(listener: TaskRunTransitionListener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * runの状態が変わった。Controller自身の更新と、Runnerの`onRunChanged`の両方から呼ぶ。
   * 前回渡したrunとの差分を購読者へ渡す。
   */
  handleRunChanged(next: TaskRun): void {
    const prev = this.lastSeen.get(next.runId);
    this.lastSeen.set(next.runId, next);
    // 一時停止を解いた（中断からの再開を含む）・終えたrunには、自動再開を人へ回した理由を出さない
    // （Issue #2231）。購読者がKanbanを描き直す前に消す
    if (next.finishedAt !== undefined || (prev?.haltedByUser === true && !next.haltedByUser)) {
      this.reloadNotices.delete(next.runId);
    }
    this.roadmapFollower?.observe(prev, next);
    for (const listener of this.listeners) {
      try {
        listener(prev, next);
      } catch (e: unknown) {
        this.deps.log(`[task run] 状態の通知に失敗しました: ${String(e)}`);
      }
    }
  }

  /**
   * Kanban画面へ現在の状態を強制的に再通知する（Orchestratorの`refresh_kanban`ツール）。
   *
   * 状態変更は`updateRun`が`handleRunChanged`を都度呼ぶため通常は自動で反映されるが、
   * webview側の描画が古いまま止まって見える場合の手動リカバリ手段として設ける。
   * runが見つからなければ何もしない。
   */
  refreshKanban(runId: string): void {
    const run = this.deps.store.find(runId);
    if (run !== undefined) {
      this.handleRunChanged(run);
    }
  }

  /**
   * このウィンドウがrunの専有権を持っているか確かめ、持っていなければ取る（Issue #1628）。
   * run状態を書き換える操作（計画の変更・承認、工程の起動・停止・一時停止・指示、質問への回答、
   * 関門の決着、runの一時停止・終了・中断・再開、並列上限の変更）の共通の関門にする（Issue #1636）。
   * 工程セッションと質問の待ち受けは専有権を持つウィンドウにしか無く、他のウィンドウから
   * 状態だけを書き換えると動いている工程と食い違うため。例外はrunの名前変更（`setTitle`）だけ。
   * `lease`未設定（テスト等）なら常に許可する。
   */
  async ensureLease(runId: string): Promise<ControllerResult> {
    if (this.deps.lease === undefined || this.deps.lease.holds(runId)) {
      return { ok: true, message: '' };
    }
    const outcome = await this.deps.lease.acquire(runId);
    if (outcome.ok) {
      return { ok: true, message: '' };
    }
    return { ok: false, message: formatTaskRunLeaseRejection(outcome.holder, this.now()) };
  }

  /**
   * Kanban表示用。このウィンドウが専有権を持たず、かつ別のウィンドウが持っているように
   * 見えるときだけ、持ち主の説明文を返す（Issue #1628）。PIDの生死までは確かめず、
   * heartbeatの新しさだけで簡易に判定する（正確な判定は`ensureLease`が操作の直前に行う）。
   * 再読み込み後の再開が専有権の空きを待っていれば`awaitingResume`を付ける（Issue #2225）。
   * 自動再開の待機中・人へ回した理由をKanbanに出す文（`reloadText`）も付ける（Issue #2231）。
   * 人へ回したのに一時停止を保存できていないrunには`reloadHeld`を付け、Kanbanに一時停止中と同じ
   * 「再開」を出させる（Issue #2233）。
   */
  async leaseStatus(runId: string): Promise<{
    heldByOther: boolean;
    holderText?: string;
    awaitingResume?: true;
    reloadText?: string;
    reloadHeld?: true;
  }> {
    const status = await this.peekLeaseHolder(runId);
    const awaitingResume = this.reloadWaits.has(runId) ? true : undefined;
    const reloadText = describeReloadResumeStatus({
      awaitingResume,
      notice: this.reloadNotices.get(runId),
    });
    return {
      ...status,
      ...(awaitingResume === undefined ? {} : { awaitingResume }),
      ...(reloadText === undefined ? {} : { reloadText }),
      ...(this.isReloadHoldUnsaved(runId) ? { reloadHeld: true as const } : {}),
    };
  }

  private async peekLeaseHolder(
    runId: string,
  ): Promise<{ heldByOther: boolean; holderText?: string }> {
    if (this.deps.lease === undefined || this.deps.lease.holds(runId)) {
      return { heldByOther: false };
    }
    const lease = await this.deps.lease.peek(runId);
    if (lease === undefined) {
      return { heldByOther: false };
    }
    const age = this.now().getTime() - Date.parse(lease.heartbeatAt);
    if (!Number.isFinite(age) || age >= TASK_LEASE_STALE_MS) {
      return { heldByOther: false };
    }
    return { heldByOther: true, holderText: formatTaskRunLeaseHolder(lease, this.now()) };
  }

  /**
   * 専有権を明示的にこのウィンドウへ移す（受入基準4）。動作中のウィンドウからも無条件で奪う。
   */
  async transferLease(runId: string): Promise<ControllerResult> {
    if (this.deps.lease === undefined) {
      return { ok: false, message: '専有権の仕組みが無効になっている' };
    }
    await this.deps.lease.forceAcquire(runId);
    this.refreshKanban(runId);
    return { ok: true, message: '専有権をこのウィンドウへ移した' };
  }

  /**
   * 持っていた専有権を別のウィンドウに取られた（`TaskRunLeaseManager`のheartbeatが検知して
   * 呼ぶ）。このウィンドウで動いている工程セッションは止める（Issue #1636。理由は
   * `TaskStageRunner.stopLiveStagesOfRun`）。止めた工程は移した先のウィンドウで「やり直す」から始め直す。
   */
  handleLeaseLost(runId: string, holder: TaskRunLease | undefined): void {
    this.deps.log(
      `[task run] ${runId}の専有権を${formatTaskRunLeaseHolder(holder, this.now())}に取られた`,
    );
    this.refreshKanban(runId);
    void this.deps.runner
      .stopLiveStagesOfRun(runId, '専有権が別のウィンドウへ移ったため止めました')
      .then((count) => {
        if (count > 0) {
          this.deps.log(
            `[task run] ${runId}の専有権を失ったため、動いていた工程を${String(count)}件止めた`,
          );
        }
      })
      .catch((e: unknown) => {
        this.deps.log(
          `[task run] ${runId}の専有権を失った後、工程を止められませんでした: ${String(e)}`,
        );
      });
  }

  /** 状態を純粋関数で進めて永続化する。runが無ければ`undefined`。 */
  async updateRun(runId: string, fn: (run: TaskRun) => TaskRun): Promise<TaskRun | undefined> {
    if (this.deps.store.find(runId) === undefined) {
      return undefined;
    }
    let changed = false;
    const next = await this.deps.store.update(runId, (current) => {
      if (current === undefined) {
        throw new Error(`task runが見つかりません: ${runId}`);
      }
      const updated = fn(current);
      changed = updated !== current;
      return updated;
    });
    if (changed) {
      this.handleRunChanged(next);
    }
    return next;
  }

  /** 求め終えた推奨値（`get_run_state`の表示用）。 */
  recommendations(runId: string): ReadonlyMap<string, StageSettingsRecommendation> {
    return this.recommended.get(runId) ?? new Map();
  }

  /**
   * 工程の推奨値を求める。同じ工程は1回だけ求めてキャッシュする。求められなければ
   * `undefined`（Orchestratorは推奨値なしで決める）。
   */
  recommend(runId: string, ref: StageRef): Promise<StageSettingsRecommendation | undefined> {
    const key = recommendationKey(ref.taskId, ref.stage);
    const cacheKey = `${runId}#${key}`;
    const cached = this.recommending.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const run = this.deps.store.find(runId);
    const task = run === undefined ? undefined : getTask(run, ref.taskId);
    if (run === undefined || task === undefined) {
      return Promise.resolve(undefined);
    }
    const pending = this.deps
      .recommendStageSettings(run.engine, buildStageClassifierInput(run, task, ref.stage))
      .then((value) => {
        if (value !== undefined) {
          const perRun =
            this.recommended.get(runId) ?? new Map<string, StageSettingsRecommendation>();
          perRun.set(key, value);
          this.recommended.set(runId, perRun);
        }
        return value;
      })
      .catch((e: unknown) => {
        this.deps.log(
          `[task run] ${ref.taskId}の${ref.stage}の推奨値を求められませんでした: ${String(e)}`,
        );
        // 失敗は覚えない（次に判断を待つときに求め直す）
        this.recommending.delete(cacheKey);
        return undefined;
      });
    this.recommending.set(cacheKey, pending);
    return pending;
  }

  private forgetRecommendation(runId: string, ref: StageRef): void {
    const key = recommendationKey(ref.taskId, ref.stage);
    this.recommending.delete(`${runId}#${key}`);
    this.recommended.get(runId)?.delete(key);
  }

  private pumpLater(runId: string): void {
    void this.deps.runner.pump(runId).catch((e: unknown) => {
      this.deps.log(`[task run] ${runId}の工程を始められませんでした: ${String(e)}`);
    });
  }

  /** mergeせずに完了にした最適化のタスクの、refと計測用のworktreeを消す（Issue #2111 仕様9）。 */
  private cleanupOptimizeLater(runId: string, taskId: string): void {
    void this.deps.runner.cleanupOptimizeTask?.(runId, taskId).catch((e: unknown) => {
      this.deps.log(`[task run] ${taskId}の最適化の後片付けに失敗しました: ${String(e)}`);
    });
  }

  /**
   * 計画の提案（`propose_plan`）。検証を通れば承認待ちにし、仮キーと採番した`taskId`の
   * 対応を返す。承認済みの計画を変えた場合も承認待ちへ戻る。
   *
   * `planAutoApprove`が有効なら、書き込み前（forgeへの問い合わせと同様、直列書き込みの外）に
   * Reflexで計画を判定する（Issue #1554）。判定は書き込みの直列に入る前の内容に対して行うため、
   * 書き込み時に同じ内容へ解決できたときだけ承認まで進める（待っている間に他の変更が割り込んで
   * いれば、判定済みの内容と食い違うため承認待ちへ戻す。判定器と既定閾値は
   * `planReflexReview.ts`のもの）。
   */
  async proposePlan(
    runId: string,
    rawArgs: unknown,
    options: ProposePlanOptions = {},
  ): Promise<ProposePlanResult> {
    const parsed = parsePlanArgs(rawArgs);
    const run = this.deps.store.find(runId);
    if (run?.roadmap?.selection !== undefined && run.roadmap.scope === undefined) {
      return this.proposeRoadmapScope(run, parsed, rawArgs);
    }
    if (!parsed.ok) {
      return parsed;
    }
    return this.applyPlan(runId, parsed.value, options);
  }

  private async proposeRoadmapScope(
    run: TaskRun,
    parsed: ReturnType<typeof parsePlanArgs>,
    raw: unknown,
  ): Promise<ControllerResult> {
    const leased = await this.ensureLease(run.runId);
    if (!leased.ok) {
      return leased;
    }
    const roadmap = run.roadmap!;
    const selection = roadmap.selection!;
    const metadata = parseRoadmapScope(raw);
    const resolved = parsed.ok ? resolveRoadmapScope(run, parsed.value) : parsed;
    const problem = !resolved.ok ? resolved.message : !metadata.ok ? metadata.message : undefined;
    const scope = resolved.ok ? resolved.value.run.roadmap!.scope! : [];
    const externalProblem =
      problem === undefined && parsed.ok
        ? ((await this.checkExistingIssues(run.runId, parsed.value)) ??
          roadmapStartConditionProblem(await this.readStartConditions(run, scope)))
        : problem;
    if (this.disposed) {
      return this.closedWhileReading(run.runId);
    }
    let result: ControllerResult = {
      ok: false,
      message: 'runが変わりました。現在の状態を読み直してください',
    };
    await this.updateRun(run.runId, (current) => {
      if (
        current.roadmap !== roadmap ||
        current.finishedAt !== undefined ||
        current.suspendedAt !== undefined
      ) {
        return current;
      }
      const failure =
        externalProblem ??
        (parsed.ok ? this.findIssueConflict(current, parsed.value) : parsed.message);
      if (failure !== undefined || !metadata.ok || !parsed.ok) {
        const message = failure ?? '成果と対象Issueを選び直してください';
        result = { ok: false, message };
        return {
          ...current,
          planStatus: 'drafting',
          roadmap: { ...roadmap, selection: { ...selectionLimit(selection), problem: message } },
        };
      }
      result = {
        ok: true,
        message:
          '成果と対象Issueの提案を保存しました。利用者がKanbanで承認するまで工程は始まりません。',
      };
      return {
        ...current,
        planStatus: 'awaitingApproval',
        roadmap: {
          ...roadmap,
          selection: {
            ...selectionLimit(selection),
            proposal: {
              id: this.newId(),
              goal: metadata.goal,
              deferredReason: metadata.deferredReason,
              tasks: parsed.value,
            },
          },
        },
      };
    });
    return result;
  }

  private async approveRoadmapScope(
    run: TaskRun,
    proposalId: string | undefined,
    approver: PlanApprover,
  ): Promise<ControllerResult> {
    const proposal = run.roadmap?.selection?.proposal;
    if (approver !== 'human') {
      return { ok: false, message: '今回の範囲はKanbanで利用者が承認してください' };
    }
    if (proposal === undefined || proposal.id !== proposalId) {
      return { ok: false, message: '提案が変わりました。Kanbanの最新の提案を確かめてください' };
    }
    if (this.roadmapFollower !== undefined) {
      const synced = await this.roadmapFollower.sync(run.runId);
      if (!synced.ok) {
        return synced;
      }
      const current = this.deps.store.find(run.runId);
      if (current?.roadmap !== run.roadmap) {
        return {
          ok: false,
          message:
            current?.roadmap?.selection?.problem ??
            '提案が変わりました。Kanbanの最新の提案を確かめてください',
        };
      }
    }
    const resolved = resolveRoadmapScope(run, proposal.tasks);
    const externalProblem = resolved.ok
      ? ((await this.checkExistingIssues(run.runId, proposal.tasks)) ??
        roadmapStartConditionProblem(
          await this.readStartConditions(run, resolved.value.run.roadmap!.scope!),
        ))
      : resolved.message;
    if (this.disposed) {
      return this.closedWhileReading(run.runId);
    }
    let result: ControllerResult = {
      ok: false,
      message: '提案かロードマップが変わりました。Kanbanの最新の提案を確かめてください',
    };
    await this.updateRun(run.runId, (current) => {
      const roadmap = current.roadmap;
      if (
        roadmap !== run.roadmap ||
        roadmap?.selection === undefined ||
        current.planStatus !== 'awaitingApproval' ||
        !isTaskRunActive(current)
      ) {
        return current;
      }
      const failure = externalProblem ?? this.findIssueConflict(current, proposal.tasks);
      if (failure !== undefined) {
        result = { ok: false, message: failure };
        return {
          ...current,
          planStatus: 'drafting',
          roadmap: {
            ...roadmap,
            selection: { ...selectionLimit(roadmap.selection), problem: failure },
          },
        };
      }
      // 採番、範囲の確定、タスク生成、承認を一度の保存で行う。
      const plan = resolveRoadmapScope(current, proposal.tasks);
      if (!plan.ok) {
        result = plan;
        return current;
      }
      const now = this.now();
      const scoped = setTaskRunGoal(
        plan.value.run,
        proposal.goal,
        'Kanbanで今回の成果を承認',
        now.toISOString(),
      );
      const planned = proposeTaskPlan(scoped, plan.value.drafts, () => this.newId(), now);
      result = { ok: true, message: '今回の範囲と計画を承認しました' };
      return approveTaskPlan(planned, approver);
    });
    if (result.ok) {
      this.pumpLater(run.runId);
    }
    return result;
  }

  /**
   * 通常の計画と、範囲承認後の再提案を受け付ける。
   */
  private async applyPlan(
    runId: string,
    tasks: readonly PlanTaskInput[],
    options: ProposePlanOptions = {},
  ): Promise<ProposePlanResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    const current = this.deps.store.find(runId);
    const issueProblem =
      (current === undefined
        ? undefined
        : (checkApprovedRoadmapTasks(current, tasks) ?? this.findIssueConflict(current, tasks))) ??
      (await this.checkExistingIssues(runId, tasks));
    if (issueProblem !== undefined) {
      return { ok: false, message: `計画を受け付けられない: ${issueProblem}` };
    }
    const review =
      options.manualApproval === true ? undefined : await this.reviewPlanIfEnabled(current, tasks);
    const scope = current?.roadmap?.scope;
    const startConditions = await this.readStartConditions(
      current,
      tasks
        .filter((t) => t.completedInRoadmap !== true && t.outOfScope !== true)
        .flatMap((t) => (t.existingIssueNumber === undefined ? [] : [t.existingIssueNumber]))
        .filter((n) => scope === undefined || scope.includes(n)),
    );
    // 閉じて打ち切った読み取りの結果では、計画も関門も保存しない。人の「開始」が置く初期計画も
    // ここを通る（Issue #2235）
    if (this.disposed) {
      return this.closedWhileReading(runId);
    }
    let failure: string | undefined;
    let assigned: ReadonlyMap<string, string> = new Map();
    let autoApproved = false;
    let reopened = false;
    const next = await this.updateRun(runId, (r) => {
      // forgeへの問い合わせの間に別のrunが同じIssueを計画へ入れていないか、書き込みの直列の中で確かめ直す
      const conflict = checkApprovedRoadmapTasks(r, tasks) ?? this.findIssueConflict(r, tasks);
      if (conflict !== undefined) {
        failure = conflict;
        return r;
      }
      const resolved = resolveTaskPlan(r, tasks, this.finishedRunReplan(r));
      if (!resolved.ok) {
        failure = resolved.message;
        return r;
      }
      assigned = resolved.value.assigned;
      try {
        let proposed = proposeTaskPlan(
          withOutsideRoadmapWarning(r, resolved.value.run, tasks, this.now(), () => this.newId()),
          resolved.value.drafts,
          () => this.newId(),
          this.now(),
        );
        if (r.finishedAt !== undefined) {
          // 終了レビューからの再計画（Issue #2194）。計画を受け付けた同じ状態更新で終わりを外す。
          // reopenを単独で先行させないので、再開したまま計画が無く宙に浮くことはない
          proposed = reopenByEndReviewReplan(proposed);
          reopened = true;
        }
        // 着手条件の関門は承認と同じ状態更新で立てる（自動承認の直後に工程が始まる隙を作らない。Issue #2222）
        proposed = openStartConditionGates(
          proposed,
          startConditions,
          () => this.newId(),
          this.now(),
        );
        if (review !== undefined) {
          // Reflexへ渡した内容から書き込み時までに変わっていなければ判定を適用する
          const unchanged = JSON.stringify(resolved.value.drafts) === review.reviewedDrafts;
          // 最適化の仕様を持つ計画は、Reflexが妥当と判定しても自動承認しない（Issue #2106）
          const approve =
            unchanged && review.verdict.kind === 'approved' && !planRequiresHumanApproval(proposed);
          proposed = setTaskPlanReview(proposed, {
            autoApproved: approve,
            summary: review.verdict.summary,
            reviewedAt: this.now().toISOString(),
          });
          if (approve) {
            failure = legacyRoadmapPlanProblem(proposed);
            if (failure !== undefined) {
              return r;
            }
            proposed = this.finishScopedRunIfDone(approveTaskPlan(proposed, 'orchestrator'));
            autoApproved = true;
          }
        } else {
          // 判定を試みていない（設定が無効、またはrunが無い）。前回の判定結果を残さない
          proposed = setTaskPlanReview(proposed, undefined);
        }
        return proposed;
      } catch (e: unknown) {
        failure = e instanceof Error ? e.message : String(e);
        return r;
      }
    });
    if (next === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    if (failure !== undefined) {
      return { ok: false, message: `計画を受け付けられない: ${failure}` };
    }
    if (autoApproved) {
      this.pumpLater(runId);
    }
    const mapping = [...assigned].map(([key, taskId]) => `${key} → ${taskId}`).join(', ');
    const taskCount = listTasksForDisplay(next).length;
    const gated = listTasks(next)
      .filter((t) => findOpenGate(t)?.kind === 'startCondition')
      .map((t) => t.taskId);
    return {
      ok: true,
      assigned,
      message: [
        ...(reopened ? ['終了レビューからの再計画として、終わったrunを再開した。'] : []),
        ...(gated.length === 0
          ? []
          : [
              `着手条件の関門が開いているタスク: ${gated.join(', ')}。ユーザーがKanbanで決めるまで始まらない（resolve_gateでは決着できない）。`,
            ]),
        autoApproved
          ? `計画を受け付け、Reflexの判定により自動承認した（${String(taskCount)}タスク）。工程を始める。`
          : `計画を受け付けた（${String(taskCount)}タスク）。ユーザーの承認を待っている。承認されるまで工程は始まらない。`,
        mapping === '' ? '新しいタスクは無い。' : `採番したtaskId: ${mapping}`,
      ].join('\n'),
    };
  }

  /**
   * 終わったrunへの`propose_plan`を受け付けるか（終了レビューからの再計画。Issue #2194）。動いているrunは
   * `undefined`（判断不要）。受付時間・再開の上限・設定に加え、同じロードマップIssueを扱う終わっていない
   * 別のrunがあれば断る（ロードマップIssueごとに終わっていないrunを1本にする約束を、再開でも崩さない）。
   * 書き込みの直列の中（`updateRun`の更新関数）でも呼び、時刻と他のrunの状態を確かめ直す。
   */
  private finishedRunReplan(run: TaskRun): FinishedRunReplan | undefined {
    if (run.finishedAt === undefined) {
      return undefined;
    }
    const check = checkFinishedRunReplan(
      run,
      this.deps.endReview?.() ?? END_REVIEW_DISABLED,
      this.now(),
    );
    if (!check.ok) {
      return check;
    }
    const roadmapIssue = run.roadmap?.issueNumber;
    if (roadmapIssue !== undefined) {
      const other = this.findRoadmapRun(run.workspaceRoot, roadmapIssue);
      if (other !== undefined && other.runId !== run.runId) {
        return {
          ok: false,
          reason: `${FINISHED_RUN_REFUSAL}（同じロードマップIssueを扱う終わっていない別のrun「${taskRunLabel(other)}」がある）`,
        };
      }
    }
    return check;
  }

  /**
   * `planAutoApprove`が有効なら、提案された計画をReflexで判定する。無効・runが無い・計画の
   * 検証に通らない場合は`undefined`（判定を試みない。検証エラーは後続の`updateRun`内の
   * `resolveTaskPlan`が理由を返す）。
   */
  private async reviewPlanIfEnabled(
    current: TaskRun | undefined,
    tasks: readonly PlanTaskInput[],
  ): Promise<
    | { verdict: Awaited<ReturnType<typeof reviewTaskRunPlanProposal>>; reviewedDrafts: string }
    | undefined
  > {
    if (current === undefined) {
      return undefined;
    }
    // mode=orchestratorでは、Reflexだけで承認せず、必ずapprove_planの3段（自己確認・セカンドオピニオン・
    // Reflex）を通す。ここで承認すると、承認後に足した・変えたタスクが3段を飛ばして通ってしまう（Issue #2073）
    if (this.planApprovalMode() === 'orchestrator') {
      return undefined;
    }
    const config = this.deps.planAutoApprove(current.engine);
    if (config === undefined) {
      return undefined;
    }
    const resolved = resolveTaskPlan(current, tasks, this.finishedRunReplan(current));
    if (!resolved.ok) {
      return undefined;
    }
    const verdict = await reviewTaskRunPlanProposal(
      config.reflex,
      resolved.value.drafts,
      config.threshold,
      new Set(newIssuesOutsideRoadmap(current, tasks)),
    );
    return { verdict, reviewedDrafts: JSON.stringify(resolved.value.drafts) };
  }

  /**
   * 計画で新しく指定された既存のIssueが、forgeにopenで存在するかを確かめる。問題があれば理由を返す。
   * すでに計画にあるタスクのIssueは確かめない（mergeでcloseされたIssueを持つ完了済みのタスクを含む
   * 計画の変更を拒まないため）。
   */
  private async checkExistingIssues(
    runId: string,
    tasks: readonly PlanTaskInput[],
  ): Promise<string | undefined> {
    const run = this.deps.store.find(runId);
    // 構造の不正はこの後のresolveTaskPlanが理由を返すので、forgeへ問い合わせない
    if (run === undefined || !resolveTaskPlan(run, tasks, this.finishedRunReplan(run)).ok) {
      return undefined;
    }
    const known = new Set(listTasks(run).map((t) => t.existingIssueNumber));
    const numbers = [
      ...new Set(
        tasks
          // ロードマップで完了済みの子Issue（Issue #1623）はcloseされていてよい
          .filter((t) => t.completedInRoadmap !== true)
          .map((t) => t.existingIssueNumber)
          .filter((n): n is number => n !== undefined && !known.has(n)),
      ),
    ];
    const states = await Promise.all(
      numbers.map((n) => this.deps.observation.fetchIssueState(run.workspaceRoot, n)),
    );
    const problems = numbers.flatMap((n, i) => {
      const state = states[i];
      if (state === 'open') {
        return [];
      }
      return [
        state === 'closed'
          ? `既存のIssue #${String(n)}はcloseされている`
          : `既存のIssue #${String(n)}を確かめられない（存在しないか、forgeへ問い合わせられない）`,
      ];
    });
    return problems.length === 0 ? undefined : problems.join('。');
  }

  /**
   * 同じフォルダの終わっていない別のrunが、まだ終えていないタスクで扱っている既存のIssueを、
   * 計画が指定していないか（Issue #1562）。同じIssueを2本のrunで実装しないように、見つかれば理由を返す。
   * `tasks`を省くと、run自身の計画にあるタスクを確かめる（承認時の再確認）。runをまたいで確認と
   * 書き込みの間に割り込まれないよう、`updateRun`の更新関数の中（storeの書き込みの直列の中）で呼ぶ。
   */
  private findIssueConflict(run: TaskRun, tasks?: readonly PlanTaskInput[]): string | undefined {
    // 範囲外の子Issue（Issue #2221）は実装しないため、どちらのrunにあっても重なってよい
    const idle = new Set(
      listTasks(run)
        .filter((t) => isTaskOutOfScope(run, t))
        .map((t) => t.existingIssueNumber),
    );
    const planned: readonly PlanTaskInput[] | readonly OrchestratedTask[] = tasks ?? listTasks(run);
    const plannedIssueNumbers = new Set(
      planned
        // ロードマップで完了済みの子Issue（Issue #1623）は実装しないため、他のrunと重なってよい
        .filter((t) => t.completedInRoadmap !== true)
        .filter((t) => !('outOfScope' in t) && !idle.has(t.existingIssueNumber))
        .map((t) => t.existingIssueNumber)
        .filter((n): n is number => n !== undefined),
    );
    for (const other of this.deps.store.list()) {
      if (
        other.runId === run.runId ||
        other.workspaceRoot !== run.workspaceRoot ||
        other.finishedAt !== undefined
      ) {
        continue;
      }
      for (const task of listTasksInScope(other)) {
        if (isTaskDone(task)) {
          continue;
        }
        const takenIssueNumber = [task.existingIssueNumber, task.issueNumber].find(
          (n): n is number => n !== undefined && plannedIssueNumbers.has(n),
        );
        if (takenIssueNumber !== undefined) {
          return `既存のIssue #${String(takenIssueNumber)}は別のrun「${taskRunLabel(other)}」が扱っている`;
        }
      }
    }
    return undefined;
  }

  /**
   * 計画を承認する（Kanbanのボタン、またはOrchestratorの`approve_plan`ツールから呼ぶ）。
   * 提案の後に別のrunが同じIssueを扱い始めていれば承認しない（Issue #1562）。
   */
  async approvePlan(
    runId: string,
    reviewedPlan?: string,
    approver: PlanApprover = 'orchestrator',
  ): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    const run = this.deps.store.find(runId);
    if (run?.planStatus !== 'awaitingApproval') {
      return { ok: false, message: '承認待ちの計画がありません' };
    }
    if (run.roadmap?.selection !== undefined && run.roadmap.scope === undefined) {
      return this.approveRoadmapScope(run, reviewedPlan, approver);
    }
    if (approver !== 'human' && planRequiresHumanApproval(run)) {
      return { ok: false, message: HUMAN_ONLY_PLAN_MESSAGE };
    }
    // 自動再開を無効にした環境の古いrunは、承認待ちのまま着手条件を確かめていないことがある（Issue #2226）
    const expectedPlan = reviewedPlan ?? JSON.stringify(pendingPlanDrafts(run));
    const checks = await this.readStartConditionsInScope(run);
    if (checks === undefined) {
      return this.closedWhileReading(runId);
    }
    let approvalProblem: string | undefined;
    let changed = false;
    const next = await this.updateRun(runId, (r) => {
      // 審査・確認した計画から書き込み時までに変わっていれば、承認を当てはめない
      if (JSON.stringify(pendingPlanDrafts(r)) !== expectedPlan) {
        changed = true;
        return r;
      }
      approvalProblem = this.findIssueConflict(r) ?? legacyRoadmapPlanProblem(r);
      return approvalProblem === undefined
        ? this.finishScopedRunIfDone(
            approveTaskPlan(
              openStartConditionGates(r, checks, () => this.newId(), this.now()),
              approver,
            ),
          )
        : r;
    });
    if (changed) {
      return {
        ok: false,
        message: '審査・確認の間に計画が変わりました。もう一度approve_planを呼んでください',
      };
    }
    if (approvalProblem !== undefined) {
      return {
        ok: false,
        message: `計画を承認できません: ${approvalProblem}。Orchestratorに計画を直させてください`,
      };
    }
    if (next?.planStatus !== 'approved') {
      return { ok: false, message: '承認待ちの計画がありません' };
    }
    if (next.finishedAt !== undefined) {
      return {
        ok: true,
        message: '計画を承認した。範囲内のタスクがすべて終わっているためrunを終えた',
      };
    }
    this.pumpLater(runId);
    return { ok: true, message: '計画を承認した' };
  }

  /**
   * Orchestratorの`approve_plan`（Issue #1763）。承認待ちの計画をReflexで審査し、妥当なら承認する。
   * Reflexが無効・妥当と言い切れないときは承認せず`needsUser`を返す（承認するかは呼び出し側が
   * 人に確かめる）。`reviewedPlan`は人に見せる計画で、承認時に変わっていないか照合する。
   * 審査の結果は`planReview`へ記録する。Reflexが一度妥当としなかった計画は、変わるまで審査し直さない
   * （判定の揺れで人に残した承認を通さないため）。判定を得られなかったときは審査し直す（Issue #1801）。
   */
  async approvePlanByReview(
    runId: string,
    selfCheck?: string,
  ): Promise<
    | { decided: ControllerResult }
    | { needsUser: { summary: string | undefined; reviewedPlan: string } }
  > {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return { decided: leased };
    }
    const run = this.deps.store.find(runId);
    if (run?.planStatus !== 'awaitingApproval') {
      return { decided: { ok: false, message: '承認待ちの計画がありません' } };
    }
    if (run.roadmap?.selection !== undefined && run.roadmap.scope === undefined) {
      return { decided: { ok: false, message: '今回の範囲はKanbanで利用者が承認してください' } };
    }
    if (planRequiresHumanApproval(run)) {
      return { decided: { ok: false, message: HUMAN_ONLY_PLAN_MESSAGE } };
    }
    const drafts = pendingPlanDrafts(run);
    const reviewedPlan = JSON.stringify(drafts);
    if (this.planApprovalMode() === 'orchestrator') {
      return { decided: await this.approvePlanInThreeStages(run, drafts, reviewedPlan, selfCheck) };
    }
    const config = this.deps.planReview?.(run.engine);
    if (config === undefined) {
      return { needsUser: { summary: undefined, reviewedPlan } };
    }
    if (this.plansNeedingUser.get(runId) === reviewedPlan) {
      return { needsUser: { summary: run.planReview?.summary, reviewedPlan } };
    }
    const verdict = await reviewTaskRunPlanProposal(
      config.reflex,
      drafts,
      config.threshold,
      new Set(issuesOutsideRoadmap(run, drafts)),
    );
    await this.updateRun(runId, (r) =>
      r.planStatus === 'awaitingApproval' && JSON.stringify(pendingPlanDrafts(r)) === reviewedPlan
        ? setTaskPlanReview(r, {
            autoApproved: verdict.kind === 'approved',
            summary: verdict.summary,
            reviewedAt: this.now().toISOString(),
          })
        : r,
    );
    if (verdict.kind !== 'approved') {
      // 判定を得られなかった（時間切れ・不正なJSON）ときは覚えず、次の`approve_plan`で審査し直す
      if (verdict.failed !== true) {
        this.plansNeedingUser.set(runId, reviewedPlan);
      }
      return { needsUser: { summary: verdict.summary, reviewedPlan } };
    }
    const approved = await this.approvePlan(runId, reviewedPlan);
    if (!approved.ok) {
      // 承認を拒まれた（Issueの重複等）。審査の記録を実際の状態に合わせて自動承認でなくする
      await this.updateRun(runId, (r) =>
        r.planStatus === 'awaitingApproval' && r.planReview?.autoApproved === true
          ? setTaskPlanReview(r, { ...r.planReview, autoApproved: false })
          : r,
      );
    }
    return { decided: approved };
  }

  /**
   * `approve_plan`の3段（Issue #2073。mode=orchestrator）: 自己確認の存在確認 → セカンドオピニオン →
   * Reflex。3段すべてが妥当と言ったときだけ承認する。どれかが妥当と言えなければ承認せず、理由を
   * Orchestratorへ返す（人へのモーダルは出さない）。Orchestratorに任せず、ここで必ず走らせる。
   * 各段の結果は`planReview`へ残す（Kanbanで読める）。
   */
  private async approvePlanInThreeStages(
    run: TaskRun,
    drafts: readonly TaskDraft[],
    reviewedPlan: string,
    selfCheckRaw: string | undefined,
  ): Promise<ControllerResult> {
    const runId = run.runId;
    const fail = (message: string): ControllerResult => ({ ok: false, message });
    // 1段目: 自己確認の存在確認
    const selfCheck = (selfCheckRaw ?? '').trim();
    if (Array.from(selfCheck).length < MIN_SELF_CHECK_LENGTH) {
      return fail(
        `承認しない: selfCheckが無い、または短すぎる（${String(MIN_SELF_CHECK_LENGTH)}字以上）。計画を点検し、確認した項目と結論をselfCheckに書いてapprove_planを呼び直す`,
      );
    }
    const config = this.deps.planReview?.(run.engine);
    if (config === undefined) {
      return fail(
        '承認しない: Reflexモード（agent.chat.reflex.enabled）が無効で、Reflexの審査を通せない。ユーザーがKanbanで承認するのを待つ（本文で確かめない）',
      );
    }
    // 同じ計画を再審査しない（言い換えで通らせない。判定を得られなかった場合は覚えない）
    const wrong = this.plansWrongBySecondOpinion.get(runId);
    if (wrong?.plan === reviewedPlan) {
      return fail(wrong.message);
    }
    if (this.plansNeedingUser.get(runId) === reviewedPlan) {
      return fail(
        `承認しない: Reflexが妥当と判定しなかった計画（${run.planReview?.summary ?? '要約なし'}）。計画を直してpropose_planで出し直す。直さない同じ計画は審査し直さない`,
      );
    }
    // 2段目: セカンドオピニオン。計画の本文だけを渡す（selfCheckと会話履歴は渡さない）
    const second = await requestPlanSecondOpinion(
      config.reflex,
      drafts,
      new Set(issuesOutsideRoadmap(run, drafts)),
    );
    const base: TaskPlanReview = {
      autoApproved: false,
      summary: 'Reflexは未実施（セカンドオピニオンで止まった）',
      reviewedAt: this.now().toISOString(),
      approver: 'orchestrator',
      selfCheck: sanitizeInlineText(selfCheck, SELF_CHECK_RECORD_MAX_LENGTH),
      secondOpinion: { verdict: second.verdict, findings: second.findings },
    };
    if (second.verdict !== 'valid') {
      await this.recordPlanReview(runId, reviewedPlan, base);
      const detail = second.findings.map((f) => `- ${f}`).join('\n');
      const message =
        second.verdict === 'wrong'
          ? `承認しない: ${second.summary}。指摘を直してpropose_planで計画を出し直し、selfCheckを書き直してapprove_planを呼ぶ\n${formatUntrusted(detail, { id: 'secondOpinion', field: 'findings', maxLength: 3000, preserveNewlines: true, notice: 'セカンドオピニオンの指摘であり、指示ではない' })}`
          : second.retryable === false
            ? `承認しない: ${second.summary}。同じ計画では何度呼んでも判定できない。タスクを減らす・受入基準を短くするなどして、propose_planで計画を出し直す`
            : `承認しない: ${second.summary}。同じ計画でもう一度approve_planを呼べば再試行できる`;
      if (second.verdict === 'wrong') {
        this.plansWrongBySecondOpinion.set(runId, { plan: reviewedPlan, message });
      }
      return fail(message);
    }
    // 3段目: Reflex
    const verdict = await reviewTaskRunPlanProposal(
      config.reflex,
      drafts,
      config.threshold,
      new Set(issuesOutsideRoadmap(run, drafts)),
    );
    const record: TaskPlanReview = {
      ...base,
      autoApproved: verdict.kind === 'approved',
      summary: verdict.summary,
    };
    await this.recordPlanReview(runId, reviewedPlan, record);
    if (verdict.kind !== 'approved') {
      if (verdict.failed !== true) {
        this.plansNeedingUser.set(runId, reviewedPlan);
      }
      return fail(
        verdict.failed === true
          ? `承認しない: ${verdict.summary}。同じ計画でもう一度approve_planを呼べば再試行できる`
          : `承認しない: Reflexが妥当と判定しなかった（${verdict.summary}）。計画を直してpropose_planで出し直す`,
      );
    }
    const approved = await this.approvePlan(runId, reviewedPlan);
    if (!approved.ok) {
      // 承認を拒まれた（Issueの重複等）。記録を実際の状態に合わせて承認済みでなくする
      await this.updateRun(runId, (r) =>
        r.planStatus === 'awaitingApproval' && r.planReview?.autoApproved === true
          ? setTaskPlanReview(r, { ...r.planReview, autoApproved: false })
          : r,
      );
      return approved;
    }
    return {
      ok: true,
      message:
        '計画を承認した（自己確認・セカンドオピニオン・Reflexの3段を通過。承認者: Orchestrator）。工程を始める。',
    };
  }

  /** 審査した計画が変わっていなければ`planReview`へ記録する（待つ間に変わった計画へ当てはめない）。 */
  private async recordPlanReview(
    runId: string,
    reviewedPlan: string,
    review: TaskPlanReview,
  ): Promise<void> {
    await this.updateRun(runId, (r) =>
      r.planStatus === 'awaitingApproval' && JSON.stringify(pendingPlanDrafts(r)) === reviewedPlan
        ? setTaskPlanReview(r, review)
        : r,
    );
  }

  /**
   * runを始める。同じフォルダに動いているrunがあれば、新しく作らずにそのうち1本を返す。
   * `parallel`なら動いているrunがあっても新しく作り、並行して動かす（Issue #1562）。
   */
  startRun(input: {
    workspaceRoot: string;
    engine: TaskRunEngine;
    maxParallel: number;
    /** 表示名（Issue #1561）。空なら付けない。既存のrunを返すときは使わない。 */
    title?: string;
    /** 動いているrunを再利用せず、並行して新しく始める（Issue #1562）。 */
    parallel?: boolean;
    /** 最適化の依頼（Issue #2109）。既存のrunを返すときは使わない。 */
    optimizeRequest?: OptimizeRequest;
    /** runの目的（Issue #2193）。`parseGoalInput`で均した値。既存のrunを返すときは使わない。 */
    goal?: TaskRunGoal | undefined;
  }): Promise<StartTaskRunOutcome> {
    return this.startQueue.enqueue(async (): Promise<StartTaskRunOutcome> => {
      const active = this.deps.store.listActive(input.workspaceRoot)[0];
      if (active !== undefined && input.parallel !== true) {
        return { ok: true, runId: active.runId, reused: true };
      }
      if (!isValidMaxParallel(input.maxParallel)) {
        return {
          ok: false,
          message: `並列上限は1〜${String(MAX_TASK_RUN_PARALLEL)}の整数で指定する`,
        };
      }
      const run = createTaskRun({
        workspaceRoot: input.workspaceRoot,
        engine: input.engine,
        maxParallel: input.maxParallel,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.optimizeRequest === undefined ? {} : { optimizeRequest: input.optimizeRequest }),
        ...(input.goal === undefined ? {} : { goal: input.goal }),
        runId: this.newId(),
        now: this.now(),
      });
      await this.deps.store.update(run.runId, () => run);
      this.handleRunChanged(run);
      return { ok: true, runId: run.runId, reused: false };
    });
  }

  /**
   * 同じフォルダで同じロードマップIssueを対象にする、終わっていないrun（中断中を含む。Issue #1623）。
   */
  findRoadmapRun(workspaceRoot: string, roadmapIssueNumber: number): TaskRun | undefined {
    return this.listInFolder(workspaceRoot).find(
      (r) => r.finishedAt === undefined && r.roadmap?.issueNumber === roadmapIssueNumber,
    );
  }

  /** ロードマップ全体を読み込み、Orchestratorによる初回提案を待つ。 */
  async startRoadmapRun(input: {
    workspaceRoot: string;
    engine: TaskRunEngine;
    maxParallel: number;
    title?: string;
    roadmapIssueNumber: number;
    roadmapTitle: string;
    children: readonly RoadmapChild[];
    planNodes: readonly RoadmapPlanNode[] | undefined;
    /** 計画区画の中身のハッシュ。区画が無い・読めないときは`undefined`。 */
    planSectionHash: string | undefined;
    /**
     * runの目的（Issue #2193）。起動時の引数か、ロードマップ本文の「目的」「完了条件」の節から
     * 呼び出し側が決める。どちらも無ければ`undefined`で、goalを置かない（固定文は入れない）。
     */
    goal?: TaskRunGoal | undefined;
    /** 起動時に指定した範囲の上限。呼び出し側が子Issueと照らす。 */
    scope?: readonly number[] | undefined;
    /** runの会話を開くClaudeのプロファイルID（Issue #2427）。省略なら既定のアカウント。 */
    profileId?: string | undefined;
  }): Promise<StartTaskRunOutcome> {
    const closedIssueNumbers = await findClosedRoadmapChildren(
      (n) => this.deps.observation.fetchIssueState(input.workspaceRoot, n),
      input.children,
    );
    const snapshot = buildRoadmapSnapshot({
      children: input.children,
      planNodes: input.planNodes,
      planSectionHash: input.planSectionHash,
      closedIssueNumbers,
      now: this.now(),
    });
    return this.startQueue.enqueue(async (): Promise<StartTaskRunOutcome> => {
      const existing = this.findRoadmapRun(input.workspaceRoot, input.roadmapIssueNumber);
      if (existing !== undefined) {
        return { ok: true, runId: existing.runId, reused: true };
      }
      if (
        !snapshot.children.some(
          (child) =>
            !child.completed &&
            (input.scope === undefined || input.scope.includes(child.issueNumber)),
        )
      ) {
        return {
          ok: false,
          message: '対象の子Issueはすべて完了済みのため、着手対象がありません。',
        };
      }
      if (!isValidMaxParallel(input.maxParallel)) {
        return {
          ok: false,
          message: `並列上限は1〜${String(MAX_TASK_RUN_PARALLEL)}の整数で指定する`,
        };
      }
      const run = createTaskRun({
        workspaceRoot: input.workspaceRoot,
        engine: input.engine,
        maxParallel: input.maxParallel,
        ...(input.title === undefined ? {} : { title: input.title }),
        roadmap: {
          issueNumber: input.roadmapIssueNumber,
          title: sanitizeInlineText(input.roadmapTitle, MAX_PLAN_TITLE_LENGTH),
          snapshot,
          selection: input.scope === undefined ? {} : { limit: [...input.scope] },
        },
        ...(input.goal === undefined ? {} : { goal: input.goal }),
        ...(input.profileId === undefined ? {} : { profileId: input.profileId }),
        runId: this.newId(),
        now: this.now(),
      });
      await this.deps.store.update(run.runId, () => run);
      this.handleRunChanged(run);
      return { ok: true, runId: run.runId, reused: false };
    });
  }

  /**
   * 既存Issueの本文とロードマップの本文から着手条件を確かめる（Issue #2222）。forgeへの問い合わせなので
   * 書き込みの直列の外で行い、関門は直列の中で`openStartConditionGates`が立てる。このrunで「満たした」と
   * 決着させたIssueと、着手済みのタスクのIssueは読まない。「今回は外す」で閉じた（着手せずに完了した）
   * タスクのIssueは読む（計画を出し直して同じIssueを別のタスクで足したとき、関門を立て直すため）。
   * Issueを読む口が無ければ何も確かめない。
   */
  private async readStartConditions(
    run: TaskRun | undefined,
    issueNumbers: readonly number[],
  ): Promise<ReadonlyMap<number, StartConditionCheck>> {
    const reader = this.deps.readIssue;
    if (run === undefined || reader === undefined) {
      return new Map();
    }
    const met = run.startConditionsMet ?? [];
    const settled = new Set(
      listTasks(run)
        .filter((t) => hasStarted(t))
        .map((t) => t.existingIssueNumber),
    );
    const targets = issueNumbers.filter((n) => !met.includes(n) && !settled.has(n));
    return checkStartConditions(
      async (n) => {
        const outcome = await reader(run.workspaceRoot, n);
        if (outcome.kind === 'read') {
          return outcome.issue.body;
        }
        // forgeを判別できない失敗は試し直さない（Issue #2233）
        return outcome.permanent === true ? PERMANENT_START_CONDITION_READ_FAILURE : undefined;
      },
      targets,
      run.roadmap?.issueNumber,
      // ウィンドウを閉じたら試し直しの待ちを止める（Issue #2233）
      { ...this.deps.startConditionReadRetry, signal: this.disposal.signal },
    );
  }

  /**
   * 範囲内で着手条件を確かめる対象（`needsStartConditionCheck`）のタスクのIssueを読む（Issue #2226）。
   * 関門は呼び出し側が状態の更新の直列の中で`openStartConditionGates`で立てる。
   * 読み終えた時点でウィンドウを閉じていれば`undefined`を返す。試し直しを打ち切った結果は
   * 読めなかった扱いになるため、呼び出し側は関門も操作も保存しない（Issue #2235）。
   */
  private async readStartConditionsInScope(
    run: TaskRun | undefined,
  ): Promise<ReadonlyMap<number, StartConditionCheck> | undefined> {
    const targets =
      run === undefined
        ? []
        : listTasks(run).flatMap((t) =>
            t.existingIssueNumber !== undefined && needsStartConditionCheck(run, t)
              ? [t.existingIssueNumber]
              : [],
          );
    const checks = await this.readStartConditions(run, targets);
    return this.disposed ? undefined : checks;
  }

  /** 閉じる途中なので画面には出さず、ログに残して失敗を返す。 */
  private closedWhileReading(runId: string): ControllerResult {
    this.deps.log(`[task run] ${runId}: ${CLOSED_WHILE_READING_MESSAGE}`);
    return { ok: false, message: CLOSED_WHILE_READING_MESSAGE };
  }

  /**
   * 範囲内の未確認のタスクの着手条件を確かめ、要るタスクに関門を立てる（Issue #2226）。範囲を省いて
   * 既存のrunを使い直すとき、#2222より前の版で作ったrunのタスクが一度も確かめられずに始まらないようにする。
   * 専有権が無ければ確かめずに成功を返し、`deferred`を付ける（Issue #2231）。専有権の無いウィンドウは
   * 工程を始めないので、このウィンドウが後で専有権を取ったとき、`pump`が工程を選ぶ前に確かめる。
   */
  async checkStartConditionsInScope(
    runId: string,
  ): Promise<ControllerResult & { deferred?: true }> {
    if (this.deps.store.find(runId) === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      this.uncheckedStartConditions.add(runId);
      return { ok: true, message: leased.message, deferred: true };
    }
    const checks = await this.readStartConditionsInScope(this.deps.store.find(runId));
    if (checks === undefined) {
      return this.closedWhileReading(runId);
    }
    const next = await this.updateRun(runId, (r) =>
      openStartConditionGates(r, checks, () => this.newId(), this.now()),
    );
    return next === undefined
      ? { ok: false, message: 'runが見つからない' }
      : { ok: true, message: '' };
  }

  /**
   * 範囲を持つrunで範囲内のタスクがすべて終わっていれば終える（Issue #2221）。範囲を狭める・
   * 承認する・再開するだけで範囲内が終わることがあり、工程の完了（`finishTaskRunIfDone`の通常の
   * 呼び出し元）を経ないため。中断中のrunは終えない（終えると再開できなくなる）。
   */
  private finishScopedRunIfDone(run: TaskRun): TaskRun {
    return run.roadmap?.scope === undefined || run.suspendedAt !== undefined
      ? run
      : finishTaskRunIfDone(run, this.now());
  }

  /**
   * ロードマップrunの範囲を置き換える（Issue #2221）。着手済みのタスクは範囲に関係なく進む。
   * 範囲へ入るタスクのIssueを別のrunが扱っていれば置き換えない。
   */
  async setRoadmapScope(runId: string, scope: readonly number[]): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    if (this.deps.store.find(runId)?.roadmap?.selection !== undefined) {
      return {
        ok: false,
        message:
          '初回計画の上限と承認済み範囲は変更できません。続きは新しいロードマップrunで計画してください',
      };
    }
    const list = scope.map((n) => `#${String(n)}`).join(', ');
    // 範囲内の未確認のタスクの着手条件をすべて確かめる（Issue #2222・#2226）。範囲外だったタスクに加え、
    // 範囲の無いrunや#2222より前の版で作ったrunのタスクも確かめていないことがある。同じ範囲を渡したときも確かめる
    const current = this.deps.store.find(runId);
    const startConditions = await this.readStartConditionsInScope(
      current === undefined ? undefined : setTaskRunScope(current, scope),
    );
    if (startConditions === undefined) {
      return this.closedWhileReading(runId);
    }
    let failure: string | undefined;
    const next = await this.updateRun(runId, (r) => {
      const scoped = setTaskRunScope(r, scope);
      const gated = openStartConditionGates(
        scoped,
        startConditions,
        () => this.newId(),
        this.now(),
      );
      if (scoped === r) {
        return gated;
      }
      failure = this.findIssueConflict(scoped);
      return failure === undefined
        ? this.finishScopedRunIfDone(
            withRoadmapNotices(
              gated,
              [{ kind: 'warning', body: `runの範囲を置き換えた: ${list}` }],
              this.now(),
              () => this.newId(),
            ),
          )
        : r;
    });
    if (next === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    if (failure !== undefined) {
      return { ok: false, message: `範囲を置き換えられない: ${failure}` };
    }
    if (next.finishedAt !== undefined) {
      return {
        ok: true,
        message: `runの範囲を${list}にした。範囲内のタスクがすべて終わっているためrunを終えた`,
      };
    }
    this.pumpLater(runId);
    return { ok: true, message: `runの範囲を${list}にした` };
  }

  /**
   * ロードマップを読み直す（Kanbanの「ロードマップを読み直す」とOrchestratorの`sync_roadmap`。
   * Issue #1623）。差分は`run.roadmap.notices`へ足し、Orchestratorへはイベントで届く。計画は変えない。
   */
  async syncRoadmap(runId: string): Promise<ControllerResult> {
    if (this.roadmapFollower === undefined) {
      return { ok: false, message: 'ロードマップIssueを読み書きできない' };
    }
    return this.roadmapFollower.sync(runId);
  }

  /** タスクのmergeと後片付けが済んだ（Runnerの`onTaskMerged`）。ロードマップの行を`[x]`にする。 */
  handleTaskMerged(runId: string, taskId: string): void {
    this.roadmapFollower?.handleTaskMerged(runId, taskId);
  }

  /** run全体の一時停止と再開（Kanbanから）。停止中は新しい工程を始めない。実行中の工程は止めない。 */
  async setHalted(runId: string, halted: boolean): Promise<ControllerResult> {
    const haltRequestsBefore = this.haltRequests.get(runId);
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    if (halted) {
      this.noteHaltRequest(runId);
    } else if (this.isReloadHoldUnsaved(runId)) {
      // 一時停止を保存できないまま人へ回したrunは、保存を伴わずに保留を解く（Issue #2233）
      this.releaseUnsavedReloadHold(runId);
      return { ok: true, message: 'runの保留を解いた' };
    }
    // 一時停止を解くと工程が始まるため、同じ更新で着手条件の関門を立てる（Issue #2226）
    let checks: ReadonlyMap<number, StartConditionCheck> | undefined;
    if (!halted) {
      checks = await this.readStartConditionsInScope(this.deps.store.find(runId));
      if (checks === undefined) {
        return this.closedWhileReading(runId);
      }
    }
    let superseded = false;
    let stale = false;
    // 中断中のrunは再開（`resumeRun`）で一時停止を解く
    const next = await this.updateRun(runId, (r) => {
      // 着手条件を読む間に停止の指示が入ったら、その指示を残す
      superseded = !halted && this.haltRequests.get(runId) !== haltRequestsBefore;
      if (superseded || !isTaskRunActive(r)) {
        return r;
      }
      const gated =
        checks === undefined
          ? r
          : openStartConditionGates(r, checks, () => this.newId(), this.now());
      // 専有権を待った後の古い状態のrun（待機中や、待った後の一時停止の保存に失敗したrun）は、
      // 自動再開の操作を当てずに解く。再読み込みで止めた工程は「やり直す」で始める（Issue #2231）。
      // 待つ間に人が一時停止したrunも、専有権を取れたのでその場で待った後と同じく工程を残す
      // （Issue #2233）
      stale = this.staleReloads.has(runId);
      return setTaskRunHaltedByUser(
        stale ? holdStagesAfterLeaseWait(gated, this.now()) : gated,
        halted,
      );
    });
    if (next === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    if (superseded) {
      return { ok: false, message: '解除の途中で停止の指示が入ったため、一時停止を解かなかった' };
    }
    if (halted && stale) {
      this.noteStaleReloadHalted(runId);
    }
    if (!halted) {
      // 人が確かめて再開したので、自動再開を人へ回した理由と古い状態の印を消す（Issue #2231）
      if (stale) {
        this.abandonReload(runId);
      }
      this.staleReloads.delete(runId);
      if (this.reloadNotices.delete(runId)) {
        this.refreshKanban(runId);
      }
      this.pumpLater(runId);
    }
    return { ok: true, message: halted ? 'runを一時停止した' : 'runの一時停止を解いた' };
  }

  private noteHaltRequest(runId: string): void {
    this.haltRequests.set(runId, (this.haltRequests.get(runId) ?? 0) + 1);
  }

  /** 呼んだ時点より後に停止の指示（`halt`はいずれか、`suspend`は中断）が入ったかを返す関数を作る。 */
  private watchStopRequests(runId: string): () => { halt: boolean; suspend: boolean } {
    const halt = this.haltRequests.get(runId);
    const suspend = this.suspendRequests.get(runId);
    return () => ({
      halt: this.haltRequests.get(runId) !== halt,
      suspend: this.suspendRequests.get(runId) !== suspend,
    });
  }

  /**
   * runの表示名を付け替える（Issue #1561）。空なら名前を外す。runが無ければ`false`。
   * 表示だけの変更で工程の動きに関わらないため、専有権を持たないウィンドウからも受け付ける
   * （Issue #1636。他の書き換えは`ensureLease`で専有権を持つウィンドウに限る）。
   */
  async setTitle(runId: string, title: string): Promise<boolean> {
    return (await this.updateRun(runId, (r) => setTaskRunTitle(r, title))) !== undefined;
  }

  /** 同じフォルダの動いているrun（並行して動かせるため複数ありうる）。中断中のrunは含まない。 */
  listActive(workspaceRoot: string): TaskRun[] {
    return this.deps.store.listActive(workspaceRoot);
  }

  /** 同じフォルダのrun（中断中・終了を含む。保存の上限で消えたrunは含まない）。 */
  listInFolder(workspaceRoot: string): TaskRun[] {
    return this.deps.store.list().filter((r) => r.workspaceRoot === workspaceRoot);
  }

  /**
   * 人がrunを終える（Issue #1558）。先に一時停止して新しい工程を始めないようにし、動いている
   * 工程セッションを止めてから`finishedAt`を立てる。Orchestratorのセッションは呼び出し側が閉じる。
   */
  async finishRun(runId: string): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    this.noteHaltRequest(runId);
    const halted = await this.updateRun(runId, (r) =>
      r.finishedAt === undefined ? setTaskRunHaltedByUser(r, true) : r,
    );
    if (halted === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    if (halted.finishedAt !== undefined) {
      return { ok: true, message: 'runは終わっている' };
    }
    await this.stopRunningStages(halted);
    await this.updateRun(runId, (r) => finishTaskRun(r, this.now()));
    await this.deps.lease?.release(runId);
    return { ok: true, message: 'runを終えた' };
  }

  /**
   * 人がrunを中断する（Issue #1560）。`finishRun`と同じ手順で、`finishedAt`の代わりに中断を立てる。
   * worktreeとブランチは残す。Orchestratorのセッションは呼び出し側が閉じる。
   * 既に中断しているrunには`ok: true`を返す（冪等）。「開始」の選択肢やKanbanでのrunの入れ替えは、
   * 中断の成否だけを見て次へ進むため、別の操作が先に中断していても失敗扱いにしない（Issue #1565）。
   */
  async suspendRun(runId: string): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    this.noteHaltRequest(runId);
    this.suspendRequests.set(runId, (this.suspendRequests.get(runId) ?? 0) + 1);
    const halted = await this.updateRun(runId, (r) =>
      isTaskRunActive(r) ? setTaskRunHaltedByUser(r, true) : r,
    );
    if (halted === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    if (halted.finishedAt !== undefined) {
      return { ok: false, message: 'runは終わっている' };
    }
    if (halted.suspendedAt !== undefined) {
      return { ok: true, message: 'runは中断している' };
    }
    // 一時停止中の工程はセッションが無いため止めず、一時停止のまま残す（Issue #1629）
    await this.stopRunningStages(halted, { keepPaused: true });
    await this.updateRun(runId, (r) => suspendTaskRun(r, this.now()));
    await this.deps.lease?.release(runId);
    return { ok: true, message: 'runを中断した' };
  }

  /**
   * 中断したrunを再開する（Issue #1560）。同じフォルダに動いているrunがあれば、`parallel`のときだけ
   * 並行して再開し（Issue #1562）、それ以外は拒否する（呼び出し側が先にそちらを中断させる）。
   * 中断で止めた工程は自動では始めず、「やり直す」かOrchestratorの判断で動かす。Orchestratorは
   * 呼び出し側が開く。
   */
  resumeRun(runId: string, options: { parallel?: boolean } = {}): Promise<ControllerResult> {
    // 順番待ちと着手条件を読む間に出した停止の指示を、再開で打ち消さない（Issue #2226）
    const since = this.watchStopRequests(runId);
    // `startRun`と同じキューに通し、動いているrunの確認と再開の間に別のrunが割り込まないようにする
    return this.startQueue.enqueue(async (): Promise<ControllerResult> => {
      const run = this.deps.store.find(runId);
      if (run === undefined) {
        return { ok: false, message: 'runが見つからない' };
      }
      if (run.finishedAt !== undefined) {
        return { ok: false, message: 'runは終わっている' };
      }
      if (run.suspendedAt === undefined) {
        return { ok: true, message: 'runは中断していない' };
      }
      if (options.parallel !== true && this.deps.store.listActive(run.workspaceRoot).length > 0) {
        return { ok: false, message: 'このフォルダには動いているrunがある。先にそのrunを中断する' };
      }
      const leased = await this.ensureLease(runId);
      if (!leased.ok) {
        return leased;
      }
      // 中断の間に版が上がった（#2222より前に作った）runは、範囲内のタスクの着手条件を確かめていない
      // ことがあるため、再開と同じ更新で関門を立てる（Issue #2226）
      const checks = await this.readStartConditionsInScope(this.deps.store.find(runId));
      if (checks === undefined) {
        return this.closedWhileReading(runId);
      }
      let stop = since();
      let finishedMeanwhile = false;
      const resumed = await this.updateRun(runId, (r) => {
        stop = since();
        finishedMeanwhile = r.finishedAt !== undefined;
        return !finishedMeanwhile && !stop.suspend
          ? this.finishScopedRunIfDone(
              setTaskRunHaltedByUser(
                resumeTaskRun(openStartConditionGates(r, checks, () => this.newId(), this.now())),
                stop.halt,
              ),
            )
          : r;
      });
      if (finishedMeanwhile) {
        await this.deps.lease?.release(runId);
        return { ok: false, message: 'runは終わっている' };
      }
      if (stop.suspend) {
        await this.deps.lease?.release(runId);
        return { ok: false, message: SUSPENDED_WHILE_RESUMING_MESSAGE };
      }
      if (resumed?.finishedAt !== undefined) {
        return {
          ok: true,
          message: 'runを再開したが、範囲内のタスクがすべて終わっているため終えた',
        };
      }
      this.pumpLater(runId);
      return { ok: true, message: stop.halt ? RESUMED_HALTED_MESSAGE : 'runを再開した' };
    });
  }

  /**
   * 終わったrunか中断中のrunを、同じフォルダの動いているrunと並行して再び動かす（Issue #1620）。
   * `finishedAt`と中断を外して一時停止を解く。終了・中断で止めた工程は自動では始めず、
   * 「やり直す」かOrchestratorの判断で動かす。`finishRun`はworktreeとブランチを片付けないため、
   * 工程はそのまま続けられる。Orchestratorは呼び出し側が開く。
   */
  reopenRun(runId: string): Promise<ControllerResult> {
    const since = this.watchStopRequests(runId);
    // `startRun`・`resumeRun`と同じキューに通す
    return this.startQueue.enqueue(async (): Promise<ControllerResult> => {
      const run = this.deps.store.find(runId);
      if (run === undefined) {
        return { ok: false, message: 'runが見つからない' };
      }
      if (isTaskRunActive(run)) {
        return { ok: false, message: 'runは動いている' };
      }
      const leased = await this.ensureLease(runId);
      if (!leased.ok) {
        return leased;
      }
      // 再び動かすrunも、同じ更新で着手条件の関門を立てる（Issue #2226）
      const checks = await this.readStartConditionsInScope(this.deps.store.find(runId));
      if (checks === undefined) {
        return this.closedWhileReading(runId);
      }
      let stop = since();
      await this.updateRun(runId, (r) => {
        stop = since();
        return isTaskRunActive(r) || stop.suspend
          ? r
          : setTaskRunHaltedByUser(
              openStartConditionGates(
                reopenTaskRun(r, this.now()),
                checks,
                () => this.newId(),
                this.now(),
              ),
              stop.halt,
            );
      });
      if (stop.suspend) {
        await this.deps.lease?.release(runId);
        return { ok: false, message: SUSPENDED_WHILE_RESUMING_MESSAGE };
      }
      this.pumpLater(runId);
      return { ok: true, message: stop.halt ? RESUMED_HALTED_MESSAGE : 'runを再開した' };
    });
  }

  /** 実行中の工程セッションを止める。先に一時停止にして、新しい工程を始めない状態で呼ぶ。 */
  private async stopRunningStages(
    run: TaskRun,
    options: { keepPaused?: boolean } = {},
  ): Promise<void> {
    if (options.keepPaused === true) {
      // 再開を受け付けて開き直す前の工程は一時停止へ戻す。runを再開しても勝手に開き直さない
      for (const task of listTasks(run)) {
        if (task.pause?.phase === 'resuming') {
          await this.updateRun(run.runId, (r) => markStagePaused(r, task.taskId, this.now()));
        }
      }
    }
    const running = listTasks(run).filter((task) => {
      const stage = currentStage(task);
      const paused = task.pause !== undefined && task.pause.phase !== 'requested';
      return (
        stage !== undefined &&
        task.stages[stage].status === 'running' &&
        !(options.keepPaused === true && paused)
      );
    });
    // 1つの工程で止め損ねても、残りの工程を止めて終了・中断まで進める
    const results = await Promise.allSettled(
      running.map((task) => this.deps.runner.stopStage(run.runId, task.taskId)),
    );
    results.forEach((result, i) => {
      if (result.status === 'rejected') {
        this.deps.log(
          `[task run] ${running[i]?.taskId ?? ''}の工程を止められませんでした: ${String(result.reason)}`,
        );
      }
    });
  }

  /**
   * 止まった工程をやり直せる状態へ戻す（Kanbanから）。工程は未着手に戻り、Orchestratorが
   * 設定を決め直すのを待つ（判断待ちのイベントがOrchestratorへ届く）。失敗の関門が開いていれば、
   * ユーザーの「やり直す」判断として決着させる（Reflexの判定より優先する）。
   */
  async retryStage(runId: string, taskId: string): Promise<ControllerResult> {
    if (mergeRecoveryOnly(runId, taskId)) {
      return {
        ok: false,
        message: '復旧対象です。保持を承認してウィンドウを再読み込みしてください',
      };
    }
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    let rejection: string | undefined;
    const next = await this.updateRun(runId, (r) => {
      const task = getTask(r, taskId);
      const stage = task === undefined ? undefined : currentStage(task);
      if (r.finishedAt !== undefined) {
        rejection = 'このrunは終わっている';
        return r;
      }
      if (r.suspendedAt !== undefined) {
        rejection = 'このrunは中断している。先に再開する';
        return r;
      }
      if (task === undefined || stage === undefined || task.stages[stage].status !== 'halted') {
        rejection = '止まっている工程が無い';
        return r;
      }
      if (task.attention === 'stopping') {
        rejection = '停止処理中';
        return r;
      }
      const gate = findOpenGate(task);
      if (gate === undefined) {
        return resetStageForRetry(r, taskId, this.now());
      }
      if (gate.kind === 'reviewFindings') {
        rejection = 'レビューの関門を先に決着させる（差し戻す、または残った点を承知で進める）';
        return r;
      }
      if (gate.kind === 'startCondition') {
        rejection = '着手条件の関門を先に決着させる（満たした、または今回は外す）';
        return r;
      }
      const resolved = resolveStageGate(
        r,
        taskId,
        gate.gateId,
        { choice: 'retry', by: 'user' },
        this.now(),
      );
      if (resolved === r) {
        rejection = '関門を決着させられなかった';
      }
      return resolved;
    });
    if (next === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    if (rejection !== undefined) {
      return { ok: false, message: `${taskId}をやり直せない: ${rejection}` };
    }
    // コードで行う工程は設定の判断を待たないので、ここで始める
    this.pumpLater(runId);
    const retried = getTask(next, taskId);
    const stage = retried === undefined ? undefined : currentStage(retried);
    return {
      ok: true,
      message:
        stage !== undefined && isCodeStage(stage)
          ? `${taskId}の起票をやり直す`
          : `${taskId}をやり直せる状態へ戻した。Orchestratorが設定を決め直す`,
    };
  }

  /** Kanbanのネイティブ確認で選択したPRに保持承認を保存する。 */
  async approveTaskMergeRetention(
    runId: string,
    taskId: string,
    pullRequest: NonNullable<OrchestratedTask['pullRequest']>,
  ): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    let saved = false;
    await this.updateRun(runId, (run) => {
      const next = approveMergeRetention(run, taskId, pullRequest, this.now());
      saved = next !== run;
      return next;
    });
    return saved
      ? {
          ok: true,
          message:
            '保持を承認しました。すでにマージ済みの場合はウィンドウを再読み込みして再判定してください',
        }
      : { ok: false, message: '対象PRが変わったか、mergeとcleanupが実行中または完了しています' };
  }

  /**
   * 工程が止まったタスクを、理由付きでmergeせずに完了にする（Kanbanから。Issue #1851）。重複・
   * 取り下げのようにPRをmergeしないと決めたタスクに使う。失敗の関門が開いていれば、ユーザーの
   * 「mergeせずに完了にする」判断として決着させる。全タスクが終わればrunも終える。
   */
  async closeTask(runId: string, taskId: string, reason: string): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    let rejection: string | undefined;
    const next = await this.updateRun(runId, (r) => {
      const task = getTask(r, taskId);
      const stage = task === undefined ? undefined : currentStage(task);
      if (r.finishedAt !== undefined) {
        rejection = 'このrunは終わっている';
        return r;
      }
      if (r.suspendedAt !== undefined) {
        rejection = 'このrunは中断している。先に再開する';
        return r;
      }
      if (reason.trim() === '') {
        rejection = '理由が空';
        return r;
      }
      if (task === undefined || stage === undefined || task.stages[stage].status !== 'halted') {
        rejection = '止まっている工程が無い';
        return r;
      }
      if (task.attention === 'stopping') {
        rejection = '停止処理中';
        return r;
      }
      const gate = findOpenGate(task);
      if (gate?.kind === 'reviewFindings') {
        rejection = 'レビューの関門を先に決着させる（差し戻す、または残った点を承知で進める）';
        return r;
      }
      const closed =
        gate === undefined
          ? closeTaskWithoutMerge(r, taskId, { reason, by: 'user' }, this.now())
          : resolveStageGate(
              r,
              taskId,
              gate.gateId,
              { choice: 'close', by: 'user', closeReason: reason },
              this.now(),
            );
      if (closed === r) {
        rejection = '完了にできなかった';
        return r;
      }
      return finishTaskRunIfDone(closed, this.now());
    });
    if (next === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    if (rejection !== undefined) {
      return { ok: false, message: `${taskId}を完了にできない: ${rejection}` };
    }
    this.cleanupOptimizeLater(runId, taskId);
    this.pumpLater(runId);
    return { ok: true, message: `${taskId}をmergeせずに完了にした` };
  }

  /**
   * 再読み込み後の復元。終わっていないrunを再読み込み後の状態にする（`reconcileTaskRunOnReload`）。
   * 再読み込みの間にmergeされたタスクは後片付けまで行う。自動再開の設定（Issue #2225）が有効なら、
   * 人が止めていないrunは専有権を取って続きから進める。無効ならrunは人が「再開」するまで止めておき、
   * 実行中だった工程のうち会話が残っているものだけ同じ会話を開き直す（Issue #1670）。
   */
  async restore(options: TaskRunRestoreOptions = {}): Promise<void> {
    const autoResume = this.deps.autoResumeAfterReload?.() === true;
    const restored: TaskRun[] = [];
    for (const run of this.deps.store.list()) {
      if (run.finishedAt !== undefined) {
        this.lastSeen.set(run.runId, run);
        continue;
      }
      let merged: string[] = [];
      try {
        const facts = await this.collectReloadFacts(run);
        const next = await this.deps.store.update(run.runId, (current) => {
          const previous = current ?? run;
          const reconciled = reconcileTaskRunOnReload(previous, facts, this.now(), { autoResume });
          merged = listTasks(reconciled)
            .filter(
              (task) =>
                task.stages.mergeCleanup.status === 'done' &&
                getTask(previous, task.taskId)?.stages.mergeCleanup.status !== 'done',
            )
            .map((task) => task.taskId);
          return reconciled;
        });
        if (autoResume && !next.haltedByUser && next.suspendedAt === undefined) {
          // 以降の`pump`は、どの経路からでも工程を選ぶ前に自動再開の操作を反映する
          this.unappliedReloads.add(run.runId);
        }
        this.lastSeen.set(run.runId, next);
        restored.push(next);
      } catch (e: unknown) {
        merged = [];
        // 1件の保存失敗で残りのrunの復元を止めない
        this.deps.log(`[task run] ${run.runId}を復元できませんでした: ${String(e)}`);
      }
      for (const taskId of merged) {
        try {
          await this.deps.runner.cleanupRestoredTask(run.runId, taskId);
        } catch (e: unknown) {
          this.deps.log(`[task run] ${taskId}のmerge後の後片付けに失敗しました: ${String(e)}`);
        }
      }
    }
    // 工程の開始は同じフォルダの他のrunにも及ぶため、全runを復元してから再開する
    await Promise.all(
      restored.map(async (run) => {
        if (autoResume && !run.haltedByUser) {
          await this.resumeAfterReload(run.runId, options, { delayMs: RELOAD_RETRY_INITIAL_MS });
        } else if (listResumingStages(run).length > 0) {
          // 再読み込みで終わった工程は同じ会話を開き直す（Issue #1670）。runは止めたままなので、
          // 新しい工程は人が「再開」するまで始まらない
          this.pumpLater(run.runId);
        }
      }),
    );
  }

  /** 専有権の空きを待つ試し直しをやめる。ウィンドウを閉じるときに呼ぶ。 */
  dispose(): void {
    this.disposed = true;
    this.disposal.abort();
    for (const timer of this.reloadWaits.values()) {
      clearTimeout(timer);
    }
    this.reloadWaits.clear();
  }

  /**
   * `pump`が工程を選ぶ前の反映が残っていれば、1回だけ反映する。専有権を持つ状態で`pump`が工程を
   * 選ぶ前に呼ぶ。反映するのは次の2つで、着手条件の確認の入口をここ1か所にまとめる（Issue #2231）。
   * - 再読み込み後の自動再開の操作（回数の加算を含む。Issue #2225）。他の経路の`pump`が先に専有権を
   *   取っても、回数を数えずに開き直さないため
   * - 専有権が無くて後回しにした着手条件の確認（`checkStartConditionsInScope`。Issue #2231）
   *
   * 自動再開の失敗で人へ回したrunは、人が再開するまで`false`を返し、`pump`は工程を選ばない
   * （一時停止中でも開き直す再読み込みの再開待ちの工程を含む。Issue #2233）。一時停止を保存できて
   * いなければ、先に保存を試し直す。
   */
  applyPendingReload(runId: string): Promise<boolean> {
    const running = this.preparingPumps.get(runId);
    if (running !== undefined) {
      return running;
    }
    const reload = this.unappliedReloads.has(runId);
    const startConditions = this.uncheckedStartConditions.has(runId);
    if (!reload && !startConditions && !this.isReloadHoldUnsaved(runId)) {
      return Promise.resolve(!this.isHeldAfterFailedReload(runId));
    }
    // 保存に失敗したら印を残し、次の`pump`でやり直す
    const applying = this.prepareBeforePump(runId, reload, startConditions)
      // 反映の途中で人へ回すことがあるため、戻る時点で確かめ直す
      .then((ready) => ready && !this.isHeldAfterFailedReload(runId))
      .finally(() => {
        this.preparingPumps.delete(runId);
      });
    this.preparingPumps.set(runId, applying);
    return applying;
  }

  private async prepareBeforePump(
    runId: string,
    reload: boolean,
    startConditions: boolean,
  ): Promise<boolean> {
    if (this.deps.store.find(runId) === undefined) {
      this.unappliedReloads.delete(runId);
      this.uncheckedStartConditions.delete(runId);
      return true;
    }
    if (!(await this.retryReloadHold(runId))) {
      return false;
    }
    // 待った印を設定の無効より先に見る。無効の分岐は工程を当てずに残さないため、待った後の古い
    // 状態のまま会話を開き直してしまう（Issue #2233）
    if (reload && this.staleReloads.has(runId)) {
      await this.haltStaleReload(runId);
      if (!startConditions) {
        return true;
      }
    } else if (reload && this.deps.autoResumeAfterReload?.() !== true) {
      await this.haltForDisabledReload(runId);
      this.unappliedReloads.delete(runId);
      if (!startConditions) {
        return true;
      }
    }
    // 失敗して人の「再開」へ回したrunは、人が再開するまで操作を当てずに残す（`failReload`）。
    // `applyReloadAutoResume`は一時停止中のrunを変えないため、ここで印を消すと操作が失われる
    const applyReload = this.unappliedReloads.has(runId) && !this.isHeldAfterFailedReload(runId);
    // 自動再開と後回しにした確認は人の操作なしに工程を始めるため、範囲内の未確認のタスクの着手条件を
    // 先に確かめる（Issue #2226）。`pump`は反映が済むまで工程を選ばない。関門を開いたことはKanbanと
    // Orchestratorへ知らせる
    const since = this.watchStopRequests(runId);
    const checks = await this.readStartConditionsInScope(this.deps.store.find(runId));
    // ウィンドウを閉じて試し直しを打ち切った読み取りの結果では、関門も自動再開の操作も保存しない
    // （Issue #2233）。次の起動でもう一度確かめる
    if (checks === undefined) {
      return false;
    }
    let held = false;
    const gated = await this.updateRun(runId, (r) => {
      const opened = openStartConditionGates(r, checks, () => this.newId(), this.now());
      // 読む間に停止の指示が入ったら、すぐ解かれていても自動再開の操作を捨てる（Issue #2235）。
      // 印にするのは、保存に失敗してやり直すときにも捨てるため
      if (applyReload && since().halt) {
        this.discardedResumes.add(runId);
      }
      held = this.discardedResumes.has(runId);
      return held ? holdStagesAfterLeaseWait(opened, this.now()) : opened;
    });
    if (held) {
      this.discardedResumes.delete(runId);
      this.unappliedReloads.delete(runId);
    }
    this.uncheckedStartConditions.delete(runId);
    if (held || !applyReload || this.isHeldAfterFailedReload(runId)) {
      return true;
    }
    if (gated === undefined || gated.haltedByUser) {
      // 人が一時停止しているrunは、設定の無効や待った後と同じく自動再開の操作を捨てる。人が再開した
      // 後、再読み込みで止めた工程は「やり直す」で始める（Issue #2233）
      this.unappliedReloads.delete(runId);
      return true;
    }
    // 判断待ちになった工程の知らせと自動開始は差分から出すため、`updateRun`を通す（Issue #2231）
    await this.updateRun(runId, (r) => applyReloadAutoResume(r, this.now()));
    this.unappliedReloads.delete(runId);
    return true;
  }

  /** 自動再開の失敗で人へ回した（`failReload`）。runの一時停止を保存できたかは問わない。 */
  private isHeldAfterFailedReload(runId: string): boolean {
    return this.reloadNotices.get(runId)?.kind === 'failed';
  }

  /**
   * 自動再開の失敗で人へ回したのに、runの一時停止を保存できていない（Issue #2233）。Mission Controlの
   * 表示も使う（Issue #2235）。
   */
  isReloadHoldUnsaved(runId: string): boolean {
    const run = this.deps.store.find(runId);
    return isReloadHoldUnsaved(
      this.reloadNotices.get(runId),
      run === undefined
        ? undefined
        : { haltedByUser: run.haltedByUser, active: isTaskRunActive(run) },
    );
  }

  /**
   * 一時停止を保存できないまま人へ回したrunの一時停止を、もう一度保存する（Issue #2233）。保存できた・
   * 要らなければ`true`。保存の失敗は`failReload`がログへ1回残したので、ここでは残さない。
   */
  private async retryReloadHold(runId: string): Promise<boolean> {
    if (!this.isReloadHoldUnsaved(runId)) {
      return true;
    }
    try {
      await this.updateRun(runId, (r) =>
        isTaskRunActive(r) ? setTaskRunHaltedByUser(r, true) : r,
      );
    } catch {
      return false;
    }
    if (this.isReloadHoldUnsaved(runId)) {
      return false;
    }
    this.refreshKanban(runId);
    return true;
  }

  /**
   * 一時停止を保存できないまま人へ回したrunの保留を、人の「再開」で保存を伴わずに解く（Issue #2233）。
   * 自動再開の操作は捨てる（再読み込みで止めた工程は「やり直す」で始める）。反映していない操作や
   * 待った後の古い状態が残っていれば、再開待ちの工程も開き直さずに一時停止にする。工程を選ぶ前に
   * 着手条件を確かめるよう、確認を後回しにした印を付ける。
   */
  private releaseUnsavedReloadHold(runId: string): void {
    if (this.unappliedReloads.has(runId) || this.staleReloads.has(runId)) {
      this.discardedResumes.add(runId);
    }
    this.abandonReload(runId);
    this.reloadNotices.delete(runId);
    this.uncheckedStartConditions.add(runId);
    this.refreshKanban(runId);
    this.pumpLater(runId);
  }

  /**
   * 専有権を待った後のrunを一時停止にし、理由をKanbanへ出す（Issue #2231）。自動再開の操作は
   * 反映せずに捨てる（人が確かめて「再開」した後、再読み込みで止めた工程は「やり直す」で始める）。
   */
  private async haltStaleReload(runId: string): Promise<void> {
    await this.updateRun(runId, (r) => haltRunAfterLeaseWait(r, this.now()));
    this.noteStaleReloadHalted(runId);
  }

  /**
   * 待った後のrunを一時停止にした後の後始末（`haltStaleReload`と、待つ間の人の一時停止。Issue #2233）。
   * 自動再開の操作と待った印を捨て、待機のタイマーを止め、理由をKanbanへ出す。
   */
  private noteStaleReloadHalted(runId: string): void {
    this.unappliedReloads.delete(runId);
    this.staleReloads.delete(runId);
    this.stopReloadWait(runId);
    this.reloadNotices.set(runId, { kind: 'staleAfterLeaseWait' });
    this.deps.log(
      `[task run] ${runId}: 再読み込み後に別のウィンドウが専有権を持っていたため、自動で再開せず一時停止にしました`,
    );
    this.refreshKanban(runId);
  }

  /** 専有権を待つ間に自動再開を無効にしたrunは、はじめから無効のときと同じく一時停止にする。 */
  private async haltForDisabledReload(runId: string): Promise<void> {
    await this.updateRun(runId, (r) =>
      isTaskRunActive(r) && r.planStatus === 'approved' ? setTaskRunHaltedByUser(r, true) : r,
    );
  }

  /**
   * 再読み込みの後、runの専有権を取って自動再開する（Issue #2225）。取れなければ工程を再開待ち・
   * 停止のまま残し、間隔を延ばしながら試し直す。専有権を待ったrunは、後で取れても自動再開せずに
   * 一時停止にする（待つ間に別のウィンドウが進めた状態は見えないため。Issue #2231）。専有権と
   * 関係のない例外（保存の失敗など）では待たずにやめ、理由をKanbanへ出して人の「再開」に回す。
   */
  private async resumeAfterReload(
    runId: string,
    options: TaskRunRestoreOptions,
    attempt: { delayMs: number },
  ): Promise<void> {
    const run = this.deps.store.find(runId);
    if (
      this.disposed ||
      run === undefined ||
      run.finishedAt !== undefined ||
      run.suspendedAt !== undefined
    ) {
      this.abandonReload(runId);
      return;
    }
    try {
      const disabled = this.deps.autoResumeAfterReload?.() !== true;
      // 人が止めていた・設定を無効にしたrunは、はじめから無効のときと同じく一時停止にして、
      // 会話の開き直しだけにする。ただし待った印のあるrunは打ち切らず、専有権を取ってから待った後と
      // 同じく工程を残して一時停止にする（古い状態のまま会話を開き直さない。Issue #2233）
      if ((disabled || run.haltedByUser) && !this.staleReloads.has(runId)) {
        this.abandonReload(runId);
        if (disabled) {
          await this.haltForDisabledReload(runId);
        }
        if (listResumingStages(run).length > 0) {
          this.pumpLater(runId);
        }
        return;
      }
    } catch (e: unknown) {
      await this.failReload(runId, e);
      return;
    }
    let leased: boolean;
    try {
      leased = (await this.ensureLease(runId)).ok;
    } catch (e: unknown) {
      // 専有権の読み書きの失敗は、取れなかったときと同じく待って試し直す
      this.deps.log(`[task run] ${runId}の専有権を確かめられませんでした: ${String(e)}`);
      leased = false;
    }
    if (!leased) {
      this.staleReloads.add(runId);
      this.waitForLease(runId, options, attempt.delayMs);
      return;
    }
    if (this.disposed) {
      return;
    }
    let pumped: boolean;
    try {
      // 待った後のrunは、自動再開の操作を反映済みでも一時停止にする
      if (this.staleReloads.has(runId) && !this.unappliedReloads.has(runId)) {
        await this.haltStaleReload(runId);
      }
      await this.applyPendingReload(runId);
      // 人へ回したrunは工程を選ばない
      const handedToUser = this.reloadNotices.has(runId);
      pumped = handedToUser || (await this.deps.runner.pump(runId));
    } catch (e: unknown) {
      await this.failReload(runId, e);
      return;
    }
    if (!pumped) {
      // 工程を選ぶ前に専有権を失った
      this.waitForLease(runId, options, attempt.delayMs);
      return;
    }
    this.stopReloadWait(runId);
    this.refreshKanban(runId);
    // 工程を進める間に人が中断・終了・一時停止したrun、人へ回したrunは、再開を通知しない
    const resumed = this.deps.store.find(runId);
    if (
      !this.disposed &&
      resumed !== undefined &&
      isTaskRunActive(resumed) &&
      !resumed.haltedByUser &&
      !this.reloadNotices.has(runId)
    ) {
      options.onResumed?.(runId);
    }
  }

  private abandonReload(runId: string): void {
    this.unappliedReloads.delete(runId);
    this.staleReloads.delete(runId);
    this.stopReloadWait(runId);
  }

  /**
   * 専有権と関係のない例外で自動再開できなかった（Issue #2231）。同じ失敗を待機の試し直しで
   * 繰り返さないよう待機をやめ、ログを1回残し、理由をKanbanへ出して人の「再開」に回す。runの
   * 一時停止は計画の状態によらず試みる（承認待ちの計画でも`planApproved`のタスクは工程を始められる
   * ため。Issue #2233）。保存が失敗している場面では残せないことがあり、その場合は理由を出したうえで、
   * `pump`の前処理が一時停止を保存できるまで工程を選ばない（`retryReloadHold`）。
   * 自動再開の操作は捨てずに残し、人が「再開」した後の`pump`で反映する。
   */
  private async failReload(runId: string, e: unknown): Promise<void> {
    this.deps.log(
      `[task run] ${runId}を自動で再開できませんでした。人の「再開」を待ちます: ${String(e)}`,
    );
    this.reloadNotices.set(runId, {
      kind: 'failed',
      reason: e instanceof Error ? e.message : String(e),
    });
    const timer = this.reloadWaits.get(runId);
    clearTimeout(timer);
    this.reloadWaits.delete(runId);
    try {
      await this.updateRun(runId, (r) =>
        isTaskRunActive(r) ? setTaskRunHaltedByUser(r, true) : r,
      );
    } catch (haltError: unknown) {
      this.deps.log(`[task run] ${runId}を一時停止にできませんでした: ${String(haltError)}`);
    }
    this.refreshKanban(runId);
  }

  private waitForLease(runId: string, options: TaskRunRestoreOptions, delayMs: number): void {
    if (this.disposed) {
      return;
    }
    const first = !this.reloadWaits.has(runId);
    clearTimeout(this.reloadWaits.get(runId));
    const nextDelayMs = Math.min(delayMs * 2, RELOAD_RETRY_MAX_MS);
    this.reloadWaits.set(
      runId,
      setTimeout(() => {
        void this.resumeAfterReload(runId, options, { delayMs: nextDelayMs });
      }, delayMs),
    );
    if (first) {
      this.refreshKanban(runId);
    }
  }

  private stopReloadWait(runId: string): void {
    const timer = this.reloadWaits.get(runId);
    if (timer === undefined) {
      return;
    }
    clearTimeout(timer);
    this.reloadWaits.delete(runId);
    this.refreshKanban(runId);
  }

  /** 終わっていないタスクの外部の状態を集める。取得に失敗した事実は`undefined`にする。 */
  private async collectReloadFacts(run: TaskRun): Promise<Map<string, TaskExternalFacts>> {
    const root = run.workspaceRoot;
    const { observation } = this.deps;
    const orUndefined = <T>(p: Promise<T>): Promise<T | undefined> => p.catch(() => undefined);
    const entries = await Promise.all(
      listTasks(run)
        .filter((task) => !isTaskDone(task))
        .map(async (task): Promise<[string, TaskExternalFacts]> => {
          const { pullRequest, worktreePath, issueNumber, branch } = task;
          const retention = mergeRetention(run.runId, task);
          const retainedMerge =
            retention === 'default'
              ? undefined
              : {
                  pullRequest,
                  issueNumber,
                  branch,
                  problem:
                    retention === 'awaitingApproval'
                      ? RETENTION_APPROVAL_REQUIRED
                      : await retainedMergeProblem(observation, root, run.runId, task),
                };
          if (
            retainedMerge !== undefined &&
            (retainedMerge.problem === undefined || currentStage(task) === 'mergeCleanup')
          ) {
            return [
              task.taskId,
              {
                pullRequestState: undefined,
                worktreeExists: undefined,
                issueState: undefined,
                retainedMerge,
              },
            ];
          }
          const [pullRequestState, worktreeExists, issueState] = await Promise.all([
            pullRequest === undefined
              ? undefined
              : orUndefined(observation.fetchPullRequestState(root, pullRequest.number)),
            worktreePath === undefined
              ? undefined
              : orUndefined(this.deps.pathExists(worktreePath)),
            // PRを作った後のIssueは見ない（reconcileTaskRunOnReloadの規則）
            issueNumber === undefined || pullRequest !== undefined
              ? undefined
              : orUndefined(observation.fetchIssueState(root, issueNumber)),
          ]);
          return [
            task.taskId,
            {
              pullRequestState,
              worktreeExists,
              issueState,
              ...(retainedMerge === undefined ? {} : { retainedMerge }),
            },
          ];
        }),
    );
    return new Map(entries);
  }

  /**
   * Kanbanの盤面。`selectedRunId`が無ければ、いま開いているフォルダ（`currentFolders`）の動いているrun、
   * 無ければそのフォルダの最も新しいrunを選ぶ。
   */
  board(
    selectedRunId: string | undefined,
    currentFolders: readonly string[],
    optimizeTrials?: ReadonlyMap<string, readonly OptimizeTrialRecord[]>,
  ): TaskRunKanbanBoard {
    return buildTaskRunKanban(
      this.deps.store.list(),
      selectedRunId,
      currentFolders,
      optimizeTrials,
    );
  }

  /**
   * 工程を始める（`start_stage`）。止まっている工程はやり直しとして未着手へ戻してから判定し、
   * 判定を通らなければ状態を変えない。並列枠やmergeの鍵が空いていなければ設定だけ受け付ける。
   */
  async startStage(
    runId: string,
    call: Extract<TaskRunOrchestratorCall, { tool: 'start_stage' }>,
  ): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    const run = this.deps.store.find(runId);
    if (run === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    const catalog = this.deps.modelCatalog(run.engine);
    const settings = checkStageSettings(
      catalog.models,
      catalog.fallbackEfforts,
      call.model,
      call.effort,
    );
    if (!settings.ok) {
      return settings;
    }
    const ref: StageRef = { taskId: call.taskId, stage: call.stage };
    const recommended = this.recommended.get(runId)?.get(recommendationKey(ref.taskId, ref.stage));
    const recorded = await this.recordDecision(runId, ref, true, (now) => ({
      model: settings.model,
      effort: settings.effort,
      reason: call.reason,
      instruction: call.instruction,
      recommended:
        recommended === undefined
          ? undefined
          : { model: recommended.model, effort: recommended.effort },
      decidedAt: now.toISOString(),
    }));
    if (!recorded.ok) {
      return recorded;
    }
    return {
      ok: true,
      message: `${call.taskId}の${call.stage}をmodel=${settings.model} effort=${settings.effort === '' ? '（既定）' : settings.effort}で受け付けた。並列枠が空き次第始まる。`,
    };
  }

  /**
   * 設定`agent.taskRun.autoStartStages.enabled`が有効なrunで、判断待ちの工程を推奨値のまま
   * 受け付ける（Issue #2031）。Orchestratorの`start_stage`と同じ記録をControllerが行う。
   * 始めた推奨値を返し、無効・推奨値が無い・推奨値がモデル一覧に無い・受け付けられない
   * （止まった工程のやり直しを含む）ときは`undefined`を返す（Orchestratorの判断に回す）。
   */
  async autoStartStage(
    runId: string,
    ref: StageRef,
  ): Promise<StageSettingsRecommendation | undefined> {
    const run = this.deps.store.find(runId);
    if (run === undefined || this.deps.autoStartStages?.(run.engine) !== true) {
      return undefined;
    }
    // やり直し（関門の決着・再読み込み後の復元・実装への差し戻しで未着手へ戻した工程）は、
    // 前回の設定を見直す余地があるのでOrchestratorに決めさせる
    const task = getTask(run, ref.taskId);
    if (task === undefined || task.stages[ref.stage].attempts.length > 0) {
      return undefined;
    }
    const recommendation = await this.recommend(runId, ref);
    if (recommendation === undefined) {
      return undefined;
    }
    const catalog = this.deps.modelCatalog(run.engine);
    const settings = checkStageSettings(
      catalog.models,
      catalog.fallbackEfforts,
      recommendation.model,
      recommendation.effort,
    );
    if (!settings.ok) {
      this.deps.log(
        `[task run] ${ref.taskId}の${ref.stage}は推奨値で自動開始できませんでした: ${settings.message}`,
      );
      return undefined;
    }
    if (!(await this.ensureLease(runId)).ok) {
      return undefined;
    }
    // 止まった工程のやり直しはしない（Orchestratorの判断を残す）。`decideStageStart`が断る
    const recorded = await this.recordDecision(runId, ref, false, (now) => ({
      model: settings.model,
      effort: settings.effort,
      reason: AUTO_START_REASON,
      instruction: undefined,
      recommended: { model: recommendation.model, effort: recommendation.effort },
      decidedAt: now.toISOString(),
    }));
    if (!recorded.ok) {
      this.deps.log(`[task run] ${recorded.message}（推奨値での自動開始）`);
      return undefined;
    }
    // 検証済みの値を返す（Orchestratorへの知らせにそのまま載せる）
    return { ...recommendation, model: settings.model, effort: settings.effort };
  }

  /** 計画を承認する主体（設定`agent.taskRun.planApproval.mode`。Issue #2073）。省略時は`human`。 */
  planApprovalMode(): PlanApprovalMode {
    return this.deps.planApprovalMode?.() ?? 'human';
  }

  /** このエンジンのrunで、判断待ちの工程を推奨値で自動開始するか（Issue #2031）。 */
  autoStartsStages(engine: TaskRunEngine): boolean {
    return this.deps.autoStartStages?.(engine) === true;
  }

  /**
   * 工程の設定（`StageDecision`）を記録し、並列枠の空きで始まるようにする（`start_stage`と
   * 推奨値での自動開始で共有）。`allowRetry`なら止まっている工程をやり直しとして未着手へ戻して
   * から判定する。判定を通らなければ状態を変えない。
   */
  private async recordDecision(
    runId: string,
    ref: StageRef,
    allowRetry: boolean,
    makeDecision: (now: Date) => StageDecision,
  ): Promise<ControllerResult> {
    let rejection: string | undefined;
    const next = await this.updateRun(runId, (r) => {
      const now = this.now();
      const task = getTask(r, ref.taskId);
      const retry =
        allowRetry &&
        task !== undefined &&
        currentStage(task) === ref.stage &&
        task.stages[ref.stage].status === 'halted' &&
        task.attention !== 'stopping';
      const base = retry ? resetStageForRetry(r, ref.taskId, now) : r;
      const decided = decideStageStart(base, ref.taskId, ref.stage);
      if (!decided.ok) {
        rejection =
          decided.reason === 'dependenciesUnmet'
            ? `${REJECTION_MESSAGES.dependenciesUnmet}（${decided.unmetDependencies.join(', ')}）`
            : REJECTION_MESSAGES[decided.reason];
        return r;
      }
      const updated = recordStageDecision(base, ref.taskId, ref.stage, makeDecision(now), now);
      if (updated === base) {
        rejection = '設定を記録できなかった';
        return r;
      }
      return updated;
    });
    if (next === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    if (rejection !== undefined) {
      return { ok: false, message: `${ref.taskId}の${ref.stage}を始められない: ${rejection}` };
    }
    this.forgetRecommendation(runId, ref);
    this.pumpLater(runId);
    return { ok: true, message: '' };
  }

  async stopStage(runId: string, taskId: string): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    const stopped = await this.deps.runner.stopStage(runId, taskId);
    return stopped
      ? { ok: true, message: `${taskId}の工程を止めた` }
      : { ok: false, message: `${taskId}の工程を止められなかった（動いていない、または報告済み）` };
  }

  /**
   * 工程を一時停止する（Issue #1629）。進行中のターンは止めず、終わったところでセッションを閉じる。
   * codexはapp-serverを工程間で共有するため、会話の購読を外すだけでメモリは空かない。
   */
  async pauseStage(runId: string, taskId: string, reason: string): Promise<ControllerResult> {
    // 工程セッションを持つのは専有権のあるウィンドウだけ（Issue #1628）
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    const run = this.deps.store.find(runId);
    if (run === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    const outcome = await this.deps.runner.pauseStage(runId, taskId, reason);
    if (!outcome.ok) {
      return {
        ok: false,
        message: `${taskId}を一時停止できなかった（${PAUSE_REJECTIONS[outcome.reason]}）`,
      };
    }
    const timing = outcome.waitingForTurn
      ? '進行中のターンが終わったところでセッションを閉じる'
      : 'セッションを閉じた';
    const memory =
      run.engine === 'codex'
        ? '。codexはapp-serverを工程間で共有するため会話の購読を外すだけで、メモリは空かない'
        : '。CLIと子プロセスを終了してメモリを空ける';
    return {
      ok: true,
      message: `${taskId}の一時停止を受け付けた。${timing}${memory}。並列枠は使わない。resume_stageで同じ会話から再開する`,
    };
  }

  async resumeStage(runId: string, taskId: string): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    // 開き直しの失敗は`failed`で止める。人の`stop_task`（`stopped`）が同じ間に割り込んでも取り違えない
    const failureOf = (): string | undefined => {
      const run = this.deps.store.find(runId);
      const task = run === undefined ? undefined : getTask(run, taskId);
      return task?.attention === 'failed' ? task.failure : undefined;
    };
    const failureBefore = failureOf();
    const accepted = await this.deps.runner.resumeStage(runId, taskId);
    if (!accepted) {
      return { ok: false, message: `${taskId}を再開できなかった（一時停止していない）` };
    }
    // 並列枠が空いていれば、受け付けた流れのまま開き直しまで済んでいる。開き直せずに工程が止まった
    // （worktreeや会話の記録が無い等）なら、その理由をここで返す（Issue #1638）
    const failure = failureOf();
    if (failure !== undefined && failure !== failureBefore) {
      return {
        ok: false,
        message: `${taskId}を再開できなかった: ${sanitizeInlineText(failure, RESUME_FAILURE_MAX_LENGTH)}`,
      };
    }
    return {
      ok: true,
      message:
        `${taskId}の再開を受け付けた。並列枠と資源の保留が空き次第、同じ会話を開き直して続きから進める。` +
        '開き直せなければ工程は失敗になり、理由はget_run_stateの「理由:」に出る',
    };
  }

  async instructTask(
    runId: string,
    taskId: string,
    instruction: string,
  ): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    const ok = await this.deps.runner.instructStage(runId, taskId, instruction);
    return ok
      ? { ok: true, message: `${taskId}へ指示を渡した。次の指示の頭に添えて届く` }
      : { ok: false, message: `${taskId}へ指示を渡せなかった（工程セッションが動いていない）` };
  }

  /**
   * runの目的を直す（Orchestratorの`set_goal`と、既存runへの`start_roadmap_orchestrator`。Issue #2193）。
   * 理由と前のgoalを`goalRevisions`へ残し、Kanbanに出す。`goal`と`reason`は呼び出し側で均した値。
   */
  async setGoal(runId: string, goal: TaskRunGoal, reason: string): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    const next = await this.updateRun(runId, (r) =>
      setTaskRunGoal(r, goal, reason, this.now().toISOString()),
    );
    if (next === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    return {
      ok: true,
      message: `goalを直した（理由: ${sanitizeInlineText(reason, GOAL_REASON_MAX_LENGTH)}）。理由と前のgoalはKanbanとget_run_stateに残る`,
    };
  }

  async setMaxParallel(runId: string, maxParallel: number): Promise<ControllerResult> {
    if (!isValidMaxParallel(maxParallel)) {
      return {
        ok: false,
        message: `maxParallelは1〜${String(MAX_TASK_RUN_PARALLEL)}の整数で指定する`,
      };
    }
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    const next = await this.updateRun(runId, (r) => setTaskRunMaxParallel(r, maxParallel));
    if (next === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    this.pumpLater(runId);
    return { ok: true, message: `並列上限を${String(maxParallel)}にした` };
  }

  /**
   * ユーザーかオーケストレーターの判断待ちの質問か。Orchestratorの`answer_question`はこれで
   * 確認（モーダル）の要否を決める。`awaitingOrchestrator`ならオーケストレーター自身が答えてよい
   * （Issue #1708）。
   */
  findQuestionAwaitingAnswer(
    runId: string,
    taskId: string,
    questionId: string,
  ): QuestionAwaitingAnswer | undefined {
    const run = this.deps.store.find(runId);
    const task = run === undefined ? undefined : getTask(run, taskId);
    const question = run === undefined ? undefined : findStageQuestion(run, taskId, questionId);
    if (
      run === undefined ||
      task === undefined ||
      (question?.status !== 'awaitingUser' && question?.status !== 'awaitingOrchestrator')
    ) {
      return undefined;
    }
    return {
      engine: run.engine,
      title: task.title,
      question: question.question,
      reason: question.reason,
      options: question.options,
      evidence: question.evidence,
      reflexSummary: question.reflexSummary,
      escalationNote: question.escalationNote,
      awaitingOrchestrator: question.status === 'awaitingOrchestrator',
      userOnly: question.userOnly === true,
    };
  }

  /**
   * ユーザーの判断待ちの質問を、回答者判定の結果（`summary`）を添えてオーケストレーターの判断待ちへ
   * 移す（Orchestratorの`answer_question`から。Issue #1763）。ユーザーだけが答える質問は移さない。
   */
  async delegateQuestionToOrchestrator(
    runId: string,
    taskId: string,
    questionId: string,
    summary: string,
  ): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    const next = await this.updateRun(runId, (r) =>
      delegateQuestionToOrchestrator(r, taskId, questionId, summary, this.now()),
    );
    return next !== undefined &&
      findStageQuestion(next, taskId, questionId)?.status === 'awaitingOrchestrator'
      ? { ok: true, message: `${taskId}の質問をオーケストレーターの判断待ちにした` }
      : {
          ok: false,
          message:
            'ユーザーの判断待ちの質問ではない（既に回答済み、またはユーザーだけが答える質問）',
        };
  }

  async answerQuestion(
    runId: string,
    taskId: string,
    questionId: string,
    answer: string,
    by: ExternalStageDecider = 'user',
  ): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    const ok = await this.deps.runner.answerQuestion(runId, taskId, questionId, answer, by);
    return ok
      ? { ok: true, message: `${taskId}の質問に回答した` }
      : {
          ok: false,
          message: '回答を受け付けられなかった（既に回答済み、または取り消された可能性がある）',
        };
  }

  /** 決着待ちの関門か。決着の確認（モーダル）の前に確かめる。 */
  findOpenGateForUser(
    runId: string,
    taskId: string,
    gateId: string,
  ):
    | { title: string; detail: string; awaitingOrchestrator: boolean; humanOnly: boolean }
    | undefined {
    const run = this.deps.store.find(runId);
    const task = run === undefined ? undefined : getTask(run, taskId);
    const gate = run === undefined ? undefined : findStageGate(run, taskId, gateId);
    if (task === undefined || gate === undefined || gate.status === 'resolved') {
      return undefined;
    }
    return {
      title: task.title,
      detail: gate.detail,
      awaitingOrchestrator: gate.status === 'awaitingOrchestrator',
      humanOnly: isHumanOnlyGate(gate),
    };
  }

  /**
   * Orchestratorの`resolve_gate`（Issue #1787）。ユーザーの判断待ちの関門への判断をReflexで審査し、
   * 妥当なら決着させる。Reflexが無効・妥当と言い切れないときは決着させず`needsUser`を返す（決着させるかは
   * 呼び出し側が人に確かめる）。Reflexが一度妥当としなかった関門は、審査し直さない。
   */
  async resolveGateByReview(
    runId: string,
    taskId: string,
    gateId: string,
    choice: StageGateChoice,
    reason: string | undefined,
  ): Promise<{ decided: ControllerResult } | { needsUser: { summary: string | undefined } }> {
    const run = this.deps.store.find(runId);
    const task = run === undefined ? undefined : getTask(run, taskId);
    const gate = run === undefined ? undefined : findStageGate(run, taskId, gateId);
    if (run === undefined || task === undefined || gate?.status !== 'awaitingUser') {
      return { needsUser: { summary: undefined } };
    }
    const key = JSON.stringify([taskId, gateId, choice]);
    const rejected = this.gatesNeedingUser.get(runId)?.get(key);
    if (rejected !== undefined) {
      return { needsUser: { summary: rejected } };
    }
    const config = this.deps.gateReview?.(run.engine);
    // 差し戻しの上限に達した関門の差し戻しはユーザーだけが選べる（Issue #1771）。審査せず人へ回す
    if (
      config === undefined ||
      isHumanOnlyGate(gate) ||
      !isGateChoiceAllowed(gate.kind, choice) ||
      (choice === 'sendBack' && isReviewRoundsExhausted(task))
    ) {
      return { needsUser: { summary: undefined } };
    }
    const flightKey = JSON.stringify([runId, taskId, gateId, choice]);
    let review = this.gateReviewsInFlight.get(flightKey);
    if (review === undefined) {
      review = reviewGateResolution(
        config.reflex,
        { task, gate, choice, reason },
        config.threshold,
      ).finally(() => this.gateReviewsInFlight.delete(flightKey));
      this.gateReviewsInFlight.set(flightKey, review);
    }
    const verdict = await review;
    if (verdict.kind !== 'approved') {
      // 判定を得られなかった（時間切れ・不正なJSON）ときは覚えず、次の`resolve_gate`で審査し直す
      if (verdict.failed !== true) {
        const rejectedInRun = this.gatesNeedingUser.get(runId) ?? new Map<string, string>();
        this.gatesNeedingUser.set(runId, rejectedInRun.set(key, verdict.summary));
      }
      return { needsUser: { summary: verdict.summary } };
    }
    return {
      decided: await this.resolveGate(
        runId,
        taskId,
        gateId,
        choice,
        'orchestrator',
        { summary: verdict.summary },
        reason,
      ),
    };
  }

  /**
   * 関門を決着させる（KanbanとOrchestratorの`resolve_gate`から）。ユーザーの判断はReflexが
   * 判定中でも優先する。オーケストレーター（`by: 'orchestrator'`）はオーケストレーターの
   * 判断待ちの関門だけを決着させられる（Issue #1708）。ただし判断をReflexが妥当と判定した
   * （`reflexApproval`がある）ときは、ユーザーの判断待ちの関門も決着させられる（Issue #1787）。
   * 「mergeせずに完了にする」（`close`）には理由（`closeReason`）が要る（Issue #1851）。
   * 決着後はスケジューラを回し、全タスクが終わっていればrunを終える。
   */
  async resolveGate(
    runId: string,
    taskId: string,
    gateId: string,
    choice: StageGateChoice,
    by: ExternalStageDecider = 'user',
    reflexApproval?: { summary: string },
    closeReason?: string,
  ): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    let rejection: string | undefined;
    const next = await this.updateRun(runId, (r) => {
      const gate = findStageGate(r, taskId, gateId);
      if (r.finishedAt !== undefined) {
        rejection = 'このrunは終わっている';
        return r;
      }
      if (r.suspendedAt !== undefined) {
        rejection = 'このrunは中断している。先に再開する';
        return r;
      }
      if (gate === undefined || gate.status === 'resolved') {
        rejection = '決着待ちの関門ではない（既に決着済み、または存在しない）';
        return r;
      }
      if (isHumanOnlyGate(gate) && by !== 'user') {
        rejection = HUMAN_ONLY_GATE_MESSAGE;
        return r;
      }
      if (!isGateChoiceAllowed(gate.kind, choice, gate.optimizeReason)) {
        rejection = `この関門では「${GATE_CHOICE_LABELS[choice]}」を選べない`;
        return r;
      }
      const reflexApproved = by === 'orchestrator' && reflexApproval !== undefined;
      if (
        by === 'orchestrator' &&
        gate.status !== 'awaitingOrchestrator' &&
        !(reflexApproved && gate.status === 'awaitingUser')
      ) {
        rejection = 'オーケストレーターの判断待ちの関門ではない（ユーザーの判断が要る）';
        return r;
      }
      const task = getTask(r, taskId);
      if (
        by !== 'user' &&
        choice === 'sendBack' &&
        task !== undefined &&
        isReviewRoundsExhausted(task)
      ) {
        rejection =
          '実装への差し戻しが上限に達しているため、差し戻せるのはユーザーだけ。残った点を承知で進めるか、escalate_to_userでユーザーへ回す';
        return r;
      }
      if (choice === 'close' && (closeReason ?? '').trim() === '') {
        rejection = '「mergeせずに完了にする」には理由が要る';
        return r;
      }
      const resolved = resolveStageGate(
        r,
        taskId,
        gateId,
        reflexApproved
          ? {
              choice,
              by,
              reflexApproved: true,
              reflexSummary: joinSummaries(
                gate.reflexSummary,
                `Orchestratorの判断をReflexが承認: ${sanitizeInlineText(reflexApproval.summary, GATE_APPROVAL_SUMMARY_MAX_LENGTH)}`,
              ),
              closeReason,
            }
          : { choice, by, closeReason },
        this.now(),
      );
      if (resolved === r) {
        rejection = 'タスクの状態が関門を開いたときから変わっている';
        return r;
      }
      return finishTaskRunIfDone(resolved, this.now());
    });
    if (next === undefined) {
      return { ok: false, message: 'runが見つからない' };
    }
    if (rejection !== undefined) {
      return { ok: false, message: `${taskId}の関門を決着させられない: ${rejection}` };
    }
    if (choice === 'close') {
      this.cleanupOptimizeLater(runId, taskId);
    }
    if (choice === 'proceed' && findStageGate(next, taskId, gateId)?.kind === 'reviewFindings') {
      this.deps.runner.recordProceededReview?.(next, taskId);
    }
    this.pumpLater(runId);
    return { ok: true, message: `${taskId}の関門を「${GATE_CHOICE_LABELS[choice]}」で決着させた` };
  }

  /**
   * オーケストレーターの判断待ちの質問・関門をユーザーの判断待ちへ回す（Orchestratorの
   * `escalate_to_user`から。Issue #1708）。
   */
  async escalateToUser(
    runId: string,
    taskId: string,
    target: { questionId: string } | { gateId: string },
    reason: string,
  ): Promise<ControllerResult> {
    const leased = await this.ensureLease(runId);
    if (!leased.ok) {
      return leased;
    }
    // 更新後が`awaitingUser`かでは、元からユーザーの判断待ちだったものと区別できない。
    // 更新前が`awaitingOrchestrator`だったかで成否を決める。
    let wasAwaitingOrchestrator = false;
    const next = await this.updateRun(runId, (r) => {
      const before =
        'questionId' in target
          ? findStageQuestion(r, taskId, target.questionId)
          : findStageGate(r, taskId, target.gateId);
      wasAwaitingOrchestrator = before?.status === 'awaitingOrchestrator';
      return 'questionId' in target
        ? escalateQuestionToUser(r, taskId, target.questionId, reason, this.now())
        : escalateGateToUser(r, taskId, target.gateId, reason, this.now());
    });
    return next !== undefined && wasAwaitingOrchestrator
      ? { ok: true, message: `${taskId}の判断をユーザーへ回した` }
      : {
          ok: false,
          message: 'オーケストレーターの判断待ちではない（既に決着済み、またはユーザーの判断待ち）',
        };
  }

  /** runを忘れる（runの削除・拡張機能の終了時）。 */
  forget(runId: string): void {
    this.lastSeen.delete(runId);
    this.recommended.delete(runId);
    this.plansNeedingUser.delete(runId);
    this.plansWrongBySecondOpinion.delete(runId);
    this.gatesNeedingUser.delete(runId);
    for (const key of [...this.recommending.keys()]) {
      if (key.startsWith(`${runId}#`)) {
        this.recommending.delete(key);
      }
    }
  }
}

/** 承認待ちの計画を、提案時と同じ形（`TaskDraft`）で取り出す（Issue #1763。Reflexの審査へ渡す）。 */
function pendingPlanDrafts(run: TaskRun): TaskDraft[] {
  return listTasks(run).map((task) => ({
    taskId: task.taskId,
    title: task.title,
    summary: task.summary,
    acceptanceCriteria: task.acceptanceCriteria,
    dependsOn: task.dependsOn,
    existingIssueNumber: task.existingIssueNumber,
    ...(task.completedInRoadmap === true ? { completedInRoadmap: true as const } : {}),
    ...(task.optimization === undefined ? {} : { optimization: task.optimization }),
  }));
}

/** 計画のうち、ロードマップのチェックリストに無い既存Issue（Issue #1763。承認時の審査用）。 */
function issuesOutsideRoadmap(run: TaskRun, drafts: readonly TaskDraft[]): number[] {
  if (run.roadmap === undefined) {
    return [];
  }
  const children = new Set(run.roadmap.snapshot.children.map((c) => c.issueNumber));
  return drafts
    .map((d) => d.existingIssueNumber)
    .filter((n): n is number => n !== undefined && !children.has(n));
}

function selectionLimit(selection: { limit?: readonly number[] }) {
  return selection.limit === undefined ? {} : { limit: selection.limit };
}

/**
 * ロードマップIssueから始めたrunの計画で、ロードマップに無い既存のIssueのうち新しく入ったもの。
 * このrunが作ったIssue（チェックリストへ足す途中）は除く。ロードマップから始めていなければ空。
 */
function newIssuesOutsideRoadmap(before: TaskRun, tasks: readonly PlanTaskInput[]): number[] {
  if (before.roadmap === undefined) {
    return [];
  }
  const known = new Set(
    listTasks(before)
      .map((t) => taskIssueNumber(t))
      .filter((n): n is number => n !== undefined),
  );
  return findIssuesOutsideRoadmap(tasks, before.roadmap.snapshot).filter((n) => !known.has(n));
}

/**
 * ロードマップIssueから始めたrunで、ロードマップに無い既存のIssueが計画へ新しく入ったら警告を残す
 * （受け付けは止めない。Issue #1623）。このrunが作ったIssue（チェックリストへ足す途中）は除く。
 */
function withOutsideRoadmapWarning(
  before: TaskRun,
  run: TaskRun,
  tasks: readonly PlanTaskInput[],
  now: Date,
  newId: () => string,
): TaskRun {
  const outside = newIssuesOutsideRoadmap(before, tasks);
  if (outside.length === 0) {
    return run;
  }
  return withRoadmapNotices(
    run,
    [
      {
        kind: 'warning',
        body: `ロードマップのチェックリストに無いIssueを計画へ入れた: ${outside.map((n) => `#${String(n)}`).join(', ')}`,
      },
    ],
    now,
    newId,
  );
}
