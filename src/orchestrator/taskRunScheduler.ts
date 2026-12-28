/**
 * オーケストレータモード（Issue #1505）のスケジューラ。Controllerの状態（`taskRunState.ts`）から、
 * Orchestratorに設定を決めてもらう工程、今始める工程、`start_stage`を受け付けてよいか、
 * runが止まって人の対応を要するかを決める。
 *
 * すべて純粋関数で、セッションの起動や通知は呼び出し側（Controller）が行う。
 * タスクは同時に1つの工程しか動かないので、ノードの識別子は`taskId`にする。
 * - 依存が効くのは「実装とPR作成」だけ。依存先のタスクがmergeとcleanupまで終わるまで始めない
 * - 並列上限は「動いている工程セッションの数」に掛ける。Orchestratorのセッションは数えない
 * - 同じフォルダの全runを合わせた上限も掛ける（Issue #1562）。数え方は呼び出し側（Runner）が持つ
 * - 「mergeとcleanup」は並列枠に加えて、リポジトリごとのmergeの鍵が空いているときだけ始める
 * - 上限を下げても実行中のセッションは止めず、動いている数が上限を下回るまで新しい工程を始めない
 */

import {
  currentStage,
  DEPENDENCY_GATED_STAGES,
  getTask,
  isReopenedWithoutProgress,
  isTaskDone,
  isTaskOutOfScope,
  isCodeStage,
  isTaskPlanApproved,
  listTasks,
  listTasksInScope,
  type OrchestratedTask,
  type TaskRun,
  type TaskStage,
} from './taskRunState';
import {
  assessRunProgress,
  newlyAppeared,
  pickToStart,
  unmetDependencies,
  type RunAssessment,
} from './runScheduling';
import { findOpenGate, isUnsettledExcludedDependency } from './taskRunGates';

/**
 * 工程セッションが動いている（停止処理中と、一時停止を受け付けてターンの終わりを待っている間を
 * 含む）。並列上限の対象。一時停止で閉じた・再開待ちの工程は枠を使わない（Issue #1629）。
 */
export function hasActiveStageSession(task: OrchestratedTask): boolean {
  const stage = currentStage(task);
  return (
    stage !== undefined &&
    task.stages[stage].status === 'running' &&
    task.currentAttemptId !== undefined &&
    (task.pause === undefined || task.pause.phase === 'requested')
  );
}

export function countActiveStageSessions(run: TaskRun): number {
  return listTasks(run).filter(hasActiveStageSession).length;
}

/**
 * タスクの依存先のうち、まだmergeとcleanupまで終わっていない`taskId`。着手条件の関門で外した依存先は、
 * このタスクで人が「進める」と決めるまで未完了として数える（Issue #2226）。
 */
export function unmetTaskDependencies(run: TaskRun, task: OrchestratedTask): string[] {
  return unmetDependencies(task.dependsOn, (dep) => {
    const depTask = getTask(run, dep);
    return (
      depTask !== undefined && isTaskDone(depTask) && !isUnsettledExcludedDependency(task, depTask)
    );
  });
}

/**
 * 依存先が範囲外で終わっていないため始まらない、範囲内のタスク（Issue #2221）。依存が効く工程を
 * まだ始めていないものに限る。
 */
export function listOutOfScopeBlockers(
  run: TaskRun,
): { task: OrchestratedTask; blockers: OrchestratedTask[] }[] {
  return listTasksInScope(run).flatMap((task) => {
    const stage = currentStage(task);
    if (
      stage === undefined ||
      !DEPENDENCY_GATED_STAGES.includes(stage) ||
      task.stages[stage].status !== 'notStarted'
    ) {
      return [];
    }
    const blockers = unmetTaskDependencies(run, task).flatMap((id) => {
      const dep = getTask(run, id);
      return dep !== undefined && !isTaskDone(dep) && isTaskOutOfScope(run, dep) ? [dep] : [];
    });
    return blockers.length === 0 ? [] : [{ task, blockers }];
  });
}

/**
 * タスクが計画の承認済みで、run全体が動いている。計画の出し直しで承認待ちに戻っても、
 * 前回承認した内容のまま残るタスクは進める（Issue #2028）。
 */
