import * as path from 'node:path';
import { describeStalled, type TaskRunAssessment } from '../orchestrator/taskRunScheduler';
import { TASK_STAGES, type TaskStage } from '../orchestrator/taskRunState';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import type {
  McForgeListing,
  McIssueListing,
  McIssueStartRequest,
  McRun,
  McRunOp,
  McRunState,
  McRunTask,
  McRunTaskOp,
  McRunsSnapshot,
} from '../webview/missionControl/protocol';
import {
  HALTED_RUN_STATUS_LABEL,
  RUNNING_RUN_STATUS_LABEL,
  TASK_RUN_KANBAN_COLUMNS,
  type TaskRunKanbanColumn,
  type TaskRunKanbanRun,
  type TaskRunKanbanRunSummary,
} from './taskRunKanbanModel';

/**
 * Mission ControlのRunsタブ（Issue #2150）。オーケストレータモードのrunを一覧にし、runの操作と
 * roadmap・Issueからの起動を受け付ける。
 *
 * 処理そのものはKanban・コマンドと同じ関数（`taskRunSetup.ts`が組む`McRunsPort`）に任せ、ここは
 * 画面の形への変換と、webviewから届いた値の検証だけを持つ。webviewは信頼境界の外側として扱う。
 */

/** webviewから届く操作を実行する口。vscodeに依る部分は`taskRunSetup.ts`が組む。 */
export interface McRunsPort {
  snapshot(currentFolders: readonly string[]): McRunsSnapshot;
  /** runが変わったら呼ぶ。戻り値で購読をやめる。 */
  onDidChange(listener: () => void): { dispose(): void };
  /** 失敗・取りやめなら理由の文、成功なら`undefined`。 */
  runOp(op: McRunOp, runId: string): Promise<string | undefined>;
  /**
   * runのタスク1件への操作（Issue #2162）。Kanbanの「やり直す」「停止」と同じ
   * `TaskRunController.retryStage` / `stopStage`を呼ぶ。失敗・取りやめなら理由の文。
   */
  taskOp?(op: McRunTaskOp, runId: string, taskId: string): Promise<string | undefined>;
  /**
   * 失敗した実行回の会話を開く（Issue #2413）。開くだけで再実行しない。開けなければ理由の文で、
   * 別の実行回へは読み替えない。
   */
  openFailure?(
    runId: string,
    taskId: string,
    stage: TaskStage,
    attempt: number,
  ): Promise<string | undefined>;
  setMaxParallel(runId: string, maxParallel: number): Promise<string | undefined>;
  /** 新しいrunを始める（`agent.taskRun.start`と同じQuickPickを出す）。 */
  start(): Promise<string | undefined>;
  /** roadmapの着手順とOPENのIssue。取れなければ理由の文。 */
  listIssues(folder: string): Promise<McIssueListing | string>;
  /** IssueとPR/MRの一覧（状態・更新日時付き。Issue #2519）。取れなければ理由の文。 */
  listForge?(folder: string): Promise<McForgeListing | string>;
  /** Issue本文（Issue #2519）。取れなければ理由の文。 */
  issueBody?(folder: string, issue: number): Promise<{ body: string } | string>;
  /** roadmap・Issueから起動する。結果の説明を返す。 */
  startFromIssues(request: McIssueStartRequest): Promise<{ ok: boolean; message: string }>;
}

const COLUMN_LABELS: Record<TaskRunKanbanColumn, string> = {
  planApproval: '計画承認待ち',
  issuePlan: 'Issue計画',
  issueCreate: 'Issue作成',
  implement: '実装',
  review: 'レビュー',
  mergeCleanup: 'mergeとcleanup',
  done: '完了',
};

const TITLE_MAX_LENGTH = 200;
/** 1回の起動で選べるIssueの数の上限。 */
export const MAX_ISSUES_PER_START = 20;
const ISSUE_NUMBER_MAX = 10_000_000;
/** runIdの形。`randomUUID`のほか、テストで差し替えたidも通す。 */
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/u;
const RUN_OPS: readonly McRunOp[] = ['switch', 'pause', 'unpause', 'suspend', 'resume', 'finish'];

export function assessmentLabel(assessment: TaskRunAssessment): string {
  switch (assessment.kind) {
    case 'finished':
      return 'すべて完了';
    case 'progressing':
      return '進行中';
    case 'haltedByUser':
      return '一時停止中';
    case 'planPending':
      return assessment.planStatus === 'awaitingApproval'
        ? '計画の承認待ち'
        : 'Orchestratorが計画を作成中';
    case 'stalled':
      return describeStalled(assessment);
    case 'reopened':
      return '再開済み（タスクの追加・再実行待ち）';
    default:
      return '';
  }
}

