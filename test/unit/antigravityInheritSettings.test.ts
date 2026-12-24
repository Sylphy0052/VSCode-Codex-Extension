import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { window, type ExtensionContext } from 'vscode';

import { AntigravityChats } from '../../src/antigravity/chat';
import type { State } from '../../src/antigravity/protocol';
import { AgySessionRootStore } from '../../src/antigravity/sessionRootStore';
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
  endpoints: [] as { id: string; label: string; baseUrl: string }[],
}));
const jailWrap = vi.hoisted(() => vi.fn());
const panels = (): Panel[] => bridge.panels as Panel[];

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
});
