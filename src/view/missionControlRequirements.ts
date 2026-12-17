import { createHash } from 'node:crypto';
import {
  requirementsOf,
  sameRequirement,
  type Requirement,
} from '../orchestrator/taskRequirements';
import {
  listTasksInScope,
  type OrchestratedTask,
  type StageAttempt,
  type StageStatus,
  type TaskRun,
} from '../orchestrator/taskRunState';
import { sanitizeForLog } from '../orchestrator/sanitize';
import type {
  McProvider,
  McRequirement,
  McRequirementCoverage,
  McRequirementLink,
  McRequirementTask,
} from '../webview/missionControl/protocol';

const RESULTS = {
  passed: '合格',
  failed: '不合格',
  unverified: '未確認',
  unsupported: '未対応',
} as const;

const STAGE_STATUS: Record<StageStatus, string> = {
  notStarted: '未着手',
  running: '実行中',
  halted: '停止',
  done: '完了',
  skipped: 'スキップ',
};

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function pullRequestUrl(task: OrchestratedTask): string | undefined {
  const pr = task.pullRequest;
  if (!pr || !Number.isSafeInteger(pr.number) || pr.number < 1) return undefined;
  try {
    const url = new URL(pr.url);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(
        url.pathname.endsWith('/pull/' + String(pr.number)) ||
        url.pathname.endsWith('/-/merge_requests/' + String(pr.number))
      )
    )
      return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function artifact(task: OrchestratedTask): McRequirementTask {
  const { implement, review } = task.stages;
  const latest =
    implement.status !== 'done'
      ? undefined
      : (review.status === 'done' ? review : implement).attempts.at(-1)?.requirementReport;
  return {
    taskId: task.taskId,
    title: sanitizeForLog(task.title, 200),
    design: sanitizeForLog(task.issueDraft?.body || task.summary || '', 2000),
    issueNumber: task.issueNumber,
    change: sanitizeForLog(task.stageSummaries?.implement ?? '', 2000),
    pullRequestUrl: pullRequestUrl(task),
    changeRef:
      latest?.pullRequestNumber === task.pullRequest?.number ? latest?.changeRef : undefined,
  };
}

/** 結果の出典は報告を保存した実行回。実装からレビューまでの間に先端が変われば古い結果は参考のみ。 */
export function linkRequirement(
  row: Requirement,
  task: OrchestratedTask,
  target: McRequirementTask,
  engine: McProvider,
): { coverage: McRequirementLink; missing: boolean } {
  const records: McRequirementLink['records'] = [];
  let status: McRequirementLink['status'] = row.specRevision > 1 ? '再確認が必要' : '未確認';
  let decided: StageAttempt | undefined;
  for (const stage of ['implement', 'review'] as const) {
    const state = task.stages[stage];
    for (const attempt of state.attempts) {
      const report = attempt.requirementReport;
      const result = report?.results?.find((r) => sameRequirement(r, row));
      if (!report || !result) continue;
      const evidence = sanitizeForLog(result.evidence ?? '', 1000).trim();
      const label = RESULTS[result.result] ?? '参照切れ';
      records.push({
        stage,
        attemptId: attempt.attemptId,
        changeRef: report.changeRef,
        pullRequestNumber: report.pullRequestNumber,
        result: label,
        evidence,
      });
      if (state.attempts.at(-1) !== attempt || state.status !== 'done') {
        if (status === '未確認') status = '再確認が必要';
        continue;
      }
      decided = attempt;
      if (report.changeRef !== target.changeRef) {
        status = '再確認が必要';
      } else if (
        !target.pullRequestUrl ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(report.changeRef) ||
        !evidence ||
        !attempt.endedAt ||
        !attempt.attemptId ||
        !attempt.requirementRefs?.some((ref) => sameRequirement(ref, row)) ||
        task.pullRequest?.number !== report.pullRequestNumber ||
        !target.design.trim() ||
        task.closedWithoutMerge
      ) {
        status = '参照切れ';
      } else {
        status = label;
      }
    }
  }
  const settled = status === '合格' || status === '不合格';
  const inputDigest = digest(
    JSON.stringify({
      title: task.title,
      summary: task.summary,
      acceptanceCriteria: task.acceptanceCriteria,
    }),
  );
  return {
    coverage: {
      taskId: task.taskId,
      status,
      records,
      inputDigest,
      engine,
      ...(settled && decided
        ? {
            decidedAttemptId: decided.attemptId,
            model: decided.decision.model,
            effort: decided.decision.effort,
          }
        : {}),
    },
    missing: status !== '合格',
  };
}

export function buildRequirementCoverage(run: TaskRun): McRequirementCoverage {
  const tasks: McRequirementTask[] = [];
  const missing = new Set<string>();
  const current = new Map<string, McRequirement>();
  const history = new Map<string, McRequirement>();
  for (const task of listTasksInScope(run)) {
    if (task.completedInRoadmap) continue;
    const target = artifact(task);
    // 終了済みrunには操作用のタスク行がないため、保存済みの工程だけを参照する。
    if (run.finishedAt !== undefined) {
      const { implement } = task.stages;
      target.implementationHistory = {
        status: STAGE_STATUS[implement.status],
        attemptIds: implement.attempts.map((attempt) => attempt.attemptId),
      };
    }
    tasks.push(target);
    const add = (index: Map<string, McRequirement>, row: Requirement): void => {
      const key = row.requirementId + '@' + String(row.specRevision);
      const item: McRequirement = index.get(key) ?? {
        ...row,
        text: sanitizeForLog(row.text, 500),
        criterionDigest: digest(row.text),
        links: [],
      };
      const link = linkRequirement(row, task, target, run.engine);
      item.links.push(link.coverage);
      if (index === current && link.missing) missing.add(row.requirementId);
      index.set(key, item);
    };
    for (const row of requirementsOf(task)) add(current, row);
    for (const row of task.requirementHistory ?? []) add(history, row);
  }
  return {
    coverage: [...current.values()],
    missing: [...missing],
    history: [...history.values()],
    tasks,
  };
}
