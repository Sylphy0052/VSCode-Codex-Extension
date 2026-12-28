/**
 * 独立レビューへ渡す「タスクの指示」と「完了条件」を組み立てる。
 *
 * 2つはレビューの指示文の別々の欄に入る（`planner.ts`の`reviewTaskPullRequest`）。完了条件を
 * 指示の側へも書くと同じ資料を2回送ることになるので、`done`だけに入れる（Issue #2340）。
 */

import type { WorkflowDefinition, WorkflowTask } from './workflow';

export interface ReviewContract {
  prompt: string;
  done: string;
}

export function buildIntegrationReviewContract(
  def: Pick<WorkflowDefinition, 'name' | 'goal' | 'acceptance' | 'nonGoals'>,
): ReviewContract {
  const done = (def.acceptance ?? []).join('\n') || def.goal || def.name;
  const prompt = [
    `ワークフロー: ${def.name}`,
    ...(def.goal === undefined || def.goal === done ? [] : [`全体ゴール: ${def.goal}`]),
    ...(def.nonGoals ?? []).map((value) => `対象外: ${value}`),
    '全タスクの成果が統合された差分全体を確認し、ゴール未達・完了条件の漏れ・回帰・巻き込みだけを指摘してください。',
  ].join('\n');
  return { prompt, done };
}

export function buildSemanticReviewContract(
  task: Pick<WorkflowTask, 'prompt' | 'done' | 'verify'>,
  isCommandExecuted: boolean,
): ReviewContract {
  const { verify } = task;
  const commandLabel = isCommandExecuted
    ? '検証コマンド（拡張機能が実行済み。結果は別途判定する）'
    : '検証コマンド（実行して確認）';
  const prompt = [
    task.prompt,
    '',
    ...(verify?.commands ?? []).map((command) => `${commandLabel}: ${command}`),
    ...(verify?.files ?? []).map((file) => `存在必須: ${file}`),
    ...(verify?.diff ?? []).map((file) => `変更必須: ${file}`),
  ].join('\n');
  return { prompt, done: task.done };
}
