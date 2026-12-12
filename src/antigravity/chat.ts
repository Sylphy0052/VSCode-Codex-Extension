import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import {
  currentWorkspaceFolder,
  readChatSendOnConfig,
  readChatRenderMarkdownConfig,
} from '../config';
import { AttachmentBox } from '../provider/attachments';
import { nextActivePanelSequence, type ActiveComposerTarget } from '../view/activePanelSequence';
import { chatCsp } from '../view/chatCsp';
import { chatStyles } from '../view/chatStyles';
import { pickAttachmentFiles } from '../view/missionControlAttachments';
import { Acp, cliModels, executable, record, rows, str, type Fields } from './acp';
import { ConversationContent, permission } from './content';
import type { State, Event } from './protocol';

const viewType = 'antigravity.chat';

type Action =
  | { type: 'ready' | 'history' | 'new' | 'stop' | 'fork' | 'attach' | 'preview' }
  | { type: 'model' | 'mode' | 'remove' | 'cli'; id: string }
  | { type: 'paste'; name: string; url: string }
  | { type: 'save'; index: number }
  | { type: 'send'; text: string; model: string; mode: string };

function action(value: unknown): Action | undefined {
  const { type, id, name, url, index, text, model, mode } = record(value);
  switch (type) {
    case 'ready':
    case 'history':
    case 'new':
    case 'stop':
    case 'fork':
    case 'preview':
    case 'attach':
      return { type };
    case 'model':
    case 'mode':
    case 'remove':
    case 'cli':
      if (str(id)) return { type, id: str(id) };
      break;
    case 'paste':
      if (str(url)) return { type, name: str(name), url: str(url) };
      break;
    case 'save':
      if (typeof index === 'number' && Number.isSafeInteger(index)) return { type, index };
      break;
    case 'send':
      if (str(text).trim()) return { type, text: str(text), model: str(model), mode: str(mode) };
      break;
  }
  return undefined;
}
type Source = { kind: 'new' } | { kind: 'load' | 'fork'; sessionId: string };

function trusted(cwd: string) {
  return (
    vscode.workspace.isTrusted &&
    vscode.workspace.workspaceFolders?.some((f) => f.uri.scheme === 'file' && f.uri.fsPath === cwd)
  );
}
function check(cwd: string) {
  if (!trusted(cwd)) throw new Error('信頼済みの作業フォルダーを開いてください。');
}
function reason(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

export class AntigravityChats {
  private readonly tabs = new Set<Chat>();
  constructor(private readonly context: vscode.ExtensionContext) {
    context.subscriptions.push(
      vscode.commands.registerCommand('antigravity.newChat', () => this.open()),
      vscode.commands.registerCommand('antigravity.history', () => this.history()),
      vscode.window.registerWebviewPanelSerializer(viewType, {
        deserializeWebviewPanel: async (panel, data) => {
          const { cwd, sessionId } = record(data);
          if (!trusted(str(cwd)) || !str(sessionId)) {
            panel.dispose();
            void vscode.window.showWarningMessage(
              'Antigravityの作業フォルダーか会話IDを復元できません。',
            );
            return;
          }
          this.attach(panel, str(cwd), { kind: 'load', sessionId: str(sessionId) }, '');
        },
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        for (const tab of this.tabs) if (!trusted(tab.cwd)) tab.panel.dispose();
      }),
      {
        dispose: () => {
          for (const tab of this.tabs) tab.dispose();
        },
      },
    );
  }
  getActiveComposerTarget() {
    return [...this.tabs].sort((a, b) => b.activeSequence - a.activeSequence)[0];
  }
  open(
    cwd = currentWorkspaceFolder()?.uri.fsPath ?? '',
    source: Source = { kind: 'new' },
    draft = '',
  ) {
    check(cwd);
    if (source.kind === 'load') {
      const existing = [...this.tabs].find(
        (t) => t.cwd === cwd && t.sessionId === source.sessionId,
      );
      if (existing) {
        existing.panel.reveal();
        return;
      }
    }
    const panel = vscode.window.createWebviewPanel(
      viewType,
      'Antigravity',
      vscode.ViewColumn.Active,
      { retainContextWhenHidden: true },
    );
    this.attach(panel, cwd, source, draft);
  }
  private attach(panel: vscode.WebviewPanel, cwd: string, source: Source, draft: string) {
    const chat = new Chat(panel, cwd, source, draft, this, this.context.extensionUri);
    this.tabs.add(chat);
    panel.onDidDispose(() => {
      this.tabs.delete(chat);
      chat.dispose();
    });
  }
  async history(cwd = currentWorkspaceFolder()?.uri.fsPath ?? '') {
    check(cwd);
    const acp = new Acp(executable(), cwd, {
      update: () => {},
      permission: async () => undefined,
      closed: () => {},
    });
    try {
      const caps = await acp.initialize();
      if (!record(caps.sessionCapabilities).list || !caps.loadSession)
        throw new Error('このCLIは会話の一覧と再開に対応していません。');
      const items: vscode.QuickPickItem[] = [];
      const seen = new Set<string>();
      let cursor = '';
      do {
        const page = await acp.request('session/list', { cwd, ...(cursor ? { cursor } : {}) });
        for (const row of rows(page.sessions)) {
          const id = str(row.sessionId);
          if (id && row.cwd === cwd)
            items.push({
              label: str(row.title) || id,
              description: str(row.updatedAt),
              detail: id,
            });
        }
        cursor = str(page.nextCursor);
        if (!cursor || seen.has(cursor)) break;
        seen.add(cursor);
      } while (true);
      if (!items.length) {
        void vscode.window.showInformationMessage(
          'このフォルダーにはAntigravityの会話がありません。',
        );
        return;
      }
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: 'Antigravityの会話を再開',
      });
      if (picked?.detail) this.open(cwd, { kind: 'load', sessionId: picked.detail });
    } finally {
      acp.dispose();
    }
  }
}

