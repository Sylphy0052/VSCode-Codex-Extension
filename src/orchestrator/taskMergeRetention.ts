import { currentStage, getTask, type OrchestratedTask, type TaskRun } from './taskRunState';

export interface MergeRetentionApproval {
  runId: string;
  taskId: string;
  pullRequestNumber: number;
  pullRequestUrl: string;
  choice: 'retain';
  by: 'user';
  at: string;
}

export const RETAIN_MERGE_LABEL = 'ブランチとworktreeを保持する';
export const RETENTION_APPROVAL_REQUIRED =
  'Kanbanで対象PRのブランチとworktreeの保持を承認してください';

// #2299: 旧版での完了保留から復旧する対象。承認の根拠には使わない。
const ORIGINAL_RUN_ID = 'a0b28bc0-40c0-47c7-bc3a-a40d522e9814';
const FIX_RUN_ID = '115cce85-9833-4123-8a31-023bd6441a64';
type RecoveryTarget = { issue: number; pr: number; branch: string };
const ORIGINAL_TASKS: Readonly<Record<string, RecoveryTarget>> = {
  T2: { issue: 2288, pr: 2297, branch: 'feature/2288/t2-a0b28bc0' },
  T3: { issue: 2289, pr: 2298, branch: 'feature/2289/t3-a0b28bc0' },
  T4: { issue: 2290, pr: 2296, branch: 'feature/2290/t4-a0b28bc0' },
};

function recoveryTarget(runId: string, taskId: string): RecoveryTarget | undefined {
  if (runId === FIX_RUN_ID && taskId === 'T1') {
    return { issue: 2299, pr: 2300, branch: 'feature/2299/t1-115cce85' };
  }
  return runId === ORIGINAL_RUN_ID && Object.hasOwn(ORIGINAL_TASKS, taskId)
    ? ORIGINAL_TASKS[taskId]
    : undefined;
}

function recoveryTargetMatches(runId: string, task: OrchestratedTask): boolean {
  const recovery = recoveryTarget(runId, task.taskId);
  const pr = task.pullRequest;
  return (
    recovery === undefined ||
    (task.issueNumber === recovery.issue &&
      task.branch === recovery.branch &&
      pr?.number === recovery.pr &&
      typeof pr.url === 'string' &&
      pr.url.toLowerCase() ===
        `https://github.com/sylphy0052/vscode-codex-extension/pull/${String(pr.number)}`)
  );
}

export function mergeRetention(
  runId: string,
  task: OrchestratedTask,
): 'retain' | 'awaitingApproval' | 'default' {
  const approval = task.mergeRetentionApproval;
  const pr = task.pullRequest;
  if (approval !== undefined) {
    return approval?.choice === 'retain' &&
      approval.by === 'user' &&
      typeof approval.at === 'string' &&
      Number.isFinite(Date.parse(approval.at)) &&
      approval.runId === runId &&
      approval.taskId === task.taskId &&
      pr !== undefined &&
      approval.pullRequestNumber === pr.number &&
      approval.pullRequestUrl === pr.url &&
      recoveryTargetMatches(runId, task)
      ? 'retain'
      : 'awaitingApproval';
  }
  // 旧質問の回答は対象PRを記録していない。対象を表示するKanbanの承認で補う。
  return recoveryTarget(runId, task.taskId) === undefined ? 'default' : 'awaitingApproval';
}

/** この復旧対象の観測は復元に限定し、既にマージ済みのPRを再実行しない。 */
export function mergeRecoveryOnly(runId: string, taskId: string): boolean {
  return recoveryTarget(runId, taskId) !== undefined;
}

export function canApproveMergeRetention(run: TaskRun, task: OrchestratedTask): boolean {
  return (
    run.finishedAt === undefined &&
    currentStage(task) !== undefined &&
    task.attention !== 'stopping' &&
    task.stages.mergeCleanup.status !== 'running' &&
    task.pullRequest !== undefined &&
    task.issueNumber !== undefined &&
    task.branch !== undefined &&
    recoveryTargetMatches(run.runId, task)
  );
}

/** ネイティブの確認ダイアログを経たController操作からだけ保存する。 */
export function approveMergeRetention(
  run: TaskRun,
  taskId: string,
  expected: NonNullable<OrchestratedTask['pullRequest']>,
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  if (
    task === undefined ||
    !canApproveMergeRetention(run, task) ||
    task.pullRequest?.number !== expected.number ||
    task.pullRequest.url !== expected.url
  ) {
    return run;
  }
  const at = now.toISOString();
  const mergeRetentionApproval: MergeRetentionApproval = {
    runId: run.runId,
    taskId,
    pullRequestNumber: expected.number,
    pullRequestUrl: expected.url,
    choice: 'retain',
    by: 'user',
    at,
  };
  return {
    ...run,
    tasks: { ...run.tasks, [taskId]: { ...task, mergeRetentionApproval, updatedAt: at } },
  };
}
