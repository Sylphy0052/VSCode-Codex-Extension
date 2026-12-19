import * as vscode from 'vscode';
import type { LocalLaunch } from '../localInference/launch';
import type { SessionModelSettings } from '../sessionModelSettings';

/** ローカルの会話のモデル設定。effortは推論先が受け付けないため送らない（Issue #2422）。 */
export function localModelSettings(launch: LocalLaunch): SessionModelSettings {
  return { model: launch.modelId, effort: '' };
}

/** 推論先を照合する間、待っていることを通知で示す（モデルの読み込みに時間がかかりうる）。 */
export function withLocalInferenceProgress<T>(
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return Promise.resolve(
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'ローカルの推論先を確かめています…',
        cancellable: true,
      },
      async (_progress, token) => {
        const controller = new AbortController();
        const subscription = token.onCancellationRequested(() => controller.abort());
        try {
          return await run(controller.signal);
        } finally {
          subscription.dispose();
        }
      },
    ),
  );
}
