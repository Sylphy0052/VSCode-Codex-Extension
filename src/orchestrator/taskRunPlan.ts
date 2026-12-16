import { sharedRequirementProblem } from './taskRequirements';
import { parseOptimizationSpec, type OptimizationSpec } from './optimizeSpec';
import { stripControlCharsPreservingNewlines } from './sanitize';
import { FINISHED_RUN_REFUSAL, type FinishedRunReplan } from './taskRunEndReview';
import {
  allocateTaskIds,
  getTask,
  hasStarted,
  isTaskDone,
  isTaskOutOfScope,
  isValidTaskId,
  listTasks,
  type TaskDraft,
  type TaskRun,
} from './taskRunState';
import { findCycleGroups } from './workflow';

/**
 * オーケストレータモード（Issue #1505）の計画の提案（`propose_plan`）の検証。
 *
 * Orchestratorは新しいタスクを仮のキーで書き、Controllerがここで`taskId`を採番して置き換える。
 * 既存のタスクは`taskId`（`T<n>`）で指す。形式、重複、存在しない依存先、循環をここで
 * 拒否し、理由をOrchestratorへ返す。状態へ置くのは`proposeTaskPlan`。
 */

// タスク数には上限を置かない（以前の30件の上限は廃止した）。依存先の数も、重複を拒否し
// 計画内のキーだけを許すため、計画のタスク数で自然に抑えられる
export const MAX_PLAN_TITLE_LENGTH = 200;
export const MAX_PLAN_SUMMARY_LENGTH = 2000;
export const MAX_PLAN_CRITERIA = 20;
export const MAX_PLAN_CRITERION_LENGTH = 500;

/** 計画の中でタスクを指すキー。既存のタスクは`T<n>`、新しいタスクは任意の仮キー。 */
const PLAN_KEY = /^[A-Za-z0-9_-]{1,32}$/;
const CONTROLLER_TASK_ID = /^T[0-9]+$/;

