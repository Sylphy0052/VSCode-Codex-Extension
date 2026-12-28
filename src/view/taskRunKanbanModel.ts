import {
  canApproveMergeRetention,
  mergeRetention,
  mergeRecoveryOnly,
} from '../orchestrator/taskMergeRetention';
import type { OptimizeTrialRecord } from '../orchestrator/optimizeLedger';
import { readTaskRunEndReview } from '../orchestrator/taskRunEndReview';
import { describeOptimization } from '../orchestrator/optimizeSpec';
import {
  findLastResolvedGate,
  findOpenGate,
  GATE_CHOICE_LABELS,
  isGateChoiceAllowed,
  MAX_REVIEW_ROUNDS,
} from '../orchestrator/taskRunGates';
import {
  listQuestionsAwaitingOrchestrator,
  listQuestionsAwaitingUser,
} from '../orchestrator/taskRunQuestions';
import {
  assessTaskRun,
  countActiveStageSessions,
  unmetTaskDependencies,
  type TaskRunAssessment,
} from '../orchestrator/taskRunScheduler';
import {
  currentStage,
  DEPENDENCY_GATED_STAGES,
  getTask,
  hasStarted,
  isTaskDone,
  isTaskOutOfScope,
  isCodeStage,
  isTaskPlanApproved,
  isTaskRunActive,
  listTasksForDisplay,
  planRequiresHumanApproval,
  TASK_RUN_TITLE_MAX_LENGTH,
  taskRunLabel,
  type OrchestratedTask,
  type OrchestratorAutoHandoffRecord,
  type StageDecider,
  type StageGate,
  type StageGateChoice,
  type StageQuestion,
  type TaskPlanReview,
  type TaskPlanStatus,
  type TaskRun,
  type TaskRunGoal,
  type TaskRunEngine,
  type TaskRunRoadmapNotice,
  type TaskStage,
  type TaskStagePausePhase,
} from '../orchestrator/taskRunState';
import { STAGE_LABELS } from '../orchestrator/taskStagePrompts';
import { listFailedAttempts } from '../orchestrator/failureLocator';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import { readTaskRunGoal, readTaskRunGoalRevisions } from '../orchestrator/taskRunGoal';
import { buildOptimizeView, type TaskRunKanbanOptimize } from './taskRunKanbanOptimize';
import { layoutGraph, type GraphLayout } from './workflowGraph';

/**
 * オーケストレータモード（Issue #1505）のKanbanの盤面。列は工程別（計画承認待ち / Issue計画 /
 * Issue作成 / 実装 / レビュー / mergeとcleanup / 完了）で、依存待ち・ユーザー判断待ち・失敗・
 * 停止はバッジで示す。状態の判断はここで済ませ、webviewは描くだけにする。
 */

export const TASK_RUN_KANBAN_COLUMNS = [
  'planApproval',
  'issuePlan',
  'issueCreate',
  'implement',
  'review',
  'mergeCleanup',
  'done',
] as const;
export type TaskRunKanbanColumn = (typeof TASK_RUN_KANBAN_COLUMNS)[number];

const TITLE_MAX_LENGTH = 200;
/** Kanbanに出すロードマップの記録の件数。 */
const KANBAN_ROADMAP_NOTICES_SHOWN = 3;
/** Kanbanのツールチップに出すgoalの修正の記録の件数（新しいもの）。 */
const KANBAN_GOAL_REVISIONS_SHOWN = 5;
/** Kanbanに出す目的・完了条件の長さの上限。全文は`get_run_state`で読める。 */
const KANBAN_GOAL_TEXT_MAX_LENGTH = 300;

/** 直す前のgoalを1行にする。`readTaskRunGoalRevisions`が形を確かめた値を受け取る。 */
function formatKanbanPreviousGoal(goal: TaskRunGoal | undefined): string {
  if (goal === undefined) {
    return 'なし';
  }
  const objective = sanitizeInlineText(goal.objective, KANBAN_GOAL_TEXT_MAX_LENGTH);
  return goal.completionCriteria === undefined
    ? `目的: ${objective} / 完了条件: なし`
    : `目的: ${objective} / 完了条件: ${sanitizeInlineText(goal.completionCriteria, KANBAN_GOAL_TEXT_MAX_LENGTH)}`;
}

