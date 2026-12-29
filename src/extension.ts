import * as vscode from 'vscode';
import { openChatPanel } from './host/chatPanel';

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('agentSessions.newChat', () => openChatPanel(context)),
  );
}
