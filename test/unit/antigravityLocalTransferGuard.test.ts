import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { ExtensionContext } from 'vscode';

import { AntigravityChats } from '../../src/antigravity/chat';
import type { CapabilitiesView } from '../../src/provider/capabilities';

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
      return { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: {} };
    }
  },
}));

const confirmGoal = vi.hoisted(() => vi.fn());
vi.mock('../../src/antigravity/goal', () => ({ confirmGoal }));

const MODELS = { currentModelId: 'm', availableModels: [{ modelId: 'm' }] };
const MODES = {
  currentModeId: 'accept-edits',
  availableModes: [{ id: 'default' }, { id: 'accept-edits' }],
};
const LAUNCH = {
  endpoint: { id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434' },
  modelId: 'qwen3:1.7b',
  modelDigest: 'd1',
  contextTokens: 8192,
};
/** 照合し直した推論先。照合のたびに文脈の上限などを取り直すので、元の`LAUNCH`とは別の値にする。 */
const PREPARED = { ...LAUNCH, contextTokens: 32768 };
const goalPlan = {
  initialPrompt: '初回',
  continuePrompt: '続き',
  maxIterations: 2,
  goal: { purpose: '目的', acceptanceCriteria: '条件' },
};

/** ローカルの会話の記録先の代役。`stay`が真を返すIDの会話をローカルとして扱う。 */
function fakeLocal(stay: (id: string) => boolean, homeDir = 'home') {
  return {
    mustStayLocal: stay,
    prepareExisting: async () => ({ ok: true }),
    start: async () => ({
      wrap: undefined,
      homeDir,
      version: '1',
      gitMasks: [],
      close: async () => undefined,
    }),
    record: vi.fn(async () => undefined),
    discardHome: async () => undefined,
    prepareNew: vi.fn(async (): Promise<unknown> => ({ ok: true, local: { launch: PREPARED } })),
    selectionOf: vi.fn((): unknown => undefined),
  };
}
const panelPosted = (panel: Panel | undefined, type: string, text: string): boolean =>
  (panel?.post.mock.calls ?? []).some(
    ([m]) =>
      (m as { type?: string }).type === type && (m as { text?: string }).text?.includes(text),
  );

describe('Antigravityのローカルの会話の内容を外へ渡さない操作の拒否（Issue #2671）', () => {
  let chats: AntigravityChats;
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(bridge, {
      trusted: true,
      messaging: false,
      grant: undefined,
      jailProblem: undefined,
      neverExit: false,
      panels: [],
      acps: [],
      jailArgs: [],
    });
    let n = 0;
    bridge.request.mockImplementation(async (method: string) => {
      if (method === 'session/new') return { sessionId: 's' + ++n, models: MODELS, modes: MODES };
      if (method === 'session/load') return { models: MODELS, modes: MODES };
      if (method === 'session/prompt') return { stopReason: 'end_turn' };
      return {};
    });
    chats = new AntigravityChats(
      { subscriptions: [], extensionUri: {} } as unknown as ExtensionContext,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
    );
  });

  /** 会話`s1`を開いて、準備ができるまで待つ。`stay`が真ならローカルの会話。 */
  async function open(
    stay: boolean,
    source: Parameters<AntigravityChats['open']>[1] = { kind: 'new' },
  ): Promise<void> {
    chats.local = fakeLocal((id) => stay && id === 's1') as unknown as NonNullable<
      AntigravityChats['local']
    >;
    chats.open('test', source);
    panels()[0]?.receive({ type: 'ready' });
    await vi.waitFor(() => expect(chats.hasOpenSession('s1')).toBe(true));
    await vi.waitFor(() =>
      expect(panels()[0]?.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'state' })),
    );
  }
  const tabId = (): string =>
    [...(chats as unknown as { tabs: Set<{ messagingId: string }> }).tabs][0]!.messagingId;

  describe('使えるスキル・ツールの一覧で読むHOME（Issue #2875）', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(await realpath(tmpdir()), 'agy-capabilities-'));
      for (const [root, name] of [
        ['user', 'user-skill'],
        ['isolated', 'isolated-skill'],
      ] as const) {
        const config = join(dir, root, '.gemini', 'config');
        await mkdir(join(config, 'skills', name), { recursive: true });
        await writeFile(join(config, 'skills', name, 'SKILL.md'), '---\nname: x\n---\n');
        await writeFile(
          join(config, 'mcp_config.json'),
          JSON.stringify({ mcpServers: { [`${root}-mcp`]: { command: 'x' } } }),
        );
      }
      vi.stubEnv('HOME', join(dir, 'user'));
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    });
    const userItems = async (): Promise<string[]> => {
      const [tab] = (
        chats as unknown as { tabs: Set<{ capabilities(): Promise<CapabilitiesView> }> }
      ).tabs;
      const { launch } = await tab!.capabilities();
      if (!launch.ok) throw new Error(launch.reason);
      return launch.items
        .map((item) => item.name)
        .filter((name) => /^(user|isolated)-/.test(name))
        .sort();
    };

    it('端末のモデルの会話は、会話の隔離HOMEの設定を出す', async () => {
      chats.local = fakeLocal(() => true, join(dir, 'isolated')) as unknown as NonNullable<
        AntigravityChats['local']
      >;
      chats.open('test', { kind: 'new', local: { launch: LAUNCH } } as never);
      panels()[0]?.receive({ type: 'ready' });
      await vi.waitFor(() => expect(chats.hasOpenSession('s1')).toBe(true));
      expect(await userItems()).toEqual(['isolated-mcp', 'isolated-skill']);
    });

    it('隔離HOMEがまだ無い端末のモデルの会話は、利用者の設定を候補に出さない', async () => {
      chats.local = fakeLocal(() => true) as unknown as NonNullable<AntigravityChats['local']>;
      chats.open('test', { kind: 'new', local: { launch: LAUNCH } } as never);
      expect(await userItems()).toEqual([]);
    });

    it('クラウドの会話は、利用者のHOMEの設定を出す', async () => {
      await open(false);
      expect(await userItems()).toEqual(['user-mcp', 'user-skill']);
    });
  });

  it('子の記録は、利用者のHOMEではなく会話の隔離HOMEから読む（Issue #2713）', async () => {
    const [parent, child, launch] = [1, 2, 3].map(
      (n) => `0000000${n}-0000-4000-8000-000000000000`,
    ) as [string, string, string];
    const home = await mkdtemp(join(await realpath(tmpdir()), 'agy-child-home-'));
    const brain = join(home, '.gemini', 'antigravity-cli', 'brain');
    const put = async (conversation: string, folder: string, name: string, value: object) => {
      const target = join(brain, conversation, '.system_generated', folder);
      await mkdir(target, { recursive: true });
      await writeFile(join(target, `${name}.json`), JSON.stringify(value));
    };
    try {
      await put(parent, 'subagents', child, {});
      await put(child, 'messages', launch, {
        sender: parent,
        timestamp: '2026-12-23T00:00:00Z',
        sourceMetadata: { tool: { toolCall: { id: launch } } },
      });
      bridge.request.mockImplementation(async (method: string) =>
        method === 'session/new' ? { sessionId: parent, models: MODELS, modes: MODES } : {},
      );
      chats.local = fakeLocal(() => true, home) as unknown as NonNullable<
        AntigravityChats['local']
      >;
      chats.open('test', { kind: 'new', local: { launch: LAUNCH } } as never);
      panels()[0]?.receive({ type: 'ready' });
      await vi.waitFor(() => expect(chats.hasOpenSession(parent)).toBe(true));
      const { events } = bridge.acps[0] as { events: { update: (p: object) => void } };
      events.update({
        sessionId: parent,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: launch,
          name: 'invoke_subagent',
          status: 'in_progress',
          rawInput: { Role: '調査' },
        },
      });
      const [tab] = (chats as unknown as { tabs: Set<{ turnSource: () => Promise<unknown> }> })
        .tabs;
      expect(JSON.stringify(await tab?.turnSource())).toContain(child);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  describe('モデルの削除と推論サーバーの停止で使用中に数える会話（Issue #2434）', () => {
    it('推論先を持って始めた会話は、照合した接続先とモデルで、タブごとのIDで数える', async () => {
      await open(false, { kind: 'new', local: { launch: LAUNCH } } as never);
      expect(chats.localSessions()).toEqual([
        {
          provider: 'antigravity',
          threadId: tabId(),
          title: expect.any(String),
          activity: 'idle',
          localBaseUrl: LAUNCH.endpoint.baseUrl,
          modelId: LAUNCH.modelId,
        },
      ]);
    });

    it('記録だけでローカルと分かる会話は、記録の推論先を登録から引く', async () => {
      bridge.endpoints = [{ id: 'gpu', label: 'GPU', baseUrl: 'http://127.0.0.1:9' }];
      await open(true);
      vi.mocked(chats.local!.selectionOf).mockReturnValue({
        endpointId: 'gpu',
        modelId: 'm1',
        modelDigest: 'd',
      });
      expect(chats.localSessions()).toEqual([
        expect.objectContaining({ localBaseUrl: 'http://127.0.0.1:9', modelId: 'm1' }),
      ]);
    });

    it('再開した会話は、記録や登録より、接続時に照合し直した推論先で数える', async () => {
      bridge.endpoints = [{ id: 'gpu', label: 'GPU', baseUrl: 'http://127.0.0.1:9' }];
      const prepared = {
        ...LAUNCH,
        endpoint: { id: 'gpu', label: 'GPU', baseUrl: 'http://127.0.0.1:18450' },
        modelId: 'm-prepared',
      };
      chats.local = {
        ...fakeLocal((id) => id === 's1'),
        prepareExisting: async () => ({ ok: true, local: { launch: prepared } }),
      } as unknown as NonNullable<AntigravityChats['local']>;
      chats.open('test', { kind: 'load', sessionId: 's1' });
      panels()[0]?.receive({ type: 'ready' });
      await vi.waitFor(() => expect(chats.hasOpenSession('s1')).toBe(true));
      vi.mocked(chats.local!.selectionOf).mockReturnValue({
        endpointId: 'gpu',
        modelId: 'm-stored',
        modelDigest: 'd',
      });
      // 照合前は記録と登録から引く。照合が済んだら、照合した推論先に切り替わる
      await vi.waitFor(() =>
        expect(chats.localSessions()).toEqual([
          expect.objectContaining({
            localBaseUrl: 'http://127.0.0.1:18450',
            modelId: 'm-prepared',
          }),
        ]),
      );
    });

    it('応答中の会話は、使用中の状態をrunningで渡す', async () => {
      await open(false, { kind: 'new', local: { launch: LAUNCH } } as never);
      expect(chats.localSessions()).toEqual([expect.objectContaining({ activity: 'idle' })]);
      // 制約: 応答中の数（`turns`）を直接立てて、`localUse()`の分岐だけを確かめる。
      // 送信で`turns`が増えることは、このテストでは通していない
      (chats as unknown as { tabs: Set<{ turns: number }> }).tabs.forEach((t) => (t.turns = 1));
      expect(chats.localSessions()).toEqual([expect.objectContaining({ activity: 'running' })]);
    });

    it('接続先もモデルも分からないローカルの会話も、数から落とさない', async () => {
      bridge.endpoints = [];
      await open(true);
      const [use] = chats.localSessions();
      expect(use).toMatchObject({ provider: 'antigravity', threadId: tabId() });
      expect(use).not.toHaveProperty('localBaseUrl');
      expect(use).not.toHaveProperty('modelId');
    });

    it('タブを開いた時点で、接続を待たずに会話の変化を知らせる', () => {
      const changed = vi.fn();
      chats.onSessionsChanged = changed;
      chats.local = fakeLocal(() => false) as unknown as NonNullable<AntigravityChats['local']>;
      chats.open('test', { kind: 'new', local: { launch: LAUNCH } } as never);
      expect(changed).toHaveBeenCalled();
      expect(chats.localSessions()).toEqual([
        expect.objectContaining({ localBaseUrl: LAUNCH.endpoint.baseUrl }),
      ]);
    });

    it('クラウドの会話は数えない', async () => {
      await open(false);
      expect(chats.localSessions()).toEqual([]);
    });
  });

  describe('一覧の設定欄で使用量と解放予定を調べるモデル（Issue #2437）', () => {
    const listedModel = (): unknown =>
      [
        ...(chats as unknown as { tabs: Set<{ listState(): { tab: { localModel?: unknown } } }> })
          .tabs,
      ][0]!.listState().tab.localModel;

    it('推論先を持って始めた会話は、照合した接続先・モデル・中身を渡す', async () => {
      await open(false, { kind: 'new', local: { launch: LAUNCH } } as never);
      expect(listedModel()).toEqual({
        endpointId: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        modelId: 'qwen3:1.7b',
        modelDigest: 'd1',
      });
    });

    it('記録だけでローカルと分かる会話は、記録の指定を渡し、隔離HOMEの名前は渡さない', async () => {
      await open(true);
      vi.mocked(chats.local!.selectionOf).mockReturnValue({
        endpointId: 'gpu',
        modelId: 'm1',
        modelDigest: 'd',
        homeDir: 'home-s1',
      } as never);
      expect(listedModel()).toEqual({ endpointId: 'gpu', modelId: 'm1', modelDigest: 'd' });
    });

    it('推論先と記録の両方がある会話は、記録より照合した推論先を渡す', async () => {
      await open(true, { kind: 'new', local: { launch: LAUNCH } } as never);
      vi.mocked(chats.local!.selectionOf).mockReturnValue({
        endpointId: 'gpu',
        modelId: 'm1',
        modelDigest: 'd',
        homeDir: 'home-s1',
      } as never);
      expect(listedModel()).toEqual({
        endpointId: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        modelId: 'qwen3:1.7b',
        modelDigest: 'd1',
      });
    });

    it('クラウドの会話には渡さない', async () => {
      await open(false);
      expect(listedModel()).toBeUndefined();
    });
  });

  describe('ローカルと判定する条件', () => {
    it('記録に残っている会話は、タブがローカルの推論先を持たなくてもローカルとして扱う', async () => {
      await open(true);
      expect(chats.takeoverSource('s1')?.blocked()).toContain('担当CLIの交代');
    });

    it('推論先を持って始めた会話は、記録の判定が偽でもローカルとして扱う', async () => {
      await open(false, { kind: 'new', local: { launch: LAUNCH } } as never);
      expect(chats.takeoverSource('s1')?.blocked()).toContain('担当CLIの交代');
    });

    it('どれにも当たらないクラウドの会話は、ローカルとして扱わない', async () => {
      await open(false);
      expect(chats.takeoverSource('s1')?.blocked()).toBeUndefined();
    });
  });

  describe('使用量の表示', () => {
    /** agyの`usage_update`を届ける。sizeはGeminiの文脈の上限。 */
    function usage(): void {
      const { events } = bridge.acps[0] as {
        events: { update: (p: unknown) => void };
      };
      events.update({
        sessionId: 's1',
        update: { sessionUpdate: 'usage_update', used: 1200, size: 1_048_576 },
      });
    }

    it('ローカルの会話は、分母を推論先の文脈の上限にする', async () => {
      await open(false, { kind: 'new', local: { launch: LAUNCH } } as never);
      usage();
      expect(panelPosted(panels()[0], 'usage', '使用量 1200 / 8192')).toBe(true);
      expect(panelPosted(panels()[0], 'usage', '1048576')).toBe(false);
    });

    it('クラウドの会話は、agyの返した上限のまま出す', async () => {
      await open(false);
      usage();
      expect(panelPosted(panels()[0], 'usage', '使用量 1200 / 1048576')).toBe(true);
    });
  });

  describe('自動の引き継ぎ（Issue #2677）', () => {
    /** 自動の引き継ぎを有効にして1回送り、応答中に上限を超える使用量を届けて終わりを待つ。 */
    async function sendOverLimit(): Promise<void> {
      bridge.request.mockImplementation(async (method: string, params: unknown) => {
        if (method === 'session/new') return { sessionId: 's1', models: MODELS, modes: MODES };
        if (method !== 'session/prompt') return {};
        const { events } = bridge.acps[0] as { events: { update: (p: unknown) => void } };
        const sessionId = (params as { sessionId: string }).sessionId;
        events.update({
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完了' } },
        });
        // 上限（ローカル8192、クラウド1048576）をどちらも超える量
        events.update({
          sessionId,
          update: { sessionUpdate: 'usage_update', used: 2_000_000, size: 1_048_576 },
        });
        return { stopReason: 'end_turn' };
      });
      panels()[0]?.receive({ type: 'autoHandoff', enabled: true });
      panels()[0]?.receive({ type: 'send', text: '依頼', model: 'm', mode: 'accept-edits' });
      // `end`を送った後、同じ同期の処理の中で`finish`と`handoff`の冒頭（断りの文・確認）まで進む。
      // `end`が見えた時点で判定は済んでいるので、時間で待たない
      await vi.waitFor(() =>
        expect(panels()[0]?.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'end' })),
      );
    }

    it('ローカルの会話は、残りが0%でも自動の引き継ぎを動かさず、断りの文も出さない', async () => {
      await open(true);
      await sendOverLimit();
      expect(panelPosted(panels()[0], 'status', '新しいタブへの引き継ぎを使えません')).toBe(false);
      expect(vscodeInfo()).not.toHaveBeenCalled();
      expect(panels()).toHaveLength(1);
    });

    it('クラウドの会話は、残りが0%なら自動の引き継ぎへ進む', async () => {
      await open(false);
      await sendOverLimit();
      await vi.waitFor(() => expect(vscodeInfo()).toHaveBeenCalled());
    });
  });

  describe('担当の交代', () => {
    it('ローカルの会話は、交代できない理由を返す', async () => {
      await open(true);
      expect(chats.takeoverSource('s1')?.blocked()).toBe(
        'ローカルの会話では、内容を外部へ送らないよう、担当CLIの交代を使えません',
      );
    });

    it('クラウドの会話は交代できる', async () => {
      await open(false);
      expect(chats.takeoverSource('s1')?.blocked()).toBeUndefined();
    });
  });

  describe('議論の問い', () => {
    it('ローカルの会話は、議論の問いを断り、未対応として返す', async () => {
      await open(true);
      await expect(
        chats.sideAsk(tabId(), '問い', new AbortController().signal, 1000),
      ).resolves.toEqual({
        ok: false,
        error: 'ローカルの会話では、内容を外部へ送らないよう、議論を使えません',
        unsupported: true,
      });
    });

    it('クラウドの会話は、議論を断る文言では返さない', async () => {
      await open(false);
      const result = await chats.sideAsk(tabId(), '問い', new AbortController().signal, 1000);
      expect(result.ok === false && result.error).not.toContain('議論を使えません');
    });
  });

  describe('会話間連携', () => {
    function withMessaging(): void {
      bridge.messaging = true;
      chats.messaging = {
        register: () => ({
          url: 'http://127.0.0.1:1/mcp',
          bind: vi.fn(),
          dispose: vi.fn(),
          isPending: () => false,
        }),
      } as unknown as NonNullable<AntigravityChats['messaging']>;
      bridge.request.mockImplementation(async (method: string) => {
        if (method === 'session/new') return { sessionId: 's1', models: MODELS, modes: MODES };
        return {};
      });
    }
    // 連携の宛先に出す会話の登録が、ACP初期化の`mcpCapabilities.http`を必要とする

    it('クラウドの会話は、連携の一覧に出て、届いたメッセージの確認へ進む', async () => {
      chats.local = fakeLocal(() => false) as unknown as NonNullable<AntigravityChats['local']>;
      withMessaging();
      chats.open('test', { kind: 'new', messaging: true });
      panels()[0]?.receive({ type: 'ready' });
      await vi.waitFor(() => expect(chats.messagingSessions('w')).toHaveLength(1));
      await chats.receiveMessage(tabId(), '内容');
      expect(vscodeWarning()).toHaveBeenCalled();
    });

    it('ローカルの会話は、連携の一覧に出ず、届いたメッセージも受けない', async () => {
      chats.local = fakeLocal((id) => id === 's1') as unknown as NonNullable<
        AntigravityChats['local']
      >;
      withMessaging();
      chats.open('test', { kind: 'new', messaging: true });
      panels()[0]?.receive({ type: 'ready' });
      await vi.waitFor(() => expect(chats.hasOpenSession('s1')).toBe(true));
      await vi.waitFor(() =>
        expect(panels()[0]?.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'state' })),
      );
      expect(chats.messagingSessions('w')).toEqual([]);
      await expect(chats.receiveMessage(tabId(), '内容')).resolves.toEqual({
        ok: false,
        error: '会話が使用中か連携が無効です。',
      });
      expect(vscodeWarning()).not.toHaveBeenCalled();
    });
  });

  describe('ループの達成判定', () => {
    const startLoop = (): void => panels()[0]?.receive({ type: 'startLoop', plan: goalPlan });

    it('ローカルの会話は、達成判定の確認へ進まずに断る', async () => {
      await open(true);
      startLoop();
      await vi.waitFor(() =>
        expect(panelPosted(panels()[0], 'error', 'ループの達成判定を使えません')).toBe(true),
      );
      expect(confirmGoal).not.toHaveBeenCalled();
    });

    it('クラウドの会話は、達成判定の確認へ進む', async () => {
      await open(false);
      startLoop();
      await vi.waitFor(() => expect(confirmGoal).toHaveBeenCalledTimes(1));
    });
  });

  describe('新しいタブへの引き継ぎ', () => {
    // 引き継ぐ会話の履歴ができるよう、先に1回送って応答が終わるのを待つ
    const handoff = async (): Promise<void> => {
      panels()[0]?.receive({ type: 'send', text: '依頼', model: 'm', mode: 'accept-edits' });
      await vi.waitFor(() =>
        expect(bridge.request.mock.calls.some(([m]) => m === 'session/prompt')).toBe(true),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      panels()[0]?.receive({ type: 'handoff' });
    };

    it('ローカルの会話は、確認も出さずに断りを表示し、タブを増やさない', async () => {
      await open(true);
      await handoff();
      await vi.waitFor(() =>
        expect(panelPosted(panels()[0], 'status', '新しいタブへの引き継ぎを使えません')).toBe(true),
      );
      expect(vscodeInfo()).not.toHaveBeenCalled();
      expect(panels()).toHaveLength(1);
    });

    it('クラウドの会話は、引き継ぎの確認へ進む', async () => {
      await open(false);
      await handoff();
      await vi.waitFor(() => expect(vscodeInfo()).toHaveBeenCalledTimes(1));
      expect(panelPosted(panels()[0], 'status', '新しいタブへの引き継ぎを使えません')).toBe(false);
    });
  });

  describe('「新しい会話」と「ここから分岐」（Issue #2676）', () => {
    type Fake = ReturnType<typeof fakeLocal>;
    const fake = (): Fake => chats.local as unknown as Fake;
    /** 開いた会話のタブから、次の会話を開く`manager.open`の呼び出しを捕まえる。 */
    const spyOpen = () => vi.spyOn(chats, 'open').mockImplementation(() => undefined);
    const LOCAL_SOURCE = { kind: 'new', local: { launch: LAUNCH } } as never;
    const CHOICE = { endpointId: 'ollama', modelId: 'qwen3:1.7b' };

    it('ローカルの会話の「新しい会話」は、同じ推論先とモデルで照合し直し、ローカルの会話として開く', async () => {
      await open(false, LOCAL_SOURCE);
      const opened = spyOpen();
      panels()[0]?.receive({ type: 'new' });
      await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
      expect(fake().prepareNew).toHaveBeenCalledWith(CHOICE, expect.any(AbortSignal));
      expect(opened).toHaveBeenCalledWith('test', { kind: 'new', local: { launch: PREPARED } }, '');
    });

    it('ローカルの会話の「ここから分岐」は、本文と実行モードを渡し、モデルは照合した1つにする', async () => {
      await open(false, LOCAL_SOURCE);
      const opened = spyOpen();
      panels()[0]?.receive({ type: 'branch', text: '前の本文' });
      await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
      expect(fake().prepareNew).toHaveBeenCalledWith(CHOICE, expect.any(AbortSignal));
      expect(opened).toHaveBeenCalledWith(
        'test',
        {
          kind: 'new',
          settings: { model: 'qwen3:1.7b', mode: 'accept-edits' },
          autoHandoff: false,
          autoApprove: false,
          branchedFrom: 's1',
          local: { launch: PREPARED },
        },
        '前の本文',
      );
    });

    it('記録だけでローカルと分かる会話は、記録の推論先で照合する', async () => {
      await open(true);
      fake().selectionOf.mockReturnValue({ ...CHOICE, modelDigest: 'd1' });
      const opened = spyOpen();
      panels()[0]?.receive({ type: 'new' });
      await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
      expect(fake().selectionOf).toHaveBeenCalledWith('s1');
      expect(fake().prepareNew).toHaveBeenCalledWith(CHOICE, expect.any(AbortSignal));
      expect(opened).toHaveBeenCalledWith('test', { kind: 'new', local: { launch: PREPARED } }, '');
    });

    it('記録の推論先も取れなければ、外部のモデルで開かずに理由を出す', async () => {
      await open(true);
      const opened = spyOpen();
      panels()[0]?.receive({ type: 'new' });
      await vi.waitFor(() =>
        expect(panelPosted(panels()[0], 'error', '推論先を確かめられない')).toBe(true),
      );
      expect(fake().prepareNew).not.toHaveBeenCalled();
      expect(opened).not.toHaveBeenCalled();
    });

    it('照合に失敗したら、外部のモデルで開かずに照合の理由を出す', async () => {
      await open(false, LOCAL_SOURCE);
      fake().prepareNew.mockResolvedValue({ ok: false, message: 'モデルの中身が変わっています' });
      const opened = spyOpen();
      panels()[0]?.receive({ type: 'branch', text: '前の本文' });
      await vi.waitFor(() =>
        expect(panelPosted(panels()[0], 'error', 'モデルの中身が変わっています')).toBe(true),
      );
      expect(opened).not.toHaveBeenCalled();
    });

    it('照合の間に押し直しても照合を重ねず、照合の間にタブを閉じたら開かない', async () => {
      await open(false, LOCAL_SOURCE);
      let finish: (value: unknown) => void = () => undefined;
      fake().prepareNew.mockReturnValue(new Promise((resolve) => (finish = resolve)) as never);
      const opened = spyOpen();
      panels()[0]?.receive({ type: 'new' });
      await vi.waitFor(() => expect(fake().prepareNew).toHaveBeenCalledTimes(1));
      panels()[0]?.receive({ type: 'new' });
      await vi.waitFor(() =>
        expect(panelPosted(panels()[0], 'error', 'ローカルの推論先を確かめています')).toBe(true),
      );
      expect(fake().prepareNew).toHaveBeenCalledTimes(1);
      panels()[0]?.dispose();
      finish({ ok: true, local: { launch: PREPARED } });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(opened).not.toHaveBeenCalled();
    });

    it('照合に失敗した後に押し直すと、照合し直して開く', async () => {
      await open(false, LOCAL_SOURCE);
      fake().prepareNew.mockResolvedValueOnce({ ok: false, message: '推論先が止まっています' });
      const opened = spyOpen();
      panels()[0]?.receive({ type: 'new' });
      await vi.waitFor(() =>
        expect(panelPosted(panels()[0], 'error', '推論先が止まっています')).toBe(true),
      );
      panels()[0]?.receive({ type: 'new' });
      await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
      expect(fake().prepareNew).toHaveBeenCalledTimes(2);
      expect(panelPosted(panels()[0], 'error', 'ローカルの推論先を確かめています')).toBe(false);
    });

    it('照合が成功しても推論先を返さなければ、外部のモデルで開かない', async () => {
      await open(false, LOCAL_SOURCE);
      fake().prepareNew.mockResolvedValue({ ok: true } as never);
      const opened = spyOpen();
      panels()[0]?.receive({ type: 'new' });
      await vi.waitFor(() =>
        expect(panelPosted(panels()[0], 'error', 'ローカルの推論先を照合できない')).toBe(true),
      );
      expect(opened).not.toHaveBeenCalled();
    });

    it('ローカルの会話の記録先が無ければ、外部のモデルで開かずに理由を出す', async () => {
      await open(false, LOCAL_SOURCE);
      (chats as unknown as { local: undefined }).local = undefined;
      const opened = spyOpen();
      panels()[0]?.receive({ type: 'new' });
      await vi.waitFor(() =>
        expect(panelPosted(panels()[0], 'error', '推論先を確かめられない')).toBe(true),
      );
      expect(opened).not.toHaveBeenCalled();
    });

    it('照合した推論先と記録が食い違えば、照合した推論先を使う', async () => {
      await open(true, LOCAL_SOURCE);
      fake().selectionOf.mockReturnValue({ endpointId: 'other', modelId: 'x', modelDigest: 'd9' });
      const opened = spyOpen();
      panels()[0]?.receive({ type: 'new' });
      await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
      expect(fake().prepareNew).toHaveBeenCalledWith(CHOICE, expect.any(AbortSignal));
    });

    it('クラウドの会話は、照合せずに今までどおり開く', async () => {
      await open(false);
      const opened = spyOpen();
      panels()[0]?.receive({ type: 'new' });
      panels()[0]?.receive({ type: 'branch', text: '前の本文' });
      await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(2));
      expect(opened).toHaveBeenNthCalledWith(1, 'test', { kind: 'new' }, '');
      expect(opened).toHaveBeenNthCalledWith(
        2,
        'test',
        {
          kind: 'new',
          settings: { model: 'm', mode: 'accept-edits' },
          autoHandoff: false,
          autoApprove: false,
          branchedFrom: 's1',
        },
        '前の本文',
      );
      expect(fake().prepareNew).not.toHaveBeenCalled();
    });
  });
});

function vscodeWarning(): ReturnType<typeof vi.fn> {
  return vscodeWindow().showWarningMessage;
}
function vscodeInfo(): ReturnType<typeof vi.fn> {
  return vscodeWindow().showInformationMessage;
}
function vscodeWindow() {
  return vscode.window as unknown as Record<
    'showWarningMessage' | 'showInformationMessage',
    ReturnType<typeof vi.fn>
  >;
}
