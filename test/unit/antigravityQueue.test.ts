import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RECAP_INSTRUCTION } from '../../src/appserver/chatSession';
import type { ExtensionContext } from 'vscode';
import { MissionControlConversations } from '../../src/view/missionControlConversations';
import type { McConversationView } from '../../src/webview/missionControl/protocol';
import { loginHint } from '../../src/antigravity/protocol';
import { SessionOpenings } from '../../src/view/sessionOpening';
import { AntigravityChats } from '../../src/antigravity/chat';
import { AntigravityConversation } from '../../src/antigravity/conversation';
import { settleDraftBatches } from '../../src/view/reviewBatch';
import { ReviewFeedbackStore, reconcileQueuedFeedback } from '../../src/view/reviewFeedbackStore';

const bridge = vi.hoisted(() => ({
  warning: vi.fn(),
  error: vi.fn(),
  disconnected: vi.fn<(reason: string) => void>(),
  link: vi.fn(),
  report: vi.fn(),
  pick: vi.fn(),
  receive: vi.fn<(message: unknown) => void>(),
  postMessage: vi.fn(),
  request: vi.fn(),
  reveal: vi.fn(),
  close: vi.fn<() => void>(),
  update: vi.fn<(message: unknown) => void>(),
  permission: vi.fn<(params: unknown) => Promise<unknown>>(),
}));

vi.mock('../../src/htmlReport', () => ({
  beginConversationReport: () => undefined,
  captureHtmlReportTurn: () => ({ enabled: () => true, includeRequest: () => true }),
  linkReportSession: bridge.link,
  reportChat: bridge.report,
}));

vi.mock('vscode', () => ({
  env: {},
  workspace: {
    onDidGrantWorkspaceTrust: vi.fn(),
    isTrusted: true,
    workspaceFolders: [{ uri: { scheme: 'file', fsPath: 'test' } }],
    onDidChangeConfiguration: vi.fn(),
    onDidChangeWorkspaceFolders: vi.fn(),
  },
  commands: { registerCommand: vi.fn() },
  ViewColumn: { Active: 1 },
  Uri: { joinPath: () => ({ fsPath: '' }) },
  window: {
    showErrorMessage: bridge.error,
    showQuickPick: bridge.pick,
    showWarningMessage: bridge.warning,
    showInformationMessage: async () => '引き継ぐ',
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
  readChatLoopEngineeringConfig: () => ({ enabled: false }),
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
    constructor(
      _file: string,
      _cwd: string,
      events: {
        update: (message: unknown) => void;
        closed: (reason: string) => void;
        permission: (params: unknown) => Promise<unknown>;
      },
    ) {
      bridge.permission.mockImplementation(events.permission);
      bridge.update.mockImplementation(events.update);
      bridge.disconnected.mockImplementation(events.closed);
    }
    initialize() {
      return { loadSession: true, mcpCapabilities: { http: true } };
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
    async () => ({ text: '', recorded: false, complete: true }),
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

const setTitle = (title: string): void =>
  bridge.update({ sessionId: 's', update: { sessionUpdate: 'session_info_update', title } });
const startAnswer = (): void =>
  bridge.update({
    sessionId: 's',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '回答' } },
  });

it('応答のあった会話を、CLIの付けた見出しと最初の依頼文で書き留める（Issue #2688）', async () => {
  const note = vi.fn();
  manager.onHistoryNote = note;
  setTitle('発話の前');
  bridge.receive({ type: 'send', text: '最初の質問', model: 'm', mode: '' });
  expect(note).not.toHaveBeenCalled();
  // ターンの途中で再読み込みしても残るよう、応答が始まった時点で書き留める
  startAnswer();
  expect(note.mock.calls).toEqual([
    [
      {
        threadId: 's',
        cwd: 'test',
        title: 'Antigravity · 発話の前',
        firstPrompt: '最初の質問',
        updatedAt: expect.any(Number),
      },
    ],
  ]);
  await vi.waitFor(() => expect(note).toHaveBeenCalledTimes(2));
  setTitle('後の見出し');
  expect(note).toHaveBeenCalledTimes(3);
  bridge.receive({ type: 'send', text: '次の質問', model: 'm', mode: '' });
  await vi.waitFor(() => expect(note).toHaveBeenCalledTimes(4));
  expect(note).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: 'Antigravity · 後の見出し', firstPrompt: '最初の質問' }),
  );
});

