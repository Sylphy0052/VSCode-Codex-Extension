import { beforeEach, expect, it, vi } from 'vitest';
import { RECAP_INSTRUCTION } from '../../src/appserver/chatSession';
import type { ExtensionContext } from 'vscode';
import { AntigravityChats } from '../../src/antigravity/chat';

const bridge = vi.hoisted(() => ({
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
    registerWebviewPanelSerializer: vi.fn(),
    createWebviewPanel: () => ({
      onDidChangeViewState: vi.fn(),
      onDidDispose: vi.fn(),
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
    constructor(_file: string, _cwd: string, events: { update: (message: unknown) => void }) {
      bridge.update.mockImplementation(events.update);
    }
    initialize() {
      return {};
    }
    request = bridge.request;
  },
}));

beforeEach(async () => {
  vi.clearAllMocks();
  bridge.request
    .mockReset()
    .mockResolvedValueOnce({
      sessionId: 's',
      models: { currentModelId: 'm', availableModels: [{ modelId: 'm', name: 'Model' }] },
    })
    .mockResolvedValue({ stopReason: 'end_turn' });
  new AntigravityChats({ subscriptions: [], extensionUri: {} } as unknown as ExtensionContext).open(
    'test',
  );
  bridge.receive({ type: 'ready' });
  await vi.waitFor(() =>
    expect(bridge.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'state' })),
  );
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