class Chat implements ActiveComposerTarget {
  activeSequence = nextActivePanelSequence();
  sessionId = '';
  private acp?: Acp;
  private state?: State;
  private readonly box = new AttachmentBox();
  private readonly abort = new AbortController();
  private readonly content = new ConversationContent((e) => this.post(e));
  private started = false;
  private locked = false;
  private turns = 0;
  private generation = 0;
  private stopping = false;
  private live = false;
  private draft: string;
  constructor(
    readonly panel: vscode.WebviewPanel,
    readonly cwd: string,
    private readonly source: Source,
    draft: string,
    private readonly manager: AntigravityChats,
    uri: vscode.Uri,
  ) {
    this.draft = draft;
    if (source.kind === 'load') this.sessionId = source.sessionId;
    panel.onDidChangeViewState(() => {
      if (panel.active) this.activeSequence = nextActivePanelSequence();
    });
    const web = panel.webview;
    const dist = vscode.Uri.joinPath(uri, 'dist');
    web.options = { enableScripts: true, localResourceRoots: [dist] };
    web.onDidReceiveMessage((value: unknown) => {
      const message = action(value);
      if (!message) return;
      void this.handle(message).catch((e) => {
        if (message.type === 'send') this.post({ type: 'insert', text: message.text });
        this.post({ type: 'error', text: reason(e) });
      });
    });
    const nonce = randomBytes(16).toString('hex');
    const script = web.asWebviewUri(vscode.Uri.joinPath(dist, 'antigravity.js'));
    web.html = `<!doctype html><html lang="ja"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${chatCsp(web.cspSource, nonce)}">
 <style>${chatStyles()}
 .row {display:flex;flex-wrap:wrap;gap:6px;align-items:center}
 .row select {max-width:100%;color:var(--vscode-dropdown-foreground);background:var(--vscode-dropdown-background);padding:4px}
 .row button,#log button {padding:4px 8px!important;width:auto!important}
 #log img,#composer img {max-width:100%;max-height:40vh;display:block}
 #composer img{max-height:52px}
 .body {white-space:pre-wrap;overflow-wrap:anywhere}
 .notice {color:var(--vscode-errorForeground);max-height:8em;overflow:auto}
 .muted {color:var(--vscode-descriptionForeground)}
 </style></head><body><script nonce="${nonce}" src="${script}"></script></body></html>`;
  }
  dispose() {
    this.abort.abort();
    this.live = false;
    this.acp?.dispose();
  }
  private post(event: Event) {
    if (!this.abort.signal.aborted) void this.panel.webview.postMessage(event);
  }
  insert(text: string) {
    this.panel.reveal();
    if (this.started) this.post({ type: 'insert', text });
    else this.draft += text;
  }
  private activity() {
    this.post({ type: 'activity', busy: this.turns > 0, locked: this.locked || this.stopping });
  }
  private async connect() {
    const file = executable();
    const acp = (this.acp = new Acp(file, this.cwd, {
      update: (p) => {
        if (this.sessionId && p.sessionId !== this.sessionId) return;
        const u = record(p.update);
        if (str(u.title) && u.sessionUpdate === 'session_info_update')
          this.panel.title = 'Antigravity · ' + str(u.title).slice(0, 60);
        if (this.state && u.sessionUpdate === 'current_mode_update') {
          this.state.mode = str(u.currentModeId);
          this.post({ type: 'state', state: this.state });
        }
        // 履歴の失敗はログに残し、現在の操作のエラーとしては通知しない。
        this.content.update(u, !this.state && this.source.kind !== 'new');
      },
      permission: async (p) => {
        const gen = this.generation;
        if (!this.turns || this.stopping || p.sessionId !== this.sessionId) return undefined;
        const choice = await permission(p);
        return this.live && this.turns && !this.stopping && gen === this.generation
          ? choice
          : undefined;
      },
      closed: (text) => {
        this.live = false;
        this.post({ type: 'fatal', text });
      },
    }));
    const caps = await acp.initialize();
    const { source, cwd } = this;
    if (source.kind === 'load' && !caps.loadSession)
      throw new Error('このCLIでは履歴を再開できません。');
    const result = await acp.request('session/' + source.kind, {
      cwd,
      mcpServers: [],
      ...(source.kind === 'new' ? {} : { sessionId: source.sessionId }),
    });
    const id = source.kind === 'load' ? source.sessionId : str(result.sessionId);
    if (!id || (source.kind === 'fork' && id === source.sessionId))
      throw new Error('会話IDを取得できませんでした。');
    this.sessionId = id;
    const models = record(result.models),
      modes = record(result.modes);
    const state: State = (this.state = {
      cwd,
      sessionId: id,
      sendOn: readChatSendOnConfig(),
      markdown: readChatRenderMarkdownConfig(),
      model: str(models.currentModelId),
      mode: str(modes.currentModeId),
      models: rows(models.availableModels)
        .map((m) => ({ id: str(m.modelId), name: str(m.name), description: str(m.description) }))
        .filter((m) => m.id),
      modes: rows(modes.availableModes)
        .map((m) => ({ id: str(m.id), name: str(m.name), description: str(m.description) }))
        .filter((m) => m.id),
      cliOnly: [],
      fork: Boolean(record(caps.sessionCapabilities).fork),
      image: record(caps.promptCapabilities).image === true,
    });
    this.live = true;
    this.post({ type: 'state', state });
    this.post({ type: 'end' });
    if (!state.models.length)
      this.post({
        type: 'error',
        text: 'ACPで利用できるモデルがありません。agy loginを確認してください。',
      });
    try {
      const all = await cliModels(file, cwd, this.abort.signal);
      state.cliOnly = [...all]
        .filter(([key]) => !state.models.some((m) => m.id === key))
        .map(([id, name]) => ({ id, name, description: 'ACPでは選択できません' }));
      if (state.cliOnly.length) this.post({ type: 'state', state });
    } catch {
      this.post({
        type: 'error',
        text: 'agy modelsとの照合に失敗しました。ACPの一覧を表示しています。',
      });
    }
  }
  private async handle(m: Action) {
    check(this.cwd);
    const { type } = m;
    if (type === 'ready' && !this.started) {
      this.started = true;
      if (this.draft) this.post({ type: 'insert', text: this.draft });
      try {
        await this.connect();
      } catch (e) {
        this.acp?.dispose();
        this.post({
          type: 'fatal',
          text: reason(e) + ' 対処後にタブを開き直してください。',
        });
      }
      return;
    }
    if (type === 'preview') return this.content.preview(this.sessionId);
    if (type === 'save') return this.content.save(m.index);
    if (type === 'history') return this.manager.history(this.cwd);
    if (type === 'new') return this.manager.open(this.cwd);
    const state = this.state,
      acp = this.acp;
    if (type === 'send' && (!this.live || !state || !acp || this.locked || this.stopping))
      throw new Error('送信できませんでした。接続と設定を確認してください。');
    if (!state || !acp || !this.live) return;
    const sessionId = this.sessionId;
    if (type === 'stop' && this.turns && !this.stopping) {
      this.stopping = true;
      this.activity();
      acp.cancel(sessionId);
      return;
    }
    if (this.locked || this.stopping) return;
    if (type === 'fork' && state.fork && !this.turns)
      return this.manager.open(this.cwd, { kind: 'fork', sessionId });
    if (type === 'cli' && state.cliOnly.some((c) => c.id === m.id)) {
      const terminal = vscode.window.createTerminal({
        name: 'Antigravity',
        cwd: this.cwd,
        shellPath: executable(),
        shellArgs: ['--model', str(m.id)],
      });
      terminal.show();
      return;
    }
    if (type === 'attach' || type === 'remove' || type === 'paste') {
      if (type === 'attach') await this.pickFiles();
      else if (type === 'paste') this.add(m.name, m.url);
      else if (type === 'remove') this.box.remove(m.id);
      this.post({ type: 'attachments', items: this.box.snapshot() });
    } else if (type === 'mode' || type === 'model') {
      if (this.turns) {
        this.activity();
        return;
      }
      await this.changeSetting(state, acp, type, m.id);
    } else if (type === 'send') await this.send(state, acp, m);
  }
  private async pickFiles() {
    const files = await pickAttachmentFiles(this.cwd);
    if (!files) return;
    if (files.paths.length)
      this.insert(files.paths.map((p) => '@' + JSON.stringify(p)).join(' ') + ' ');
    for (const item of files.attachments) this.add(item.name, item.dataUrl);
    for (const text of files.skipped) this.post({ type: 'error', text });
  }