/** Kanbanに出すrunの目的（Issue #2193）。文は外部由来なので無害化してから渡す。 */
function toKanbanGoal(run: TaskRun): TaskRunKanbanGoal | undefined {
  const goal = readTaskRunGoal(run);
  const revisions = readTaskRunGoalRevisions(run);
  if (goal === undefined && revisions.length === 0) {
    return undefined;
  }
  return {
    objective:
      goal === undefined
        ? undefined
        : sanitizeInlineText(goal.objective, KANBAN_GOAL_TEXT_MAX_LENGTH),
    completionCriteria:
      goal?.completionCriteria === undefined
        ? undefined
        : sanitizeInlineText(goal.completionCriteria, KANBAN_GOAL_TEXT_MAX_LENGTH),
    revisionCount: revisions.length,
    // 直す前の目的と完了条件も出す。set_goalは自動承認なので、完了条件を緩めた修正を利用者が
    // 見比べられるようにする
    revisions: revisions.slice(-KANBAN_GOAL_REVISIONS_SHOWN).map((r) => ({
      reason: sanitizeInlineText(r.reason, TITLE_MAX_LENGTH),
      at: r.at,
      previous: formatKanbanPreviousGoal(r.previous),
    })),
  };
}
const SUMMARY_MAX_LENGTH = 300;
/** Kanbanに出すOrchestratorの自己確認の上限（Issue #2073）。保存側の上限（1500字）より短く畳む。 */
const PLAN_SELF_CHECK_MAX_LENGTH = 600;
const FAILURE_MAX_LENGTH = 300;
const GATE_DETAIL_MAX_LENGTH = 2000;

export interface TaskRunKanbanBadge {
  label: string;
  tone: '' | 'warn' | 'ok';
}

/**
 * ユーザー判断待ち、またはオーケストレーターの判断待ちの質問。後者もユーザーが先に答えられる。
 * 本文は外部由来のため、画面側では`textContent`で出す。
 */
export interface TaskRunKanbanQuestion {
  questionId: string;
  /** オーケストレーターの判断待ち（Issue #1708）。 */
  awaitingOrchestrator: boolean;
  question: string;
  reason: string;
  evidence: string | undefined;
  options: readonly string[];
  recommended: string | undefined;
  blocking: boolean;
  reflexSummary: string | undefined;
}

/** 決着待ちの関門。本文は外部由来のため、画面側では`textContent`で出す。 */
export interface TaskRunKanbanGate {
  gateId: string;
  kind: StageGate['kind'];
  stageLabel: string;
  judging: boolean;
  /** オーケストレーターの判断待ち（Issue #1708）。ユーザーも決着させられる。 */
  awaitingOrchestrator: boolean;
  detail: string;
  reflexSummary: string | undefined;
  /**
   * 画面で選べる決着。失敗の関門は「やり直す」「mergeせずに完了にする」ボタン（`canRetry`）で
   * 決着させるため空。
   */
  choices: { choice: StageGateChoice; label: string }[];
}

/** 失敗で終えた実行回1件（Issue #2413）。 */
export interface TaskRunKanbanFailedAttempt {
  stage: TaskStage;
  stageLabel: string;
  /** 同じ工程の中での実行回の番号（1始まり）。 */
  attempt: number;
  /** 無害化して1行にした失敗の理由（外部由来のテキストを含みうる）。 */
  reason: string;
  /** 失敗で止めた時刻（ISO8601）。 */
  at: string;
  /** 失敗した時点の会話の最後の項目のid。無害化済み。 */
  callId: string | undefined;
  /** 戻る会話があるか（会話を開く前の失敗では無い）。 */
  hasSession: boolean;
}

