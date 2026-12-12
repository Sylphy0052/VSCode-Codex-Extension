import { beforeEach, expect, it, vi } from 'vitest';
import { RECAP_INSTRUCTION } from '../../src/appserver/chatSession';
import type { ExtensionContext } from 'vscode';
import { SessionOpenings } from '../../src/view/sessionOpening';
import { AntigravityChats } from '../../src/antigravity/chat';

const bridge = vi.hoisted(() => ({
  warning: vi.fn(),
  reveal: vi.fn(),
  close: vi.fn<() => void>(),
  receive: vi.fn<(message: unknown) => void>(),
  postMessage: vi.fn(),
  request: vi.fn(),
  update: vi.fn<(message: unknown) => void>(),
}));

vi.mock('vscode', () => ({
  workspace: {
    isTrusted: true,
    workspaceFolders: [{ uri: { scheme: 'file', fsPath: 'test' } }],
    onDidChangeConfiguration: vi.fn(),
    onDidChangeWorkspaceFolders: vi.fn(),
  },
  commands: { registerCommand: vi.fn() },
  ViewColumn: { Active: 1 },
  Uri: { joinPath: () => ({ fsPath: '' }) },
  window: {
    showWarningMessage: bridge.warning,
    registerWebviewPanelSerializer: vi.fn(),
    createWebviewPanel: () => ({
      onDidChangeViewState: vi.fn(),
      reveal: bridge.reveal,
      onDidDispose: (handler: () => void) => bridge.close.mockImplementation(handler),
      webview: {
        onDidReceiveMessage: (handler: (message: unknown) => void) =>
          bridge.receive.mockImplementation(handler),
        postMessage: bridge.postMessage,
        asWebviewUri: () => '',
        cspSource: '',
      },
    }),
  },
}));
vi.mock('../../src/config', () => ({
  readSessionMessagingEnabled: () => true,
  readWorkflowsConfig: () => ({ stallRepeatCount: 4 }),
  readChatSendOnConfig: () => 'enter',
  readChatRenderMarkdownConfig: () => true,
  readChatProsConsConfig: () => ({ enabled: true, instruction: '比較' }),
  readChatTurnSummaryConfig: () => ({ enabled: true, instruction: '要約' }),
  readAutoHandoffEnabled: () => false,
  readAutoHandoffAutoApprove: () => false,
}));
vi.mock('../../src/antigravity/acp', async (original) => ({
  ...(await original<typeof import('../../src/antigravity/acp')>()),
  executable: () => 'agy',
  cliModels: async () => new Map([['m', 'Model']]),
  Acp: class {
    running = true;
    constructor(_file: string, _cwd: string, events: { update: (message: unknown) => void }) {
      bridge.update.mockImplementation(events.update);
    }
    initialize() {
      return { mcpCapabilities: { http: true } };
    }
    request = bridge.request;
    dispose() {}
  },
}));

let manager: AntigravityChats;
beforeEach(async () => {
  vi.clearAllMocks();
  bridge.request
    .mockReset()
    .mockResolvedValueOnce({
      sessionId: 's',
      models: { currentModelId: 'm', availableModels: [{ modelId: 'm', name: 'Model' }] },
    })
    .mockResolvedValue({ stopReason: 'end_turn' });
  manager = new AntigravityChats(
    { subscriptions: [], extensionUri: {} } as unknown as ExtensionContext,
    {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      show: vi.fn(),
    },
  );
  manager.open('test');
  bridge.receive({ type: 'ready' });
  await vi.waitFor(() =>
    expect(bridge.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'state' })),
  );
});

it('ACPに連続復帰し、画面を開き直しても送信を繰り返さず終了後に応答を読める', async () => {
  const sessions = new SessionOpenings(
    'w',
    () => manager.sessionEndpoints(),
    async () => '',
    vi.fn(),
  );
  manager.onSessionEnded = sessions.ended;
  bridge.receive({ type: 'send', text: '質問', model: 'm', mode: '' });
  bridge.update({
    sessionId: 's',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '回答' } },
  });
  for (let i = 0; i < 2; i++) {
    bridge.receive({ type: 'ready' });
    const { generation } = sessions.list([])[0]!.opening!;
    expect(await sessions.openSession('w', 's', generation, 'terminal')).toEqual({
      kind: 'terminal',
    });
  }
  bridge.close();
  const { generation } = sessions.list([])[0]!.opening!;
  expect(await sessions.openSession('w', 's', generation, 'history')).toMatchObject({
    kind: 'history',
    text: expect.stringContaining('回答'),
  });
  expect(bridge.reveal).toHaveBeenCalledTimes(2);
  expect(bridge.request.mock.calls.map(([method]) => method)).toEqual([
    'session/new',
    'session/prompt',
  ]);
});