function isTaskAccepting(run: TaskRun, task: OrchestratedTask): boolean {
  return isTaskPlanApproved(run, task) && run.finishedAt === undefined && !run.haltedByUser;
}

/**
 * 現在の工程を始められる状態か。runの範囲内で、前の工程が終わり（`currentStage`がそれを表す）、未着手で、
 * 止まっておらず、判断の関門（`taskRunGates.ts`）が開いておらず、「実装とPR作成」なら依存先が
 * すべて終わっている。
 */
function isStageStartable(run: TaskRun, task: OrchestratedTask): boolean {
  const stage = currentStage(task);
  if (stage === undefined || task.stages[stage].status !== 'notStarted') {
    return false;
  }
  if (isTaskOutOfScope(run, task)) {
    return false;
  }
  if (task.attention !== 'none' || findOpenGate(task) !== undefined) {
    return false;
  }
  return !DEPENDENCY_GATED_STAGES.includes(stage) || unmetTaskDependencies(run, task).length === 0;
}

export interface StageRef {
  taskId: string;
  stage: TaskStage;
}

/**
 * Orchestratorに設定（Model/Effortと指示）を決めてもらう工程。始められる状態で、まだ設定を
 * 受け付けていないものを着手順（計画の並び）に返す。run全体の停止中と、計画を承認していない
 * タスクは除く。コードで行う工程（`isCodeStage`）は設定が要らないので含めない。
 */
export function listStagesAwaitingDecision(run: TaskRun): StageRef[] {
  return listTasks(run)
    .filter((task) => isTaskAccepting(run, task) && isStageStartable(run, task))
    .flatMap((task) => {
      const stage = currentStage(task);
      return stage !== undefined &&
        !isCodeStage(stage) &&
        task.stages[stage].pendingDecision === undefined
        ? [{ taskId: task.taskId, stage }]
        : [];
    });
}

/**
 * 判断待ちの工程のうち、Orchestratorへ知らせるもの（Issue #2030）。並列上限の空き枠の分だけを
 * 着手順に返す。空き枠は、並列上限から動いているセッション・設定を受け付けて待っている工程・
 * 再開待ちの工程を引いた数。N件の判断待ちを一斉に知らせると、推奨値の算出（分類器）もN件並列で
 * 走るため。
 *
 * - 設定を受け付けた「mergeとcleanup」はmergeの鍵で別に待つので、枠から引かない（鍵待ちで
 *   他の工程の通知を遅らせない）
 * - 同じフォルダの全runを合わせた上限（`folderSlots`、Issue #1562）は使わない。Runnerが持つ値で
 *   ここからは見えないため。フォルダ上限で詰まっても、件数は並列上限までに収まる
 */
export function listStagesToAnnounce(run: TaskRun): StageRef[] {
  const queued = listQueuedStages(run).filter((ref) => ref.stage !== 'mergeCleanup').length;
  const slots =
    run.maxParallel - countActiveStageSessions(run) - queued - listResumingStages(run).length;
  return listStagesAwaitingDecision(run).slice(0, Math.max(0, slots));
}

/**
 * 設定を受け付け（コードで行う工程は受け付けが要らない）、並列枠（とmergeの鍵）の空きを
 * 待っている工程。着手順に返す。
 */
export function listQueuedStages(run: TaskRun): StageRef[] {
  return listTasks(run)
    .filter((task) => isTaskAccepting(run, task) && isStageStartable(run, task))
    .flatMap((task) => {
      const stage = currentStage(task);
      return stage !== undefined &&
        (isCodeStage(stage) || task.stages[stage].pendingDecision !== undefined)
        ? [{ taskId: task.taskId, stage }]
        : [];
    });
}

/**
 * `resume_stage`を受け付け、並列枠の空きを待っている一時停止中の工程（Issue #1629）。run全体の
 * 停止中は再開しない。ただし再読み込みで終わった工程（Issue #1670）は、run全体が再読み込みで
 * 止まっていても開き直す（新しい工程は人の「再開」まで始めない）。
 */
