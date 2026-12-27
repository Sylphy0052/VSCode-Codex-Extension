import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeSessionStore } from '../../src/claude/sessionStore';
import { ClaudeStreamSession } from '../../src/claude/streamSession';
import type { HeadlessCliDeps, HeadlessOutcome } from '../../src/loop/headlessCli';
import type { Logger } from '../../src/log';
import type { FileSystemPort } from '../../src/session/ports';
import { FileMentionCatalog, type FileScanPort } from '../../src/provider/fileMentions';
import { STATE_POST_INTERVAL_MS } from '../../src/view/chatShared';
import type { SettingsProvider } from '../../src/view/settingsProvider';
import { ClaudeChatViewManager } from '../../src/view/claudeChatView';
import {
  describeLowResource,
  LOW_RESOURCE_SESSIONS_KEY,
  LowResourceSessionStore,
  MAX_LOW_RESOURCE_SESSIONS,
} from '../../src/view/lowResource';
import { ManuallyNamedSessionStore } from '../../src/view/sessionAutoName';
import { __mock, window, type FakeWebviewPanel } from '../mocks/vscode';

const headlessCalls: Array<{ deps: HeadlessCliDeps; prompt: string }> = [];
let isHoldingJudge = false;

vi.mock('../../src/loop/headlessCli', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/loop/headlessCli')>()),
  runHeadlessPromptDetailed: (deps: HeadlessCliDeps, prompt: string): Promise<HeadlessOutcome> => {
    headlessCalls.push({ deps, prompt });
    const { signal } = deps;
    if (!isHoldingJudge || signal === undefined) {
      return Promise.resolve({ ok: true, text: '応答' });
    }
    // 中止されるまで終わらない判定
    return new Promise((resolve) => {
      const stop = (): void => resolve({ ok: false, reason: 'aborted' } as never);
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    });
  },
}));

// ターン完了のたびに`refreshUsage()`が実CLIを起動しないようにする
vi.mock('../../src/claude/usageProbe', () => ({
  ClaudeUsageProbe: class {
    read(): Promise<undefined> {
      return Promise.resolve(undefined);
    }
  },
}));

const fakeLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};

const fakeFileSystem: FileSystemPort = {
  readTextFile: async () => undefined,
  readFirstLine: async () => undefined,
  readTail: async () => undefined,
  mtimeMs: async () => undefined,
  listRollouts: async () => [],
  listJsonl: async () => [],
  listMarkdown: async () => [],
  readHead: async () => [],
  readBase64File: async () => undefined,
};

const fakeScanPort: FileScanPort = { scan: async () => [], readText: async () => undefined };

function memento() {
  const values = new Map<string, unknown>();
  return {
    get: <T>(key: string, fallback: T): T => (values.get(key) as T | undefined) ?? fallback,
    update: async (key: string, value: unknown): Promise<void> => {
      values.set(key, value);
    },
  };
}

/** VS Codeの実物と同じく、書き込みに失敗しても読み出す値は新しくなる保存先。 */
function failingMemento() {
  const values = memento();
  let isFailing = true;
  let saved: unknown;
  return {
    get: values.get,
    update: async (key: string, value: unknown): Promise<void> => {
      await values.update(key, value);
      if (isFailing) throw new Error('書けない');
      saved = value;
    },
    recover: (): void => {
      isFailing = false;
    },
    saved: (): unknown => saved,
  };
}

const sessions: ClaudeStreamSession[] = [];

function createManager(store = new LowResourceSessionStore(memento())): ClaudeChatViewManager {
  const settingsProvider = {
    claudeSnapshot: () => ({
      models: [],
      efforts: [],
      permissionModes: [],
      agents: [],
      model: '',
      effort: '',
      permissionMode: '',
      agent: '',
      defaults: { model: '', effort: '', permissionMode: '' },
    }),
    updateClaude: async () => true,
  } as unknown as SettingsProvider;
  const sessionStore = {
    resolveTranscriptPath: async () => undefined,
    resolveTranscriptPathOrThrow: async () => undefined,
    resolveCwd: async () => undefined,
    getName: () => undefined,
    rename: async () => undefined,
  } as unknown as ClaudeSessionStore;
  const manager = new ClaudeChatViewManager(
    () => 'claude',
    fakeFileSystem,
    new FileMentionCatalog(fakeScanPort),
    '/fake/claude-home',
    sessionStore,
    settingsProvider,
    fakeLogger,
    () => undefined,
    () => undefined,
    () => false,
    undefined,
    undefined,
    mkdtempSync(join(tmpdir(), 'low-resource-')),
    undefined,
    { marks: new ManuallyNamedSessionStore(memento()) },
  );
  manager.setLowResourceSessions(store);
  return manager;
}

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(STATE_POST_INTERVAL_MS);
}

