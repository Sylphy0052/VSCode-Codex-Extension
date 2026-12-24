import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeSessionStore } from '../../src/claude/sessionStore';
import { ClaudeStreamSession, type ClaudeStreamOptions } from '../../src/claude/streamSession';
import type { HeadlessCliDeps, HeadlessOutcome } from '../../src/loop/headlessCli';
import { LocalInferenceSessionStore } from '../../src/localInference/sessionStore';
import type { Logger } from '../../src/log';
import type { FileSystemPort } from '../../src/session/ports';
import { FileMentionCatalog, type FileScanPort } from '../../src/provider/fileMentions';
import { STATE_POST_INTERVAL_MS } from '../../src/view/chatShared';
import type { SettingsProvider } from '../../src/view/settingsProvider';
import { ClaudeChatViewManager } from '../../src/view/claudeChatView';
import {
  ActivitySince,
  buildMissionControlSnapshot,
  lastOutputLine,
} from '../../src/view/missionControlModel';
import { MissionControlViewManager } from '../../src/view/missionControlView';
import { toSessionControlAction } from '../../src/view/sessionControlMessage';
import { routeSessionControl, toRemoteControlInput } from '../../src/view/sessionControlRouting';
import { __mock, Uri, type FakeWebviewPanel } from '../mocks/vscode';

const headlessCalls: Array<{ deps: HeadlessCliDeps; prompt: string }> = [];
/** 目的の要約（`kind: 'sessionPurpose'`）に返す結果。空なら既定の1文を返す。 */
const purposeOutcomes: Array<HeadlessOutcome | Promise<HeadlessOutcome>> = [];

vi.mock('../../src/loop/headlessCli', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/loop/headlessCli')>();
  return {
    ...actual,
    runHeadlessPromptDetailed: (
      deps: HeadlessCliDeps,
      prompt: string,
    ): Promise<HeadlessOutcome> => {
      headlessCalls.push({ deps, prompt });
      const next = deps.kind === 'sessionPurpose' ? purposeOutcomes.shift() : undefined;
      return Promise.resolve(next ?? { ok: true, text: 'ログイン画面の不具合を直す' });
    },
  };
});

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

const fakeScanPort: FileScanPort = {
  scan: async () => [],
  readText: async () => undefined,
};

function fakeSettingsProvider(): SettingsProvider {
  return {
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
}

function fakeStore(): ClaudeSessionStore {
  return {
    resolveTranscriptPath: async () => undefined,
    resolveTranscriptPathOrThrow: async () => undefined,
    resolveCwd: async () => undefined,
    getName: () => undefined,
    rename: async () => undefined,
  } as unknown as ClaudeSessionStore;
}

function createManager(): ClaudeChatViewManager {
  return new ClaudeChatViewManager(
    () => 'claude',
    fakeFileSystem,
    new FileMentionCatalog(fakeScanPort),
    '/fake/claude-home',
    fakeStore(),
    fakeSettingsProvider(),
    fakeLogger,
    () => undefined,
    () => undefined,
    () => false,
    undefined,
    undefined,
    mkdtempSync(join(tmpdir(), 'session-purpose-')),
  );
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(STATE_POST_INTERVAL_MS);
}

const initLine = (sessionId: string): string =>
  `${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`;
const userLine = (uuid: string, text: string): string =>
  `${JSON.stringify({ type: 'user', uuid, message: { content: [{ type: 'text', text }] } })}\n`;
const assistantLine = (uuid: string, text: string): string =>
  `${JSON.stringify({
    type: 'assistant',
    uuid,
    message: { id: uuid, content: [{ type: 'text', text }] },
  })}\n`;
const resultLine = (): string => `${JSON.stringify({ type: 'result' })}\n`;

async function openPanel(enabled: boolean): Promise<{
  manager: ClaudeChatViewManager;
  session: ClaudeStreamSession;
  sessionId: string;
}> {
  __mock.setConfig('agent', { 'missionControl.sessionPurpose.enabled': enabled });
  const sessions: ClaudeStreamSession[] = [];
  vi.spyOn(ClaudeStreamSession.prototype, 'start').mockImplementation(function (
    this: ClaudeStreamSession,
    _options: ClaudeStreamOptions,
  ) {
    sessions.push(this);
  });
  const manager = createManager();
  const sessionId = (await manager.openNew('/workspace/root')) as string;
  const session = sessions[0]!;
  session.receive(initLine(sessionId));
  await flush();
  return { manager, session, sessionId };
}

async function replayTenTurns(session: ClaudeStreamSession): Promise<void> {
  for (let turn = 1; turn <= 10; turn += 1) {
    session.receive(userLine(`u${String(turn)}`, `固定の依頼 ${String(turn)}`));
    session.receive(assistantLine(`a${String(turn)}`, `固定の応答 ${String(turn)}`));
    session.receive(resultLine());
    await flush();
  }
}

const purposeCalls = (): number =>
  headlessCalls.filter((call) => call.deps.kind === 'sessionPurpose').length;

const ownerWindow = '11111111-1111-4111-8111-111111111111';
const remoteWindow = '22222222-2222-4222-8222-222222222222';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const flushMissionControl = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(250);
};

