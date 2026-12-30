import * as vscode from 'vscode';
import type { Overview } from '../core/overview';
import { PlanHistory } from '../core/plan/history';
import type { ToPlans } from '../shared/model';
import { parseFromPlans } from '../shared/parse';
import type { ConversationHub } from './hub';
import { webviewHtml, webviewOptions } from './webviewHtml';

export const PLANS_VIEW_TYPE = 'agentSessions.plans';

export interface PlanHistoryPanelOptions {
  extensionUri: vscode.Uri;
  hub: ConversationHub;
  openPlan(conversationId: string, version: number): void;
}

/** 過去の計画のタブ。1つのウィンドウに1枚で、全部のリポジトリの分を新しい順に出す。 */
export class PlanHistoryPanel {
  private readonly history: PlanHistory;
  private panel: vscode.WebviewPanel | undefined;

  constructor(private readonly options: PlanHistoryPanelOptions) {
    this.history = new PlanHistory(options.hub.store);
  }

  show(): void {
    if (this.panel !== undefined) {
      this.panel.reveal();
      return;
    }
    this.attach(
      vscode.window.createWebviewPanel(
        PLANS_VIEW_TYPE,
        '過去の計画',
        vscode.ViewColumn.Active,
        webviewOptions(this.options.extensionUri),
      ),
    );
  }

  restore(panel: vscode.WebviewPanel): void {
    if (this.panel !== undefined) {
      panel.dispose();
      return;
    }
    panel.webview.options = webviewOptions(this.options.extensionUri);
    this.attach(panel);
  }

  private attach(panel: vscode.WebviewPanel): void {
    const { hub, extensionUri, openPlan } = this.options;
    this.panel = panel;
    let isReady = false;
    let shown: ToPlans | undefined;
    const post = (message: ToPlans): void => {
      shown = message;
      // 隠れている間は組み立てだけを止める。前に出ると画面が読み直され、readyが届く
      if (isReady) void panel.webview.postMessage(message);
    };
    const update = (overview: Overview): void => {
      if (isReady && panel.visible) post({ type: 'plans', ...this.history.list(overview) });
    };
    const stopWatching = hub.watchAll({
      onChange: update,
      onError: (text) => post({ type: 'failed', text }),
    });
    panel.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseFromPlans(raw);
      if (message?.type === 'ready') {
        isReady = true;
        hub.readAll({ onChange: update, onError: (text) => post({ type: 'failed', text }) });
      } else if (message?.type === 'open') {
        const { conversationId: id, version } = message;
        // 画面から届いた番号は、今出している計画の物だけを使う
        const rows = shown?.type === 'plans' ? shown.rows : [];
        if (!rows.some((row) => row.conversationId === id && row.version === version)) return;
        try {
          openPlan(id, version);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          void vscode.window.showWarningMessage(`計画を開けない: ${reason}`);
        }
      }
    });
    panel.onDidDispose(() => {
      stopWatching();
      this.panel = undefined;
    });
    panel.webview.html = webviewHtml(panel.webview, extensionUri, 'plans');
  }
}