export interface TaskRunKanbanCard {
  taskId: string;
  title: string;
  summary: string;
  column: TaskRunKanbanColumn;
  badges: TaskRunKanbanBadge[];
  dependsOn: { taskId: string; satisfied: boolean }[];
  issueNumber: number | undefined;
  pullRequest: { number: number; url: string } | undefined;
  failure: string | undefined;
  /** 一時停止の理由（Issue #1629）。無害化して1行にした外部由来のテキスト。 */
  pauseReason: string | undefined;
  /** 今の工程の実行回数。 */
  attempts: number;
  /** 失敗で終えた実行回（Issue #2413）。工程の順、同じ工程では古い順。 */
  failedAttempts: TaskRunKanbanFailedAttempt[];
  canStop: boolean;
  canRetry: boolean;
  canApproveMergeRetention?: boolean;
  canReveal: boolean;
  /** 工程セッションが動作中で、人から直接指示を送れる（Issue #1627）。 */
  canInstruct: boolean;
  questions: TaskRunKanbanQuestion[];
  gate: TaskRunKanbanGate | undefined;
  /** 直近に決着した関門（誰が何を選んだか）。 */
  lastGateDecision: string | undefined;
  /** mergeせずに完了にした理由（Issue #1851）。無害化して1行にした外部由来のテキスト。 */
  closedReason: string | undefined;
  /** 実装への差し戻しの回数と上限。差し戻していなければ`undefined`。 */
  reviewRounds: string | undefined;
  /**
   * 最適化の基準値・最良値・試行ごとの採否・指標の推移（Issue #2109）。最適化の状態も台帳も無い
   * タスクは`undefined`で、カードの表示は変わらない。
   */
  optimize: TaskRunKanbanOptimize | undefined;
}

export interface TaskRunKanbanRunSummary {
  runId: string;
  workspaceRoot: string;
  engine: TaskRunEngine;
  startedAt: string;
  finished: boolean;
  /** 中断中（Issue #1560）。 */
  suspended: boolean;
  /** 表示名。組み立ては`taskRunLabel`が決める（Issue #1561・#2345）。 */
  label: string;
  /** runの状態（計画作成中、実行中、一時停止中、中断中、終了）。 */
  status: string;
  /** いま開いているフォルダのrunか。一覧では先に並べる。 */
  inCurrentFolder: boolean;
}

/** 計画のReflex審査結果の表示用（Issue #1554）。 */
export interface TaskRunKanbanPlanReview {
  autoApproved: boolean;
  summary: string;
  /**
   * `approve_plan`（mode=orchestrator）が3段を通した記録のときだけ付く（Issue #2073）。承認した主体と、
   * 自己確認・セカンドオピニオンの結果。無いときはReflexだけの審査（従来の表示）。
   */
  orchestrator?: {
    selfCheck: string;
    secondOpinion: { verdict: 'valid' | 'wrong' | 'unknown'; findings: string[] } | undefined;
  };
}

export interface TaskRunKanbanRun {
  runId: string;
  /** 人が付けた表示名。名前の変更の初期値にする。 */
  title: string | undefined;
  label: string;
  workspaceRoot: string;
  engine: TaskRunEngine;
  maxParallel: number;
  planStatus: TaskPlanStatus;
  /**
   * 承認待ちの計画にある最適化の仕様の全項目（Issue #2106）。コマンドは承認済みの前の、計画に載った
   * 値の全文。人だけが承認できるため、承認画面でこれを見てから承認する。外部由来のテキストを含むので
   * 画面側では`textContent`で出す。
   */
  optimizationApprovals: {
    taskId: string;
    title: string;
    items: { label: string; value: string }[];
  }[];
  /** 計画に人だけが承認できるタスクがある（Reflexの自動承認・`approve_plan`では承認されない）。 */
  planHumanOnly: boolean;
  /** 計画をReflexが審査したか、その結果（未審査なら`undefined`。Issue #1554）。 */
  planReview: TaskRunKanbanPlanReview | undefined;
  haltedByUser: boolean;
  finished: boolean;
  /** 中断中（Issue #1560）。再開するまで工程の操作と関門の決着は出さない。 */
  suspended: boolean;
  assessment: TaskRunAssessment;
  activeSessions: number;
  /** Orchestratorの現在の世代（開いた回数）。0は未起動（Issue #1553）。 */
  orchestratorGeneration: number;
  /** Orchestratorの自動引き継ぎの記録。起きていなければ`undefined`（Issue #1553）。 */
  orchestratorAutoHandoffs: OrchestratorAutoHandoffRecord | undefined;
  columns: Record<TaskRunKanbanColumn, TaskRunKanbanCard[]>;
  /**
   * ロードマップIssueから始めたrun（Issue #1623）の元のIssue。題は無害化済み。`notices`は
   * 実行中に読み直して見つけた差分と警告の新しいもの（古い順）。
   */
  roadmap:
    | {
        issueNumber: number;
        title: string;
        selection?: {
          problem: string | undefined;
          proposalId: string | undefined;
          objective: string | undefined;
          completionCriteria: string | undefined;
          deferredReason: string | undefined;
          targets: {
            issueNumber: number;
            title: string;
            summary: string;
            acceptanceCriteria: readonly string[];
            dependsOn: number[];
          }[];
          result: string | undefined;
        };
        children?: {
          issueNumber: number;
          title: string;
          completed: boolean;
          dependsOn: readonly number[];
        }[];
        notices: { kind: TaskRunRoadmapNotice['kind']; body: string; at: string }[];
      }
    | undefined;
  /**
   * runの目的と、`set_goal`で直した記録の新しいもの（古い順。Issue #2193）。文は無害化済み。
   * goalが無く直した記録も無ければ`undefined`。
   */
  goal: TaskRunKanbanGoal | undefined;
}

