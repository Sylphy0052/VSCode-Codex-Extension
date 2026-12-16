import { MAX_RELOAD_RESUMES } from './reloadResumePrompt';
import { escalateJudgingGatesOnReload } from './taskRunGates';
import { cancelOpenQuestions } from './taskRunQuestions';
import {
  clearReloadAttemptCounted,
  clearStagePause,
  completeMergedTask,
  countReloadAttempt,
  currentStage,
  finishTaskRunIfDone,
  getTask,
  haltStage,
  reloadAttemptsOf,
  listTasks,
  markReloadAttemptCounted,
  markStagePaused,
  markStageReloadResuming,
  resetStageForRetry,
  setReloadAttempts,
  setTaskRunHaltedByUser,
  type OrchestratedTask,
  type TaskAttention,
  type TaskRun,
  type TaskStage,
} from './taskRunState';
import { mergeRetention } from './taskMergeRetention';
import type { IssueState, PullRequestState } from './taskStageObservation';

/**
 * オーケストレータモード（Issue #1505）の再読み込み後の復元。工程セッションとOrchestratorは
 * 再読み込みで終わっているため、実行中だった工程を止め、再読み込みの間に外で変わった状態
 * （PRのmerge・close、worktreeの削除、Issueのclose）を反映する。外部の状態の取得は
 * Controllerが先に済ませ、ここは純粋関数で遷移だけを決める。
 */

/**
 * 再読み込みで工程セッションが終わった工程へ残す理由。
 * `haltCause`を追加する前に保存したrunは、この文言で再読み込みの停止かを見分ける（`isReloadHalt`）。
 * 文言を変えるときは、今の文言を旧文言の定数として残し、`isReloadHalt`の比較に足すこと（Issue #2033）。
 */
export const RELOAD_HALT_REASON =
  '拡張機能の再読み込みで工程セッションが終わりました。「やり直す」で始め直せます';

/** 再読み込みの後に同じ会話を開き直す工程の一時停止の理由（Issue #1670）。 */
export const RELOAD_PAUSE_REASON =
  '拡張機能の再読み込みで工程セッションが終わった。同じ会話を開き直して続ける';

/** 再読み込み後の開き直し・やり直しが上限に達した工程へ残す理由（Issue #2225）。 */
export const RELOAD_LIMIT_REASON = `拡張機能の再読み込み後の開き直し・やり直しが上限（${String(MAX_RELOAD_RESUMES)}回）に達しました。「やり直す」で始め直せます`;

/** 再読み込み後の復元の動き（Issue #2225）。 */
export interface ReloadReconcileOptions {
  /** 設定`agent.taskRun.autoResumeAfterReload`。真ならrunを一時停止にせず、続きから進められる状態にする。 */
  autoResume?: boolean | undefined;
}

/**
 * タスクごとに観測した外部の状態。記録が無い・取得に失敗したものは`undefined`。`undefined`と
 * `'unknown'`（forgeに問い合わせられなかった）では状態を変えない。
 */
export interface TaskExternalFacts {
  pullRequestState: PullRequestState | undefined;
  worktreeExists: boolean | undefined;
  issueState: IssueState | undefined;
  retainedMerge?: {
    pullRequest: OrchestratedTask['pullRequest'];
    issueNumber: OrchestratedTask['issueNumber'];
    branch: OrchestratedTask['branch'];
    problem: string | undefined;
  };
}

type HaltAttention = Extract<TaskAttention, 'needsAction' | 'failed'>;