/** 保留中のrunは工程を選ばないため、進行中・停止の判定を一時停止中と同じに読み替える（Issue #2235）。 */
function heldAssessment(assessment: TaskRunAssessment): TaskRunAssessment {
  return assessment.kind === 'progressing' || assessment.kind === 'stalled'
    ? { kind: 'haltedByUser' }
    : assessment;
}

function runState(
  summary: TaskRunKanbanRunSummary,
  run: TaskRunKanbanRun | undefined,
  halted: boolean,
): McRunState {
  if (summary.finished) {
    return 'finished';
  }
  if (summary.suspended) {
    return 'suspended';
  }
  if (halted || run?.planStatus === 'awaitingApproval') {
    return 'waiting';
  }
  return 'running';
}

function toTasks(run: TaskRunKanbanRun): McRunTask[] {
  return TASK_RUN_KANBAN_COLUMNS.flatMap((column) =>
    run.columns[column].map((card): McRunTask => ({
      taskId: card.taskId,
      title: sanitizeInlineText(card.title, TITLE_MAX_LENGTH),
      stage: COLUMN_LABELS[column],
      badges: card.badges.map((b) => sanitizeInlineText(b.label, TITLE_MAX_LENGTH)),
      warn: card.badges.some((b) => b.tone === 'warn'),
      done: column === 'done',
      issueNumber: card.issueNumber,
      pullRequestNumber: card.pullRequest?.number,
      canStop: card.canStop,
      canRetry: card.canRetry,
      ...(card.failedAttempts.length === 0
        ? {}
        : {
            failures: card.failedAttempts.map((f) => ({
              stage: f.stage,
              stageLabel: f.stageLabel,
              attempt: f.attempt,
              reason: f.reason,
              at: f.at,
              callId: f.callId,
              canOpen: f.hasSession,
            })),
          }),
    })),
  );
}

/**
 * run一覧を画面の形にする。`details`は終わっていないrunの盤面（runId → 盤面）。終えたrunは
 * タスクを載せない。`heldRunIds`は、自動再開に失敗して人へ回し、一時停止を保存できていないrun
 * （`TaskRunController.isReloadHoldUnsaved`）。一時停止中と同じく出し、画面から保留を解けるように
 * する（Issue #2235）。
 */
export function buildMcRuns(
  summaries: readonly TaskRunKanbanRunSummary[],
  details: ReadonlyMap<string, TaskRunKanbanRun>,
  folders: readonly string[],
  maxParallelLimit: number,
  heldRunIds: ReadonlySet<string>,
): McRunsSnapshot {
  const runs = summaries.map((summary): McRun => {
    const run = details.get(summary.runId);
    const tasks = run === undefined || summary.finished ? [] : toTasks(run);
    const held = heldRunIds.has(summary.runId);
    const halted = run?.haltedByUser === true || held;
    const assessment =
      run === undefined || !held ? run?.assessment : heldAssessment(run.assessment);
    return {
      runId: summary.runId,
      label: sanitizeInlineText(summary.label, TITLE_MAX_LENGTH),
      status:
        held && summary.status === RUNNING_RUN_STATUS_LABEL
          ? HALTED_RUN_STATUS_LABEL
          : summary.status,
      state: runState(summary, run, halted),
      assessment: assessment === undefined ? '' : assessmentLabel(assessment),
      workspaceRoot: summary.workspaceRoot,
      repoLabel: path.basename(summary.workspaceRoot) || summary.workspaceRoot,
      engine: summary.engine,
      maxParallel: run?.maxParallel ?? 0,
      activeSessions: run?.activeSessions ?? 0,
      halted,
      startedAt: summary.startedAt,
      inCurrentFolder: summary.inCurrentFolder,
      taskTotal: tasks.length,
      taskDone: tasks.filter((t) => t.done).length,
      tasks,
    };
  });
  return {
    runs,
    maxParallelLimit,
    folders: folders.map((folder) => ({
      path: folder,
      label: path.basename(folder) || folder,
    })),
  };
}

export function isRunIdShape(value: unknown): value is string {
  return typeof value === 'string' && RUN_ID_PATTERN.test(value);
}

function isIssueNumber(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= ISSUE_NUMBER_MAX
  );
}

/** `runOp`の検証。合わなければ理由の文。 */
export function parseRunOp(
  message: Record<string, unknown>,
): { op: McRunOp; runId: string } | string {
  const { op, runId } = message;
  if (typeof op !== 'string' || !(RUN_OPS as readonly string[]).includes(op)) {
    return '操作が正しくありません';
  }
  if (!isRunIdShape(runId)) {
    return 'runが正しくありません';
  }
  return { op: op as McRunOp, runId };
}

const TASK_OPS: readonly McRunTaskOp[] = ['retry', 'stop'];
/** `TASK_ID_PATTERN`（`workflow.ts`）と同じ字種。 */
const TASK_ID_SHAPE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,49}$/u;
/** 字種は合うが、オブジェクトのキーに使うとprototypeに触れる名前。タスクのidとして受けない。 */
const RESERVED_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);