export interface TaskRunKanbanGoal {
  /** goalが無いなら`undefined`（以前の版の固定文も目的なしとして読む）。 */
  objective: string | undefined;
  completionCriteria: string | undefined;
  /** 直した回数（記録に残っている分）。 */
  revisionCount: number;
  /** `previous`は直す前の目的と完了条件を1行にした文（無害化済み）。前にgoalが無ければ「なし」。 */
  revisions: { reason: string; at: string; previous: string }[];
}

export interface TaskRunKanbanBoard {
  runs: TaskRunKanbanRunSummary[];
  run: TaskRunKanbanRun | undefined;
}

function columnFor(run: TaskRun, task: OrchestratedTask): TaskRunKanbanColumn {
  if (isTaskDone(task)) {
    return 'done';
  }
  // 計画の出し直しでは、承認を待つのは新しいタスクと内容を変えたタスクだけ（Issue #2028）
  if (!isTaskPlanApproved(run, task) && !hasStarted(task)) {
    return 'planApproval';
  }
  return currentStage(task) ?? 'done';
}

function attentionBadge(task: OrchestratedTask): TaskRunKanbanBadge | undefined {
  switch (task.attention) {
    case 'awaitingUser':
      return { label: 'ユーザー判断待ち', tone: 'warn' };
    case 'needsAction':
      return { label: '要対応', tone: 'warn' };
    case 'failed':
      return { label: '失敗', tone: 'warn' };
    case 'stopping':
      return { label: '停止中', tone: '' };
    case 'stopped':
      return { label: '停止', tone: 'warn' };
    case 'none':
      return undefined;
  }
}

/** 一時停止の段階ごとのバッジ（Issue #1629）。 */
const PAUSE_BADGE_LABELS: Record<TaskStagePausePhase, string> = {
  requested: '一時停止中（ターンの終わり待ち）',
  paused: '一時停止中',
  resuming: '一時停止中（再開待ち）',
};

function stageBadges(
  run: TaskRun,
  task: OrchestratedTask,
  stage: TaskStage,
  unmet: readonly string[],
): TaskRunKanbanBadge[] {
  const record = task.stages[stage];
  if (record.status === 'running') {
    return task.pause === undefined
      ? [{ label: '実行中', tone: 'ok' }]
      : [{ label: PAUSE_BADGE_LABELS[task.pause.phase], tone: 'warn' }];
  }
  if (record.status !== 'notStarted') {
    return [];
  }
  if (isTaskOutOfScope(run, task)) {
    return [{ label: '範囲外（始めない）', tone: '' }];
  }
  // 着手済みで内容を変えたタスクは工程の列に残るので、承認まで次の工程を始めないことを示す（Issue #2028）
  if (!isTaskPlanApproved(run, task)) {
    return run.planStatus === 'awaitingApproval' ? [{ label: '計画の承認待ち', tone: 'warn' }] : [];
  }
  if (DEPENDENCY_GATED_STAGES.includes(stage) && unmet.length > 0) {
    return [{ label: '依存待ち', tone: '' }];
  }
  if (isCodeStage(stage) || record.pendingDecision !== undefined) {
    return [{ label: '開始待ち', tone: '' }];
  }
  return [{ label: 'Orchestratorの判断待ち', tone: '' }];
}

