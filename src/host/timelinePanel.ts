import * as vscode from 'vscode';
import { makeTimeline } from '../core/timeline';
import type { DaySpan, FromTimeline, ToTimeline } from '../shared/model';
import { parseFromTimeline } from '../shared/parse';
import type { BoardWatch } from './boardWatch';
import type { ConversationHub } from './hub';
import { webviewHtml, webviewOptions } from './webviewHtml';

export const TIMELINE_VIEW_TYPE = 'agentSessions.timeline';

export interface TimelinePanelOptions {
  extensionUri: vscode.Uri;
  hub: ConversationHub;
  watch: BoardWatch;
  newChat(): void;
  openChat(id: string): void;
  /** 「いま」を開く。 */
  openNow(): void;
}

/** 「全体」のタブ。1つのウィンドウに1枚で、1日の仕事を時間の線で並べる。 */
export class TimelinePanel {
  private panel: vscode.WebviewPanel | undefined;
  /** 画面が出している日。画面が読み込まれるまでは無い。 */
  private day: DaySpan | undefined;
  private shown: ToTimeline | undefined;

  constructor(private readonly options: TimelinePanelOptions) {
    const { watch } = options;
    // 記録が変わらなくても、時間がたつと「応答なし」などに変わる
    watch.observe(() => this.refresh());
    watch.listen(({ type }) => {
      if (type === 'failed') this.refresh();
    });
  }

  show(): void {
    if (this.panel !== undefined) {
      this.panel.reveal();
      return;
    }
    this.attach(
      vscode.window.createWebviewPanel(
        TIMELINE_VIEW_TYPE,
        '全体',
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
    this.panel = panel;
    panel.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseFromTimeline(raw);
      if (message !== undefined) this.receive(message);
    });
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.day = undefined;
      this.shown = undefined;
    });
    panel.webview.html = webviewHtml(panel.webview, this.options.extensionUri, 'timeline');
  }

  private receive(message: FromTimeline): void {
    switch (message.type) {
      case 'show':
        this.day = { from: message.from, to: message.to };
        // 画面は読み直されたかもしれないので、同じ中身でも送る
        this.shown = undefined;
        this.refresh();
        return;
      case 'newChat':
        this.options.newChat();
        return;
      case 'openFolder':
        void vscode.commands.executeCommand('workbench.action.files.openFolder');
        return;
      case 'openNow':
        this.options.openNow();
        return;
      case 'open':
        this.open(message.conversationId);
    }
  }

  private open(id: string): void {
    // 画面から届いた番号は、今出している会話の物だけを使う
    const folders = this.shown?.type === 'timeline' ? this.shown.timeline.folders : [];
    if (!folders.some(({ rows }) => rows.some((row) => row.conversationId === id))) return;
    try {
      this.options.openChat(id);
    } catch (error) {
      void vscode.window.showWarningMessage(`会話を開けない: ${reasonOf(error)}`);
    }
  }

  private refresh(): void {
    // 隠れている間は組み立てない。前に出ると画面が読み直され、showが届く
    if (this.panel?.visible !== true || this.day === undefined) return;
    const message = this.read(this.day);
    if (message === undefined || JSON.stringify(message) === JSON.stringify(this.shown)) return;
    this.shown = message;
    void this.panel.webview.postMessage(message);
  }

  /** まだ1回も記録を読んでいなければundefined。 */
  private read(day: DaySpan): ToTimeline | undefined {
    const { hub, watch } = this.options;
    const { state, seen } = watch;
    if (state?.type === 'failed') return state;
    if (state === undefined || seen === undefined) return undefined;
    try {
      const timeline = makeTimeline(hub.store, seen, day, {
        folders: vscode.workspace.workspaceFolders?.map(({ uri }) => uri.fsPath) ?? [],
        isHere: (owner) => hub.isHere(owner),
        stateOf: (conversation) => watch.stateOf(conversation),
        now: Date.now(),
      });
      const attention = state.board.attention.length;
      return { type: 'timeline', timeline: { ...timeline, attention } };
    } catch (error) {
      return { type: 'failed', text: reasonOf(error) };
    }
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
