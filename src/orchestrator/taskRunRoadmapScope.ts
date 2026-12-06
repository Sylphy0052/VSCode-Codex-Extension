import { parseGoalInput } from './taskRunGoal';
import { resolveTaskPlan, type PlanTaskInput } from './taskRunPlan';
import type { StartConditionCheck } from './taskRunStartCondition';
import {
  hasStarted,
  listTasks,
  setTaskRunScope,
  type TaskRun,
  type TaskRunGoal,
} from './taskRunState';
import { sanitizeInlineText } from './untrustedText';

export interface RoadmapScopeProposal {
  id: string;
  goal: TaskRunGoal;
  deferredReason: string;
  tasks: readonly PlanTaskInput[];
}

export interface RoadmapScopeSelection {
  limit?: readonly number[];
  proposal?: RoadmapScopeProposal;
  problem?: string;
}

export function parseRoadmapScope(raw: unknown) {
  const value = raw as { roadmapScope?: Record<string, unknown> } | null;
  const goal = parseGoalInput(value?.roadmapScope, 'orchestrator');
  const reason = value?.roadmapScope?.deferredReason;
  if (!goal.ok || goal.value === undefined || typeof reason !== 'string' || reason.length > 2000) {
    return {
      ok: false as const,
      message:
        'roadmapScopeに成果（objective）、合否条件（completionCriteria）、主な見送り理由（deferredReason）を書いてください',
    };
  }
  const deferredReason = sanitizeInlineText(reason, 2000);
  return deferredReason === ''
    ? { ok: false as const, message: 'roadmapScope.deferredReasonに見送り理由を書いてください' }
    : { ok: true as const, goal: goal.value, deferredReason };
}

export function resolveRoadmapScope(run: TaskRun, tasks: readonly PlanTaskInput[]) {
  const roadmap = run.roadmap!;
  if (roadmap.snapshot.planErrors !== undefined) {
    return {
      ok: false as const,
      message: `ロードマップの計画区画を直してください（${roadmap.snapshot.planErrors}）`,
    };
  }
  const children = new Map(roadmap.snapshot.children.map((child) => [child.issueNumber, child]));
  const keys = new Map<number, string>();
  for (const task of tasks) {
    if (task.optimization !== undefined) {
      return {
        ok: false as const,
        message: '初回の範囲承認後、最適化の仕様はコマンドを表示する計画承認で追加してください',
      };
    }
    const n = task.existingIssueNumber;
    if (n === undefined || !children.has(n) || children.get(n)?.completed === true) {
      return {
        ok: false as const,
        message: `${n === undefined ? task.id : `#${n}`}は未完了の子Issueを指定してください`,
      };
    }
    if (roadmap.selection?.limit?.includes(n) === false) {
      return { ok: false as const, message: `#${n}は起動時のissueNumbersの範囲外です` };
    }
    if (keys.has(n)) {
      return { ok: false as const, message: `#${n}が対象に重複しています` };
    }
    keys.set(n, task.id);
  }
  const scope = [...keys.keys()];
  const scoped = setTaskRunScope(run, scope);
  // 範囲外の未完了依存は既存の範囲検証に渡す。範囲内の必須依存はモデルの提案に補う。
  const dependencies = new Map(
    roadmap.snapshot.plan?.map((node) => [node.issueNumber, node.dependsOn]),
  );
  return resolveTaskPlan(
    scoped,
    tasks.map((task) => ({
      ...task,
      dependsOn: [
        ...new Set([
          ...task.dependsOn,
          ...(dependencies.get(task.existingIssueNumber!) ?? []).flatMap((n) => {
            const key = keys.get(n);
            return key === undefined ? [] : [key];
          }),
        ]),
      ],
    })),
  );
}

export function roadmapStartConditionProblem(
  checks: ReadonlyMap<number, StartConditionCheck>,
): string | undefined {
  const problems = [...checks].flatMap(([n, check]) => {
    const details = [
      ...check.conditions.map((condition) => `着手条件待ち（${condition}）`),
      ...check.unreadable.map((source) => `${source}を確認できません`),
    ];
    return details.length === 0 ? [] : [`#${n} ${details.join('、')}`];
  });
  return problems.length === 0
    ? undefined
    : `${problems.join('。')}。着手条件を確認するか、対象を選び直してください。`;
}

/** 承認済みのIssueとタスクの対応を保つ。工程の履歴は既存の計画検証で保護する。 */
export function checkApprovedRoadmapTasks(
  run: TaskRun,
  tasks: readonly PlanTaskInput[],
): string | undefined {
  if (run.roadmap?.selection === undefined || run.roadmap.scope === undefined) {
    return undefined;
  }
  const existing = new Map(listTasks(run).map((task) => [task.taskId, task]));
  const proposed = new Set(tasks.map((task) => task.id));
  if (
    tasks.every((draft) => {
      const task = existing.get(draft.id);
      return (
        task !== undefined &&
        task.existingIssueNumber === draft.existingIssueNumber &&
        task.dependsOn.every((id) => draft.dependsOn.includes(id))
      );
    }) &&
    [...existing.values()].every((task) => hasStarted(task) || proposed.has(task.taskId))
  ) {
    return undefined;
  }
  return '承認済みのIssueと依存を維持してください。後続候補は別のrunで提案してください。';
}
