import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionContext } from 'vscode';

import { AntigravityChats } from '../../src/antigravity/chat';
import type { TurnUsageReport } from '../../src/provider/turnUsageReport';
import { setTurnUsageSink } from '../../src/provider/turnUsageSink';

/** Issue #2439・#2432: Antigravityのターンの利用量を、期間別の集計へ1ターン分として渡す。 */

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
  cancel: vi.fn(),
  acp: undefined as { running: boolean } | undefined,
  caps: {} as object,
  events: undefined as { update(p: unknown): void } | undefined,
  cliModels: vi.fn(async () => new Map()),
  prices: [] as unknown[],
  freeBytes: vi.fn(async (_dir: string): Promise<number | undefined> => undefined),
}));

vi.mock('../../src/localInference/modelStorage', async (original) => ({
  ...(await original<typeof import('../../src/localInference/modelStorage')>()),
  freeBytes: bridge.freeBytes,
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
    constructor(_file: string, _cwd: string, events: { update(p: unknown): void }) {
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

const reports: TurnUsageReport[] = [];
// 会話の起動後、ターンの終わりの報告が届くまで待つ
const turnReport = () => vi.waitFor(() => expect(reports.length).toBeGreaterThan(0));

function agy(prompt: () => unknown): void {
  const replies: Record<string, () => unknown> = {
    'session/new': () => ({
      sessionId: 's',
      models: { currentModelId: 'base', availableModels: [{ modelId: 'base' }] },
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
    }),
    'session/prompt': prompt,
  };
  bridge.request.mockImplementation(async (method: string) => replies[method]?.());
}

describe('Antigravityのターンごとの利用量（Issue #2439）', () => {
  let chats: AntigravityChats;
  beforeEach(() => {
    vi.clearAllMocks();
    reports.length = 0;
    setTurnUsageSink((r) => reports.push(r));
    Object.assign(bridge, { trusted: true, hasCli: true });
    chats = new AntigravityChats(
      { subscriptions: [], extensionUri: {} } as unknown as ExtensionContext,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
    );
  });
  afterEach(() => setTurnUsageSink(undefined));
  const launch = () =>
    chats.launch({ cwd: 'test', model: '', mode: '', prompt: '依頼', draft: '', canChoose: true });

  it('応答のusageを、確定した1ターン分として現在のモデルで渡す', async () => {
    agy(() => ({
      stopReason: 'end_turn',
      usage: { totalTokens: 13_092, inputTokens: 100, cachedReadTokens: 12_900, outputTokens: 92 },
    }));
    await launch();
    bridge.receive?.({ type: 'ready' });
    await turnReport();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      cli: 'antigravity',
      conversation: 's',
      status: 'final',
      models: [
        {
          model: 'base',
          inputTokens: 100,
          cachedInputTokens: 12_900,
          outputTokens: 92,
          totalTokens: 13_092,
        },
      ],
    });
  });

  it('usageが無い応答は、利用量を渡さず欠測として数える', async () => {
    agy(() => ({ stopReason: 'end_turn' }));
    await launch();
    bridge.receive?.({ type: 'ready' });
    await turnReport();
    expect(reports[0]).toMatchObject({ status: 'missing', models: [] });
  });

  it('送信が失敗したターンも、欠測として1回だけ数える', async () => {
    agy(() => {
      throw new Error('失敗');
    });
    await launch();
    bridge.receive?.({ type: 'ready' });
    await turnReport();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ status: 'missing', models: [] });
  });
});

describe('会話の保存先の空き（Issue #2850）', () => {
  const MB = 1024 * 1024;
  let chats: AntigravityChats;
  let free: number | undefined;
  beforeEach(() => {
    vi.clearAllMocks();
    reports.length = 0;
    setTurnUsageSink((r) => reports.push(r));
    Object.assign(bridge, { trusted: true, hasCli: true });
    bridge.freeBytes.mockImplementation(async () => free);
    chats = new AntigravityChats(
      { subscriptions: [], extensionUri: {} } as unknown as ExtensionContext,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
    );
  });
  afterEach(() => {
    setTurnUsageSink(undefined);
    bridge.freeBytes.mockImplementation(async () => undefined);
  });

  const posted = () => bridge.postMessage.mock.calls.map(([m]) => m as Record<string, unknown>);
  const errors = () => posted().filter((m) => m['type'] === 'error');
  /** 1ターン送り、終わりの処理まで待つ。`during`は応答の途中で起きること。 */
  async function turn(during: () => void = () => undefined): Promise<void> {
    agy(() => {
      during();
      return { stopReason: 'end_turn' };
    });
    await chats.launch({
      cwd: 'test',
      model: '',
      mode: '',
      prompt: '依頼',
      draft: '',
      canChoose: true,
    });
    bridge.receive?.({ type: 'ready' });
    await vi.waitFor(() => expect(posted().some((m) => m['type'] === 'end')).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  it('空きがほとんど無ければ、送信は止めず、保存されないおそれを1ターンに1回だけ出す', async () => {
    free = 0;
    await turn();
    expect(errors().map((m) => m['text'])).toEqual([
      expect.stringMatching(/残り0\.0MB.*保存されず.*antigravity-cli.conversations/u),
    ]);
    expect(
      bridge.request.mock.calls.filter(([method]) => method === 'session/prompt'),
    ).toHaveLength(1);
    // 送信の操作は警告欄を消すので、送った後に出す
    const types = posted().map((m) => m['type']);
    expect(types.indexOf('error')).toBeGreaterThan(types.indexOf('sent'));
  });

  it('応答の途中で空きが無くなったら、応答の後に出す', async () => {
    free = 500 * MB;
    await turn(() => {
      free = 0;
    });
    expect(errors()).toHaveLength(1);
  });

  it.each([
    ['十分にある', 32 * MB],
    ['測れない', undefined],
  ])('空きが%sときは、何も出さない', async (_name, bytes) => {
    free = bytes;
    await turn();
    expect(bridge.freeBytes).toHaveBeenCalled();
    expect(errors()).toEqual([]);
  });

  it('保存先のフォルダーがまだ無ければ、HOMEの空きを測る', async () => {
    free = undefined;
    bridge.freeBytes.mockImplementation(async (dir) =>
      dir.includes('antigravity-cli') ? undefined : 32 * MB - 1,
    );
    await turn();
    expect(errors()).toHaveLength(1);
  });
});