it('見出しが付く前の会話は、仮の見出しを渡さない（Issue #2688）', async () => {
  const note = vi.fn();
  manager.onHistoryNote = note;
  bridge.receive({ type: 'send', text: '質問', model: 'm', mode: '' });
  await vi.waitFor(() =>
    expect(note).toHaveBeenCalledWith(expect.objectContaining({ threadId: 's', title: undefined })),
  );
});

it('応答の無いまま失敗した依頼は書き留めず、次に応答のあった依頼を最初とする（Issue #2688）', async () => {
  const note = vi.fn();
  manager.onHistoryNote = note;
  bridge.request.mockRejectedValueOnce(new Error('上限'));
  bridge.receive({ type: 'send', text: '失敗した質問', model: 'm', mode: '' });
  await vi.waitFor(() =>
    expect(bridge.postMessage).toHaveBeenCalledWith({ type: 'insert', text: '失敗した質問' }),
  );
  setTitle('失敗の後');
  expect(note).not.toHaveBeenCalled();
  bridge.receive({ type: 'send', text: '通った質問', model: 'm', mode: '' });
  await vi.waitFor(() =>
    expect(note).toHaveBeenCalledWith(expect.objectContaining({ firstPrompt: '通った質問' })),
  );
});

it('開き直しただけの会話は書き留めず、続きに応答があれば書き留める（Issue #2688）', async () => {
  const note = vi.fn();
  manager.onHistoryNote = note;
  bridge.postMessage.mockClear();
  bridge.request.mockReset().mockImplementation(async (method: string) => {
    if (method !== 'session/load') return { stopReason: 'end_turn' };
    // 前のやり取りの再生。発話の無い会話や文書レビューの会話と区別できない
    bridge.update({
      sessionId: 'old',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '前の回答' } },
    });
    bridge.update({
      sessionId: 'old',
      update: { sessionUpdate: 'session_info_update', title: '前の見出し' },
    });
    return { models: { currentModelId: 'm', availableModels: [{ modelId: 'm', name: 'Model' }] } };
  });
  manager.open('test', { kind: 'load', sessionId: 'old' });
  bridge.receive({ type: 'ready' });
  await vi.waitFor(() =>
    expect(bridge.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'state' })),
  );
  expect(note).not.toHaveBeenCalled();

  bridge.receive({ type: 'send', text: '続き', model: 'm', mode: '' });
  await vi.waitFor(() =>
    expect(note).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'old', title: 'Antigravity · 前の見出し' }),
    ),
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

function answer(sessionId: string, text: string) {
  bridge.update({
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  });
}

it('手動引き継ぎ先の最初の回答は同じ報告に残し、引き継ぎ文は保存しない', async () => {
  bridge.receive({ type: 'send', text: '依頼', model: 'm', mode: '' });
  answer('s', '引き継ぎ前の回答');
  await vi.waitFor(() => expect(bridge.report).toHaveBeenCalledOnce());
  bridge.request
    .mockResolvedValueOnce({
      sessionId: 'next',
      models: { currentModelId: 'm', availableModels: [{ modelId: 'm' }] },
    })
    .mockImplementationOnce(() => {
      answer('next', '引き継ぎ後の回答');
      return { stopReason: 'end_turn' };
    });
  const open = vi.spyOn(manager, 'open');
  bridge.receive({ type: 'handoff' });
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  bridge.receive({ type: 'ready' });
  await vi.waitFor(() => expect(bridge.report).toHaveBeenCalledTimes(2));
  expect(bridge.link).toHaveBeenCalledWith('antigravity', 's', 'antigravity', 'next');
  expect(bridge.report).toHaveBeenLastCalledWith(
    expect.objectContaining({
      sessionId: 'next',
      request: '',
      response: '引き継ぎ後の回答',
    }),
  );
});

it('未完了の計画を次の応答にも引き継ぎ、全項目が完了したときだけ記録する', async () => {
  for (const [index, status] of ['in_progress', undefined, 'completed'].entries()) {
    bridge.postMessage.mockClear();
    bridge.receive({ type: 'send', text: '続き', model: 'm', mode: '' });
    if (status)
      bridge.update({
        sessionId: 's',
        update: { sessionUpdate: 'plan', entries: [{ status: 'completed' }, { status }] },
      });
    answer('s', '応答');
    await vi.waitFor(() =>
      expect(bridge.postMessage).toHaveBeenCalledWith({
        type: 'end',
        operationId: String(index + 1),
      }),
    );
    expect(bridge.report).toHaveBeenCalledTimes(status === 'completed' ? 1 : 0);
  }
});