/**
 * 終わっていないrunを再読み込み後の状態にする。`autoResume`でなければ、承認済みの計画は人が
 * 「再開」するまで止めておく。`autoResume`ならrunの一時停止は変えず、開き直せずに止める工程
 * （mergeとcleanupを除く）へ、専有権を取れたら自動でやり直す印（`reloadRetry`）を残す。人が止めた
 * runと中断したrunには印を残さない（Issue #2225）。
 * タスクごとの規則:
 * - PRがmerge済み: 残りの工程を完了にする。保持指定のあるタスクは承認、通常マージ、Issueのクローズを要する
 * - 人が止めていたタスク: そのまま残す
 * - PRがmergeされずに閉じられた、記録したworktreeが無い、既存のIssueが閉じられた: 工程を止めて理由を残す
 * - 実行中だった工程で会話が残っているもの: 同じ会話を開き直す再開待ちにする（Issue #1670）。
 *   mergeとcleanup・会話の記録が無い・開き直した回数が上限に達したものは止める
 * - 一時停止していた工程: 一時停止のまま残す（`resume_stage`で同じ会話から続ける）
 * - 実行中だった工程: 再読み込みで止まった理由を残して止める
 * - Reflexが判定中だった関門: ユーザーの判断待ちにする（判定し直さない）
 */
export function reconcileTaskRunOnReload(
  run: TaskRun,
  facts: ReadonlyMap<string, TaskExternalFacts>,
  now: Date,
  options: ReloadReconcileOptions = {},
): TaskRun {
  if (run.finishedAt !== undefined) {
    return run;
  }
  const autoResume = options.autoResume === true;
  const retriable = autoResume && !run.haltedByUser && run.suspendedAt === undefined;
  // 前の再読み込みで付けた数え済みの印は、この再読み込みでは意味を持たないので先に消す。残すと
  // 開き直せずに止めた工程（`reloadRetry`）の上限の確かめを飛ばす（Issue #2233）。工程を止めると
  // 実行回と一緒に一時停止も外れるため通常は残らないが、印の寿命をこの入口で区切っておく
  const uncounted = clearReloadAttemptCounted(run, now);
  let next =
    !autoResume && run.planStatus === 'approved'
      ? setTaskRunHaltedByUser(uncounted, true)
      : uncounted;
  for (const task of listTasks(uncounted)) {
    const stage = currentStage(task);
    if (stage === undefined) {
      continue;
    }
    const status = task.stages[stage].status;
    const fact = facts.get(task.taskId);
    const retention = mergeRetention(run.runId, task);
    const retained = fact?.retainedMerge;
    const retainedProblem =
      retention === 'default'
        ? undefined
        : retained !== undefined &&
            retained.pullRequest?.number === task.pullRequest?.number &&
            retained.pullRequest?.url === task.pullRequest?.url &&
            retained.issueNumber === task.issueNumber &&
            retained.branch === task.branch
          ? retained.problem
          : '記録済みPRと関連Issueの状態を再判定してください';
    const merged =
      retention === 'default'
        ? fact?.pullRequestState === 'merged'
        : retention === 'retain' && retainedProblem === undefined;
    // 前回の再読み込みで止めた工程は人が止めたものとして扱わない
    const userStopped = status === 'halted' && task.attention === 'stopped' && !isReloadHalt(task);
    const problem =
      stage === 'mergeCleanup' && retainedProblem !== undefined
        ? { attention: 'needsAction' as const, failure: retainedProblem }
        : merged || userStopped || fact === undefined
          ? undefined
          : findExternalProblem(task, fact);
    if (status === 'running' || merged || problem !== undefined) {
      next = cancelOpenQuestions(next, task.taskId, task.currentAttemptId ?? '', now);
    }
    if (merged) {
      next = completeMergedTask(next, task.taskId, now);
    } else if (problem !== undefined) {
      // 既に止まっている工程は理由を差し替える（haltStageは止まった工程を変えないため戻してから止める）
      next = haltStage(
        resetStageForRetry(next, task.taskId, now),
        task.taskId,
        problem.attention,
        problem.failure,
        now,
      );
    } else if (status === 'running' && canReopenAfterReload(task, stage)) {
      // 会話が残っている工程は止めずに、同じ会話を開き直す再開待ちにする（Issue #1670）
      next = markStageReloadResuming(next, task.taskId, RELOAD_PAUSE_REASON, now);
    } else if (status === 'running' && task.pause !== undefined && task.pause.reload !== true) {
      // 一時停止した工程は会話が残っているため止めず、一時停止のまま残す（Issue #1629）。
      // ターンの終わりを待っていた・開き直す途中だった工程も、resume_stageまで開き直さない
      next = markStagePaused(next, task.taskId, now);
    } else if (status === 'running') {
      const cause = retriable && stage !== 'mergeCleanup' ? 'reloadRetry' : 'reload';
      next = haltStage(next, task.taskId, 'stopped', RELOAD_HALT_REASON, now, { cause });
    }
  }
  return finishTaskRunIfDone(escalateJudgingGatesOnReload(next, now), now);
}

