import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionContext } from 'vscode';

import { AntigravityChats } from '../../src/antigravity/chat';
import { TakeoverOwners } from '../../src/takeover/owners';

interface Events {
  update: (message: unknown) => void;
  permission: (message: unknown) => Promise<string | undefined>;
  question: (message: unknown) => Promise<unknown>;
}
interface Panel {
  receive: (message: unknown) => void;
  post: ReturnType<typeof vi.fn>;
  dispose: () => void;
}
interface AcpInstance {
  events: Events;
  wrap: unknown;
  dispose: ReturnType<typeof vi.fn>;
}
const bridge = vi.hoisted(() => ({
  trusted: true,
  grant: undefined as string | undefined,
  jailProblem: undefined as string | undefined,
  neverExit: false,
  panels: [] as unknown[],
  acps: [] as unknown[],
  jailArgs: [] as unknown[][],
  disposePanel: vi.fn(),
  request: vi.fn(),
}));
const jailWrap = vi.hoisted(() => vi.fn());
const panels = (): Panel[] => bridge.panels as Panel[];
const acps = (): AcpInstance[] => bridge.acps as AcpInstance[];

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
  readSessionMessagingEnabled: () => false,
  readWorkflowsConfig: () => ({ stallRepeatCount: 4 }),
  readChatSendOnConfig: () => 'enter',
  readChatRenderMarkdownConfig: () => true,
  readChatProsConsConfig: () => ({ enabled: false, instruction: '' }),
  readChatTurnSummaryConfig: () => ({ enabled: false, instruction: '' }),
  readAutoHandoffEnabled: () => false,
  readAutoHandoffAutoApprove: () => false,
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

const MODELS = {
  currentModelId: 'm',
  availableModels: [{ modelId: 'm' }],
};
const MODES = {
  currentModeId: 'accept-edits',
  availableModes: [{ id: 'default' }, { id: 'accept-edits' }],
};
const OPTIONS = [
  { kind: 'allow_once', optionId: 'yes' },
  { kind: 'reject_once', optionId: 'no' },
];
const calls = (method: string): unknown[][] =>
  bridge.request.mock.calls.filter(([m]) => m === method) as unknown[][];
const prompts = (): unknown[] => calls('session/prompt').map(([, params]) => params);
const update = (index: number, sessionId: string, value: Record<string, unknown>): void =>
  acps()[index]?.events.update({ sessionId, update: value });

/** `session/prompt`の応答を、テストが終わらせるまで保留にする。 */
let finishPrompt: () => void = () => undefined;
function holdPrompts(): void {
  const original = bridge.request.getMockImplementation();
  bridge.request.mockImplementation(async (method: string, params: unknown) => {
    if (method !== 'session/prompt') return original?.(method, params);
    await new Promise<void>((resolve) => (finishPrompt = resolve));
    return { stopReason: 'end_turn' };
  });
}

const refused = (panel: Panel | undefined, text: string): boolean =>
  (panel?.post.mock.calls ?? []).some(
    ([m]) => (m as { type?: string; text?: string }).type === 'error' && m.text?.includes(text),
  );
const send = (panel: Panel | undefined, text: string, mode = 'accept-edits'): void => {
  // 画面は準備ができると`ready`を送る。交代先のタブも同じ
  panel?.receive({ type: 'ready' });
  panel?.receive({ type: 'send', text, model: 'm', mode });
};

