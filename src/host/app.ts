import * as vscode from 'vscode';
import type { AgentProvider } from '../core/agent';
import { ImageDesk } from '../core/image/desk';
import { OldRecords } from '../core/lineage/old';
import { withoutLinks } from '../core/notices';
import { settle } from '../core/processGroup';
import { redact } from '../core/redact';
import { ConversationStore } from '../core/store';
import { WebGptDesk } from '../core/webgpt/desk';
import { sweepUsage, UsageLog } from '../core/usageLog';
import { readUsage } from '../core/usageReport';
import { WorkLog } from '../core/workLog';
import type { CliId } from '../shared/model';
import { AutoMode } from './autoMode';
import { BoardWatch } from './boardWatch';
import { CHAT_VIEW_TYPE, ChatPanels } from './chatPanels';
import { pickConversation } from './chatPicker';
import { CLIS_VIEW_TYPE, CliPanel } from './cliPanel';
import { DIFF_SCHEME, Diffs } from './diffs';
import { ConversationHub, type HubHooks } from './hub';
import { windowPlace } from './place';
import { Notifier } from './notifier';
import { NOW_VIEW_TYPE, NowPanel } from './nowPanel';
import { PLANS_VIEW_TYPE, PlanHistoryPanel } from './planHistoryPanel';
import { PLAN_VIEW_TYPE, PlanPanels } from './planPanels';
import {
  firstChoice,
  isAutoHandoffOn,
  isAutoTitleOn,
  onDemandSetting,
  publishingSetting,
  workLogPlace,
} from './settings';
import { Sidebar, SIDEBAR_VIEW_ID } from './sidebar';
import { commandOf } from './providers';
import { createStatusBar } from './statusBar';
import { TIMELINE_VIEW_TYPE, TimelinePanel } from './timelinePanel';
import { VIEWER_VIEW_TYPE, ViewerPanels } from './viewerPanels';
import { webGptHost } from './webGptPrompts';

/** 旧版と同じ保存先なので、専用のフォルダーだけへ書き、旧版のファイルには触れない。 */
const STORE_FOLDER = 'v2';
/** 終わるときに、止めた物がいなくなるのを待つ長さ。VS Codeは5秒で打ち切る。 */
const SETTLE_MS = 4_000;
/** その後に、記録を書き終えるのを待つ時間。合わせて、VS Codeが待つ5秒に収める。 */
const WRITE_MS = 500;
/** 使った量の記録。会話の記録とは別に、日付で片付ける。 */
const USAGE_FOLDER = 'usage';

/**
 * 返すのは、拡張機能の終わりに呼ぶ後始末。CLIとMCPサーバーの本体を止め、起動した物も含めていなくなるのを待つ。
 * 待たないと、合図を聞かない物を強く止める前に、拡張機能のプロセスが終わって残る。
 */