function badgesFor(
  run: TaskRun,
  task: OrchestratedTask,
  unmet: readonly string[],
): TaskRunKanbanBadge[] {
  if (isTaskDone(task)) {
    return [];
  }
  const gate = findOpenGate(task);
  if (gate !== undefined) {
    // 関門が開いている間は工程を始めないため、工程のバッジ（判断待ち等）を出さない
    const attention = attentionBadge(task);
    const gateBadge: TaskRunKanbanBadge =
      gate.status === 'judging'
        ? { label: 'Reflexが判定中', tone: '' }
        : gate.status === 'awaitingOrchestrator'
          ? { label: 'オーケストレーターが判断中', tone: '' }
          : { label: '関門の判断待ち', tone: 'warn' };
    return attention === undefined || attention.label === 'ユーザー判断待ち'
      ? [gateBadge]
      : [attention, gateBadge];
  }
  const stage = currentStage(task);
  const badges = stage === undefined ? [] : stageBadges(run, task, stage, unmet);
  const attention = attentionBadge(task);
  return attention === undefined ? badges : [attention, ...badges];
}

/** 最適化の関門の選択肢の表示名（Issue #2106）。基準値の計測失敗では`proceed`が測り直し。 */
function optimizeChoiceLabel(choice: StageGateChoice, gate: StageGate): string {
  if (choice === 'proceed') {
    return gate.optimizeReason === 'baselineFailed' ? '基準値を測り直す' : '承知で進める';
  }
  return choice === 'sendBack' ? '最良の候補の木へ戻す' : GATE_CHOICE_LABELS[choice];
}

/** 着手条件の関門の選択肢の表示名（Issue #2222）。 */
const START_CONDITION_CHOICE_LABELS: Partial<Record<StageGateChoice, string>> = {
  proceed: '満たした（進める）',
  close: '今回は外す',
};

function gateChoiceLabel(choice: StageGateChoice, gate: StageGate): string {
  if (gate.kind === 'optimization') {
    return optimizeChoiceLabel(choice, gate);
  }
  if (gate.kind === 'startCondition') {
    return START_CONDITION_CHOICE_LABELS[choice] ?? GATE_CHOICE_LABELS[choice];
  }
  return GATE_CHOICE_LABELS[choice];
}

function toKanbanGate(gate: StageGate): TaskRunKanbanGate {
  const choices: StageGateChoice[] =
    gate.kind === 'reviewFindings'
      ? ['sendBack', 'proceed']
      : gate.kind === 'optimization'
        ? (['proceed', 'sendBack', 'close'] as const).filter((c) =>
            isGateChoiceAllowed('optimization', c, gate.optimizeReason),
          )
        : gate.kind === 'startCondition'
          ? ['proceed', 'close']
          : [];
  return {
    gateId: gate.gateId,
    kind: gate.kind,
    stageLabel: STAGE_LABELS[gate.stage],
    judging: gate.status === 'judging',
    awaitingOrchestrator: gate.status === 'awaitingOrchestrator',
    detail: gate.detail.slice(0, GATE_DETAIL_MAX_LENGTH),
    reflexSummary:
      gate.reflexSummary === undefined
        ? undefined
        : sanitizeInlineText(gate.reflexSummary, SUMMARY_MAX_LENGTH),
    choices: choices.map((choice) => ({ choice, label: gateChoiceLabel(choice, gate) })),
  };
}

const DECIDER_LABELS: Record<StageDecider, string> = {
  reflex: 'Reflex',
  orchestrator: 'オーケストレーター',
  user: 'ユーザー',
};

function lastGateDecision(task: OrchestratedTask): string | undefined {
  const gate = findLastResolvedGate(task);
  if (gate?.resolution === undefined) {
    return undefined;
  }
  return `${STAGE_LABELS[gate.stage]}の関門: ${DECIDER_LABELS[gate.resolution.by]}が「${GATE_CHOICE_LABELS[gate.resolution.choice]}」を選んだ`;
}

function toKanbanQuestion(q: StageQuestion): TaskRunKanbanQuestion {
  return {
    questionId: q.questionId,
    awaitingOrchestrator: q.status === 'awaitingOrchestrator',
    question: q.question,
    reason: q.reason,
    evidence: q.evidence,
    options: q.options,
    recommended: q.recommended,
    blocking: q.blocking,
    reflexSummary: q.reflexSummary,
  };
}