export function listResumingStages(run: TaskRun): StageRef[] {
  if (run.finishedAt !== undefined) {
    return [];
  }
  return listTasks(run).flatMap((task) => {
    const stage = currentStage(task);
    return stage !== undefined &&
      isTaskPlanApproved(run, task) &&
      task.stages[stage].status === 'running' &&
      task.pause?.phase === 'resuming' &&
      (task.pause.reload === true || isTaskAccepting(run, task)) &&
      task.attention === 'none'
      ? [{ taskId: task.taskId, stage }]
      : [];
  });
}

/**
 * 今始める工程。並列上限から動いているセッション数を引いた空き枠の分だけ、設定を受け付けた
 * 工程を着手順に返す。
 *
 * - `startingTaskIds`には、まだ状態へ`running`として反映されていない（worktree作成・セッション
 *   起動・mergeの鍵の取得が途中の）タスクを渡す（空き枠の二重計上を防ぐ。Issue #1484）
 * - 「mergeとcleanup」は、`isMergeKeyBusy`が偽のときに先頭の1件だけを選ぶ。鍵の取得を始めた
 *   時点で`TaskRunMergeKeys.isBusy`が真になるので、次の呼び出しでは選ばれない
 * - `folderSlots`には、同じフォルダの全runを合わせた上限の空き（Issue #1562）を渡す。選ぶ数を
 *   これ以下に抑える
 */
export function pickStagesToStart(
  run: TaskRun,
  startingTaskIds: ReadonlySet<string>,
  isMergeKeyBusy: boolean,
  folderSlots = Number.POSITIVE_INFINITY,
): StageRef[] {
  // 再開待ちの工程は、新しく始める工程より先に枠を渡す（途中まで進んだ作業を先に片付ける）
  const queued = [...listResumingStages(run), ...listQueuedStages(run)];
  const firstMerge = isMergeKeyBusy
    ? undefined
    : queued.find((ref) => ref.stage === 'mergeCleanup' && !startingTaskIds.has(ref.taskId));
  const runnable = queued.filter((ref) => ref.stage !== 'mergeCleanup' || ref === firstMerge);
  const picked = new Set(
    pickToStart({
      runnable: runnable.map((ref) => ref.taskId),
      maxParallel: run.maxParallel,
      activeCount: countActiveStageSessions(run),
      starting: startingTaskIds,
      isActive: (taskId) => {
        const task = getTask(run, taskId);
        return task !== undefined && hasActiveStageSession(task);
      },
    }),
  );
  return runnable.filter((ref) => picked.has(ref.taskId)).slice(0, Math.max(0, folderSlots));
}

export type StartStageRejection =
  | 'unknownTask'
  | 'planNotApproved'
  | 'runFinished'
  | 'outOfScope'
  | 'taskDone'
  | 'notCurrentStage'
  | 'alreadyRunning'
  | 'paused'
  | 'halted'
  | 'gatePending'
  | 'dependenciesUnmet';

export type StartStageDecision =
  { ok: true } | { ok: false; reason: StartStageRejection; unmetDependencies: readonly string[] };

/**
 * Orchestratorの`start_stage`を受け付けてよいかを決める（工程の順番、前の工程の完了、依存）。
 * 並列枠とmergeの鍵は見ない（空いていなければ受け付けて待たせる）。run全体の停止中も
 * 受け付け、再開後に始める。Model/Effortの値の検証は呼び出し側が行う。
 */
export function decideStageStart(
  run: TaskRun,
  taskId: string,
  stage: TaskStage,
): StartStageDecision {
  const reject = (
    reason: StartStageRejection,
    unmet: readonly string[] = [],
  ): StartStageDecision => ({
    ok: false,
    reason,
    unmetDependencies: unmet,
  });
  const task = getTask(run, taskId);
  if (task === undefined) {
    return reject('unknownTask');
  }
  if (!isTaskPlanApproved(run, task)) {
    return reject('planNotApproved');
  }
  if (run.finishedAt !== undefined) {
    return reject('runFinished');
  }
  if (isTaskOutOfScope(run, task)) {
    return reject('outOfScope');
  }
  const current = currentStage(task);
  if (current === undefined) {
    return reject('taskDone');
  }
  if (current !== stage) {
    return reject('notCurrentStage');
  }
  const status = task.stages[stage].status;
  if (task.pause !== undefined) {
    return reject('paused');
  }
  if (status === 'running') {
    return reject('alreadyRunning');
  }
  if (findOpenGate(task) !== undefined) {
    return reject('gatePending');
  }
  if (status === 'halted' || task.attention !== 'none') {
    return reject('halted');
  }
  if (DEPENDENCY_GATED_STAGES.includes(stage)) {
    const unmet = unmetTaskDependencies(run, task);
    if (unmet.length > 0) {
      return reject('dependenciesUnmet', unmet);
    }
  }
  return { ok: true };
}