it.each(['/compact', '!command', '#file'])('コマンドや参照の入力%sは変更しない', (text) => {
  bridge.receive({ type: 'send', text, model: 'm', mode: '' });
  expect(bridge.request).toHaveBeenLastCalledWith('session/prompt', {
    sessionId: 's',
    prompt: [{ type: 'text', text }],
  });
});

it('1行要約の依頼には比較やターン要約を追記しない', () => {
  bridge.receive({ type: 'recap' });
  expect(bridge.request).toHaveBeenLastCalledWith('session/prompt', {
    sessionId: 's',
    prompt: [{ type: 'text', text: RECAP_INSTRUCTION }],
  });
});

it('待機先頭の送信が失敗したら後続を送らず、追記前の本文を元の順で一度ずつ戻す', async () => {
  bridge.request
    .mockResolvedValueOnce({ stopReason: 'end_turn' })
    .mockRejectedValueOnce(new Error('送信失敗'));
  bridge.receive({ type: 'send', text: '初回', model: 'm', mode: '' });
  for (const text of ['A', 'B', 'C']) bridge.receive({ type: 'queue', text, model: 'm', mode: '' });
  bridge.update({
    sessionId: 's',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完了' } },
  });
  await vi.waitFor(() =>
    expect(bridge.postMessage).toHaveBeenCalledWith({ type: 'error', text: '送信失敗' }),
  );
  expect(
    bridge.request.mock.calls
      .filter(([method]) => method === 'session/prompt')
      .map(([, params]) => params.prompt[0].text),
  ).toEqual(['初回\n\n比較\n\n要約', 'A\n\n比較\n\n要約']);
  expect(
    bridge.postMessage.mock.calls
      .filter(([event]) => event.type === 'insert')
      .map(([event]) => event.text),
  ).toEqual(['A', 'B', 'C']);
});

it('連携を選んだ会話だけを登録し、受信拒否・タブ終了で送信を防ぐ', async () => {
  const bind = vi.fn(),
    dispose = vi.fn();
  manager.messaging = {
    register: vi.fn(() => ({
      url: 'http://127.0.0.1/test',
      bind,
      dispose,
      claudeConfigPath: undefined,
    })),
    close: vi.fn(),
  };
  expect(manager.messagingSessions('w')).toEqual([]);
  expect(bridge.request.mock.calls[0]![1].mcpServers).toEqual([]);
  bridge.request.mockResolvedValueOnce({
    sessionId: 'linked',
    models: { currentModelId: 'm', availableModels: [{ modelId: 'm' }] },
  });
  manager.open('test', { kind: 'new', messaging: true });
  bridge.receive({ type: 'ready' });
  await vi.waitFor(() => expect(manager.messagingSessions('w')).toHaveLength(1));
  expect(manager.messaging.register).toHaveBeenCalledWith('antigravity');
  expect(bridge.request.mock.calls[1]![1].mcpServers[0].name).toBe('task-messaging');
  const id = bind.mock.calls[0]![0];
  expect(manager.messagingSessions('w')[0]?.ref).toBe('session:antigravity:w:' + id);
  expect((await manager.receiveMessage(id, '質問')).ok).toBe(false);
  expect(bridge.request).toHaveBeenCalledTimes(2);
  bridge.warning.mockResolvedValueOnce('今回だけ送信');
  expect((await manager.receiveMessage(id, '質問')).ok).toBe(true);
  expect(bridge.request).toHaveBeenCalledTimes(3);
  (manager.getActiveComposerTarget() as { dispose(): void }).dispose();
  expect(dispose).toHaveBeenCalledOnce();
  expect(manager.messagingSessions('w')).toEqual([]);
  expect((await manager.receiveMessage(id, '質問')).ok).toBe(false);
});