describe('Antigravityの担当CLIの交代（Issue #2428）', () => {
  let chats: AntigravityChats;
  let owners: TakeoverOwners;
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(bridge, {
      trusted: true,
      grant: undefined,
      jailProblem: undefined,
      neverExit: false,
      panels: [],
      acps: [],
      jailArgs: [],
    });
    let n = 0;
    bridge.request.mockImplementation(async (method: string, params: { sessionId?: string }) => {
      if (method === 'session/new') return { sessionId: 's' + ++n, models: MODELS, modes: MODES };
      if (method === 'session/load') return { models: MODELS, modes: MODES };
      if (method === 'session/prompt') return { stopReason: 'end_turn' };
      return params ? {} : {};
    });
    chats = new AntigravityChats(
      { subscriptions: [], extensionUri: {} } as unknown as ExtensionContext,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
    );
    owners = new TakeoverOwners({ get: () => [], update: async () => undefined });
    chats.takeoverOwners = owners;
  });
  afterEach(() => vi.useRealTimers());

  /** 利用者がタブで開いている普通の会話（`s1`）。 */
  async function openSource(): Promise<void> {
    chats.open('test');
    panels()[0]?.receive({ type: 'ready' });
    await vi.waitFor(() => expect(chats.hasOpenSession('s1')).toBe(true));
    await vi.waitFor(() =>
      expect(panels()[0]?.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'state' })),
    );
  }

  describe('交代元として', () => {
    it('タブで開いている会話だけを返し、開いていないIDには何も返さない', async () => {
      expect(chats.takeoverSource('s1')).toBeUndefined();
      expect(chats.hasOpenSession('s1')).toBe(false);
      await openSource();
      expect(chats.takeoverSource('s1')?.cwd).toBe('test');
      expect(chats.hasOpenSession('s1')).toBe(true);
      expect(chats.takeoverSource('other')).toBeUndefined();
      expect(chats.hasOpenSession('other')).toBe(false);
      expect(chats.takeoverSource('')).toBeUndefined();
      expect(chats.hasOpenSession('')).toBe(false);
    });

    it('作業フォルダーが信頼済みのときだけ、その場所を返す', async () => {
      await openSource();
      expect(chats.takeoverPlace('s1')).toBe('test');
      expect(chats.takeoverPlace('other')).toBeUndefined();
      bridge.trusted = false;
      expect(chats.takeoverPlace('s1')).toBeUndefined();
    });

    it('区切りの会話では、交代できない理由を返さない', async () => {
      await openSource();
      expect(chats.takeoverSource('s1')?.blocked()).toBeUndefined();
    });

    it('応答中は交代できず、終われば交代できる', async () => {
      await openSource();
      holdPrompts();
      send(panels()[0], '依頼');
      await vi.waitFor(() => expect(prompts()).toHaveLength(1));
      expect(chats.takeoverSource('s1')?.blocked()).toContain('応答中');
      finishPrompt();
      await vi.waitFor(() => expect(chats.takeoverSource('s1')?.blocked()).toBeUndefined());
    });

    it('承認の回答待ちは、応答中より先に回答待ちとして理由に出す', async () => {
      await openSource();
      holdPrompts();
      send(panels()[0], '依頼');
      await vi.waitFor(() => expect(prompts()).toHaveLength(1));
      void acps()[0]?.events.permission({
        sessionId: 's1',
        toolCall: { title: 'ls' },
        options: OPTIONS,
      });
      await vi.waitFor(() => expect(chats.takeoverSource('s1')?.blocked()).toContain('回答'));
      expect(chats.takeoverSource('s1')?.blocked()).not.toContain('応答中');
    });

    it('文書レビューの会話は交代できない', async () => {
      await chats.openReview({ cwd: 'test', modelId: 'm', title: '読者' });
      expect(chats.takeoverSource('s1')?.blocked()).toContain('レビュー');
    });

    it('送った発言とツールの控えを、順に返す', async () => {
      await openSource();
      send(panels()[0], '依頼');
      await vi.waitFor(() => expect(prompts()).toHaveLength(1));
      update(0, 's1', { sessionUpdate: 'tool_call', toolCallId: 't', title: 'ls' });
      expect(
        chats
          .takeoverSource('s1')
          ?.items()
          .map(({ kind, text }) => ({ kind, text })),
      ).toEqual([
        { kind: 'userMessage', text: '依頼' },
        { kind: 'toolCall', text: 'ls' },
      ]);
    });

    it('担当を渡した会話へのタブからの送信は断り、agyへ送らない', async () => {
      await openSource();
      owners.hold({ provider: 'antigravity', sessionId: 's1' });
      send(panels()[0], '続き');
      await vi.waitFor(() => expect(refused(panels()[0], '交代')).toBe(true));
      expect(prompts()).toEqual([]);
    });

    it('別のCLIの同じIDの記録では断らず、記録が外れれば再び送れる', async () => {
      await openSource();
      owners.hold({ provider: 'claude', sessionId: 's1' });
      send(panels()[0], 'ひとつめ');
      await vi.waitFor(() => expect(prompts()).toHaveLength(1));
      await vi.waitFor(() => expect(chats.takeoverSource('s1')?.blocked()).toBeUndefined());
      owners.hold({ provider: 'antigravity', sessionId: 's1' });
      owners.release({ provider: 'antigravity', sessionId: 's1' });
      send(panels()[0], 'ふたつめ');
      await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    });
  });

  describe('交代先として', () => {
    const open = (onRef: (ref: unknown) => void = () => undefined) =>
      chats.openTakeoverSuccessor('test', onRef);
    /** 受領待ちで開いた交代先（`s1`）。 */
    async function openReceiving() {
      const onRef = vi.fn();
      const successor = await open(onRef);
      return { successor, onRef };
    }

    it('承認なしで通す許可の設定があれば、タブを作らず例外にする', async () => {
      bridge.grant = '許可の設定がある';
      const onRef = vi.fn();
      await expect(open(onRef)).rejects.toThrow('許可の設定がある');
      expect(bridge.panels).toEqual([]);
      expect(onRef).not.toHaveBeenCalled();
    });

    it('隔離できなければ例外にする', async () => {
      bridge.jailProblem = '隔離できない';
      await expect(open()).rejects.toThrow('隔離できない');
      expect(bridge.panels).toEqual([]);
    });

    it('受領待ちでは、隔離して起動し、MCPを渡さず、承認を求めるモードへ固定する', async () => {
      const { successor, onRef } = await openReceiving();
      expect(bridge.jailArgs).toHaveLength(1);
      expect(bridge.jailArgs[0]?.[2]).toBe(true);
      expect(acps()[0]?.wrap).toBe(jailWrap);
      expect(bridge.request.mock.calls).toEqual([
        ['session/new', { cwd: 'test', mcpServers: [] }],
        ['session/set_mode', { sessionId: 's1', modeId: 'default' }],
      ]);
      expect(successor.ref).toEqual({ provider: 'antigravity', sessionId: 's1' });
      expect(onRef).toHaveBeenCalledOnce();
      expect(onRef).toHaveBeenCalledWith({ provider: 'antigravity', sessionId: 's1' });
    });

    it('承認を求めるモードが無ければ開かず、タブを片付ける', async () => {
      const original = bridge.request.getMockImplementation();
      bridge.request.mockImplementation(async (method: string, params: unknown) => {
        const result = await original?.(method, params);
        return method === 'session/new'
          ? { ...result, modes: { currentModeId: 'accept-edits', availableModes: [] } }
          : result;
      });
      await expect(open()).rejects.toThrow('default');
      expect(bridge.disposePanel).toHaveBeenCalled();
    });

    it('承認の要求は reject_once で断り、質問は cancel で返す', async () => {
      await openReceiving();
      await expect(
        acps()[0]?.events.permission({
          sessionId: 's1',
          toolCall: { title: 'rm' },
          options: OPTIONS,
        }),
      ).resolves.toBe('no');
      await expect(
        acps()[0]?.events.permission({
          sessionId: 's1',
          toolCall: { title: 'rm' },
          options: [{ kind: 'allow_once', optionId: 'yes' }],
        }),
      ).resolves.toBeUndefined();
      await expect(acps()[0]?.events.question({ sessionId: 's1' })).resolves.toEqual({
        action: 'cancel',
      });
    });

    it('利用者のタブからの送信は断る', async () => {
      await openReceiving();
      send(panels()[0], '勝手な指示', 'default');
      await vi.waitFor(() => expect(refused(panels()[0], '受領')).toBe(true));
      expect(prompts()).toEqual([]);
    });

    it('受領待ちの会話は、交代元にできない', async () => {
      await openReceiving();
      expect(chats.takeoverSource('s1')?.blocked()).toContain('受領');
    });

    it('deliver は受領の依頼を送り、その後も利用者の送信は断られたままになる', async () => {
      const { successor } = await openReceiving();
      holdPrompts();
      await successor.deliver('受領して');
      await vi.waitFor(() =>
        expect(prompts()).toEqual([
          { sessionId: 's1', prompt: [{ type: 'text', text: '受領して' }] },
        ]),
      );
      send(panels()[0], '割り込み', 'default');
      await vi.waitFor(() => expect(refused(panels()[0], '受領')).toBe(true));
      expect(prompts()).toHaveLength(1);
      finishPrompt();
    });

    it('state は応答中は busy、終わると turnCompletionSeq が増え、中身を返す', async () => {
      const { successor } = await openReceiving();
      expect(successor.state()).toMatchObject({ busy: false, turnFailed: false });
      const before = successor.state()?.turnCompletionSeq ?? NaN;
      holdPrompts();
      await successor.deliver('受領して');
      await vi.waitFor(() => expect(successor.state()?.busy).toBe(true));
      expect(successor.state()?.turnCompletionSeq).toBe(before);
      update(0, 's1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '受領しました' },
      });
      finishPrompt();
      await vi.waitFor(() => expect(successor.state()?.busy).toBe(false));
      expect(successor.state()?.turnCompletionSeq).toBe(before + 1);
      expect(successor.state()?.turnFailed).toBe(false);
      expect(successor.state()?.items.map(({ kind, text }) => [kind, text])).toEqual([
        ['userMessage', '受領して'],
        ['agentMessage', '受領しました'],
      ]);
    });

    it('タブが閉じられたら state は undefined になり、deliver と prepare は例外にする', async () => {
      const { successor } = await openReceiving();
      panels()[0]?.dispose();
      expect(successor.state()).toBeUndefined();
      await expect(successor.deliver('受領して')).rejects.toThrow('閉じられました');
      await expect(successor.prepare()).rejects.toThrow('閉じられました');
    });

    it('応答中の prepare は例外にし、タブを閉じない', async () => {
      const { successor } = await openReceiving();
      holdPrompts();
      await successor.deliver('受領して');
      await vi.waitFor(() => expect(successor.state()?.busy).toBe(true));
      bridge.disposePanel.mockClear();
      await expect(successor.prepare()).rejects.toThrow('応答が終わっていません');
      expect(bridge.disposePanel).not.toHaveBeenCalled();
      expect(calls('session/load')).toEqual([]);
      finishPrompt();
    });

    it('prepare はタブを閉じ、同じ会話を隔離なしで開き直し、送信と承認は断ったままにする', async () => {
      const { successor } = await openReceiving();
      await successor.prepare();
      expect(calls('session/load')).toEqual([
        ['session/load', { cwd: 'test', mcpServers: expect.any(Array), sessionId: 's1' }],
      ]);
      expect(bridge.jailArgs).toHaveLength(1);
      expect(acps()[1]?.wrap).toBeUndefined();
      expect(chats.hasOpenSession('s1')).toBe(true);
      expect(successor.state()).toBeDefined();
      send(panels()[1], '勝手な指示');
      await vi.waitFor(() => expect(refused(panels()[1], '受領')).toBe(true));
      expect(prompts()).toEqual([]);
      await expect(
        acps()[1]?.events.permission({
          sessionId: 's1',
          toolCall: { title: 'rm' },
          options: OPTIONS,
        }),
      ).resolves.toBe('no');
    });

    it('activate の後は送信できる', async () => {
      const { successor } = await openReceiving();
      await successor.prepare();
      successor.activate();
      send(panels()[1], '続きの指示');
      await vi.waitFor(() =>
        expect(prompts()).toEqual([
          {
            sessionId: 's1',
            prompt: [{ type: 'text', text: expect.stringContaining('続きの指示') }],
          },
        ]),
      );
    });

    it('stop は agy を止め、終わりを確かめられれば true を返す', async () => {
      const { successor } = await openReceiving();
      await expect(successor.stop()).resolves.toBe(true);
      expect(acps()[0]?.dispose).toHaveBeenCalled();
    });

    it('stop は、agy の終わりを確かめられなければ false を返し、止めた後の送信は断る', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { successor } = await openReceiving();
      bridge.neverExit = true;
      const stopped = successor.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(stopped).resolves.toBe(false);
      send(panels()[0], '指示', 'default');
      await vi.waitFor(() => expect(refused(panels()[0], '受領')).toBe(true));
      expect(prompts()).toEqual([]);
    });

    it('prepare で閉じたタブの agy が終わらなければ、prepare は例外にし、stop は false を返す', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { successor } = await openReceiving();
      bridge.neverExit = true;
      const prepared = successor.prepare();
      const failed = expect(prepared).rejects.toThrow('終わらない');
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
      // タブは閉じていて、開き直してもいない
      expect(successor.state()).toBeUndefined();
      expect(calls('session/load')).toEqual([]);
      const stopped = successor.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(stopped).resolves.toBe(false);
    });

    it('タブが既に無ければ、stop は true を返す', async () => {
      const { successor } = await openReceiving();
      panels()[0]?.dispose();
      await expect(successor.stop()).resolves.toBe(true);
    });
  });
});