interface Chat {
  id: string;
  session: ClaudeStreamSession;
  panel: FakeWebviewPanel;
}

async function openChat(manager: ClaudeChatViewManager): Promise<Chat> {
  const id = (await manager.openNew('/workspace/root')) as string;
  const session = sessions.at(-1)!;
  session.receive(line({ type: 'system', subtype: 'init', session_id: id }));
  // 起動直後の応答中の状態を解く
  session.receive(line({ type: 'result', subtype: 'success', is_error: false }));
  await flush();
  return { id, session, panel: __mock.createdPanels.at(-1)! };
}

let turn = 0;

/** 発言を送り、応答と承認要求を1件ずつ受けてターンを終える。 */
async function runTurn(chat: Chat, label: string): Promise<{ approvals: number }> {
  turn += 1;
  chat.panel.webview.simulateMessage({ type: 'send', text: `${label}の依頼 #1 は全部完了した` });
  // skill選択とモデル切替の判定が順に終わるまで待つ
  await flush();
  await flush();
  chat.session.receive(
    line({
      type: 'user',
      uuid: `u-${label}-${turn}`,
      message: { content: [{ type: 'text', text: `${label}の依頼 #1 は全部完了した` }] },
    }),
  );
  chat.session.receive(
    line({
      type: 'control_request',
      request_id: `r-${label}-${turn}`,
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf x' } },
    }),
  );
  await flush();
  const approvals = chat.session.getState().approvals.length;
  chat.session.decide(chat.session.getState().approvals[0]!.requestId, 'accept');
  chat.session.receive(
    line({
      type: 'assistant',
      uuid: `a-${label}-${turn}`,
      message: { id: `a-${label}-${turn}`, content: [{ type: 'text', text: `${label}の応答` }] },
    }),
  );
  chat.session.receive(
    line({ type: 'result', subtype: 'success', is_error: false, result: `${label}の応答` }),
  );
  await flush();
  await flush();
  return { approvals };
}

const kindsOf = (label: string): string[] =>
  headlessCalls
    .filter((call) => call.prompt.includes(label))
    .map((call) => call.deps.kind ?? '')
    .sort();

const lastLowResource = (chat: Chat): unknown =>
  chat.panel.webview.sent.filter((m) => (m as { type?: string }).type === 'lowResource').at(-1);