function buildCard(
  run: TaskRun,
  task: OrchestratedTask,
  trials: readonly OptimizeTrialRecord[] | undefined,
): TaskRunKanbanCard {
  const unmet = unmetTaskDependencies(run, task);
  const stage = currentStage(task);
  const record = stage === undefined ? undefined : task.stages[stage];
  const stopping = task.attention === 'stopping';
  const gate = findOpenGate(task);
  return {
    taskId: task.taskId,
    title: sanitizeInlineText(task.title, TITLE_MAX_LENGTH),
    summary: sanitizeInlineText(task.summary, SUMMARY_MAX_LENGTH),
    column: columnFor(run, task),
    badges: badgesFor(run, task, unmet),
    dependsOn: task.dependsOn
      .filter((taskId) => getTask(run, taskId)?.completedInRoadmap !== true)
      .map((taskId) => ({ taskId, satisfied: !unmet.includes(taskId) })),
    issueNumber: task.issueNumber,
    pullRequest: task.pullRequest,
    canApproveMergeRetention:
      canApproveMergeRetention(run, task) && mergeRetention(run.runId, task) !== 'retain',
    failure:
      task.failure === undefined ? undefined : sanitizeInlineText(task.failure, FAILURE_MAX_LENGTH),
    pauseReason:
      task.pause === undefined
        ? undefined
        : sanitizeInlineText(task.pause.reason, FAILURE_MAX_LENGTH),
    attempts: record?.attempts.length ?? 0,
    failedAttempts: listFailedAttempts(task).map((f) => ({
      stage: f.stage,
      stageLabel: STAGE_LABELS[f.stage],
      attempt: f.attempt,
      reason: sanitizeInlineText(f.failure.reason, FAILURE_MAX_LENGTH),
      at: f.failure.at,
      callId:
        f.failure.callId === undefined
          ? undefined
          : sanitizeInlineText(f.failure.callId, FAILURE_MAX_LENGTH),
      hasSession: f.sessionRef !== undefined,
    })),
    canStop: record?.status === 'running' && !stopping,
    // 一時停止で閉じた工程にはセッションが無く、指示を届ける先が無い
    canInstruct:
      record?.status === 'running' &&
      !stopping &&
      (task.pause === undefined || task.pause.phase === 'requested'),
    canRetry:
      !mergeRecoveryOnly(run.runId, task.taskId) &&
      record?.status === 'halted' &&
      !stopping &&
      isTaskRunActive(run) &&
      gate?.kind !== 'reviewFindings',
    canReveal: record !== undefined && record.attempts.length > 0,
    questions: [...listQuestionsAwaitingOrchestrator(task), ...listQuestionsAwaitingUser(task)].map(
      toKanbanQuestion,
    ),
    gate: gate === undefined || !isTaskRunActive(run) ? undefined : toKanbanGate(gate),
    lastGateDecision: lastGateDecision(task),
    closedReason:
      task.closedWithoutMerge === undefined
        ? undefined
        : sanitizeInlineText(task.closedWithoutMerge.reason, FAILURE_MAX_LENGTH),
    reviewRounds:
      (task.reviewRounds ?? 0) > 0
        ? `${String(task.reviewRounds)}/${String(MAX_REVIEW_ROUNDS)}`
        : undefined,
    optimize: buildOptimizeView(task, trials),
  };
}

function emptyColumns(): Record<TaskRunKanbanColumn, TaskRunKanbanCard[]> {
  return {
    planApproval: [],
    issuePlan: [],
    issueCreate: [],
    implement: [],
    review: [],
    mergeCleanup: [],
    done: [],
  };
}

/** runの表示名（`taskRunState.ts`へ移した。既存の呼び出し元のため再exportする）。 */
export { taskRunLabel };

/** 計画のReflex審査結果を表示用に変換する（Issue #1554）。 */
function toKanbanPlanReview(
  review: TaskPlanReview | undefined,
): TaskRunKanbanPlanReview | undefined {
  if (review === undefined) {
    return undefined;
  }
  const base = {
    autoApproved: review.autoApproved,
    summary: sanitizeInlineText(review.summary, SUMMARY_MAX_LENGTH),
  };
  if (review.approver !== 'orchestrator') {
    return base;
  }
  return {
    ...base,
    orchestrator: {
      selfCheck: sanitizeInlineText(review.selfCheck ?? '', PLAN_SELF_CHECK_MAX_LENGTH),
      secondOpinion:
        review.secondOpinion === undefined
          ? undefined
          : {
              verdict: review.secondOpinion.verdict,
              findings: review.secondOpinion.findings.map((f) =>
                sanitizeInlineText(f, SUMMARY_MAX_LENGTH),
              ),
            },
    },
  };
}

