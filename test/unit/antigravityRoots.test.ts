import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { ExtensionContext } from 'vscode';

import { AntigravityChats } from '../../src/antigravity/chat';
import { AgySessionRootStore } from '../../src/antigravity/sessionRootStore';

type Wrap = (file: string, args: readonly string[]) => { file: string; args: string[] };
type Events = {
  update(p: unknown): void;
  closed(reason: string): void;
  permission(p: Record<string, unknown>, id: number): Promise<string | undefined>;
};

const bridge = vi.hoisted(() => ({
  createPanel: vi.fn(),
  disposePanel: vi.fn(),
  receive: undefined as ((message: unknown) => void) | undefined,
  postMessage: vi.fn(),
  request: vi.fn(),
  caps: {} as object,
  events: undefined as Events | undefined,
  wraps: [] as (Wrap | undefined)[],
  exited: Promise.resolve() as Promise<void>,
  jailProblem: vi.fn(
    async (_readOnly: readonly string[]): Promise<string | undefined> => undefined,
  ),
}));

vi.mock('../../src/htmlReport', () => ({
  beginConversationReport: () => undefined,
  captureHtmlReportTurn: () => undefined,
  linkReportSession: vi.fn(),
  reportChat: vi.fn(),
}));
vi.mock('vscode', () => ({
  env: {},
  workspace: {
    onDidGrantWorkspaceTrust: vi.fn(),
    isTrusted: true,
    workspaceFolders: [{ uri: { scheme: 'file', fsPath: 'test' } }],
    onDidChangeConfiguration: vi.fn(),
    onDidChangeWorkspaceFolders: vi.fn(),
    getConfiguration: () => ({ get: () => undefined }),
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
  executable: () => 'agy',
  cliModels: vi.fn(async () => new Map()),
  Acp: class {
    running = true;
    constructor(_file: string, _cwd: string, events: Events, wrap?: Wrap) {
      bridge.events = events;
      bridge.wraps.push(wrap);
    }
    initialize() {
      return bridge.caps;
    }
    request = bridge.request;
    exited = bridge.exited;
    cancel = vi.fn();
    dispose() {}
  },
}));
vi.mock('../../src/antigravity/rootJail', async (original) => ({
  ...(await original<typeof import('../../src/antigravity/rootJail')>()),
  findRootJailProblem: bridge.jailProblem,
}));

const calls = (method: string): unknown[] =>
  bridge.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
const posted = (type: string): unknown[] =>
  bridge.postMessage.mock.calls.map(([event]) => event).filter((event) => event.type === type);

const session = {
  sessionId: 's',
  models: { currentModelId: 'base', availableModels: [{ modelId: 'base' }] },
  modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
};

describe('Antigravityの会話にリポジトリを追加する（Issue #2420）', () => {
  const target = { threadId: 's', cwd: 'test' };
  let chats: AntigravityChats;
  let endTurn: ((result: object) => void)[];
  let dir: string;
  let editable: string;
  let readOnly: string;
  let parentOf: Map<string, string>;
  let unread: boolean;
  let unsupported: true | undefined;
  let store: AgySessionRootStore;

  const start = async (caps: object): Promise<void> => {
    bridge.caps = caps;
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
  };
  const changeRoots = (value: { path: string; access: 'read' | 'write' }[]) =>
    chats.controlFromList({ ...target, action: 'changeSetting', setting: 'roots', value });
  const row = () => chats.missionControlSessions()[0];
  /** 開き直した後の新しいタブを動かし、接続が終わるまで待つ。 */
  const ready = async (): Promise<void> => {
    bridge.receive?.({ type: 'ready' });
    await vi.waitFor(() => expect(calls('session/load')).toHaveLength(1));
    await vi.waitFor(() => expect(posted('state').length).toBeGreaterThan(0));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    bridge.wraps = [];
    bridge.exited = Promise.resolve();
    bridge.jailProblem.mockResolvedValue(undefined);
    endTurn = [];
    const replies: Record<string, () => unknown> = {
      'session/new': () => session,
      'session/load': () => ({ models: session.models, modes: session.modes }),
      'session/set_model': () => ({}),
      'session/set_mode': () => ({}),
      'session/prompt': () => new Promise((resolve) => endTurn.push(resolve)),
    };
    bridge.request.mockImplementation(async (method: string) => replies[method]?.());
    chats = new AntigravityChats(
      { subscriptions: [], extensionUri: {} } as unknown as ExtensionContext,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
    );
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'agy-roots-')));
    editable = join(dir, 'editable');
    readOnly = join(dir, 'readonly');
    mkdirSync(editable);
    mkdirSync(readOnly);
    parentOf = new Map();
    unread = false;
    unsupported = undefined;
    store = new AgySessionRootStore(join(dir, 'records'), async () => ({
      parentOf,
      unread,
      ...(unsupported && { unsupported }),
    }));
    chats.sessionRoots = store;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    bridge.caps = {};
  });

  const supported = {
    loadSession: true,
    sessionCapabilities: { additionalDirectories: {} },
  };

  it('CLIが追加フォルダーを受けなければ、一覧に欄を出さず、変更も断る', async () => {
    await start({ loadSession: true });
    expect(row()?.tab?.roots).toBeUndefined();
    await expect(changeRoots([{ path: editable, access: 'write' }])).rejects.toThrow(
      'この会話ではリポジトリを追加できません',
    );
    expect(bridge.disposePanel).not.toHaveBeenCalled();
  });

  it('待機中に変えると、タブを閉じて同じ会話を追加フォルダー付きで開き直し、読み取り専用側だけ隔離する', async () => {
    await start(supported);
    expect(row()?.tab?.roots).toEqual([]);
    expect(bridge.wraps).toEqual([undefined]);
    const roots = [
      { path: editable, access: 'write' as const },
      { path: readOnly, access: 'read' as const },
    ];
    await expect(changeRoots(roots)).resolves.toEqual({ outcome: 'done', isRepeat: false });
    expect(bridge.disposePanel).toHaveBeenCalledTimes(1);
    expect(bridge.createPanel).toHaveBeenCalledTimes(2);
    expect(bridge.jailProblem).toHaveBeenCalledWith([readOnly]);
    await ready();
    expect(calls('session/load')).toEqual([
      expect.objectContaining({
        cwd: 'test',
        sessionId: 's',
        additionalDirectories: [editable, readOnly],
      }),
    ]);
    const wrap = bridge.wraps[1];
    expect(wrap).toBeTypeOf('function');
    const command = wrap?.('agy', ['acp']);
    expect(command?.file).toBe('bwrap');
    const args = command?.args ?? [];
    const bound = (flag: string): string[] =>
      args.flatMap((arg, i) => (arg === flag ? [args[i + 1] ?? ''] : []));
    // 記録の置き場も書けなくしないと、会話の中から次に開くときの守りを外せる
    expect(bound('--ro-bind')).toEqual([readOnly, join(dir, 'records')]);
    expect(args.indexOf('--ro-bind')).toBeGreaterThan(args.indexOf('--bind'));
    expect(args.slice(-3)).toEqual(['--', 'agy', 'acp']);
    expect(row()?.tab?.roots).toEqual(roots);
  });

  it('開き直しても、自動圧縮のしきい値を保つ（Issue #2720）', async () => {
    await start(supported);
    const announce = () =>
      bridge.events?.update({
        sessionId: 's',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'compact' }],
        },
      });
    announce();
    await chats.controlFromList({
      ...target,
      action: 'changeSetting',
      setting: 'compactThreshold',
      value: 50,
    });
    await changeRoots([{ path: editable, access: 'write' }]);
    await ready();
    announce();
    expect(row()?.tab?.compaction?.thresholdPercent).toBe(50);
  });

  it('開き直したときに再生される過去の使用率は、今の使用率に数えない（Issue #2720）', async () => {
    await start(supported);
    const usage = (used: number) =>
      bridge.events?.update({
        sessionId: 's',
        update: { sessionUpdate: 'usage_update', used, size: 1000 },
      });
    const reply = bridge.request.getMockImplementation();
    bridge.request.mockImplementation(async (method: string, params: unknown) => {
      if (method === 'session/load') usage(900);
      return reply?.(method, params);
    });
    await changeRoots([{ path: editable, access: 'write' }]);
    await ready();
    expect(row()?.tab?.compaction?.usedPercent).toBeUndefined();
    usage(300);
    expect(row()?.tab?.compaction?.usedPercent).toBe(30);
  });

  it('前のagyが終わってから同じ会話を開き直す', async () => {
    let exit: () => void = () => undefined;
    bridge.exited = new Promise((resolve) => (exit = resolve));
    await start(supported);
    const changing = changeRoots([{ path: editable, access: 'write' }]);
    await vi.waitFor(() => expect(bridge.disposePanel).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bridge.createPanel).toHaveBeenCalledTimes(1);
    exit();
    await expect(changing).resolves.toMatchObject({ outcome: 'done' });
    expect(bridge.createPanel).toHaveBeenCalledTimes(2);
  });

  it('隔離を確かめている間の2回目の変更は断り、開き直しは1回だけにする', async () => {
    let probed: (problem: string | undefined) => void = () => undefined;
    await start(supported);
    bridge.jailProblem.mockReturnValueOnce(new Promise((resolve) => (probed = resolve)));
    const first = changeRoots([{ path: readOnly, access: 'read' }]);
    await vi.waitFor(() => expect(bridge.jailProblem).toHaveBeenCalledTimes(1));
    await expect(changeRoots([{ path: editable, access: 'write' }])).rejects.toThrow(
      'リポジトリを変えている途中です',
    );
    expect(bridge.disposePanel).not.toHaveBeenCalled();
    probed(undefined);
    await expect(first).resolves.toMatchObject({ outcome: 'done' });
    expect(bridge.disposePanel).toHaveBeenCalledTimes(1);
    expect(bridge.createPanel).toHaveBeenCalledTimes(2);
  });

  it('隔離を確かめて断られた後は、もう一度変えられる', async () => {
    await start(supported);
    bridge.jailProblem.mockResolvedValueOnce('bwrapが見つかりません');
    await expect(changeRoots([{ path: readOnly, access: 'read' }])).rejects.toThrow(
      'bwrapが見つかりません',
    );
    await expect(changeRoots([{ path: editable, access: 'write' }])).resolves.toMatchObject({
      outcome: 'done',
    });
  });

  it('編集もできるリポジトリだけなら隔離せずに開き直す', async () => {
    await start(supported);
    await changeRoots([{ path: editable, access: 'write' }]);
    expect(bridge.jailProblem).not.toHaveBeenCalled();
    await ready();
    expect(calls('session/load')).toEqual([
      expect.objectContaining({ additionalDirectories: [editable] }),
    ]);
    expect(bridge.wraps[1]).toBeUndefined();
  });

  const localEnv = { HOME: '/isolated' };
  const gitMask = { source: '/isolated/git-mask/1', target: '/repo/.git/config' };
  /** 以後に開く会話を、ローカルのモデルの会話にする。 */
  const useLocal = (gitMasks: readonly object[]) => {
    const launch = {
      endpoint: { id: 'o', label: 'O', baseUrl: 'http://127.0.0.1:1' },
      modelId: 'm',
      contextTokens: 32768,
    };
    const close = vi.fn(async () => undefined);
    const startRuntime = vi.fn(async (..._args: unknown[]) => ({
      wrap: (_file: string, args: readonly string[]) => ({
        file: '/pinned/agy',
        args: [...args, '--disable-telemetry'],
        env: localEnv,
      }),
      homeDir: '/isolated',
      version: '1',
      gitMasks,
      close,
    }));
    chats.local = {
      mustStayLocal: () => true,
      selectionOf: () => undefined,
      prepareExisting: async () => ({ ok: true, local: { launch, homeDir: '/isolated' } }),
      start: startRuntime,
      record: async () => undefined,
      discardHome: async () => undefined,
    } as unknown as NonNullable<AntigravityChats['local']>;
    return { startRuntime, close };
  };

  it('ローカルのモデルの会話でも、読み取り専用側を隔離し、ローカル用の起動の指定を残す（Issue #2768）', async () => {
    useLocal([]);
    await start(supported);
    await changeRoots([{ path: readOnly, access: 'read' }]);
    await ready();
    const command = bridge.wraps[1]?.('agy', ['acp']);
    expect(command?.file).toBe('bwrap');
    const args = command?.args ?? [];
    const bind = args.indexOf('--ro-bind');
    expect(args.slice(bind, bind + 3)).toEqual(['--ro-bind', readOnly, readOnly]);
    expect(args.slice(args.indexOf('--') + 1)).toEqual([
      '/pinned/agy',
      'acp',
      '--disable-telemetry',
    ]);
    expect(command).toHaveProperty('env', localEnv);
  });

  it('ローカルのモデルの会話では、追加したリポジトリも調べ、Gitのリモートを隠して起動する（Issue #2762）', async () => {
    const { startRuntime } = useLocal([gitMask]);
    await start(supported);
    await changeRoots([
      { path: editable, access: 'write' },
      { path: readOnly, access: 'read' },
    ]);
    await ready();
    expect(startRuntime.mock.calls.at(-1)?.[2]).toEqual(['test', editable, readOnly]);
    expect(bridge.jailProblem).toHaveBeenLastCalledWith(
      [readOnly, join(dir, 'records')],
      [gitMask],
    );
    const command = bridge.wraps[1]?.('agy', ['acp']);
    const args = command?.args.join(' ') ?? '';
    expect(command?.file).toBe('bwrap');
    // 読み取り専用のルートの後に重ねないと、そのルートの中の設定を覆えない
    const mask = args.indexOf(`--ro-bind ${gitMask.source} ${gitMask.target} `);
    expect(args).toContain(`--ro-bind ${readOnly} ${readOnly} `);
    expect(mask).toBeGreaterThan(args.indexOf(`--ro-bind ${readOnly} ${readOnly} `));
    expect(args).toMatch(/ -- \/pinned\/agy acp --disable-telemetry$/u);
    expect(command).toHaveProperty('env', localEnv);
  });

  it('リモートを隠す隔離を使えなければ、ローカルのモデルの会話を理由付きで始めない（Issue #2762）', async () => {
    const { close } = useLocal([gitMask]);
    await start(supported);
    await changeRoots([{ path: editable, access: 'write' }]);
    bridge.jailProblem.mockResolvedValue('bwrapが見つかりません');
    bridge.receive?.({ type: 'ready' });
    await vi.waitFor(() =>
      expect(JSON.stringify(bridge.postMessage.mock.calls)).toMatch(
        /bwrapが見つかりません。リモートのあるGitリポジトリで/u,
      ),
    );
    expect(bridge.wraps).toHaveLength(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('隔離を使えない環境では、読み取り専用の追加を理由付きで断り、タブは閉じない', async () => {
    await start(supported);
    bridge.jailProblem.mockResolvedValue('bwrapが見つかりません');
    await expect(changeRoots([{ path: readOnly, access: 'read' }])).rejects.toThrow(
      /bwrapが見つかりません。読み取り専用では追加できません/u,
    );
    expect(bridge.disposePanel).not.toHaveBeenCalled();
  });

  it('作業フォルダーと重なるか、見つからないフォルダーは断る', async () => {
    await start(supported);
    await expect(changeRoots([{ path: realpathSync('test'), access: 'read' }])).rejects.toThrow(
      '作業フォルダと重なっています',
    );
    await expect(changeRoots([{ path: join(dir, 'missing'), access: 'read' }])).rejects.toThrow(
      'フォルダが見つかりません',
    );
    expect(bridge.disposePanel).not.toHaveBeenCalled();
  });

  it('応答中は断り、タブを閉じない', async () => {
    await start(supported);
    await chats.controlFromList({
      ...target,
      action: 'send',
      text: '指示',
      model: 'base',
      mode: 'default',
      operationId: 'op-1',
    });
    await expect(changeRoots([{ path: editable, access: 'write' }])).rejects.toThrow(
      '応答中は変えられません',
    );
    expect(bridge.disposePanel).not.toHaveBeenCalled();
    endTurn.shift()?.({ stopReason: 'end_turn' });
  });

  it('読み取り専用側への編集の承認は、直接でもリンク経由でも尋ねる前に断る', async () => {
    symlinkSync(readOnly, join(editable, 'link'));
    await start(supported);
    await changeRoots([
      { path: editable, access: 'write' },
      { path: readOnly, access: 'read' },
    ]);
    await ready();
    await chats.controlFromList({
      ...target,
      action: 'send',
      text: '指示',
      model: 'base',
      mode: 'default',
      operationId: 'op-2',
    });
    await vi.waitFor(() => expect(calls('session/prompt')).toHaveLength(1));
    const options = [
      { optionId: 'yes', kind: 'allow_once' },
      { optionId: 'no', kind: 'reject_once' },
    ];
    for (const path of [join(readOnly, 'a.txt'), join(editable, 'link', 'a.txt')]) {
      await expect(
        bridge.events?.permission(
          { sessionId: 's', options, toolCall: { kind: 'edit', locations: [{ path }] } },
          1,
        ),
      ).resolves.toBe('no');
    }
    expect(posted('status')).toContainEqual({
      type: 'status',
      text: `読み取り専用のリポジトリへの書き込みを断りました: ${join(readOnly, 'a.txt')}`,
    });
    endTurn.shift()?.({ stopReason: 'end_turn' });
  });

  describe('開き直した会話の守り（Issue #2776）', () => {
    const warn = vi.mocked(vscode.window.showWarningMessage);
    const readRoots = () => [{ path: readOnly, access: 'read' as const }];
    const recorded = (path = readOnly) => [
      { path, access: 'read' as const, realPath: realpathSync(path) },
    ];
    const isJailed = (wrap: Wrap | undefined): boolean => {
      const { file, args } = wrap?.('agy', ['acp']) ?? { file: 'agy', args: [] };
      const bound = args.flatMap((arg, i) => (arg === '--ro-bind' ? [args[i + 1]] : []));
      // 記録の置き場も書けなくしないと、会話の中から次に開くときの守りを外せる
      return file === 'bwrap' && bound.includes(readOnly) && bound.includes(join(dir, 'records'));
    };
    const open = async (source: object): Promise<void> => {
      chats.open('test', source as Parameters<AntigravityChats['open']>[1]);
      bridge.receive?.({ type: 'ready' });
      await vi.waitFor(() =>
        expect(posted('state').length + posted('fatal').length).toBeGreaterThan(0),
      );
    };
    /** 一時質問の宛先。連携を有効にしていないタブのIDは、公開の一覧には出ない。 */
    const messagingId = (): string => {
      const { tabs } = chats as unknown as { tabs: Set<{ messagingId: string }> };
      return [...tabs][0]?.messagingId ?? '';
    };
    const reply = (method: string, value: object) => {
      const base = bridge.request.getMockImplementation();
      bridge.request.mockImplementation(async (name: string, params: unknown) =>
        name === method ? value : base?.(name, params),
      );
    };

    beforeEach(() => {
      bridge.caps = {
        loadSession: true,
        sessionCapabilities: { additionalDirectories: {}, fork: {} },
      };
      warn.mockResolvedValue(undefined);
    });

    it('履歴から開いた会話を、足したときと同じ隔離とフォルダーで開く', async () => {
      await store.set('s', recorded());
      await open({ kind: 'load', sessionId: 's' });
      expect(bridge.wraps.map(isJailed)).toEqual([true]);
      expect(calls('session/load')).toEqual([
        expect.objectContaining({ additionalDirectories: [readOnly] }),
      ]);
      // 画面に出さないと、1件足したときに記録済みの分が消える
      expect(row()?.tab?.roots).toEqual(readRoots());
    });

    it('起動し直しで復元したタブも守る', async () => {
      await store.set('s', recorded());
      const register = vi.mocked(vscode.window.registerWebviewPanelSerializer);
      const serializer = register.mock.calls[0]?.[1];
      const panel = vscode.window.createWebviewPanel('', '', 1);
      await serializer?.deserializeWebviewPanel(panel, { cwd: 'test', sessionId: 's' });
      bridge.receive?.({ type: 'ready' });
      await vi.waitFor(() => expect(calls('session/load')).toHaveLength(1));
      expect(bridge.wraps.map(isJailed)).toEqual([true]);
    });

    it('分岐した会話も守り、内容を送る前に分岐先の記録を残す', async () => {
      await store.set('s', recorded());
      reply('session/fork', { ...session, sessionId: 'child' });
      await open({ kind: 'fork', sessionId: 's' });
      expect(bridge.wraps.map(isJailed)).toEqual([true]);
      expect(calls('session/fork')).toEqual([
        expect.objectContaining({ additionalDirectories: [readOnly] }),
      ]);
      await expect(store.resolve('child')).resolves.toEqual(recorded());
    });

    it('記録の無い会話は隔離も問い合わせもせず、記録も作らない', async () => {
      await open({ kind: 'load', sessionId: 's' });
      expect(bridge.wraps).toEqual([undefined]);
      expect(calls('session/load')).toEqual([{ cwd: 'test', mcpServers: [], sessionId: 's' }]);
      expect(bridge.jailProblem).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(existsSync(join(dir, 'records'))).toBe(false);
    });

    it('隔離を使えなければ、理由を出してagyを起動せず、記録も残す', async () => {
      await store.set('s', recorded());
      bridge.jailProblem.mockResolvedValue('bwrapが見つかりません');
      await open({ kind: 'load', sessionId: 's' });
      expect(bridge.wraps).toEqual([]);
      expect(posted('fatal')).toEqual([
        expect.objectContaining({ text: expect.stringContaining('bwrapが見つかりません') }),
      ]);
      await expect(store.resolve('s')).resolves.toEqual(recorded());
    });

    it('隔離を使えずに始められなかったローカルの分岐は、写した隔離HOMEを残さない', async () => {
      await store.set('s', recorded());
      useLocal([]);
      const discardHome = vi.fn(async (_home: string) => undefined);
      Object.assign(chats.local ?? {}, { discardHome });
      bridge.jailProblem.mockResolvedValue('bwrapが見つかりません');
      await open({ kind: 'fork', sessionId: 's' });
      expect(bridge.wraps).toEqual([]);
      expect(discardHome.mock.calls).toEqual([['/isolated']]);
    });

    it('フォルダーが消えた会話は、利用者が外すと選んだときだけ外して開き、外したことを記録する', async () => {
      const before = recorded();
      await store.set('s', before);
      rmSync(readOnly, { recursive: true });
      warn.mockResolvedValue('外して開く' as never);
      await open({ kind: 'load', sessionId: 's' });
      expect(warn.mock.calls[0]?.[1]).toMatchObject({
        modal: true,
        detail: expect.stringContaining('フォルダが見つかりません'),
      });
      expect(row()?.tab?.roots).toEqual([]);
      parentOf.set('s', 'parent');
      await store.set('parent', before);
      await expect(store.resolve('s')).resolves.toEqual([]);
    });

    it('記録が壊れた会話は黙って開かず、ほかの会話は開ける', async () => {
      await store.set('s', recorded());
      writeFileSync(join(dir, 'records', 's.json'), '{');
      warn.mockResolvedValue('外して開く' as never);
      await open({ kind: 'load', sessionId: 's' });
      expect(bridge.wraps).toEqual([]);
      expect(posted('fatal')).toEqual([
        expect.objectContaining({ text: expect.stringContaining(join(dir, 'records', 's.json')) }),
      ]);
      // 外す操作を出すと、一時的に読めないだけの記録を上書きできてしまう
      expect(warn).not.toHaveBeenCalled();
      bridge.postMessage.mockClear();
      await open({ kind: 'load', sessionId: 'other' });
      expect(bridge.wraps).toEqual([undefined]);
    });

    it('記録できなければ、今の会話を閉じずに断る', async () => {
      await start(bridge.caps);
      vi.spyOn(store, 'set').mockRejectedValue(new Error('書けません'));
      await expect(changeRoots(readRoots())).rejects.toThrow('書けません');
      expect(bridge.disposePanel).not.toHaveBeenCalled();
    });

    it('リンクの行き先が足したときと変わっていれば、別の場所を守って開かずに断る', async () => {
      const link = join(dir, 'link');
      symlinkSync(readOnly, link);
      await store.set('s', recorded(link));
      rmSync(link);
      symlinkSync(editable, link);
      await open({ kind: 'load', sessionId: 's' });
      expect(bridge.wraps).toEqual([]);
      expect(posted('fatal')).toEqual([
        expect.objectContaining({ text: expect.stringContaining('別の場所を指しています') }),
      ]);
    });

    it('CLIが追加フォルダーを受けなくなっていれば、外すと選んだときだけ開く', async () => {
      await store.set('s', recorded());
      bridge.caps = { loadSession: true, sessionCapabilities: {} };
      await open({ kind: 'load', sessionId: 's' });
      expect(calls('session/load')).toEqual([]);
      expect(posted('fatal')).toHaveLength(1);
      await expect(store.resolve('s')).resolves.toEqual(recorded());
      warn.mockResolvedValue('外して開く' as never);
      bridge.postMessage.mockClear();
      await open({ kind: 'load', sessionId: 's' });
      expect(calls('session/load')).toEqual([
        expect.not.objectContaining({ additionalDirectories: expect.anything() }),
      ]);
      await expect(store.resolve('s')).resolves.toEqual([]);
    });

    it('足していない会話から分岐しても、会話を使えるようにする前に空の記録を残す', async () => {
      reply('session/fork', { ...session, sessionId: 'child' });
      const set = vi.spyOn(store, 'set');
      await open({ kind: 'fork', sessionId: 's' });
      expect(set.mock.calls).toEqual([['child', []]]);
      const shown = bridge.postMessage.mock.calls.findIndex(
        ([message]) => (message as { type?: string }).type === 'state',
      );
      expect(set.mock.invocationCallOrder[0]).toBeLessThan(
        bridge.postMessage.mock.invocationCallOrder[shown] ?? 0,
      );
    });

    it('「ここから分岐」で開く新しい会話へ、元の会話の指定を渡す', async () => {
      await store.set('s', recorded());
      await open({ kind: 'load', sessionId: 's' });
      const opened = vi.spyOn(chats, 'open').mockImplementation(() => undefined);
      bridge.receive?.({ type: 'branch', text: '前の本文' });
      await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
      expect(opened.mock.calls[0]?.[1]).toMatchObject({ kind: 'new', roots: recorded() });
    });

    it('引き継ぎで開く新しい会話へ、元の会話の指定を渡す', async () => {
      await store.set('s', recorded());
      await open({ kind: 'load', sessionId: 's' });
      const opened = vi.spyOn(chats, 'open').mockImplementation(() => undefined);
      vi.mocked(vscode.window.showInformationMessage).mockResolvedValue('引き継ぐ' as never);
      // 引き継ぐ履歴ができるよう、先に1回送って応答が終わるのを待つ
      bridge.receive?.({ type: 'send', text: '依頼', model: 'base', mode: 'default' });
      await vi.waitFor(() => expect(calls('session/prompt')).toHaveLength(1));
      endTurn.shift()?.({ stopReason: 'end_turn' });
      await vi.waitFor(() => {
        bridge.receive?.({ type: 'handoff' });
        expect(vscode.window.showInformationMessage).toHaveBeenCalled();
      });
      await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
      expect(opened.mock.calls[0]?.[1]).toMatchObject({ kind: 'new', roots: recorded() });
    });

    it('分岐元を確かめられなければ、外して開く操作も出さずに止め、空の記録も残さない', async () => {
      await store.set('other', recorded());
      unread = true;
      warn.mockResolvedValue('外して開く' as never);
      await open({ kind: 'load', sessionId: 's' });
      expect(bridge.wraps).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      expect(posted('fatal')).toEqual([
        expect.objectContaining({ text: expect.stringContaining('分岐元を確かめられない') }),
      ]);
      await expect(store.read('s')).resolves.toBeUndefined();
    });

    describe('分岐元を読めない古いVS Codeでは（Issue #2859）', () => {
      beforeEach(async () => {
        await store.set('other', recorded());
        unread = true;
        unsupported = true;
      });

      it('VS Codeの更新を案内し、外して開くと選んだときだけ、記録を残さずに開く', async () => {
        await open({ kind: 'load', sessionId: 's' });
        expect(warn).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            modal: true,
            // 引き継ぎ先には守りが戻らないことも、選ぶ前に伝える
            detail: expect.stringMatching(/VS Codeを更新.*引き継ぎや「ここから分岐」/su),
          }),
          '外して開く',
        );
        expect(bridge.wraps).toEqual([]);
        expect(posted('fatal')).toEqual([
          expect.objectContaining({ text: expect.stringContaining('VS Codeを更新') }),
        ]);

        warn.mockResolvedValue('外して開く' as never);
        bridge.postMessage.mockClear();
        await open({ kind: 'load', sessionId: 's' });
        expect(bridge.wraps).toEqual([undefined]);
        expect(posted('state').length).toBeGreaterThan(0);
        await expect(store.read('s')).resolves.toBeUndefined();
        await expect(store.read('other')).resolves.toEqual(recorded());
        bridge.receive?.({ type: 'send', text: '依頼', model: 'base', mode: 'default' });
        await vi.waitFor(() => expect(calls('session/prompt')).toHaveLength(1));

        // VS Codeを更新して分岐元を読めるようになれば、守りを引き継ぐ
        unread = false;
        unsupported = undefined;
        parentOf.set('s', 'other');
        await expect(store.resolve('s')).resolves.toEqual(recorded());
      });

      it('外して開いた会話からの分岐と一時質問の複製にも、空の記録を残さない', async () => {
        warn.mockResolvedValue('外して開く' as never);
        reply('session/fork', { ...session, sessionId: 'child' });
        await open({ kind: 'fork', sessionId: 's' });
        expect(posted('state').length).toBeGreaterThan(0);
        await expect(store.read('child')).resolves.toBeUndefined();

        reply('session/fork', { sessionId: 'copy' });
        const asking = chats.sideAsk(messagingId(), '問い', new AbortController().signal, 5000);
        await vi.waitFor(() => expect(calls('session/prompt')).toHaveLength(1));
        await expect(store.read('copy')).resolves.toBeUndefined();
        endTurn.shift()?.({ stopReason: 'end_turn' });
        await asking;
      });

      it('外して開いた会話では、リポジトリの一覧を出さず、変更も断る', async () => {
        warn.mockResolvedValue('外して開く' as never);
        await open({ kind: 'load', sessionId: 's' });
        expect(row()?.tab?.roots).toBeUndefined();
        await expect(changeRoots(readRoots())).rejects.toThrow('VS Codeを更新');
        await expect(store.read('s')).resolves.toBeUndefined();
      });

      it('共通画面の再開は、VS Codeの更新か、Antigravityのタブで開くことを案内して断る', async () => {
        const { run } = useConversations();
        await run('start');
        bridge.events?.closed('切断');
        warn.mockResolvedValue('外して開く' as never);
        await expect(run('resume')).rejects.toThrow('VS Codeを更新');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Antigravityのタブで開いて'));
        expect(bridge.wraps).toEqual([undefined]);
        expect(calls('session/load')).toEqual([]);

        // 一時的な失敗では、タブで開いても同じなので案内しない
        unsupported = undefined;
        await expect(run('resume')).rejects.toThrow('時間をおいて');
        expect(warn).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenLastCalledWith(expect.not.stringContaining('タブで開いて'));
      });

      it('確認の間にタブが閉じられたら、外して開くと答えても起動しない', async () => {
        const { tabs } = chats as unknown as { tabs: Set<{ panel: { dispose(): void } }> };
        warn.mockImplementation((async () => {
          for (const tab of [...tabs]) tab.panel.dispose();
          return '外して開く';
        }) as never);
        chats.open('test', { kind: 'load', sessionId: 's' } as Parameters<
          AntigravityChats['open']
        >[1]);
        bridge.receive?.({ type: 'ready' });
        await vi.waitFor(() => expect(bridge.disposePanel).toHaveBeenCalledTimes(1));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(bridge.wraps).toEqual([]);
        await expect(store.read('s')).resolves.toBeUndefined();
      });
    });

    it('別の画面で同じ会話に足されていれば、守りの無いagyへ送らない', async () => {
      await start(bridge.caps);
      await store.set('s', recorded());
      const send = { type: 'send', text: '依頼', model: 'base', mode: 'default' };
      bridge.receive?.(send);
      await vi.waitFor(() =>
        expect(JSON.stringify(bridge.postMessage.mock.calls)).toContain('別の画面'),
      );
      expect(calls('session/prompt')).toEqual([]);
      // 記録が開いたときと同じに戻れば、また送れる
      await store.set('s', []);
      bridge.receive?.(send);
      await vi.waitFor(() => expect(calls('session/prompt')).toHaveLength(1));
      endTurn.shift()?.({ stopReason: 'end_turn' });
    });

    it('開いた後に記録が壊れたら、確かめられないので送らない', async () => {
      await start(bridge.caps);
      const file = join(dir, 'records', 's.json');
      await store.set('s', []);
      writeFileSync(file, '{');
      bridge.receive?.({ type: 'send', text: '依頼', model: 'base', mode: 'default' });
      await vi.waitFor(() => expect(JSON.stringify(bridge.postMessage.mock.calls)).toContain(file));
      expect(calls('session/prompt')).toEqual([]);
    });

    it('待機中の指示を送る前に別の画面で足されたら、送らずに入力欄へ戻す', async () => {
      await start(bridge.caps);
      bridge.receive?.({ type: 'send', text: '依頼', model: 'base', mode: 'default' });
      await vi.waitFor(() => expect(calls('session/prompt')).toHaveLength(1));
      bridge.receive?.({ type: 'queue', text: '次の依頼', model: 'base', mode: 'default' });
      await store.set('s', recorded());
      endTurn.shift()?.({ stopReason: 'end_turn' });
      await vi.waitFor(() =>
        expect(posted('insert')).toEqual([expect.objectContaining({ text: '次の依頼' })]),
      );
      expect(calls('session/prompt')).toHaveLength(1);
    });

    it('別の画面で同じ会話に足されていれば、「ここから分岐」も一時質問も断る', async () => {
      await start(bridge.caps);
      const id = messagingId();
      await store.set('s', recorded());
      const opened = vi.spyOn(chats, 'open').mockImplementation(() => undefined);
      bridge.receive?.({ type: 'branch', text: '前の本文' });
      await vi.waitFor(() =>
        expect(JSON.stringify(bridge.postMessage.mock.calls)).toContain('別の画面'),
      );
      expect(opened).not.toHaveBeenCalled();
      await expect(
        chats.sideAsk(id, '問い', new AbortController().signal, 5000),
      ).resolves.toMatchObject({ ok: false, error: expect.stringContaining('別の画面') });
      expect(bridge.wraps).toHaveLength(1);
    });

    it('引き継ぎの確認中に別の画面で足されたら、引き継がない', async () => {
      await start(bridge.caps);
      bridge.receive?.({ type: 'send', text: '依頼', model: 'base', mode: 'default' });
      await vi.waitFor(() => expect(calls('session/prompt')).toHaveLength(1));
      endTurn.shift()?.({ stopReason: 'end_turn' });
      const opened = vi.spyOn(chats, 'open').mockImplementation(() => undefined);
      vi.mocked(vscode.window.showInformationMessage).mockImplementation((async () => {
        await store.set('s', recorded());
        return '引き継ぐ';
      }) as never);
      await vi.waitFor(() => {
        bridge.receive?.({ type: 'handoff' });
        expect(vscode.window.showInformationMessage).toHaveBeenCalled();
      });
      await vi.waitFor(() =>
        expect(JSON.stringify(bridge.postMessage.mock.calls)).toContain('別の画面'),
      );
      expect(opened).not.toHaveBeenCalled();
    });

    it('別の画面で同じ会話に足されていれば、古い一覧で上書きせずに断る', async () => {
      await start(bridge.caps);
      await store.set('s', recorded());
      await expect(changeRoots([{ path: editable, access: 'write' }])).rejects.toThrow('別の画面');
      await expect(store.resolve('s')).resolves.toEqual(recorded());
      expect(bridge.disposePanel).not.toHaveBeenCalled();
    });

    it('記録している間に接続が切れたら、開き直さずに記録を戻す', async () => {
      await start(bridge.caps);
      const { set } = AgySessionRootStore.prototype;
      vi.spyOn(store, 'set').mockImplementationOnce(async (...args) => {
        await set.apply(store, args);
        bridge.events?.closed('切断');
      });
      await expect(changeRoots(readRoots())).rejects.toThrow('会話の状態が変わりました');
      await expect(store.resolve('s')).resolves.toEqual([]);
      expect(calls('session/load')).toEqual([]);
    });

    it('一時質問を元の会話と同じ隔離で動かし、複製先も記録する', async () => {
      await store.set('s', recorded());
      await open({ kind: 'load', sessionId: 's' });
      reply('session/fork', { sessionId: 'copy' });
      const id = messagingId();
      const asking = chats.sideAsk(id, '問い', new AbortController().signal, 5000);
      await vi.waitFor(() => expect(calls('session/prompt')).toHaveLength(1));
      expect(bridge.wraps.map(isJailed)).toEqual([true, true]);
      expect(calls('session/fork')).toEqual([
        expect.objectContaining({ sessionId: 's', additionalDirectories: [readOnly] }),
      ]);
      await expect(store.resolve('copy')).resolves.toEqual(recorded());
      endTurn.shift()?.({ stopReason: 'end_turn' });
      await asking;
    });

    it('一時質問の前に隔離を使えなくなっていれば、起動せずに断る', async () => {
      await store.set('s', recorded());
      await open({ kind: 'load', sessionId: 's' });
      bridge.jailProblem.mockResolvedValue('bwrapが見つかりません');
      const id = messagingId();
      await expect(chats.sideAsk(id, '問い', new AbortController().signal, 5000)).resolves.toEqual({
        ok: false,
        error: 'bwrapが見つかりません',
      });
      expect(bridge.wraps).toHaveLength(1);
    });

    /** 共通画面に会話を登録し、最後に登録された会話へ要求を送る関数を返す。 */
    const useConversations = () => {
      type Registered = Parameters<
        Parameters<AntigravityChats['registerConversations']>[0]['conversations']['register']
      >;
      const registered: { state: Registered[0]; adapter: Registered[1] }[] = [];
      const conversations = {
        register: (state: Registered[0], adapter: Registered[1]) => {
          registered.push({ state, adapter });
          return { dispose: vi.fn(), isPending: () => true };
        },
      };
      chats.registerConversations({ conversations } as never, 'w');
      // `passed`は、登録した後に受け付けられた要求の数
      const run = (
        feature: 'start' | 'resume' | 'send',
        at = registered.length - 1,
        passed = 0,
      ) => {
        const last = registered[at];
        if (!last) throw new Error('登録がありません');
        const { target, revision } = last.state;
        return last.adapter.execute(
          {
            feature,
            requestId: feature,
            target,
            expectedRevision: revision + passed,
            payload: { text: '依頼' },
          } as never,
          vi.fn(),
        );
      };
      return { registered, run };
    };

    it('共通画面で再開する会話も、足したときと同じ隔離とフォルダーで開く', async () => {
      const { registered, run } = useConversations();
      await expect(run('start')).resolves.toMatchObject({ ok: true });
      expect(bridge.wraps).toEqual([undefined]);
      bridge.events?.closed('切断');
      expect(registered.at(-1)?.state.target.sessionId).toBe('s');
      await store.set('s', recorded());
      await expect(run('resume')).resolves.toMatchObject({ ok: true });
      expect(bridge.wraps.map(isJailed)).toEqual([false, true]);
      expect(calls('session/load')).toEqual([
        expect.objectContaining({ sessionId: 's', additionalDirectories: [readOnly] }),
      ]);
    });

    it('共通画面の再開が重なっても、つなぐのは1つにする', async () => {
      const { run } = useConversations();
      await run('start');
      bridge.events?.closed('切断');
      await store.set('s', recorded());
      const results = await Promise.all([run('resume'), run('resume')]);
      expect(results.map(({ ok }) => ok).sort()).toEqual([false, true]);
      expect(bridge.wraps.map(isJailed)).toEqual([false, true]);
    });

    it('共通画面でも開いている会話に足したら、守りの無い接続を閉じる', async () => {
      const { registered, run } = useConversations();
      await run('start');
      // 復元したタブは、同じ会話が共通画面で開いていても断られない
      const register = vi.mocked(vscode.window.registerWebviewPanelSerializer);
      const panel = vscode.window.createWebviewPanel('', '', 1);
      await register.mock.calls[0]?.[1].deserializeWebviewPanel(panel, {
        cwd: 'test',
        sessionId: 's',
      });
      bridge.receive?.({ type: 'ready' });
      await vi.waitFor(() => expect(posted('state').length).toBeGreaterThan(0));
      const before = registered.length;
      await changeRoots(readRoots());
      expect(registered.length).toBeGreaterThan(before);
      expect(registered.at(-1)?.adapter.capabilities).toEqual({ resume: 'supported' });
    });

    it('ほかの会話に足しても、共通画面の接続は閉じない', async () => {
      const { registered, run } = useConversations();
      await run('start');
      const before = registered.length;
      chats.closeConversations('test', 'other');
      chats.closeConversations('other', 's');
      expect(registered).toHaveLength(before);
      chats.closeConversations('test', 's');
      expect(registered.length).toBeGreaterThan(before);
    });

    it('共通画面の再開を確かめている間にタブが開いたら、二重につながない', async () => {
      const { run } = useConversations();
      await run('start');
      bridge.events?.closed('切断');
      await store.set('s', recorded());
      const resolve = store.resolve.bind(store);
      vi.spyOn(store, 'resolve').mockImplementationOnce(async (id) => {
        await open({ kind: 'load', sessionId: 's' });
        return resolve(id);
      });
      await expect(run('resume')).rejects.toThrow('Antigravityのタブで開いています');
      expect(bridge.wraps.map(isJailed)).toEqual([false, true]);
    });

    it('共通画面でつないだ後に別の画面で足されたら、守りの無い接続へ送らない', async () => {
      const { registered, run } = useConversations();
      await run('start');
      bridge.events?.closed('切断');
      const at = registered.length - 1;
      await expect(run('resume', at)).resolves.toMatchObject({ ok: true });
      await store.set('s', recorded());
      await expect(run('send', at, 1)).resolves.toMatchObject({ ok: false, reason: 'failed' });
      expect(calls('session/prompt')).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('別の画面'));
      // 再開すれば新しい守りが付き、送れる
      const next = registered.length - 1;
      expect(next).toBeGreaterThan(at);
      await expect(run('resume', next)).resolves.toMatchObject({ ok: true });
      expect(bridge.wraps.map(isJailed)).toEqual([false, false, true]);
      await expect(run('send', next, 1)).resolves.toMatchObject({ ok: true });
      expect(calls('session/prompt')).toHaveLength(1);
    });

    it('共通画面の再開を断るときは、理由を通知に出す', async () => {
      const { run } = useConversations();
      await run('start');
      bridge.events?.closed('切断');
      await store.set('s', recorded());
      rmSync(readOnly, { recursive: true });
      await expect(run('resume')).rejects.toThrow('フォルダが見つかりません');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('フォルダが見つかりません'));
      expect(bridge.wraps).toEqual([undefined]);
    });
  });
});