describe('会話ごとの省リソース（Issue #2337）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    headlessCalls.length = 0;
    isHoldingJudge = false;
    sessions.length = 0;
    vi.spyOn(ClaudeStreamSession.prototype, 'start').mockImplementation(function (
      this: ClaudeStreamSession,
    ) {
      sessions.push(this);
    });
    vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue').mockResolvedValue('sent');
    vi.spyOn(ClaudeStreamSession.prototype, 'prepareSkillSelection').mockResolvedValue([
      { key: 'review', name: 'review', description: '差分を見る', enabled: true, origin: 'user' },
    ] as never);
    __mock.setConfig('agent', {
      'chat.reflex.enabled': true,
      'autoHandoff.enabled': false,
      'chat.endSummary.enabled': true,
      'chat.taskProfile.enabled': true,
      'missionControl.sessionPurpose.enabled': true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('同時に開いた標準・省リソースの会話で、任意の呼び出しだけが減り、承認は同じ条件で出る', async () => {
    const manager = createManager();
    const standard = await openChat(manager);
    const low = await openChat(manager);
    low.panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });

    // 終了の案内は、前の応答と完了を伝える発言がそろったターンで判定する
    await runTurn(standard, '標準');
    await runTurn(low, '省力');
    const standardTurn = await runTurn(standard, '標準');
    const lowTurn = await runTurn(low, '省力');
    manager.controlSession(standard.id, { kind: 'sessionPurpose' });
    manager.controlSession(low.id, { kind: 'sessionPurpose' });
    await flush();

    expect([...new Set(kindsOf('標準'))]).toEqual(
      [
        'Reflexの判定（skill選択）',
        'Reflexの判定（作業でモデル切替）',
        'Reflexの判定（通常チャットの終了案内）',
        'endSummary',
        'sessionPurpose',
        'タブ名の自動付け直し',
      ].sort(),
    );
    expect(kindsOf('省力')).toEqual([]);
    expect(standardTurn.approvals).toBe(1);
    expect(lowTurn.approvals).toBe(1);
  });

  it('自動引き継ぎの判定は省リソースでも標準と同じだけ動く', async () => {
    __mock.setConfig('agent', { 'chat.reflex.enabled': true, 'autoHandoff.enabled': true });
    const manager = createManager();
    const standard = await openChat(manager);
    const low = await openChat(manager);
    low.panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });

    await runTurn(standard, '標準');
    await runTurn(low, '省力');

    const handoffKinds = (label: string): string[] =>
      kindsOf(label).filter((kind) => kind.includes('引き継ぎ'));
    expect(handoffKinds('標準')).not.toEqual([]);
    expect(handoffKinds('省力')).toEqual(handoffKinds('標準'));
  });

  it('skill選択の途中で省リソースにすると、判定だけを止めて発言は送る', async () => {
    __mock.setConfig('agent', { 'chat.reflex.enabled': true, 'autoHandoff.enabled': false });
    // モックに無い状態バーを補う。無いと判定を待つ前に例外になる
    Object.assign(window, { setStatusBarMessage: vi.fn() });
    const chat = await openChat(createManager());
    const send = vi.mocked(chat.session.sendOrQueue);
    isHoldingJudge = true;
    chat.panel.webview.simulateMessage({ type: 'send', text: '1件目の依頼' });
    chat.panel.webview.simulateMessage({ type: 'send', text: '2件目の依頼' });
    await flush();
    const judging = headlessCalls.filter((call) => call.deps.kind?.includes('skill選択'));
    expect(judging).toHaveLength(1);
    expect(judging[0]!.deps.signal?.aborted).toBe(false);
    expect(send).not.toHaveBeenCalled();

    chat.panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });
    await flush();
    expect(judging[0]!.deps.signal?.aborted).toBe(true);
    expect(send.mock.calls.map(([text]) => text)).toEqual([
      expect.stringContaining('1件目の依頼'),
      expect.stringContaining('2件目の依頼'),
    ]);
    // 待っていた2件目も、動いたままの判定を残さない
    expect(headlessCalls.every((call) => call.deps.signal?.aborted !== false)).toBe(true);
  });

  it('途中で戻すと、次のターンから補助処理が動く', async () => {
    const manager = createManager();
    const chat = await openChat(manager);
    chat.panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });
    await runTurn(chat, '前半');
    chat.panel.webview.simulateMessage({ type: 'setLowResource', enabled: false });
    await runTurn(chat, '後半');

    expect(headlessCalls.filter((call) => call.deps.kind === 'endSummary')).toHaveLength(1);
    expect(kindsOf('後半')).toContain('endSummary');
    expect(lastLowResource(chat)).toEqual({ type: 'lowResource', enabled: false, text: '' });
  });

  it('クリアした後の会話へ持ち越し、別の会話には効かない', async () => {
    const store = new LowResourceSessionStore(memento());
    const manager = createManager(store);
    const other = await openChat(manager);
    const chat = await openChat(manager);
    chat.panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });

    expect(await manager.controlSessionAsync(chat.id, { kind: 'clear' })).toEqual({ ok: true });
    const successor = __mock.createdPanels.at(-1)!;
    expect(successor).not.toBe(chat.panel);
    successor.webview.simulateMessage({ type: 'ready' });
    other.panel.webview.simulateMessage({ type: 'ready' });

    expect(lastLowResource({ ...chat, panel: successor })).toMatchObject({ enabled: true });
    expect(lastLowResource(other)).toMatchObject({ enabled: false });
  });

  it('保存した印は、作り直した画面でも効く', async () => {
    const saved = memento();
    const first = createManager(new LowResourceSessionStore(saved));
    const chat = await openChat(first);
    chat.panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });

    const reopened = createManager(new LowResourceSessionStore(saved));
    await reopened.openThread(chat.id, '復元', '/workspace/root');
    const panel = __mock.createdPanels.at(-1)!;
    panel.webview.simulateMessage({ type: 'ready' });
    expect(lastLowResource({ ...chat, panel })).toMatchObject({ enabled: true });
  });
});