/** 承認済みで動いているrunの状態の表示。Mission Controlの保留中の読み替えも使う（Issue #2235）。 */
export const RUNNING_RUN_STATUS_LABEL = '実行中';
/** 一時停止中のrunの状態の表示。 */
export const HALTED_RUN_STATUS_LABEL = '一時停止中';

/** runの状態の表示（一覧用）。 */
export function taskRunStatusLabel(run: TaskRun): string {
  if (run.finishedAt !== undefined) {
    return '終了';
  }
  if (run.suspendedAt !== undefined) {
    return '中断中';
  }
  if (run.planStatus === 'drafting') {
    return '計画作成中';
  }
  if (run.planStatus === 'awaitingApproval') {
    return '計画の承認待ち';
  }
  return run.haltedByUser ? HALTED_RUN_STATUS_LABEL : RUNNING_RUN_STATUS_LABEL;
}

/**
 * 一覧の並び: いま開いているフォルダ（`currentFolders`）のrunを先に、他のフォルダのrunを後ろに
 * まとめ、それぞれ新しい順にする（Issue #1561）。
 */
export function sortTaskRunsForList(
  runs: readonly TaskRun[],
  currentFolders: readonly string[],
): TaskRun[] {
  const current = new Set(currentFolders);
  return [...runs].sort((a, b) => {
    const byFolder = Number(current.has(b.workspaceRoot)) - Number(current.has(a.workspaceRoot));
    return byFolder !== 0 ? byFolder : b.startedAt.localeCompare(a.startedAt);
  });
}

/**
 * 盤面を組み立てる。`selectedRunId`が見つからなければ、いま開いているフォルダの動いている（終わっておらず
 * 中断していない）run、無ければそのフォルダの最も新しいrunを選ぶ。開いているフォルダにrunが無ければ、
 * 他のフォルダの動いているrun、無ければ最も新しいrunを選ぶ。
 */
export function buildTaskRunKanban(
  runs: readonly TaskRun[],
  selectedRunId: string | undefined,
  currentFolders: readonly string[],
  /** 選んだrunの最適化のタスクごとの台帳の記録（Issue #2109）。キーはtaskId。 */
  optimizeTrials?: ReadonlyMap<string, readonly OptimizeTrialRecord[]>,
): TaskRunKanbanBoard {
  const sorted = sortTaskRunsForList(runs, currentFolders);
  const current = new Set(currentFolders);
  const inCurrent = sorted.filter((r) => current.has(r.workspaceRoot));
  const selected =
    sorted.find((r) => r.runId === selectedRunId) ??
    inCurrent.find(isTaskRunActive) ??
    inCurrent[0] ??
    sorted.find(isTaskRunActive) ??
    sorted[0];
  const summaries = sorted.map((r) => ({
    runId: r.runId,
    workspaceRoot: r.workspaceRoot,
    engine: r.engine,
    startedAt: r.startedAt,
    finished: r.finishedAt !== undefined,
    suspended: r.suspendedAt !== undefined,
    label: taskRunLabel(r),
    status: taskRunStatusLabel(r),
    inCurrentFolder: current.has(r.workspaceRoot),
  }));
  if (selected === undefined) {
    return { runs: summaries, run: undefined };
  }
  const columns = emptyColumns();
  const tasks = listTasksForDisplay(selected);
  for (const task of tasks) {
    const card = buildCard(selected, task, optimizeTrials?.get(task.taskId));
    columns[card.column].push(card);
  }
  return {
    runs: summaries,
    run: {
      runId: selected.runId,
      title:
        selected.title === undefined
          ? undefined
          : sanitizeInlineText(selected.title, TASK_RUN_TITLE_MAX_LENGTH),
      label: taskRunLabel(selected),
      workspaceRoot: selected.workspaceRoot,
      engine: selected.engine,
      maxParallel: selected.maxParallel,
      planStatus: selected.planStatus,
      optimizationApprovals: tasks.flatMap((task) =>
        task.optimization === undefined
          ? []
          : [
              {
                taskId: task.taskId,
                title: sanitizeInlineText(task.title, TITLE_MAX_LENGTH),
                items: describeOptimization(task.optimization),
              },
            ],
      ),
      planHumanOnly: planRequiresHumanApproval(selected),
      planReview: toKanbanPlanReview(selected.planReview),
      haltedByUser: selected.haltedByUser,
      finished: selected.finishedAt !== undefined,
      suspended: selected.suspendedAt !== undefined,
      assessment: assessTaskRun(selected),
      activeSessions: countActiveStageSessions(selected),
      orchestratorGeneration: selected.orchestratorGeneration,
      roadmap:
        selected.roadmap === undefined
          ? undefined
          : {
              issueNumber: selected.roadmap.issueNumber,
              title: sanitizeInlineText(selected.roadmap.title, TITLE_MAX_LENGTH),
              ...kanbanRoadmapScope(selected),
              notices: (selected.roadmap.notices ?? [])
                .slice(-KANBAN_ROADMAP_NOTICES_SHOWN)
                .map((n) => ({
                  kind: n.kind,
                  body: sanitizeInlineText(n.body, TITLE_MAX_LENGTH),
                  at: n.at,
                })),
            },
      orchestratorAutoHandoffs: selected.orchestratorAutoHandoffs,
      goal: toKanbanGoal(selected),
      columns,
    },
  };
}

