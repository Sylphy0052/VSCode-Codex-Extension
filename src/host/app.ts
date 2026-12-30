import * as vscode from 'vscode';
import type { AgentProvider } from '../core/agent';
import { ConversationStore } from '../core/store';
import type { CliId } from '../shared/model';
import { BoardWatch } from './boardWatch';
import { CHAT_VIEW_TYPE, ChatPanels } from './chatPanels';
import { ConversationHub } from './hub';
import { windowPlace } from './place';
import { NOW_VIEW_TYPE, NowPanel } from './nowPanel';
import { PLANS_VIEW_TYPE, PlanHistoryPanel } from './planHistoryPanel';
import { PLAN_VIEW_TYPE, PlanPanels } from './planPanels';
import { Sidebar, SIDEBAR_VIEW_ID } from './sidebar';
import { createStatusBar } from './statusBar';
import { VIEWER_VIEW_TYPE, ViewerPanels } from './viewerPanels';

/** 旧版と同じ保存先なので、専用のフォルダーだけへ書き、旧版のファイルには触れない。 */
const STORE_FOLDER = 'v2';

export function startApp(
  context: vscode.ExtensionContext,
  providers: ReadonlyMap<CliId, AgentProvider>,
): void {
  const { extensionUri, globalStorageUri, subscriptions } = context;
  const store = new ConversationStore(vscode.Uri.joinPath(globalStorageUri, STORE_FOLDER).fsPath);
  const hub = new ConversationHub(store, providers, {
    onReveal: (id) => chats.reveal(id),
    onUndelivered: (...notice) => void warnUndelivered(...notice),
  });
  hub.announce(windowPlace());
  const plans = new PlanPanels({
    extensionUri,
    hub,
    openChat: (id, column) => chats.reveal(id, column),
    openHistory: () => history.show(),
  });
  const history = new PlanHistoryPanel({
    extensionUri,
    hub,
    openPlan: (id, version) => plans.show(id, version),
  });
  const chats = new ChatPanels({
    extensionUri,
    hub,
    openPlan: (id, version) => plans.show(id, version),
    onPlan: (id, version) => plans.arrive(id, version),
    warnUndelivered: (...notice) => void warnUndelivered(...notice),
    openHtml: (path, id) => viewers.show(path, id),
  });
  const viewers = new ViewerPanels({
    extensionUri,
    hub,
    openChat: (id, column) => chats.reveal(id, column),
  });
  const watch = new BoardWatch(hub);
  const now = new NowPanel({
    extensionUri,
    hub,
    watch,
    newChat: () => chats.create(),
    openChat: (id) => chats.reveal(id),
    closeChat: (id) => chats.close(id),
    warnUndelivered: (...notice) => void warnUndelivered(...notice),
  });
  const sidebar = new Sidebar({
    extensionUri,
    watch,
    newChat: () => chats.create(),
    pickChat: () => void chats.pick(),
    openChat: (id) => chats.reveal(id),
    openNow: (key) => now.show(key),
    closeChat: (id) => chats.close(id),
  });
  const openHtml = async (uri: unknown): Promise<void> => {
    const target = uri instanceof vscode.Uri ? uri : await pickHtml();
    if (target !== undefined) viewers.show(target.fsPath);
  };
  const restorer = (panels: Pick<ChatPanels, 'restore'>): vscode.WebviewPanelSerializer => ({
    deserializeWebviewPanel: (panel, state) => {
      panels.restore(panel, state);
      return Promise.resolve();
    },
  });
  subscriptions.push(
    watch,
    hub,
    createStatusBar(watch),
    vscode.window.registerWebviewViewProvider(SIDEBAR_VIEW_ID, sidebar),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      hub.announce(windowPlace());
      hub.refreshAll();
    }),
    vscode.commands.registerCommand('agentSessions.newChat', () => chats.create()),
    vscode.commands.registerCommand('agentSessions.openChat', () => chats.pick()),
    vscode.commands.registerCommand('agentSessions.closeChat', () => chats.closeActive()),
    vscode.commands.registerCommand('agentSessions.openPlan', () => history.show()),
    vscode.commands.registerCommand('agentSessions.openNow', () => now.show()),
    vscode.commands.registerCommand('agentSessions.openHtml', openHtml),
    vscode.window.registerWebviewPanelSerializer(CHAT_VIEW_TYPE, restorer(chats)),
    vscode.window.registerWebviewPanelSerializer(PLAN_VIEW_TYPE, restorer(plans)),
    vscode.window.registerWebviewPanelSerializer(PLANS_VIEW_TYPE, restorer(history)),
    vscode.window.registerWebviewPanelSerializer(NOW_VIEW_TYPE, restorer(now)),
    vscode.window.registerWebviewPanelSerializer(VIEWER_VIEW_TYPE, restorer(viewers)),
  );
}

/** 画面が見えていないので、書いた文はコピーで受け取ってもらう。 */
async function warnUndelivered(
  title: string,
  reason: string,
  draft: string | undefined,
): Promise<void> {
  const copy = '書いた文をコピー';
  const picked = await vscode.window.showWarningMessage(
    `「${withoutLinks(title)}」: ${withoutLinks(reason)}`,
    ...(draft ? [copy] : []),
  );
  if (picked === copy && draft !== undefined) await vscode.env.clipboard.writeText(draft);
}

/** 通知の文は[名前](行き先)がリンクになる。AIや利用者の文から、コマンドを動かすリンクを作らせない。 */
function withoutLinks(text: string): string {
  return text.replaceAll('[', '［').replaceAll(']', '］');
}

/** 開いているHTMLのファイル。無ければ選ばせる。 */
async function pickHtml(): Promise<vscode.Uri | undefined> {
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active !== undefined && /\.html?$/i.test(active.fsPath)) return active;
  const picked = await vscode.window.showOpenDialog({ filters: { HTML: ['html', 'htm'] } });
  return picked?.[0];
}
