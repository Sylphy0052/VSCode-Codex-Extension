import { cleanReportText } from '../htmlReportRedact';
import type { ReportEvent, RunQuestion } from '../htmlReportRender';
import {
  formatTaskResultDetailLines,
  formatUnsettledSceneLines,
  tallyTaskRun,
} from './taskRunDigest';
import {
  currentStage,
  getTask,
  isTaskDone,
  isTaskOutOfScope,
  listTasksForDisplay,
  taskRunLabel,
  type OrchestratedTask,
  type TaskRun,
} from './taskRunState';
import { STAGE_LABELS } from './taskStagePrompts';
import { sanitizeInlineText } from './untrustedText';

// 1行に畳んだ後では複数行の値の終端を判定できない。
function reportInline(text: string, limit: number): string {
  return sanitizeInlineText(cleanReportText(text), limit);
}

// 本文は表示用の抜粋。AI向けの残課題は保存されたレビューから直接取り出す。
function runQuestions(task: OrchestratedTask): RunQuestion[] {
  const { review } = task;
  if (!review) return [];
  return [
    ...review.remainingFindings.map((finding): RunQuestion => ({
      section: '残った指摘',
      value: reportInline(finding, Infinity),
    })),
    ...formatUnsettledSceneLines(review, '', Infinity, { inline: reportInline }).map(
      (value): RunQuestion => ({
        section: '未実測の場面',
        value,
      }),
    ),
  ];
}

function taskCompletion(task: OrchestratedTask, maxParallel: number): ReportEvent {
  const at = task.stages.mergeCleanup.completedAt ?? task.updatedAt;
  const result = [
    task.closedWithoutMerge === undefined
      ? 'タスク完了'
      : `判断｜マージせず終了（${reportInline(task.closedWithoutMerge.reason, 500)}）`,
  ];
  if (task.dependsOn?.length) {
    result.push(`前提｜依存タスクは${reportInline(task.dependsOn.join('、'), 500)}`);
  }
  result.push(`制約｜runの並列実行は最大${String(maxParallel)}件`);
  if (task.issueNumber !== undefined) result.push(`Issue #${String(task.issueNumber)}`);
  if (task.pullRequest !== undefined) result.push(`PR/MR #${String(task.pullRequest.number)}`);
  if (task.review === undefined) result.push('レビュー結果の記録なし');
  result.push(...formatTaskResultDetailLines(task, 500, reportInline));
  if (task.handoffNote) result.push(`申し送り｜${reportInline(task.handoffNote, 500)}`);
  return {
    id: `task:${task.taskId}:${task.executionId}:${at}`,
    title: `${task.taskId} ${reportInline(task.title, 200)}`,
    result: result.join('\n'),
    runQuestions: runQuestions(task),
    at,
  };
}

/** 保存された差分から、今回終わったタスクとrunの終了を一緒に報告する（Issue #2444）。 */
export function buildTaskRunReport(
  prev: TaskRun,
  next: TaskRun,
): { events: ReportEvent[]; summary: string } | undefined {
  const events: ReportEvent[] = [];
  const tasks = listTasksForDisplay(next).filter((task) => !isTaskOutOfScope(next, task));
  for (const task of tasks) {
    const before = getTask(prev, task.taskId);
    if (before && before !== task && !isTaskDone(before) && isTaskDone(task)) {
      events.push(taskCompletion(task, next.maxParallel));
    }
  }
  const finishedAt = next.finishedAt !== prev.finishedAt ? next.finishedAt : undefined;
  if (finishedAt === undefined && events.length === 0) return undefined;

  const tally = tallyTaskRun(next);
  const phase = next.finishedAt === undefined ? '進捗' : 'run終了';
  const lines = [
    `${taskRunLabel(next)}（${phase}）${String(tally.doneTaskCount)}/${String(tally.taskCount)}完了`,
    `レビュー済み${String(tally.reviewedTaskCount)}件、残った指摘${String(tally.remainingFindingCount)}件`,
  ];
  for (const task of tasks) {
    const stage = currentStage(task);
    if (stage !== undefined) {
      const running =
        next.finishedAt === undefined && task.stages[stage].status === 'running' && !task.pause;
      lines.push(`${task.taskId}｜${STAGE_LABELS[stage]}（${running ? '実行中' : '未完了'}）`);
    }
  }
  const summary = lines.join('\n');
  if (finishedAt !== undefined) {
    events.push({
      id: `run:${finishedAt}`,
      title: 'run終了',
      result: summary,
      at: finishedAt,
    });
  }
  return {
    events: events.map((event) => ({
      ...event,
      doneCount: tally.doneTaskCount,
      runFinished: event.id.startsWith('run:'),
    })),
    summary,
  };
}