export function startApp(
  context: vscode.ExtensionContext,
  providers: ReadonlyMap<CliId, AgentProvider>,
  /** 会話の始めの控えの取り方。無ければ、会話の全変更は道具で変えた物だけになる。 */
  takeBase?: HubHooks['takeBase'],
  /** CLIの実行ファイルの場所か、探す名前。 */
  command: (cli: CliId) => string = (cli) => commandOf(() => undefined, cli),
): () => Promise<void> {
  const { extensionUri, globalState, globalStorageUri, subscriptions } = context;
  const store = new ConversationStore(
    vscode.Uri.joinPath(globalStorageUri, STORE_FOLDER).fsPath,
    firstChoice,
  );
  const autoMode = new AutoMode(globalState, () => chats.refreshAll());
  let isClosed = false;
  subscriptions.push({ dispose: () => void (isClosed = true) });
  // 閉じるときに書く物もある。書けなくても、閉じた後には知らせない
  const warnLog = (name: string) => (reason: string) => {
    if (!isClosed) warnUnlogged(name, reason);
  };
  const workLog = new WorkLog(workLogPlace, warnLog('日報の記録'));
  const usageFolder = vscode.Uri.joinPath(globalStorageUri, STORE_FOLDER, USAGE_FOLDER).fsPath;
  const usageLog = new UsageLog(usageFolder, warnLog('使用量の記録'));
  void sweepUsage(usageFolder, new Date());
  const hub = new ConversationHub(store, providers, {
    onReveal: (id) => chats.reveal(id),
    onUndelivered: (...notice) => void warnUndelivered(...notice),
    ...(takeBase === undefined ? {} : { takeBase }),
    openDocument: (id, path) => viewers.show(path, id, true),
    onPassed: (from, to, isAuto) => chats.follow(from, to, isAuto),
    canRename: isAutoTitleOn,
    isAuto: autoMode.isOn,
    isAutoHandoff: isAutoHandoffOn,
    allowedPublishing: () => publishingSetting().allowed,
    onDemandServers: () => onDemandSetting().servers,
    log: (line) => workLog.add(line),
    spend: (entry) => usageLog.add(entry),
    old: new OldRecords(globalStorageUri.fsPath),
    webGpt: new WebGptDesk(webGptHost),
    images: new ImageDesk({
      command: () => command('codex'),
      spend: (entry) => usageLog.add(entry),
    }),
  });
  sweepImages(store);
  let focusedAt = vscode.window.state.focused ? Date.now() : undefined;
  const announce = (): void =>
    hub.announce({ ...windowPlace(), ...(focusedAt === undefined ? {} : { focusedAt }) });
  announce();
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
  const diffs = new Diffs(store);
  const chats = new ChatPanels({
    extensionUri,
    hub,
    diffs,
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
  const pickChat = (): void => pickConversation(hub, (id) => chats.reveal(id));
  const watch = new BoardWatch(hub);
  const now = new NowPanel({
    extensionUri,
    hub,
    diffs,
    watch,
    newChat: () => chats.create(),
    openTimeline: () => timeline.show(),
    openChat: (id) => chats.reveal(id),
    closeChat: (id) => chats.close(id),
    warnUndelivered: (...notice) => void warnUndelivered(...notice),
  });
  const timeline = new TimelinePanel({
    extensionUri,
    hub,
    watch,
    newChat: () => chats.create(),
    openChat: (id) => chats.reveal(id),
    openNow: () => now.show(),
  });
  const clis = new CliPanel({
    ...{ extensionUri, hub, command },
    usage: async () => {
      await usageLog.settled();
      return readUsage(usageFolder, new Date());
    },
  });
  const sidebar = new Sidebar({
    extensionUri,
    watch,
    openClis: () => clis.show(),
    openTimeline: () => timeline.show(),
    newChat: () => chats.create(),
    pickChat,
    openChat: (id) => chats.reveal(id),
    openNow: (key) => now.show(key),
    closeChat: (id) => chats.close(id),
  });
  const notifier = new Notifier({
    hub,
    watch,
    isShowing: ({ conversationId, id, kind, row }) =>
      chats.isShowing(conversationId) ||
      (row !== undefined && now.isShowing(row)) ||
      (kind === 'plan' && plans.isShowing(conversationId, id)),
    openNow: (row) => now.show(row),
    openChat: (id) => chats.reveal(id),
    pickChat,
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
    notifier,
    watch,
    clis,
    hub,
    autoMode,
    createStatusBar(watch),
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, diffs),
    vscode.window.registerWebviewViewProvider(SIDEBAR_VIEW_ID, sidebar),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      announce();
      hub.refreshAll();
    }),
    vscode.workspace.onDidChangeConfiguration((change) => {
      if (change.affectsConfiguration('agentSessions.autoMode')) void autoMode.check();
      if (change.affectsConfiguration('agentSessions.allowedPublishing')) warnPublishing();
      if (change.affectsConfiguration('agentSessions.onDemandMcp')) warnOnDemand();
    }),
    vscode.window.onDidChangeWindowState(({ focused }) => {
      if (!focused) return;
      focusedAt = Date.now();
      announce();
      void autoMode.check();
    }),
    vscode.commands.registerCommand('agentSessions.newChat', () => chats.create()),
    vscode.commands.registerCommand('agentSessions.openChat', pickChat),
    vscode.commands.registerCommand('agentSessions.closeChat', () => chats.closeActive()),
    vscode.commands.registerCommand('agentSessions.handOffChat', () => chats.handOffActive()),
    vscode.commands.registerCommand('agentSessions.attachSelection', () => chats.attachSelection()),
    vscode.commands.registerCommand('agentSessions.openPlan', () => history.show()),
    vscode.commands.registerCommand('agentSessions.openNow', () => now.show()),
    vscode.commands.registerCommand('agentSessions.openTimeline', () => timeline.show()),
    vscode.commands.registerCommand('agentSessions.openHtml', openHtml),
    vscode.commands.registerCommand('agentSessions.openClis', () => clis.show()),
    vscode.window.registerWebviewPanelSerializer(CHAT_VIEW_TYPE, restorer(chats)),
    vscode.window.registerWebviewPanelSerializer(PLAN_VIEW_TYPE, restorer(plans)),
    vscode.window.registerWebviewPanelSerializer(PLANS_VIEW_TYPE, restorer(history)),
    vscode.window.registerWebviewPanelSerializer(CLIS_VIEW_TYPE, restorer(clis)),
    vscode.window.registerWebviewPanelSerializer(NOW_VIEW_TYPE, restorer(now)),
    vscode.window.registerWebviewPanelSerializer(TIMELINE_VIEW_TYPE, restorer(timeline)),
    vscode.window.registerWebviewPanelSerializer(VIEWER_VIEW_TYPE, restorer(viewers)),
  );
  finishHandoffs(hub);
  warnPublishing();
  warnOnDemand();
  void autoMode.check();
  return async () => {
    try {
      // VS Codeはこの後にsubscriptionsも片付ける。同じ順に片付け、2度呼ばれても困らない物だけをここに置く
      for (const each of [notifier, watch, clis, hub]) each.dispose();
    } finally {
      await settle(SETTLE_MS);
      // 途中で閉じた物の使用量は、CLIを止めた後に足される
      const written = Promise.all([usageLog.settled(), workLog.settled()]);
      await Promise.race([written, new Promise((done) => setTimeout(done, WRITE_MS))]);
    }
  };
}