it('再開中は同じタブを表示し、認証失敗後は履歴を選び直したときだけ再接続する', async () => {
  const source = { kind: 'load', sessionId: 'history' } as const;
  bridge.request
    .mockRejectedValueOnce(new Error(loginHint))
    .mockResolvedValueOnce({ sessionId: source.sessionId });
  manager.open('test', source);
  bridge.receive({ type: 'ready' });
  manager.open('test', source);
  expect(bridge.reveal).toHaveBeenCalledOnce();
  await vi.waitFor(() =>
    expect(bridge.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'fatal', text: expect.stringContaining(loginHint) }),
    ),
  );
  expect(manager.sessionEndpoints().map((e) => e.threadId)).toEqual(['s']);
  manager.open('test', source);
  expect(bridge.reveal).toHaveBeenCalledOnce();
  bridge.receive({ type: 'ready' });
  await vi.waitFor(() =>
    expect(manager.sessionEndpoints().find((e) => e.threadId === 'history')?.process).toBeDefined(),
  );
  expect(bridge.request.mock.calls.map(([method]) => method)).toEqual([
    'session/new',
    'session/load',
    'session/load',
  ]);
});

it('接続済みタブが終了したら履歴を一度だけ保存し、再開を妨げない', () => {
  const ended = vi.fn();
  manager.onSessionEnded = ended;
  bridge.disconnected(loginHint);
  expect(ended).toHaveBeenCalledWith(expect.objectContaining({ threadId: 's' }));
  expect(manager.sessionEndpoints()).toEqual([]);
  const close = bridge.close.getMockImplementation();
  manager.open('test', { kind: 'load', sessionId: 's' });
  expect(bridge.reveal).not.toHaveBeenCalled();
  close?.();
  expect(ended).toHaveBeenCalledOnce();
});

