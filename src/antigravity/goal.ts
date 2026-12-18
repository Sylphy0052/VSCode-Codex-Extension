import * as vscode from 'vscode';
import { readGoalEvaluatorConfig, readLoopAdvisorConfig } from '../config';
import { normalizeGoalDefinition } from '../loop/goalLoop';
import { resolveHeadlessProvider } from '../loop/headlessCli';
import type { Logger } from '../log';
import { createGoalLoopOptions } from '../view/goalEvaluatorFactory';
import { createLoopAdvisorConfig, advisorDisplay } from '../view/loopAdvisorFactory';

export async function confirmGoal(raw: unknown, log: Logger, note: (text: string) => void) {
  const goal = normalizeGoalDefinition(raw);
  if (!goal) throw new Error('目的と達成条件を入力してください。');
  const configured = readGoalEvaluatorConfig().provider;
  const selectedProvider =
    configured === 'inherit'
      ? (
          await vscode.window.showQuickPick(
            [
              { label: 'Codex', id: 'codex' as const },
              { label: 'Claude Code', id: 'claude' as const },
            ],
            { title: 'このループの達成判定に使うCLIを選択' },
          )
        )?.id
      : configured;
  if (!selectedProvider) return;
  // 確認中に設定が変わっても、表示した送信先と実際の送信先を一致させる。
  const evaluator = resolveHeadlessProvider(readGoalEvaluatorConfig().provider, selectedProvider);
  // Antigravityの会話はローカル推論の対象外（保存先に載らない）ため、クラウドとして扱う
  const options = createGoalLoopOptions(evaluator, 'cloud', log);
  const settings = readLoopAdvisorConfig();
  const advisor = createLoopAdvisorConfig(evaluator, 'cloud', log, (value, iteration) => {
    const display = advisorDisplay(value, iteration);
    note(display.text + '\n' + display.detail);
  });
  const label = (provider: string) => (provider === 'codex' ? 'Codex' : 'Claude Code');
  const targets = ['達成判定　' + label(evaluator)];
  if (advisor)
    targets.push('Advisor　' + label(resolveHeadlessProvider(settings.provider, evaluator)));
  const accepted = await vscode.window.showWarningMessage(
    'このループで別のAIに達成判定を依頼しますか？',
    {
      modal: true,
      detail: [
        ...targets,
        '目的、達成条件、制約、応答内容と、コマンド・出力の抜粋、終了コードを判定に使用します。追加の利用料が発生する場合があります。',
        goal.purpose,
        goal.acceptanceCriteria,
        goal.constraints,
      ]
        .filter(Boolean)
        .join('\n'),
    },
    '判定を有効にして開始',
  );
  return accepted ? { options, advisor } : undefined;
}
