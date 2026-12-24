import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionContext } from 'vscode';

import { AntigravityChats } from '../../src/antigravity/chat';

type Wrap = (file: string, args: readonly string[]) => { file: string; args: string[] };
type Events = {
  update(p: unknown): void;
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
    expect(bound('--ro-bind')).toEqual([readOnly]);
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
    expect(bridge.jailProblem).toHaveBeenLastCalledWith([readOnly], [gitMask]);
    const command = bridge.wraps[1]?.('agy', ['acp']);
    const args = command?.args.join(' ') ?? '';
    expect(command?.file).toBe('bwrap');
    // 読み取り専用のルートの後に重ねないと、そのルートの中の設定を覆えない
    expect(args).toContain(
      `--ro-bind ${readOnly} ${readOnly} --ro-bind ${gitMask.source} ${gitMask.target} `,
    );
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
});
