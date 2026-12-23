import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionContext } from 'vscode';

import { AntigravityChats } from '../../src/antigravity/chat';
import { AutoModelStore } from '../../src/autoModelStore';
import { loginHint } from '../../src/antigravity/protocol';
import { AntigravityUnavailableError } from '../../src/antigravity/readOnlySession';

interface Events {
  update: (message: unknown) => void;
  permission: (message: unknown) => Promise<string | undefined>;
}
const bridge = vi.hoisted(() => ({
  trusted: true,
  grant: undefined as string | undefined,
  jailProblem: undefined as string | undefined,
  events: undefined as unknown,
  wrap: undefined as unknown,
  jailDisposed: vi.fn(),
  createPanel: vi.fn(),
  disposePanel: vi.fn(),
  receive: undefined as ((message: unknown) => void) | undefined,
  postMessage: vi.fn(),
  request: vi.fn(),
}));
const jailWrap = vi.hoisted(() => vi.fn());

vi.mock('../../src/htmlReport', () => ({
  captureHtmlReportTurn: () => undefined,
  linkReportSession: vi.fn(),
  reportChat: vi.fn(),
}));
vi.mock('vscode', () => ({
  env: {},
  workspace: {
    onDidGrantWorkspaceTrust: vi.fn(),
    get isTrusted() {
      return bridge.trusted;
    },
    workspaceFolders: [{ uri: { scheme: 'file', fsPath: 'test' } }],
    onDidChangeConfiguration: vi.fn(),
    onDidChangeWorkspaceFolders: vi.fn(),
  },
  commands: { registerCommand: vi.fn() },
  ViewColumn: { Active: 1 },
  Uri: { joinPath: () => ({ fsPath: '' }) },
  window: {
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    registerWebviewPanelSerializer: vi.fn(),
    createWebviewPanel: (...args: unknown[]) => {
      bridge.createPanel(...args);
      let closed: () => void = () => undefined;
      return {
        title: args[1],
        onDidChangeViewState: vi.fn(),
        reveal: vi.fn(),
        onDidDispose: (handler: () => void) => (closed = handler),
        dispose: () => {
          bridge.disposePanel();
          closed();
        },
        webview: {
          onDidReceiveMessage: (handler: (message: unknown) => void) => (bridge.receive = handler),
          postMessage: bridge.postMessage,
          asWebviewUri: () => '',
          cspSource: '',
        },
      };
    },
  },
}));
vi.mock('../../src/config', () => ({
  currentWorkspaceFolder: () => undefined,
  readSessionMessagingEnabled: () => false,
  readWorkflowsConfig: () => ({ stallRepeatCount: 4 }),
  readChatSendOnConfig: () => 'enter',
  readChatRenderMarkdownConfig: () => true,
  readChatProsConsConfig: () => ({ enabled: false, instruction: '' }),
  readChatTurnSummaryConfig: () => ({ enabled: false, instruction: '' }),
  readAutoHandoffEnabled: () => true,
  readAutoHandoffAutoApprove: () => true,
}));
vi.mock('../../src/antigravity/reviewJail', () => ({
  createReviewJail: () => ({ wrap: jailWrap, dispose: bridge.jailDisposed }),
  findJailProblem: async () => bridge.jailProblem,
  findPermissionGrant: () => bridge.grant,
}));
vi.mock('../../src/antigravity/acp', async (original) => ({
  ...(await original<typeof import('../../src/antigravity/acp')>()),
  executable: () => 'agy',
  cliModels: async () => new Map(),
  Acp: class {
    running = true;
    constructor(_file: string, _cwd: string, events: unknown, wrap: unknown) {
      bridge.events = events;
      bridge.wrap = wrap;
    }
    initialize() {
      return { mcpCapabilities: { http: true }, sessionCapabilities: { fork: {} } };
    }
    request = bridge.request;
    cancel = vi.fn();
    dispose() {}
  },
}));

const MODEL = 'gemini-helium-medium';
const methods = (): unknown[] => bridge.request.mock.calls.map(([method]) => method as unknown);
const update = (value: Record<string, unknown>): void =>
  (bridge.events as Events).update({ sessionId: 's', update: value });