/** `runTaskOp`の検証（Issue #2162）。合わなければ理由の文。 */
export function parseRunTaskOp(
  message: Record<string, unknown>,
): { op: McRunTaskOp; runId: string; taskId: string } | string {
  // 継承したプロパティ（`Object.create`で作った値・汚染されたprototype）は読まない
  const own = (key: string): unknown =>
    Object.prototype.hasOwnProperty.call(message, key) ? message[key] : undefined;
  const op = own('op');
  const runId = own('runId');
  const taskId = own('taskId');
  if (typeof op !== 'string' || !(TASK_OPS as readonly string[]).includes(op)) {
    return '操作が正しくありません';
  }
  if (!isRunIdShape(runId)) {
    return 'runが正しくありません';
  }
  if (
    typeof taskId !== 'string' ||
    !TASK_ID_SHAPE.test(taskId) ||
    RESERVED_OBJECT_KEYS.has(taskId)
  ) {
    return 'タスクが正しくありません';
  }
  return { op: op as McRunTaskOp, runId, taskId };
}

/** 1つの工程で数えうる実行回の上限。webviewから届いた番号の検証にだけ使う。 */
const MAX_ATTEMPT_NUMBER = 10_000;

/** `runTaskOpenFailure`の検証（Issue #2413）。合わなければ理由の文。 */
export function parseRunTaskOpenFailure(
  message: Record<string, unknown>,
): { runId: string; taskId: string; stage: TaskStage; attempt: number } | string {
  const own = (key: string): unknown =>
    Object.prototype.hasOwnProperty.call(message, key) ? message[key] : undefined;
  const runId = own('runId');
  const taskId = own('taskId');
  const stage = own('stage');
  const attempt = own('attempt');
  if (!isRunIdShape(runId)) {
    return 'runが正しくありません';
  }
  if (
    typeof taskId !== 'string' ||
    !TASK_ID_SHAPE.test(taskId) ||
    RESERVED_OBJECT_KEYS.has(taskId)
  ) {
    return 'タスクが正しくありません';
  }
  if (typeof stage !== 'string' || !(TASK_STAGES as readonly string[]).includes(stage)) {
    return '工程が正しくありません';
  }
  if (
    typeof attempt !== 'number' ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    attempt > MAX_ATTEMPT_NUMBER
  ) {
    return '実行回が正しくありません';
  }
  return { runId, taskId, stage: stage as TaskStage, attempt };
}

/** `runParallel`の検証。範囲（1〜上限）は`TaskRunController.setMaxParallel`も確かめる。 */
export function parseRunParallel(
  message: Record<string, unknown>,
  limit: number,
): { runId: string; maxParallel: number } | string {
  const { runId, maxParallel } = message;
  if (!isRunIdShape(runId)) {
    return 'runが正しくありません';
  }
  if (
    typeof maxParallel !== 'number' ||
    !Number.isSafeInteger(maxParallel) ||
    maxParallel < 1 ||
    maxParallel > limit
  ) {
    return `並列上限は1〜${String(limit)}の整数で指定してください`;
  }
  return { runId, maxParallel };
}

/**
 * `issueList`・`issueStart`のフォルダの検証。届いた文字列は使わず、候補（開いているワークスペース
 * フォルダ）のうち一致したものを返す。
 */
export function pickFolder(raw: unknown, folders: readonly string[]): string | undefined {
  return typeof raw === 'string' ? folders.find((folder) => folder === raw) : undefined;
}

/** `issueStart`の検証。合わなければ理由の文。 */
export function parseIssueStart(
  message: Record<string, unknown>,
  folders: readonly string[],
): McIssueStartRequest | string {
  const folder = pickFolder(message.folder, folders);
  if (folder === undefined) {
    return '開いているワークスペースフォルダを選んでください';
  }
  const { engine, roadmapIssueNumbers, issueNumbers } = message;
  if (engine !== 'codex' && engine !== 'claude') {
    return 'CLIが正しくありません';
  }
  const isNumberList = (value: unknown): value is number[] =>
    Array.isArray(value) && value.length <= MAX_ISSUES_PER_START && value.every(isIssueNumber);
  if (!isNumberList(roadmapIssueNumbers) || !isNumberList(issueNumbers)) {
    return `Issueを1〜${String(MAX_ISSUES_PER_START)}件選んでください`;
  }
  const roadmaps = [...new Set(roadmapIssueNumbers)];
  // 同じ番号がroadmapと通常のIssueの両方に来たら、roadmapとして扱う
  const issues = [...new Set(issueNumbers)].filter((n) => !roadmaps.includes(n));
  const total = roadmaps.length + issues.length;
  if (total === 0 || total > MAX_ISSUES_PER_START) {
    return `Issueを1〜${String(MAX_ISSUES_PER_START)}件選んでください`;
  }
  return { folder, engine, roadmapIssueNumbers: roadmaps, issueNumbers: issues };
}
