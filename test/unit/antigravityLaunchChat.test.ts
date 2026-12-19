import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionContext } from 'vscode';

import { AntigravityChats } from '../../src/antigravity/chat';
import { CHOICE_TIMEOUT_MS, LAUNCH_TIMEOUT_MS } from '../../src/antigravity/launch';
import { loginHint, type State } from '../../src/antigravity/protocol';
import { resolveSidebarSettings } from '../../src/antigravity/sidebar';

const bridge = vi.hoisted(() => ({
  trusted: true,
  hasCli: true,
  createPanel: vi.fn(),
  disposePanel: vi.fn(),
  closePanel: undefined as (() => void) | undefined,
  receive: undefined as ((message: unknown) => void) | undefined,
  postMessage: vi.fn(),
  showQuickPick: vi.fn(),
  request: vi.fn(),
  cliModels: vi.fn(async () => new Map()),
}));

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
    workspaceFolders: ['test', 'other'].map((fsPath) => ({ uri: { scheme: 'file', fsPath } })),
    onDidChangeConfiguration: vi.fn(),
    onDidChangeWorkspaceFolders: vi.fn(),
  },
  commands: { registerCommand: vi.fn() },
  CancellationTokenSource: class {
    token = { isCancellationRequested: false };
    cancel() {
      this.token.isCancellationRequested = true;
    }
    dispose() {}
  },
  ViewColumn: { Active: 1 },
  Uri: { joinPath: () => ({ fsPath: '' }) },
  window: {
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showQuickPick: bridge.showQuickPick,
    registerWebviewPanelSerializer: vi.fn(),
    createWebviewPanel: (...args: unknown[]) => {
      bridge.createPanel(...args);
      let closed: () => void = () => undefined;
      const dispose = () => {
        bridge.disposePanel();
        closed();
      };
      bridge.closePanel = dispose;
      return {
        title: args[1],
        onDidChangeViewState: vi.fn(),
        reveal: vi.fn(),
        onDidDispose: (handler: () => void) => (closed = handler),
        dispose,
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
  readAutoHandoffEnabled: () => false,
  readAutoHandoffAutoApprove: () => false,
  readAutoHandoffThresholdPercent: () => 20,
  readAutoHandoffSoftThresholdPercent: () => 40,
  readAutoHandoffBoundaryAction: () => 'off',
  readAutoHandoffOnHandoffPrompt: () => false,
}));
vi.mock('../../src/antigravity/acp', async (original) => ({
  ...(await original<typeof import('../../src/antigravity/acp')>()),
  executable: () => {
    if (!bridge.hasCli) throw new Error('CLIが無い');
    return 'agy';
  },
  cliModels: bridge.cliModels,
  Acp: class {
    running = true;
    initialize() {
      return {};
    }
    request = bridge.request;
    cancel = vi.fn();
    dispose() {}
  },
}));

const calls = (method: string): unknown[] =>
  bridge.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
const posted = (type: string): unknown[] =>
  bridge.postMessage.mock.calls.map(([event]) => event).filter((event) => event.type === type);

function agy(overrides: Record<string, () => unknown> = {}): void {
  const replies: Record<string, () => unknown> = {
    'session/new': () => ({
      sessionId: 's',
      models: { currentModelId: 'base', availableModels: [{ modelId: 'base' }, { modelId: 'm' }] },
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] },
    }),
    'session/set_model': () => ({}),
    'session/set_mode': () => ({}),
    'session/prompt': () => ({ stopReason: 'end_turn' }),
    ...overrides,
  };
  bridge.request.mockImplementation(async (method: string) => replies[method]?.());
}