describe('省リソースの保存（Issue #2337）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    sessions.length = 0;
    vi.spyOn(ClaudeStreamSession.prototype, 'start').mockImplementation(function (
      this: ClaudeStreamSession,
    ) {
      sessions.push(this);
    });
    vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue').mockResolvedValue('sent');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('クリアで開いた会話の値は、最初のターンを待たずに保存する', async () => {
    const store = new LowResourceSessionStore(memento());
    const set = vi.spyOn(store, 'set');
    const manager = createManager(store);
    const chat = await openChat(manager);
    chat.panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });
    set.mockClear();

    await manager.controlSessionAsync(chat.id, { kind: 'clear' });
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith(expect.not.stringContaining(chat.id), true);
  });

  it('別のウィンドウで戻した値を、ターンの完了で上書きしない', async () => {
    const saved = memento();
    const chat = await openChat(createManager(new LowResourceSessionStore(saved)));
    chat.panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });

    const otherWindow = new LowResourceSessionStore(saved);
    await otherWindow.set(`claude:${chat.id}`, false);
    await runTurn(chat, '標準');
    expect(otherWindow.has(`claude:${chat.id}`)).toBe(false);
  });

  it('復元した画面でも、別のウィンドウで戻した値をターンの完了で上書きしない', async () => {
    const saved = memento();
    const id = '11111111-1111-4111-8111-111111111111';
    const otherWindow = new LowResourceSessionStore(saved);
    await otherWindow.set(`claude:${id}`, true);
    const manager = createManager(new LowResourceSessionStore(saved));
    await manager.openThread(id, '復元', '/workspace/root');
    const session = sessions.at(-1)!;
    const chat = { id, session, panel: __mock.createdPanels.at(-1)! };
    chat.panel.webview.simulateMessage({ type: 'ready' });
    expect(lastLowResource(chat)).toMatchObject({ enabled: true });
    session.receive(line({ type: 'system', subtype: 'init', session_id: id }));
    session.receive(line({ type: 'result', subtype: 'success', is_error: false }));
    await flush();

    await otherWindow.set(`claude:${id}`, false);
    await runTurn(chat, '復元');
    expect(otherWindow.has(`claude:${id}`)).toBe(false);
  });

  it('分岐した会話へ持ち越す', async () => {
    const manager = createManager();
    const chat = await openChat(manager);
    chat.panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });

    await manager.openFork(chat.id, '分岐', '/workspace/root');
    const panel = __mock.createdPanels.at(-1)!;
    expect(panel).not.toBe(chat.panel);
    panel.webview.simulateMessage({ type: 'ready' });
    expect(lastLowResource({ ...chat, panel })).toMatchObject({ enabled: true });
  });

  it('保存に失敗した値は、次のターンの完了時に書き直す', async () => {
    const disk = failingMemento();
    const chat = await openChat(createManager(new LowResourceSessionStore(disk)));
    chat.panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });
    await flush();
    expect(disk.saved()).toBeUndefined();

    disk.recover();
    await runTurn(chat, '再保存');
    expect(disk.saved()).toEqual([`claude:${chat.id}`]);
  });

  it('保存に失敗したら知らせ、その画面では選んだ値を使う', async () => {
    const store = new LowResourceSessionStore({
      get: <T>(_key: string, fallback: T): T => fallback,
      update: () => Promise.reject(new Error('書けない')),
    });
    const showError = vi.spyOn(window, 'showErrorMessage');
    const chat = await openChat(createManager(store));
    chat.panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });
    await flush();
    expect(showError).toHaveBeenCalledWith(expect.stringContaining('省リソースの設定を保存'));
    expect(lastLowResource(chat)).toMatchObject({ enabled: true });
  });

  it.each([null, 'claude:a', { 0: 'claude:a' }, [1, null]])(
    '壊れた保存値（%j）は印なしとして扱う',
    async (broken) => {
      const values = memento();
      await values.update(LOW_RESOURCE_SESSIONS_KEY, broken);
      const store = new LowResourceSessionStore(values);
      expect(store.has('claude:a')).toBe(false);
      await store.set('claude:a', true);
      expect(store.has('claude:a')).toBe(true);
    },
  );
});

describe('describeLowResource', () => {
  it('止めたもの・元から動かないもの・続けるものを分けて出す', () => {
    const text = describeLowResource({
      autoName: 'stopped',
      endSummary: 'off',
      sessionPurpose: 'stopped',
      skillSelect: 'kept',
      taskProfile: 'off',
      closeHint: 'off',
    });
    expect(text).toContain('止めている補助処理: タブ名の自動付け直し・目的の要約。');
    expect(text).toContain('元から動かないもの: 要約エージェント・作業でモデル切替・終了の案内。');
    expect(text).toContain('この会話では続けるもの: skill選択。');
  });
});

describe('LowResourceSessionStore', () => {
  it('書けなかった値は、別の会話を保存するときにも一緒に書く', async () => {
    const disk = failingMemento();
    const store = new LowResourceSessionStore(disk);
    await expect(store.set('claude:a', true)).rejects.toThrow('書けない');
    await expect(store.set('claude:b', true)).rejects.toThrow('書けない');
    await expect(store.set('claude:b', false)).rejects.toThrow('書けない');
    expect(store.has('claude:a')).toBe(true);
    expect(store.has('claude:b')).toBe(false);

    disk.recover();
    await store.set('claude:c', true);
    expect(disk.saved()).toEqual(['claude:a', 'claude:c']);
  });

  it('印を外せて、上限を超えたら古い印から捨てる', async () => {
    const store = new LowResourceSessionStore(memento());
    await store.set('claude:a', true);
    await store.set('claude:a', false);
    expect(store.has('claude:a')).toBe(false);

    for (let i = 0; i <= MAX_LOW_RESOURCE_SESSIONS; i += 1) {
      await store.set(`codex:${i}`, true);
    }
    expect(store.has('codex:0')).toBe(false);
    expect(store.has('codex:1')).toBe(true);
    expect(store.has(`codex:${MAX_LOW_RESOURCE_SESSIONS}`)).toBe(true);
  });
});
