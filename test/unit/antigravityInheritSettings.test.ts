import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { window, type ExtensionContext } from 'vscode';

import { AntigravityChats } from '../../src/antigravity/chat';
import type { State } from '../../src/antigravity/protocol';
import { AgySessionRootStore } from '../../src/antigravity/sessionRootStore';
import { AgySessionSettingStore } from '../../src/antigravity/sessionSettingStore';
import type {
  ConversationEvent,
  ConversationRequest,
  ConversationState,
} from '../../src/provider/conversation';
import type { RegisteredConversation } from '../../src/view/missionControlConversations';
import { setForkLinkSink } from '../../src/view/workHistoryRecorder';

interface Panel {
  receive: (message: unknown) => void;
  post: ReturnType<typeof vi.fn>;
  dispose: () => void;
}
const bridge = vi.hoisted(() => ({
  trusted: true,
  messaging: false,
  grant: undefined as string | undefined,
  jailProblem: undefined as string | undefined,
  neverExit: false,
  panels: [] as unknown[],
  acps: [] as unknown[],
  jailArgs: [] as unknown[][],
  disposePanel: vi.fn(),
  request: vi.fn(),
  showQuickPick: vi.fn(),
  endpoints: [] as { id: string; label: string; baseUrl: string }[],
}));
const jailWrap = vi.hoisted(() => vi.fn());
const panels = (): Panel[] => bridge.panels as Panel[];

vi.mock('../../src/htmlReport', () => ({
  beginConversationReport: () => ({ append: vi.fn(), complete: vi.fn(), discardProgress: vi.fn() }),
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
  CancellationTokenSource: class {
    token = {};
    cancel = vi.fn();
    dispose = vi.fn();
  },
  Uri: { joinPath: () => ({ fsPath: '' }) },
  window: {
    showQuickPick: bridge.showQuickPick,
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    registerWebviewPanelSerializer: vi.fn(),
    createWebviewPanel: (...args: unknown[]) => {
      let closed: () => void = () => undefined;
      let receive: (message: unknown) => void = () => undefined;
      const post = vi.fn();
      bridge.panels.push({
        receive: (message: unknown) => receive(message),
        post,
        dispose: () => {
          bridge.disposePanel();
          closed();
        },
      });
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
          onDidReceiveMessage: (handler: (message: unknown) => void) => (receive = handler),
          postMessage: post,
          asWebviewUri: () => '',
          cspSource: '',
        },
      };
    },
  },
}));
vi.mock('../../src/config', () => ({
  currentWorkspaceFolder: () => undefined,
  readSessionMessagingEnabled: () => bridge.messaging,
  readWorkflowsConfig: () => ({ stallRepeatCount: 4 }),
  readChatSendOnConfig: () => 'enter',
  readChatRenderMarkdownConfig: () => true,
  readChatProsConsConfig: () => ({ enabled: false, instruction: '' }),
  readChatTurnSummaryConfig: () => ({ enabled: false, instruction: '' }),
  readAutoHandoffEnabled: () => false,
  readAutoHandoffAutoApprove: () => false,
  // 自動の引き継ぎの判定（Issue #2677）。既定値と同じ
  readAutoHandoffThresholdPercent: () => 20,
  readAutoHandoffSoftThresholdPercent: () => 40,
  readAutoHandoffBoundaryAction: () => 'start',
  readAutoHandoffOnHandoffPrompt: () => true,
  // 推論先の登録（Issue #2434）。記録だけでローカルと分かる会話の接続先を引く
  readLocalInferenceEndpoints: () => ({ endpoints: bridge.endpoints }),
}));
vi.mock('../../src/antigravity/reviewJail', () => ({
  createReviewJail: (...args: unknown[]) => {
    bridge.jailArgs.push(args);
    return { wrap: jailWrap, dispose: vi.fn() };
  },
  findJailProblem: async () => bridge.jailProblem,
  findPermissionGrant: () => bridge.grant,
}));
vi.mock('../../src/antigravity/acp', async (original) => ({
  ...(await original<typeof import('../../src/antigravity/acp')>()),
  executable: () => 'agy',
  cliModels: async () => new Map(),
  Acp: class {
    running = true;
    exited: Promise<void>;
    private finish: () => void = () => undefined;
    dispose = vi.fn(() => {
      if (!bridge.neverExit) this.finish();
    });
    request = bridge.request;
    constructor(_file: string, _cwd: string, events: unknown, wrap: unknown) {
      this.exited = new Promise<void>((resolve) => (this.finish = resolve));
      bridge.acps.push({ events, wrap, dispose: this.dispose });
    }
    initialize() {
      return {
        loadSession: true,
        mcpCapabilities: { http: true },
        sessionCapabilities: { fork: {}, additionalDirectories: {} },
      };
    }
  },
}));