/**
 * 人の対応が無くても進むタスクか。工程セッションが動いていて人を待っていない、または
 * 始められる工程があり、Orchestrator・Controllerが進める。関門をReflexが判定中、または
 * オーケストレーターの判断待ち（Issue #1708）のタスクも進むものとして扱う。
 */
function isProgressingWithoutUser(run: TaskRun, task: OrchestratedTask): boolean {
  const gateStatus = findOpenGate(task)?.status;
  if (gateStatus === 'judging' || gateStatus === 'awaitingOrchestrator') {
    return true;
  }
  if (hasActiveStageSession(task)) {
    return task.attention === 'none' || task.attention === 'stopping';
  }
  // 一時停止中の工程はOrchestratorの`resume_stage`で進む（人の対応は要らない。Issue #1629）
  if (task.pause !== undefined) {
    return task.attention === 'none';
  }
  return !run.haltedByUser && isStageStartable(run, task);
}

/** 範囲外の未完了の依存先を待って始まらない、範囲内のタスク（Issue #2226）。 */
export interface OutOfScopeWait {
  taskId: string;
  /** 待っている範囲外のタスクの`taskId`。 */
  waitingFor: readonly string[];
}

export type TaskRunAssessment =
  | Exclude<RunAssessment<string>, { kind: 'stalled' }>
  /**
   * 進めるタスクが無い。`blockers`は人の対応待ちのタスク、`outOfScopeWaits`は範囲外の未完了タスクを
   * 待つだけで止まったタスク（Issue #2226。`blockers`に混ぜない）。
   */
  | { kind: 'stalled'; blockers: readonly string[]; outOfScopeWaits: readonly OutOfScopeWait[] }
  /** 計画をOrchestratorが作成中、またはユーザーの承認待ち。 */
  | { kind: 'planPending'; planStatus: 'drafting' | 'awaitingApproval' }
  /**
   * 終わったrunを再開した直後で、全タスクが終わったまま、再開より後に終わった工程がまだ無い
   * （Issue #1684）。再開時はタスクの完了状態を残すため、この状態を`finished`にはしない。
   * タスクの追加や再実行で未完了のタスクができれば、`progressing`・`stalled`で判定する。
   */
  | { kind: 'reopened' };

/**
 * runが進んでいるか、人の対応を待って止まっているかを判定する。`stalled`になったら、
 * ControllerはKanbanとデスクトップ通知で知らせる。`blockers`は、ユーザー判断待ち・要対応・
 * 失敗・停止で止まったタスク。
 */
export function assessTaskRun(run: TaskRun): TaskRunAssessment {
  if (run.planStatus === 'awaitingApproval') {
    return assessWhileAwaitingApproval(run);
  }
  if (run.planStatus !== 'approved') {
    return { kind: 'planPending', planStatus: run.planStatus };
  }
  const tasks = listTasksInScope(run);
  const allDone = tasks.every(isTaskDone);
  // 未完了のタスクがあれば通常どおり進み具合を判定する（`finishTaskRunIfDone`と同じ順序）
  if (allDone && isReopenedWithoutProgress(run)) {
    return { kind: 'reopened' };
  }
  return withOutOfScopeWaits(
    run,
    assessRunProgress({
      allDone,
      anyProgressingWithoutUser: tasks.some((task) => isProgressingWithoutUser(run, task)),
      haltedByUser: run.haltedByUser,
      hasRunnable: !run.haltedByUser && tasks.some((task) => isStageStartable(run, task)),
      blockers: () =>
        tasks
          .filter((task) => !isTaskDone(task) && task.attention !== 'none')
          .map((task) => task.taskId),
    }),
    () => true,
  );
}