  private async changeSetting(state: State, acp: Acp, type: 'mode' | 'model', value: string) {
    const sessionId = this.sessionId;
    if (!(type === 'model' ? state.models : state.modes).some((o) => o.id === value)) {
      this.activity();
      return;
    }
    this.locked = true;
    this.activity();
    try {
      if (type === 'model') await acp.request('session/set_model', { sessionId, modelId: value });
      else await acp.request('session/set_mode', { sessionId, modeId: value });
      state[type] = value;
    } catch (e) {
      state[type] = '';
      throw e;
    } finally {
      this.locked = false;
      this.post({ type: 'state', state });
      this.activity();
    }
  }

  private async send(state: State, acp: Acp, m: Extract<Action, { type: 'send' }>) {
    const sessionId = this.sessionId;
    if (
      m.model !== state.model ||
      m.mode !== state.mode ||
      !state.models.some((v) => v.id === state.model) ||
      (state.modes.length && !state.modes.some((v) => v.id === state.mode))
    )
      throw new Error('モデルとモードを選択し直してください。');
    const text = m.text;
    const previousImages = this.content.imageCount;
    const images = this.box.take();
    const prompt: Fields[] = [
      { type: 'text', text },
      ...images.map((i) => ({ type: 'image', data: i.data, mimeType: i.mediaType })),
    ];
    if (!this.turns) this.generation++;
    this.turns++;
    this.activity();
    this.post({ type: 'sent', text });
    this.post({ type: 'attachments', items: [] });
    try {
      const result = await acp.request('session/prompt', { sessionId, prompt });
      const usage = record(result.usage);
      if (typeof usage.totalTokens === 'number')
        this.post({ type: 'usage', text: usage.totalTokens + ' tokens' });
      if (
        result.stopReason === 'end_turn' &&
        text.includes('generate_image') &&
        previousImages === this.content.imageCount
      ) {
        this.post({
          type: 'status',
          text: '画像データは届いていません。保存先が表示されたら「生成画像を開く」でファイルを選んでください。',
        });
      }
      if (result.stopReason !== 'end_turn')
        this.post({ type: 'status', text: '終了理由 ' + str(result.stopReason) });
    } catch (e) {
      if (this.abort.signal.aborted) return;
      for (const item of images)
        this.add(item.name, 'data:' + item.mediaType + ';base64,' + item.data);
      this.post({ type: 'attachments', items: this.box.snapshot() });
      throw e;
    } finally {
      this.turns--;
      if (!this.turns) {
        this.stopping = false;
        this.post({ type: 'end' });
      }
      this.activity();
    }
  }
  private add(name: string, url: string) {
    if (!this.state?.image) {
      this.post({ type: 'error', text: 'このCLIは画像入力に対応していません。' });
      return;
    }
    const result = this.box.add(name, url);
    if ('reason' in result) this.post({ type: 'error', text: result.reason });
  }
}