const MODELS = { currentModelId: 'base', availableModels: [{ modelId: 'base' }, { modelId: 'm' }] };
const MODES = { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] };
const LOCAL = {
  launch: {
    endpoint: { id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434' },
    modelId: 'qwen3:1.7b',
    modelDigest: 'd1',
    contextTokens: 32768,
  },
};
type Origins = [origin: string, value: string, state: string][] | undefined;
type Opened = Parameters<AntigravityChats['open']>[1];

/** agyと同じく、別のプロセスで開いた会話（`session/fork`・`session/load`）は既定の値で返す。 */
describe('Antigravityの会話の設定の引き継ぎと設定元（Issue #2696）', () => {
  let chats: AntigravityChats;
  let replies: Record<string, () => unknown>;
  let links: string[][];
  let rootsDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    links = [];
    setForkLinkSink((...link) => links.push(link));
    Object.assign(bridge, { trusted: true, neverExit: false, panels: [], acps: [] });
    const session = { models: MODELS, modes: MODES };
    replies = {
      'session/new': () => ({ sessionId: 's1', ...session }),
      'session/load': () => session,
      'session/fork': () => ({ sessionId: 's2', ...session }),
      'session/prompt': () => ({ stopReason: 'end_turn' }),
    };
    bridge.request.mockImplementation(async (method: string) => replies[method]?.() ?? {});
    chats = new AntigravityChats(
      { subscriptions: [], extensionUri: {} } as unknown as ExtensionContext,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
    );
    rootsDir = mkdtempSync(join(tmpdir(), 'agy-inherit-'));
    chats.sessionRoots = new AgySessionRootStore(rootsDir, async () => ({
      parentOf: new Map(),
      unread: false,
    }));
    chats.local = {
      mustStayLocal: () => false,
      prepareExisting: async (id: string) =>
        id === 'local' ? { ok: true, local: { ...LOCAL, homeDir: 'home' } } : { ok: true },
      prepareNew: async () => ({ ok: true, local: LOCAL }),
      start: async () => ({
        homeDir: 'home',
        version: '1',
        gitMasks: [],
        close: async () => undefined,
      }),
      record: async () => undefined,
      discardHome: async () => undefined,
      selectionOf: () => undefined,
    } as unknown as NonNullable<AntigravityChats['local']>;
  });

  afterEach(() => {
    setForkLinkSink(undefined);
    rmSync(rootsDir, { recursive: true, force: true });
  });

  const calls = (method: string): unknown[] =>
    bridge.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
  const states = (index: number): State[] =>
    (panels()[index]?.post.mock.calls ?? [])
      .map(([event]) => event as { type: string; state: State })
      .filter(({ type }) => type === 'state')
      .map(({ state }) => state);
  const ready = async (index: number): Promise<State> => {
    await vi.waitFor(() => expect(panels()[index]).toBeDefined());
    panels()[index]!.receive({ type: 'ready' });
    await vi.waitFor(() => expect(states(index).length).toBeGreaterThan(0));
    return states(index).at(-1)!;
  };
  const failure = async (index: number, text: string): Promise<void> => {
    await vi.waitFor(() => expect(panels()[index]).toBeDefined());
    panels()[index]!.receive({ type: 'ready' });
    await vi.waitFor(() =>
      expect(JSON.stringify(panels()[index]!.post.mock.calls)).toContain(text),
    );
    expect(states(index)).toEqual([]);
  };
  const origins = (state: State, key: 'model' | 'mode'): Origins =>
    state.origins?.[key].map(({ origin, value, state: use }) => [origin, value, use]);
  const open = (source: Opened): Promise<State> => {
    chats.open('test', source);
    return ready(0);
  };
  /** 既定と違う設定。引き継ぎの設定は、テストの既定がどちらもオフ。 */
  const CHANGED = { model: 'm', mode: 'plan', autoHandoff: true, autoApprove: true };
  /** 既定と違う設定にした会話`s1`を開く。 */
  const openChanged = () =>
    open({
      kind: 'new',
      settings: { model: 'm', mode: 'plan' },
      autoHandoff: true,
      autoApprove: true,
    });

  it('会話を分岐すると、元のモデル・実行モード・自動引き継ぎの設定で始める', async () => {
    await openChanged();
    bridge.request.mockClear();
    panels()[0]!.receive({ type: 'fork' });
    const forked = await ready(1);
    expect(forked).toMatchObject({ sessionId: 's2', ...CHANGED });
    expect(calls('session/set_model')).toEqual([{ sessionId: 's2', modelId: 'm' }]);
    expect(calls('session/set_mode')).toEqual([{ sessionId: 's2', modeId: 'plan' }]);
    expect(origins(forked, 'mode')).toEqual([
      ['branch', 'plan', 'winner'],
      ['restored', 'default', 'shadowed'],
    ]);
  });

  /** 会話`sessionId`で依頼を送り、応答を1つ受け取る。 */
  const answer = async (
    index: number,
    sessionId: string,
    { model, mode }: Pick<State, 'model' | 'mode'>,
  ): Promise<void> => {
    const { events } = bridge.acps.at(-1) as { events: { update(p: unknown): void } };
    const text = `応答${calls('session/prompt').length}`;
    replies['session/prompt'] = () => {
      events.update({
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      });
      return { stopReason: 'end_turn' };
    };
    panels()[index]!.receive({ type: 'send', text: '依頼', model, mode });
    await vi.waitFor(() =>
      expect(JSON.stringify(panels()[index]!.post.mock.calls)).toContain(text),
    );
  };

  it('分岐した会話に最初の応答が届いたら、親子を1回だけ残す（Issue #2721）', async () => {
    await openChanged();
    panels()[0]!.receive({ type: 'fork' });
    const state = await ready(1);
    // 何も送らずに閉じた分岐は履歴に載らないので、開いただけでは残さない
    expect(links).toEqual([]);
    await answer(1, 's2', state);
    await answer(1, 's2', state);
    expect(links).toEqual([['antigravity', 's1', 's2']]);
  });

  it.each([
    ['外部のモデル', undefined],
    ['ローカルのモデル', LOCAL],
  ])(
    '%sの会話で「ここから分岐」を押すと、親子を1回だけ残す（Issue #2721）',
    async (_name, local) => {
      await open({ kind: 'new', ...(local ? { local } : {}) } as Opened);
      replies['session/new'] = () => ({ sessionId: 's3', models: MODELS, modes: MODES });
      panels()[0]!.receive({ type: 'branch', text: '下書き' });
      const state = await ready(1);
      expect(links).toEqual([]);
      await answer(1, 's3', state);
      expect(links).toEqual([['antigravity', 's1', 's3']]);
    },
  );

  it.each([
    ['分岐元があれば応答の後に残す', 's1', [['antigravity', 's1', 's2']]],
    ['IDの形でない分岐元は残さない', '../s1', []],
  ])(
    'ウィンドウを読み直して復元した会話: %s（Issue #2721）',
    async (_name, branchedFrom, expected) => {
      const [[, serializer] = []] = vi.mocked(window.registerWebviewPanelSerializer).mock.calls;
      const panel = window.createWebviewPanel('', '', 1);
      await serializer!.deserializeWebviewPanel(panel, {
        cwd: 'test',
        sessionId: 's2',
        branchedFrom,
      });
      const state = await ready(0);
      expect(links).toEqual([]);
      await answer(0, 's2', state);
      expect(links).toEqual(expected);
    },
  );

  it('「新しい会話」では親子を残さない（Issue #2721）', async () => {
    await openChanged();
    replies['session/new'] = () => ({ sessionId: 's3', models: MODELS, modes: MODES });
    panels()[0]!.receive({ type: 'new' });
    await answer(1, 's3', await ready(1));
    expect(links).toEqual([]);
  });

  it('分岐先で使えない実行モードなら、既定のモードで始めずに失敗を示す', async () => {
    await openChanged();
    replies['session/fork'] = () => ({
      sessionId: 's2',
      models: MODELS,
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
    });
    panels()[0]!.receive({ type: 'fork' });
    await failure(1, '指定したモデルまたは実行モードを利用できません');
    expect(links).toEqual([]);
  });

  describe('途中の発言から分岐するとき', () => {
    /** 会話`s1`の途中から分岐する。`loaded`は、分岐した会話を読み込んだときの応答。 */
    const branchMidway = async (loaded: object) => {
      await openChanged();
      const say = (sessionUpdate: string, messageId?: string) =>
        (bridge.acps.at(-1) as { events: { update(p: unknown): void } }).events.update({
          sessionId: 's2',
          update: { sessionUpdate, messageId, content: { type: 'text', text: '本文' } },
        });
      // 分岐の応答は元の値。続く読み込みの応答を今の値とみなす
      replies['session/fork'] = () => ({
        sessionId: 's2',
        models: { ...MODELS, currentModelId: 'm' },
        modes: { ...MODES, currentModeId: 'plan' },
      });
      replies['session/load'] = () => {
        say('user_message_chunk');
        say('agent_message_chunk', 'a1');
        return loaded;
      };
      bridge.request.mockClear();
      const tab = [...(chats as unknown as { tabs: Set<{ restoreTrack: object }> }).tabs][0]!;
      Object.assign(tab.restoreTrack, {
        pointOf: () => ({ kind: 'fork', messageId: 'a1', text: '下書き' }),
      });
      const source = chats.restoreSource('s1')!;
      return (await source.branch('u2')) as unknown as { open(): Promise<void> };
    };

    it('続けて読み込んだ会話の値と比べて元の設定にする', async () => {
      await (await branchMidway({ models: MODELS, modes: MODES })).open();
      const state = await ready(1);
      expect(state).toMatchObject({ sessionId: 's2', ...CHANGED });
      expect(calls('session/set_mode')).toEqual([{ sessionId: 's2', modeId: 'plan' }]);
      await answer(1, 's2', state);
      expect(links).toEqual([['antigravity', 's1', 's2']]);
    });

    it('分岐先で使えない実行モードなら、失敗を返して分岐先を残さない', async () => {
      const branched = await branchMidway({
        models: MODELS,
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      });
      await expect(branched.open()).rejects.toThrow(
        '指定したモデルまたは実行モードを利用できません',
      );
      expect(chats.hasOpenSession('s2')).toBe(false);
      expect(chats.hasOpenSession('s1')).toBe(true);
    });
  });

  describe('リポジトリの追加で開き直すとき', () => {
    const reopen = (threadId = 's1') =>
      chats.controlFromList({
        threadId,
        cwd: 'test',
        action: 'changeSetting',
        setting: 'roots',
        value: [],
      });

    it('前のモデルと実行モードで開き直す', async () => {
      await openChanged();
      bridge.request.mockClear();
      await reopen();
      const reopened = await ready(1);
      expect(reopened).toMatchObject({ sessionId: 's1', ...CHANGED });
      expect(calls('session/set_mode')).toEqual([{ sessionId: 's1', modeId: 'plan' }]);
      expect(origins(reopened, 'mode')?.[0]).toEqual(['reopened', 'plan', 'winner']);
    });

    it('応答の前に開き直しても、分岐元を応答の後に残す（Issue #2721）', async () => {
      await openChanged();
      panels()[0]!.receive({ type: 'fork' });
      expect(await ready(1)).toMatchObject({ branchedFrom: 's1' });
      await reopen('s2');
      const state = await ready(2);
      expect(links).toEqual([]);
      await answer(2, 's2', state);
      expect(links).toEqual([['antigravity', 's1', 's2']]);
      // 残した後は、次に開き直しても繰り返さない
      expect(panels()[2]!.post.mock.calls.filter(([e]) => e.type === 'forkNoted')).toHaveLength(1);
    });

    it('変更に失敗して実行モードが分からなければ、タブを閉じずに断る', async () => {
      await openChanged();
      replies['session/set_mode'] = () => Promise.reject(new Error('失敗'));
      panels()[0]!.receive({ type: 'mode', id: 'default' });
      await vi.waitFor(() => expect(states(0).at(-1)?.mode).toBe(''));
      await expect(reopen()).rejects.toThrow('モデルとモードを選択し直してください');
      expect(panels()).toHaveLength(1);
      expect(chats.hasOpenSession('s1')).toBe(true);
    });
  });

  describe('ローカルの会話のモデルの設定元', () => {
    const model = LOCAL.launch.modelId;

    it('起動画面で選んだモデルは「起動画面の指定」だけになる', async () => {
      await chats.launch({
        cwd: 'test',
        model: '',
        mode: 'plan',
        prompt: '',
        draft: '',
        canChoose: true,
        local: { endpointId: 'ollama', modelId: model },
      });
      const state = await ready(0);
      expect(origins(state, 'model')).toEqual([['launch', model, 'winner']]);
      expect(origins(state, 'mode')).toEqual([
        ['launch', 'plan', 'winner'],
        ['cliDefault', 'default', 'shadowed'],
      ]);
    });

    it.each([
      ['新しい会話', { type: 'new' }, 'local', 'default'],
      ['ここから分岐', { type: 'branch', text: '下書き' }, 'branch', 'plan'],
    ])('「%s」で開いた会話にCLIの既定の行を出さない', async (_name, message, origin, mode) => {
      await open({ kind: 'new', local: LOCAL, settings: { model, mode: 'plan' } } as Opened);
      panels()[0]!.receive(message);
      const state = await ready(1);
      expect(origins(state, 'model')).toEqual([[origin, model, 'winner']]);
      expect(state.mode).toBe(mode);
      expect(calls('session/set_model')).toEqual([]);
    });

    it.each(['load', 'fork'] as const)('%sでは記録から引き継いだと示す', async (kind) => {
      const state = await open({
        kind,
        sessionId: 'local',
        settings: { model: 'other', mode: 'plan' },
      });
      expect(state).toMatchObject({ model, mode: 'plan' });
      expect(origins(state, 'model')).toEqual([['local', model, 'winner']]);
      expect(calls('session/set_model')).toEqual([]);
    });
  });

  /** agyは読み込んだ会話を既定の値で返す。前回の値へ戻すのは拡張機能（Issue #2882）。 */
  describe('前回のモデルと実行モード（Issue #2882）', () => {
    const CHOSEN = { model: 'm', mode: 'plan' };
    const DEFAULTS = { model: 'base', mode: 'default' };
    let settings: AgySessionSettingStore;

    beforeEach(() => {
      bridge.showQuickPick.mockReset();
      Object.assign(bridge, { jailProblem: undefined, grant: undefined });
      settings = chats.sessionSettings = new AgySessionSettingStore();
    });

    const load = (sessionId = 's1') => open({ kind: 'load', sessionId });
    const posted = (index: number, type: string): string[] =>
      (panels()[index]?.post.mock.calls ?? [])
        .map(([event]) => event as { type: string; text: string })
        .filter((event) => event.type === type)
        .map(({ text }) => text);
    const methods = (): string[] => bridge.request.mock.calls.map(([method]) => String(method));
    const notify = (sessionId: string, currentModeId: string): void =>
      (bridge.acps.at(-1) as { events: { update(p: unknown): void } }).events.update({
        sessionId,
        update: { sessionUpdate: 'current_mode_update', currentModeId },
      });
    const send = (index: number, state: Pick<State, 'model' | 'mode'>): void =>
      panels()[index]!.receive({ type: 'send', text: '依頼', ...state });

    it('Planに変えた会話を閉じて開き直すと、送信より前にPlanへ戻す', async () => {
      await open({ kind: 'new' });
      panels()[0]!.receive({ type: 'model', id: 'm' });
      await vi.waitFor(() => expect(states(0).at(-1)?.model).toBe('m'));
      panels()[0]!.receive({ type: 'mode', id: 'plan' });
      await vi.waitFor(() => expect(states(0).at(-1)?.mode).toBe('plan'));
      panels()[0]!.dispose();
      bridge.request.mockClear();

      chats.open('test', { kind: 'load', sessionId: 's1' });
      const state = await ready(1);
      expect(state).toMatchObject(CHOSEN);
      expect(origins(state, 'mode')?.[0]).toEqual(['saved', 'plan', 'winner']);
      send(1, state);
      await vi.waitFor(() => expect(methods()).toContain('session/prompt'));
      expect(methods()).toEqual([
        'session/load',
        'session/set_model',
        'session/set_mode',
        'session/prompt',
      ]);
    });

    it('ウィンドウの再読み込みで復元したタブも、前回の値で始める', async () => {
      await settings.save('s1', CHOSEN);
      const [[, serializer] = []] = vi.mocked(window.registerWebviewPanelSerializer).mock.calls;
      const panel = window.createWebviewPanel('', '', 1);
      await serializer!.deserializeWebviewPanel(panel, { cwd: 'test', sessionId: 's1' });
      expect(await ready(0)).toMatchObject(CHOSEN);
    });

    it('適用し終えるまで画面を使える状態にせず、途中の通知で保存値を変えない', async () => {
      await settings.save('s1', CHOSEN);
      let finish: () => void = () => undefined;
      replies['session/set_mode'] = () => new Promise<void>((resolve) => (finish = resolve));
      chats.open('test', { kind: 'load', sessionId: 's1' });
      panels()[0]!.receive({ type: 'ready' });
      await vi.waitFor(() => expect(calls('session/set_mode')).toHaveLength(1));
      notify('s1', 'default');
      send(0, DEFAULTS);
      await vi.waitFor(() => expect(posted(0, 'error')).toHaveLength(1));
      expect(states(0)).toEqual([]);
      expect(calls('session/prompt')).toEqual([]);
      expect(settings.get('s1')).toEqual(CHOSEN);
      finish();
      await vi.waitFor(() => expect(states(0).at(-1)).toMatchObject(CHOSEN));
    });

    it('既定のまま始めた会話は、後でCLIの既定が変わっても始めたときの値で開く', async () => {
      await open({ kind: 'new' });
      panels()[0]!.dispose();
      replies['session/load'] = () => ({
        models: { ...MODELS, currentModelId: 'm' },
        modes: { ...MODES, currentModeId: 'plan' },
      });
      chats.open('test', { kind: 'load', sessionId: 's1' });
      expect(await ready(1)).toMatchObject(DEFAULTS);
    });

    it('前回の値が無い会話はCLIの既定で開き、選んでいない値を残さない', async () => {
      expect(await load()).toMatchObject(DEFAULTS);
      expect(settings.get('s1')).toBeUndefined();
      expect(posted(0, 'chunk')).toEqual([]);
      panels()[0]!.receive({ type: 'mode', id: 'plan' });
      await vi.waitFor(() => expect(settings.get('s1')).toEqual({ model: '', mode: 'plan' }));
    });

    it('CLIが実行モードを変えたら、変わった値を残す', async () => {
      await settings.save('s1', CHOSEN);
      await load();
      notify('s1', 'default');
      expect(settings.get('s1')).toEqual({ model: 'm', mode: 'default' });
    });

    it('変更に失敗したら、前の値を残す', async () => {
      await settings.save('s1', CHOSEN);
      await load();
      replies['session/set_mode'] = () => Promise.reject(new Error('失敗'));
      panels()[0]!.receive({ type: 'mode', id: 'default' });
      await vi.waitFor(() => expect(states(0).at(-1)?.mode).toBe(''));
      expect(settings.get('s1')).toEqual(CHOSEN);
    });

    it.each([
      ['候補に無い', 'gone', undefined],
      ['CLIが断った', 'm', () => Promise.reject(new Error('失敗'))],
    ])('モデルだけが%sなら、注記を出して既定にし、Planへは戻す', async (_name, model, reply) => {
      await settings.save('s1', { model, mode: 'plan' });
      if (reply) replies['session/set_model'] = reply;
      const state = await load();
      expect(state).toMatchObject({ model: 'base', mode: 'plan' });
      expect(origins(state, 'model')).toEqual([
        ['saved', model, 'ignored'],
        ['restored', 'base', 'winner'],
      ]);
      await vi.waitFor(() =>
        expect(posted(0, 'chunk')).toEqual([expect.stringContaining(`前回のモデル「${model}」`)]),
      );
      expect(bridge.showQuickPick).not.toHaveBeenCalled();
      expect(settings.get('s1')).toEqual({ model, mode: 'plan' });
    });

    it('前回の実行モードが候補に無ければ、選び直すまで送らせず、選んだ値を適用して残す', async () => {
      await settings.save('s1', { model: 'm', mode: 'gone' });
      let pick: (item: unknown) => void = () => undefined;
      bridge.showQuickPick.mockReturnValue(new Promise((resolve) => (pick = resolve)));
      chats.open('test', { kind: 'load', sessionId: 's1' });
      panels()[0]!.receive({ type: 'ready' });
      await vi.waitFor(() => expect(bridge.showQuickPick).toHaveBeenCalledTimes(1));
      expect(bridge.showQuickPick.mock.calls[0]?.[0]).toMatchObject([
        { id: 'default' },
        { id: 'plan' },
      ]);
      send(0, { model: 'm', mode: 'default' });
      await vi.waitFor(() => expect(posted(0, 'error')).toHaveLength(1));
      expect(states(0)).toEqual([]);
      expect(calls('session/prompt')).toEqual([]);
      pick({ id: 'plan' });
      await vi.waitFor(() => expect(states(0).at(-1)).toMatchObject(CHOSEN));
      expect(calls('session/set_mode')).toEqual([{ sessionId: 's1', modeId: 'plan' }]);
      expect(origins(states(0).at(-1)!, 'mode')?.slice(0, 2)).toEqual([
        ['repick', 'plan', 'winner'],
        ['saved', 'gone', 'ignored'],
      ]);
      expect(settings.get('s1')).toEqual(CHOSEN);
    });

    it('実行モードの選び直しを取り消すと会話を閉じ、前回の値を残す', async () => {
      await settings.save('s1', { model: 'm', mode: 'gone' });
      bridge.showQuickPick.mockResolvedValue(undefined);
      chats.open('test', { kind: 'load', sessionId: 's1' });
      panels()[0]!.receive({ type: 'ready' });
      await vi.waitFor(() => expect(chats.hasOpenSession('s1')).toBe(false));
      expect(states(0)).toEqual([]);
      expect(settings.get('s1')).toEqual({ model: 'm', mode: 'gone' });
    });

    it('Planへの変更をCLIが断ったら選び直しを求め、既定を選んでも適用を確かめる', async () => {
      await settings.save('s1', CHOSEN);
      let isRefusing = true;
      replies['session/set_mode'] = () => {
        if (isRefusing) throw new Error('失敗');
      };
      bridge.showQuickPick.mockImplementation(async () => {
        isRefusing = bridge.showQuickPick.mock.calls.length < 2;
        return { id: 'default' };
      });
      expect(await load()).toMatchObject({ model: 'm', mode: 'default' });
      expect(bridge.showQuickPick).toHaveBeenCalledTimes(2);
      expect(calls('session/set_mode').at(-1)).toEqual({ sessionId: 's1', modeId: 'default' });
      expect(settings.get('s1')).toEqual({ model: 'm', mode: 'default' });
    });

    it('選び直しの間に接続が切れたら、既定で開かずに失敗を示す', async () => {
      await settings.save('s1', CHOSEN);
      replies['session/set_mode'] = () => {
        const { events } = bridge.acps.at(-1) as { events: { closed(text: string): void } };
        (chats as unknown as { tabs: Set<{ acp: { running: boolean } }> }).tabs.forEach(
          (tab) => (tab.acp.running = false),
        );
        events.closed('切断');
        throw new Error('切断');
      };
      await load().catch(() => undefined);
      expect(posted(0, 'fatal').length).toBeGreaterThan(0);
      expect(states(0)).toEqual([]);
      expect(bridge.showQuickPick).not.toHaveBeenCalled();
    });

    it('選択欄を出している間に接続が切れたら、選んでも使える状態に戻さない', async () => {
      await settings.save('s1', { model: 'm', mode: 'gone' });
      let pick: (item: unknown) => void = () => undefined;
      bridge.showQuickPick.mockReturnValue(new Promise((resolve) => (pick = resolve)));
      chats.open('test', { kind: 'load', sessionId: 's1' });
      panels()[0]!.receive({ type: 'ready' });
      await vi.waitFor(() => expect(bridge.showQuickPick).toHaveBeenCalledTimes(1));
      (chats as unknown as { tabs: Set<{ acp: { running: boolean } }> }).tabs.forEach(
        (tab) => (tab.acp.running = false),
      );
      (bridge.acps.at(-1) as { events: { closed(text: string): void } }).events.closed('切断');
      // CLIの既定と同じ値なので、CLIへの要求は送られない
      pick({ id: 'default' });
      await vi.waitFor(() => expect(posted(0, 'fatal')).toHaveLength(2));
      expect(states(0)).toEqual([]);
      expect(settings.get('s1')).toEqual({ model: 'm', mode: 'gone' });
    });

    it('複数のタブを同時に復元しても、選択欄を1つずつ出し、閉じたタブの分は飛ばす', async () => {
      const picks: ((item: unknown) => void)[] = [];
      bridge.showQuickPick.mockImplementation(() => new Promise((resolve) => picks.push(resolve)));
      for (const [index, id] of ['s1', 's2', 's3'].entries()) {
        await settings.save(id, { model: 'm', mode: 'gone' });
        chats.open('test', { kind: 'load', sessionId: id });
        panels()[index]!.receive({ type: 'ready' });
        // 選択欄に並ぶ順を、開いた順にそろえる
        await vi.waitFor(() => expect(calls('session/set_model')).toHaveLength(index + 1));
      }
      await vi.waitFor(() => expect(picks).toHaveLength(1));
      panels()[1]!.dispose();
      picks[0]!({ id: 'plan' });
      await vi.waitFor(() => expect(picks).toHaveLength(2));
      picks[1]!({ id: 'default' });
      await vi.waitFor(() => expect(states(2).at(-1)?.mode).toBe('default'));
      expect(states(0).at(-1)?.mode).toBe('plan');
      expect(chats.hasOpenSession('s2')).toBe(false);
      expect(settings.get('s2')?.mode).toBe('gone');
    });

    it('実行モードの候補が空のCLIでも、注記を出して開く', async () => {
      await settings.save('s1', CHOSEN);
      replies['session/load'] = () => ({ models: MODELS });
      expect(await load()).toMatchObject({ model: 'm', mode: '' });
      await vi.waitFor(() =>
        expect(posted(0, 'chunk')).toEqual([expect.stringContaining('前回の実行モード「plan」')]),
      );
      expect(settings.get('s1')).toEqual(CHOSEN);
    });

    it('ローカルのモデルの会話では、実行モードだけを戻す', async () => {
      await settings.save('local', CHOSEN);
      expect(await load('local')).toMatchObject({ model: LOCAL.launch.modelId, mode: 'plan' });
      expect(calls('session/set_model')).toEqual([]);
    });

    it('ローカルのモデルの名前は残さない', async () => {
      await open({ kind: 'new', local: LOCAL } as Opened);
      expect(settings.get('s1')).toEqual({ model: '', mode: 'default' });
    });

    it('保存ファイルが壊れていても、注記を出して既定で開き、ファイルを書き換えない', async () => {
      const file = join(rootsDir, 'settings.json');
      writeFileSync(file, '{壊れた');
      chats.sessionSettings = new AgySessionSettingStore(file);
      const state = await load();
      expect(state).toMatchObject(DEFAULTS);
      await vi.waitFor(() =>
        expect(posted(0, 'chunk')).toEqual([expect.stringContaining('記録を読めない')]),
      );
      panels()[0]!.receive({ type: 'mode', id: 'plan' });
      await vi.waitFor(() => expect(posted(0, 'error').join()).toContain('保存できませんでした'));
      expect(readFileSync(file, 'utf8')).toBe('{壊れた');
    });

    it.each([
      ['文字列でない値', { model: 1, mode: 'plan' }],
      ['オブジェクトでない値', 'plan'],
    ])('会話の記録が%sでも、注記を出して既定で開き、選び直した値を残す', async (_name, v) => {
      const file = join(rootsDir, 'settings.json');
      const entries = { s1: { v, at: 1 }, s2: { v: CHOSEN, at: 1 } };
      writeFileSync(file, JSON.stringify({ version: 1, entries }));
      chats.sessionSettings = new AgySessionSettingStore(file);
      expect(await load()).toMatchObject(DEFAULTS);
      await vi.waitFor(() =>
        expect(posted(0, 'chunk')).toEqual([expect.stringContaining('記録を読めない')]),
      );
      chats.open('test', { kind: 'load', sessionId: 's2' });
      expect(await ready(1)).toMatchObject(CHOSEN);
      expect(posted(1, 'chunk')).toEqual([]);
      // 別の会話の保存でファイルが書き直された後も、読めなかったことを忘れない
      await chats.sessionSettings.save('s2', { mode: 'default' });
      expect(new AgySessionSettingStore(file).isUnreadableFor('s1')).toBe(true);
      panels()[0]!.receive({ type: 'mode', id: 'plan' });
      await vi.waitFor(() =>
        expect(new AgySessionSettingStore(file).get('s1')).toEqual({ model: '', mode: 'plan' }),
      );
    });

    it('文書レビューの会話の値は残さない', async () => {
      await chats.openReview({ cwd: 'test', modelId: 'm', title: '読者' });
      notify('s1', 'plan');
      expect(settings.get('s1')).toBeUndefined();
    });

    it('担当の交代では、受領中の値を残さず、担当が移った時点の値を残す', async () => {
      const modes = {
        currentModeId: 'accept-edits',
        availableModes: [{ id: 'default' }, { id: 'accept-edits' }],
      };
      replies['session/new'] = () => ({ sessionId: 's1', models: MODELS, modes });
      replies['session/load'] = () => ({ models: MODELS, modes });
      const successor = await chats.openTakeoverSuccessor('test', () => undefined);
      expect(calls('session/set_mode')).toEqual([{ sessionId: 's1', modeId: 'default' }]);
      expect(settings.get('s1')).toBeUndefined();
      await successor.prepare();
      expect(settings.get('s1')).toBeUndefined();
      successor.activate();
      expect(settings.get('s1')).toEqual({ model: 'base', mode: 'accept-edits' });
    });

    describe('共通画面の接続', () => {
      let connections: { state: ConversationState; adapter: RegisteredConversation }[];
      let emitted: ConversationEvent[];

      beforeEach(() => {
        connections = [];
        emitted = [];
        const register = (state: ConversationState, adapter: RegisteredConversation) => {
          connections.push({ state, adapter });
          return { dispose: vi.fn(), isPending: () => true };
        };
        chats.registerConversations(
          { conversations: { register } } as unknown as Parameters<
            AntigravityChats['registerConversations']
          >[0],
          'w',
        );
      });

      const execute = async (
        { state, adapter }: (typeof connections)[number],
        feature: string,
        payload: object = {},
      ) => {
        const result = await adapter.execute(
          {
            feature,
            requestId: `${feature}-${methods().length}`,
            target: state.target,
            expectedRevision: state.revision,
            payload,
          } as ConversationRequest,
          (event) => emitted.push(event),
        );
        if (result.ok) Object.assign(state, { revision: result.revision });
        return result;
      };
      /** 会話`s1`を始めて接続を閉じ、再開できる接続を返す。 */
      const disconnected = async () => {
        const first = connections[0]!;
        expect(await execute(first, 'start')).toMatchObject({ ok: true });
        chats.closeConversations('test', 's1');
        const again = connections.at(-1)!;
        expect(again.state.target.sessionId).toBe('s1');
        bridge.request.mockClear();
        return again;
      };

      it('会話のタブで選んだ値へ、送信より前に戻す', async () => {
        const again = await disconnected();
        await settings.save('s1', CHOSEN);
        expect(await execute(again, 'resume')).toMatchObject({ ok: true });
        expect(chats.missionControlSessions().map(({ model }) => model)).toEqual(['m']);
        // MCPの渡し直しで、送信の直前にもう一度読み込む場面
        for (const connection of (chats as unknown as { conversations: Set<object> }).conversations)
          Object.assign(connection, { refreshMcp: true });
        expect(await execute(again, 'send', { text: '依頼' })).toMatchObject({ ok: true });
        const applied = ['session/load', 'session/set_model', 'session/set_mode'];
        expect(methods()).toEqual([...applied, ...applied, 'session/prompt']);
        expect(settings.get('s1')).toEqual(CHOSEN);
      });

      it('始めた会話と、CLIが変えた実行モードを、後で開くタブと共有する', async () => {
        await execute(connections[0]!, 'start');
        expect(settings.get('s1')).toEqual(DEFAULTS);
        notify('s1', 'plan');
        chats.closeConversations('test', 's1');
        expect(await load()).toMatchObject({ model: 'base', mode: 'plan' });
      });

      it('前回の値が無い会話では、CLIの既定を残さない', async () => {
        const again = await disconnected();
        settings = chats.sessionSettings = new AgySessionSettingStore();
        chats.closeConversations('test', 's1');
        expect(await execute(again, 'resume')).toMatchObject({ ok: true });
        notify('s1', 'default');
        expect(settings.get('s1')).toBeUndefined();
      });

      it('前回の実行モードを使えなければ再開を失敗にし、タブで選び直すよう伝える', async () => {
        const again = await disconnected();
        await settings.save('s1', { model: 'm', mode: 'gone' });
        expect(await execute(again, 'resume')).toMatchObject({ ok: false, reason: 'failed' });
        expect(vi.mocked(window.showWarningMessage).mock.calls.flat().join()).toContain(
          '会話のタブで開き、実行モードを選び直してください',
        );
        expect(settings.get('s1')).toEqual({ model: 'm', mode: 'gone' });
        // 選び直した後は再開できる
        await settings.save('s1', { mode: 'plan' });
        expect(await execute(connections.at(-1)!, 'resume')).toMatchObject({ ok: true });
      });

      it('前回のモデルだけを使えなければ、警告を出して実行モードを戻す', async () => {
        const again = await disconnected();
        await settings.save('s1', { model: 'gone', mode: 'plan' });
        expect(await execute(again, 'resume')).toMatchObject({ ok: true });
        expect(calls('session/set_mode')).toEqual([{ sessionId: 's1', modeId: 'plan' }]);
        await vi.waitFor(() =>
          expect(emitted).toContainEqual(
            expect.objectContaining({
              kind: 'warning',
              text: expect.stringContaining('前回のモデル「gone」'),
            }),
          ),
        );
      });
    });
  });
});
