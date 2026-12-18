import {
  isTaskRunActive,
  TASK_RUN_SCHEMA_VERSION,
  taskRunLabel,
  type TaskRun,
} from './taskRunState';
import type { MementoLike } from '../util/memento';
import { isPlainObject, MementoRunStore } from './mementoRunStore';

/**
 * オーケストレータモード（Issue #1505）のController状態の永続化。直列化と保存の骨組みは
 * `mementoRunStore.ts`が担う。
 * `workspaceState`は暗号化されない平文ストレージのため、応答本文や会話履歴は持たない
 * （`TaskRun`が持つのは状態と識別子、計画とIssue下書き等の工程の成果だけ）。
 */

export const TASK_RUNS_KEY = 'codex.taskRuns';

/** 走り終えたrunも含めて残す最大件数。 */
export const MAX_STORED_TASK_RUNS = 10;

/**
 * 遷移関数が前提にする骨格（版、識別子、`tasks`と各タスクの`stages`、`taskOrder`）だけを
 * 確かめる。骨格の壊れた要素を読んで遷移関数が例外で落ちないようにする。
 */
function isStoredTaskRun(r: unknown): r is TaskRun {
  return (
    isPlainObject(r) &&
    r.schemaVersion === TASK_RUN_SCHEMA_VERSION &&
    typeof r.runId === 'string' &&
    typeof r.startedAt === 'string' &&
    typeof r.workspaceRoot === 'string' &&
    Array.isArray(r.taskOrder) &&
    Array.isArray(r.orchestratorSessionRefs) &&
    isPlainObject(r.tasks) &&
    Object.values(r.tasks).every(
      (task) =>
        isPlainObject(task) &&
        isPlainObject(task.stages) &&
        Object.values(task.stages).every(
          (stage) => isPlainObject(stage) && Array.isArray(stage.attempts),
        ),
    )
  );
}

export class TaskRunStore extends MementoRunStore<TaskRun> {
  /**
   * runが終わった（`finishedAt`が新しく立った）ときに呼ぶ（Issue #2081）。終了の経路（reload・controller・
   * stage runner・人の操作）はどれも`update`を通るので、ここで1回だけ受ける。再開して終わり直したrunは
   * `finishedAt`が変わるので、もう一度呼ぶ。
   */
  onRunFinished: ((run: TaskRun) => void) | undefined;

  /** タスクの状態かrunの終了時刻を保存した後に通知する。初期登録・読み込みでは呼ばない。 */
  onProgressSaved: ((prev: TaskRun, next: TaskRun) => void) | undefined;

  constructor(memento: MementoLike, log?: (message: string) => void) {
    super(memento, {
      key: TASK_RUNS_KEY,
      maxStored: MAX_STORED_TASK_RUNS,
      isValid: isStoredTaskRun,
      // 中断中のrunを、新しいrunを重ねたときに捨てない（Issue #1560）
      isFinished: (run) => run.finishedAt !== undefined,
      // 動いているrunと中断中のrunだけで上限を超えると古い方を捨てるので、ログに残す（Issue #1565）
      onDiscardUnfinished: (runs) => {
        for (const run of runs) {
          log?.(
            `[task run] 保存できるrunの上限（${String(MAX_STORED_TASK_RUNS)}件）を超えたため、終わっていないrun「${taskRunLabel(run)}」（${run.runId}）の記録を捨てました`,
          );
        }
      },
    });
  }

  /**
   * 同じワークスペースで動いているrun（中断中を除く）。並行して動かせるため複数ありうる
   * （Issue #1562）。並びは`list()`の順。
   */
  listActive(workspaceRoot: string): TaskRun[] {
    return this.list().filter((r) => r.workspaceRoot === workspaceRoot && isTaskRunActive(r));
  }

  /** 同じワークスペースのrun（終わったものを含む）。フォルダ全体の同時セッション数を数えるのに使う。 */
  listInFolder(workspaceRoot: string): TaskRun[] {
    return this.list().filter((r) => r.workspaceRoot === workspaceRoot);
  }

  /**
   * そのClaudeプロファイルで会話を開くrunのうち、終わっていないもの（中断中を含む）の数
   * （Issue #2427）。プロファイルの削除の確認に使う。再開すると同じプロファイルで会話を開き直すため。
   */
  countUnfinishedWithProfile(profileId: string): number {
    return this.list().filter((r) => r.finishedAt === undefined && r.profileId === profileId)
      .length;
  }

  protected override afterUpdate(prev: TaskRun | undefined, next: TaskRun): void {
    if (next.finishedAt !== undefined && prev?.finishedAt !== next.finishedAt) {
      this.onRunFinished?.(next);
    }
    if (prev && (prev.tasks !== next.tasks || prev.finishedAt !== next.finishedAt)) {
      this.onProgressSaved?.(prev, next);
    }
  }

  /**
   * このsessionIdがいずれかのrunの工程セッション（過去の実行回を含む）かOrchestratorセッション
   * （全世代）かどうか。リロード後の汎用復元から、入力を閉じるべきタブを外す判定に使う。
   */
  hasSessionRef(sessionId: string): boolean {
    return sessionId !== '' && this.list().some((run) => runHasSessionRef(run, sessionId));
  }

  /**
   * 終わっていない（実行中か中断中で、再開できる）runのセッションかどうか。リロード後に
   * 表示専用で預かるタブの判定に使う（Issue #1775）。終わったrunのタブは引き取り手が
   * 現れないため預からない。
   */
  hasUnfinishedRunSessionRef(sessionId: string): boolean {
    return (
      sessionId !== '' &&
      this.list().some((run) => run.finishedAt === undefined && runHasSessionRef(run, sessionId))
    );
  }
}

export function runHasSessionRef(run: TaskRun, sessionId: string): boolean {
  return (
    run.orchestratorSessionRefs.includes(sessionId) ||
    Object.values(run.tasks).some((task) =>
      Object.values(task.stages).some((stage) =>
        stage.attempts.some((a) => a.sessionRef === sessionId),
      ),
    )
  );
}
