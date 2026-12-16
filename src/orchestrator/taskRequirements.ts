import type { OrchestratedTask, TaskRun } from './taskRunState';

export interface RequirementRef {
  requirementId: string;
  specRevision: number;
}

export interface Requirement extends RequirementRef {
  text: string;
}

export interface RequirementResult extends RequirementRef {
  result: 'passed' | 'failed' | 'unsupported' | 'unverified';
  evidence: string;
}

export interface RequirementReport {
  /** 報告時にホストが観測したブランチの先端。 */
  changeRef: string;
  pullRequestNumber: number;
  results: readonly RequirementResult[];
}

export function sameRequirement(a: RequirementRef, b: RequirementRef): boolean {
  return a.requirementId === b.requirementId && a.specRevision === b.specRevision;
}

// 別タスクに同じ文があるだけでは共有しない。明示したキーだけをrun内で共有する。
function sharedId(text: string): string | undefined {
  return /^\[REQ:([A-Za-z0-9_-]{1,32})\] \S/u.exec(text)?.[1];
}

export function sharedRequirementProblem(
  tasks: readonly { acceptanceCriteria: readonly string[] }[],
): string | undefined {
  const definitions = new Map<string, string>();
  for (const task of tasks) {
    const seen = new Set<string>();
    for (const text of task.acceptanceCriteria) {
      const id = sharedId(text);
      if (id === undefined) continue;
      if (seen.has(id) || (definitions.has(id) && definitions.get(id) !== text)) {
        return `[REQ:${id}]は各タスクに1回だけ、同じ文言で指定する`;
      }
      seen.add(id);
      definitions.set(id, text);
    }
  }
  return undefined;
}

/** 旧runは工程全体の合否から要件別の結果を推定しない。 */
export function requirementsOf(task: OrchestratedTask): readonly Requirement[] {
  return (
    task.requirements ??
    task.acceptanceCriteria.map((text, i) => ({
      requirementId: `${task.taskId}-R${String(i + 1)}`,
      specRevision: 1,
      text,
    }))
  );
}

interface SharedRevision {
  row: Requirement;
  active: boolean;
}

/** 共有するIDの版は追加されたタスクでも既存タスクと揃える。 */
export function sharedRevisions(run: TaskRun): ReadonlyMap<string, SharedRevision> {
  const latest = new Map<string, SharedRevision>();
  for (const task of Object.values(run.tasks)) {
    const current = requirementsOf(task);
    for (const row of [...(task.requirementHistory ?? []), ...current]) {
      if (!row.requirementId.startsWith('REQ:')) continue;
      const prior = latest.get(row.requirementId);
      const active = current.includes(row);
      if (
        !prior ||
        prior.row.specRevision < row.specRevision ||
        (active && sameRequirement(prior.row, row))
      ) {
        latest.set(row.requirementId, { row, active });
      }
    }
  }
  return latest;
}

/** 先に完全一致を一対一で確保し、残りだけを改訂する。削除した番号は再利用しない。 */
export function versionRequirements(
  task: OrchestratedTask,
  previous: OrchestratedTask | undefined,
  latest: ReadonlyMap<string, SharedRevision>,
): OrchestratedTask {
  const old = previous ? requirementsOf(previous) : [];
  const history = previous?.requirementHistory ?? [];
  const free = new Set(old);
  const rows = task.acceptanceCriteria.map((text) => {
    const match = [...free].find((r) => r.text === text);
    if (match) free.delete(match);
    return match;
  });
  const retired = [...free];
  const edits = retired.filter((r) => r.requirementId.startsWith(task.taskId + '-R'));
  let next = history.length + old.length;
  const requirements = task.acceptanceCriteria.map((text, i): Requirement => {
    const match = rows[i];
    if (match) return match;
    const key = sharedId(text);
    if (key !== undefined) {
      const requirementId = 'REQ:' + key;
      const prior = latest.get(requirementId);
      if (prior?.active && prior.row.text === text) return prior.row;
      return { requirementId, specRevision: (prior?.row.specRevision ?? 0) + 1, text };
    }
    const prior = edits.shift();
    return {
      requirementId: prior?.requirementId ?? `${task.taskId}-R${String(++next)}`,
      specRevision: (prior?.specRevision ?? 0) + 1,
      text,
    };
  });
  // 他タスクで現役の版に復帰した場合、その版の結果は現行にだけ載せる。
  const requirementHistory = [...history, ...retired].filter(
    (row) => !requirements.some((current) => sameRequirement(current, row)),
  );
  return { ...task, requirements, requirementHistory };
}
