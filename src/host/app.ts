import * as vscode from 'vscode';
import type { AgentProvider } from '../core/agent';
import { ConversationStore } from '../core/store';
import type { CliId } from '../shared/model';
import { CHAT_VIEW_TYPE, ChatPanels } from './chatPanels';
import { ConversationHub } from './hub';
import { PLAN_VIEW_TYPE, PlanPanels } from './planPanels';

/** 旧版と同じ保存先なので、専用のフォルダーだけへ書き、旧版のファイルには触れない。 */
const STORE_FOLDER = 'v2';

export function startApp(
  context: vscode.ExtensionContext,
  providers: ReadonlyMap<CliId, AgentProvider>,
): void {
  const { extensionUri, globalStorageUri, subscriptions } = context;
  const store = new ConversationStore(vscode.Uri.joinPath(globalStorageUri, STORE_FOLDER).fsPath);
  const hub = new ConversationHub(store, providers);
  const plans = new PlanPanels({
    extensionUri,
    hub,
    openChat: (id, column) => chats.reveal(id, column),
  });
  const chats = new ChatPanels({
    extensionUri,
    hub,
    openPlan: (id, version) => plans.show(id, version),
    onPlan: (id, version) => plans.arrive(id, version),
  });
  const restorer = (panels: ChatPanels | PlanPanels): vscode.WebviewPanelSerializer => ({
    deserializeWebviewPanel: (panel, state) => {
      panels.restore(panel, state);
      return Promise.resolve();
    },
  });
  subscriptions.push(
    hub,
    vscode.commands.registerCommand('agentSessions.newChat', () => chats.create()),
    vscode.commands.registerCommand('agentSessions.openPlan', () => plans.pick()),
    vscode.window.registerWebviewPanelSerializer(CHAT_VIEW_TYPE, restorer(chats)),
    vscode.window.registerWebviewPanelSerializer(PLAN_VIEW_TYPE, restorer(plans)),
  );
}
