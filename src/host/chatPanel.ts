import * as vscode from 'vscode';
import { webviewHtml, webviewOptions } from './webviewHtml';

export const CHAT_VIEW_TYPE = 'agentSessions.chat';

/** 会話のタブを1つ開く。呼ぶたびに新しいタブになる。 */
export function openChatPanel(context: vscode.ExtensionContext): vscode.WebviewPanel {
  const panel = vscode.window.createWebviewPanel(
    CHAT_VIEW_TYPE,
    '新しい会話',
    vscode.ViewColumn.Active,
    webviewOptions(context.extensionUri),
  );
  panel.webview.html = webviewHtml(panel.webview, context.extensionUri, 'chat');
  return panel;
}