it.each([
  ['本文が届いた時点で1回だけ書き留める', 'text', 1],
  ['本文が無くても正常に終われば書き留める', 'end_turn', 1],
  ['応答の無い取り消しは書き留めない', 'cancelled', 0],
  ['応答の無い失敗は書き留めない', 'error', 0],
] as const)('Mission Controlの中の会話は、%s（Issue #2688）', async (_name, outcome, count) => {
  const note = vi.fn();
  manager.onHistoryNote = note;
  const views: McConversationView[] = [];
  const conversations = new MissionControlConversations((view) => views.push(view), vi.fn());
  manager.registerConversations({ conversations }, 'w');
  let finish!: (result: { stopReason: string }) => void;
  let fail!: (error: Error) => void;
  const prompt = new Promise((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  bridge.request
    .mockReset()
    .mockImplementation((method: string) =>
      method === 'session/prompt' ? prompt : Promise.resolve({ sessionId: 'mc' }),
    );
  const key = views.at(-1)!.entries[0]!.key;
  conversations.receive({ action: 'select', key, seq: 1 });
  conversations.receive({ action: 'execute', key, seq: 2, feature: 'start', expectedRevision: 0 });
  const started = () => views.at(-1)!.entries.find((e) => e.target.sessionId === 'mc');
  await vi.waitFor(() => expect(started()).toBeDefined());
  conversations.receive({
    action: 'execute',
    key: started()!.key,
    seq: 3,
    feature: 'send',
    text: '依頼',
    expectedRevision: started()!.revision,
  });
  await vi.waitFor(() =>
    expect(bridge.request).toHaveBeenCalledWith('session/prompt', expect.anything()),
  );
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  await settle();
  // 送信を受け付けただけでは書き留めない
  expect(note).not.toHaveBeenCalled();

  if (outcome === 'text') {
    for (const text of ['回', '答'])
      bridge.update({
        sessionId: 'mc',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      });
    expect(note).toHaveBeenCalledOnce();
  }
  if (outcome === 'error') fail(new Error('上限'));
  else finish({ stopReason: outcome === 'text' ? 'end_turn' : outcome });
  await settle();
  expect(note.mock.calls).toEqual(
    Array(count).fill([
      { threadId: 'mc', cwd: 'test', firstPrompt: '依頼', updatedAt: expect.any(Number) },
    ]),
  );
});

it('共通画面を閉じている間の応答も、続きの依頼への応答も、依頼ごとに1回知らせる（Issue #2688）', async () => {
  const answered = vi.fn();
  bridge.request
    .mockReset()
    .mockImplementation((method: string) =>
      method === 'session/prompt'
        ? new Promise((resolve) => (finish = resolve))
        : Promise.resolve({ sessionId: 'mc' }),
    );
  let finish: (result: { stopReason: string }) => void = () => undefined;
  const target = {
    provider: 'antigravity',
    environmentId: 'e',
    accountRef: 'a',
    sessionId: 'new',
    windowId: 'w',
    rootId: 'r',
    generation: 1,
  } as const;
  const conversation = new AntigravityConversation(
    { target, revision: 0 },
    'test',
    () => true,
    vi.fn(),
    undefined,
    undefined,
    undefined,
    undefined,
    answered,
  );
  await conversation.ready;
  const execute = (feature: string, payload: object) =>
    conversation.execute(
      {
        feature,
        requestId: feature,
        target: conversation.state.target,
        expectedRevision: conversation.state.revision,
        payload,
      } as never,
      vi.fn(),
    );
  const chunk = (): void =>
    bridge.update({
      sessionId: 'mc',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '回答' } },
    });
  const start = await execute('start', {});
  expect(start).toMatchObject({ ok: true });
  expect(await execute('send', { text: '1通目' })).toMatchObject({ ok: true });
  chunk();
  finish({ stopReason: 'end_turn' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(answered.mock.calls).toEqual([['mc', '1通目']]);

  expect(await execute('send', { text: '2通目' })).toMatchObject({ ok: true });
  const { subscriptionId } = (start as unknown as { data: { subscriptionId: string } }).data;
  expect(await execute('unsubscribe', { subscriptionId })).toMatchObject({ ok: true });
  chunk();
  expect(answered.mock.calls).toEqual([
    ['mc', '1通目'],
    ['mc', '2通目'],
  ]);
});

it('Mission Controlで認証失敗後もログイン案内を残し、設定を開いても再送しない', async () => {
  const views: McConversationView[] = [];
  const conversations = new MissionControlConversations((view) => views.push(view), vi.fn());
  manager.registerConversations({ conversations }, 'w');
  manager.showAccount = vi.fn().mockResolvedValue(undefined);
  bridge.error.mockResolvedValueOnce('アカウントを開く');
  bridge.request.mockRejectedValueOnce(new Error(loginHint));
  const key = views.at(-1)!.entries[0]!.key;
  conversations.receive({ action: 'select', key, seq: 1 });
  conversations.receive({ action: 'execute', key, seq: 2, feature: 'start', expectedRevision: 0 });
  await vi.waitFor(() => expect(manager.showAccount).toHaveBeenCalledOnce());
  expect(views.at(-1)?.failure).toEqual({
    ok: false,
    reason: 'unauthenticated',
    recovery: 'login',
  });
  expect(bridge.request.mock.calls.map(([method]) => method)).toEqual([
    'session/new',
    'session/new',
  ]);
});

describe('レビュー指摘の送り先（Issue #2718）', () => {
  const prompts = (): string[] =>
    bridge.request.mock.calls
      .filter(([method]) => method === 'session/prompt')
      .map(([, params]) => params.prompt[0].text);
  const inserted = (): string[] =>
    bridge.postMessage.mock.calls
      .filter(([event]) => event.type === 'insert')
      .map(([event]) => event.text);
  /** 応答中のまま止め、返した関数で応答を終わらせる。 */
  const startTurn = (): ((result: unknown) => void) => {
    let finish: (result: unknown) => void = () => undefined;
    bridge.request.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    bridge.receive({ type: 'send', text: '初回', model: 'm', mode: '' });
    startAnswer();
    return finish;
  };
  const send = (text: string) => manager.sendReviewFeedback('s', text);

  it('応答中の会話だけを実行中として返す', async () => {
    expect(manager.reviewSessions()).toMatchObject([
      { provider: 'antigravity', threadId: 's', cwd: 'test', activity: 'idle' },
    ]);
    const finish = startTurn();
    expect(manager.reviewSessions()).toMatchObject([{ threadId: 's', activity: 'running' }]);
    finish({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(manager.reviewSessions()[0]?.activity).toBe('idle'));
    bridge.close();
    expect(manager.reviewSessions()).toEqual([]);
  });

  it('応答中は待ち行列に積み、応答の後に1回だけ送って待ち行列から消す', async () => {
    const finish = startTurn();
    const sent = await send('指摘');
    expect(sent).toEqual({ result: 'queued', queuedId: expect.any(String) });
    expect(prompts()).toHaveLength(1);
    expect(manager.reviewQueueState('s', sent.queuedId)).toEqual({
      queued: [{ id: sent.queuedId, text: '指摘' }],
      cancelledQueued: [],
    });
    finish({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(prompts()[1]).toContain('指摘');
    expect(manager.reviewQueueState('s', sent.queuedId)).toEqual({
      queued: [],
      cancelledQueued: [],
    });
    expect(inserted()).toEqual([]);
  });

  it('待ち行列から外した指摘だけを取り消しとして返す', async () => {
    startTurn();
    const first = await send('同じ本文');
    const second = await send('同じ本文');
    expect(first.queuedId).not.toBe(second.queuedId);
    bridge.receive({ type: 'unqueue', index: 1 });
    expect(manager.reviewQueueState('s', first.queuedId)).toEqual({
      queued: [{ id: second.queuedId, text: '同じ本文' }],
      cancelledQueued: [{ id: first.queuedId, text: '同じ本文' }],
    });
    expect(inserted()).toEqual(['同じ本文']);
  });

  it('応答が途中で終わり送らずに入力欄へ戻した指摘は、取り消しとして返す', async () => {
    const finish = startTurn();
    const sent = await send('指摘');
    finish({ stopReason: 'cancelled' });
    await vi.waitFor(() => expect(inserted()).toEqual(['指摘']));
    expect(manager.reviewQueueState('s', sent.queuedId)).toEqual({
      queued: [],
      cancelledQueued: [{ id: sent.queuedId, text: '指摘' }],
    });
    expect(prompts()).toHaveLength(1);
  });

  it('別のタブが積んだ項目や閉じたタブの項目は、送信済みと取り違えないよう状態を返さない', async () => {
    startTurn();
    const sent = await send('指摘');
    expect(manager.reviewQueueState('s', '前のタブ:1')).toBeUndefined();
    expect(manager.reviewQueueState('s', undefined)).toBeUndefined();
    bridge.close();
    expect(manager.reviewQueueState('s', sent.queuedId)).toBeUndefined();
  });

  it('応答していなければその場で送り、会話が無いか停止中なら送らない', async () => {
    expect(await manager.sendReviewFeedback('別の会話', '指摘')).toEqual({
      result: 'sessionUnavailable',
    });
    expect(await send('指摘')).toEqual({ result: 'sent' });
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    await vi.waitFor(() => expect(manager.reviewSessions()[0]?.activity).toBe('idle'));
    startTurn();
    bridge.receive({ type: 'stop' });
    expect(manager.reviewSessions()).toEqual([]);
    expect(await send('停止中の指摘')).toEqual({ result: 'sessionUnavailable' });
    expect(prompts()).toHaveLength(2);
  });

  /** 次の依頼の返事を保留し、成功・失敗のどちらでも終わらせられるようにする。 */
  const holdPrompt = () => {
    let resolve: (result: unknown) => void = () => undefined;
    let reject: (error: Error) => void = () => undefined;
    bridge.request.mockReturnValueOnce(
      new Promise((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
      }),
    );
    return { resolve, reject };
  };
  const waiting = (queuedId: string | undefined, text: string) => ({
    queued: [{ id: queuedId, text }],
    cancelledQueued: [],
  });
  const cancelled = (queuedId: string | undefined, text: string) => ({
    queued: [],
    cancelledQueued: [{ id: queuedId, text }],
  });

  it('待ち行列から渡しても、応答が始まるまでは待ちのまま、失敗したら取り消しとして返す', async () => {
    const finish = startTurn();
    const sent = await send('指摘');
    const states: unknown[] = [];
    manager.onSessionsChanged = () => states.push(manager.reviewQueueState('s', sent.queuedId));
    const next = holdPrompt();
    finish({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(manager.reviewQueueState('s', sent.queuedId)).toEqual(waiting(sent.queuedId, '指摘'));
    next.reject(new Error('利用枠切れ'));
    await vi.waitFor(() =>
      expect(manager.reviewQueueState('s', sent.queuedId)).toEqual(
        cancelled(sent.queuedId, '指摘'),
      ),
    );
    // 途中の通知で一度でも「どちらにも無い」と答えると、送信済みで確定してしまう
    expect(states).not.toContainEqual({ queued: [], cancelledQueued: [] });
    expect(states.at(-1)).toEqual(cancelled(sent.queuedId, '指摘'));
    expect(inserted()).toEqual(['指摘']);
  });

  it('応答が始まった後の失敗は、届いているので取り消しにせず、入力欄にも戻さない', async () => {
    const finish = startTurn();
    const sent = await send('指摘');
    const next = holdPrompt();
    finish({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    startAnswer();
    const settled = { queued: [], cancelledQueued: [] };
    expect(manager.reviewQueueState('s', sent.queuedId)).toEqual(settled);
    next.reject(new Error('途中で切断'));
    await vi.waitFor(() =>
      expect(bridge.postMessage).toHaveBeenCalledWith({
        type: 'error',
        text: expect.stringMatching(/途中で切断[^]*会話に届いているため/),
      }),
    );
    expect(inserted()).toEqual([]);
    expect(manager.reviewQueueState('s', sent.queuedId)).toEqual(settled);
  });

  it('待ち行列から渡した手入力の指示は、応答の途中の失敗でも入力欄へ戻す', async () => {
    const finish = startTurn();
    bridge.receive({ type: 'queue', text: '手入力', model: 'm', mode: '' });
    const next = holdPrompt();
    finish({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    startAnswer();
    next.reject(new Error('途中で切断'));
    await vi.waitFor(() => expect(inserted()).toEqual(['手入力']));
  });

  it('待っている間にCLIが終わったら、状態を返さない', async () => {
    startTurn();
    const sent = await send('指摘');
    bridge.disconnected('終了');
    expect(manager.reviewQueueState('s', sent.queuedId)).toBeUndefined();
    expect(manager.reviewSessions()).toEqual([]);
  });

  it('その場で送った指摘は、応答が始まったときに送信済み、始まる前の失敗なら送れなかったと返す', async () => {
    const results: unknown[] = [];
    const accepted = holdPrompt();
    void send('届く').then((result) => results.push(result));
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    expect(results).toEqual([]);
    startAnswer();
    await vi.waitFor(() => expect(results).toEqual([{ result: 'sent' }]));
    accepted.resolve({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(manager.reviewSessions()[0]?.activity).toBe('idle'));

    const refused = holdPrompt();
    const failing = send('届かない');
    refused.reject(new Error('利用枠切れ'));
    expect(await failing).toEqual({ result: 'deliveryFailed' });
    expect(inserted()).toEqual(['届かない']);
  });

  it.each(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'plan'])(
    '%sが届いたら、応答が始まったものとして送信済みにする',
    async (sessionUpdate) => {
      holdPrompt();
      const results: unknown[] = [];
      void send('指摘').then((result) => results.push(result));
      setTitle('見出しの更新');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(results).toEqual([]);
      bridge.update({
        sessionId: 's',
        update: { sessionUpdate, toolCallId: 't', content: { type: 'text', text: '考え中' } },
      });
      await vi.waitFor(() => expect(results).toEqual([{ result: 'sent' }]));
    },
  );

  it('通知が無いまま応答が終わったら、その指摘は送信済み、後に積んだ指摘は取り消しとして返す', async () => {
    const first = holdPrompt();
    const sending = send('先');
    const queued = await send('後');
    expect(queued.result).toBe('queued');
    first.resolve({ stopReason: 'end_turn' });
    expect(await sending).toEqual({ result: 'sent' });
    // 応答の本文が無いときは、待ち行列を進めずに戻す
    expect(manager.reviewQueueState('s', queued.queuedId)).toEqual(
      cancelled(queued.queuedId, '後'),
    );
    expect(prompts()).toHaveLength(1);
  });

  it('応答が始まる前にタブを閉じたら、送れなかったと返す', async () => {
    holdPrompt();
    const sending = send('指摘');
    bridge.close();
    expect(await sending).toEqual({ result: 'deliveryFailed' });
  });

  it('入力欄へ戻した指摘は、下書きと二重に送らないよう案内する', async () => {
    const statuses = (): string[] =>
      bridge.postMessage.mock.calls
        .filter(([event]) => event.type === 'status')
        .map(([event]) => event.text);
    startTurn();
    bridge.receive({ type: 'queue', text: '手入力', model: 'm', mode: '' });
    await send('指摘');
    bridge.receive({ type: 'unqueue', index: 1 });
    expect(statuses()).toEqual([]);
    bridge.receive({ type: 'unqueue', index: 2 });
    expect(statuses()).toEqual([expect.stringContaining('どちらか一方から送ってください')]);
  });

  it('一度に多く戻しても、すべてを取り消しとして返す', async () => {
    const finish = startTurn();
    const ids: (string | undefined)[] = [];
    for (let i = 0; i < 25; i++) ids.push((await send(`指摘${i}`)).queuedId);
    finish({ stopReason: 'cancelled' });
    await vi.waitFor(() => expect(inserted()).toHaveLength(25));
    const state = manager.reviewQueueState('s', ids[0]);
    expect(state?.cancelledQueued.map(({ id }) => id)).toEqual(ids);
  });

  it('ループの実行中は候補に出さず、送らない', async () => {
    holdPrompt();
    bridge.receive({
      type: 'startLoop',
      plan: { initialPrompt: '始めて', continuePrompt: '続けて', maxIterations: 3 },
    });
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    expect(manager.reviewSessions()).toEqual([]);
    expect(await send('指摘')).toEqual({ result: 'sessionUnavailable' });
    expect(prompts()).toHaveLength(1);
  });

  it('許可を待つ間は、実行中ではなく承認待ちとして返す', async () => {
    startTurn();
    let answer: (choice: unknown) => void = () => undefined;
    bridge.warning.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const asked = bridge.permission({
      sessionId: 's',
      toolCall: { title: '実行', rawInput: { command: 'ls' } },
      options: [
        { kind: 'allow_once', optionId: 'yes' },
        { kind: 'reject_once', optionId: 'no' },
      ],
    });
    await vi.waitFor(() => expect(manager.reviewSessions()[0]?.activity).toBe('approvalPending'));
    answer('今回だけ許可');
    expect(await asked).toBe('yes');
    expect(manager.reviewSessions()[0]?.activity).toBe('running');
  });

  it('許可を断った応答の間は、待ち行列を進めないので候補に出さず、終われば送れる', async () => {
    const finish = startTurn();
    bridge.warning.mockResolvedValueOnce(undefined);
    await bridge.permission({
      sessionId: 's',
      toolCall: { title: '実行', rawInput: { command: 'ls' } },
      options: [
        { kind: 'allow_once', optionId: 'yes' },
        { kind: 'reject_once', optionId: 'no' },
      ],
    });
    expect(manager.reviewSessions()).toEqual([]);
    expect(await send('指摘')).toEqual({ result: 'sessionUnavailable' });
    finish({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(manager.reviewSessions()[0]?.activity).toBe('idle'));
    expect(await send('指摘')).toEqual({ result: 'sent' });
    expect(prompts()).toHaveLength(2);
  });

  it('届かなかった指摘だけが、記録の照合を通って下書きへ戻る', async () => {
    const finish = startTurn();
    const memory = { get: () => undefined, update: async () => undefined };
    const store = new ReviewFeedbackStore(memory);
    const record = store.add({
      provider: 'antigravity',
      threadId: 's',
      file: 'a.ts',
      startLine: 1,
      endLine: 1,
      comment: '直す',
      payload: '指摘',
      batchId: 'b',
    });
    store.transition(record.id, 'sending');
    store.transition(record.id, 'queued', (await send('指摘')).queuedId);
    manager.onSessionsChanged = () => {
      for (const { id, to } of reconcileQueuedFeedback(store.list(), (_, threadId, queuedId) =>
        manager.reviewQueueState(threadId, queuedId),
      ))
        store.transition(id, to);
    };
    const next = holdPrompt();
    finish({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(store.list()[0]?.state).toBe('queued');
    next.reject(new Error('利用枠切れ'));
    await vi.waitFor(() => expect(store.list()[0]?.state).toBe('discarded'));
    const drafts = [{ batchId: 'b' }] as unknown as Parameters<typeof settleDraftBatches>[0];
    expect(settleDraftBatches(drafts, store.list())).toEqual({
      completed: [],
      released: ['b'],
      uncertain: [],
    });
  });
});

describe('任意指示を次の送信だけ切り替える（Issue #2340）', () => {
  const FULL = '\n\n比較\n\n要約';
  const choose = async (label: string): Promise<void> => {
    bridge.pick.mockImplementationOnce(async (items: { label: string }[]) =>
      items.find((item) => item.label === label),
    );
    bridge.receive({ type: 'options' });
    await vi.waitFor(() => expect(bridge.pick).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    bridge.pick.mockClear();
  };
  const prompts = (): string[] =>
    bridge.request.mock.calls
      .filter(([method]) => method === 'session/prompt')
      .map(([, params]) => (params as { prompt: { text: string }[] }).prompt[0]!.text);
  const receive = (type: 'send' | 'queue', text: string): void =>
    bridge.receive({ type, text, model: 'm', mode: '' });
  /** 1件目の応答を止めておき、待ち行列へ積める状態にする。 */
  const hold = (): ((value: unknown) => void) => {
    let finish: (value: unknown) => void = () => undefined;
    bridge.request.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    receive('send', '応答中');
    return finish;
  };

  it('待たせた発言は、積んだときの指定で送る', async () => {
    const finish = hold();
    receive('queue', '先');
    await choose('次の送信だけターン要約を外す');
    receive('queue', '後');
    // 応答の本文が無いと、続きを送らずに入力欄へ戻す
    startAnswer();
    bridge.request.mockImplementation(async () => {
      startAnswer();
      return { stopReason: 'end_turn' };
    });
    finish({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(prompts()).toHaveLength(3));
    expect(prompts()).toEqual([`応答中${FULL}`, `先${FULL}`, '後\n\n比較']);
  });

  it('待ち行列から戻した発言と失敗した発言は、指定も戻る', async () => {
    const finish = hold();
    await choose('次の送信だけターン要約を外す');
    receive('queue', '戻す');
    bridge.receive({ type: 'unqueue', index: 1 });
    finish({ stopReason: 'end_turn' });
    await vi.waitFor(() =>
      expect(bridge.postMessage).toHaveBeenCalledWith({ type: 'insert', text: '戻す' }),
    );
    await vi.waitFor(() => expect(bridge.postMessage).toHaveBeenCalledWith({ type: 'end' }));

    bridge.request.mockRejectedValueOnce(new Error('上限'));
    receive('send', '失敗');
    await vi.waitFor(() =>
      expect(bridge.postMessage).toHaveBeenCalledWith({ type: 'insert', text: '失敗' }),
    );
    receive('send', '送り直し');
    await vi.waitFor(() => expect(prompts()).toHaveLength(3));
    expect(prompts().slice(1)).toEqual(['失敗\n\n比較', '送り直し\n\n比較']);
  });

  it('別々の指定をした発言をまとめて戻すと、どちらの指定も次の送信に効く', async () => {
    const finish = hold();
    await choose('次の送信だけターン要約を外す');
    receive('queue', '先');
    await choose('次の送信だけメリデメ説明を外す');
    receive('queue', '後');
    finish({ stopReason: 'cancelled' });
    await vi.waitFor(() =>
      expect(bridge.postMessage).toHaveBeenCalledWith({ type: 'insert', text: '後' }),
    );
    receive('send', 'まとめて');
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(prompts()[1]).toBe('まとめて');
  });

  it('待ち行列から戻した案内を、指定の表示の更新で消さない', async () => {
    const finish = hold();
    await choose('次の送信だけターン要約を外す');
    receive('queue', '戻す');
    bridge.postMessage.mockClear();
    finish({ stopReason: 'cancelled' });
    await vi.waitFor(() =>
      expect(bridge.postMessage).toHaveBeenCalledWith({ type: 'insert', text: '戻す' }),
    );
    const events = bridge.postMessage.mock.calls.map(([event]) => event);
    const notice = events.findIndex(({ text }) => /入力欄に戻しました/u.test(text ?? ''));
    expect(notice).toBeGreaterThanOrEqual(0);
    // 画面は`state`を受けると、出ている案内を消す
    expect(events.slice(notice).map(({ type }) => type)).not.toContain('state');
    expect(events).toContainEqual({
      type: 'instructionHint',
      text: '次の送信に追加: メリデメ説明　今回は外す: ターン要約',
    });
  });

  it('コマンドは指定を使わない', async () => {
    await choose('次の送信だけターン要約を外す');
    receive('send', '/compact');
    await vi.waitFor(() => expect(bridge.postMessage).toHaveBeenCalledWith({ type: 'end' }));
    receive('send', '依頼');
    await vi.waitFor(() => expect(prompts()).toEqual(['/compact', '依頼\n\n比較']));
  });
});