function kanbanRoadmapScope(run: TaskRun) {
  const roadmap = run.roadmap;
  const selection = roadmap?.selection;
  if (roadmap === undefined || selection === undefined) {
    return {};
  }
  const { proposal } = selection;
  const dependencies = new Map(
    roadmap.snapshot.plan?.map((node) => [node.issueNumber, node.dependsOn]),
  );
  const issueByProposalId = new Map(
    proposal?.tasks.map((task) => [task.id, task.existingIssueNumber!]),
  );
  const review = readTaskRunEndReview(run);
  const verdict = review?.finishedAt === run.finishedAt ? review?.lastVerdict : undefined;
  const tasks = listTasksForDisplay(run);
  const failed = tasks.some(
    (task) =>
      task.closedWithoutMerge !== undefined ||
      task.review?.passed === false ||
      (task.review?.remainingFindings.length ?? 0) > 0 ||
      (task.review?.ledger?.kind === 'parsed' && task.review.ledger.digest.unsettledSceneCount > 0),
  );
  return {
    selection: {
      problem: selection.problem,
      proposalId: roadmap.scope === undefined ? proposal?.id : undefined,
      objective: proposal?.goal.objective,
      completionCriteria: proposal?.goal.completionCriteria,
      deferredReason: proposal?.deferredReason,
      targets: (proposal?.tasks ?? []).map((t) => ({
        issueNumber: t.existingIssueNumber!,
        title: t.title,
        summary: t.summary,
        acceptanceCriteria: t.acceptanceCriteria,
        dependsOn: [
          ...new Set([
            ...t.dependsOn.map((id) => issueByProposalId.get(id)!),
            ...(dependencies.get(t.existingIssueNumber!) ?? []),
          ]),
        ],
      })),
      result:
        run.finishedAt === undefined
          ? undefined
          : roadmap.scope === undefined
            ? '範囲の承認前に終了'
            : failed || verdict === 'unmet'
              ? '完了条件は未達'
              : verdict === 'met'
                ? '完了条件を達成'
                : '完了条件は未確認',
    },
    children: roadmap.snapshot.children.map((child) => ({
      ...child,
      title: sanitizeInlineText(child.title, TITLE_MAX_LENGTH),
      dependsOn: dependencies.get(child.issueNumber) ?? [],
    })),
  };
}

/**
 * グラフ表示（Issue #1552）のノード配置。ロードマップ実行の`layoutRoadmapGraph`と同じく
 * `layoutGraph`で依存の段に並べる。辺にするのはrunの中にあるタスクへの依存だけで、段の中は
 * タスクIDの番号順（`T2`を`T10`より前）にする。
 */
export function layoutTaskRunGraph(
  columns: Record<TaskRunKanbanColumn, readonly TaskRunKanbanCard[]>,
  maxWidth: number | undefined,
): GraphLayout {
  const cards = TASK_RUN_KANBAN_COLUMNS.flatMap((column) => columns[column]).sort((a, b) =>
    a.taskId.localeCompare(b.taskId, undefined, { numeric: true }),
  );
  const ids = new Set(cards.map((card) => card.taskId));
  return layoutGraph(
    cards.map((card) => ({
      id: card.taskId,
      dependsOn: card.dependsOn.map((d) => d.taskId).filter((id) => ids.has(id)),
    })),
    { maxWidth },
  );
}