/** `propose_plan`の1タスク。文字列は制御文字を落とし済み。 */
export interface PlanTaskInput {
  id: string;
  title: string;
  summary: string;
  acceptanceCriteria: readonly string[];
  dependsOn: readonly string[];
  existingIssueNumber: number | undefined;
  /**
   * 旧runがロードマップから取り込んだ完了済みの子Issue（Issue #1623）。計画の出し直しで
   * Controllerが引き継ぐ（`propose_plan`の引数からは読まない）。
   */
  completedInRoadmap?: true;
  /**
   * runの範囲外の子Issue（始めない。Issue #2221）。Controllerがロードマップから引き継ぎ、
   * 範囲外の既存Issueを足す提案の拒否から除く。状態には持たず、タスクが範囲外かはrunの範囲から
   * 求める（`isTaskOutOfScope`）。
   */
  outOfScope?: true;
  /** 最適化の仕様（Issue #2106）。検証済み。承認は人だけが行う。 */
  optimization?: OptimizationSpec;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

function fail<T>(message: string): Parsed<T> {
  return { ok: false, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readText(
  value: unknown,
  field: string,
  maxLength: number,
  options: { required: boolean; singleLine: boolean },
): Parsed<string> {
  if (value === undefined && !options.required) {
    return { ok: true, value: '' };
  }
  if (typeof value !== 'string') {
    return fail(`${field}は文字列で指定する`);
  }
  const stripped = stripControlCharsPreservingNewlines(value);
  const cleaned = (options.singleLine ? stripped.replace(/\s+/gu, ' ') : stripped).trim();
  if (options.required && cleaned === '') {
    return fail(`${field}が空`);
  }
  if ([...cleaned].length > maxLength) {
    return fail(`${field}は${String(maxLength)}文字以内にする`);
  }
  return { ok: true, value: cleaned };
}

function parseTask(raw: unknown, index: number): Parsed<PlanTaskInput> {
  const at = `tasks[${String(index)}]`;
  if (!isRecord(raw)) {
    return fail(`${at}はオブジェクトで指定する`);
  }
  const id = raw.id;
  if (typeof id !== 'string' || !PLAN_KEY.test(id)) {
    return fail(`${at}.idは英数字・_・-の1〜32文字で指定する`);
  }
  const title = readText(raw.title, `${at}.title`, MAX_PLAN_TITLE_LENGTH, {
    required: true,
    singleLine: true,
  });
  if (!title.ok) {
    return title;
  }
  const summary = readText(raw.summary, `${at}.summary`, MAX_PLAN_SUMMARY_LENGTH, {
    required: true,
    singleLine: false,
  });
  if (!summary.ok) {
    return summary;
  }
  const criteriaRaw = raw.acceptanceCriteria;
  if (
    !Array.isArray(criteriaRaw) ||
    criteriaRaw.length === 0 ||
    criteriaRaw.length > MAX_PLAN_CRITERIA
  ) {
    return fail(`${at}.acceptanceCriteriaは1〜${String(MAX_PLAN_CRITERIA)}件の配列で指定する`);
  }
  const acceptanceCriteria: string[] = [];
  for (const [i, item] of criteriaRaw.entries()) {
    const criterion = readText(
      item,
      `${at}.acceptanceCriteria[${String(i)}]`,
      MAX_PLAN_CRITERION_LENGTH,
      { required: true, singleLine: true },
    );
    if (!criterion.ok) {
      return criterion;
    }
    acceptanceCriteria.push(criterion.value);
  }
  const depsRaw = raw.dependsOn ?? [];
  if (!Array.isArray(depsRaw) || depsRaw.some((d) => typeof d !== 'string' || !PLAN_KEY.test(d))) {
    return fail(`${at}.dependsOnは計画内のidの配列で指定する`);
  }
  const dependsOn = depsRaw as string[];
  if (new Set(dependsOn).size !== dependsOn.length) {
    return fail(`${at}.dependsOnに同じidが重複している`);
  }
  if (dependsOn.includes(id)) {
    return fail(`${at}（${id}）が自分自身に依存している`);
  }
  const issue = raw.existingIssueNumber;
  if (
    issue !== undefined &&
    (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue < 1)
  ) {
    return fail(`${at}.existingIssueNumberは1以上の整数で指定する`);
  }
  let optimization: OptimizationSpec | undefined;
  if (raw.optimization !== undefined) {
    const spec = parseOptimizationSpec(raw.optimization, `${at}.optimization`);
    if (!spec.ok) {
      return spec;
    }
    optimization = spec.value;
  }
  return {
    ok: true,
    value: {
      id,
      title: title.value,
      summary: summary.value,
      acceptanceCriteria,
      dependsOn,
      existingIssueNumber: issue,
      ...(optimization === undefined ? {} : { optimization }),
    },
  };
}

/** `propose_plan`の引数の形式を検証する。長さ・件数の超過は切り詰めずに拒否し、書き直させる。 */
export function parsePlanArgs(raw: unknown): Parsed<PlanTaskInput[]> {
  const tasksRaw = isRecord(raw) ? raw.tasks : undefined;
  if (!Array.isArray(tasksRaw) || tasksRaw.length === 0) {
    return fail('tasksは1件以上の配列で指定する');
  }
  const tasks: PlanTaskInput[] = [];
  for (const [i, item] of tasksRaw.entries()) {
    const parsed = parseTask(item, i);
    if (!parsed.ok) {
      return parsed;
    }
    tasks.push(parsed.value);
  }
  return { ok: true, value: tasks };
}

export interface ResolvedTaskPlan {
  /** 新しいタスクの`taskId`を採番したrun。`proposeTaskPlan`へ渡す。 */
  run: TaskRun;
  drafts: TaskDraft[];
  /** 仮キーから採番した`taskId`への対応。既存のタスクは含めない。 */
  assigned: ReadonlyMap<string, string>;
}

/**
 * 計画をrunと突き合わせて検証し、仮キーを`taskId`へ置き換える。
 *
 * - `T<n>`の形のキーは既存のタスクだけを指せる（Controllerが採番する番号を名乗らせない）
 * - 依存先は計画内のキーだけ。循環は循環するキーの組を挙げて拒否する
 * - 着手済みのタスクとロードマップで完了済みのタスクは、提案が省いても現在の内容のまま計画に残す
 *   （`withCarriedTasks`。Issue #1623・#2027）。承認前の計画変更でworktree・PRを持つタスクを
 *   消させない（Issue #1679）。内容を変えるときだけ`taskId`付きで送らせる
 * - 着手済みのタスクの既存のIssue番号は変えられない（Issue #1679）
 * - 未着手のタスクは、省くと計画から外れる。新しいタスクの追加は通す
 * - 既存のIssue番号は計画内で重複させない
 * - ロードマップで完了済みのIssueは、新しいタスクに割り当てない
 * - runに範囲があるときは、範囲外の既存Issueを新しく足せない（Issue #2221）。範囲外のタスクは
 *   省いても計画に残し、未着手の範囲内のタスクから、計画区画にある範囲外の終わっていない依存先への
 *   依存を外させない（依存先を待たずに始まるため）
 * - 終わったrunは、終了レビューからの再計画（`finishedRunReplan`が`ok`。Issue #2194）のときだけ受け付け、
 *   新しいタスクを1件以上求める（足すタスクが無いと、承認した途端に終わり直して再開の回数だけ減る）
 */
export function resolveTaskPlan(
  run: TaskRun,
  proposed: readonly PlanTaskInput[],
  finishedRunReplan?: FinishedRunReplan,
): Parsed<ResolvedTaskPlan> {
  if (run.finishedAt !== undefined) {
    if (finishedRunReplan?.ok !== true) {
      return fail(finishedRunReplan?.reason ?? FINISHED_RUN_REFUSAL);
    }
    if (!proposed.some((t) => getTask(run, t.id) === undefined)) {
      return fail(
        '終わったrunの再計画には、新しいタスクを1件以上入れる（既存のタスクだけの計画では再開しない）',
      );
    }
  }
  const tasks = withCarriedTasks(run, proposed);
  const problem = sharedRequirementProblem(tasks);
  if (problem !== undefined) return fail(problem);
  const keys = new Set(tasks.map((t) => t.id));
  if (keys.size !== tasks.length) {
    return fail('idが重複している');
  }
  const startedProblem = findStartedTaskChange(run, tasks);
  if (startedProblem !== undefined) {
    return fail(startedProblem);
  }
  for (const task of tasks) {
    if (CONTROLLER_TASK_ID.test(task.id) && getTask(run, task.id) === undefined) {
      return fail(
        `${task.id}は既存のタスクではない。T<数字>の形は既存のタスクにだけ使い、新しいタスクには別の仮キー（例: new1）を付ける`,
      );
    }
    const unknown = task.dependsOn.find((dep) => !keys.has(dep));
    if (unknown !== undefined) {
      return fail(`${task.id}の依存先${unknown}が計画に無い`);
    }
  }
  const cycles = findCycleGroups(tasks.map((t) => ({ id: t.id, dependsOn: t.dependsOn })));
  if (cycles.length > 0) {
    return fail(`依存が循環している: ${cycles.map((group) => group.join(' → ')).join(' / ')}`);
  }
  const issueOwner = new Map<number, string>();
  const completedRoadmapIssues = new Set(
    run.roadmap?.snapshot.children
      .filter((child) => child.completed)
      .map((child) => child.issueNumber),
  );
  for (const task of tasks) {
    if (task.existingIssueNumber === undefined) {
      continue;
    }
    const other = issueOwner.get(task.existingIssueNumber);
    if (other !== undefined) {
      return fail(
        `既存のIssue #${String(task.existingIssueNumber)}が${other}と${task.id}で重複している`,
      );
    }
    issueOwner.set(task.existingIssueNumber, task.id);
    if (
      completedRoadmapIssues.has(task.existingIssueNumber) &&
      getTask(run, task.id)?.existingIssueNumber !== task.existingIssueNumber
    ) {
      return fail(
        `ロードマップで完了済みのIssue #${String(task.existingIssueNumber)}は計画に足せない`,
      );
    }
  }
  const outside = findAddedOutOfScopeIssues(run, tasks);
  if (outside.length > 0) {
    return fail(
      `runの範囲外の既存のIssueは計画に足せない: ${outside.map((n) => `#${String(n)}`).join(', ')}` +
        `（範囲: ${(run.roadmap?.scope ?? []).map((n) => `#${String(n)}`).join(', ')}）`,
    );
  }
  const droppedBlocker = findDroppedOutOfScopeDependency(run, tasks);
  if (droppedBlocker !== undefined) {
    return fail(droppedBlocker);
  }
  const fresh = tasks.filter((t) => getTask(run, t.id) === undefined);
  const allocated = allocateTaskIds(run, fresh.length);
  const assigned = new Map(fresh.map((t, i) => [t.id, allocated.taskIds[i] ?? '']));
  const toTaskId = (key: string): string => assigned.get(key) ?? key;
  const drafts = tasks.map((t): TaskDraft => ({
    taskId: toTaskId(t.id),
    title: t.title,
    summary: t.summary,
    acceptanceCriteria: t.acceptanceCriteria,
    dependsOn: t.dependsOn.map(toTaskId),
    existingIssueNumber: t.existingIssueNumber,
    ...(t.completedInRoadmap === true ? { completedInRoadmap: true } : {}),
    ...(t.optimization === undefined ? {} : { optimization: t.optimization }),
  }));
  if (drafts.some((d) => !isValidTaskId(d.taskId))) {
    return fail('taskIdを採番できなかった');
  }
  return { ok: true, value: { run: allocated.run, drafts, assigned } };
}

/**
 * runの範囲外の既存のIssueのうち、提案で新しく足されるもの（Issue #2221）。計画にあるタスクの
 * Issueと、ロードマップからの初期計画が範囲外として置くものは除く。
 */
function findAddedOutOfScopeIssues(run: TaskRun, tasks: readonly PlanTaskInput[]): number[] {
  const scope = run.roadmap?.scope;
  if (scope === undefined) {
    return [];
  }
  const allowed = new Set([
    ...scope,
    ...listTasks(run).flatMap((t) => [t.existingIssueNumber, t.issueNumber]),
  ]);
  return tasks
    .filter((t) => t.outOfScope !== true && t.completedInRoadmap !== true)
    .map((t) => t.existingIssueNumber)
    .filter((n): n is number => n !== undefined && !allowed.has(n));
}

/**
 * 未着手の範囲内のタスクが、計画区画にある範囲外の終わっていない依存先への依存を外していれば、
 * 拒否の理由を返す（Issue #2221）。範囲外の子は計画に足せないため、依存を外すと終わっていない
 * 依存先を待たずに始まる。完了の判定は、ロードマップの`- [x]`・closeと、run内のタスクの完了で見る。
 */
function findDroppedOutOfScopeDependency(
  run: TaskRun,
  tasks: readonly PlanTaskInput[],
): string | undefined {
  const scope = run.roadmap?.scope;
  const plan = run.roadmap?.snapshot.plan;
  if (scope === undefined || plan === undefined) {
    return undefined;
  }
  const finished = new Set([
    ...(run.roadmap?.snapshot.children ?? []).filter((c) => c.completed).map((c) => c.issueNumber),
    ...listTasks(run)
      .filter(isTaskDone)
      .map((t) => t.existingIssueNumber),
  ]);
  const issueByKey = new Map(tasks.map((t) => [t.id, t.existingIssueNumber]));
  const dependsByIssue = new Map(plan.map((p) => [p.issueNumber, p.dependsOn]));
  for (const task of tasks) {
    const issueNumber = task.existingIssueNumber;
    const existing = getTask(run, task.id);
    if (
      issueNumber === undefined ||
      !scope.includes(issueNumber) ||
      task.completedInRoadmap === true ||
      (existing !== undefined && hasStarted(existing))
    ) {
      continue;
    }
    const linked = new Set(task.dependsOn.map((key) => issueByKey.get(key)));
    const missing = (dependsByIssue.get(issueNumber) ?? []).filter(
      (dep) => !scope.includes(dep) && !finished.has(dep) && !linked.has(dep),
    );
    if (missing.length > 0) {
      const list = missing.map((n) => `#${String(n)}`).join(', ');
      if (run.roadmap?.selection !== undefined) {
        const limit = run.roadmap.selection.limit;
        const outsideLimit = missing.filter((n) => limit?.includes(n) === false);
        const next =
          listTasks(run).length > 0
            ? '後続のIssueは新しいrunで計画してください。'
            : outsideLimit.length > 0
              ? '依存が上限外です。上限内で別の成果を選ぶか、上限を広げた新しいrunを計画してください。'
              : `${list}も今回の対象に含めて提案し直してください。`;
        return `#${String(issueNumber)}は範囲外の${list}に依存し、${list}は未完了です。${next}`;
      }
      return (
        `#${String(issueNumber)}はロードマップの計画区画で範囲外の${list}に依存し、${list}は終わっていない。` +
        `依存を外すと待たずに始まるため、計画に${list}のタスクを残して依存を付ける。` +
        `${list}がこのrunの計画に無ければ範囲外のため足せない。その場合は、範囲を広げる（チャットで` +
        `start_roadmap_orchestratorを同じロードマップと広げたissueNumbersで呼び直すよう人に頼む）か、` +
        `${list}を終えてからrunを作り直す`
      );
    }
  }
  return undefined;
}

/**
 * 着手済みのタスクの既存のIssue番号を変える提案を見つけ、拒否の理由を返す（Issue #1679）。
 * Issue番号の変更は同じ`taskId`のままタスクを作り直すため、削除と同じ扱いにする。省いた着手済みの
 * タスクは`withCarriedTasks`が戻すので、ここで外される場合は扱わない。
 */
function findStartedTaskChange(
  run: TaskRun,
  proposed: readonly PlanTaskInput[],
): string | undefined {
  const byKey = new Map(proposed.map((t) => [t.id, t]));
  for (const task of listTasks(run)) {
    if (!hasStarted(task)) {
      continue;
    }
    const next = byKey.get(task.taskId);
    if (next !== undefined && next.existingIssueNumber !== task.existingIssueNumber) {
      return `${task.taskId}は着手済みのため既存のIssue番号を変えられない`;
    }
  }
  return undefined;
}

/**
 * 提案が省いた、計画から外せないタスクを現在の内容のまま戻す。Orchestratorに毎回送り直させず、
 * 新しいタスクの`dependsOn`から`taskId`で指せるようにするため。対象は次の3つ。
 *
 * - ロードマップで完了済みの子Issueのタスク（Issue #1623）。依存は持たせない（完了済みのため
 *   着手の判断に使わない）
 * - 着手済みのタスク（Issue #2027）。依存は現在の値を保ち、今回の提案で外れたタスクへの依存だけ
 *   落とす（外したのはOrchestratorの判断で、送り直しを求めるより着手を止めないほうを採る）
 * - runの範囲外のタスク（Issue #2221）。外すと範囲外のため足し直せず、範囲内のタスクの依存先が
 *   消えて、終わっていない依存先を待たずに始まってしまう
 *
 * 戻す位置は現在の`taskOrder`での位置に合わせる。`taskOrder`は着手順に効くため、出し直しで
 * 着手済みタスクの次工程の順番を変えない。
 */
function withCarriedTasks(
  run: TaskRun,
  proposed: readonly PlanTaskInput[],
): readonly PlanTaskInput[] {
  const proposedKeys = new Set(proposed.map((t) => t.id));
  const carriedTasks = listTasks(run).filter(
    (t) =>
      (t.completedInRoadmap === true || hasStarted(t) || isTaskOutOfScope(run, t)) &&
      !proposedKeys.has(t.taskId),
  );
  if (carriedTasks.length === 0) {
    return proposed;
  }
  const keys = new Set([...proposedKeys, ...carriedTasks.map((t) => t.taskId)]);
  const carried = carriedTasks.map((t): PlanTaskInput => {
    const isCompleted = t.completedInRoadmap === true;
    return {
      id: t.taskId,
      title: t.title,
      summary: t.summary,
      acceptanceCriteria: t.acceptanceCriteria,
      dependsOn: isCompleted ? [] : t.dependsOn.filter((dep) => keys.has(dep)),
      existingIssueNumber: t.existingIssueNumber,
      ...(isCompleted ? { completedInRoadmap: true } : {}),
      ...(isTaskOutOfScope(run, t) ? { outOfScope: true } : {}),
      ...(t.optimization === undefined ? {} : { optimization: t.optimization }),
    };
  });
  return mergeByCurrentOrder(run, proposed, carried);
}

/**
 * 戻すタスクを、現在の`taskOrder`で自分より後ろにある最初の既存タスクの直前へ差し込む。
 * 後ろに既存タスクが無ければ末尾へ置く。提案内の並びは変えない。
 */
function mergeByCurrentOrder(
  run: TaskRun,
  proposed: readonly PlanTaskInput[],
  carried: readonly PlanTaskInput[],
): PlanTaskInput[] {
  const position = new Map(run.taskOrder.map((taskId, i) => [taskId, i]));
  const result = [...proposed];
  for (const task of carried) {
    const own = position.get(task.id) ?? Number.POSITIVE_INFINITY;
    const at = result.findIndex((t) => (position.get(t.id) ?? -1) > own);
    if (at === -1) {
      result.push(task);
    } else {
      result.splice(at, 0, task);
    }
  }
  return result;
}