describe('起動画面から始めるAntigravityの会話（Issue #2653）', () => {
  let chats: AntigravityChats;
  beforeEach(() => {
    vi.clearAllMocks();
    bridge.showQuickPick.mockReset();
    Object.assign(bridge, { trusted: true, hasCli: true });
    agy();
    chats = new AntigravityChats(
      { subscriptions: [], extensionUri: {} } as unknown as ExtensionContext,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
    );
  });
  afterEach(() => vi.useRealTimers());
  const launch = (patch: object = {}) =>
    chats.launch({
      cwd: 'test',
      model: 'm',
      mode: 'plan',
      prompt: '依頼',
      draft: '',
      canChoose: true,
      ...patch,
    });

  it('モデルと実行モードを適用してからIDを返し、指示を1回だけ送る', async () => {
    await expect(launch()).resolves.toBe('s');
    bridge.receive?.({ type: 'ready' });
    await vi.waitFor(() => expect(posted('state').length).toBeGreaterThan(0));
    expect(bridge.request.mock.calls.map(([method]) => method as unknown)).toEqual([
      'session/new',
      'session/set_model',
      'session/set_mode',
      'session/prompt',
    ]);
    expect(calls('session/set_model')).toEqual([{ sessionId: 's', modelId: 'm' }]);
    expect(calls('session/set_mode')).toEqual([{ sessionId: 's', modeId: 'plan' }]);
    expect(calls('session/prompt')).toEqual([
      { sessionId: 's', prompt: [{ type: 'text', text: '依頼' }] },
    ]);
    expect(bridge.showQuickPick).not.toHaveBeenCalled();
  });

  it('空の指定はCLIの既定のまま使い、下書きは送らずに入力欄へ入れる', async () => {
    await launch({ model: '', mode: '', prompt: '', draft: '下書き' });
    bridge.receive?.({ type: 'ready' });
    await vi.waitFor(() => expect(posted('insert')).toEqual([{ type: 'insert', text: '下書き' }]));
    expect(bridge.request.mock.calls.map(([method]) => method as unknown)).toEqual(['session/new']);
  });

  it('選び直した設定で送る', async () => {
    bridge.showQuickPick.mockResolvedValue({ id: 'base' });
    await launch({ model: 'cli-only' });
    expect(calls('session/set_model')).toEqual([]);
    expect(calls('session/prompt')).toHaveLength(1);
  });

  it('選び直しを取り消したら、送らずにタブを閉じて失敗にする', async () => {
    bridge.showQuickPick.mockResolvedValue(undefined);
    await expect(launch({ model: 'cli-only' })).rejects.toThrow('取り消されました');
    expect(calls('session/prompt')).toEqual([]);
    expect(bridge.disposePanel).toHaveBeenCalled();
  });

  it.each([
    [{ model: 'cli-only' }, '利用できません'],
    [{ mode: 'auto' }, 'PlanかDefault'],
  ])('ブラウザーからは選び直しを求めず失敗にする: %j', async (patch, message) => {
    await expect(launch({ ...patch, canChoose: false })).rejects.toThrow(message);
    expect(bridge.showQuickPick).not.toHaveBeenCalled();
    expect(calls('session/prompt')).toEqual([]);
    expect(bridge.disposePanel).toHaveBeenCalled();
  });

  const startsIn = (mode: string) =>
    agy({
      'session/new': () => ({
        sessionId: 's',
        models: { currentModelId: 'm', availableModels: [{ modelId: 'm' }] },
        modes: {
          currentModeId: mode,
          availableModes: [{ id: 'default' }, { id: 'plan' }, { id: mode }],
        },
      }),
    });

  it.each(['auto', 'accept-edits', ''])(
    'CLIの既定が自動承認か分からないときは、ブラウザーからは既定のまま始めない: %j',
    async (mode) => {
      startsIn(mode);
      await expect(launch({ mode: '', canChoose: false })).rejects.toThrow('PlanかDefault');
      expect(calls('session/prompt')).toEqual([]);
      expect(bridge.disposePanel).toHaveBeenCalled();
    },
  );

  it('CLIの既定が自動承認でも、ブラウザーからPlanを選べば始め、VS Codeからは既定のまま始める', async () => {
    startsIn('auto');
    await expect(launch({ mode: 'plan', canChoose: false })).resolves.toBe('s');
    expect(calls('session/set_mode')).toEqual([{ sessionId: 's', modeId: 'plan' }]);
    await expect(launch({ mode: '', canChoose: true })).resolves.toBe('s');
    expect(calls('session/set_mode')).toHaveLength(1);
  });

  it('モデルの候補を取得している間は、同じフォルダーの要求でCLIを増やさない', async () => {
    const [first, second] = await Promise.all([
      chats.launchModels('test'),
      chats.launchModels('test'),
    ]);
    expect(second).toEqual(first);
    expect(bridge.cliModels).toHaveBeenCalledTimes(1);
    await chats.launchModels('test');
    expect(bridge.cliModels).toHaveBeenCalledTimes(2);
  });

  it('モデルの候補の取得に失敗しても次は取り直し、別のフォルダーとは結果を共有しない', async () => {
    bridge.cliModels.mockRejectedValueOnce(new Error('timeout'));
    await expect(chats.launchModels('test')).rejects.toThrow('timeout');
    await expect(chats.launchModels('test')).resolves.toEqual([]);
    bridge.cliModels.mockClear();
    await Promise.all([chats.launchModels('test'), chats.launchModels('other')]);
    expect(bridge.cliModels).toHaveBeenCalledTimes(2);
  });

  it.each(['session/new', 'session/set_model', 'session/set_mode'])(
    '使える状態になる前に失敗したら、理由を返して送らない: %s',
    async (method) => {
      agy({ [method]: () => Promise.reject(new Error('接続できない')) });
      await expect(launch()).rejects.toThrow('接続できない');
      expect(calls('session/prompt')).toEqual([]);
      expect(bridge.disposePanel).toHaveBeenCalled();
    },
  );

  it('ログインが必要なら案内を返す', async () => {
    agy({ 'session/new': () => Promise.reject(new Error('x ' + loginHint)) });
    await expect(launch()).rejects.toThrow(new Error(loginHint));
  });

  it('接続の途中でタブを閉じたら失敗にし、後から応答が来ても送らない', async () => {
    let reply: (value: unknown) => void = () => undefined;
    agy({ 'session/new': () => new Promise((resolve) => (reply = resolve)) });
    const result = expect(launch()).rejects.toThrow('タブが閉じられました');
    await vi.waitFor(() => expect(calls('session/new')).toHaveLength(1));
    bridge.closePanel?.();
    await result;
    reply({ sessionId: 's', models: { availableModels: [{ modelId: 'm' }] } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls('session/set_model')).toEqual([]);
    expect(calls('session/prompt')).toEqual([]);
  });

  it('設定を適用している間に信頼を失ったら、送らずに失敗にする', async () => {
    agy({ 'session/set_mode': () => (bridge.trusted = false) });
    await expect(launch()).rejects.toThrow('信頼済み');
    expect(calls('session/prompt')).toEqual([]);
  });

  it('期限までに使えるようにならなければ失敗にする', async () => {
    vi.useFakeTimers();
    agy({ 'session/new': () => new Promise(() => undefined) });
    const result = expect(launch()).rejects.toThrow('時間内に');
    await vi.advanceTimersByTimeAsync(LAUNCH_TIMEOUT_MS);
    await result;
    expect(bridge.disposePanel).toHaveBeenCalled();
  });

  it('選び直している時間は期限に数えない', async () => {
    vi.useFakeTimers();
    let pick: (value: unknown) => void = () => undefined;
    bridge.showQuickPick.mockReturnValue(new Promise((resolve) => (pick = resolve)));
    const result = launch({ model: 'cli-only' });
    await vi.waitFor(() => expect(bridge.showQuickPick).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(LAUNCH_TIMEOUT_MS * 3);
    pick({ id: 'm' });
    await expect(result).resolves.toBe('s');
  });

  it('選び直しが長引いたら、選択欄を閉じて失敗にし、後から選んでも始めない', async () => {
    vi.useFakeTimers();
    let pick: (value: unknown) => void = () => undefined;
    bridge.showQuickPick.mockReturnValue(new Promise((resolve) => (pick = resolve)));
    const result = expect(launch({ model: 'cli-only' })).rejects.toThrow('時間内に');
    await vi.waitFor(() => expect(bridge.showQuickPick).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(CHOICE_TIMEOUT_MS);
    await result;
    expect(bridge.showQuickPick.mock.calls[0]?.[2]).toEqual({ isCancellationRequested: true });
    pick({ id: 'm' });
    await vi.advanceTimersByTimeAsync(LAUNCH_TIMEOUT_MS);
    expect(bridge.request.mock.calls.map(([method]) => method)).not.toContain('session/prompt');
  });

  it('選び直しの途中でタブを閉じたら、選択欄も閉じて失敗にする', async () => {
    bridge.showQuickPick.mockReturnValue(new Promise(() => undefined));
    const result = expect(launch({ model: 'cli-only' })).rejects.toThrow('タブが閉じられました');
    await vi.waitFor(() => expect(bridge.showQuickPick).toHaveBeenCalled());
    const token = bridge.showQuickPick.mock.calls[0]?.[2];
    expect(token).toEqual({ isCancellationRequested: false });
    bridge.closePanel?.();
    await result;
    expect(token).toEqual({ isCancellationRequested: true });
  });

  it('会話が先に閉じていれば、選択欄を出さない', async () => {
    const state = { model: 'base', mode: '', models: [{ id: 'base' }], modes: [] };
    const requested = { model: 'cli-only', mode: '' };
    await expect(
      resolveSidebarSettings(state as unknown as State, requested, AbortSignal.abort()),
    ).resolves.toBeUndefined();
    expect(bridge.showQuickPick).not.toHaveBeenCalled();
  });

  it('送信に失敗したら、会話は開いたまま指示を入力欄へ戻す', async () => {
    agy({ 'session/prompt': () => Promise.reject(new Error('送れない')) });
    await expect(launch()).resolves.toBe('s');
    bridge.receive?.({ type: 'ready' });
    await vi.waitFor(() => expect(posted('insert')).toEqual([{ type: 'insert', text: '依頼' }]));
    expect(bridge.disposePanel).not.toHaveBeenCalled();
  });

  it.each([{ trusted: false }, { hasCli: false }])(
    '始められないときはタブを作らない: %j',
    async (state) => {
      Object.assign(bridge, state);
      expect(chats.findLaunchProblem('test')).toBeTypeOf('string');
      await expect(launch()).rejects.toThrow();
      expect(bridge.createPanel).not.toHaveBeenCalled();
    },
  );
});