/** 事前に許した公開の設定に、読めない項目があれば知らせる。その項目では何も許していない。 */
function warnPublishing(): void {
  const { problems } = publishingSetting();
  if (problems.length === 0) return;
  void vscode.window.showWarningMessage(
    `設定「Agent Sessions: Allowed Publishing」に読めない所があり、その項目では何も許していない。${withoutLinks(problems.join('。'))}`,
  );
}

/** 都度起動のMCPサーバーの設定に、読めない項目があれば知らせる。そのサーバーは、どの会話にも渡していない。 */
function warnOnDemand(): void {
  const { problems } = onDemandSetting();
  if (problems.length === 0) return;
  void vscode.window.showWarningMessage(
    `設定「Agent Sessions: On Demand Mcp」に読めない所があり、そのサーバーは使っていない。${withoutLinks(problems.join('。'))}`,
  );
}

/** 引き継ぎの途中で閉じた会話は、タブが残っていなくても、続きを失わないようにする。 */
function finishHandoffs(hub: ConversationHub): void {
  const warn = (error: unknown): void => {
    const reason = redact(error instanceof Error ? error.message : String(error));
    void vscode.window.showWarningMessage(`引き継ぎの途中で閉じた会話を確かめられない: ${reason}`);
  };
  try {
    const { count, errors } = hub.finishHandoffs();
    if (errors.length > 0) warn(errors[0]);
    if (count === 0) return;
    void vscode.window.showInformationMessage(
      `引き継ぎの途中で閉じた会話${count}件の続きを、新しい会話に用意した。サイドバーから開き、待ち行列の「続けて送る」を押す`,
    );
  } catch (error) {
    warn(error);
  }
}

/** 片付けに失敗しても、会話には関わらない。次に開いたときにやり直す。 */
function sweepImages(store: ConversationStore): void {
  for (const sweep of [() => store.images.sweep(), () => store.sweepDrawings()]) {
    try {
      sweep();
    } catch {
      // 上のとおり
    }
  }
}

/** 記録ごとに、1つのウィンドウで1回だけ呼ばれる。 */
function warnUnlogged(what: string, reason: string): void {
  void vscode.window.showWarningMessage(
    `${what}を書けない。会話はそのまま続く。この知らせは、ウィンドウを開き直すまで出さない: ${withoutLinks(reason)}`,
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

/** 開いているHTMLのファイル。無ければ選ばせる。 */
async function pickHtml(): Promise<vscode.Uri | undefined> {
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active !== undefined && /\.html?$/i.test(active.fsPath)) return active;
  const picked = await vscode.window.showOpenDialog({ filters: { HTML: ['html', 'htm'] } });
  return picked?.[0];
}