/**
 * 専有権を取れたrunで、再読み込みで終わった工程の自動再開を確定する（Issue #2225）。回数の加算は
 * この遷移と同じ更新で行う。上限に達した工程だけを止め、runは止めない。
 * - 同じ会話を開き直す再開待ちの工程: 回数を数える（開き直しは`pump`が行う）
 * - 開き直せずに止めた工程（`reloadRetry`）: 未着手へ戻し、新しい会話で始め直す
 */
export function applyReloadAutoResume(run: TaskRun, now: Date): TaskRun {
  if (run.finishedAt !== undefined || run.suspendedAt !== undefined || run.haltedByUser) {
    return run;
  }
  let next = run;
  for (const task of listTasks(run)) {
    const stage = currentStage(task);
    if (stage === undefined) {
      continue;
    }
    const status = task.stages[stage].status;
    if (status === 'halted' && task.haltCause === 'reloadRetry') {
      next = restartStageAfterReload(next, task.taskId, now);
    } else if (
      status === 'running' &&
      task.pause?.reload === true &&
      task.pause.phase === 'resuming'
    ) {
      // 開き直しが会話の記録の欠落で失敗して始め直すとき、同じ再読み込みで数え直さない印を残す
      // （Issue #2231）
      next =
        reloadAttemptsOf(task, stage) >= MAX_RELOAD_RESUMES
          ? haltAtReloadLimit(next, task.taskId, now)
          : markReloadAttemptCounted(countReloadAttempt(next, task.taskId, now), task.taskId, now);
    }
  }
  return next;
}

/**
 * 会話を続けられない工程を未着手へ戻し、新しい会話で始め直せるようにする（Issue #2225）。
 * 回数が上限に達していたら止めたままにする。開き直しの一時停止が数え済み（`reloadCounted`）なら、
 * 同じ再読み込みで既に数えて上限も確かめたので、数え直さずに始め直す（Issue #2231）。回数は
 * 人のやり直しと違って消さず、前の回数を引き継ぐ。
 */
export function restartStageAfterReload(run: TaskRun, taskId: string, now: Date): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  if (task === undefined || stage === undefined) {
    return run;
  }
  const attempts = reloadAttemptsOf(task, stage);
  const counted = task.pause?.reloadCounted === true;
  if (!counted && attempts >= MAX_RELOAD_RESUMES) {
    return haltAtReloadLimit(run, taskId, now);
  }
  // resetStageForRetryは止まった工程だけを戻すため、実行中の工程は先に止める
  const halted = haltStage(
    clearStagePause(run, taskId, now),
    taskId,
    'stopped',
    RELOAD_HALT_REASON,
    now,
    { cause: 'reload' },
  );
  return setReloadAttempts(
    resetStageForRetry(halted, taskId, now),
    taskId,
    counted ? attempts : attempts + 1,
    now,
  );
}

/**
 * 上限に達した工程を、理由を上限にして止める。止まった工程は戻してから止め直す。戻すと回数が
 * 消えるので、上限に達した回数を残す（人の「やり直す」で消える。Issue #2231）。
 */
function haltAtReloadLimit(run: TaskRun, taskId: string, now: Date): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  const attempts = task === undefined || stage === undefined ? 0 : reloadAttemptsOf(task, stage);
  const reopened = resetStageForRetry(clearStagePause(run, taskId, now), taskId, now);
  const halted = haltStage(reopened, taskId, 'stopped', RELOAD_LIMIT_REASON, now, {
    cause: 'reload',
  });
  return setReloadAttempts(halted, taskId, attempts, now);
}

