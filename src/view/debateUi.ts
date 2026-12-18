import * as vscode from 'vscode';

import { DEBATE_TOPIC_MAX_CHARS, type DebateUi } from '../debate/service';
import type { DebateTier } from '../debate/types';

/** 議論（Issue #2622）の画面の操作。流れは`debate/service.ts`が決める。 */

export const DEBATE_UNAVAILABLE_MESSAGE =
  '議論を始められません。フォルダーを開いてから、もう一度試してください';

const START_LABEL = '議論を始める';

export const debateUi: DebateUi = {
  confirm: async (detail, requester, signal) => {
    if (signal.aborted) return false;
    // モーダルはAPIから閉じられないため、打ち切られたら答えを待たずに戻る
    const cancelled = new Promise<undefined>((resolve) => {
      signal.addEventListener('abort', () => resolve(undefined), { once: true });
    });
    const answer = vscode.window.showWarningMessage(
      `エージェント（${requester}）が、Claude CodeとCodexの新しい会話での議論を求めています`,
      { modal: true, detail },
      START_LABEL,
    );
    return (await Promise.race([answer, cancelled])) === START_LABEL;
  },

  askTopic: async (initial, describeTier) => {
    const topic = await vscode.window.showInputBox({
      title: '2つの会話で議論する（1/2）',
      prompt: '議題。参加者はこの会話の内容を知らないので、前提も書いてください',
      value: initial,
      ignoreFocusOut: true,
      validateInput: (value) => {
        if (value.trim() === '') return '議題を入力してください';
        return value.trim().length > DEBATE_TOPIC_MAX_CHARS
          ? `${DEBATE_TOPIC_MAX_CHARS}文字以内にしてください`
          : undefined;
      },
    });
    if (topic === undefined) return undefined;
    const items: Array<vscode.QuickPickItem & { tier: DebateTier }> = [
      { label: '設定の組で始める', detail: describeTier('top'), tier: 'top' },
      { label: '1つ下の段で始める', detail: describeTier('deep'), tier: 'deep' },
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: '2つの会話で議論する（2/2）',
      placeHolder: '選ぶと議論を始めます',
      ignoreFocusOut: true,
    });
    return picked === undefined ? undefined : { topic, tier: picked.tier };
  },

  withProgress: (title, task) =>
    Promise.resolve(
      vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title, cancellable: true },
        async (progress, token) => {
          const abort = new AbortController();
          const subscription = token.onCancellationRequested(() => abort.abort());
          try {
            return await task((message) => progress.report({ message }), abort.signal);
          } finally {
            subscription.dispose();
          }
        },
      ),
    ),

  openDocument: async (markdown) => {
    const document = await vscode.workspace.openTextDocument({
      language: 'markdown',
      content: markdown,
    });
    await vscode.window.showTextDocument(document, { preview: false });
  },

  notify: (level, message) => {
    void (level === 'warn'
      ? vscode.window.showWarningMessage(message)
      : vscode.window.showInformationMessage(message));
  },
};

/** 設定`agent.debate.*`の生の値。検証は`parseDebateSettings`が行う。 */
export function readRawDebateSettings(): {
  participants: unknown;
  maxRounds: unknown;
  turnTimeoutSeconds: unknown;
} {
  const config = vscode.workspace.getConfiguration('agent.debate');
  return {
    participants: config.get<unknown>('participants'),
    maxRounds: config.get<unknown>('maxRounds'),
    turnTimeoutSeconds: config.get<unknown>('turnTimeoutSeconds'),
  };
}
