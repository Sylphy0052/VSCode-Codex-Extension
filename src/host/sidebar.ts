import * as vscode from 'vscode';
import type { FromSidebar, ToSidebar } from '../shared/model';
import { parseFromSidebar } from '../shared/parse';
import type { BoardWatch } from './boardWatch';
import { focusWindow } from './place';
import { webviewHtml, webviewOptions } from './webviewHtml';

export const SIDEBAR_VIEW_ID = 'agentSessions.sidebar';

export interface SidebarOptions {
  extensionUri: vscode.Uri;
  watch: BoardWatch;
  newChat(): void;
  pickChat(): void;
  /** 「CLIの管理」を開く。 */
  openClis(): void;
  /** 「全体」を開く。 */
  openTimeline(): void;
  openChat(id: string): void;
  /** 要対応の1件を「いま」に出す。 */
  openNow(key: string): void;
  closeChat(id: string): Promise<void>;
}

/** 左の列。要対応、このウィンドウの仕事、ほかのリポジトリ、CLIの状態を出す。 */
export class Sidebar implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;

  constructor(private readonly options: SidebarOptions) {
    options.watch.listen((state) => this.show(state));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    const { extensionUri, watch } = this.options;
    this.view = view;
    view.webview.options = webviewOptions(extensionUri);
    view.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseFromSidebar(raw);
      if (message !== undefined) this.receive(message);
    });
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined;
    });
    view.webview.html = webviewHtml(view.webview, extensionUri, 'sidebar');
    if (watch.state !== undefined) this.show(watch.state);
  }

  private show(state: ToSidebar): void {
    if (this.view === undefined) return;
    void this.view.webview.postMessage(state);
    const count = state.type === 'board' ? state.board.attention.length : 0;
    this.view.badge = count === 0 ? undefined : { value: count, tooltip: `要対応 ${count}件` };
  }

  private receive(message: FromSidebar): void {
    const { watch } = this.options;
    switch (message.type) {
      case 'ready':
        if (watch.state !== undefined) this.show(watch.state);
        break;
      case 'newChat':
        this.options.newChat();
        break;
      case 'openFolder':
        void vscode.commands.executeCommand('workbench.action.files.openFolder');
        break;
      case 'pick':
        this.options.pickChat();
        break;
      case 'openClis':
        this.options.openClis();
        break;
      case 'openTimeline':
        this.options.openTimeline();
        break;
      case 'open':
      case 'close':
        if (!this.isShown(message.conversationId)) break;
        void this.act(message.type, message.conversationId);
        break;
      case 'answer':
        this.options.openNow(message.key);
        break;
      case 'focusFolder': {
        if (!focusWindow(watch.targetOf(message.path))) {
          const text = 'そのフォルダーのウィンドウを前に出せない。自分で切り替える';
          void vscode.window.showInformationMessage(text);
        }
        break;
      }
    }
  }

  /** 一覧に出した後に、記録が壊れたり消えたりすることがある。 */
  private async act(type: 'open' | 'close', id: string): Promise<void> {
    try {
      if (type === 'open') this.options.openChat(id);
      else await this.options.closeChat(id);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const what = type === 'open' ? '開けない' : '閉じられない';
      void vscode.window.showWarningMessage(`会話を${what}: ${reason}`);
    }
  }

  /** 画面から届いた番号は、今出している会話の物だけを使う。 */
  private isShown(id: string): boolean {
    const { state } = this.options.watch;
    if (state?.type !== 'board') return false;
    const { attention, work } = state.board;
    return [...attention, ...work].some(({ conversationId }) => conversationId === id);
  }
}