/**
 * 専有権を待った後のrunを、自動再開せずに一時停止にする（Issue #2231）。待つ間に別のウィンドウが
 * 進めた状態（PRの作成・merge）はこのウィンドウから見えず、手元の状態は古い可能性があるため、
 * 人の「再開」に回す。再読み込みで止めた工程（`reloadRetry`）は未着手へ戻さず止めたまま残し、
 * 同じ会話を開き直す再開待ちの工程は普通の一時停止にして、人が確かめるまで開き直さない。
 * 承認待ちの計画のrunも一時停止にする（承認しただけで古い状態のまま工程が始まらないように、
 * Kanbanの「再開」を人の確認の入口にする）。
 */
export function haltRunAfterLeaseWait(run: TaskRun, now: Date): TaskRun {
  if (run.finishedAt !== undefined || run.suspendedAt !== undefined) {
    return run;
  }
  return holdStagesAfterLeaseWait(setTaskRunHaltedByUser(run, true), now);
}

/**
 * 専有権を待った後のrunの工程を、自動再開の操作を当てずに残す（`haltRunAfterLeaseWait`のうち
 * runの一時停止を除いた部分。Issue #2231）。人が一時停止を解くときにも使い、待った後の古い状態の
 * まま工程を未着手へ戻したり会話を開き直したりしない。
 */
export function holdStagesAfterLeaseWait(run: TaskRun, now: Date): TaskRun {
  if (run.finishedAt !== undefined || run.suspendedAt !== undefined) {
    return run;
  }
  let next = run;
  for (const task of listTasks(run)) {
    const stage = currentStage(task);
    if (
      stage !== undefined &&
      task.stages[stage].status === 'running' &&
      task.pause?.reload === true &&
      task.pause.phase === 'resuming'
    ) {
      next = markStagePaused(next, task.taskId, now);
    }
  }
  return next;
}

/**
 * 再読み込みで止めた工程か（Issue #2033）。判定は`haltCause`で行う。`haltCause`を追加する前に
 * 保存したrunには項目が無いため、そのときだけ停止理由が`RELOAD_HALT_REASON`の文言と一致するかで読み替える。
 */
export function isReloadHalt(task: OrchestratedTask): boolean {
  if (task.haltCause !== undefined) {
    return true;
  }
  return task.failure === RELOAD_HALT_REASON;
}

/**
 * 再読み込みで終わった工程を、同じ会話で開き直せるか（Issue #1670）。人の一時停止中の工程は
 * 対象にしない。mergeとcleanupはmergeの鍵を持たずに開き直せないため止める（`pauseStage`と同じ）。
 */
function canReopenAfterReload(task: OrchestratedTask, stage: TaskStage): boolean {
  if (stage === 'mergeCleanup' || (task.pause !== undefined && task.pause.reload !== true)) {
    return false;
  }
  const attempt = task.stages[stage].attempts.find((a) => a.attemptId === task.currentAttemptId);
  return (
    attempt !== undefined &&
    attempt.sessionRef !== undefined &&
    (attempt.reloadResumes ?? 0) < MAX_RELOAD_RESUMES
  );
}

/** merge済みでない前提で、外部の状態が工程を続けられないものか。 */
function findExternalProblem(
  task: OrchestratedTask,
  fact: TaskExternalFacts,
): { attention: HaltAttention; failure: string } | undefined {
  if (task.pullRequest !== undefined && fact.pullRequestState === 'closed') {
    return {
      attention: 'needsAction',
      failure: `PR #${String(task.pullRequest.number)}がmergeされずに閉じられました`,
    };
  }
  if (task.worktreePath !== undefined && fact.worktreeExists === false) {
    return {
      attention: 'failed',
      failure: `worktree ${task.worktreePath} が見つかりません`,
    };
  }
  // PRを作った後のIssueのcloseはmergeに伴う正常な流れなので、PRの前だけを見る
  if (
    task.issueNumber !== undefined &&
    task.pullRequest === undefined &&
    fact.issueState === 'closed'
  ) {
    return {
      attention: 'needsAction',
      failure: `Issue #${String(task.issueNumber)}が閉じられています`,
    };
  }
  return undefined;
}
