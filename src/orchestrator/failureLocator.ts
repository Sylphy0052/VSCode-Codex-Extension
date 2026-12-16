/**
 * 失敗した工程から、その失敗を起こした呼び出し（実行回の会話）へ戻る（Issue #2413）。
 *
 * 実行回ごとに残した失敗の記録（`StageAttempt.failure`）だけを読む。会話の本文や秘密値は
 * 索引へ複製しない。会話を開くかどうか・開けるかどうかは呼び出し側（拡張ホスト）が決める。
 */

import {
  getTask,
  TASK_STAGES,
  type OrchestratedTask,
  type StageAttemptFailure,
  type TaskRun,
  type TaskRunEngine,
  type TaskStage,
} from './taskRunState';

/** 失敗で終えた実行回1件。 */
export interface FailedAttempt {
  stage: TaskStage;
  /**
   * 同じ工程の中での実行回の番号（1始まり。`attempts`の並び順）。引き継ぎで会話が替わった場合も、
   * 替わった後の会話を別の1回として数える。
   */
  attempt: number;
  attemptId: string;
  /** 実行回を担った会話のid。開く前に失敗したら`undefined`。 */
  sessionRef: string | undefined;
  failure: StageAttemptFailure;
}

/** タスクの失敗で終えた実行回（工程の順、同じ工程では古い順）。 */
export function listFailedAttempts(task: OrchestratedTask): FailedAttempt[] {
  return TASK_STAGES.flatMap((stage) =>
    task.stages[stage].attempts.flatMap((a, index) =>
      a.failure === undefined
        ? []
        : [
            {
              stage,
              attempt: index + 1,
              attemptId: a.attemptId,
              sessionRef: a.sessionRef,
              failure: a.failure,
            },
          ],
    ),
  );
}

export type LocateFailureResult =
  | {
      ok: true;
      /** 会話を開くCLI。工程はrunのエンジンで動くので、runの`engine`と同じ。 */
      provider: TaskRunEngine;
      sessionRef: string;
      callId: string | undefined;
      /** 中身は保存済みの失敗の記録。名前はIssue #2413の成果物名（`errorRef`）に合わせた。 */
      errorRef: StageAttemptFailure;
    }
  | {
      ok: false;
      /** 戻れない理由。 */
      reason: string;
      /** 失敗の記録はあるが会話が無いときの、保存済みの失敗。 */
      errorRef?: StageAttemptFailure;
    };

/**
 * 指定した工程の`attempt`回目（1始まり）の失敗を、その実行回の会話に結び付ける。
 * 指定した実行回が見つからない・失敗していない・会話を開く前に失敗した場合は理由を返し、
 * 別の実行回（最新など）へ読み替えない。
 */
export function locateFailure(
  run: TaskRun,
  taskId: string,
  stage: TaskStage,
  attempt: number,
): LocateFailureResult {
  const task = getTask(run, taskId);
  if (task === undefined) {
    return { ok: false, reason: 'タスクが見つかりません' };
  }
  const record =
    Number.isSafeInteger(attempt) && attempt >= 1
      ? task.stages[stage].attempts[attempt - 1]
      : undefined;
  if (record === undefined) {
    return { ok: false, reason: '指定した実行回が見つかりません' };
  }
  if (record.failure === undefined) {
    return { ok: false, reason: '指定した実行回は失敗していません' };
  }
  if (record.sessionRef === undefined) {
    return {
      ok: false,
      reason: '会話を開く前に失敗したため、戻る会話がありません',
      errorRef: record.failure,
    };
  }
  return {
    ok: true,
    provider: run.engine,
    sessionRef: record.sessionRef,
    callId: record.failure.callId,
    errorRef: record.failure,
  };
}