/** `models`を一覧に持ち、依頼には「指摘なし」と答えるagy。 */
function agy(models: string[], overrides: Record<string, () => unknown> = {}): void {
  const replies: Record<string, () => unknown> = {
    'session/new': () => ({
      sessionId: 's',
      models: { currentModelId: 'm', availableModels: models.map((modelId) => ({ modelId })) },
      modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'default' }] },
    }),
    'session/set_model': () => ({}),
    'session/set_mode': () => ({}),
    'session/prompt': () => {
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '指摘なし' },
      });
      return { stopReason: 'end_turn', usage: { totalTokens: 12 } };
    },
    ...overrides,
  };
  bridge.request.mockImplementation(async (method: string) => replies[method]?.());
}

describe('Antigravityの文書レビューの会話（Issue #2636）', () => {
  let chats: AntigravityChats;
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(bridge, { trusted: true, grant: undefined, jailProblem: undefined });
    agy(['m', MODEL]);
    chats = new AntigravityChats(
      { subscriptions: [], extensionUri: {} } as unknown as ExtensionContext,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
    );
  });
  const open = () => chats.openReview({ cwd: 'test', modelId: MODEL, title: '読者' });
  const ask = async () => (await open()).ask('依頼', { timeoutMs: 1000 });

  it('編集できないので、レビュー指摘の送り先に出さない（Issue #2718）', async () => {
    await open();
    expect(chats.reviewSessions()).toEqual([]);
    await expect(chats.sendReviewFeedback('s', '指摘')).resolves.toEqual({
      result: 'sessionUnavailable',
    });
  });

  it('隔離の中で起動し、モデルと承認を求めるモードを固定してから依頼を送る', async () => {
    await expect(ask()).resolves.toEqual({ ok: true, text: '指摘なし', totalTokens: 12 });
    expect(bridge.wrap).toBe(jailWrap);
    expect(bridge.request.mock.calls).toEqual([
      ['session/new', { cwd: 'test', mcpServers: [] }],
      ['session/set_model', { sessionId: 's', modelId: MODEL }],
      ['session/set_mode', { sessionId: 's', modeId: 'default' }],
      ['session/prompt', { sessionId: 's', prompt: [{ type: 'text', text: '依頼' }] }],
    ]);
  });

  it('終わった後も、履歴とグループに残す記録を作らない（Issue #2688）', async () => {
    const note = vi.fn();
    chats.onHistoryNote = note;
    await expect(ask()).resolves.toMatchObject({ ok: true });
    expect(note).not.toHaveBeenCalled();
  });

  it('モデルを固定する会話なので、自動選択を出さず、一覧からも有効にできない。自動圧縮のしきい値も同じ（Issue #2426・#2720）', async () => {
    chats.autoModelStore = new AutoModelStore();
    await ask();
    const [row] = chats.missionControlSessions();
    expect(row?.tab).toBeDefined();
    expect(row?.tab?.autoModel).toBeUndefined();
    await expect(
      chats.controlFromList({
        threadId: row?.threadId ?? '',
        cwd: 'test',
        action: 'changeSetting',
        setting: 'autoModel',
        value: { light: 'm', heavy: MODEL, amount: 1 },
      }),
    ).rejects.toThrow('自動で選べません');
    expect(row?.tab?.compaction).toBeUndefined();
    await expect(
      chats.controlFromList({
        threadId: row?.threadId ?? '',
        cwd: 'test',
        action: 'changeSetting',
        setting: 'compactThreshold',
        value: 50,
      }),
    ).rejects.toThrow('文書レビュー');
  });

  it('元の会話のフォーカスを奪わずに開き、画面の準備ができたら溜めた内容を流す', async () => {
    await open();
    expect(bridge.createPanel.mock.calls[0]?.[2]).toMatchObject({ preserveFocus: true });
    expect(bridge.postMessage).not.toHaveBeenCalled();
    bridge.receive?.({ type: 'ready' });
    await vi.waitFor(() =>
      expect(bridge.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'state' })),
    );
    // 2回目の接続を始めない
    expect(methods().filter((method) => method === 'session/new')).toHaveLength(1);
  });

  it('一覧に無いモデルでは送らず、タブと隔離を片付ける', async () => {
    agy(['m']);
    await expect(open()).rejects.toThrow(MODEL);
    expect(methods()).toEqual(['session/new']);
    expect(bridge.disposePanel).toHaveBeenCalledOnce();
    expect(bridge.jailDisposed).toHaveBeenCalled();
  });

  it.each([
    ['許可の設定がある', { grant: '許可の設定がある' }],
    ['隔離できない', { jailProblem: '隔離できない' }],
    ['信頼済み', { trusted: false }],
  ])('開く時点で使えなければ、タブを作らず置き換えられる失敗にする: %s', async (text, state) => {
    Object.assign(bridge, state);
    const error = await open().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AntigravityUnavailableError);
    expect(String(error)).toContain(text);
    expect(bridge.createPanel).not.toHaveBeenCalled();
  });

  it('ログインが必要なら、置き換えられる失敗にしてタブを閉じる', async () => {
    agy([MODEL], { 'session/new': () => Promise.reject(new Error(loginHint)) });
    await expect(open()).rejects.toBeInstanceOf(AntigravityUnavailableError);
    expect(bridge.disposePanel).toHaveBeenCalledOnce();
  });

  it('モードを固定できなければ送らない', async () => {
    agy([MODEL], { 'session/set_mode': () => Promise.reject(new Error('変えられない')) });
    await expect(open()).rejects.toThrow('変えられない');
    expect(methods()).not.toContain('session/prompt');
    expect(bridge.disposePanel).toHaveBeenCalledOnce();
  });

  it('承認の要求は、応答中でも利用者に聞かずに断る', async () => {
    const session = await open();
    const options = [
      { kind: 'allow_once', optionId: 'yes' },
      { kind: 'reject_once', optionId: 'no' },
    ];
    const answer = await (bridge.events as Events).permission({ sessionId: 's', options });
    expect(answer).toBe('no');
    expect(session.deniedCount()).toBe(1);
  });

  it.each(['mode', 'startLoop', 'autoHandoff', 'autoApprove', 'fork', 'branch', 'handoff', 'cli'])(
    '承認の求め方を変える操作と、隔離の無い会話へ移る操作「%s」を断る',
    async (type) => {
      await open();
      bridge.receive?.({ type: 'ready' });
      bridge.receive?.({ type, id: 'accept-edits', text: '内容', enabled: true });
      await vi.waitFor(() =>
        expect(bridge.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({ text: expect.stringContaining('この操作を使えません') }),
        ),
      );
      expect(bridge.createPanel).toHaveBeenCalledOnce();
      expect(methods()).toEqual(['session/new', 'session/set_model', 'session/set_mode']);
    },
  );

  it('レビューの後に利用者が続ける質問も、許可が足されていれば送らない', async () => {
    await ask();
    bridge.receive?.({ type: 'ready' });
    const sent = () => methods().filter((method) => method === 'session/prompt').length;
    const question = { type: 'send', text: '質問', model: MODEL, mode: 'default' };
    bridge.receive?.(question);
    await vi.waitFor(() => expect(sent()).toBe(2));
    await vi.waitFor(() =>
      expect(bridge.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: 'activity', busy: false }),
      ),
    );
    bridge.grant = '許可の設定がある';
    bridge.receive?.(question);
    await vi.waitFor(() =>
      expect(bridge.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining('許可の設定がある') }),
      ),
    );
    expect(sent()).toBe(2);
  });

  it('一覧からの送信は文書レビューの応答中なら断り、実行モードの変更はいつも断る（Issue #2654）', async () => {
    let finish: (value: unknown) => void = () => undefined;
    agy(['m', MODEL], {
      'session/prompt': () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const pending = (await open()).ask('依頼', { timeoutMs: 1000 });
    await vi.waitFor(() => expect(methods()).toContain('session/prompt'));
    const target = { threadId: 's', cwd: 'test' };
    const send = { action: 'send', text: '指示', model: MODEL, mode: 'default' } as const;
    await expect(
      chats.controlFromList({ ...target, ...send, operationId: 'op-1' }),
    ).rejects.toThrow('文書レビューの応答が終わってから');
    await expect(
      chats.controlFromList({
        ...target,
        action: 'changeSetting',
        setting: 'mode',
        value: 'default',
      }),
    ).rejects.toThrow();
    expect(methods().filter((method) => method === 'session/prompt')).toHaveLength(1);
    finish({ stopReason: 'end_turn' });
    await pending;
  });
});