/** 止まった判定に、範囲外の未完了タスクを待つ範囲内のタスク（`include`に当たるもの）を添える。 */
function withOutOfScopeWaits(
  run: TaskRun,
  assessment: RunAssessment<string>,
  include: (task: OrchestratedTask) => boolean,
): TaskRunAssessment {
  if (assessment.kind !== 'stalled') {
    return assessment;
  }
  const outOfScopeWaits = listOutOfScopeBlockers(run)
    .filter(({ task }) => include(task))
    .map(({ task, blockers }) => ({
      taskId: task.taskId,
      waitingFor: blockers.map((b) => b.taskId),
    }));
  return { ...assessment, outOfScopeWaits };
}

/**
 * 止まった理由の文（Issue #2226）。人の対応待ちのタスクと、範囲外の未完了タスクを待つタスクを並べる。
 * 通知・Mission Control・`get_run_state`・Orchestratorへのイベントで共通に使う（Kanbanはwebviewの
 * スクリプトで同じ形に組む）。
 */
export function describeStalled(assessment: {
  blockers: readonly string[];
  outOfScopeWaits: readonly OutOfScopeWait[];
}): string {
  const parts = [
    ...(assessment.blockers.length === 0
      ? []
      : [`人の対応待ち（${assessment.blockers.join(', ')}）`]),
    ...(assessment.outOfScopeWaits.length === 0
      ? []
      : [
          `範囲外の未完了タスク待ち（${assessment.outOfScopeWaits
            .map((w) => `${w.taskId}は${w.waitingFor.join(', ')}を待つ`)
            .join(' / ')}）`,
        ]),
  ];
  return parts.length === 0 ? '進められるタスクが無い' : parts.join('、');
}

/**
 * 計画の承認待ちのrunを判定する（Issue #2028）。未完了の承認済みタスクが無ければ`planPending`。
 * あれば、それらだけで進み具合を判定し、要対応・失敗などで止まったものがあれば`stalled`で
 * 知らせる。承認済みタスクが未承認タスクの完了待ち（依存）だけで止まっているときは、承認で
 * 動き出すので`planPending`にする。
 */
function assessWhileAwaitingApproval(run: TaskRun): TaskRunAssessment {
  const pending: TaskRunAssessment = { kind: 'planPending', planStatus: 'awaitingApproval' };
  const tasks = listTasksInScope(run).filter(
    (task) => !isTaskDone(task) && isTaskPlanApproved(run, task),
  );
  if (tasks.length === 0) {
    return pending;
  }
  const assessment = withOutOfScopeWaits(
    run,
    assessRunProgress({
      allDone: false,
      anyProgressingWithoutUser: tasks.some((task) => isProgressingWithoutUser(run, task)),
      haltedByUser: run.haltedByUser,
      hasRunnable: !run.haltedByUser && tasks.some((task) => isStageStartable(run, task)),
      blockers: () => tasks.filter((task) => task.attention !== 'none').map((task) => task.taskId),
    }),
    (task) => isTaskPlanApproved(run, task),
  );
  // 一時停止中は従来どおり承認待ちとして見せる（承認の催促を一時停止の表示で隠さない）
  if (assessment.kind === 'haltedByUser') {
    return pending;
  }
  return assessment.kind === 'stalled' && assessment.blockers.length === 0 ? pending : assessment;
}

export function stageRefKey(ref: StageRef): string {
  return `${ref.taskId}:${ref.stage}`;
}

/**
 * 状態の更新で新たにOrchestratorへ知らせる対象（`listStagesToAnnounce`）に入った工程。
 * Controllerはこれを Orchestratorへイベントとして送る。工程が終わって枠が空くと次の工程が対象に
 * 入るので、後続もこの差分で知らせる。
 */
export function newlyAwaitingDecision(before: TaskRun, after: TaskRun): StageRef[] {
  const beforeKeys = listStagesToAnnounce(before).map(stageRefKey);
  const afterRefs = listStagesToAnnounce(after);
  const appeared = new Set(newlyAppeared(beforeKeys, afterRefs.map(stageRefKey)));
  return afterRefs.filter((ref) => appeared.has(stageRefKey(ref)));
}