function openMissionControl(windowId: string, ...owners: ClaudeChatViewManager[]) {
  const activitySince = new ActivitySince();
  const requests: string[] = [];
  const view = new MissionControlViewManager(
    () =>
      buildMissionControlSnapshot({
        sessions: owners.flatMap((owner) =>
          owner.managedSessions().map((session) => ({
            windowId: ownerWindow,
            provider: 'claude' as const,
            threadId: session.threadId,
            title: session.title,
            cwd: session.cwd,
            activity: session.activity,
            loop: session.loop,
            handoffKept: session.handoffKept === undefined ? undefined : true,
            taskManaged: session.taskManaged === true ? true : undefined,
            unread: session.replyUnread === true ? true : undefined,
            purpose: session.purpose,
            branch: session.branch,
            lastOutput: lastOutputLine(owner.getChatState(session.threadId)?.items ?? []),
          })),
        ),
        currentWindowId: windowId,
        activitySince,
        windowPending: [],
        resolveRepo: () => ({ key: '/workspace/root', label: 'root', full: '/workspace/root' }),
        now: Date.now(),
        stallMs: 300_000,
      }),
    async (target, action) => {
      const route = routeSessionControl(target, action, windowId);
      if (action.kind === 'sessionPurpose') {
        requests.push(route);
      }
      const received =
        route === 'remote' ? toSessionControlAction(toRemoteControlInput(target, action)) : action;
      const owner = owners.find((manager) => manager.getChatState(target.threadId) !== undefined);
      return received === undefined || owner === undefined
        ? { ok: false, error: '所有ウィンドウが見つかりません' }
        : owner.controlSession(target.threadId, received);
    },
    Uri.file('/ext') as never,
    fakeLogger,
  );
  view.show();
  const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
  panel.webview.simulateMessage({ type: 'ready' });
  const listeners = owners.map((owner) => owner.onDidChangePanels(() => view.refresh()));
  return {
    view,
    panel,
    requests,
    select: (threadId: string, sessionDetail = true) =>
      panel.webview.simulateMessage({
        type: 'watch',
        target: { windowId: ownerWindow, threadId, provider: 'claude' },
        sessionDetail,
      }),
    close: () => {
      for (const listener of listeners) {
        listener.dispose();
      }
      view.dispose();
    },
  };
}

