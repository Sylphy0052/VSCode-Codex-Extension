import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { window, type ExtensionContext } from 'vscode';

import { AntigravityChats } from '../../src/antigravity/chat';
import { CHOICE_TIMEOUT_MS, LAUNCH_TIMEOUT_MS } from '../../src/antigravity/launch';
import { loginHint, type State } from '../../src/antigravity/protocol';
import { resolveSidebarSettings } from '../../src/antigravity/sidebar';
import { AutoModelStore } from '../../src/autoModelStore';
import { nodeFileSystem } from '../../src/session/nodeFileSystem';
import { AutoModelRunner } from '../../src/view/autoModelRunner';

const bridge = vi.hoisted(() => ({
  trusted: true,
  hasCli: true,
  createPanel: vi.fn(),
  disposePanel: vi.fn(),
  executeCommand: vi.fn(async () => undefined),
  activeTabGroup: undefined as unknown,
  closePanel: undefined as (() => void) | undefined,
  receive: undefined as ((message: unknown) => void) | undefined,
  postMessage: vi.fn(),
  showQuickPick: vi.fn(),
  request: vi.fn(),
  cancel: vi.fn(),
  acp: undefined as { running: boolean } | undefined,
  caps: {} as object,
  events: undefined as
    | {
        update(p: unknown): void;
        closed(text: string): void;
        permission(p: object, id: number): Promise<string | undefined>;
        question(p: object): Promise<unknown>;
      }
    | undefined,
  cliModels: vi.fn(async () => new Map()),
  prices: [] as unknown[],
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
    getConfiguration: () => ({
      get: (key: string) => (key === 'missionControl.tokenPrices' ? bridge.prices : undefined),
    }),
  },
  commands: { registerCommand: vi.fn(), executeCommand: bridge.executeCommand },
  TabInputText: class {
    constructor(readonly uri: unknown) {}
  },
  TabInputTextDiff: class {},
  TabInputCustom: class {},
  TabInputNotebook: class {},
  TabInputWebview: class {},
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
    tabGroups: {
      get activeTabGroup() {
        return bridge.activeTabGroup;
      },
      all: [],
    },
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
  readChatLoopEngineeringConfig: () => undefined,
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
    constructor(
      _file: string,
      _cwd: string,
      events: {
        update(p: unknown): void;
        closed(text: string): void;
        permission(p: object, id: number): Promise<string | undefined>;
        question(p: object): Promise<unknown>;
      },
    ) {
      bridge.events = events;
      bridge.acp = this;
    }
    initialize() {
      return bridge.caps;
    }
    request = bridge.request;
    cancel = bridge.cancel;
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
    Object.assign(bridge, { trusted: true, hasCli: true, activeTabGroup: undefined });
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

  it('背面で始めると、フォーカスを移さずに開き、見ていたタブを表示し直す（Issue #2439）', async () => {
    const { TabInputText } = await import('vscode');
    const uri = { fsPath: 'a.ts' };
    bridge.activeTabGroup = {
      viewColumn: 1,
      activeTab: { input: new TabInputText(uri as never), isPreview: false },
    };
    await expect(launch({ background: true })).resolves.toBe('s');
    expect(bridge.createPanel.mock.calls[0]?.[2]).toEqual({ viewColumn: 1, preserveFocus: true });
    expect(bridge.executeCommand).toHaveBeenCalledWith('vscode.open', uri, {
      viewColumn: 1,
      preserveFocus: true,
      preview: false,
    });
  });

  it('背面の指定が無ければ、見ていたタブを表示し直さない', async () => {
    const { TabInputText } = await import('vscode');
    bridge.activeTabGroup = {
      viewColumn: 1,
      activeTab: { input: new TabInputText({} as never), isPreview: false },
    };
    await launch();
    expect(bridge.createPanel.mock.calls[0]?.[2]).toBe(1);
    expect(bridge.executeCommand).not.toHaveBeenCalled();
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

  it('VS Codeで選んだ設定のまま始める案は、選び直しを求めずに自動承認の実行モードでも始める（Issue #2439）', async () => {
    agy({
      'session/new': () => ({
        sessionId: 's',
        models: { currentModelId: 'm', availableModels: [{ modelId: 'm' }] },
        modes: {
          currentModeId: 'default',
          availableModes: [{ id: 'default' }, { id: 'plan' }, { id: 'auto' }],
        },
      }),
    });
    await expect(launch({ mode: 'auto', canChoose: false, allowAnyMode: true })).resolves.toBe('s');
    expect(bridge.showQuickPick).not.toHaveBeenCalled();
    expect(calls('session/set_mode')).toEqual([{ sessionId: 's', modeId: 'auto' }]);
    expect(calls('session/prompt')).toEqual([
      { sessionId: 's', prompt: [{ type: 'text', text: '依頼' }] },
    ]);
  });

  it('VS Codeで選んだ設定のまま始める案でも、使えないモデルは選び直しを求めず失敗にする', async () => {
    await expect(
      launch({ model: 'cli-only', canChoose: false, allowAnyMode: true }),
    ).rejects.toThrow('利用できません');
    expect(bridge.showQuickPick).not.toHaveBeenCalled();
    expect(calls('session/prompt')).toEqual([]);
  });

  it('VS Codeで選んだ設定のまま始める案でも、会話に無い実行モードは選び直しを求めず失敗にする', async () => {
    await expect(
      launch({ mode: 'cli-only', canChoose: false, allowAnyMode: true }),
    ).rejects.toThrow('利用できません');
    expect(bridge.showQuickPick).not.toHaveBeenCalled();
    expect(calls('session/set_mode')).toEqual([]);
    expect(calls('session/prompt')).toEqual([]);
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

describe('一覧からのAntigravityのタブの操作（Issue #2654）', () => {
  const target = { threadId: 's', cwd: 'test' };
  let chats: AntigravityChats;
  let endTurn: ((result: object) => void)[];
  let operation = 0;
  const changed = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    Object.assign(bridge, {
      trusted: true,
      hasCli: true,
      caps: { promptCapabilities: { image: true } },
    });
    endTurn = [];
    agy({ 'session/prompt': () => new Promise((resolve) => endTurn.push(resolve)) });
    chats = new AntigravityChats(
      { subscriptions: [], extensionUri: {} } as unknown as ExtensionContext,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
    );
    chats.onSessionsChanged = changed;
    await chats.launch({
      cwd: 'test',
      model: 'base',
      mode: 'default',
      prompt: '',
      draft: '',
      canChoose: false,
    });
    bridge.receive?.({ type: 'ready' });
    await vi.waitFor(() => expect(posted('state').length).toBeGreaterThan(0));
    bridge.postMessage.mockClear();
    changed.mockClear();
  });
  afterEach(() => {
    bridge.caps = {};
  });

  const send = (patch: object = {}) =>
    chats.controlFromList({
      ...target,
      action: 'send',
      text: '指示',
      model: 'base',
      mode: 'default',
      operationId: `op-${String((operation += 1))}`,
      ...patch,
    });
  const change = (setting: 'model' | 'mode', value: string) =>
    chats.controlFromList({ ...target, action: 'changeSetting', setting, value });
  const interrupt = () => chats.controlFromList({ ...target, action: 'interrupt' });
  const row = () => chats.missionControlSessions()[0];
  const finish = async (stopReason = 'end_turn') => {
    endTurn.shift()?.({ stopReason });
    await vi.waitFor(() => expect(posted('end').length).toBeGreaterThan(0));
  };
  const prompts = () =>
    (calls('session/prompt') as { prompt: { type: string; text?: string }[] }[]).map(
      ({ prompt }) => prompt,
    );
  const image = { type: 'paste', name: 'a.png', url: 'data:image/png;base64,iVBORw0KGgo=' };

  it('行に種別・モデル・実行モードを載せる', () => {
    expect(row()).toMatchObject({
      threadId: 's',
      cwd: 'test',
      running: false,
      model: 'base',
      mode: 'default',
      tab: { queued: 0, isStopping: false, models: [{ id: 'base' }, { id: 'm' }] },
    });
  });

  it('待機中の送信は応答の終わりを待たずに返り、開始と終了を一覧へ知らせる', async () => {
    await expect(send()).resolves.toEqual({ outcome: 'sent', isRepeat: false });
    expect(prompts()).toEqual([[{ type: 'text', text: '指示' }]]);
    expect(row()?.running).toBe(true);
    expect(changed).toHaveBeenCalled();
    changed.mockClear();
    await finish();
    expect(row()?.running).toBe(false);
    expect(changed).toHaveBeenCalled();
  });

  describe('質問と承認の待ち（Issue #2877）', () => {
    const allow = { kind: 'allow_once', optionId: 'yes' };
    const askQuestion = () =>
      bridge.events?.question({
        sessionId: 's',
        mode: 'form',
        toolCallId: 'q',
        message: '色は?',
        requestedSchema: {
          type: 'object',
          properties: { color: { type: 'string', enum: ['red', 'blue'] } },
          required: ['color'],
        },
      });
    /** 確認画面を開いたままにする。返す関数で利用者の答えを渡す。 */
    const askPermission = () => {
      let answer: (choice: string | undefined) => void = () => undefined;
      vi.mocked(window.showWarningMessage).mockReturnValueOnce(
        new Promise<string | undefined>((resolve) => (answer = resolve)) as never,
      );
      const result = bridge.events?.permission(
        { sessionId: 's', toolCall: { toolCallId: 't', title: 'npm test' }, options: [allow] },
        1,
      );
      return { answer: (choice: string | undefined) => answer(choice), result };
    };
    const kinds = () => row()?.waiting?.map(({ kind }) => kind);

    it('同時に待っている質問と承認を分けて載せ、質問だけ答えると承認が残る', async () => {
      await send();
      expect(kinds()).toEqual([]);
      const asked = askQuestion();
      const { answer, result } = askPermission();
      expect(row()?.waiting).toEqual([
        expect.objectContaining({
          kind: 'codexPrompt',
          summary: expect.stringContaining('色は?') as string,
        }),
        expect.objectContaining({ kind: 'toolApproval', summary: 'npm test' }),
      ]);
      changed.mockClear();
      bridge.receive?.({
        type: 'answer',
        id: row()?.waiting?.[0]?.id,
        submission: { action: 'submit', values: { color: ['blue'] } },
      });
      await expect(asked).resolves.toEqual({ action: 'accept', content: { color: 'blue' } });
      expect(kinds()).toEqual(['toolApproval']);
      expect(changed).toHaveBeenCalled();
      changed.mockClear();
      answer('今回だけ許可');
      await expect(result).resolves.toBe('yes');
      expect(kinds()).toEqual([]);
      expect(row()?.running).toBe(true);
      expect(changed).toHaveBeenCalled();
    });

    it('待ち始めたことを一覧へ知らせる', async () => {
      await send();
      changed.mockClear();
      void askQuestion();
      expect(changed).toHaveBeenCalledTimes(1);
      askPermission();
      expect(changed).toHaveBeenCalledTimes(2);
    });

    it('中断したら、確認画面が残っていても待ちから外して知らせる', async () => {
      await send();
      askPermission();
      expect(kinds()).toEqual(['toolApproval']);
      changed.mockClear();
      await interrupt();
      expect(kinds()).toEqual([]);
      expect(changed).toHaveBeenCalled();
    });
  });

  it('応答中の送信は待ち行列へ入れ、応答が終わってから送る', async () => {
    await send();
    await expect(send({ text: '次' })).resolves.toMatchObject({ outcome: 'queued' });
    expect(prompts()).toHaveLength(1);
    expect(row()?.tab?.queued).toBe(1);
    bridge.events?.update({
      sessionId: 's',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完了' } },
    });
    await finish();
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(prompts()).toEqual([[{ type: 'text', text: '指示' }], [{ type: 'text', text: '次' }]]);
    expect(row()?.tab?.queued).toBe(0);
  });

  it('同じ操作IDの2回目は送らず、1回目の結果を返す', async () => {
    await send({ operationId: 'same' });
    await expect(send({ operationId: 'same' })).resolves.toEqual({
      outcome: 'sent',
      isRepeat: true,
    });
    expect(prompts()).toHaveLength(1);
    expect(row()?.tab?.queued).toBe(0);
  });

  it('同時に届いた同じ送信も1回だけ送り、断った結果も使い回す', async () => {
    await Promise.all([send({ operationId: 'twin' }), send({ operationId: 'twin' })]);
    expect(prompts()).toHaveLength(1);
    await finish();
    await expect(send({ operationId: 'no', model: 'm' })).rejects.toThrow('タブ側で変わりました');
    await expect(send({ operationId: 'no' })).rejects.toThrow('タブ側で変わりました');
    expect(prompts()).toHaveLength(1);
  });

  it('引用の印がある本文は、照合を通した本文だけを送り、照合が無ければ断る（Issue #2716）', async () => {
    const text = '前\n[[ref:x@1]] 題名\n本文\n[[/ref:x]]';
    await expect(send({ text })).rejects.toThrow('参照資料の引用を含む本文');
    expect(prompts()).toHaveLength(0);
    const request = {
      ...target,
      action: 'send' as const,
      text,
      model: 'base',
      mode: 'default',
      operationId: 'cited',
    };
    const prepare = vi.fn(() => '照合した本文');
    await chats.controlFromList(request, prepare);
    // 届き直しは送らないので、照合もしない
    await expect(chats.controlFromList(request, prepare)).resolves.toMatchObject({
      isRepeat: true,
    });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(text);
    expect(prompts()).toHaveLength(1);
    expect(JSON.stringify(prompts())).toContain('照合した本文');
    expect(JSON.stringify(prompts())).not.toContain('[[ref:');
  });

  it('タブの未送信の画像は送らず、タブに残す', async () => {
    bridge.receive?.(image);
    await vi.waitFor(() => expect(posted('attachments')).toHaveLength(1));
    await send();
    expect(prompts()[0]).toEqual([{ type: 'text', text: '指示' }]);
    expect(posted('attachments')).toHaveLength(1);
    // 応答中は、待ち行列へ入れると画像の扱いが決まらないので断る
    await expect(send({ text: '次' })).rejects.toThrow('未送信の画像');
    await finish();
    bridge.receive?.({ type: 'send', text: 'タブから', model: 'base', mode: 'default' });
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(prompts()[1]?.map(({ type }) => type)).toEqual(['text', 'image']);
  });

  describe('画像を添えた送信（Issue #2717）', () => {
    const png = (name: string, data = 'iVBORw0KGgo=') => ({
      name,
      dataUrl: `data:image/png;base64,${data}`,
    });
    const names = () =>
      (posted('attachments').at(-1) as { items: { name: string }[] }).items.map(({ name }) => name);

    it('本文と画像を順に送り、枚数を会話へ出し、タブの未送信の画像には触れない', async () => {
      bridge.receive?.(image);
      await vi.waitFor(() => expect(posted('attachments')).toHaveLength(1));
      await send({ attachments: [png('1.png', 'AAAA'), png('2.png', 'BBBB')] });
      expect(prompts()).toEqual([
        [
          { type: 'text', text: '指示' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
          { type: 'image', data: 'BBBB', mimeType: 'image/png' },
        ],
      ]);
      expect(posted('sent')).toEqual([{ type: 'sent', text: '指示', images: 2 }]);
      const { items } = await chats.turnsFromList(target);
      expect(items.map(({ text }) => text)).toEqual(['指示\n\n（画像2枚）']);
      expect(names()).toEqual(['a.png']);
    });

    it('画像を受け取れない会話では、画面を通らない要求も断る', async () => {
      bridge.closePanel?.();
      Object.assign(bridge, { caps: {} });
      await chats.launch({
        cwd: 'test',
        model: 'base',
        mode: 'default',
        prompt: '',
        draft: '',
        canChoose: false,
      });
      bridge.receive?.({ type: 'ready' });
      await vi.waitFor(() =>
        expect(chats.missionControlSessions().map((s) => s.tab?.acceptsImages)).toEqual([false]),
      );
      await expect(send({ attachments: [png('1.png')] })).rejects.toThrow(
        'この会話は画像を受け取れません',
      );
      expect(prompts()).toEqual([]);
    });

    it('応答中は待ち行列にも割り込みにも入れずに断る', async () => {
      await send();
      const attachments = [png('1.png')];
      await expect(send({ attachments })).rejects.toThrow('応答中は画像を付けて送れません');
      await expect(send({ attachments, sendMode: 'interrupt' })).rejects.toThrow('応答中は画像');
      expect(row()?.tab?.queued).toBe(0);
      expect(bridge.cancel).not.toHaveBeenCalled();
    });

    it('1枚でも受けられない画像があれば、何も送らずに名前と理由を返す', async () => {
      const attachments = [
        png('ok.png'),
        { name: 'x.svg', dataUrl: 'data:image/svg+xml;base64,A' },
      ];
      await expect(send({ attachments })).rejects.toThrow('x.svg: image/svg+xml は送れません');
      expect(prompts()).toEqual([]);
    });

    it('送信が失敗したら本文と画像をタブの入力欄へ戻し、空きが無く戻せない画像は名前を知らせる', async () => {
      agy({ 'session/prompt': () => Promise.reject(new Error('送れない')) });
      for (let i = 0; i < 4; i += 1) bridge.receive?.(image);
      await vi.waitFor(() => expect(posted('attachments')).toHaveLength(4));
      await send({ attachments: [png('戻る.png'), png('戻らない.png')] });
      await vi.waitFor(() => expect(posted('insert')).toEqual([{ type: 'insert', text: '指示' }]));
      expect(names()).toEqual(['a.png', 'a.png', 'a.png', 'a.png', '戻る.png']);
      const errors = JSON.stringify(posted('error'));
      expect(errors).toContain('送れない');
      expect(errors).toContain('戻らない.png');
      expect(errors).not.toContain('戻る.png');
    });
  });

  it('設定がタブ側で変わっていたら送らず、タブの入力欄へも入れない', async () => {
    await change('model', 'm');
    await expect(send()).rejects.toThrow('タブ側で変わりました');
    await expect(send({ model: 'm', mode: 'plan' })).rejects.toThrow('タブ側で変わりました');
    expect(prompts()).toEqual([]);
    expect(posted('insert')).toEqual([]);
  });

  it('待機中はモデルと実行モードを変え、変えた値で次を送る', async () => {
    await change('model', 'm');
    await change('mode', 'plan');
    expect(calls('session/set_model')).toEqual([{ sessionId: 's', modelId: 'm' }]);
    expect(calls('session/set_mode')).toEqual([{ sessionId: 's', modeId: 'plan' }]);
    expect(row()).toMatchObject({ model: 'm', mode: 'plan' });
    await expect(send({ model: 'm', mode: 'plan' })).resolves.toMatchObject({ outcome: 'sent' });
  });

  it('応答中の設定の変更と、候補に無い値は断る', async () => {
    await expect(change('model', 'unknown')).rejects.toThrow('選べない値');
    await send();
    await expect(change('model', 'm')).rejects.toThrow('応答中');
    await expect(change('mode', 'plan')).rejects.toThrow('応答中');
    expect(calls('session/set_model')).toEqual([]);
    expect(calls('session/set_mode')).toEqual([]);
  });

  it('CLIが断った設定の変更は、失敗として返す', async () => {
    agy({ 'session/set_model': () => Promise.reject(new Error('使えないモデル')) });
    await expect(change('model', 'm')).rejects.toThrow('使えないモデル');
    expect(row()?.model).toBe('');
  });

  describe('採用経路（#2405）', () => {
    const origins = (key: 'model' | 'mode') =>
      (posted('state').at(-1) as { state: State }).state.origins?.[key].map(
        ({ origin, value, state }) => [origin, value, state],
      );

    it('起動画面の指定と変更の経路を新しい順に送り、同じ値でも採用元を移す', async () => {
      await change('model', 'base');
      expect(origins('model')).toEqual([
        ['list', 'base', 'winner'],
        ['launch', 'base', 'shadowed'],
        ['cliDefault', 'base', 'shadowed'],
      ]);
      bridge.receive?.({ type: 'mode', id: 'plan' });
      await vi.waitFor(() =>
        expect(origins('mode')?.[0]).toEqual(['conversation', 'plan', 'winner']),
      );
      bridge.events?.update({
        sessionId: 's',
        update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
      });
      expect(origins('mode')).toEqual([
        ['cliNotice', 'default', 'winner'],
        ['conversation', 'plan', 'shadowed'],
        ['launch', 'default', 'shadowed'],
        ['cliDefault', 'default', 'shadowed'],
      ]);
    });

    it('自分の変更をCLIが通知で返しても、CLIの変更として重ねない', async () => {
      agy({
        'session/set_mode': () => {
          bridge.events?.update({
            sessionId: 's',
            update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
          });
          return {};
        },
      });
      await change('mode', 'plan');
      expect(origins('mode')).toEqual([
        ['list', 'plan', 'winner'],
        ['launch', 'default', 'shadowed'],
        ['cliDefault', 'default', 'shadowed'],
      ]);
    });

    it('CLIが断った変更は失敗を採用にし、値を未確認にする', async () => {
      agy({ 'session/set_model': () => Promise.reject(new Error('使えないモデル')) });
      await expect(change('model', 'm')).rejects.toThrow('使えないモデル');
      expect(origins('model')?.[0]).toEqual(['failed', '', 'winner']);
    });
  });

  it('設定の変更中は、送信も設定の変更も断る', async () => {
    let done: (value: object) => void = () => undefined;
    agy({ 'session/set_model': () => new Promise((resolve) => (done = resolve)) });
    const changing = change('model', 'm');
    await expect(send()).rejects.toThrow('設定の変更中');
    await expect(change('mode', 'plan')).rejects.toThrow('設定の変更中');
    done({});
    await changing;
    expect(prompts()).toEqual([]);
  });

  it('応答中だけ中断でき、止まるまでは断り、止まったら次を送れる', async () => {
    await expect(interrupt()).rejects.toThrow('応答していない');
    await send();
    await interrupt();
    expect(bridge.cancel).toHaveBeenCalledWith('s');
    expect(row()?.tab?.isStopping).toBe(true);
    await expect(send()).rejects.toThrow('停止の処理中');
    await expect(interrupt()).rejects.toThrow('停止の処理中');
    expect(bridge.cancel).toHaveBeenCalledTimes(1);
    await finish('cancelled');
    await expect(send()).resolves.toMatchObject({ outcome: 'sent' });
    expect(prompts()).toHaveLength(2);
  });

  describe('次の1件の割り込み（Issue #2400）', () => {
    const texts = () => prompts().map((prompt) => prompt[0]?.text);

    it('応答を止め、止まったのを確かめてから割り込みの1件だけを先に送り、待ち行列は後に残す', async () => {
      await send({ text: 'A' });
      await send({ text: 'B' });
      await expect(send({ text: 'C', sendMode: 'interrupt' })).resolves.toEqual({
        outcome: 'interrupting',
        isRepeat: false,
      });
      expect(bridge.cancel).toHaveBeenCalledTimes(1);
      expect(row()?.tab).toMatchObject({ queued: 1, isStopping: true, hasInterrupt: true });
      // 取消を求めただけでは送らない
      expect(texts()).toEqual(['A']);
      await finish('cancelled');
      await vi.waitFor(() => expect(texts()).toEqual(['A', 'C']));
      expect(row()?.tab).toMatchObject({ queued: 1, isStopping: false, hasInterrupt: false });
      // 待ち行列の指示は入力欄へ戻さない
      expect(posted('insert')).toEqual([]);
      bridge.postMessage.mockClear();
      bridge.events?.update({
        sessionId: 's',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完了' } },
      });
      await finish();
      await vi.waitFor(() => expect(texts()).toEqual(['A', 'C', 'B']));
      expect(row()?.tab?.queued).toBe(0);
    });

    it('次の送信には割り込みが残らず、既定の待ち行列へ入る', async () => {
      await send({ text: 'A' });
      await send({ text: 'C', sendMode: 'interrupt' });
      await finish('cancelled');
      await vi.waitFor(() => expect(texts()).toEqual(['A', 'C']));
      await expect(send({ text: 'D' })).resolves.toMatchObject({ outcome: 'queued' });
      expect(bridge.cancel).toHaveBeenCalledTimes(1);
    });

    it('同じ操作IDが二度届いても、止めるのも送るのも1回だけ', async () => {
      await send({ text: 'A' });
      const twice = await Promise.all([
        send({ text: 'C', sendMode: 'interrupt', operationId: 'int' }),
        send({ text: 'C', sendMode: 'interrupt', operationId: 'int' }),
      ]);
      expect(twice.map(({ outcome }) => outcome)).toEqual(['interrupting', 'interrupting']);
      expect(bridge.cancel).toHaveBeenCalledTimes(1);
      await finish('cancelled');
      await vi.waitFor(() => expect(texts()).toEqual(['A', 'C']));
      await expect(
        send({ text: 'C', sendMode: 'interrupt', operationId: 'int' }),
      ).resolves.toMatchObject({ outcome: 'interrupting', isRepeat: true });
      expect(texts()).toEqual(['A', 'C']);
      expect(bridge.cancel).toHaveBeenCalledTimes(1);
    });

    it('停止を待つ間の2件目の割り込みは断る', async () => {
      await send({ text: 'A' });
      await send({ text: 'C', sendMode: 'interrupt' });
      await expect(send({ text: 'E', sendMode: 'interrupt' })).rejects.toThrow('停止の処理中');
      await finish('cancelled');
      await vi.waitFor(() => expect(texts()).toEqual(['A', 'C']));
    });

    it('応答していなければ、割り込みでもそのまま送る', async () => {
      await expect(send({ text: 'A', sendMode: 'interrupt' })).resolves.toMatchObject({
        outcome: 'sent',
      });
      expect(bridge.cancel).not.toHaveBeenCalled();
      expect(texts()).toEqual(['A']);
    });

    it('送れない指示のためには応答を止めない', async () => {
      await send({ text: 'A' });
      await expect(send({ text: 'C', sendMode: 'interrupt', model: 'm' })).rejects.toThrow(
        'タブ側で変わりました',
      );
      bridge.receive?.(image);
      await vi.waitFor(() => expect(posted('attachments')).toHaveLength(1));
      await expect(send({ text: 'C', sendMode: 'interrupt' })).rejects.toThrow('未送信の画像');
      expect(bridge.cancel).not.toHaveBeenCalled();
      expect(row()?.tab?.hasInterrupt).toBe(false);
    });

    it('停止の応答がend_turnで返っても、割り込みの1件を1回だけ送り、待ち行列はその後に送る', async () => {
      await send({ text: 'A' });
      await send({ text: 'B' });
      await send({ text: 'C', sendMode: 'interrupt' });
      await finish();
      await vi.waitFor(() => expect(texts()).toEqual(['A', 'C']));
      bridge.postMessage.mockClear();
      bridge.events?.update({
        sessionId: 's',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完了' } },
      });
      await finish();
      await vi.waitFor(() => expect(texts()).toEqual(['A', 'C', 'B']));
      bridge.postMessage.mockClear();
      await finish();
      expect(texts()).toEqual(['A', 'C', 'B']);
      expect(posted('insert')).toEqual([]);
    });

    it('停止の後にCLIとの接続が切れていたら送らず、割り込みの指示を入力欄へ戻す', async () => {
      await send({ text: 'A' });
      await send({ text: 'C', sendMode: 'interrupt' });
      bridge.acp!.running = false;
      endTurn.shift()?.({ stopReason: 'cancelled' });
      await vi.waitFor(() => expect(posted('insert')).toEqual([{ type: 'insert', text: 'C' }]));
      expect(posted('error')).toContainEqual({
        type: 'error',
        text: 'CLIとの接続が切れたため、割り込みの指示を入力欄に戻しました。',
      });
      expect(texts()).toEqual(['A']);
      expect(row()).toBeUndefined();
    });

    it('割り込みの1件の送信に失敗したら、その指示と待ち行列を順に入力欄へ戻す', async () => {
      await send({ text: 'A' });
      await send({ text: 'B' });
      await send({ text: 'C', sendMode: 'interrupt' });
      agy({
        'session/prompt': () => Promise.reject(new Error('送れません')),
      });
      await finish('cancelled');
      await vi.waitFor(() =>
        expect(posted('insert')).toEqual([
          { type: 'insert', text: 'C' },
          { type: 'insert', text: 'B' },
        ]),
      );
      expect(texts()).toEqual(['A', 'C']);
      expect(row()?.tab).toMatchObject({ queued: 0, hasInterrupt: false });
    });

    it('停止の後にタブを閉じたら、割り込みの1件は送らない', async () => {
      await send({ text: 'A' });
      await send({ text: 'C', sendMode: 'interrupt' });
      bridge.closePanel?.();
      endTurn.shift()?.({ stopReason: 'cancelled' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(texts()).toEqual(['A']);
    });
  });

  it('ループの実行中は、応答の合間でも送信と設定の変更を断る', async () => {
    bridge.receive?.({
      type: 'startLoop',
      plan: { initialPrompt: '始めて', continuePrompt: '続けて', maxIterations: 3 },
    });
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    await expect(send()).rejects.toThrow('ループの実行中');
    // 一時停止にして、応答は無いがループは続いている状態にする
    bridge.receive?.({ type: 'pauseLoop' });
    await finish();
    expect(row()?.running).toBe(false);
    await expect(send()).rejects.toThrow('ループの実行中');
    await expect(change('model', 'm')).rejects.toThrow('ループの実行中');
    expect(prompts()).toHaveLength(1);
  });

  it('CLI側で変わった実行モードを一覧へ知らせる', () => {
    bridge.events?.update({
      sessionId: 's',
      update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
    });
    expect(row()?.mode).toBe('plan');
    expect(changed).toHaveBeenCalled();
  });

  it('信頼を外したフォルダー、閉じたタブ、別の会話への操作は断る', async () => {
    await expect(send({ threadId: 'other' })).rejects.toThrow('見つかりません');
    await expect(send({ cwd: 'other' })).rejects.toThrow('見つかりません');
    bridge.trusted = false;
    await expect(send()).rejects.toThrow();
    await expect(chats.controlFromList({ ...target, action: 'reveal' })).rejects.toThrow();
    bridge.trusted = true;
    bridge.closePanel?.();
    await expect(send()).rejects.toThrow('見つかりません');
    expect(prompts()).toEqual([]);
  });
});

describe('Antigravityの会話のモデルの自動選択（Issue #2426）', () => {
  const target = { threadId: 's', cwd: 'test' };
  let chats: AntigravityChats;
  let endTurn: ((result: object) => void)[];
  let operation = 0;
  /** 今の`base`は許可リストの外。`lite`と`pro`を許可し、単価は`lite`が安い（1Mトークンあたり）。 */
  const replies = (overrides: Record<string, () => unknown> = {}) =>
    agy({
      'session/new': () => ({
        sessionId: 's',
        models: {
          currentModelId: 'base',
          availableModels: [{ modelId: 'base' }, { modelId: 'lite' }, { modelId: 'pro' }],
        },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      }),
      'session/prompt': () => new Promise((resolve) => endTurn.push(resolve)),
      ...overrides,
    });

  beforeEach(async () => {
    vi.clearAllMocks();
    Object.assign(bridge, {
      trusted: true,
      hasCli: true,
      caps: { promptCapabilities: { image: true } },
    });
    bridge.prices = [
      { model: 'lite', effectiveFrom: '2000-01-01', currency: 'USD', input: 1, output: 1 },
      { model: 'pro', effectiveFrom: '2000-01-01', currency: 'USD', input: 10, output: 10 },
    ];
    endTurn = [];
    replies();
    chats = new AntigravityChats(
      { subscriptions: [], extensionUri: {} } as unknown as ExtensionContext,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
    );
    chats.autoModelStore = new AutoModelStore();
    await chats.launch({
      cwd: 'test',
      model: 'base',
      mode: 'default',
      prompt: '',
      draft: '',
      canChoose: false,
    });
    bridge.receive?.({ type: 'ready' });
    await vi.waitFor(() => expect(posted('state').length).toBeGreaterThan(0));
    bridge.postMessage.mockClear();
  });
  afterEach(() => {
    bridge.caps = {};
    bridge.prices = [];
  });

  const send = (model = 'base') =>
    chats.controlFromList({
      ...target,
      action: 'send',
      text: '指示',
      model,
      mode: 'default',
      operationId: `auto-${String((operation += 1))}`,
    });
  const enable = (amount = 1, light = 'lite', heavy = 'pro') =>
    chats.controlFromList({
      ...target,
      action: 'changeSetting',
      setting: 'autoModel',
      value: { light, heavy, amount },
    });
  const row = () => chats.missionControlSessions()[0];
  const autoModel = () => row()?.tab?.autoModel;
  const prompts = () => calls('session/prompt');
  const finish = (usage?: object) => endTurn.shift()?.({ stopReason: 'end_turn', usage });

  it('有効にすると、送る前に許可した軽い作業用へ切り替えてから送り、履歴と採用経路に残す', async () => {
    await expect(enable()).resolves.toMatchObject({ outcome: 'done' });
    expect(autoModel()?.settings).toEqual({
      light: 'lite',
      heavy: 'pro',
      budget: { amount: 1, currency: 'USD' },
    });
    await send();
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    const order = bridge.request.mock.calls
      .map(([method]) => method)
      .filter((method) => method === 'session/set_model' || method === 'session/prompt');
    expect(order).toEqual(['session/set_model', 'session/prompt']);
    expect(calls('session/set_model')).toEqual([{ sessionId: 's', modelId: 'lite' }]);
    expect(row()?.model).toBe('lite');
    const states = posted('state') as { state: State }[];
    const origins = states.at(-1)?.state.origins?.model ?? [];
    expect(origins.find((source) => source.state === 'winner')).toMatchObject({
      origin: 'autoModel',
      value: 'lite',
    });
    finish();
    await vi.waitFor(() =>
      expect(autoModel()?.history[0]).toMatchObject({
        kind: 'use',
        model: 'lite',
        reason: '作業の分類に対応していない会話のため、軽い作業用を優先',
      }),
    );
  });

  it('単価の無いモデルと、会話で選べないモデルでは有効にしない', async () => {
    bridge.prices = bridge.prices.slice(0, 1);
    await expect(enable()).rejects.toThrow('tokenPrices');
    await expect(enable(1, 'lite', 'unknown')).rejects.toThrow('使えるモデルの一覧にありません');
    expect(autoModel()?.settings).toBeUndefined();
  });

  it('上限額に収まらなければ送らず、本文をタブの入力欄へ戻して理由を残す', async () => {
    await enable(0.001);
    await send();
    await vi.waitFor(() => expect(autoModel()?.history[0]).toMatchObject({ kind: 'stop' }));
    expect(prompts()).toEqual([]);
    expect(calls('session/set_model')).toEqual([]);
    expect(posted('insert')).toEqual([{ type: 'insert', text: '指示' }]);
  });

  it('上限額に収まらなければ、レビュー指摘は送れなかったと返す（Issue #2718）', async () => {
    await enable(0.001);
    await expect(chats.sendReviewFeedback('s', '指摘')).resolves.toEqual({
      result: 'deliveryFailed',
    });
    expect(prompts()).toEqual([]);
    expect(posted('insert')).toEqual([{ type: 'insert', text: '指摘' }]);
  });

  it('モデルを選ぶ間に手入力の応答が始まったら、指摘を送らず送れなかったと返す（Issue #2718）', async () => {
    await enable();
    let choose: (value: unknown) => void = () => undefined;
    const prepare = vi
      .spyOn(AutoModelRunner.prototype, 'prepare')
      .mockReturnValueOnce(new Promise((resolve) => (choose = resolve as typeof choose)))
      .mockResolvedValue({
        kind: 'send',
        onSent: async () => undefined,
        onFailed: async () => undefined,
      } as never);
    const results: unknown[] = [];
    const sending = chats.sendReviewFeedback('s', '指摘').then((result) => results.push(result));
    bridge.receive?.({ type: 'send', text: '手入力', model: 'base', mode: 'default' });
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    bridge.events?.update({
      sessionId: 's',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '回答' } },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(results).toEqual([]);
    const onFailed = vi.fn(async () => undefined);
    choose({ kind: 'send', onSent: async () => undefined, onFailed });
    await sending;
    prepare.mockRestore();
    expect(results).toEqual([{ result: 'deliveryFailed' }]);
    expect(onFailed).toHaveBeenCalledOnce();
    expect(prompts()).toHaveLength(1);
    expect(posted('insert')).toEqual([{ type: 'insert', text: '指摘' }]);
    finish();
  });

  it('担当が移った会話と、モードの選び直しが要る会話は、指摘の送り先に出さない（Issue #2718）', () => {
    expect(chats.reviewSessions()).toHaveLength(1);
    const refusal = vi.fn(() => '担当は別のCLIへ移りました');
    Object.assign(chats, { takeoverOwners: { refusal } });
    expect(chats.reviewSessions()).toEqual([]);
    delete chats.takeoverOwners;
    expect(chats.reviewSessions()).toHaveLength(1);
    bridge.events?.update({
      sessionId: 's',
      update: { sessionUpdate: 'current_mode_update', currentModeId: '一覧に無いモード' },
    });
    expect(chats.reviewSessions()).toEqual([]);
  });

  it('モデルを選んでいる間は、次のレビュー指摘を断る（Issue #2718）', async () => {
    let switched: (value: object) => void = () => undefined;
    replies({ 'session/set_model': () => new Promise((resolve) => (switched = resolve)) });
    await enable();
    const first = chats.sendReviewFeedback('s', '先');
    await expect(chats.sendReviewFeedback('s', '後')).resolves.toEqual({
      result: 'sessionUnavailable',
    });
    await vi.waitFor(() => expect(calls('session/set_model')).toHaveLength(1));
    switched({});
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    finish();
    await expect(first).resolves.toEqual({ result: 'sent' });
    expect(posted('insert')).toEqual([]);
  });

  it('上限額で止めたら、一覧から添えた画像もタブの入力欄へ戻す（Issue #2717）', async () => {
    await enable(0.001);
    await chats.controlFromList({
      ...target,
      action: 'send',
      text: '指示',
      model: 'base',
      mode: 'default',
      operationId: 'with-image',
      attachments: [{ name: '図.png', dataUrl: 'data:image/png;base64,AAAA' }],
    });
    await vi.waitFor(() =>
      expect(posted('attachments')).toMatchObject([{ items: [{ name: '図.png' }] }]),
    );
    expect(posted('insert')).toEqual([{ type: 'insert', text: '指示' }]);
    expect(prompts()).toEqual([]);
  });

  describe('モデルを選んでいる間（Issue #2717）', () => {
    const withImage = (operationId: string) =>
      chats.controlFromList({
        ...target,
        action: 'send',
        text: '指示',
        model: 'base',
        mode: 'default',
        operationId,
        attachments: [{ name: '図.png', dataUrl: 'data:image/png;base64,AAAA' }],
      });

    it('送れなくなったら、本文と画像をタブの入力欄へ戻して理由を出す', async () => {
      // モデルを切り替えている間に、作業フォルダーの信頼が外れる
      replies({ 'session/set_model': () => ((bridge.trusted = false), {}) });
      await enable();
      await withImage('lost-trust');
      await vi.waitFor(() => expect(posted('error')).toHaveLength(1));
      expect(posted('insert')).toEqual([{ type: 'insert', text: '指示' }]);
      expect(posted('attachments')).toMatchObject([{ items: [{ name: '図.png' }] }]);
      expect(prompts()).toEqual([]);
    });

    it('モデルを選ぶ処理が例外で終わっても、本文と画像を入力欄へ戻す', async () => {
      await enable();
      const prepare = vi
        .spyOn(AutoModelRunner.prototype, 'prepare')
        .mockRejectedValueOnce(new Error('設定を保存できません'));
      await withImage('prepare-failed');
      await vi.waitFor(() => expect(posted('error')).toHaveLength(1));
      prepare.mockRestore();
      expect(posted('insert')).toEqual([{ type: 'insert', text: '指示' }]);
      expect(posted('attachments')).toMatchObject([{ items: [{ name: '図.png' }] }]);
      expect(prompts()).toEqual([]);
    });

    it('切り替えが終わるまで次の送信を断り、先の指示だけを送る', async () => {
      let switched: (value: object) => void = () => undefined;
      replies({ 'session/set_model': () => new Promise((resolve) => (switched = resolve)) });
      await enable();
      await withImage('first');
      await vi.waitFor(() => expect(calls('session/set_model')).toHaveLength(1));
      await expect(withImage('second')).rejects.toThrow('設定の変更中です');
      switched({});
      await vi.waitFor(() => expect(prompts()).toHaveLength(1));
      finish();
      expect(posted('insert')).toEqual([]);
    });
  });

  it('直前のターンの利用量を1ターン分として見積もる', async () => {
    await enable(1);
    await send();
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    // 軽い作業用でも2,000,000トークンなら2ドルで、上限の1ドルを超える
    finish({
      inputTokens: 2_000_000,
      cachedReadTokens: 0,
      outputTokens: 0,
      totalTokens: 2_000_000,
    });
    await vi.waitFor(() => expect(row()?.running).toBe(false));
    await send('lite');
    await vi.waitFor(() => expect(autoModel()?.history[0]).toMatchObject({ kind: 'stop' }));
    expect(prompts()).toHaveLength(1);
  });

  it('CLIが切り替えを断ったら送らない', async () => {
    replies({ 'session/set_model': () => Promise.reject(new Error('使えないモデル')) });
    await enable();
    await send();
    await vi.waitFor(() =>
      expect(autoModel()?.history[0]).toMatchObject({
        kind: 'stop',
        reason: expect.stringContaining('使えないモデル'),
      }),
    );
    expect(prompts()).toEqual([]);
    expect(posted('insert')).toEqual([{ type: 'insert', text: '指示' }]);
    // 断られたCLIは元のモデルのままなので、会話のモデルも元の値を示す
    expect(row()?.model).toBe('base');
  });

  it('切り替えた後に送信が失敗したら、元のモデルへ戻す', async () => {
    replies({ 'session/prompt': () => Promise.reject(new Error('送れない')) });
    await enable();
    await send();
    await vi.waitFor(() =>
      expect(calls('session/set_model')).toEqual([
        { sessionId: 's', modelId: 'lite' },
        { sessionId: 's', modelId: 'base' },
      ]),
    );
    expect(row()?.model).toBe('base');
  });

  it('手でモデルを変えたら解除し、次の送信はそのモデルのまま送る', async () => {
    await enable();
    await chats.controlFromList({
      ...target,
      action: 'changeSetting',
      setting: 'model',
      value: 'pro',
    });
    await vi.waitFor(() => expect(autoModel()?.history[0]).toMatchObject({ kind: 'off' }));
    expect(autoModel()?.settings).toBeUndefined();
    await send('pro');
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    expect(calls('session/set_model')).toEqual([{ sessionId: 's', modelId: 'pro' }]);
  });

  it('応答中に入れた待ち行列の指示は、選び直さずに今のモデルで送る', async () => {
    await send();
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    await enable();
    await expect(send()).resolves.toMatchObject({ outcome: 'queued' });
    // 応答の本文が無いターンの後は、待ち行列を送らない
    bridge.events?.update({
      sessionId: 's',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完了' } },
    });
    finish();
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(calls('session/set_model')).toEqual([]);
  });

  it('設定欄から解除できる', async () => {
    await enable();
    await chats.controlFromList({
      ...target,
      action: 'changeSetting',
      setting: 'autoModel',
      value: null,
    });
    expect(autoModel()?.settings).toBeUndefined();
    expect(autoModel()?.history[0]).toMatchObject({ kind: 'off' });
  });
});

describe('Antigravityの会話の自動圧縮のしきい値（Issue #2720）', () => {
  let chats: AntigravityChats;
  let endTurn: ((result: object) => void)[];
  let operation = 0;
  const DONE = { stopReason: 'end_turn', usage: { totalTokens: 10 } };

  beforeEach(async () => {
    vi.clearAllMocks();
    Object.assign(bridge, {
      trusted: true,
      hasCli: true,
      caps: { promptCapabilities: { image: true } },
    });
    endTurn = [];
    let opened = 0;
    agy({
      'session/new': () => ({
        sessionId: `s${String((opened += 1))}`,
        models: { currentModelId: 'base', availableModels: [{ modelId: 'base' }] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      }),
      'session/prompt': () => new Promise((resolve) => endTurn.push(resolve)),
    });
    chats = new AntigravityChats(
      { subscriptions: [], extensionUri: {} } as unknown as ExtensionContext,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
    );
    await open();
    notify({
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'compact' }],
    });
    bridge.postMessage.mockClear();
  });
  afterEach(() => {
    bridge.caps = {};
  });

  const open = async () => {
    bridge.postMessage.mockClear();
    await chats.launch({
      cwd: 'test',
      model: 'base',
      mode: 'default',
      prompt: '',
      draft: '',
      canChoose: false,
    });
    bridge.receive?.({ type: 'ready' });
    await vi.waitFor(() => expect(posted('state').length).toBeGreaterThan(0));
  };
  const notify = (update: object, sessionId = 's1') => bridge.events?.update({ sessionId, update });
  const row = (threadId = 's1') =>
    chats.missionControlSessions().find((session) => session.threadId === threadId);
  const compaction = (threadId?: string) => row(threadId)?.tab?.compaction;
  const setThreshold = (value: number | null) =>
    chats.controlFromList({
      threadId: 's1',
      cwd: 'test',
      action: 'changeSetting',
      setting: 'compactThreshold',
      value,
    });
  const send = (text = '指示') =>
    chats.controlFromList({
      threadId: 's1',
      cwd: 'test',
      action: 'send',
      text,
      model: 'base',
      mode: 'default',
      operationId: `compact-${String((operation += 1))}`,
    });
  const texts = () =>
    (calls('session/prompt') as { prompt: { text: string }[] }[]).map(
      ({ prompt }) => prompt[0]?.text,
    );
  const compactions = () => texts().filter((text) => text === '/compact').length;
  /** 応答の本文と使用率（%）を届け、ターンを終える。 */
  const answer = async (percent: number, result: object = DONE) => {
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完了' } });
    notify({ sessionUpdate: 'usage_update', used: percent * 10, size: 1000 });
    endTurn.shift()?.(result);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  /** 使用率60%で応答が終わり、しきい値50%の圧縮を頼んだところまで進める。 */
  const startCompaction = async () => {
    await setThreshold(50);
    await send();
    await answer(60);
    expect(texts()).toEqual(['指示', '/compact']);
  };
  const endCompaction = async (result: object = DONE) => {
    notify({ sessionUpdate: 'usage_update', used: 600, size: 1000 });
    endTurn.shift()?.(result);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  it('しきい値を越えて終わったターンの後に1回だけ圧縮を頼み、同じ使用率では頼み直さない', async () => {
    await startCompaction();
    expect(row()?.running).toBe(true);
    await endCompaction();
    expect(row()?.running).toBe(false);
    await send('次の指示');
    await answer(60);
    expect(compactions()).toBe(1);
    await send('下がる指示');
    await answer(20);
    expect(compaction()).toMatchObject({ thresholdPercent: 50, usedPercent: 20 });
    await send('また越える指示');
    await answer(70);
    expect(compactions()).toBe(2);
  });

  it('しきい値に届かない間と、既定へ戻した後は頼まない', async () => {
    await setThreshold(50);
    await send();
    await answer(49);
    await setThreshold(null);
    expect(compaction()).toMatchObject({ thresholdPercent: undefined, effective: 'default' });
    await send();
    await answer(90);
    expect(compactions()).toBe(0);
  });

  it('応答中でも指定でき、その応答が終わってから頼む', async () => {
    await send();
    notify({ sessionUpdate: 'usage_update', used: 600, size: 1000 });
    await setThreshold(50);
    expect(compactions()).toBe(0);
    await answer(60);
    expect(compactions()).toBe(1);
  });

  it('途中で止まったターンの後は頼まない', async () => {
    await setThreshold(50);
    await send();
    await answer(60, { stopReason: 'cancelled' });
    expect(compactions()).toBe(0);
  });

  it('待ち行列があれば先に送り、空になったターンの後に頼む', async () => {
    await setThreshold(50);
    await send('1つ目');
    await send('2つ目');
    await answer(60);
    expect(texts()).toEqual(['1つ目', '2つ目']);
    await answer(60);
    expect(texts()).toEqual(['1つ目', '2つ目', '/compact']);
  });

  it.each([
    ['圧縮できた', DONE],
    ['圧縮できなかった', { stopReason: 'end_turn' }],
  ])('圧縮の間に積んだ指示を、%sときも圧縮の後に送る', async (_name, result) => {
    await startCompaction();
    await expect(send('一覧から')).resolves.toMatchObject({ outcome: 'queued' });
    bridge.receive?.({ type: 'send', text: 'タブから', model: 'base', mode: 'default' });
    await vi.waitFor(() => expect(row()?.tab?.queued).toBe(2));
    expect(texts()).toHaveLength(2);
    await endCompaction(result);
    expect(texts()).toEqual(['指示', '/compact', '一覧から']);
    await answer(20);
    expect(texts()).toEqual(['指示', '/compact', '一覧から', 'タブから']);
    expect(posted('insert')).toEqual([]);
  });

  it('圧縮を利用者が止めたら、積んだ指示は送らず入力欄へ戻す', async () => {
    await startCompaction();
    await send('積んだ指示');
    bridge.receive?.({ type: 'stop' });
    await vi.waitFor(() => expect(bridge.cancel).toHaveBeenCalledTimes(1));
    await endCompaction({ stopReason: 'cancelled' });
    expect(texts()).toHaveLength(2);
    expect(posted('insert')).toEqual([{ type: 'insert', text: '積んだ指示' }]);
    expect(compaction()?.lastFailure).toContain('途中で止まりました');
  });

  it('圧縮の失敗は理由を設定欄と会話に出し、使用率が下がるまで頼み直さない', async () => {
    await startCompaction();
    notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'context summarization: HTTP 500' },
    });
    await endCompaction({ stopReason: 'end_turn' });
    expect(compaction()?.lastFailure).toBe('context summarization: HTTP 500');
    // 状態文は続く送信で消えるので、失敗は消えない側へ出す
    expect(JSON.stringify(posted('error'))).toContain('圧縮できませんでした');
    expect(posted('status').at(-1)).toEqual({ type: 'status', text: '' });
    await send();
    await answer(60);
    expect(compactions()).toBe(1);
  });

  it('CLIが要求を断ったときも、失敗として残して会話を続けられる', async () => {
    const reply = bridge.request.getMockImplementation();
    bridge.request.mockImplementation(async (method: string, params: { prompt?: object[] }) => {
      if (JSON.stringify(params.prompt)?.includes('/compact')) throw new Error('要求を断った');
      return reply?.(method, params);
    });
    await setThreshold(50);
    await send();
    await answer(60);
    await vi.waitFor(() => expect(compaction()?.lastFailure).toContain('要求を断った'));
    expect(row()?.running).toBe(false);
    expect(posted('insert')).toEqual([]);
    await send('続き');
    expect(texts().at(-1)).toBe('続き');
  });

  it('圧縮の途中で会話ごと止まったら、止まった理由だけを出す', async () => {
    const reply = bridge.request.getMockImplementation();
    bridge.request.mockImplementation(async (method: string, params: { prompt?: object[] }) => {
      if (JSON.stringify(params.prompt)?.includes('/compact')) {
        bridge.events?.closed('推論先が失敗した');
        throw new Error('推論先が失敗した');
      }
      return reply?.(method, params);
    });
    await setThreshold(50);
    await send();
    await answer(60);
    await vi.waitFor(() =>
      expect(posted('fatal')).toEqual([{ type: 'fatal', text: '推論先が失敗した' }]),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(JSON.stringify(posted('error'))).not.toContain('圧縮できませんでした');
  });

  it('圧縮を頼んだことは、送信の通知より後に出し、画面から消えないようにする', async () => {
    await startCompaction();
    const events = bridge.postMessage.mock.calls.map(([event]) => JSON.stringify(event));
    const lastOf = (part: string) =>
      events.reduce((last, event, index) => (event.includes(part) ? index : last), -1);
    const sent = lastOf('"type":"sent"');
    const notice = lastOf('圧縮しています');
    expect(sent).toBeGreaterThan(-1);
    expect(notice).toBeGreaterThan(sent);
  });

  const startLoop = async (maxIterations = 3) => {
    bridge.receive?.({
      type: 'startLoop',
      plan: { initialPrompt: '始めて', continuePrompt: '続けて', maxIterations },
    });
    await vi.waitFor(() => expect(texts()).toHaveLength(1));
  };

  it.each([
    ['圧縮できた', DONE],
    ['圧縮できなかった', { stopReason: 'end_turn' }],
  ])('ループの合間でも圧縮を先に頼み、%sときも次の指示を1回だけ送る', async (_name, result) => {
    await setThreshold(50);
    await startLoop();
    await answer(60);
    expect(texts()).toEqual(['始めて', '/compact']);
    await endCompaction(result);
    expect(texts()).toHaveLength(3);
    expect(texts()[2]).toContain('続けて');
    await answer(60);
    expect(compactions()).toBe(1);
    expect(texts()).toHaveLength(4);
  });

  it('ループの最後の応答の後に圧縮しても、圧縮の終わりを待たずに回数の上限で終える', async () => {
    await setThreshold(50);
    await startLoop(1);
    await answer(60);
    expect(texts()).toEqual(['始めて', '/compact']);
    expect(posted('loop').at(-1)).toMatchObject({ running: false, stopReason: 'maxReached' });
    bridge.receive?.({ type: 'send', text: '続き', model: 'base', mode: 'default' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posted('loop').at(-1)).toMatchObject({ stopReason: 'maxReached' });
    await endCompaction();
    expect(texts()).toEqual(['始めて', '/compact', '続き']);
  });

  it('圧縮を送る前に断られても、ループを止まったままにしない', async () => {
    await setThreshold(50);
    await startLoop();
    // 応答の間にワークスペースの信頼が外れると、圧縮も次の指示も送る前に断られる
    bridge.trusted = false;
    await answer(60);
    await vi.waitFor(() =>
      expect(posted('loop').at(-1)).toMatchObject({ running: false, stopReason: 'failed' }),
    );
    expect(texts()).toEqual(['始めて']);
  });

  it('圧縮の途中でループを一時停止したら、圧縮が終わっても再開するまで送らない', async () => {
    await setThreshold(50);
    await startLoop();
    await answer(60);
    bridge.receive?.({ type: 'pauseLoop' });
    await endCompaction();
    expect(texts()).toEqual(['始めて', '/compact']);
    bridge.receive?.({ type: 'resumeLoop' });
    await vi.waitFor(() => expect(texts()).toHaveLength(3));
    expect(texts()[2]).toContain('続けて');
  });

  it('承認を待っている間は、使用率がしきい値を越えても頼まない', async () => {
    await setThreshold(50);
    await send();
    void bridge.events?.permission(
      { sessionId: 's1', toolCall: { toolCallId: 't', title: '編集' }, options: [] },
      1,
    );
    notify({ sessionUpdate: 'usage_update', used: 900, size: 1000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(compactions()).toBe(0);
  });

  it('担当が別のCLIへ移った会話には頼まず、失敗にも数えない', async () => {
    await setThreshold(50);
    await send();
    Object.assign(chats, { takeoverOwners: { refusal: () => '担当は別のCLIへ移りました' } });
    await answer(60);
    expect(compactions()).toBe(0);
    expect(compaction()?.lastFailure).toBeUndefined();
    delete chats.takeoverOwners;
    await send();
    await answer(60);
    expect(compactions()).toBe(1);
  });

  it('ループの合間の圧縮をCLIが断っても、ループを続ける', async () => {
    const reply = bridge.request.getMockImplementation();
    bridge.request.mockImplementation(async (method: string, params: { prompt?: object[] }) => {
      if (JSON.stringify(params.prompt)?.includes('/compact')) throw new Error('要求を断った');
      return reply?.(method, params);
    });
    await setThreshold(50);
    await startLoop();
    await answer(60);
    await vi.waitFor(() => expect(texts()).toHaveLength(3));
    expect(texts()[2]).toContain('続けて');
  });

  it.each([
    ['停止', { type: 'stop' }, { stopReason: 'cancelled' }, []],
    [
      'タブからの指示',
      { type: 'send', text: '割り込み', model: 'base', mode: 'default' },
      DONE,
      ['割り込み'],
    ],
  ])('ループの合間の圧縮の途中の%sで、ループを終える', async (_name, action, result, rest) => {
    await setThreshold(50);
    await startLoop();
    await answer(60);
    bridge.receive?.(action);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await endCompaction(result);
    expect(texts()).toEqual(['始めて', '/compact', ...rest]);
    await answer(20);
    expect(texts()).toHaveLength(2 + rest.length);
  });

  it('圧縮の途中に届いた画像付きの指示は断り、画像を残す', async () => {
    await startCompaction();
    bridge.receive?.({ type: 'paste', name: 'a.png', url: 'data:image/png;base64,iVBORw0KGgo=' });
    await vi.waitFor(() => expect(posted('attachments')).toHaveLength(1));
    bridge.receive?.({ type: 'send', text: '画像を見て', model: 'base', mode: 'default' });
    await vi.waitFor(() =>
      expect(JSON.stringify(posted('error'))).toContain('画像を付けた指示は、終わってから'),
    );
    expect(texts()).toHaveLength(2);
    expect(posted('attachments')).toHaveLength(1);
    expect(row()?.tab?.queued).toBe(0);
  });

  it('CLIが圧縮を断ったら、間に積んだ指示を入力欄へ戻し、一覧へも知らせる', async () => {
    let refuse: (e: Error) => void = () => undefined;
    const reply = bridge.request.getMockImplementation();
    bridge.request.mockImplementation((method: string, params: { prompt?: object[] }) =>
      JSON.stringify(params.prompt)?.includes('/compact')
        ? new Promise((_resolve, reject) => (refuse = reject))
        : reply?.(method, params),
    );
    await startCompaction();
    await send('積んだ指示');
    let shown: string | undefined;
    chats.onSessionsChanged = () => (shown = compaction()?.lastFailure);
    refuse(new Error('要求を断った'));
    await vi.waitFor(() => expect(shown).toContain('要求を断った'));
    expect(posted('insert')).toEqual([{ type: 'insert', text: '積んだ指示' }]);
    expect(texts()).toHaveLength(2);
  });

  it('指定は、その会話だけに効く', async () => {
    await setThreshold(50);
    await open();
    notify(
      { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact' }] },
      's2',
    );
    expect(compaction('s1')?.thresholdPercent).toBe(50);
    expect(compaction('s2')?.thresholdPercent).toBeUndefined();
  });

  it('圧縮のコマンドの通知が無ければ、理由を示して指定を断る', async () => {
    notify({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'model' }] });
    expect(row()?.tab?.compactionProblem).toContain('対応していない');
    await expect(setThreshold(50)).rejects.toThrow('対応していない');
    expect(compaction()?.thresholdPercent).toBeUndefined();
    await expect(setThreshold(null)).resolves.toMatchObject({ outcome: 'done' });
  });
});

describe('一覧から読む子の会話の全文（Issue #2714）', () => {
  const PARENT = '00000001-0000-4000-8000-000000000000';
  const CHILD = '00000002-0000-4000-8000-000000000000';
  const STRANGER = '00000003-0000-4000-8000-000000000000';
  const denied = { ok: false, code: 'denied' };
  let home: string;
  let chats: AntigravityChats;
  beforeEach(async () => {
    vi.clearAllMocks();
    Object.assign(bridge, { trusted: true, hasCli: true, activeTabGroup: undefined });
    home = await mkdtemp(join(tmpdir(), 'agy-child-chat-'));
    vi.stubEnv('HOME', home);
    for (const id of [CHILD, STRANGER]) {
      const logs = join(home, '.gemini/antigravity-cli/brain', id, '.system_generated/logs');
      await mkdir(logs, { recursive: true });
      const step = { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE' };
      await writeFile(
        join(logs, 'transcript_full.jsonl'),
        `${JSON.stringify({ ...step, content: `${id}の発言` })}\n`,
      );
    }
    agy({
      'session/new': () => ({
        sessionId: PARENT,
        models: { currentModelId: 'base', availableModels: [{ modelId: 'base' }] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      }),
    });
    chats = new AntigravityChats(
      { subscriptions: [], extensionUri: {} } as unknown as ExtensionContext,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
    );
    await chats.launch({
      cwd: 'test',
      model: '',
      mode: '',
      prompt: '依頼',
      draft: '',
      canChoose: true,
    });
    bridge.receive?.({ type: 'ready' });
    await vi.waitFor(() => expect(calls('session/prompt')).toHaveLength(1));
    // 子の操作は、親の会話へ`<子の会話ID>:<操作のID>`で届く
    bridge.events?.update({
      sessionId: PARENT,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: `${CHILD}:op`,
        kind: 'execute',
        title: 'ls',
        status: 'pending',
      },
    });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });
  const read = (childId = CHILD, patch: object = {}) =>
    chats.childFromList({ threadId: PARENT, cwd: 'test', childId, ...patch });

  it('この会話の子は読み、記録があってもほかの会話は断る', async () => {
    await expect(read()).resolves.toMatchObject({
      ok: true,
      items: [{ kind: 'agentMessage', text: `${CHILD}の発言` }],
    });
    await expect(read(STRANGER)).resolves.toEqual(denied);
    await expect(read(CHILD, { cwd: 'other' })).resolves.toEqual(denied);
    await expect(read(CHILD, { threadId: STRANGER })).resolves.toEqual(denied);
  });

  it('起動の記録で結び付いた子は、操作がまだ無くても読む', async () => {
    const LAUNCH = '00000012-0000-4000-8000-000000000000';
    const put = async (owner: string, name: string, file: string, value: object) => {
      const dir = join(home, '.gemini/antigravity-cli/brain', owner, '.system_generated', name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${file}.json`), JSON.stringify(value));
    };
    await put(PARENT, 'subagents', STRANGER, {
      conversationId: STRANGER,
      state: 'SUBAGENT_STATE_ALIVE',
    });
    await put(STRANGER, 'messages', LAUNCH, {
      sender: PARENT,
      timestamp: '2026-12-23T00:00:00Z',
      sourceMetadata: { tool: { toolCall: { id: LAUNCH } } },
    });
    await expect(read(STRANGER)).resolves.toEqual(denied);
    bridge.events?.update({
      sessionId: PARENT,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: LAUNCH,
        name: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        rawInput: { Prompt: 'p', Role: 'r', TypeName: 'research' },
      },
    });
    await expect(read(STRANGER)).resolves.toMatchObject({
      ok: true,
      items: [{ text: `${STRANGER}の発言` }],
    });
  });

  it('断るときは子の記録を開かず、同じ子の同時の要求では1回だけ開く', async () => {
    const open = vi.spyOn(nodeFileSystem, 'readRegularFile');
    const opened = (childId: string) =>
      open.mock.calls.filter(([file]) => file.includes(childId) && file.endsWith('.jsonl'));
    try {
      await expect(read(STRANGER)).resolves.toEqual(denied);
      expect(opened(STRANGER)).toHaveLength(0);
      const [first, second] = await Promise.all([read(), read()]);
      expect(first).toMatchObject({ ok: true });
      expect(second).toEqual(first);
      expect(opened(CHILD)).toHaveLength(1);
      await read();
      expect(opened(CHILD)).toHaveLength(2);
    } finally {
      open.mockRestore();
    }
  });

  it('読んでいる間に別の会話へ切り替わったら、本文を返さない', async () => {
    const [tab] = (chats as unknown as { tabs: Set<{ sessionId: string }> }).tabs;
    const reading = read();
    if (tab === undefined) throw new Error('タブが無い');
    tab.sessionId = STRANGER;
    await expect(reading).resolves.toEqual(denied);
  });

  it('作業フォルダーの信頼が外れたら、例外にせず断る', async () => {
    bridge.trusted = false;
    await expect(read()).resolves.toEqual(denied);
  });

  it('読んでいる間に信頼が外れるかタブが閉じたら、本文を返さない', async () => {
    const untrusted = read();
    bridge.trusted = false;
    await expect(untrusted).resolves.toEqual(denied);
    bridge.trusted = true;
    await expect(read()).resolves.toMatchObject({ ok: true });
    const closed = read();
    bridge.closePanel?.();
    await expect(closed).resolves.toEqual(denied);
  });
});
