import type { McUnitCost, McUnitCostUnit, McWorkUnit } from '../webview/missionControl/protocol';
import { TASK_STAGES, type TaskRun } from '../orchestrator/taskRunState';

/**
 * 完了1件あたりの使用量（Issue #2411）。完了したタスクの、再試行を含む全試行分の使用量を、
 * 完了したタスクの数で割る。未完了のタスクの使用量は割る数にも足し算にも入れず、別枠で出す。
 *
 * - 論理タスクはIssue番号で数える。同じIssue番号の記録が複数あれば1件にまとめ、増えた分は再試行に足す
 * - 使用量は作業単位（`aggregateWorkUnits`）のIssue番号ごとの合計。Claude Codeは費用（USD）、
 *   Codexはトークンで、単位ごとに別に出す（混ぜない）。取れない分（Antigravityなど）はゼロにせず「欠測」
 * - 期間の境界は完了時刻で判定する
 * - 完了0件、使用量の欠測がある場合は、その単位の平均を出さず理由を返す
 *
 * vscodeに依らない。
 */

/** 論理タスク1件。 */
export interface UnitCostTask {
  /** Issue番号。無ければ使用量を引けない（欠測になる）。 */
  issue: number | undefined;
  /** 識別子（Issue番号が無いときのまとめ方）。 */
  key: string;
  taskType: string;
  /** 完了時刻（ms）。未完了なら`undefined`。 */
  completedAt: number | undefined;
  /** 再試行の回数。 */
  retries: number;
}

export interface UnitCostUsage {
  costUsd?: number | undefined;
  tokens?: number | undefined;
}

/** runのタスクを論理タスクへ変換する。完了は「マージ・後片付け」工程の完了。 */
export function unitCostTasks(run: TaskRun): UnitCostTask[] {
  const result: UnitCostTask[] = [];
  for (const task of Object.values(run.tasks)) {
    let retries = 0;
    for (const stage of TASK_STAGES) {
      retries += Math.max((task.stages[stage]?.attempts.length ?? 0) - 1, 0);
    }
    const final = task.stages.mergeCleanup;
    const at = final?.status === 'done' ? Date.parse(final.completedAt ?? '') : Number.NaN;
    result.push({
      issue: task.issueNumber ?? task.existingIssueNumber,
      key: `${run.runId}:${task.taskId}`,
      taskType: 'task',
      completedAt: Number.isFinite(at) ? at : undefined,
      retries,
    });
  }
  return result;
}

/** 同じIssue番号のタスクを1件にする。完了は最後の完了時刻、増えた記録は再試行に数える。 */
function mergeByIssue(tasks: readonly UnitCostTask[]): UnitCostTask[] {
  const byKey = new Map<string, UnitCostTask>();
  for (const task of tasks) {
    const id = task.issue === undefined ? task.key : `issue:${String(task.issue)}`;
    const prev = byKey.get(id);
    if (prev === undefined) {
      byKey.set(id, task);
      continue;
    }
    byKey.set(id, {
      ...prev,
      completedAt:
        prev.completedAt === undefined || task.completedAt === undefined
          ? (prev.completedAt ?? task.completedAt)
          : Math.max(prev.completedAt, task.completedAt),
      retries: prev.retries + task.retries + 1,
    });
  }
  return [...byKey.values()];
}

export interface UnitCostInput {
  tasks: readonly UnitCostTask[];
  /** Issue番号ごとの使用量（全期間）。 */
  usageByIssue: ReadonlyMap<number, UnitCostUsage>;
  /** 期間（完了時刻で判定）。無ければ制限なし。 */
  from?: number | undefined;
  to?: number | undefined;
  /** 作業の種類。無ければ全部。 */
  taskType?: string | undefined;
}

function usageOf(usage: UnitCostUsage | undefined, unit: McUnitCostUnit): number | undefined {
  return unit === 'usd' ? usage?.costUsd : usage?.tokens;
}

function hasAnyUsage(usage: UnitCostUsage | undefined): boolean {
  return usage?.costUsd !== undefined || usage?.tokens !== undefined;
}

/** `unitCost(period, taskType) → completed, retries, tokensPerTask, costPerTask, missing` */
export function unitCost(input: UnitCostInput): McUnitCost {
  const tasks = mergeByIssue(
    input.tasks.filter((t) => input.taskType === undefined || t.taskType === input.taskType),
  );
  const inPeriod = (at: number): boolean =>
    (input.from === undefined || at >= input.from) && (input.to === undefined || at < input.to);
  const completed = tasks.filter((t) => t.completedAt !== undefined && inPeriod(t.completedAt));
  const unfinished = tasks.filter((t) => t.completedAt === undefined);
  const usage = (t: UnitCostTask): UnitCostUsage | undefined =>
    t.issue === undefined ? undefined : input.usageByIssue.get(t.issue);
  const retries = completed.reduce((sum, t) => sum + t.retries, 0);
  const missing = completed.filter((t) => !hasAnyUsage(usage(t))).length;

  const unitResult = (unit: McUnitCostUnit): McUnitCost['units'][number] => {
    const withUnit = completed.filter((t) => usageOf(usage(t), unit) !== undefined);
    const otherUnit = completed.length - withUnit.length - missing;
    const unfinishedTotal = unfinished.reduce((sum, t) => sum + (usageOf(usage(t), unit) ?? 0), 0);
    const base = { unit, unfinishedTotal, otherUnitTasks: otherUnit };
    if (completed.length === 0) {
      return { ...base, unavailable: 'noCompleted' };
    }
    if (missing > 0) {
      return { ...base, unavailable: 'missing' };
    }
    if (withUnit.length === 0) {
      return { ...base, unavailable: 'unitAbsent' };
    }
    const total = withUnit.reduce((sum, t) => sum + (usageOf(usage(t), unit) ?? 0), 0);
    return { ...base, perTask: total / withUnit.length, countedTasks: withUnit.length };
  };

  return {
    completed: completed.length,
    retries,
    unfinished: unfinished.length,
    missing,
    units: [unitResult('tokens'), unitResult('usd')],
  };
}

/** 作業単位からIssue番号ごとの使用量を作る。同じIssue番号は足す。 */
export function usageByIssue(units: readonly McWorkUnit[]): Map<number, UnitCostUsage> {
  const map = new Map<number, UnitCostUsage>();
  for (const unit of units) {
    if (unit.issue === undefined) continue;
    const prev = map.get(unit.issue);
    const add = (a: number | undefined, b: number | undefined): number | undefined =>
      a === undefined ? b : b === undefined ? a : a + b;
    map.set(unit.issue, {
      costUsd: add(prev?.costUsd, unit.costUsd),
      tokens: add(prev?.tokens, unit.tokens),
    });
  }
  return map;
}