describe('セッションの目的の閲覧時生成（Issue #2288）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    headlessCalls.length = 0;
    purposeOutcomes.length = 0;
    vi.spyOn(
      ClaudeChatViewManager.prototype as unknown as {
        resolvePurposeBranch: () => Promise<string | undefined>;
      },
      'resolvePurposeBranch',
    ).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** テストから会話の内部状態（`taskManaged`・`loop`）を立てるための口。 */
  const entryOf = (manager: ClaudeChatViewManager): { taskManaged: boolean; loop: object } =>
    [
      ...(
        manager as unknown as {
          panels: Map<string, { taskManaged: boolean; loop: object }>;
        }
      ).panels.values(),
    ][0]!;

  it('自動返信・ループ・タスク管理下（工程セッション）の材料は詳細を見ても要約しない', async () => {
    const { manager, session, sessionId } = await openPanel(true);
    const entry = entryOf(manager);
    const screen = openMissionControl(remoteWindow, manager);
    const request = () => screen.select(sessionId);

    session.setAutoReply(true);
    session.receive(userLine('u1', '自動返信中の発話'));
    session.receive(resultLine());
    await flush();
    request();
    expect(purposeCalls()).toBe(0);
    session.setAutoReply(false);

    Object.defineProperty(entry.loop, 'running', { get: () => true, configurable: true });
    session.receive(userLine('u2', 'ループ中の発話'));
    session.receive(resultLine());
    await flush();
    request();
    expect(purposeCalls()).toBe(0);
    Object.defineProperty(entry.loop, 'running', { get: () => false, configurable: true });

    entry.taskManaged = true;
    session.receive(userLine('u3', '工程の発話'));
    session.receive(resultLine());
    await flush();
    request();
    expect(purposeCalls()).toBe(0);
    entry.taskManaged = false;
    request();
    expect(purposeCalls()).toBe(0);

    session.receive(userLine('u4', '人の発話'));
    session.receive(resultLine());
    await flush();
    request();
    expect(purposeCalls()).toBe(1);
    await flush();

    __mock.setConfig('agent', { 'missionControl.sessionPurpose.enabled': false });
    session.receive(userLine('u5', '設定OFFの発話'));
    session.receive(resultLine());
    await flush();
    request();
    expect(purposeCalls()).toBe(1);
    expect(manager.managedSessions()[0]?.purpose).toBe('ログイン画面の不具合を直す');
    screen.close();
    manager.dispose();
  });

  it('要約を1行に収め、新しい材料で失敗したら既存タイトルと最新出力に戻る', async () => {
    const rlo = String.fromCodePoint(0x202e);
    vi.spyOn(
      ClaudeChatViewManager.prototype as unknown as {
        resolvePurposeBranch: () => Promise<string | undefined>;
      },
      'resolvePurposeBranch',
    ).mockResolvedValue(`feature/1/a${rlo}b`);
    purposeOutcomes.push(
      { ok: true, text: `\n- 承認待ち: 全部OK${String.fromCodePoint(0x2028)}偽の行\n2行目` },
      { ok: false, reason: 'timeout' },
    );
    const { manager, session, sessionId } = await openPanel(true);

    session.receive(userLine('u1', 'ログイン画面の不具合を直して'));
    session.receive(resultLine());
    await flush();
    const screen = openMissionControl(ownerWindow, manager);
    screen.select(sessionId);
    await flush();
    expect(manager.managedSessions()[0]?.purpose).toBe('承認待ち: 全部OK 偽の行');
    expect(manager.managedSessions()[0]?.branch).toBe('feature/1/ab');

    session.receive(userLine('u2', 'テストも足して'));
    session.receive(assistantLine('a2', '固定の最新出力'));
    session.receive(resultLine());
    await flush();
    screen.select(sessionId);
    await flushMissionControl();
    expect(purposeCalls()).toBe(2);
    expect(screen.view.lastSnapshot()?.sessions[0]).toMatchObject({
      title: 'Claude Code: ログイン画面の不具合を直して',
      lastOutput: '固定の最新出力',
      purpose: undefined,
      branch: undefined,
    });
    screen.close();
    manager.dispose();
  });

  it('固定10ターンは未閲覧0回、所有側と別画面の同時閲覧は1回、再閲覧は追加0回', async () => {
    const { manager, session, sessionId } = await openPanel(true);
    const result = deferred<HeadlessOutcome>();
    purposeOutcomes.push(result.promise);
    await replayTenTurns(session);
    expect(purposeCalls()).toBe(0);

    const local = openMissionControl(ownerWindow, manager);
    const remote = openMissionControl(remoteWindow, manager);
    local.panel.simulateVisibilityChange(false);
    local.select(sessionId);
    remote.select(sessionId, false);
    expect(purposeCalls()).toBe(0);
    expect(local.requests).toEqual([]);
    expect(remote.requests).toEqual([]);

    local.panel.simulateVisibilityChange(true);
    remote.select(sessionId);
    expect(local.requests).toEqual(['local']);
    expect(remote.requests).toEqual(['remote']);
    expect(purposeCalls()).toBe(1);
    expect(headlessCalls.find((call) => call.deps.kind === 'sessionPurpose')?.prompt).toContain(
      '固定の依頼 10',
    );
    result.resolve({ ok: true, text: '固定会話の目的' });
    await flushMissionControl();
    expect(local.view.lastSnapshot()?.sessions[0]?.purpose).toBe('固定会話の目的');
    expect(remote.view.lastSnapshot()?.sessions[0]?.purpose).toBe('固定会話の目的');

    local.panel.simulateVisibilityChange(false);
    local.panel.simulateVisibilityChange(true);
    remote.select(sessionId);
    await flush();
    expect(purposeCalls()).toBe(1);
    local.close();
    remote.close();
    manager.dispose();
  });

  it('選択切替後の結果は元の会話だけに反映し、所有側が消えた会話の実行を止める', async () => {
    const a = await openPanel(true);
    const b = await openPanel(true);
    await replayTenTurns(a.session);
    b.session.receive(userLine('u1', '別会話の依頼'));
    b.session.receive(assistantLine('a1', '別会話の応答'));
    b.session.receive(resultLine());
    await flush();

    const oldResult = deferred<HeadlessOutcome>();
    const deletedOwnerResult = deferred<HeadlessOutcome>();
    purposeOutcomes.push(oldResult.promise, deletedOwnerResult.promise);
    const screen = openMissionControl(remoteWindow, a.manager, b.manager);
    screen.select(a.sessionId);
    screen.select(b.sessionId);
    expect(purposeCalls()).toBe(2);
    oldResult.resolve({ ok: true, text: '元の会話の目的' });
    await flushMissionControl();
    const sessions = screen.view.lastSnapshot()?.sessions;
    expect(sessions?.find((session) => session.threadId === a.sessionId)?.purpose).toBe(
      '元の会話の目的',
    );
    expect(sessions?.find((session) => session.threadId === b.sessionId)).toMatchObject({
      title: 'Claude Code: 別会話の依頼',
      lastOutput: '別会話の応答',
      purpose: undefined,
    });

    b.manager.dispose();
    deletedOwnerResult.resolve({ ok: true, text: '消えた会話の目的' });
    expect(
      headlessCalls.filter((call) => call.deps.kind === 'sessionPurpose')[1]?.deps.signal?.aborted,
    ).toBe(true);
    screen.select(b.sessionId); // 所有側が消えた直後で、依頼元に古い一覧が残っている。
    expect(screen.requests).toHaveLength(3);
    screen.view.refresh();
    await flushMissionControl();
    expect(purposeCalls()).toBe(2);
    expect(screen.view.lastSnapshot()?.sessions.map((session) => session.threadId)).toEqual([
      a.sessionId,
    ]);
    screen.close();
    a.manager.dispose();
  });

  it('材料が更新された後にブランチ名の取得が終わっても、古い目的を載せない', async () => {
    const branch = deferred<string>();
    vi.spyOn(
      ClaudeChatViewManager.prototype as unknown as {
        resolvePurposeBranch: () => Promise<string | undefined>;
      },
      'resolvePurposeBranch',
    ).mockReturnValueOnce(branch.promise);
    const { manager, session, sessionId } = await openPanel(true);
    await replayTenTurns(session);

    manager.controlSession(sessionId, { kind: 'sessionPurpose' });
    await flush();
    expect(purposeCalls()).toBe(1);
    session.receive(userLine('u11', '新しい依頼'));
    session.receive(resultLine());
    await flush();
    branch.resolve('feature/1/old');
    await flush();
    expect(manager.managedSessions()[0]?.purpose).toBeUndefined();
    expect(manager.managedSessions()[0]?.branch).toBeUndefined();
    expect(purposeCalls()).toBe(1);
    manager.dispose();
  });

  it('ローカルの会話だけ、外部へ送らない会話として要約を依頼する（Issue #2422）', async () => {
    const { manager, session, sessionId } = await openPanel(true);
    const store = new LocalInferenceSessionStore();
    manager.setLocalInferenceSessions(store);
    const requestedInference = async (): Promise<string | undefined> => {
      session.receive(userLine(`u${String(headlessCalls.length)}`, '新しい依頼'));
      session.receive(resultLine());
      await flush();
      manager.controlSession(sessionId, { kind: 'sessionPurpose' });
      await flush();
      return headlessCalls.filter((call) => call.deps.kind === 'sessionPurpose').at(-1)?.deps
        .conversationInference;
    };
    const selection = { endpointId: 'gpu', modelId: 'gpt-oss:20b', modelDigest: 'abc' };

    // 同じIDでも、別のCLIの会話なら関係しない
    await store.set('codex', sessionId, selection);
    expect(await requestedInference()).toBe('cloud');
    await store.set('claude', sessionId, selection);
    expect(await requestedInference()).toBe('local');
    expect(purposeCalls()).toBe(2);
    manager.dispose();
  });

  it('無効にすると記録済みの材料でも追加のCLIを起動しない', async () => {
    const { manager, session, sessionId } = await openPanel(true);
    await replayTenTurns(session);
    __mock.setConfig('agent', { 'missionControl.sessionPurpose.enabled': false });
    manager.controlSession(sessionId, { kind: 'sessionPurpose' });
    expect(purposeCalls()).toBe(0);
    expect(manager.managedSessions()[0]?.purpose).toBeUndefined();

    session.receive(userLine('u11', '設定OFFの依頼'));
    session.receive(resultLine());
    await flush();
    __mock.setConfig('agent', { 'missionControl.sessionPurpose.enabled': true });
    manager.controlSession(sessionId, { kind: 'sessionPurpose' });
    expect(purposeCalls()).toBe(0);
    manager.dispose();
  });
});
