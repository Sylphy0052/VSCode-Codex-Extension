import { emptyConfig } from '../../src/codex/types';
import { UnreadNotifications } from '../../src/view/unreadNotifications';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import * as nodeOs from 'node:os';
import { workspace as fakeWorkspace } from '../mocks/vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TakeoverOwners } from '../../src/takeover/owners';
import { noDefaults } from '../../src/codex/configToml';
import type { Logger } from '../../src/log';
import type { FileSystemPort } from '../../src/session/ports';
import type { SessionStore } from '../../src/session/sessionStore';
import { AutoModelStore } from '../../src/autoModelStore';
import { SessionModelSettingsStore } from '../../src/sessionModelSettings';
import type { MementoLike } from '../../src/util/memento';
import { FileMentionCatalog, type FileScanPort } from '../../src/provider/fileMentions';
import type { SettingsProvider } from '../../src/view/settingsProvider';
import type { SessionControlAction } from '../../src/view/chatManagerBase';
import { ChatViewManager, deriveTitle } from '../../src/view/chatView';
import { LowResourceSessionStore } from '../../src/view/lowResource';
import { passesHandoffGoalGuard } from '../../src/view/handoffGoalGuard';
import * as handoffBoundary from '../../src/view/handoffBoundaryReflex';
import * as handoffChoice from '../../src/view/handoffModelChoice';
import { judgeTaskProfile, type TaskProfileReading } from '../../src/view/taskProfile';
import {
  ManuallyNamedSessionStore,
  type SessionAutoNameHost,
} from '../../src/view/sessionAutoName';
import { STATE_POST_INTERVAL_MS, type ChatActivity } from '../../src/view/chatShared';
import { RECAP_INSTRUCTION, type ChatSession } from '../../src/appserver/chatSession';
import type { TaskHandoffRequest, TaskSessionConfig } from '../../src/orchestrator/taskSession';
import {
  __mock,
  commands as fakeCommands,
  ViewColumn,
  window as fakeWindow,
} from '../mocks/vscode';
import {
  fakeConnectionFactory,
  type FakeAppServerConnection,
} from '../helpers/fakeAppServerConnection';

// 依頼の範囲の照合（Issue #2735）は実CLIを起動するため、判定の呼び出しだけ差し替える。既定は通す
vi.mock('../../src/view/handoffGoalGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/view/handoffGoalGuard')>()),
  passesHandoffGoalGuard: vi.fn(async () => true),
}));

// 作業の変わり目の判定（Issue #2844）は実CLIを起動するため、判定の呼び出しだけ差し替える
vi.mock('../../src/view/taskProfile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/view/taskProfile')>()),
  judgeTaskProfile: vi.fn(),
}));

import { configureCodexModelSource } from '../../src/codex/modelFamily';
import type { ModelInfo } from '../../src/codex/modelCatalog';
/** 難しい作業への変わり目。会話の最初でなくても3段目・highになる。 */
const HARD_TASK: TaskProfileReading = {
  moves: [0, 0, 1, 0],
  levels: [0, 0, 1, 0],
  depths: [0, 1, 0],
};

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

/** `@` のファイル候補。走査を伴わない最小のフェイクで足りる。 */
const fakeScanPort: FileScanPort = {
  scan: async () => [],
  readText: async () => undefined,
};
function fakeMentions(): FileMentionCatalog {
  return new FileMentionCatalog(fakeScanPort);
}

function fakeMemento(): MementoLike {
  const data = new Map<string, unknown>();
  return {
    get: <T>(key: string, defaultValue: T): T =>
      data.has(key) ? (data.get(key) as T) : defaultValue,
    update: (key: string, value: unknown): Promise<void> => {
      data.set(key, value);
      return Promise.resolve();
    },
  };
}

function fakeSettingsProvider(): SettingsProvider {
  const settings = {
    snapshot: () => ({
      models: [],
      efforts: [],
      model: '',
      reasoningEffort: '',
      approvalMode: '',
      sandbox: '',
      defaults: noDefaults,
      profile: '',
    }),
    update: async () => true,
  };
  return settings as unknown as SettingsProvider;
}

const EMPTY_TASK_CONFIG: TaskSessionConfig = { model: '', effort: '', approvalMode: '' };

/** セッション引き継ぎ（issue #694）のテスト用フェイク。既定は「見つからない」。 */
function fakeSessionStore(overrides?: Partial<SessionStore>): SessionStore {
  return {
    resolveHandoffRolloutPath: async () => undefined,
    ...overrides,
  } as unknown as SessionStore;
}

/**
 * `ChatSession.start`/`resume` は `connection.ensureStarted()` の1tick分だけ
 * `thread/start`/`thread/resume` の発行が遅れる。フェイク接続は実プロセスを
 * 起こさないため、テスト側でマイクロタスクを明示的に流してから要求を確認する。
 */
async function tick(times = 5): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

/**
 * 状態送信の間引き（`STATE_POST_INTERVAL_MS`、issue #246）で予約に回った分を吐き出す。
 *
 * 連続して状態が変わると最後の1回はタイマー越しに送られる。マイクロタスクだけでは流れないため、
 * 送信済みメッセージを検査する前にこれを挟む。実時間で待つとCIの負荷次第で不安定になるので、
 * 偽のタイマーを間隔ぶん進めて確定させる。
 */
async function flushStatePosts(): Promise<void> {
  await vi.advanceTimersByTimeAsync(STATE_POST_INTERVAL_MS);
}

function createManager(options?: {
  isTaskManagedThread?: (threadId: string) => boolean;
  onActivity?: (activity: ChatActivity) => void;
  revealImportSection?: () => void | Promise<void>;
  store?: SessionStore;
  sessionSettings?: SessionModelSettingsStore;
  /** 引き継ぎのポインタファイル（Issue #1079）の置き場所。 */
  globalStorageDir?: string;
  /** タブ名の自動付け直し（Issue #1426）。 */
  autoName?: SessionAutoNameHost;
}): {
  manager: ChatViewManager;
  connection: FakeAppServerConnection;
} {
  const { factory, connection } = fakeConnectionFactory();
  const manager = new ChatViewManager(
    () => 'codex',
    fakeSettingsProvider(),
    '/fake/codex-home',
    fakeFileSystem,
    fakeMentions(),
    fakeLogger,
    options?.onActivity ?? (() => undefined),
    options?.isTaskManagedThread ?? (() => false),
    options?.revealImportSection ?? (() => undefined),
    factory,
    options?.store,
    options?.sessionSettings,
    options?.globalStorageDir ??
      nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'codex-handoff-')),
    undefined,
    options?.autoName,
  );
  return { manager, connection: connection() };
}

function threadStartResult(threadId: string): unknown {
  return { thread: { id: threadId } };
}

type StateItem = { id: string; kind: string; text: string; detail: string };

type StateMessage = {
  type: string;
  state: { approvals: unknown[]; items: StateItem[] };
  /** 会話項目は差し分で届く（issue #262）。 */
  items?: { mode: string; items: StateItem[]; total: number };
};

/**
 * 送られた状態を、webviewが見るのと同じ形（その時点の全項目つき）へ戻す。
 *
 * 会話項目は差し分で送るため（issue #262）、`state.items` は空で届く。webview側の
 * `mergeItems` と同じ積み方をここで再現し、既存のテストが全項目を見られるようにする。
 */
function stateMessagesOf(panel: { webview: { sent: unknown[] } } | undefined): StateMessage[] {
  const merged: StateItem[] = [];
  return (panel?.webview.sent ?? [])
    .filter(
      (m): m is StateMessage =>
        typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'state',
    )
    .map((m) => {
      const delta = m.items;
      if (delta === undefined) {
        return m;
      }
      if (delta.mode === 'full') {
        merged.length = 0;
      }
      for (const item of delta.items) {
        const at = merged.findIndex((x) => x.id === item.id);
        if (at === -1) merged.push(item);
        else merged[at] = item;
      }
      return { ...m, state: { ...m.state, items: [...merged] } };
    });
}

describe('ChatViewManager', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    __mock.setConfig('codex', {});
    // 状態送信の間引き（issue #246）を確定的に進めるため。`shouldAdvanceTime` を立てて
    // おくと実時間も進むので、タイマーを明示的に進めない既存のテストはそのまま通る
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('系統名で指定したモデル（Issue #2923）', () => {
    beforeEach(() => {
      configureCodexModelSource({
        list: async () => [{ slug: 'gpt-6.1-sol' }, { slug: 'gpt-6.2-sol' }] as ModelInfo[],
        warn: () => undefined,
      });
    });
    afterEach(() => configureCodexModelSource(undefined));

    it('最新の版へ解決してthread/startへ渡す', async () => {
      const { manager, connection } = createManager();
      const started = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: { ...EMPTY_TASK_CONFIG, model: 'sol' },
        sandbox: '',
      });
      await tick();

      const start = connection.requests.find((r) => r.method === 'thread/start');
      expect(start?.params).toMatchObject({ model: 'gpt-6.2-sol' });

      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await started;
    });

    it('再開はモデルを上書きせず、版を変えない', async () => {
      const { manager, connection } = createManager();
      const started = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: { ...EMPTY_TASK_CONFIG, model: 'sol' },
        sandbox: '',
        resume: { sessionId: 'thread-A' },
      });
      await tick();

      const resume = connection.requests.find((r) => r.method === 'thread/resume');
      expect(resume?.params).not.toHaveProperty('model');

      connection.resolveFirst('thread/resume', threadStartResult('thread-A'));
      await started;
    });
  });

  describe('MCPを無効化するセッション（Issue #944・Issue #1112）', () => {
    it('config/read が成功すれば、利用者設定と組み込みのMCPを無効化して開始する', async () => {
      const { manager, connection } = createManager();
      const started = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        disableMcpServers: true,
      });
      await tick();

      // 作業フォルダーの設定のサーバも挙げられるよう、cwdを渡す（Issue #2880）
      const configRead = connection.requests.find((r) => r.method === 'config/read');
      expect(configRead?.params).toEqual({ cwd: '/workspace/root/task-a' });
      connection.resolveFirst('config/read', {
        config: { mcp_servers: { playwright: { command: 'npx' } } },
      });
      await tick();

      const start = connection.requests.find((r) => r.method === 'thread/start');
      expect(start).toBeDefined();
      // 起動時の引数で足したサーバーは、接続方法を添えないと始められない（#2710）
      expect((start?.params as { config?: unknown }).config).toEqual({
        'mcp_servers.codex_apps': { enabled: false, command: 'true' },
        'mcp_servers.playwright': { enabled: false, command: 'npx' },
        // プラグインのサーバは名指しできないので、プラグインごと切る（Issue #2880）
        features: { plugins: false },
      });

      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await started;
    });

    it.each([
      {
        name: 'mcpとdisableMcpServersの両方がある会話',
        options: { mcp: { url: 'http://127.0.0.1:12345/mcp/abc' }, disableMcpServers: true },
      },
      { name: '通常の会話', options: {} },
    ])('$nameではプラグインを切らない（Issue #2880）', async ({ options }) => {
      const { manager, connection } = createManager();
      const started = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        ...options,
      });
      await tick();

      const start = connection.requests.find((r) => r.method === 'thread/start');
      expect(start).toBeDefined();
      expect(start?.params).not.toHaveProperty('config.features');

      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await started;
    });

    it('config/read が失敗したら thread/start を呼ばずにエラーで終わる（Issue #1112）', async () => {
      const { manager, connection } = createManager();
      const started = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        disableMcpServers: true,
      });
      await tick();

      connection.rejectFirst('config/read', 'app-serverが応答しません: config/read');

      // オーバーレイはマージなので、名前を挙げられなければ利用者設定のMCPは生きたまま。
      // 起動せずに失敗させる
      await expect(started).rejects.toThrow(/MCPサーバ一覧を読めなかった/u);
      expect(connection.requests.filter((r) => r.method === 'thread/start')).toHaveLength(0);
      // タブも作らない（パネルを作る前に解決している）
      expect(__mock.createdPanels).toHaveLength(0);
    });

    it('config/read の応答の形が想定外でも thread/start を呼ばない（Issue #1112）', async () => {
      const { manager, connection } = createManager();
      const started = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        disableMcpServers: true,
      });
      await tick();

      connection.resolveFirst('config/read', { unexpected: true });

      await expect(started).rejects.toThrow(/MCPサーバ一覧を読めなかった/u);
      expect(connection.requests.filter((r) => r.method === 'thread/start')).toHaveLength(0);
    });
  });

  describe('並列開始時の宛先解決（design.md §16.10の3の回帰）', () => {
    it('2つのタスクを並列で開始しても、threadIdの判らない要求を誤って別タスクへ渡さない', async () => {
      const { manager, connection } = createManager();

      // 2つのタスクセッションをどちらも thread/start の応答が返る前に開始する
      const p1 = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      const p2 = manager.openTaskSession({
        cwd: '/workspace/root/task-b',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();

      expect(connection.requests.filter((r) => r.method === 'thread/start')).toHaveLength(2);

      // どちらの thread/start もまだ応答していない時点で、app-serverから
      // 承認要求が届いたとする（threadIdは実際にはA宛だが、こちらはまだそれを知らない）。
      const responsePromise = connection.serverRequest(
        99,
        'item/commandExecution/requestApproval',
        {
          threadId: 'thread-A',
          itemId: 'i1',
          command: 'ls',
          cwd: '/workspace/root/task-a',
        },
      );

      // 誤配送（別タスクの承認カードとして出る）より、宛先不明として拒否するほうが安全。
      // 修正前（`pending`が単一値）は、後から開始したタスクのエントリへ誤って渡していた
      // （`pendingStarts.test.ts` で単体の挙動として再現・固定している）。
      await expect(responsePromise).resolves.toEqual({ decision: 'decline' });

      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      connection.resolveFirst('thread/start', threadStartResult('thread-B'));
      const taskA = await p1;
      const taskB = await p2;
      taskA.open({ preserveFocus: true });
      taskB.open({ preserveFocus: true });

      // 誤配送されていれば承認カードが積まれているはずなので、両方とも空のままであることを確認する
      const panelA = __mock.createdPanels[__mock.createdPanels.length - 2];
      const panelB = __mock.createdPanels[__mock.createdPanels.length - 1];
      panelA?.webview.simulateMessage({ type: 'ready' });
      panelB?.webview.simulateMessage({ type: 'ready' });
      await flushStatePosts();
      const lastOf = (panel: typeof panelA): StateMessage | undefined => {
        const messages = stateMessagesOf(panel);
        return messages[messages.length - 1];
      };
      expect(lastOf(panelA)?.state.approvals).toEqual([]);
      expect(lastOf(panelB)?.state.approvals).toEqual([]);
    });

    it('開始待ちが1件だけでも、threadIdの一致しない承認要求はその会話へ渡さない（F10-01）', async () => {
      const { manager, connection } = createManager();

      // 開始待ちは会話Bの1件だけ
      const started = manager.openTaskSession({
        cwd: '/workspace/root/task-b',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      expect(connection.requests.filter((r) => r.method === 'thread/start')).toHaveLength(1);

      // どの画面にも開始待ちにも一致しないthreadId宛の承認要求が届く
      // （閉じた会話の遅延要求など）
      const responsePromise = connection.serverRequest(
        99,
        'item/commandExecution/requestApproval',
        {
          threadId: 'thread-A',
          itemId: 'i1',
          command: 'ls',
          cwd: '/workspace/root/task-a',
        },
      );

      // 開始待ちが1件であることは、その要求がB宛である証明にならない。
      // 通知の取りこぼしを救う `soleEntry` のfallbackを要求へ広げると、
      // Bの承認ハンドラー・承認カードへ別会話の操作が流れる（F10-01）
      await expect(responsePromise).resolves.toEqual({ decision: 'decline' });

      connection.resolveFirst('thread/start', threadStartResult('thread-B'));
      const task = await started;
      task.open({ preserveFocus: true });

      const panel = __mock.createdPanels[__mock.createdPanels.length - 1];
      panel?.webview.simulateMessage({ type: 'ready' });
      await flushStatePosts();
      const messages = stateMessagesOf(panel);
      expect(messages[messages.length - 1]?.state.approvals).toEqual([]);
    });

    it('sendはループを介さず本文をそのまま送り、作業記録に残さない（design.md §16.23）', async () => {
      const activities: ChatActivity[] = [];
      const { manager, connection } = createManager({ onActivity: (a) => activities.push(a) });

      const started = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await started;
      // `setPromptTransform` の変換は `runLoop` 経由の送信専用で、`send` は通さない
      task.setPromptTransform((text) => `変換済み: ${text}`);

      task.send('進捗を教えて');
      await tick();

      const turn = connection.requests.filter((r) => r.method === 'turn/start');
      expect(turn).toHaveLength(1);
      expect(JSON.stringify(turn[0]?.params)).toContain('進捗を教えて');
      expect(JSON.stringify(turn[0]?.params)).not.toContain('変換済み');
      expect(activities).toHaveLength(0);
    });

    it('開始待ちが1件だけなら、thread/startの応答前に届いた通知も取りこぼさない', async () => {
      // 応答前にもそのスレッド宛の通知は届く（従来の実装が単一の`pending`へ流していた理由）。
      // 開始待ちが1件しか無ければ宛先は一意に定まるので、拾わないと開始直後の通知を落とす。
      const { manager, connection } = createManager();

      const started = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();

      // thread/start がまだ応答していない時点で、そのスレッド宛の通知が届く
      connection.notify('item/started', {
        threadId: 'thread-A',
        turnId: 'turn-1',
        item: { id: 'i1', type: 'agentMessage', text: '着手します' },
      });

      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await started;
      task.open({ preserveFocus: true });

      const panel = __mock.createdPanels[__mock.createdPanels.length - 1];
      panel?.webview.simulateMessage({ type: 'ready' });
      await flushStatePosts();
      const messages = stateMessagesOf(panel);
      const last = messages[messages.length - 1];
      expect(last?.state.items.some((i) => i.text === '着手します')).toBe(true);
    });

    it('2回目からは変わった項目だけを送る（issue #262）', async () => {
      const { manager, connection } = createManager();
      const started = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      (await started).open({ preserveFocus: true });
      const panel = __mock.createdPanels[__mock.createdPanels.length - 1];
      panel?.webview.simulateMessage({ type: 'ready' });
      await flushStatePosts();

      connection.notify('item/started', {
        threadId: 'thread-A',
        turnId: 'turn-1',
        item: { id: 'i1', type: 'agentMessage', text: '1件目' },
      });
      await flushStatePosts();
      connection.notify('item/started', {
        threadId: 'thread-A',
        turnId: 'turn-1',
        item: { id: 'i2', type: 'agentMessage', text: '2件目' },
      });
      await flushStatePosts();

      const raw = (panel?.webview.sent ?? []).filter(
        (m): m is StateMessage =>
          typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'state',
      );
      const last = raw[raw.length - 1];
      // 増えた1件だけが載り、丸ごとの直列化にはならない
      expect(last?.items?.mode).toBe('delta');
      expect(last?.items?.items.map((i) => i.id)).toEqual(['i2']);
      expect(last?.items?.total).toBe(2);
      expect(last?.state.items).toEqual([]);
      // それでも積み直せば全項目が揃う
      const merged = stateMessagesOf(panel);
      expect(merged[merged.length - 1]?.state.items.map((i) => i.id)).toEqual(['i1', 'i2']);
    });

    it('webviewが取りこぼしに気付いたら全量を送り直す（issue #262）', async () => {
      const { manager, connection } = createManager();
      const started = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      (await started).open({ preserveFocus: true });
      const panel = __mock.createdPanels[__mock.createdPanels.length - 1];
      panel?.webview.simulateMessage({ type: 'ready' });
      connection.notify('item/started', {
        threadId: 'thread-A',
        turnId: 'turn-1',
        item: { id: 'i1', type: 'agentMessage', text: '1件目' },
      });
      await flushStatePosts();

      await manager.simulateWebviewMessage('thread-A', { type: 'stateFull' });

      const raw = (panel?.webview.sent ?? []).filter(
        (m): m is StateMessage =>
          typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'state',
      );
      const last = raw[raw.length - 1];
      expect(last?.items?.mode).toBe('full');
      expect(last?.items?.items.map((i) => i.id)).toEqual(['i1']);
    });

    it('threadIdが解決済みなら、並列に開始した別タスクではなく正しいタスクへ届く', async () => {
      const { manager, connection } = createManager();

      const p1 = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      const p2 = manager.openTaskSession({
        cwd: '/workspace/root/task-b',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      connection.resolveFirst('thread/start', threadStartResult('thread-B'));
      const taskA = await p1;
      const taskB = await p2;

      const handlerA = vi.fn().mockResolvedValue({ kind: 'auto', decision: 'accept' });
      const handlerB = vi.fn().mockResolvedValue({ kind: 'auto', decision: 'accept' });
      taskA.setApprovalHandler(handlerA);
      taskB.setApprovalHandler(handlerB);

      await connection.serverRequest(1, 'item/commandExecution/requestApproval', {
        threadId: 'thread-A',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root/task-a',
      });

      expect(handlerA).toHaveBeenCalledTimes(1);
      expect(handlerB).not.toHaveBeenCalled();
    });
  });

  describe('接続断で保留中の承認を解放する（issue #354）', () => {
    it('保留中の承認カードは接続断で解放される', async () => {
      const { manager, connection } = createManager();

      // 承認カードを抱えられるのは、threadIdが判って`panels`へ登録された会話だけ。
      // 開始待ち（pendingStarts）に居る間に届いた要求は、threadIdを照合できないため
      // 宛先不明として拒否する（F10-01。上の「並列開始時の宛先解決」を参照）
      const p1 = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await p1;

      const responded = connection.serverRequest(1, 'item/commandExecution/requestApproval', {
        threadId: 'thread-A',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root/task-a',
      });
      await tick();

      connection.simulateDisconnect();

      // 承認された扱いにならず、拒否側の値（decide(id, 'cancel')と同じ）で解決される
      await expect(responded).resolves.toEqual({ decision: 'cancel' });
    });
  });

  describe('接続断でbusyが戻らない問題を直す（issue #420）', () => {
    it('turn/start応答待ち中に接続が切れると、busyがfalse・turnFailedがtrueに戻る', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;

      const states: { busy: boolean; turnFailed: boolean }[] = [];
      task.onStateChanged((s) => states.push({ busy: s.busy, turnFailed: s.turnFailed }));

      // send()はturn/startの応答が届く前にbusy: trueへ更新する。fakeConnectionは
      // 明示的にresolveFirstするまで応答を保留するため、以降の状態はまだ
      // 「応答待ち」のまま止まる
      task.send('こんにちは');
      await tick();
      expect(states[states.length - 1]).toEqual({ busy: true, turnFailed: false });

      // ここでapp-serverが落ちたとする。turn/startは二度と応答しないため、
      // handleConnectionLostがreleasePendingApprovalsと並べて呼ぶmarkTurnFailed()が
      // 無いと、busy: trueのまま画面が固まる（修正前の再現）
      connection.simulateDisconnect();

      expect(states[states.length - 1]).toEqual({ busy: false, turnFailed: true });
    });
  });

  describe('セッションの寿命をパネルから切り離す（design.md §16.10の4）', () => {
    it('タスク管理下のセッションはタブを閉じてもpanelsに残り、通知が届き続ける', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;
      task.open({ preserveFocus: true });

      expect(manager.isOpen('thread-A')).toBe(true);
      const panel = __mock.lastCreatedPanel();
      expect(panel).toBeDefined();
      panel?.dispose();

      // タブを閉じてもタスク管理下のエントリはpanelsに残る
      expect(manager.isOpen('thread-A')).toBe(true);

      const changed: unknown[] = [];
      task.onStateChanged((s) => changed.push(s));
      connection.notify('item/agentMessage/delta', {
        threadId: 'thread-A',
        itemId: 'msg-1',
        delta: 'こんにちは',
      });

      expect(changed).toHaveLength(1);
    });

    it('タブを閉じたあとreveal()すると、それまでの会話が復元される', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;
      task.open({ preserveFocus: true });

      connection.notify('item/agentMessage/delta', {
        threadId: 'thread-A',
        itemId: 'msg-1',
        delta: 'これまでの会話',
      });

      __mock.lastCreatedPanel()?.dispose();
      expect(manager.isOpen('thread-A')).toBe(true);

      task.reveal();
      const revealedPanel = __mock.lastCreatedPanel();
      expect(revealedPanel).toBeDefined();
      expect(revealedPanel?.disposed).toBe(false);

      revealedPanel?.webview.simulateMessage({ type: 'ready' });

      await flushStatePosts();

      const messages = stateMessagesOf(revealedPanel);
      const last = messages[messages.length - 1];
      expect(last?.state.items.some((i) => i.text === 'これまでの会話')).toBe(true);
    });

    it('start_roadmap_orchestratorのprofile指定は、Codexの会話では断る（Issue #2427）', async () => {
      const { manager } = createManager();
      // 断る判定は会話の中身を見る前に行うので、entryは空でよい
      const start = (
        manager as unknown as {
          startRoadmapOrchestratorFromTool(
            entry: unknown,
            args: { reason: string; profile: string },
          ): Promise<{ accepted: boolean; reason?: string }>;
        }
      ).startRoadmapOrchestratorFromTool({}, { reason: 'r', profile: 'p1' });
      await expect(start).resolves.toMatchObject({
        accepted: false,
        reason: 'profileはClaude Codeの会話でだけ指定できます',
      });
    });

    it('人が手で開いた画面は、タブを閉じるとセッションが終わる', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-manual'));
      await p;

      expect(manager.isOpen('thread-manual')).toBe(true);
      __mock.lastCreatedPanel()?.dispose();
      expect(manager.isOpen('thread-manual')).toBe(false);
    });
  });

  describe('自動引き継ぎの初期値の配線（Issue #1091）', () => {
    /** `ChatSession` は設定を読まないため、view層が渡した初期値をセッションから読む。 */
    const autoHandoffOf = (manager: ChatViewManager, threadId: string): boolean | undefined =>
      (manager as unknown as { panels: Map<string, { session: ChatSession }> }).panels
        .get(threadId)
        ?.session.getState().autoHandoff;

    it('設定が未指定なら新しいセッションはONで始まる', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-auto-on'));
      await p;

      expect(autoHandoffOf(manager, 'thread-auto-on')).toBe(true);
    });

    it('設定をOFFにすると新しいセッションはOFFで始まる', async () => {
      __mock.setConfig('agent', { 'autoHandoff.enabled': false });
      const { manager, connection } = createManager();
      const p = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-auto-off'));
      await p;

      expect(autoHandoffOf(manager, 'thread-auto-off')).toBe(false);
    });
  });

  describe('タスク単位の設定（design.md §16.10の5）', () => {
    it('タスクの設定は画面ごとに保持され、後からのグローバル設定変更に影響されない', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: { model: 'task-model', effort: 'high', approvalMode: 'never' },
        sandbox: 'workspace-write',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;
      task.open({ preserveFocus: true });

      // タスク開始後にグローバル設定が変わっても、このタスクの送信には影響しない
      __mock.setConfig('codex', { model: 'global-model', reasoningEffort: 'low' });

      const panel = __mock.lastCreatedPanel();
      panel?.webview.simulateMessage({ type: 'send', text: '続けて' });

      const turnStart = connection.requests.find((r) => r.method === 'turn/start');
      expect(turnStart).toBeDefined();
      expect((turnStart?.params as { model?: string } | undefined)?.model).toBe('task-model');
    });
  });

  describe('担当CLIの交代（Issue #2428）', () => {
    const ownersOf = (manager: ChatViewManager) => {
      const owners = new TakeoverOwners({ get: () => undefined, update: () => Promise.resolve() });
      manager.setTakeoverOwners(owners);
      return owners;
    };
    const turns = (connection: FakeAppServerConnection) =>
      connection.requests.filter((r) => r.method === 'turn/start').map((r) => r.params);

    async function openSuccessor() {
      const { manager, connection } = createManager();
      const owners = ownersOf(manager);
      const opening = manager.openTakeoverSuccessor('/workspace/root', (ref) =>
        owners.receiving(ref),
      );
      await tick();
      connection.resolveFirst('config/read', {
        config: { mcp_servers: { writer: { command: 'writer' } } },
      });
      await tick();
      connection.resolveFirst('thread/start', {
        thread: { id: 'thread-N' },
        approvalPolicy: 'on-request',
        sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
      });
      const successor = await opening;
      if (successor === undefined) throw new Error('後任が開かない');
      const delivered = successor.deliver('交代の本文');
      await tick();
      connection.resolveFirst('turn/start', { turn: { id: 'turn-1' } });
      await delivered;
      connection.notify('turn/started', { threadId: 'thread-N', turn: { id: 'turn-1' } });
      return { connection, manager, owners, successor };
    }

    it('後任は読み取り専用の計画モードで本文を受け、移った後は通常のモードで送れる', async () => {
      const { connection, manager, owners, successor } = await openSuccessor();
      expect(JSON.stringify(turns(connection)[0])).toContain('交代の本文');
      expect(turns(connection)[0]).toMatchObject({ sandboxPolicy: { type: 'readOnly' } });
      connection.notify('turn/completed', {
        threadId: 'thread-N',
        turn: { id: 'turn-1', status: 'completed' },
      });
      await tick();
      const send = (text: string) =>
        manager.simulateWebviewMessage('thread-N', { type: 'send', text });
      await send('早すぎる指示');
      await tick();
      expect(turns(connection)).toHaveLength(1);
      const source = { provider: 'claude', sessionId: 'before' } as const;
      owners.hold(source);
      expect(owners.move(source, successor.ref)).toBe(true);
      successor.activate();
      void send('続きの指示');
      await tick();
      expect(turns(connection)).toHaveLength(2);
      expect(turns(connection)[1]).toMatchObject({ sandboxPolicy: { type: 'workspaceWrite' } });
    });

    it('後任には、設定・組み込み・プラグインのMCPを1つも渡さない', async () => {
      const { connection } = await openSuccessor();
      const read = connection.requests.find((r) => r.method === 'config/read');
      expect(read?.params).toEqual({ cwd: '/workspace/root' });
      const { config } = connection.requests.find((r) => r.method === 'thread/start')?.params as {
        config: Record<string, unknown>;
      };
      expect(
        Object.keys(config)
          .filter((key) => key.startsWith('mcp_servers'))
          .sort(),
      ).toEqual(['mcp_servers.codex_apps', 'mcp_servers.writer']);
      expect(config).toMatchObject({
        'mcp_servers.codex_apps': { enabled: false },
        'mcp_servers.writer': { enabled: false },
        features: { plugins: false },
      });
    });

    it('交代でない新規会話は、これまでどおりMCPを渡し、プラグインを切らない', async () => {
      const { manager, connection } = createManager();
      const registration = { url: 'http://127.0.0.1:1/mcp', bind: vi.fn(), dispose: vi.fn() };
      manager.setSessionMessaging({ register: () => registration } as never);
      const opening = manager.openNew('/workspace/root');
      await tick();
      const { config } = connection.requests.find((r) => r.method === 'thread/start')?.params as {
        config: Record<string, unknown>;
      };
      expect(config['mcp_servers.task-messaging']).toMatchObject({ url: registration.url });
      expect(config['mcp_servers']).toBeUndefined();
      expect(config['features']).toBeUndefined();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await opening;
      expect(registration.bind).toHaveBeenCalledWith('thread-A');
    });

    it('MCPの一覧を読めなければ、後任を開かない', async () => {
      const { manager, connection } = createManager();
      ownersOf(manager);
      const onRef = vi.fn();
      const opening = manager.openTakeoverSuccessor('/workspace/root', onRef);
      await tick();
      connection.rejectFirst('config/read', '読めない');
      expect(await opening).toBeUndefined();
      expect(onRef).not.toHaveBeenCalled();
      expect(connection.requests.some((r) => r.method === 'thread/start')).toBe(false);
    });

    it('中断の応答を待っている間の確かめ直しは、止まったと答えない', async () => {
      const { connection, successor } = await openSuccessor();
      const first = successor.stop();
      await tick();
      expect(await successor.stop()).toBe(false);
      connection.resolveFirst('turn/interrupt', {});
      expect(await first).toBe(true);
    });

    it('担当を渡した会話からは送らず、書いた文を入力欄へ戻す', async () => {
      const { manager, connection } = createManager();
      const owners = ownersOf(manager);
      const opening = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await opening;
      const source = { provider: 'codex', sessionId: 'thread-A' } as const;
      const next = { provider: 'claude', sessionId: 'n' } as const;
      expect(manager.takeoverSource('thread-A')?.blocked()).toBeUndefined();
      owners.hold(source);
      owners.receiving(next);
      owners.move(source, next);
      const panel = __mock.lastCreatedPanel();
      await manager.simulateWebviewMessage('thread-A', { type: 'send', text: '古い会話への指示' });
      await tick();
      expect(turns(connection)).toHaveLength(0);
      expect(JSON.stringify(panel?.webview.sent)).toContain('古い会話への指示');
    });
  });

  describe('モデルの自動選択（Issue #2426）', () => {
    async function sendAutomatically() {
      const price = (model: string) => ({
        model,
        currency: 'USD',
        effectiveFrom: '2026-01-01',
        input: 1,
        output: 1,
      });
      __mock.setConfig('agent', {
        'missionControl.tokenPrices': [price('light-1'), price('heavy-1')],
      });
      const { manager, connection } = createManager();
      const store = new AutoModelStore();
      manager.setAutoModel({ store, claudeUsedPercent: () => undefined });
      const opening = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await opening;
      await store.enable('codex', 'thread-A', {
        light: 'light-1',
        heavy: 'heavy-1',
        budget: { amount: 5, currency: 'USD' },
      });
      const entry = (
        manager as unknown as { panels: Map<string, { modelSettings: { model: string } }> }
      ).panels.get('thread-A')!;
      entry.modelSettings.model = 'free-1';
      const sending = manager.simulateWebviewMessage('thread-A', {
        type: 'send',
        text: '送る指示',
      });
      void sending.catch(() => undefined);
      await vi.waitFor(() =>
        expect(connection.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1),
      );
      expect(connection.requests.find((r) => r.method === 'turn/start')?.params).toMatchObject({
        model: 'light-1',
      });
      return { connection, entry, history: () => store.get('codex', 'thread-A')?.history };
    }

    it('選んだモデルをturn/startで渡し、送れたら履歴に残す', async () => {
      const { connection, entry, history } = await sendAutomatically();
      connection.resolveFirst('turn/start', { turn: { id: 'turn-1' } });
      await vi.waitFor(() => expect(history()).toMatchObject([{ kind: 'use', model: 'light-1' }]));
      // Reflexモードは既定でオフ
      expect(history()).toMatchObject([{ reason: expect.stringContaining('分類が無効') }]);
      expect(entry.modelSettings.model).toBe('light-1');
    });

    it('送信に失敗したら元のモデルへ戻し、履歴に残さない', async () => {
      const { connection, entry, history } = await sendAutomatically();
      connection.rejectFirst('turn/start', '送れない');
      await vi.waitFor(() => expect(entry.modelSettings.model).toBe('free-1'));
      expect(history() ?? []).toEqual([]);
    });
  });

  describe('作業の変わり目での切り替え（Issue #2844）', () => {
    beforeEach(() => {
      vi.mocked(judgeTaskProfile).mockReset().mockResolvedValue(HARD_TASK);
    });

    const catalog = ['gpt-6-luna', 'gpt-6-terra', 'gpt-6.2-sol'].map((slug) => ({
      slug,
      displayName: slug,
      description: undefined,
      defaultEffort: undefined,
      supportsEffort: true,
      efforts: [],
    }));

    async function openChat(config: Record<string, unknown> = {}) {
      // Reflexの親スイッチは既定（OFF）のまま
      __mock.setConfig('agent', { 'chat.taskProfile.enabled': true, ...config });
      __mock.setConfig('codex', { model: 'gpt-6-luna', reasoningEffort: 'low' });
      const { manager, connection } = createManager();
      const internals = manager as unknown as {
        snapshotForEntry: (entry: unknown) => object;
        panels: Map<
          string,
          {
            composerDraft?: string;
            composerSend?: { phase: string };
            modelSettings: { model: string; effort: string };
            session: ChatSession;
            taskManaged: boolean;
          }
        >;
      };
      const snapshot = internals.snapshotForEntry.bind(manager);
      internals.snapshotForEntry = (entry) => ({ ...snapshot(entry), models: catalog });
      const opening = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await opening;
      const entry = internals.panels.get('thread-A')!;
      const turns = () => connection.requests.filter((r) => r.method === 'turn/start');
      const send = (text = 'ここを修正して', extra: Record<string, unknown> = {}) => {
        const sending = manager.simulateWebviewMessage('thread-A', {
          type: 'send',
          text,
          ...extra,
        });
        void sending.catch(() => undefined);
        return sending;
      };
      const notes = () =>
        entry.session
          .getState()
          .items.map((item) => `${item.text}${item.detail}`)
          .filter((text) => /変わり目|自動切り替え/.test(text));
      const panel = __mock.lastCreatedPanel()!;
      return { connection, entry, manager, notes, panel, send, turns };
    }

    it('変わり目ではmodelとeffortを変えてturn/startへ渡し、1行で知らせる', async () => {
      const { entry, notes, send, turns } = await openChat();
      void send();
      await vi.waitFor(() => expect(turns()).toHaveLength(1));
      expect(turns()[0]?.params).toMatchObject({ model: 'gpt-6.2-sol', effort: 'high' });
      expect(entry.modelSettings).toMatchObject({ model: 'gpt-6.2-sol', effort: 'high' });
      expect(notes()).toHaveLength(1);
    });

    it('送信に失敗したら、modelとeffortを元へ戻し、指示を入力欄へ戻す', async () => {
      const { connection, entry, send, turns } = await openChat();
      void send();
      await vi.waitFor(() => expect(turns()).toHaveLength(1));
      connection.rejectFirst('turn/start', '送れない');
      await vi.waitFor(() =>
        expect(entry.modelSettings).toMatchObject({ model: 'gpt-6-luna', effort: 'low' }),
      );
      expect(entry.composerDraft).toBe('ここを修正して');
    });

    it('判定に失敗したら、元のmodelとeffortで送り、そのことを知らせる', async () => {
      vi.mocked(judgeTaskProfile).mockResolvedValue(undefined);
      const { notes, send, turns } = await openChat();
      void send();
      await vi.waitFor(() => expect(turns()).toHaveLength(1));
      expect(turns()[0]?.params).toMatchObject({ model: 'gpt-6-luna', effort: 'low' });
      expect(notes()[0]).toContain('今のモデルとeffortで送ります');
    });

    it('判定を待つ間に取り消したら送らず、指示を入力欄へ戻す', async () => {
      let finish: () => void = () => undefined;
      vi.mocked(judgeTaskProfile).mockImplementation(
        () => new Promise((resolve) => (finish = () => resolve(undefined))),
      );
      const { entry, panel, send, turns } = await openChat();
      const sending = send();
      await vi.waitFor(() => expect(entry.composerSend?.phase).toBe('choosingModel'));
      panel.webview.simulateMessage({ type: 'cancelSkillSelection' });
      finish();
      await sending;
      expect(turns()).toHaveLength(0);
      expect(entry.composerDraft).toBe('ここを修正して');
      expect(entry.modelSettings).toMatchObject({ model: 'gpt-6-luna', effort: 'low' });
    });

    it('ループの指示では判定しない', async () => {
      const { panel, turns } = await openChat();
      panel.webview.simulateMessage({
        type: 'loop/start',
        plan: { initialPrompt: '', continuePrompt: '次へ', maxIterations: 3, condition: '' },
      });
      await vi.waitFor(() => expect(turns()).toHaveLength(1));
      expect(judgeTaskProfile).not.toHaveBeenCalled();
    });

    describe('引き継ぎの準備中に送った指示と議論の印（Issue #2858）', () => {
      /** 履歴の解決で自動引き継ぎの準備を止めた会話を開く。 */
      async function openHandoff(config: Record<string, unknown> = {}) {
        __mock.setConfig('agent', {
          'chat.taskProfile.enabled': true,
          'autoHandoff.router': false,
          ...config,
        });
        let release: () => void = () => undefined;
        const resolveHandoffRolloutPath = vi.fn(
          () =>
            new Promise<string>((resolve) => {
              release = () => resolve('/home/user/.codex/sessions/rollout-x.jsonl');
            }),
        );
        const { manager, connection } = createManager({
          store: fakeSessionStore({ resolveHandoffRolloutPath }),
        });
        const sentOf = (method: string) => connection.requests.filter((r) => r.method === method);
        const opening = manager.openNew('/workspace/root');
        await tick();
        connection.resolveFirst('thread/start', threadStartResult('thread-orig'));
        await opening;
        const internals = manager as unknown as {
          panels: Map<
            string,
            { composerSend?: { phase: string }; handedOff?: object; session: ChatSession }
          >;
          requestHandoff(entry: unknown, trigger: { kind: string }): Promise<void>;
          webGptToolRequests: {
            autoStart: object;
            noteDiscussionStarted(entry: unknown): void;
            request(entry: unknown, args: object): Promise<{ accepted: boolean }>;
          };
        };
        const entry = internals.panels.get('thread-orig')!;
        const start = async (): Promise<void> => {
          void internals.requestHandoff(entry, { kind: 'compactBoundary' });
          await vi.waitFor(() => expect(resolveHandoffRolloutPath).toHaveBeenCalled());
        };
        const isCancelled = (): boolean =>
          JSON.stringify(entry.session.getState().items).includes('準備中に指示が送られたため');
        return {
          connection,
          entry,
          internals,
          isCancelled,
          manager,
          release: () => release(),
          sentOf,
          start,
        };
      }

      it.each([
        ['判定中', false],
        ['送った後', true],
      ])('モデルの%sなら取りやめ、指示は元の会話で1回だけ動く', async (_name, finishFirst) => {
        let finish: () => void = () => undefined;
        vi.mocked(judgeTaskProfile).mockImplementation(
          () => new Promise((resolve) => (finish = () => resolve(undefined))),
        );
        const chat = await openHandoff();
        await chat.start();
        void chat.manager.simulateWebviewMessage('thread-orig', { type: 'send', text: '待って' });
        await vi.waitFor(() => expect(chat.entry.composerSend?.phase).toBe('choosingModel'));
        if (finishFirst) {
          finish();
          await vi.waitFor(() => expect(chat.sentOf('turn/start')).toHaveLength(1));
        }
        chat.release();
        await vi.waitFor(() => expect(chat.isCancelled()).toBe(true));
        finish();
        await vi.waitFor(() => expect(chat.sentOf('turn/start')).toHaveLength(1));
        expect(chat.sentOf('turn/start')[0]?.params).toMatchObject({ threadId: 'thread-orig' });
        expect(chat.sentOf('thread/start')).toHaveLength(1);
      });

      it.each([
        ['入力欄', { type: 'send', text: '待って' }],
        ['レビュー指摘', undefined],
      ])(
        '新しいタブを開く間に%sから送られたら、そのタブへは送らずに閉じる',
        async (_name, message) => {
          const chat = await openHandoff({ 'chat.taskProfile.enabled': false });
          await chat.start();
          chat.release();
          await vi.waitFor(() => expect(chat.sentOf('thread/start')).toHaveLength(2));
          void (message === undefined
            ? chat.manager.sendReviewFeedback('thread-orig', '待って')
            : chat.manager.simulateWebviewMessage('thread-orig', message));
          await vi.waitFor(() => expect(chat.sentOf('turn/start')).toHaveLength(1));
          chat.connection.resolveFirst('thread/start', threadStartResult('thread-new'));

          await vi.waitFor(() => expect(chat.isCancelled()).toBe(true));
          await tick(20);
          expect([...chat.internals.panels.keys()]).toEqual(['thread-orig']);
          expect(chat.sentOf('turn/start').map((r) => r.params)).toEqual([
            expect.objectContaining({ threadId: 'thread-orig' }),
          ]);
        },
      );

      it('最初の指示を引き継ぎ先へ送る間に届いた指示は、元の会話で止めない', async () => {
        const chat = await openHandoff({ 'chat.taskProfile.enabled': false });
        await chat.start();
        chat.release();
        await vi.waitFor(() => expect(chat.sentOf('thread/start')).toHaveLength(2));
        chat.connection.resolveFirst('thread/start', threadStartResult('thread-new'));
        await vi.waitFor(() => expect(chat.sentOf('turn/start')).toHaveLength(1));
        void chat.manager.simulateWebviewMessage('thread-orig', { type: 'send', text: '待って' });
        await vi.waitFor(() => expect(chat.sentOf('turn/start')).toHaveLength(2));
        chat.connection.notify('turn/started', {
          threadId: 'thread-orig',
          turn: { id: 'turn-user' },
        });
        chat.connection.resolveFirst('turn/start', {});
        await tick(20);
        expect(chat.entry.handedOff).toMatchObject({ resumedByUser: true });
        expect(chat.sentOf('turn/interrupt')).toEqual([]);
      });

      it('照合へも、準備を始めた後の指示を伝える', async () => {
        const chat = await openHandoff({ 'chat.taskProfile.enabled': false });
        const seen: boolean[] = [];
        vi.mocked(passesHandoffGoalGuard).mockImplementationOnce(async (input) => {
          seen.push(input.hasUserSent());
          void chat.manager.simulateWebviewMessage('thread-orig', { type: 'send', text: '待って' });
          await vi.waitFor(() => expect(chat.sentOf('turn/start')).toHaveLength(1));
          seen.push(input.hasUserSent());
          return false;
        });
        await chat.internals.requestHandoff(chat.entry, { kind: 'compactBoundary' });
        expect(seen).toEqual([false, true]);
      });

      it('議論の後に引き継いだ先では、利用者が発言するまで確認を省かない', async () => {
        const chat = await openHandoff({ 'chat.taskProfile.enabled': false });
        // 確認を省く側は実際のChromeへつなぎに行くため、準備だけ差し替える
        chat.internals.webGptToolRequests.autoStart = {
          isEnabled: () => true,
          prepare: async (values: object) => ({ endpoint: 'http://127.0.0.1:9222', ...values }),
          graceMs: 10_000,
        };
        chat.internals.webGptToolRequests.noteDiscussionStarted(chat.entry);
        await chat.start();
        chat.release();
        await vi.waitFor(() => expect(chat.sentOf('thread/start')).toHaveLength(2));
        chat.connection.resolveFirst('thread/start', threadStartResult('thread-new'));
        await vi.waitFor(() => expect(chat.sentOf('turn/start')).toHaveLength(1));
        const successor = chat.internals.panels.get('thread-new')!;
        const request = () =>
          chat.internals.webGptToolRequests.request(successor, {
            topic: '議題',
            urls: undefined,
            maxSends: 3,
          });
        __mock.showWarningMessageAnswer = undefined;

        expect((await request()).accepted).toBe(false);
        void chat.manager.simulateWebviewMessage('thread-new', { type: 'send', text: '議論して' });
        await tick();
        expect(await request()).toMatchObject({ accepted: true });
      });

      it.each<[string, boolean, SessionControlAction | 'debateResult', boolean]>([
        ['議論をしていない会話へ戻った、他の会話どうしの議論の結果', false, 'debateResult', false],
        ['議論の後の、利用者の発言でない送信', true, { kind: 'send', text: '続けて' }, false],
        [
          '議論をしていない会話への、利用者の発言でない送信',
          false,
          { kind: 'send', text: '続けて' },
          false,
        ],
        [
          '議論の後の、利用者の発言でない割り込み',
          true,
          { kind: 'send', text: '続けて', interrupt: true },
          false,
        ],
        [
          '議論の後の、Mission Controlからの発言',
          true,
          { kind: 'send', text: '続けて', fromUser: true },
          true,
        ],
        [
          '議論の後の、Mission Controlからの画像付きの発言',
          true,
          {
            kind: 'sendWithAttachments',
            text: '続けて',
            attachments: [{ name: 'a.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }],
          },
          true,
        ],
      ])('%sで確認を省くか（Issue #2862）', async (_name, discussed, action, skipped) => {
        const chat = await openHandoff({ 'chat.taskProfile.enabled': false });
        chat.internals.webGptToolRequests.autoStart = {
          isEnabled: () => true,
          prepare: async (values: object) => ({ endpoint: 'http://127.0.0.1:9222', ...values }),
          graceMs: 10_000,
        };
        if (discussed) chat.internals.webGptToolRequests.noteDiscussionStarted(chat.entry);
        __mock.showWarningMessageAnswer = undefined;

        if (action === 'debateResult') {
          const { debateOrigin } = chat.manager as unknown as {
            debateOrigin(entry: unknown): { send(text: string): Promise<void> | void };
          };
          void debateOrigin.call(chat.manager, chat.entry).send('議論の結論');
        } else {
          expect(chat.manager.controlSession('thread-orig', action)).toMatchObject({ ok: true });
        }
        await vi.waitFor(() => expect(chat.sentOf('turn/start')).toHaveLength(1));
        const result = await chat.internals.webGptToolRequests.request(chat.entry, {
          topic: '議題',
          urls: undefined,
          maxSends: 3,
        });
        expect(result).toMatchObject(
          skipped
            ? { accepted: true }
            : { accepted: false, reason: expect.stringContaining('確認をキャンセル') as string },
        );
      });
    });

    it('引き継ぎ先の最初のターンでは判定しない', async () => {
      // 引き継ぎ先のレベル判定は実CLIを起動するため切る
      __mock.setConfig('agent', { 'chat.taskProfile.enabled': true, 'autoHandoff.router': false });
      const store = fakeSessionStore({
        resolveHandoffRolloutPath: async () => '/home/user/.codex/sessions/rollout-x.jsonl',
      });
      const { manager, connection } = createManager({ store });
      const sentOf = (method: string) => connection.requests.filter((r) => r.method === method);
      const opening = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-orig'));
      await opening;
      const handoff = manager.handoffToNewSession();
      await vi.waitFor(() => expect(sentOf('thread/start')).toHaveLength(2));
      connection.resolveFirst('thread/start', threadStartResult('thread-new'));
      await vi.waitFor(() => expect(sentOf('turn/start')).toHaveLength(1));
      connection.resolveFirst('turn/start', {});
      await handoff;
      expect(judgeTaskProfile).not.toHaveBeenCalled();
    });

    describe('最初の発言の書き直し', () => {
      async function resend(isPicked = false) {
        let finish: () => void = () => undefined;
        vi.mocked(judgeTaskProfile).mockImplementation(
          () => new Promise((resolve) => (finish = () => resolve(HARD_TASK))),
        );
        const chat = await openChat();
        if (isPicked) {
          await chat.manager.simulateWebviewMessage('thread-A', {
            type: 'config',
            key: 'model',
            value: 'gpt-6-terra',
          });
        }
        chat.panel.webview.simulateMessage({ type: 'editResend', text: '書き直した指示' });
        await vi.waitFor(() =>
          expect(chat.connection.requests.at(-1)?.method).toBe('thread/start'),
        );
        chat.connection.resolveFirst('thread/start', threadStartResult('thread-B'));
        const result = () =>
          (chat.panel.webview.sent as { type?: string; ok?: boolean }[]).find(
            (message) => message.type === 'editResendResult',
          )?.ok;
        return { ...chat, finish: () => finish(), opened: __mock.lastCreatedPanel, result };
      }

      it('判定を取り消したら、判定だけをやめて元の設定で送る', async () => {
        const { connection, finish, opened, result, turns } = await resend();
        await vi.waitFor(() => expect(judgeTaskProfile).toHaveBeenCalledTimes(1));
        opened()!.webview.simulateMessage({ type: 'cancelSkillSelection' });
        finish();
        await vi.waitFor(() => expect(turns()).toHaveLength(1));
        expect(turns()[0]?.params).toMatchObject({ model: 'gpt-6-luna', effort: 'low' });
        connection.resolveFirst('turn/start', { turn: { id: 'turn-1' } });
        await vi.waitFor(() => expect(result()).toBe(true));
      });

      it('判定中に会話を閉じたら、送らなかったと返し、指示を写し取れるようにする', async () => {
        const { finish, opened, result, turns } = await resend();
        await vi.waitFor(() => expect(judgeTaskProfile).toHaveBeenCalledTimes(1));
        opened()!.dispose();
        finish();
        await vi.waitFor(() => expect(result()).toBe(false));
        expect(turns()).toHaveLength(0);
        expect(__mock.messages.warnings.join()).toContain('指示を送っていません');
      });

      it('手で選んだ値は、書き直した先の会話でも判定せずに使う', async () => {
        const { turns } = await resend(true);
        await vi.waitFor(() => expect(turns()).toHaveLength(1));
        expect(turns()[0]?.params).toMatchObject({ model: 'gpt-6-terra' });
        expect(judgeTaskProfile).not.toHaveBeenCalled();
      });
    });

    it('手で選んだ直後の1回は判定せずその値で送り、次の送信から判定する', async () => {
      const { connection, entry, manager, send, turns } = await openChat();
      await manager.simulateWebviewMessage('thread-A', {
        type: 'config',
        key: 'model',
        value: 'gpt-6-terra',
      });
      const first = send();
      await vi.waitFor(() => expect(turns()).toHaveLength(1));
      expect(judgeTaskProfile).not.toHaveBeenCalled();
      expect(turns()[0]?.params).toMatchObject({ model: 'gpt-6-terra' });
      connection.resolveFirst('turn/start', { turn: { id: 'turn-1' } });
      await first;
      const state = entry.session.getState();
      vi.spyOn(entry.session, 'getState').mockReturnValue({ ...state, busy: false });
      void send();
      await vi.waitFor(() => expect(judgeTaskProfile).toHaveBeenCalledTimes(1));
    });

    it('OFF・タスク用の会話・応答中・自動選択が有効な会話では判定しない', async () => {
      const off = await openChat({ 'chat.taskProfile.enabled': false });
      void off.send();
      await vi.waitFor(() => expect(off.turns()).toHaveLength(1));

      const task = await openChat();
      task.entry.taskManaged = true;
      void task.send();
      await vi.waitFor(() => expect(task.turns()).toHaveLength(1));

      const busy = await openChat();
      const state = busy.entry.session.getState();
      vi.spyOn(busy.entry.session, 'getState').mockReturnValue({ ...state, busy: true });
      const queued = vi.spyOn(busy.entry.session, 'sendOrQueue').mockResolvedValue('queued');
      const interrupting = vi
        .spyOn(busy.entry.session, 'sendInterrupting')
        .mockResolvedValue('sent');
      await busy.send();
      await busy.send('割り込む', { interrupt: true });
      expect(queued).toHaveBeenCalledTimes(1);
      expect(interrupting).toHaveBeenCalledTimes(1);

      const chosen = await openChat();
      vi.spyOn(
        chosen.manager as unknown as { autoModelOf: (entry: unknown) => unknown },
        'autoModelOf',
      ).mockReturnValue({
        isActive: true,
        prepare: async () => ({ kind: 'send', onSent: async () => {}, onFailed: async () => {} }),
      });
      void chosen.send();
      await vi.waitFor(() => expect(chosen.turns()).toHaveLength(1));

      const local = await openChat();
      vi.spyOn(
        local.manager as unknown as { conversationInferenceOf: (entry: unknown) => string },
        'conversationInferenceOf',
      ).mockReturnValue('local');
      void local.send();
      await vi.waitFor(() => expect(local.turns()).toHaveLength(1));

      expect(judgeTaskProfile).not.toHaveBeenCalled();
    });

    it.each([
      ['指定なしで開いたら判定する', false, 1, 'gpt-6.2-sol'],
      ['modelを選んで開いたら、その値で送る', true, 0, 'gpt-6-luna'],
    ])('新しい会話の最初の指示も、%s', async (_name, isPicked, calls, model) => {
      const { connection, manager, turns } = await openChat();
      const opening = manager.openNewWithPrompt(
        '/workspace/root',
        '設計して',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        isPicked,
      );
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-B'));
      await vi.waitFor(() => expect(turns()).toHaveLength(1));
      connection.resolveFirst('turn/start', { turn: { id: 'turn-1' } });
      expect(await opening).toBe('thread-B');
      expect(judgeTaskProfile).toHaveBeenCalledTimes(calls);
      expect(turns()[0]?.params).toMatchObject({ model });
    });

    it('メニューの切り替えを設定へ保存し、画面へ返す', async () => {
      const { panel } = await openChat();
      __mock.setConfig('agent', {});
      panel.webview.simulateMessage({ type: 'setTaskProfile', enabled: true });
      await vi.waitFor(() =>
        expect(panel.webview.sent).toContainEqual({ type: 'taskProfile', enabled: true }),
      );
    });

    it.each([
      [true, 0, true],
      [false, 1, true],
      [true, 0, false],
      [false, 1, false],
    ])(
      '切り替えが%sのとき、モデルの違いだけを理由にした引き継ぎは%i回。残量の引き継ぎと、送る指示の判定中の保留は変わらない（Reflex=%s）',
      async (isEnabled, calls, isReflex) => {
        const { entry, manager } = await openChat({
          'chat.taskProfile.enabled': isEnabled,
          'chat.reflex.enabled': isReflex,
          'autoHandoff.enabled': true,
          'autoHandoff.router': true,
          'autoHandoff.onProfileChange': true,
          'autoHandoff.onAssistantSuggestion': false,
          'autoHandoff.softThresholdPercent': 40,
        });
        vi.spyOn(handoffBoundary, 'judgeHandoffBoundary').mockResolvedValue({
          suggested: 0,
          reading: 0,
          stage: { 区切り: 0.9, 判断待ち: 0.05, 途中: 0.05 },
        });
        vi.spyOn(handoffChoice, 'probeSafeBoundary').mockResolvedValue({
          assessment: {
            taskType: 'planning',
            difficulty: 1,
            scope: 1,
            ambiguity: 1,
            risk: 1,
            autonomy: 1,
            confidence: 0.8,
            reasons: [],
          },
          switchSafe: true,
          profileDiffers: true,
          profileChanged: true,
          profile: { model: 'gpt-6.2-sol', effort: 'high' },
        } as never);
        const internals = manager as unknown as {
          requestHandoff: unknown;
          maybeAutoHandoffAtSafeBoundary: (entry: unknown, state: unknown) => Promise<void>;
        };
        const requestHandoff = vi.fn().mockResolvedValue(undefined);
        internals.requestHandoff = requestHandoff;
        const state = {
          ...entry.session.getState(),
          autoHandoff: true,
          items: [
            { id: 'u', kind: 'userMessage', text: '作って', detail: '' },
            { id: 'a', kind: 'agentMessage', text: '作りました。', detail: '' },
          ],
        };
        vi.spyOn(entry.session, 'getState').mockReturnValue(state as never);
        const judgeAt = (remainingPercent: number | undefined, text: string) => {
          state.items[1]!.text = text;
          return internals.maybeAutoHandoffAtSafeBoundary(entry, {
            ...state,
            context: { remainingPercent },
          });
        };
        entry.composerSend = { phase: 'choosingModel' };
        await judgeAt(30, '判定中です。');
        expect(requestHandoff).not.toHaveBeenCalled();
        delete entry.composerSend;
        await judgeAt(undefined, '作りました。');
        expect(requestHandoff).toHaveBeenCalledTimes(calls);
        requestHandoff.mockClear();
        await judgeAt(30, '次も作りました。');
        expect(requestHandoff).toHaveBeenCalledTimes(1);
      },
    );
  });

  describe('セッション単位のモデル設定（issue #844）', () => {
    it('変更を他セッションへ波及させず、同じthreadIdを開き直すと復元する', async () => {
      __mock.setConfig('codex', { model: 'global-model', reasoningEffort: 'low' });
      const sessionSettings = new SessionModelSettingsStore();
      const { manager, connection } = createManager({ sessionSettings });

      const firstStart = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await firstStart;
      const firstPanel = __mock.lastCreatedPanel();

      await manager.simulateWebviewMessage('thread-A', {
        type: 'config',
        key: 'model',
        value: 'session-model',
      });
      await manager.simulateWebviewMessage('thread-A', {
        type: 'config',
        key: 'reasoningEffort',
        value: 'high',
      });

      const secondStart = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-B'));
      await secondStart;

      const firstSend = manager.simulateWebviewMessage('thread-A', { type: 'send', text: 'A' });
      await tick();
      connection.resolveFirst('turn/start', {});
      await firstSend;
      const secondSend = manager.simulateWebviewMessage('thread-B', { type: 'send', text: 'B' });
      await tick();
      connection.resolveFirst('turn/start', {});
      await secondSend;

      const turns = connection.requests.filter((request) => request.method === 'turn/start');
      expect(turns).toHaveLength(2);
      expect(turns[0]?.params).toMatchObject({ model: 'session-model', effort: 'high' });
      expect(turns[1]?.params).toMatchObject({ model: 'global-model', effort: 'low' });

      firstPanel?.dispose();
      const reopened = manager.openThread('thread-A', 'A', '/workspace/root');
      await tick();
      connection.resolveFirst('thread/resume', threadStartResult('thread-A'));
      await reopened;
      const reopenedSend = manager.simulateWebviewMessage('thread-A', {
        type: 'send',
        text: 'A2',
      });
      await tick();
      connection.resolveFirst('turn/start', {});
      await reopenedSend;

      const latest = connection.requests
        .filter((request) => request.method === 'turn/start')
        .at(-1);
      expect(latest?.params).toMatchObject({ model: 'session-model', effort: 'high' });
    });
  });

  describe('承認ハンドラの差し込み（design.md §16.10の6）', () => {
    it('autoを返せば承認カードを出さずに応答する', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;
      task.setApprovalHandler(async () => ({ kind: 'auto', decision: 'accept' }));

      const response = await connection.serverRequest(1, 'item/commandExecution/requestApproval', {
        threadId: 'thread-A',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root/task-a',
      });

      expect(response).toEqual({ decision: 'accept' });
    });

    it('askを返せば従来どおり承認カードを出して人を待つ', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;
      task.setApprovalHandler(async () => ({ kind: 'ask' }));
      task.open({ preserveFocus: true });

      let resolved = false;
      void connection
        .serverRequest(1, 'item/commandExecution/requestApproval', {
          threadId: 'thread-A',
          itemId: 'i1',
          command: 'ls',
          cwd: '/workspace/root/task-a',
        })
        .then(() => {
          resolved = true;
        });
      await tick();

      // askのときは人の決定が無い限り応答しない（承認カードが出た状態のまま）
      expect(resolved).toBe(false);
      const panel = __mock.lastCreatedPanel();
      await flushStatePosts();
      const messages = stateMessagesOf(panel);
      const last = messages[messages.length - 1];
      expect(last?.state.approvals.length).toBe(1);
    });
  });

  describe('interrupt()はループを止めない', () => {
    it('タスクのinterrupt()を呼んでもループは走り続ける', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;

      const finished = vi.fn();
      task.onFinished(finished);
      task.runLoop({
        initialPrompt: '',
        continuePrompt: '次へ',
        maxIterations: 20,
        condition: '',
      });

      await task.interrupt();

      // 画面の「中断」ボタン（loop.noteUserAction）と違い、タスクのinterrupt()は
      // ターンだけ止めてループ自体は止めない（design.md §16.8）
      expect(finished).not.toHaveBeenCalled();
    });
  });

  describe('入力欄アイコン列の設定配線（agent.chat.composerButtons、issue #296）', () => {
    /**
     * ボタンidが「…」メニュー（`#composerOverflowMenu`）の中にあるか、表
     * （`#composerIconRow`直下）にあるかを、`<div id="composerOverflowMenu"`の
     * 開始タグより後に現れるかどうかで判別する（chatView.test.tsの同名ヘルパーと同じ判定）。
     */
    function isInOverflowMenu(html: string, id: string): boolean {
      const menuOpenIndex = html.indexOf('<div id="composerOverflowMenu"');
      const buttonIndex = html.indexOf(`id="${id}"`);
      if (menuOpenIndex < 0 || buttonIndex < 0) {
        throw new Error(`composerOverflowMenu または button#${id} が見つからない`);
      }
      return buttonIndex > menuOpenIndex;
    }

    it('設定を読んでいなければCodex側の実描画でも既定7つが表に残り、インポートを含む残りはメニューへ畳まれる', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew();
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-composer-buttons'));
      await p;

      const html = __mock.lastCreatedPanel()?.webview.html ?? '';
      for (const id of [
        'attach',
        'loopToggle',
        'compact',
        'recap',
        'planToggle',
        'handoffToNewSession',
        'secondOpinion',
      ]) {
        expect(isInOverflowMenu(html, id), `${id} は表にあるはず`).toBe(false);
      }
      for (const id of [
        'claudeImport',
        'fastToggle',
        'review',
        'exportTranscript',
        'workflowMenu',
        'teamWorkflow',
        'workflowView',
        'missionControl',
        'openProgress',
      ]) {
        expect(isInOverflowMenu(html, id), `${id} は「…」メニューにあるはず`).toBe(true);
      }
    });

    it('agent.chat.composerButtonsをreview/workflowMenuに絞るとCodex側の実描画にも反映される', async () => {
      __mock.setConfig('agent', { 'chat.composerButtons': ['review', 'workflowMenu'] });
      const { manager, connection } = createManager();
      const p = manager.openNew();
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-composer-buttons-2'));
      await p;

      const html = __mock.lastCreatedPanel()?.webview.html ?? '';
      expect(isInOverflowMenu(html, 'review'), 'review は表にあるはず').toBe(false);
      expect(isInOverflowMenu(html, 'workflowMenu'), 'workflowMenu は表にあるはず').toBe(false);
      expect(isInOverflowMenu(html, 'attach'), 'attach は「…」メニューにあるはず').toBe(true);
      expect(isInOverflowMenu(html, 'claudeImport'), 'claudeImport は「…」メニューにあるはず').toBe(
        true,
      );
    });

    it('未知のIDを含む設定は既定へ丸められ、Codex側のロガーへ警告が出る', async () => {
      __mock.setConfig('agent', { 'chat.composerButtons': ['attach', 'nope'] });
      const warnSpy = vi.spyOn(fakeLogger, 'warn');
      const { manager, connection } = createManager();
      const p = manager.openNew();
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-composer-buttons-3'));
      await p;

      const html = __mock.lastCreatedPanel()?.webview.html ?? '';
      for (const id of ['attach', 'loopToggle', 'compact', 'recap']) {
        expect(isInOverflowMenu(html, id), `${id} は表にあるはず`).toBe(false);
      }
      expect(isInOverflowMenu(html, 'claudeImport'), 'claudeImport は「…」メニューにあるはず').toBe(
        true,
      );
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('nope'));

      warnSpy.mockRestore();
    });
  });

  describe('既存機能の回帰', () => {
    it('新しい会話（openNew）は引数無しでも従来通り動く', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew();
      await tick();
      expect(connection.requests.some((r) => r.method === 'thread/start')).toBe(true);
      connection.resolveFirst('thread/start', threadStartResult('thread-x'));
      await p;
      expect(manager.isOpen('thread-x')).toBe(true);
    });

    it(
      'インポートボタン（claudeImport）を押すと、会話へは何も送らずrevealImportSectionだけを' +
        '呼ぶ（issue #227、設定パネルを表示してセクションを開く経路はrevealImportSection側の責務）',
      async () => {
        let revealCalls = 0;
        const { manager, connection } = createManager({
          revealImportSection: () => {
            revealCalls += 1;
          },
        });
        const p = manager.openNew();
        await tick();
        connection.resolveFirst('thread/start', threadStartResult('thread-import'));
        await p;

        const panel = __mock.lastCreatedPanel();
        panel?.webview.simulateMessage({ type: 'claudeImport' });
        await tick();

        expect(revealCalls).toBe(1);
        // 会話への発言（turn/start）は起きない。Claude Code側の`/import`プレビュー送信とは
        // 違い、押しても何も会話へ送らないのが仕様（`ChatShellOptions.showImport`のJSDoc参照）
        expect(connection.requests.some((r) => r.method === 'turn/start')).toBe(false);
      },
    );

    it('履歴から開く（openThread）は既に開いていればreveal、無ければ作って resume する', async () => {
      const { manager, connection } = createManager();
      const p = manager.openThread('thread-y', '既存スレッド', '/workspace/root');
      await tick();
      connection.resolveFirst('thread/resume', threadStartResult('thread-y'));
      await p;
      expect(connection.requests.some((r) => r.method === 'thread/resume')).toBe(true);
      expect(manager.isOpen('thread-y')).toBe(true);

      const panelCountBefore = __mock.createdPanels.length;
      await manager.openThread('thread-y', '既存スレッド', '/workspace/root');
      // 既に開いているので新しいパネルを作らない
      expect(__mock.createdPanels.length).toBe(panelCountBefore);
    });

    it('ループ開始のwebviewメッセージでLoopControllerが走る', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew();
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-loop'));
      await p;

      const panel = __mock.lastCreatedPanel();
      panel?.webview.simulateMessage({
        type: 'loop/start',
        plan: { initialPrompt: '', continuePrompt: '次へ', maxIterations: 3, condition: '' },
      });

      expect(connection.requests.some((r) => r.method === 'turn/start')).toBe(true);
    });

    it('承認カードの決定（approve）が保留中の要求を解決する', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew();
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-approve'));
      await p;

      const responsePromise = connection.serverRequest(5, 'item/commandExecution/requestApproval', {
        threadId: 'thread-approve',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root',
      });

      const panel = __mock.lastCreatedPanel();
      panel?.webview.simulateMessage({ type: 'approve', requestId: 5, decision: 'accept' });

      await expect(responsePromise).resolves.toEqual({ decision: 'accept' });
    });

    describe('タブ名の自動付け直し（Issue #1426）', () => {
      function fakeAutoName(text: string): SessionAutoNameHost & { prompts: string[] } {
        const prompts: string[] = [];
        return {
          prompts,
          marks: new ManuallyNamedSessionStore(fakeMemento()),
          run: (_deps, prompt) => {
            prompts.push(prompt);
            return Promise.resolve({ ok: true, text });
          },
        };
      }

      const openWithFirstTurn = async (autoName: SessionAutoNameHost) => {
        const { manager, connection } = createManager({ autoName });
        const p = manager.openNew();
        await tick();
        connection.resolveFirst('thread/start', threadStartResult('thread-auto'));
        await p;
        connection.notify('item/completed', {
          threadId: 'thread-auto',
          turnId: 'turn-1',
          item: {
            type: 'userMessage',
            id: 'u1',
            content: [{ type: 'text', text: 'Issue #1426 のタブ名を実装して' }],
          },
        });
        connection.notify('item/completed', {
          threadId: 'thread-auto',
          turnId: 'turn-1',
          item: { id: 'a1', type: 'agentMessage', text: '実装します' },
        });
        return { manager, connection };
      };

      const nameRequests = (connection: FakeAppServerConnection) =>
        connection.requests
          .filter((r) => r.method === 'thread/name/set')
          .map((r) => (r.params as { name?: string } | undefined)?.name);

      it('最初のターンが終わると要約した名前をthreadへ保存する', async () => {
        const autoName = fakeAutoName(
          '{"issue": 1426, "mr": null, "pr": 7, "slug": "タブ名の自動付け直し"}',
        );
        const { connection } = await openWithFirstTurn(autoName);
        connection.notify('turn/completed', {
          threadId: 'thread-auto',
          turn: { id: 'turn-1', status: 'completed' },
        });

        // PR#7 は材料に無いので捨てる
        await vi.waitFor(() => {
          expect(nameRequests(connection)).toEqual(['#1426 タブ名の自動付け直し']);
        });
        expect(autoName.prompts[0]).toContain('Issue #1426 のタブ名を実装して');
      });

      it('手で名前を変えたセッションは付け直さない', async () => {
        const autoName = fakeAutoName('{"issue": 1426, "slug": "自動の名前"}');
        const { manager, connection } = await openWithFirstTurn(autoName);
        __mock.showInputBoxAnswer = '手で付けた名前';
        const renamePromise = manager.renameActive();
        await tick();
        connection.resolveFirst('thread/name/set', {});
        await renamePromise;
        expect(autoName.marks.has('codex:thread-auto')).toBe(true);

        connection.notify('turn/completed', {
          threadId: 'thread-auto',
          turn: { id: 'turn-1', status: 'completed' },
        });
        await tick();
        expect(autoName.prompts).toHaveLength(0);
        expect(nameRequests(connection)).toEqual(['手で付けた名前']);
      });
    });

    it('名前変更（renameActive）は選択中の画面へ反映する', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew();
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-rename'));
      await p;

      __mock.showInputBoxAnswer = 'あたらしい名前';
      const renamePromise = manager.renameActive();
      await tick();
      connection.resolveFirst('thread/name/set', {});
      await renamePromise;

      const renameRequest = connection.requests.find((r) => r.method === 'thread/name/set');
      expect(renameRequest).toBeDefined();
      expect((renameRequest?.params as { name?: string } | undefined)?.name).toBe('あたらしい名前');
    });

    it('背面で開いたタスクのタブは名前変更の対象（active）を奪わない（レビュー指摘: critical 2）', async () => {
      const { manager, connection } = createManager();

      // 人が自分のチャットを前面で開く
      const humanChat = manager.openNew();
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-human'));
      await humanChat;

      // タスクは必ずpreserveFocus: trueで背面に開く（design.md §16.10の2）
      const taskPromise = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-task'));
      const task = await taskPromise;
      task.open({ preserveFocus: true });

      // 背面で開いただけなので、人のチャットが選択中のまま
      __mock.showInputBoxAnswer = 'タスクの名前になってはいけない';
      const renamePromise = manager.renameActive();
      await tick();
      connection.resolveFirst('thread/name/set', {});
      await renamePromise;

      const renameRequest = connection.requests.find((r) => r.method === 'thread/name/set');
      expect((renameRequest?.params as { threadId?: string } | undefined)?.threadId).toBe(
        'thread-human',
      );
    });
  });

  describe('エディタの選択範囲の送り先（getActiveComposerTarget、issue #292）', () => {
    it('開いているタブが無ければundefined', () => {
      const { manager } = createManager();
      expect(manager.getActiveComposerTarget()).toBeUndefined();
    });

    it('選択中の画面の入力欄へテキストを挿し込み、そのタブを表に出す', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew();
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-insert'));
      await p;

      const target = manager.getActiveComposerTarget();
      expect(target).toBeDefined();

      const panel = __mock.lastCreatedPanel();
      const revealCountBefore = panel?.revealCount ?? 0;
      panel?.webview.simulateMessage({ type: 'ready' });

      target?.insert('src/foo.ts:1-1\nconst x = 1;');

      expect(panel?.webview.sent).toContainEqual({
        type: 'insertComposerText',
        text: 'src/foo.ts:1-1\nconst x = 1;',
      });
      expect(panel?.revealCount).toBe(revealCountBefore + 1);
      expect(panel?.active).toBe(true);
    });

    it('activeSequenceは後からアクティブになったタブの方が大きい（Claude Code側との横断比較に使う）', async () => {
      const { manager, connection } = createManager();
      const p1 = manager.openNew();
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-1'));
      await p1;
      const first = manager.getActiveComposerTarget();

      const p2 = manager.openNew();
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-2'));
      await p2;
      const second = manager.getActiveComposerTarget();

      expect(first).toBeDefined();
      expect(second).toBeDefined();
      expect(second?.activeSequence).toBeGreaterThan(first?.activeSequence as number);
    });
  });

  it('診断の下書きは検索開始時のタブが再表示されたときに追記する', async () => {
    const { manager, connection } = createManager();
    const first = manager.openNew('/workspace/root');
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-diagnostic'));
    await first;
    const originalPanel = __mock.lastCreatedPanel();
    originalPanel?.webview.simulateMessage({ type: 'ready' });

    const insert = manager.getActiveComposerDraftTarget('/workspace/root');
    originalPanel?.simulateVisibilityChange(false);
    const second = manager.openNew('/workspace/root');
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-later'));
    await second;
    const laterPanel = __mock.lastCreatedPanel();
    const draft = { type: 'insertComposerText', text: '診断と定義先' };

    expect(insert?.insert(draft.text)).toBe(true);
    expect(originalPanel?.visible).toBe(false);
    expect(originalPanel?.webview.sent).not.toContainEqual(draft);
    expect(laterPanel?.webview.sent).not.toContainEqual(draft);

    originalPanel?.simulateVisibilityChange(true);
    expect(originalPanel?.webview.sent).not.toContainEqual(draft);
    originalPanel?.webview.simulateMessage({ type: 'ready' });
    expect(originalPanel?.webview.sent).toContainEqual(draft);
  });

  it('背面のCodex応答を復元し、送信後の空の下書きから送信を繰り返さない', async () => {
    const { manager, connection } = createManager();
    const opening = manager.openNew();
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-reveal'));
    await opening;
    const panel = __mock.lastCreatedPanel()!;
    expect(stateMessagesOf(panel)).toHaveLength(0);
    panel.webview.simulateMessage({ type: 'ready' });
    panel.webview.simulateMessage({ type: 'saveComposerDraft', text: '送信する内容' });
    panel.webview.simulateMessage({ type: 'saveComposerDraft', text: '' });
    panel.webview.simulateMessage({ type: 'send', text: '送信する内容' });
    await tick();
    connection.resolveFirst('turn/start', {});
    panel.simulateVisibilityChange(false);
    const before = panel.webview.sent.length;
    connection.notify('item/agentMessage/delta', {
      threadId: 'thread-reveal',
      itemId: 'background-message',
      delta: '背面の応答',
    });
    await tick();

    panel.simulateVisibilityChange(true);
    expect(stateMessagesOf(panel).filter((message) => message.items?.mode === 'full')).toHaveLength(
      1,
    );
    expect(panel.webview.sent.slice(before)).not.toContainEqual(
      expect.objectContaining({ type: 'state' }),
    );
    panel.webview.simulateMessage({ type: 'ready' });
    expect(stateMessagesOf(panel).filter((message) => message.items?.mode === 'full')).toHaveLength(
      2,
    );
    expect(panel.webview.sent.slice(before)).toContainEqual(
      expect.objectContaining({
        type: 'state',
        items: expect.objectContaining({
          mode: 'full',
          items: expect.arrayContaining([
            expect.objectContaining({ id: 'background-message', text: '背面の応答' }),
          ]),
        }),
      }),
    );
    expect(panel.webview.sent.slice(before, before + 2)).toMatchObject([
      { type: 'skillConfirmBeforeSend', enabled: false },
      { type: 'restoreChatView', draft: '' },
    ]);
    expect(connection.requests.filter((request) => request.method === 'turn/start')).toHaveLength(
      1,
    );
    connection.notify('item/agentMessage/delta', {
      threadId: 'thread-reveal',
      itemId: 'background-message',
      delta: 'の続き',
    });
    await flushStatePosts();
    expect(stateMessagesOf(panel).at(-1)?.items).toMatchObject({
      mode: 'delta',
      items: [expect.objectContaining({ text: '背面の応答の続き' })],
    });
  });

  it('背面で更新された相談先と承認待ちを再表示時に正しい順で送る', async () => {
    const { manager, connection } = createManager();
    const opening = manager.openNew();
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-advisor'));
    await opening;
    const panel = __mock.lastCreatedPanel()!;
    panel.webview.simulateMessage({ type: 'ready' });
    panel.simulateVisibilityChange(false);
    const viewManager = manager as unknown as {
      panels: Map<string, unknown>;
      postSecondOpinionView: (entry: unknown, message: unknown) => void;
    };
    const entry = viewManager.panels.get('thread-advisor');
    viewManager.postSecondOpinionView(entry, {
      type: 'secondOpinionAdvisor',
      itemId: 'advisor-answer',
      canUpdateMaterial: true,
    });
    viewManager.postSecondOpinionView(entry, { type: 'secondOpinionHandoff', hasDraft: true });
    viewManager.postSecondOpinionView(entry, { type: 'secondOpinionRunning', running: false });
    const before = panel.webview.sent.length;
    panel.simulateVisibilityChange(true);
    panel.webview.simulateMessage({ type: 'ready' });

    expect(panel.webview.sent.slice(before, before + 5)).toEqual([
      { type: 'skillConfirmBeforeSend', enabled: false },
      expect.objectContaining({ type: 'restoreChatView' }),
      { type: 'secondOpinionAdvisor', itemId: 'advisor-answer', canUpdateMaterial: true },
      { type: 'secondOpinionHandoff', hasDraft: true },
      { type: 'secondOpinionRunning', running: false },
    ]);
    expect(connection.requests.some((request) => request.method === 'turn/start')).toBe(false);
  });

  describe('Mission Controlで選んだセッションへの操作（Issue #2160）', () => {
    const openTwo = async () => {
      const env = createManager();
      const a = env.manager.openNew('/workspace/a');
      await tick();
      env.connection.resolveFirst('thread/start', threadStartResult('thread-a'));
      await a;
      const panelA = __mock.lastCreatedPanel();
      const b = env.manager.openNew('/workspace/b');
      await tick();
      env.connection.resolveFirst('thread/start', threadStartResult('thread-b'));
      await b;
      return { ...env, panelA, panelB: __mock.lastCreatedPanel() };
    };

    it('名前の変更・クリア・分岐は最後にアクティブなチャットではなく指定したセッションに効く', async () => {
      const { manager, connection, panelA, panelB } = await openTwo();

      const renamed = manager.controlSessionAsync('thread-a', { kind: 'rename', name: 'A名' });
      await tick();
      connection.resolveFirst('thread/name/set', {});
      expect(await renamed).toEqual({ ok: true });
      expect(connection.requests.find((r) => r.method === 'thread/name/set')?.params).toEqual(
        expect.objectContaining({ threadId: 'thread-a', name: 'A名' }),
      );

      const forked = manager.controlSessionAsync('thread-a', { kind: 'fork' });
      await tick();
      expect(connection.requests.find((r) => r.method === 'thread/fork')?.params).toEqual({
        threadId: 'thread-a',
      });
      connection.resolveFirst('thread/fork', threadStartResult('thread-a-fork'));
      await tick(40);
      connection.resolveFirst('thread/resume', { thread: { id: 'thread-a-fork', turns: [] } });
      expect(await forked).toEqual({ ok: true });

      const cleared = manager.controlSessionAsync('thread-a', { kind: 'clear' });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-a2'));
      expect(await cleared).toEqual({ ok: true });
      expect(panelA?.disposed).toBe(true);
      expect(panelB?.disposed).toBe(false);
      expect(manager.isOpen('thread-b')).toBe(true);
      // 消した会話のidへの操作は断る
      expect((await manager.controlSessionAsync('thread-a', { kind: 'clear' })).ok).toBe(false);
    });

    it('コマンドパレットのクリアは従来どおり最後にアクティブなチャットに効く', async () => {
      const { manager, connection, panelA, panelB } = await openTwo();
      const cleared = manager.clearActive();
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-b2'));
      await cleared;
      expect(panelB?.disposed).toBe(true);
      expect(panelA?.disposed).toBe(false);
    });

    it('Codexのセッションは巻き戻しを断る', async () => {
      const { manager } = await openTwo();
      const result = await manager.controlSessionAsync('thread-a', {
        kind: 'rewindPreview',
        messageId: 'u-1',
      });
      expect(result.ok).toBe(false);
    });
  });

  describe('会話のクリア（TUIの /clear 相当）', () => {
    it('いまの会話を閉じて、同じ作業フォルダで新しい会話を開き直す', async () => {
      const { manager, connection } = createManager();
      const opened = manager.openNew('/workspace/root/sub');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-old'));
      await opened;
      const oldPanel = __mock.lastCreatedPanel();

      const cleared = manager.clearActive();
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-new'));
      await cleared;

      expect(manager.isOpen('thread-old')).toBe(false);
      expect(manager.isOpen('thread-new')).toBe(true);
      expect(oldPanel?.disposed).toBe(true);
      // 作業フォルダは引き継ぐ（ワークスペース直下へ戻さない）
      const starts = connection.requests.filter((r) => r.method === 'thread/start');
      expect((starts[starts.length - 1]?.params as { cwd?: string } | undefined)?.cwd).toBe(
        '/workspace/root/sub',
      );
    });

    it('応答の途中は確認を出し、キャンセルすれば会話を残す', async () => {
      const { manager, connection } = createManager();
      const opened = manager.openNew();
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-busy'));
      await opened;

      // 送信は `turn/start` の応答待ちで解決しないため、待たずに進めてbusyだけ作る
      void manager.simulateWebviewMessage('thread-busy', { type: 'send', text: 'こんにちは' });
      await tick();

      __mock.showWarningMessageAnswer = undefined;
      await manager.clearActive();

      expect(__mock.messages.warnings).toHaveLength(1);
      expect(manager.isOpen('thread-busy')).toBe(true);
      expect(connection.requests.filter((r) => r.method === 'thread/start')).toHaveLength(1);
    });

    it('アクティブな画面が無ければ案内を出すだけで何もしない', async () => {
      const { manager, connection } = createManager();

      await manager.clearActive();

      expect(__mock.messages.infos).toHaveLength(1);
      expect(connection.requests.filter((r) => r.method === 'thread/start')).toHaveLength(0);
    });
  });

  describe('タスク管理下スレッドの汎用復元除外（design.md §16.10の7）', () => {
    it('isTaskManagedThreadがtrueを返すスレッドはrestorePanelの対象から外れる', async () => {
      const { manager } = createManager({ isTaskManagedThread: (id) => id === 'thread-task' });
      const panel = fakeWindow.createWebviewPanel('codex.chat', 'x', ViewColumn.Active, {});

      await manager.restorePanel(panel, { threadId: 'thread-task' });

      // オーケストレータ側が正しいcwdで開き直すため、汎用復元はここで手を引く
      expect(panel.disposed).toBe(true);
      expect(manager.isOpen('thread-task')).toBe(false);
    });

    it('タスク管理下でないスレッドも明示ロードまで復元しない', async () => {
      const { manager, connection } = createManager({ isTaskManagedThread: () => false });
      const panel = fakeWindow.createWebviewPanel('codex.chat', 'x', ViewColumn.Active, {});

      await manager.restorePanel(panel, { threadId: 'thread-normal' });

      expect(panel.disposed).toBe(false);
      expect(manager.isOpen('thread-normal')).toBe(true);
      expect(connection.requests.find((r) => r.method === 'thread/resume')).toBeUndefined();
    });
  });

  describe('復元した会話の作業ディレクトリ（Issue #2869）', () => {
    type Internals = {
      dispatchMessage(entry: unknown, message: unknown): void;
      panels: Map<string, { cwd: string | undefined }>;
    };
    const restore = async (getSessions: SessionStore['getSessions']) => {
      const { manager, connection } = createManager({ store: fakeSessionStore({ getSessions }) });
      const panel = fakeWindow.createWebviewPanel('codex.chat', 'x', ViewColumn.Active, {});
      await manager.restorePanel(panel, { threadId: 'thread-r' });
      const internals = manager as unknown as Internals;
      return { connection, internals, entry: internals.panels.get('thread-r')! };
    };

    it('ウィンドウのフォルダではなく、会話の記録にあるフォルダで再開する', async () => {
      const { connection, internals, entry } = await restore(async (ids) =>
        ids.map((id) => ({
          id,
          provider: 'codex',
          threadName: undefined,
          updatedAt: '2026-12-26T00:00:00.000Z',
          cwd: '/other/repo',
          archived: false,
        })),
      );
      expect(entry.cwd).toBe('/other/repo');

      internals.dispatchMessage(entry, { type: 'resume' });
      await tick(30);
      const resume = connection.requests.find((r) => r.method === 'thread/resume');
      expect(resume?.params).toMatchObject({ threadId: 'thread-r', cwd: '/other/repo' });
    });

    it.each([
      ['見つからない', async () => []],
      [
        '読めない',
        async () => {
          throw new Error('EACCES');
        },
      ],
    ])('記録が%sときは別のフォルダを渡さず、再開の応答の値を採る', async (_, getSessions) => {
      const { connection, internals, entry } = await restore(getSessions);
      expect(entry.cwd).toBeUndefined();

      internals.dispatchMessage(entry, { type: 'resume' });
      await tick(30);
      const resume = connection.requests.find((r) => r.method === 'thread/resume');
      expect(resume?.params).not.toHaveProperty('cwd');
      connection.resolveFirst('thread/resume', {
        thread: { id: 'thread-r', turns: [] },
        cwd: '/original/repo',
      });
      await tick(30);
      expect(entry.cwd).toBe('/original/repo');
    });
  });

  describe('ターン結果の確定（issue #939）', () => {
    /**
     * 実機のCodex（CLI 0.148.0）が1ターンで送る通知を、届く順に流す。
     * `thread/status/changed`（idle）が `turn/completed` より先に来るところが要点。
     */
    const openTask = async (activities: ChatActivity[]) => {
      const { manager, connection } = createManager({ onActivity: (a) => activities.push(a) });
      const started = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await started;
      return connection;
    };

    const runUntilIdle = (connection: FakeAppServerConnection): void => {
      connection.notify('thread/status/changed', {
        threadId: 'thread-A',
        status: { type: 'active' },
      });
      connection.notify('turn/started', { threadId: 'thread-A', turn: { id: 'turn-1' } });
      connection.notify('item/completed', {
        threadId: 'thread-A',
        turnId: 'turn-1',
        item: { id: 'i1', type: 'agentMessage', text: '直しました' },
      });
      connection.notify('thread/status/changed', {
        threadId: 'thread-A',
        status: { type: 'idle' },
      });
    };

    it('threadがidleになっただけでは作業記録へ成果を残さない', async () => {
      const activities: ChatActivity[] = [];
      const connection = await openTask(activities);
      runUntilIdle(connection);
      await tick();
      // この時点の`turnResultText`は`turn/started`が空に戻したままで、
      // 残せば必ず中身の無い成果行になる
      expect(activities.filter((a) => a.kind === 'result')).toHaveLength(0);
    });

    it('turn/completed が届いた時点で、応答本文を1回だけ残す', async () => {
      const activities: ChatActivity[] = [];
      const connection = await openTask(activities);
      runUntilIdle(connection);
      connection.notify('turn/completed', { threadId: 'thread-A' });
      await tick();
      const results = activities.filter((a) => a.kind === 'result');
      expect(results).toHaveLength(1);
      expect(results[0]?.text).toBe('直しました');
    });

    it('確定した後の状態変化では、同じターンの成果を積み直さない', async () => {
      const activities: ChatActivity[] = [];
      const connection = await openTask(activities);
      runUntilIdle(connection);
      connection.notify('turn/completed', { threadId: 'thread-A' });
      connection.notify('thread/status/changed', {
        threadId: 'thread-A',
        status: { type: 'idle' },
      });
      await tick();
      expect(activities.filter((a) => a.kind === 'result')).toHaveLength(1);
    });
  });

  describe('setPromptTransform（design.md §16.4 / §16.12）', () => {
    it('実際の送信は展開後、作業記録には展開前の文面を残す', async () => {
      const activities: ChatActivity[] = [];
      const { manager, connection } = createManager({ onActivity: (a) => activities.push(a) });
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;

      task.setPromptTransform((text) => text.replace('{{T1.result}}', '前タスクの応答テキスト'));
      task.runLoop({
        initialPrompt: '前タスクの結果: {{T1.result}}',
        continuePrompt: '続けて',
        maxIterations: 3,
        condition: '',
      });
      await tick();
      connection.resolveFirst('turn/start', {});
      await tick();

      // 実際にapp-serverへ送った内容は展開済み
      const turnStart = connection.requests.find((r) => r.method === 'turn/start');
      const input = (turnStart?.params as { input?: Array<{ text?: string }> } | undefined)?.input;
      expect(input?.[0]?.text).toBe('前タスクの結果: 前タスクの応答テキスト');

      // 作業記録には展開前の文面（{{T1.result}}のまま）が残る
      const promptActivity = activities.find((a) => a.kind === 'prompt');
      expect(promptActivity?.text).toBe('前タスクの結果: {{T1.result}}');
    });

    it('promptTransformを設定しなければ従来通り同じ文字列を送信・記録する', async () => {
      const activities: ChatActivity[] = [];
      const { manager, connection } = createManager({ onActivity: (a) => activities.push(a) });
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;

      task.runLoop({
        initialPrompt: '素の指示',
        continuePrompt: '続けて',
        maxIterations: 3,
        condition: '',
      });
      await tick();
      connection.resolveFirst('turn/start', {});
      await tick();

      const turnStart = connection.requests.find((r) => r.method === 'turn/start');
      const input = (turnStart?.params as { input?: Array<{ text?: string }> } | undefined)?.input;
      expect(input?.[0]?.text).toBe('素の指示');
      expect(activities.find((a) => a.kind === 'prompt')?.text).toBe('素の指示');
    });
  });

  describe('skillを提示させないセッション（design.md §14.105、Issue #1061）', () => {
    it('disableSkillsを渡すとthread/startのconfigへskills.include_instructions=falseが載る', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        disableSkills: true,
      });
      await tick();

      const threadStart = connection.requests.find((r) => r.method === 'thread/start');
      const params = threadStart?.params as {
        config?: { skills?: { include_instructions?: boolean } };
      };
      expect(params.config?.skills).toEqual({ include_instructions: false });

      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await p;
    });

    it('researchOnlyの会話は読み取り専用・承認なしで始め、Web検索を使わせる（Issue #2622）', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: { ...EMPTY_TASK_CONFIG, approvalMode: 'on-request' },
        sandbox: 'danger-full-access',
        disableSkills: true,
        disableMcpServers: true,
        researchOnly: true,
      });
      await tick();

      // 作業フォルダーの設定で足されたMCPサーバも、名前を挙げて止める
      const configRead = connection.requests.find((r) => r.method === 'config/read');
      expect(configRead?.params).toEqual({ cwd: '/workspace/root/task-a' });
      connection.resolveFirst('config/read', {
        config: { mcp_servers: { remote: { url: 'https://example.com/mcp' } } },
      });
      await tick();

      const params = connection.requests.find((r) => r.method === 'thread/start')?.params;
      expect(params).toMatchObject({
        approvalPolicy: 'never',
        sandbox: 'read-only',
        config: {
          web_search: 'cached',
          'mcp_servers.remote': { enabled: false, url: 'https://example.com/mcp' },
          skills: { include_instructions: false },
          features: { plugins: false },
        },
      });

      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await p;
    });

    it('MCPの指定と同居する（どちらかが消えない）', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        mcp: { url: 'http://127.0.0.1:12345/mcp/abc' },
        disableSkills: true,
      });
      await tick();

      const threadStart = connection.requests.find((r) => r.method === 'thread/start');
      const params = threadStart?.params as {
        config?: {
          'mcp_servers.task-messaging'?: unknown;
          skills?: { include_instructions?: boolean };
        };
      };
      expect(params.config?.['mcp_servers.task-messaging']).toBeDefined();
      expect(params.config?.skills).toEqual({ include_instructions: false });

      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await p;
    });

    it('指定しなければskillの指定は載らない（後方互換）', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();

      const threadStart = connection.requests.find((r) => r.method === 'thread/start');
      const params = threadStart?.params as { config?: Record<string, unknown> };
      expect(params.config).toBeUndefined();

      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await p;
    });
  });

  describe('タスク間メッセージングのMCP設定・可視性確認（design.md §16.21、Issue #123）', () => {
    it('input.mcpを渡すとthread/startのconfig.mcp_serversへ差し込まれる（実測: streamable_http）', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        mcp: { url: 'http://127.0.0.1:12345/mcp/abc' },
      });
      await tick();

      const threadStart = connection.requests.find((r) => r.method === 'thread/start');
      const params = threadStart?.params as { config?: Record<string, unknown> };
      expect(params.config?.['mcp_servers.task-messaging']).toEqual({
        url: 'http://127.0.0.1:12345/mcp/abc',
        type: 'streamable_http',
      });

      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await p;
    });

    it('input.mcpを渡さなければthread/startにconfigを含めない（後方互換）', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();

      const threadStart = connection.requests.find((r) => r.method === 'thread/start');
      expect((threadStart?.params as Record<string, unknown>)['config']).toBeUndefined();

      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await p;
    });

    it(
      'mcpServer/startupStatus/updated(ready)が届くとcheckMessagingToolVisible()はtrueで解決する' +
        '（design.md「確認はthread/startの後に行う」）',
      async () => {
        const { manager, connection } = createManager();
        const p = manager.openTaskSession({
          cwd: '/workspace/root/task-a',
          config: EMPTY_TASK_CONFIG,
          sandbox: '',
          mcp: { url: 'http://127.0.0.1:12345/mcp/abc' },
        });
        await tick();
        connection.resolveFirst('thread/start', threadStartResult('thread-A'));
        const task = await p;

        const visiblePromise = task.checkMessagingToolVisible();
        connection.notify('mcpServer/startupStatus/updated', {
          threadId: 'thread-A',
          name: 'task-messaging',
          status: 'ready',
        });
        await expect(visiblePromise).resolves.toBe(true);
      },
    );

    it('mcpServer/startupStatus/updated(failed)が届くとcheckMessagingToolVisible()はfalseで解決する', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        mcp: { url: 'http://127.0.0.1:12345/mcp/abc' },
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;

      const visiblePromise = task.checkMessagingToolVisible();
      connection.notify('mcpServer/startupStatus/updated', {
        threadId: 'thread-A',
        name: 'task-messaging',
        status: 'failed',
      });
      await expect(visiblePromise).resolves.toBe(false);
    });

    it('別スレッド・別サーバ名の通知は無視する（誤配送しない）', async () => {
      const { manager, connection } = createManager();
      const p1 = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        mcp: { url: 'http://127.0.0.1:12345/mcp/a' },
      });
      const p2 = manager.openTaskSession({
        cwd: '/workspace/root/task-b',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        mcp: { url: 'http://127.0.0.1:12345/mcp/b' },
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      connection.resolveFirst('thread/start', threadStartResult('thread-B'));
      const taskA = await p1;
      await p2;

      const visiblePromise = taskA.checkMessagingToolVisible();
      // 別スレッド宛のready通知は無視する
      connection.notify('mcpServer/startupStatus/updated', {
        threadId: 'thread-B',
        name: 'task-messaging',
        status: 'ready',
      });
      // 同じスレッドでも別のサーバ名は無視する
      connection.notify('mcpServer/startupStatus/updated', {
        threadId: 'thread-A',
        name: 'other-server',
        status: 'ready',
      });
      // 本来の通知
      connection.notify('mcpServer/startupStatus/updated', {
        threadId: 'thread-A',
        name: 'task-messaging',
        status: 'ready',
      });
      await expect(visiblePromise).resolves.toBe(true);
    });

    it('input.mcpを渡していなければ確認そのものを行わず常にtrueを返す', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;

      await expect(task.checkMessagingToolVisible()).resolves.toBe(true);
    });
  });

  describe('pauseLoop/resumeLoop（design.md §16.21、Issue #123）', () => {
    it('pauseLoop()するとターンが終わっても継続指示を送らず、resumeLoop()で送る', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;

      task.runLoop({
        initialPrompt: '第1ターン',
        continuePrompt: '続けて',
        maxIterations: 5,
        condition: '',
      });
      await tick();
      connection.resolveFirst('turn/start', {});
      await tick();

      task.pauseLoop();
      connection.notify('turn/completed', { threadId: 'thread-A' });
      await tick();

      expect(connection.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);

      task.resumeLoop();
      await tick();
      expect(connection.requests.filter((r) => r.method === 'turn/start')).toHaveLength(2);
    });
  });

  /**
   * 会話の1行要約（issue #228、design.md §14.41）。
   *
   * Claude Code画面の`/recap`（issue #203、design.md §14.36）と違い、Codex側は要約専用の
   * 経路が無いため`RECAP_INSTRUCTION`を通常のターンとして送る。会話が空のときはCLI側に
   * 「Nothing to recap yet」相当の判定が無いため、`ChatSession.recap()`が拡張機能側で判定して
   * `turn/start`を送らずに一言だけ残す（`chatSessionRecap.test.ts`のセッション単体テストと
   * 対になる、`recap`メッセージの配線側の確認）。
   */
  describe('会話の1行要約（recapメッセージ、issue #228、design.md §14.41）', () => {
    it('会話が空の状態で押すとturn/startを送らず、一言だけ会話に残す', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await p;

      const panel = __mock.lastCreatedPanel();
      panel?.webview.simulateMessage({ type: 'ready' });
      panel?.webview.simulateMessage({ type: 'recap' });
      await tick();

      expect(connection.requests.some((r) => r.method === 'turn/start')).toBe(false);
      await flushStatePosts();
      const messages = stateMessagesOf(panel);
      const last = messages[messages.length - 1];
      expect(
        last?.state.items.some(
          (i) =>
            i.kind === 'settingsChanged' &&
            i.detail === 'まだ要約できる会話がありません。まず何か送ってから試してください',
        ),
      ).toBe(true);
    });

    it('会話がある状態で押すとRECAP_INSTRUCTIONを通常のターンとして送る', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await p;

      // 会話が1件以上ある状態を作る
      connection.notify('item/agentMessage/delta', {
        threadId: 'thread-A',
        itemId: 'msg-1',
        delta: 'これまでの会話',
      });

      const panel = __mock.lastCreatedPanel();
      panel?.webview.simulateMessage({ type: 'recap' });
      await tick();

      const turnStart = connection.requests.find((r) => r.method === 'turn/start');
      expect(turnStart).toBeDefined();
      expect(
        (turnStart?.params as { input?: Array<{ text?: string }> } | undefined)?.input,
      ).toEqual([{ type: 'text', text: RECAP_INSTRUCTION }]);
    });
  });

  describe('ワークフローの導線（issue #250）', () => {
    it('ワークフローボタンを押すとagent.workflows.menuを実行する', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await p;

      const panel = __mock.lastCreatedPanel();
      panel?.webview.simulateMessage({ type: 'workflowMenu' });
      await tick();

      expect(__mock.executedCommands).toContain('agent.workflows.menu');
    });

    it('三点メニューのチームモード開始からagent.workflows.teamを実行する', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await p;
      const panel = __mock.lastCreatedPanel();

      panel?.webview.simulateMessage({ type: 'teamWorkflow' });
      await tick();

      expect(__mock.executedCommands).toContain('agent.workflows.team');
    });

    it('三点メニューのワークフローViewからagent.workflows.viewを実行する', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await p;
      const panel = __mock.lastCreatedPanel();

      panel?.webview.simulateMessage({ type: 'workflowView' });
      await tick();

      expect(__mock.executedCommands).toContain('agent.workflows.view');
    });

    it('会話へは何も送らない（ターンを消費しない）', async () => {
      const { manager, connection } = createManager();
      const p = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await p;

      const panel = __mock.lastCreatedPanel();
      panel?.webview.simulateMessage({ type: 'workflowMenu' });
      await tick();

      expect(connection.requests.find((r) => r.method === 'turn/start')).toBeUndefined();
    });
  });

  it('前のセッションを帯へ送り、入口からその会話の年表を開く（Issue #2742）', async () => {
    const { manager, connection } = createManager();
    manager.setLineageOriginReader(async () => ({ kind: 'handoff', generation: 2 }));
    const opened = manager.openNew();
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-lineage'));
    await opened;
    await tick();

    const executed = vi.spyOn(fakeCommands, 'executeCommand');
    const panel = __mock.lastCreatedPanel();
    expect(panel?.webview.sent).toContainEqual({
      type: 'lineageOrigin',
      origin: { kind: 'handoff', generation: 2 },
    });
    panel?.webview.simulateMessage({ type: 'openLineage', focus: 'parent' });
    panel?.webview.simulateMessage({ type: 'openLineage', focus: 'elsewhere' });
    await tick();

    expect(executed.mock.calls.filter(([id]) => id === 'agent.missionControl.open')).toEqual([
      ['agent.missionControl.open', { ref: 'codex:thread-lineage', focus: 'parent' }],
    ]);
  });

  it('三点メニューのMission Controlからagent.missionControl.openを実行する', async () => {
    const { manager, connection } = createManager();
    const opened = manager.openNew();
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-session-kanban'));
    await opened;

    __mock.lastCreatedPanel()?.webview.simulateMessage({ type: 'missionControl' });
    await tick();

    expect(__mock.executedCommands).toContain('agent.missionControl.open');
  });

  describe('タブ名の状態表示（issue #286、design.md §14.55）', () => {
    it('実行中はタブ名の先頭に * が付く', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;
      task.open({ preserveFocus: true });

      connection.notify('turn/started', { turn: { id: 't1' } });

      expect(__mock.lastCreatedPanel()?.title).toBe('* Codex');
    });

    it('承認待ちはタブ名の先頭に ! が付く（実行中より優先）', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;
      task.open({ preserveFocus: true });
      connection.notify('turn/started', { turn: { id: 't1' } });

      void connection.serverRequest(1, 'item/commandExecution/requestApproval', {
        threadId: 'thread-A',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root/task-a',
      });
      await tick();

      expect(__mock.lastCreatedPanel()?.title).toBe('! Codex');
    });

    it('承認が解決すると印が外れる（実行中の印へ戻る）', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;
      task.open({ preserveFocus: true });
      connection.notify('turn/started', { turn: { id: 't1' } });
      void connection.serverRequest(1, 'item/commandExecution/requestApproval', {
        threadId: 'thread-A',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root/task-a',
      });
      await tick();
      expect(__mock.lastCreatedPanel()?.title).toBe('! Codex');

      task.decideApproval(1, 'accept');

      expect(__mock.lastCreatedPanel()?.title).toBe('* Codex');
    });
  });

  describe('承認待ち・ターン完了の通知（issue #286、design.md §14.55）', () => {
    beforeEach(() => {
      __mock.setConfig('agent', {});
    });

    async function openHiddenTaskPanel(): Promise<{
      task: Awaited<ReturnType<ChatViewManager['openTaskSession']>>;
      connection: FakeAppServerConnection;
    }> {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;
      task.open({ preserveFocus: true });
      // 既定では作られた直後のパネルは`visible: true`（唯一のタブなので前面にある）。
      // 「背面タブ」を模すため、明示的に見えない状態へ切り替える
      __mock.lastCreatedPanel()?.simulateVisibilityChange(false);
      return { task, connection };
    }

    it('非表示のタブで承認待ちになった直後に通知が1回出て、開くでタブを表示する', async () => {
      const { connection } = await openHiddenTaskPanel();

      void connection.serverRequest(1, 'item/commandExecution/requestApproval', {
        threadId: 'thread-A',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root/task-a',
      });
      await tick();

      expect(__mock.messages.infos).toHaveLength(1);
      expect(__mock.messages.infos[0]).toContain('コマンドの実行を許可しますか');

      // 既定（AUTO_CONFIRM）は通知の最初のボタン（「開く」）を選んだ扱いになる
      await tick();
      expect(__mock.lastCreatedPanel()?.revealCount).toBeGreaterThan(0);
    });

    it('タブが見えている間は通知を出さない', async () => {
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;
      task.open({ preserveFocus: true });
      // simulateVisibilityChangeを呼ばないため visible: true のまま

      void connection.serverRequest(1, 'item/commandExecution/requestApproval', {
        threadId: 'thread-A',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root/task-a',
      });
      await tick();

      expect(__mock.messages.infos).toHaveLength(0);
    });

    it('見えている間に来た承認要求は、あとでタブを背面へ回しても通知しない', async () => {
      // 判定は承認要求を受け取ったその瞬間の一度きり（design.md §14.55）。
      // `onDidChangeViewState` は通知判定を呼ばないという構造でこれを保証しているため、
      // 将来そこへ再判定を足すと黙って壊れる。その回帰を捕まえるためのテスト
      const { manager, connection } = createManager();
      const p = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      const task = await p;
      task.open({ preserveFocus: true });
      // visible: true のまま承認要求を受け取る

      void connection.serverRequest(1, 'item/commandExecution/requestApproval', {
        threadId: 'thread-A',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root/task-a',
      });
      await tick();
      expect(__mock.messages.infos).toHaveLength(0);

      // ここで背面へ回しても、既に判定済みの要求を蒸し返さない
      __mock.lastCreatedPanel()?.simulateVisibilityChange(false);
      await tick();

      expect(__mock.messages.infos).toHaveLength(0);
    });

    it('同じ承認要求では通知が重複しない（後続の状態更新でも1回のまま）', async () => {
      const { task, connection } = await openHiddenTaskPanel();

      const approvalPromise = connection.serverRequest(1, 'item/commandExecution/requestApproval', {
        threadId: 'thread-A',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root/task-a',
      });
      await tick();
      expect(__mock.messages.infos).toHaveLength(1);

      // 同じ承認要求が保留のまま、無関係な通知（別の項目開始）で状態更新が続いても
      // 通知は増えない
      connection.notify('item/started', {
        item: { id: 'i2', type: 'agentMessage', text: '' },
      });
      connection.notify('item/started', {
        item: { id: 'i3', type: 'agentMessage', text: '' },
      });
      expect(__mock.messages.infos).toHaveLength(1);

      task.decideApproval(1, 'accept');
      await approvalPromise;
    });

    it('設定 agent.notifications.approvalPending を false にすると承認待ちの通知を出さない', async () => {
      __mock.setConfig('agent', { 'notifications.approvalPending': false });
      const { connection } = await openHiddenTaskPanel();

      void connection.serverRequest(1, 'item/commandExecution/requestApproval', {
        threadId: 'thread-A',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root/task-a',
      });
      await tick();

      expect(__mock.messages.infos).toHaveLength(0);
    });

    it('ターン完了の通知は既定オフ（非表示タブでも出ない）', async () => {
      const { connection } = await openHiddenTaskPanel();

      connection.notify('turn/started', { turn: { id: 't1' } });
      connection.notify('turn/completed', { turn: { id: 't1' } });

      expect(__mock.messages.infos).toHaveLength(0);
    });

    async function finishHiddenTurn(status: 'completed' | 'interrupted') {
      const { manager, connection } = createManager();
      const unread = (manager.unreadNotifications = new UnreadNotifications('w'));
      const opened = manager.openNew('/workspace/root');
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('same'));
      await opened;
      const panel = __mock.lastCreatedPanel()!;
      panel.simulateVisibilityChange(false);
      connection.notify('turn/started', { threadId: 'same', turn: { id: 'turn' } });
      await flushStatePosts();
      connection.notify('item/completed', {
        threadId: 'same',
        turnId: 'turn',
        item: { id: 'reply', type: 'agentMessage', text: '応答' },
      });
      connection.notify('turn/completed', { threadId: 'same', turn: { id: 'turn', status } });
      connection.notify('thread/status/changed', { threadId: 'same', status: { type: 'idle' } });
      await flushStatePosts();
      return { manager, unread, panel };
    }

    it('F046 中断した応答へ移動しない', async () => {
      const { unread, panel } = await finishHiddenTurn('interrupted');
      const result = unread.openUnread('w');
      await tick();
      expect(panel.revealCount).toBe(0);
      expect(await result).toBeUndefined();
    });

    it('F046 通知先のタブを表示しても応答行の確認が届くまでは既読にしない', async () => {
      const { manager, unread, panel } = await finishHiddenTurn('completed');
      const result = unread.openUnread('w');
      await tick();
      panel.simulateVisibilityChange(true);
      expect(panel.webview.sent).toContainEqual({
        type: 'showUnread',
        requestId: 1,
        row: { kind: 'item', id: 'reply' },
      });
      expect(manager.managedSessions()[0]?.replyUnread).toBe(true);
      panel.webview.simulateMessage({ type: 'unreadShown', requestId: 1 });
      expect(await result).toMatchObject({
        opened: true,
        target: { provider: 'codex', sessionId: 'same' },
      });
      expect(manager.managedSessions()[0]?.replyUnread).toBe(false);
    });

    it('設定 agent.notifications.turnComplete を true にすると非表示タブでターン完了の通知が出る', async () => {
      __mock.setConfig('agent', { 'notifications.turnComplete': true });
      const { connection } = await openHiddenTaskPanel();

      connection.notify('turn/started', { turn: { id: 't1' } });
      connection.notify('turn/completed', { turn: { id: 't1' } });

      expect(__mock.messages.infos).toHaveLength(1);
      expect(__mock.messages.infos[0]).toContain('応答が終わりました');
    });
  });
});

describe('deriveTitle（Issue #533、優先順位の固定）', () => {
  const baseState = (
    overrides: Partial<Parameters<typeof deriveTitle>[0]> = {},
  ): Parameters<typeof deriveTitle>[0] =>
    ({
      items: [],
      name: undefined,
      ...overrides,
    }) as Parameters<typeof deriveTitle>[0];

  it('名前があれば最優先で使う', () => {
    const state = baseState({
      name: '人が付けた名前',
      items: [{ kind: 'userMessage', id: '1', text: '最初の発言' } as never],
    });
    expect(deriveTitle(state)).toBe('Codex: 人が付けた名前');
  });

  it('名前が無ければ最初の発言から作る', () => {
    const state = baseState({
      items: [{ kind: 'userMessage', id: '1', text: '設計を見直したい' } as never],
    });
    expect(deriveTitle(state)).toBe('Codex: 設計を見直したい');
  });

  it('どちらも無ければundefined（タブ名は前の値のまま）', () => {
    expect(deriveTitle(baseState())).toBeUndefined();
  });

  // Issue #533の時点では chatView.ts 側が state.name !== '' のみで、claudeChatView.ts 側の
  // .trim() !== '' と挙動が違った（空白のみの名前がそのままタブ名になった）。差の意図は
  // 未検証のまま現状を固定していたが、Issue #599 で claudeChatView.ts 側へ揃えた。
  // 空白だけのタブ名は、どのタブが何か分からなくする点で「名前が無い」と同じである。
  it('空白のみの名前は使わず、最初の発言へ落ちる（claudeChatView.tsと揃えた。Issue #599）', () => {
    const state = baseState({
      name: '   ',
      items: [{ kind: 'userMessage', id: '1', text: '最初の発言' } as never],
    });
    expect(deriveTitle(state)).toBe('Codex: 最初の発言');
  });
});

describe('deriveTitle（Issue #599、pinnedNameを最優先にする）', () => {
  const baseState = (
    overrides: Partial<Parameters<typeof deriveTitle>[0]> = {},
  ): Parameters<typeof deriveTitle>[0] =>
    ({
      items: [],
      name: undefined,
      ...overrides,
    }) as Parameters<typeof deriveTitle>[0];

  it('pinnedNameがあれば、Codexが付けた名前より優先する', () => {
    const state = baseState({
      name: 'Codexが付けた要約名',
      items: [{ kind: 'userMessage', id: '1', text: '最初の発言' } as never],
    });
    expect(deriveTitle(state, 'Codex: task-3')).toBe('Codex: task-3');
  });

  // pinnedNameは`buildSessionPanelTitle`が組み立てた完成形（ラベルを含む）なので、
  // ここでラベルを重ねない。`Codex: Codex: task-3`にならないことを固定する
  it('pinnedNameはそのまま使い、ラベルを重ねない', () => {
    expect(deriveTitle(baseState(), 'Codex: 衝突解決 task-9')).toBe('Codex: 衝突解決 task-9');
  });

  it('pinnedNameが空白のみなら無視して、次の優先度へ落ちる', () => {
    const state = baseState({ name: 'Codexが付けた要約名' });
    expect(deriveTitle(state, '   ')).toBe('Codex: Codexが付けた要約名');
  });

  it('pinnedNameが無ければ従来どおりの優先順位（人が手で開いた画面）', () => {
    const state = baseState({
      items: [{ kind: 'userMessage', id: '1', text: '設計を見直したい' } as never],
    });
    expect(deriveTitle(state, undefined)).toBe('Codex: 設計を見直したい');
  });
});

describe('handoffToNewSession（issue #694）', () => {
  beforeEach(() => {
    __mock.reset();
    // 引き継ぎ先のレベル判定（Issue #1082）は実CLIをヘッドレス起動する。ここで見たいのは
    // ポインタファイルの書き出しと初回送信なので、判定は切って外部プロセスに触らせない
    __mock.setConfig('agent', { 'autoHandoff.router': false });
    __mock.setWorkspaceFolder('/workspace/root');
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('アクティブなタブが無ければ何もしない', async () => {
    const { manager } = createManager({ store: fakeSessionStore() });
    await manager.handoffToNewSession();
    expect(__mock.messages.errors).toHaveLength(0);
  });

  it('rolloutが解決できれば、ポインタファイルを書いて新セッションへそのパスを送る', async () => {
    const store = fakeSessionStore({
      resolveHandoffRolloutPath: async () => '/home/user/.codex/sessions/rollout-x.jsonl',
    });
    const globalStorageDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'codex-handoff-'));
    const { manager, connection } = createManager({ store, globalStorageDir });

    const opened = manager.openNew('/workspace/root');
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-orig'));
    await opened;

    const handoff = manager.handoffToNewSession();
    // ポインタファイルの書き出しとブランチ解決（どちらも実I/O）を挟むため、
    // マイクロタスクを流すだけでは `thread/start` がまだ出ていない
    await vi.waitFor(() => {
      expect(connection.requests.filter((r) => r.method === 'thread/start').length).toBe(2);
    });
    connection.resolveFirst('thread/start', threadStartResult('thread-new'));
    await vi.waitFor(() => {
      expect(connection.requests.some((r) => r.method === 'turn/start')).toBe(true);
    });
    connection.resolveFirst('turn/start', {});
    await handoff;

    const turnStart = connection.requests.filter((r) => r.method === 'turn/start');
    const sent = turnStart.map((r) => JSON.stringify(r.params)).join('\n');
    // 初回プロンプトはポインタファイルのパスを指すだけで、rollout本体は指さない
    expect(sent).toContain(nodePath.join(globalStorageDir, 'handoff'));
    expect(sent).not.toContain('/home/user/.codex/sessions/rollout-x.jsonl');

    // rolloutの在処と抽出コマンドはポインタファイル側にある
    const pointerPath = /(\/[^"\\\s]+\.md)/u.exec(sent)?.[1];
    expect(pointerPath).toBeDefined();
    const pointer = nodeFs.readFileSync(pointerPath!, 'utf8');
    expect(pointer).toContain('/home/user/.codex/sessions/rollout-x.jsonl');
    expect(pointer).toContain('response_item');
    // Codex側では編集ファイルの抽出式を載せない（確実な式が書けないため）
    expect(pointer).not.toContain('file-history-snapshot');
  });

  // 待つのは初回ターンの完了ではなく応答の開始（Issue #1165）。完了まで待つと、引き継いだ
  // 作業が終わるまで旧タブが残る（実測で最長2時間39分）。
  it.each([
    ['応答を始めたら旧タブを確認なしで閉じる', 'respond', true],
    ['応答を1件も返さずターンが終われば旧タブを残す', 'turn/completed', false],
    ['ターンが失敗したら旧タブを残す', 'turn/failed', false],
  ] as const)('新セッションが%s（Issue #1090 / #1165）', async (_name, method, closed) => {
    // 引き継ぐ前の確認が出る前提で数えるため、既定ONの自動承認（Issue #1585）を切る
    __mock.setConfig('agent', { 'autoHandoff.router': false, 'autoHandoff.autoApprove': false });
    const store = fakeSessionStore({
      resolveHandoffRolloutPath: async () => '/home/user/.codex/sessions/rollout-x.jsonl',
    });
    const { manager, connection } = createManager({ store });

    const opened = manager.openNew('/workspace/root');
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-orig'));
    await opened;
    const oldPanel = __mock.createdPanels.at(-1);

    const handoff = manager.handoffToNewSession();
    await vi.waitFor(() => {
      expect(connection.requests.filter((r) => r.method === 'thread/start').length).toBe(2);
    });
    connection.resolveFirst('thread/start', threadStartResult('thread-new'));
    await vi.waitFor(() => {
      expect(connection.requests.some((r) => r.method === 'turn/start')).toBe(true);
    });
    connection.resolveFirst('turn/start', {});
    await handoff;
    expect(oldPanel?.disposed).toBe(false);

    if (method === 'respond') {
      // 初回プロンプトが求める受領確認の行（Issue #1751）を、送られたidで返す
      const sent = JSON.stringify(connection.requests.find((r) => r.method === 'turn/start'));
      const handoffId = /HANDOFF_ACCEPTED (\d{8}T\d{6}-[0-9a-f]{6})/u.exec(sent)?.[1];
      expect(handoffId).toBeDefined();
      connection.notify('item/started', {
        threadId: 'thread-new',
        turnId: 'turn-1',
        item: {
          id: 'i1',
          type: 'agentMessage',
          text: `引き継ぎファイルを読みます\nHANDOFF_ACCEPTED ${handoffId}`,
        },
      });
    } else {
      connection.notify(method, { threadId: 'thread-new' });
    }
    if (closed) {
      await vi.waitFor(() => {
        expect(oldPanel?.disposed).toBe(true);
      });
      // 停止の確認は出さない。引き継ぐ前の確認（PR #1088）だけが残る
      expect(__mock.messages.infos).toHaveLength(1);
      expect(__mock.messages.infos[0]).toContain('引き継ぎますか？');
    } else {
      await tick();
      expect(oldPanel?.disposed).toBe(false);
    }
  });

  it('旧タブを残したらAttention一覧へ理由付きで出し、人が使い直したら下げる（Issue #1165）', async () => {
    const store = fakeSessionStore({
      resolveHandoffRolloutPath: async () => '/home/user/.codex/sessions/rollout-x.jsonl',
    });
    const { manager, connection } = createManager({ store });

    const opened = manager.openNew('/workspace/root');
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-orig'));
    await opened;

    const handoff = manager.handoffToNewSession();
    await vi.waitFor(() => {
      expect(connection.requests.filter((r) => r.method === 'thread/start').length).toBe(2);
    });
    connection.resolveFirst('thread/start', threadStartResult('thread-new'));
    await vi.waitFor(() => {
      expect(connection.requests.some((r) => r.method === 'turn/start')).toBe(true);
    });
    connection.resolveFirst('turn/start', {});
    await handoff;

    // 引き継ぎ先が応答を返さないままターンを終えたので、旧タブは残る
    connection.notify('turn/failed', { threadId: 'thread-new' });
    await vi.waitFor(() => {
      const old = manager.managedSessions().find((s) => s.threadId === 'thread-orig');
      expect(old?.handoffKept).toBe('turnFailed');
    });

    // 人が旧タブで作業を再開したら、気づいた証拠なので印を下げる。発言の項目は
    // app-serverが返す通知で会話へ入る（拡張機能側では先出ししない）
    void manager.simulateWebviewMessage('thread-orig', { type: 'send', text: '続きをやる' });
    await tick();
    connection.notify('item/started', {
      threadId: 'thread-orig',
      turnId: 'turn-resume',
      item: { id: 'u1', type: 'userMessage', text: '続きをやる' },
    });
    await vi.waitFor(() => {
      const old = manager.managedSessions().find((s) => s.threadId === 'thread-orig');
      expect(old?.handoffKept).toBeUndefined();
    });
  });

  it('rolloutが解決できなければ、短時間リトライ後にエラー通知して新セッションを作らない', async () => {
    const store = fakeSessionStore({ resolveHandoffRolloutPath: async () => undefined });
    const { manager, connection } = createManager({ store });

    const opened = manager.openNew('/workspace/root');
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-orig'));
    await opened;
    const threadStartsBefore = connection.requests.filter(
      (r) => r.method === 'thread/start',
    ).length;

    const handoff = manager.handoffToNewSession();
    await vi.runAllTimersAsync();
    await handoff;

    expect(connection.requests.filter((r) => r.method === 'thread/start').length).toBe(
      threadStartsBefore,
    );
    expect(__mock.messages.errors).toContainEqual(
      expect.stringContaining('履歴保存が完了しませんでした'),
    );
  });
});

describe('Codexのファイル復元と送り直し', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setConfig('codex', {});
    vi.useFakeTimers({ shouldAdvanceTime: true });
    Object.defineProperty(fakeWorkspace, 'textDocuments', { configurable: true, value: [] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    'success',
    'cancel',
    'conflict',
    'startFailure',
    'dirty',
    'fork',
    'resumeFailure',
  ] as const)('%s: 復元できたときだけ新規会話へ送る', async (scenario) => {
    const cwd = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'rewind-view-'));
    const file = nodePath.join(cwd, 'added.txt');
    const { manager, connection } = createManager();
    try {
      __mock.setWorkspaceFolder(cwd);
      const opening = manager.openNew(cwd);
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('original'));
      await opening;
      const panel = __mock.createdPanels[0]!;
      const forking = scenario === 'fork' || scenario === 'resumeFailure';
      if (forking)
        connection.notify('item/completed', {
          threadId: 'original',
          turnId: 'turn0',
          item: { type: 'userMessage', id: 'user0', content: [] },
        });
      connection.notify('item/completed', {
        threadId: 'original',
        turnId: 'turn1',
        item: {
          type: 'userMessage',
          id: 'user1',
          content: [{ type: 'inputText', text: 'original' }],
        },
      });
      nodeFs.writeFileSync(file, 'added\n');
      connection.notify('item/completed', {
        threadId: 'original',
        turnId: 'turn1',
        item: {
          type: 'fileChange',
          id: 'edit1',
          status: 'completed',
          changes: [{ path: file, kind: { type: 'add' }, diff: 'added\n' }],
        },
      });
      connection.notify('turn/completed', {
        threadId: 'original',
        turn: { id: 'turn1', status: 'completed' },
      });
      if (scenario === 'cancel') __mock.showWarningMessageAnswer = undefined;
      if (scenario === 'conflict') nodeFs.writeFileSync(file, 'external');
      if (scenario === 'dirty')
        Object.defineProperty(fakeWorkspace, 'textDocuments', {
          configurable: true,
          value: [{ isDirty: true, uri: { fsPath: file } }],
        });
      panel.webview.simulateMessage({
        type: 'editResend',
        messageId: 'user1',
        // 画面は押した発言（user1）自身のturnIdを送る（Issue #1161）
        turnId: forking ? 'turn1' : undefined,
        text: 'revised',
        restoreFiles: true,
      });
      await tick(40);
      const starts = connection.requests.filter((r) => r.method === 'thread/start');
      if (scenario === 'cancel' || scenario === 'conflict') {
        expect(starts).toHaveLength(1);
      } else if (forking) {
        expect(connection.requests.find((r) => r.method === 'thread/fork')?.params).toEqual({
          threadId: 'original',
          // 押した指示自身のターンとそれ以降を除く（Issue #1161）
          beforeTurnId: 'turn1',
        });
        connection.resolveFirst('thread/fork', threadStartResult('new-thread'));
        await tick(40);
        expect(nodeFs.readFileSync(file, 'utf8')).toBe('added\n');
        if (scenario === 'resumeFailure') connection.rejectFirst('thread/resume', 'resume failed');
        else connection.resolveFirst('thread/resume', { thread: { id: 'new-thread', turns: [] } });
        await tick(40);
      } else {
        expect(starts).toHaveLength(2);
        // 新しい会話を開けるまではファイルを変更しない。
        expect(nodeFs.readFileSync(file, 'utf8')).toBe('added\n');
        if (scenario === 'startFailure') connection.rejectFirst('thread/start', 'start failed');
        else connection.resolveFirst('thread/start', threadStartResult('new-thread'));
        await tick(40);
      }
      const sends = connection.requests.filter((r) => r.method === 'turn/start');
      if (scenario === 'success' || scenario === 'fork') {
        expect(nodeFs.existsSync(file)).toBe(false);
        expect(sends).toHaveLength(1);
        expect(sends[0]?.params).toMatchObject({ threadId: 'new-thread' });
        connection.resolveFirst('turn/start', { turn: { id: 'new-turn' } });
        await tick();
      } else {
        expect(sends).toHaveLength(0);
        expect(nodeFs.readFileSync(file, 'utf8')).toBe(
          scenario === 'conflict' ? 'external' : 'added\n',
        );
      }
    } finally {
      manager.dispose();
      nodeFs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('会話とファイルをまとめて戻すときの分岐（Codex、Issue #2429）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setConfig('codex', {});
  });

  /** 発言はuser0（turn0）・user1（turn1）・user1b（turn1の応答中に割り込み）の3件。 */
  async function openSource() {
    const { manager, connection } = createManager();
    const opening = manager.openNew('/workspace/root');
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('original'));
    await opening;
    for (const [turnId, id] of [
      ['turn0', 'user0'],
      ['turn1', 'user1'],
      ['turn1', 'user1b'],
    ])
      connection.notify('item/completed', {
        threadId: 'original',
        turnId,
        item: { type: 'userMessage', id, content: [{ type: 'text', text: `${id}の本文` }] },
      });
    const source = manager.restoreSource('original');
    if (source === undefined) throw new Error('戻す会話が無い');
    const requests = (method: string) =>
      connection.requests.filter((r) => r.method === method).map((r) => r.params);
    return { manager, connection, source, requests };
  }

  const draftsOf = (panel: ReturnType<typeof __mock.lastCreatedPanel>) => {
    panel?.webview.simulateMessage({ type: 'ready' });
    return (panel?.webview.sent ?? []).filter(
      (m) => (m as { type?: unknown }).type === 'insertComposerText',
    );
  };

  it('応答中に割り込んだ発言は選べず、分岐も作らない', async () => {
    const { manager, source, requests } = await openSource();
    expect(['user0', 'user1', 'user1b', 'なし'].filter((id) => source.selectable(id))).toEqual([
      'user0',
      'user1',
    ]);
    expect(await source.check('user1')).toBeUndefined();
    expect(await source.check('user1b')).toContain('分岐できません');
    await expect(source.branch('user1b')).rejects.toThrow('分岐できません');
    expect(requests('thread/fork')).toEqual([]);
    manager.dispose();
  });

  it('最初の発言なら分岐せず、新しい会話を開いて本文を入力欄へ入れる（送らない）', async () => {
    const { manager, connection, source, requests } = await openSource();
    const branch = await source.branch('user0');
    expect(requests('thread/start')).toHaveLength(1);
    const opening = branch.open(vi.fn());
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('fresh'));
    await opening;
    expect(requests('thread/fork')).toEqual([]);
    expect(requests('turn/start')).toEqual([]);
    expect(draftsOf(__mock.lastCreatedPanel())).toEqual([
      { type: 'insertComposerText', text: 'user0の本文' },
    ]);
    manager.dispose();
  });

  it('途中の発言は、そのターンの手前で分岐を作り、openまでタブを出さない', async () => {
    const { manager, connection, source, requests } = await openSource();
    const branching = source.branch('user1');
    await tick();
    expect(requests('thread/fork')).toEqual([{ threadId: 'original', beforeTurnId: 'turn1' }]);
    connection.resolveFirst('thread/fork', threadStartResult('forked'));
    const branch = await branching;
    expect(branch.unused).toContain('履歴に残っています');
    expect(__mock.createdPanels).toHaveLength(1);
    const opening = branch.open(vi.fn());
    await tick();
    connection.resolveFirst('thread/resume', { thread: { id: 'forked', turns: [] } });
    await opening;
    expect(__mock.createdPanels).toHaveLength(2);
    expect(requests('turn/start')).toEqual([]);
    expect(draftsOf(__mock.lastCreatedPanel())).toEqual([
      { type: 'insertComposerText', text: 'user1の本文' },
    ]);
    manager.dispose();
  });

  it('分岐した会話を読み込めなければ、そのタブだけ閉じて失敗を返す', async () => {
    const { manager, connection, source } = await openSource();
    const branching = source.branch('user1');
    await tick();
    connection.resolveFirst('thread/fork', threadStartResult('forked'));
    const opening = (await branching).open(vi.fn());
    const failed = expect(opening).rejects.toThrow('読み込めませんでした');
    await tick();
    connection.rejectFirst('thread/resume', 'resume failed');
    await failed;
    expect(__mock.createdPanels.map((p) => p.disposed)).toEqual([false, true]);
    expect(manager.restoreSource('original')).toBeDefined();
    expect(manager.restoreSource('forked')).toBeUndefined();
    manager.dispose();
  });

  it('分岐を作れなければCLIの理由を返し、タブを開かない', async () => {
    const { manager, connection, source } = await openSource();
    const failed = expect(source.branch('user1')).rejects.toThrow('fork failed');
    await tick();
    connection.rejectFirst('thread/fork', 'fork failed');
    await failed;
    expect(__mock.createdPanels).toHaveLength(1);
    manager.dispose();
  });
});

describe('handoffプロンプトの決定論検知で自動引き継ぎする（Issue #1150）', () => {
  /** `handoff` skillの出力そのもの。ソース中にバックティックの連続を書かずに組む。 */
  const HANDOFF_PROMPT = [
    '一段落したので引き継ぐ。',
    '',
    `${'`'.repeat(4)}markdown`,
    '# 継続 2026-09-13 main',
    'schema: handoff/v1',
    'handoff_id: 20260913T120000-a1b2c3',
    '',
    '作業: 決定論検知の実装',
    '`'.repeat(4),
  ].join('\n');

  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** タブを1枚開き、`text` を応答本文としてターンを1回完了させる。 */
  async function finishTurnWith(text: string): Promise<FakeAppServerConnection> {
    const store = fakeSessionStore({
      resolveHandoffRolloutPath: async () => '/home/user/.codex/sessions/rollout-x.jsonl',
    });
    const { manager, connection } = createManager({ store });
    const opened = manager.openNew('/workspace/root');
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-orig'));
    await opened;

    connection.notify('turn/started', { threadId: 'thread-orig', turn: { id: 'turn-1' } });
    connection.notify('item/completed', {
      threadId: 'thread-orig',
      turnId: 'turn-1',
      item: { id: 'i1', type: 'agentMessage', text },
    });
    connection.notify('turn/completed', { threadId: 'thread-orig', turnId: 'turn-1' });
    connection.notify('thread/status/changed', {
      threadId: 'thread-orig',
      status: { type: 'idle' },
    });
    await tick();
    return connection;
  }

  const threadStarts = (connection: FakeAppServerConnection): number =>
    connection.requests.filter((r) => r.method === 'thread/start').length;

  // これが本Issueの主目的。分類器を切っていても、handoffプロンプトが出れば引き継ぐ
  it('router=false でも、handoffプロンプトが出れば新しいセッションを開く', async () => {
    __mock.setConfig('agent', { 'autoHandoff.router': false });
    const connection = await finishTurnWith(HANDOFF_PROMPT);
    await vi.waitFor(() => {
      expect(threadStarts(connection)).toBe(2);
    });
  });

  it('handoffプロンプトが無ければ、router=false のときは従来どおり発火しない', async () => {
    __mock.setConfig('agent', { 'autoHandoff.router': false });
    const connection = await finishTurnWith('直しました。次はテストを足す。');
    await tick(20);
    expect(threadStarts(connection)).toBe(1);
  });

  it('onHandoffPrompt=false なら決定論検知でも発火しない', async () => {
    __mock.setConfig('agent', {
      'autoHandoff.router': false,
      'autoHandoff.onHandoffPrompt': false,
    });
    const connection = await finishTurnWith(HANDOFF_PROMPT);
    await tick(20);
    expect(threadStarts(connection)).toBe(1);
  });

  // 地の文の提案だけを止めても、handoffプロンプトの検知は止まらない（Issue #2066）
  it('onAssistantSuggestion=false でも、handoffプロンプトが出れば新しいセッションを開く', async () => {
    __mock.setConfig('agent', {
      'autoHandoff.router': false,
      'autoHandoff.onAssistantSuggestion': false,
    });
    const connection = await finishTurnWith(HANDOFF_PROMPT);
    await vi.waitFor(() => {
      expect(threadStarts(connection)).toBe(2);
    });
  });

  describe('依頼の範囲の照合（Issue #2735）', () => {
    const guard = vi.mocked(passesHandoffGoalGuard);
    beforeEach(() => {
      guard.mockClear();
      __mock.setConfig('agent', { 'autoHandoff.router': false });
    });

    const finishAnotherTurn = async (connection: FakeAppServerConnection): Promise<void> => {
      const at = { threadId: 'thread-orig', turnId: 'turn-2' };
      connection.notify('turn/started', { threadId: 'thread-orig', turn: { id: 'turn-2' } });
      connection.notify('item/completed', {
        ...at,
        item: { id: 'i2', type: 'agentMessage', text: HANDOFF_PROMPT },
      });
      connection.notify('turn/completed', at);
      connection.notify('thread/status/changed', {
        threadId: 'thread-orig',
        status: { type: 'idle' },
      });
      await tick(20);
    };

    it('通らなければ新しいセッションを開かず、次のターンが終わってから判定し直す', async () => {
      guard.mockResolvedValueOnce(false);
      const connection = await finishTurnWith(HANDOFF_PROMPT);
      await tick(20);
      expect(guard).toHaveBeenCalledTimes(1);
      expect(guard.mock.calls[0]?.[0]).toMatchObject({
        provider: 'codex',
        sessionId: 'thread-orig',
      });
      expect(threadStarts(connection)).toBe(1);

      await finishAnotherTurn(connection);
      expect(guard).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(threadStarts(connection)).toBe(2));
    });

    it('照合を待つ間に終わったターンも、止めた後に判定する', async () => {
      let release: (passed: boolean) => void = () => undefined;
      guard.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
      const connection = await finishTurnWith(HANDOFF_PROMPT);
      await vi.waitFor(() => expect(guard).toHaveBeenCalledTimes(1));
      await finishAnotherTurn(connection);
      expect(guard).toHaveBeenCalledTimes(1);

      release(false);
      await vi.waitFor(() => expect(guard).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(threadStarts(connection)).toBe(2));
    });

    it('goalGuard=false なら照合せずに引き継ぐ', async () => {
      __mock.setConfig('agent', { 'autoHandoff.router': false, 'autoHandoff.goalGuard': false });
      const connection = await finishTurnWith(HANDOFF_PROMPT);
      await vi.waitFor(() => expect(threadStarts(connection)).toBe(2));
      expect(guard).not.toHaveBeenCalled();
    });
  });

  it('自動引き継ぎ自体がOFFなら発火しない', async () => {
    __mock.setConfig('agent', { 'autoHandoff.enabled': false, 'autoHandoff.router': false });
    const connection = await finishTurnWith(HANDOFF_PROMPT);
    await tick(20);
    expect(threadStarts(connection)).toBe(1);
  });
});

describe('handoffPrecheckとrearmAutoHandoff（Issue #1580）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    // 既定ONの自動承認（Issue #1585）のまま進める。ここで見たいのはprecheckと委譲先の
    // 呼び分けなので、確認ダイアログの分岐は関心の外
    __mock.setConfig('agent', { 'autoHandoff.router': false });
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** タスクセッションを1枚開き、アクティブなタブにする。 */
  async function openActiveTaskSession(
    manager: ChatViewManager,
    connection: FakeAppServerConnection,
    handoffDelegate: (request: TaskHandoffRequest) => Promise<boolean>,
    handoffPrecheck?: (trigger: 'manual' | 'auto') => boolean,
  ): Promise<Awaited<ReturnType<ChatViewManager['openTaskSession']>>> {
    const p = manager.openTaskSession({
      cwd: '/workspace/root/task-a',
      config: EMPTY_TASK_CONFIG,
      sandbox: '',
      handoffDelegate,
      // exactOptionalPropertyTypesのため、未指定なら省略する（`undefined`を明示的に渡さない）
      ...(handoffPrecheck !== undefined ? { handoffPrecheck } : {}),
    });
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-A'));
    const task = await p;
    // アクティブなタブにする（`preserveFocus: false` → mockの`panel.active`がtrueになる）。
    // 手動引き継ぎ（`handoffToNewSession`）はアクティブなタブしか見ない
    task.open({ preserveFocus: false });
    return task;
  }

  it('handoffPrecheckがfalseなら、履歴解決とhandoffDelegateへ進まず手動引き継ぎを見送る', async () => {
    const resolveHandoffRolloutPath = vi.fn(
      async () => '/home/user/.codex/sessions/rollout-x.jsonl',
    );
    const store = fakeSessionStore({ resolveHandoffRolloutPath });
    const handoffDelegate = vi.fn(async () => true);
    const handoffPrecheck = vi.fn(() => false);
    const { manager, connection } = createManager({ store });
    await openActiveTaskSession(manager, connection, handoffDelegate, handoffPrecheck);

    await manager.handoffToNewSession();

    expect(handoffPrecheck).toHaveBeenCalledWith('manual');
    expect(resolveHandoffRolloutPath).not.toHaveBeenCalled();
    expect(handoffDelegate).not.toHaveBeenCalled();
    // 委譲先も開かないので、このタブからthread/startは1本のまま
    expect(connection.requests.filter((r) => r.method === 'thread/start')).toHaveLength(1);
  });

  it('handoffPrecheckがtrueなら、従来どおりhandoffDelegateまで届く', async () => {
    const resolveHandoffRolloutPath = vi.fn(
      async () => '/home/user/.codex/sessions/rollout-x.jsonl',
    );
    const store = fakeSessionStore({ resolveHandoffRolloutPath });
    const handoffDelegate = vi.fn<(request: TaskHandoffRequest) => Promise<boolean>>(
      async () => true,
    );
    const handoffPrecheck = vi.fn(() => true);
    const { manager, connection } = createManager({ store });
    await openActiveTaskSession(manager, connection, handoffDelegate, handoffPrecheck);

    await manager.handoffToNewSession();

    expect(handoffPrecheck).toHaveBeenCalledWith('manual');
    expect(resolveHandoffRolloutPath).toHaveBeenCalledTimes(1);
    expect(handoffDelegate).toHaveBeenCalledTimes(1);
    const request = handoffDelegate.mock.calls[0]?.[0];
    expect(request?.trigger).toBe('manual');
    expect(typeof request?.prompt).toBe('string');
    // 委譲先が代わりに開くので、このタブからthread/startは1本のまま
    expect(connection.requests.filter((r) => r.method === 'thread/start')).toHaveLength(1);
  });

  it.each([true, false])(
    '承認の固定(%s)は、手動で引き継いだ先の会話でも同じ（Issue #2797）',
    async (approvalFixed) => {
      const store = fakeSessionStore({
        resolveHandoffRolloutPath: async () => '/home/user/.codex/sessions/rollout-x.jsonl',
      });
      const { manager, connection } = createManager({ store });
      const opened = manager.openNew('/workspace/root', { ...emptyConfig, sandbox: 'read-only' });
      await tick();
      connection.resolveFirst('thread/start', threadStartResult('thread-A'));
      await opened;
      const panels = (manager as unknown as { panels: Map<string, Record<string, unknown>> })
        .panels;
      Object.assign(panels.get('thread-A')!, { approvalFixed });
      // 開始を待つ間も欄を操作できるので、タブを出す時点で固定が立っていることを見る
      const shown: unknown[] = [];
      const internal = manager as unknown as {
        showPanel: (entry: Record<string, unknown>, ...rest: unknown[]) => void;
      };
      const showPanel = internal.showPanel.bind(manager);
      vi.spyOn(internal, 'showPanel').mockImplementation((entry, ...rest) => {
        shown.push(entry['approvalFixed']);
        showPanel(entry, ...rest);
      });

      const handing = manager.handoffToNewSession();
      await vi.waitFor(() =>
        expect(connection.requests.filter((r) => r.method === 'thread/start')).toHaveLength(2),
      );
      connection.resolveFirst('thread/start', threadStartResult('thread-B'));
      await vi.waitFor(() => expect(panels.has('thread-B')).toBe(true));
      await vi.waitFor(() =>
        expect(connection.requests.some((r) => r.method === 'turn/start')).toBe(true),
      );
      connection.resolveFirst('turn/start', {});
      await handing;

      const settings = await manager.controlSessionAsync('thread-B', { kind: 'sessionSettings' });
      expect(settings.settings?.approvalScope).toBe(approvalFixed ? 'task' : 'session');
      expect(shown[0]).toBe(approvalFixed);
    },
  );

  it('自動引き継ぎは1回発火したら再発火せず、rearmAutoHandoffで次の契機に発火し直す', async () => {
    // タスク管理下のセッションは「安全な区切り」判定を通らない（`!taskManaged`が前提の
    // `passesSafeBoundaryGate`）。ここでは残量の閾値による発火（Issue #1079のhard threshold）
    // を使う。既定の閾値は20%（`DEFAULT_AUTO_HANDOFF_THRESHOLD_PERCENT`）
    const store = fakeSessionStore({
      resolveHandoffRolloutPath: async () => '/home/user/.codex/sessions/rollout-x.jsonl',
    });
    const handoffDelegate = vi.fn<(request: TaskHandoffRequest) => Promise<boolean>>(
      async () => true,
    );
    const { manager, connection } = createManager({ store });
    const task = await openActiveTaskSession(manager, connection, handoffDelegate);

    /** 1ターン完了させ、コンテキスト残量を`remainingPercent`まで下げる。 */
    function finishTurn(turnId: string, remainingPercent: number): void {
      const contextWindow = 100000;
      const usedTokens = Math.round(contextWindow * (1 - remainingPercent / 100));
      connection.notify('turn/started', { threadId: 'thread-A', turn: { id: turnId } });
      connection.notify('item/completed', {
        threadId: 'thread-A',
        turnId,
        item: { id: `i-${turnId}`, type: 'agentMessage', text: '作業しました' },
      });
      connection.notify('turn/completed', { threadId: 'thread-A', turnId });
      connection.notify('thread/status/changed', {
        threadId: 'thread-A',
        status: { type: 'idle' },
      });
      connection.notify('thread/tokenUsage/updated', {
        threadId: 'thread-A',
        turnId,
        tokenUsage: {
          last: { totalTokens: usedTokens, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
          modelContextWindow: contextWindow,
        },
      });
    }

    // 履歴が読めないとき、画面の直近5件よりも前にある依頼も未確認のまま残す。
    const messages = ['資料を整理して', '出典を残して', 'はい', '次へ', '了解', 'お願い', '続けて'];
    messages.forEach((text, index) => {
      connection.notify('item/completed', {
        threadId: 'thread-A',
        turnId: 'turn-0',
        item: { id: 'user-' + index, type: 'userMessage', content: [{ type: 'text', text }] },
      });
    });
    finishTurn('turn-1', 5);
    await vi.waitFor(() => {
      expect(handoffDelegate).toHaveBeenCalledTimes(1);
    });

    const prompt = handoffDelegate.mock.calls[0]![0].prompt;
    const pointerPath = /(\/\S+\.md)/u.exec(prompt)?.[1];
    expect(pointerPath).toBeDefined();
    const pointer = nodeFs.readFileSync(pointerPath!, 'utf8');
    expect(pointer).toContain('画面の発話（送信者未確認）');
    expect(pointer).toContain('本人の依頼を確認するまで実行しない');
    expect(pointer).toContain('- 続けて');
    expect(pointer).toContain('- 資料を整理して\n- 出典を残して');
    expect(pointer).not.toContain('- はい');

    // もう一度同じ契機（残量僅少）を満たしても、発火済みなので再発火しない
    finishTurn('turn-2', 5);
    await tick(20);
    expect(handoffDelegate).toHaveBeenCalledTimes(1);

    // rearmAutoHandoffで発火済みフラグを戻せば、次の契機成立で再び発火する
    task.rearmAutoHandoff?.();
    finishTurn('turn-3', 5);
    await vi.waitFor(() => {
      expect(handoffDelegate).toHaveBeenCalledTimes(2);
    });

    // 委譲先が代わりに開くので、このタブからthread/startは1本のまま
    expect(connection.requests.filter((r) => r.method === 'thread/start')).toHaveLength(1);
  });

  it('自動圧縮のしきい値: 越えたターンの後に1回だけ圧縮を頼み、その圧縮では引き継がない（Issue #2417）', async () => {
    const handoffDelegate = vi.fn<(request: TaskHandoffRequest) => Promise<boolean>>(
      async () => true,
    );
    const store = fakeSessionStore({
      resolveHandoffRolloutPath: async () => '/home/user/.codex/sessions/rollout-x.jsonl',
    });
    const { manager, connection } = createManager({ store });
    const task = await openActiveTaskSession(manager, connection, handoffDelegate);
    let autoHandoffStarted = false;
    task.onStateChanged((state) => {
      if (JSON.stringify(state.items).includes('自動引き継ぎを開始しました')) {
        autoHandoffStarted = true;
      }
    });
    const compactRequests = (): number =>
      connection.requests.filter((r) => r.method === 'thread/compact/start').length;

    /** 1ターン完了させ、使用率を`usedPercent`にする。 */
    function finishTurn(turnId: string, usedPercent: number): void {
      connection.notify('turn/started', { threadId: 'thread-A', turn: { id: turnId } });
      connection.notify('turn/completed', { threadId: 'thread-A', turnId });
      connection.notify('thread/status/changed', {
        threadId: 'thread-A',
        status: { type: 'idle' },
      });
      connection.notify('thread/tokenUsage/updated', {
        threadId: 'thread-A',
        turnId,
        tokenUsage: {
          last: {
            totalTokens: usedPercent * 1000,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
          },
          modelContextWindow: 100_000,
        },
      });
    }

    const set = await manager.controlSessionAsync('thread-A', {
      kind: 'changeSetting',
      change: { setting: 'compactThreshold', value: 60 },
    });
    expect(set.settings?.compaction?.thresholdPercent).toBe(60);

    finishTurn('turn-1', 50);
    await tick(20);
    expect(compactRequests()).toBe(0);

    finishTurn('turn-2', 70);
    await vi.waitFor(() => {
      expect(compactRequests()).toBe(1);
    });

    // 圧縮のターンが終わった後の待機中に拡張が頼んだ圧縮の項目が届いても、
    // 「自動圧縮が走った」契機で引き継がない
    connection.notify('thread/status/changed', {
      threadId: 'thread-A',
      status: { type: 'idle' },
    });
    connection.notify('item/completed', {
      threadId: 'thread-A',
      turnId: 'turn-c',
      item: { id: 'compact-1', type: 'contextCompaction' },
    });
    await tick(20);
    expect(autoHandoffStarted).toBe(false);
    finishTurn('turn-3', 70);
    await tick(20);
    expect(compactRequests()).toBe(1);

    // 既定に戻すと、越えていても頼まない
    await manager.controlSessionAsync('thread-A', {
      kind: 'changeSetting',
      change: { setting: 'compactThreshold', value: null },
    });
    finishTurn('turn-4', 75);
    await tick(20);
    expect(compactRequests()).toBe(1);
    expect(autoHandoffStarted).toBe(false);
  });

  it('自動圧縮のしきい値: 圧縮を頼めなかったら理由を設定に出し、頼み直さない（Issue #2417）', async () => {
    const { manager, connection } = createManager({ store: fakeSessionStore() });
    await openActiveTaskSession(manager, connection, async () => true);
    const compactRequests = (): number =>
      connection.requests.filter((r) => r.method === 'thread/compact/start').length;
    function finishTurn(turnId: string, usedPercent: number): void {
      connection.notify('turn/started', { threadId: 'thread-A', turn: { id: turnId } });
      connection.notify('turn/completed', { threadId: 'thread-A', turnId });
      connection.notify('thread/status/changed', {
        threadId: 'thread-A',
        status: { type: 'idle' },
      });
      connection.notify('thread/tokenUsage/updated', {
        threadId: 'thread-A',
        turnId,
        tokenUsage: {
          last: {
            totalTokens: usedPercent * 1000,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
          },
          modelContextWindow: 100_000,
        },
      });
    }
    await manager.controlSessionAsync('thread-A', {
      kind: 'changeSetting',
      change: { setting: 'compactThreshold', value: 60 },
    });
    finishTurn('turn-1', 70);
    await vi.waitFor(() => {
      expect(compactRequests()).toBe(1);
    });
    connection.rejectFirst('thread/compact/start', '圧縮できません');
    await tick(20);
    const settings = await manager.controlSessionAsync('thread-A', { kind: 'sessionSettings' });
    expect(settings.settings?.compaction?.lastFailure).toContain('圧縮できません');
    finishTurn('turn-2', 70);
    await tick(20);
    expect(compactRequests()).toBe(1);
  });
});

describe('人が止めた自動続行を状態更新で復活させない（Issue #1202）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    __mock.setConfig('codex', {});
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** タブを1枚開き、webviewの`ready`まで済ませる。 */
  async function openChat(): Promise<{
    connection: FakeAppServerConnection;
    panel: ReturnType<typeof __mock.lastCreatedPanel>;
  }> {
    const { manager, connection } = createManager();
    const opened = manager.openNew('/workspace/root');
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-A'));
    await opened;
    const panel = __mock.lastCreatedPanel();
    panel?.webview.simulateMessage({ type: 'ready' });
    return { connection, panel };
  }

  /** 上限に当たってターンが失敗した形（issue #1199で読むようにした`turn/completed`のstatus）。 */
  function failByUsageLimit(connection: FakeAppServerConnection, turnId = 'turn-1'): void {
    connection.notify('turn/started', { threadId: 'thread-A', turn: { id: turnId } });
    connection.notify('turn/completed', {
      threadId: 'thread-A',
      turn: {
        id: turnId,
        status: 'failed',
        error: { message: '上限に達しました', codexErrorInfo: 'usageLimitExceeded' },
      },
    });
  }

  /** アカウント単位で全会話へ配られるレート制限の通知。人が止めた後も届き続ける。 */
  function notifyRateLimits(connection: FakeAppServerConnection): void {
    connection.notify('account/rateLimits/updated', {
      rateLimits: { primary: { usedPercent: 100 } },
    });
  }

  type ResumeStatus = { scheduledAt?: number; suppressed?: boolean } | undefined;

  function lastResumeStatus(panel: { webview: { sent: unknown[] } } | undefined): ResumeStatus {
    const messages = stateMessagesOf(panel);
    const last = messages[messages.length - 1];
    return (last?.state as unknown as { limitAutoResumeStatus?: ResumeStatus } | undefined)
      ?.limitAutoResumeStatus;
  }

  function turnStarts(connection: FakeAppServerConnection): number {
    return connection.requests.filter((r) => r.method === 'turn/start').length;
  }

  it('上限で失敗したターンには予約が入る（対照）', async () => {
    const { connection, panel } = await openChat();
    failByUsageLimit(connection);
    await flushStatePosts();

    expect(typeof lastResumeStatus(panel)?.scheduledAt).toBe('number');
  });

  it('ループ停止の後にレート制限の通知が届いても予約が復活しない', async () => {
    const { connection, panel } = await openChat();
    failByUsageLimit(connection);
    await flushStatePosts();

    panel?.webview.simulateMessage({ type: 'loop/stop' });
    notifyRateLimits(connection);
    await flushStatePosts();

    expect(lastResumeStatus(panel)?.scheduledAt).toBeUndefined();
    expect(lastResumeStatus(panel)?.suppressed).toBe(true);
  });

  it('ループ停止の後は、待ち時間が過ぎても継続指示を送らない', async () => {
    const { connection, panel } = await openChat();
    failByUsageLimit(connection);
    await flushStatePosts();
    const before = turnStarts(connection);

    panel?.webview.simulateMessage({ type: 'loop/stop' });
    notifyRateLimits(connection);
    await vi.advanceTimersByTimeAsync(31 * 60_000);

    expect(turnStarts(connection)).toBe(before);
  });

  it('人が自分で送り直すと抑止が解け、次の上限では再び予約する', async () => {
    const { connection, panel } = await openChat();
    failByUsageLimit(connection);
    await flushStatePosts();
    panel?.webview.simulateMessage({ type: 'loop/stop' });
    await flushStatePosts();

    panel?.webview.simulateMessage({ type: 'send', text: '続けて' });
    await tick();
    failByUsageLimit(connection, 'turn-2');
    await flushStatePosts();

    expect(lastResumeStatus(panel)?.suppressed).toBe(false);
    expect(typeof lastResumeStatus(panel)?.scheduledAt).toBe('number');
  });

  it('自動続行の設定をOFF→ONし直すと抑止が解ける', async () => {
    const { connection, panel } = await openChat();
    failByUsageLimit(connection);
    await flushStatePosts();
    panel?.webview.simulateMessage({ type: 'loop/stop' });
    await flushStatePosts();

    // 1回目でOFF、2回目でONへ戻る（トグル）
    panel?.webview.simulateMessage({ type: 'toggleLimitAutoResume' });
    await tick();
    panel?.webview.simulateMessage({ type: 'toggleLimitAutoResume' });
    await tick();
    await flushStatePosts();

    expect(lastResumeStatus(panel)?.suppressed).toBe(false);
    expect(typeof lastResumeStatus(panel)?.scheduledAt).toBe('number');
  });
});
describe('共通の自動再開設定を全会話へ反映する（Issue #1209）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    __mock.setConfig('codex', {});
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** タブを2枚開き、どちらも webview の`ready`まで済ませる。 */
  async function openTwoChats(): Promise<{
    connection: FakeAppServerConnection;
    panelA: ReturnType<typeof __mock.lastCreatedPanel>;
    panelB: ReturnType<typeof __mock.lastCreatedPanel>;
  }> {
    const { manager, connection } = createManager();
    const openedA = manager.openNew('/workspace/root');
    await tick();
    const openedB = manager.openNew('/workspace/root');
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-A'));
    connection.resolveFirst('thread/start', threadStartResult('thread-B'));
    await openedA;
    await openedB;
    const panelA = __mock.createdPanels[__mock.createdPanels.length - 2];
    const panelB = __mock.createdPanels[__mock.createdPanels.length - 1];
    panelA?.webview.simulateMessage({ type: 'ready' });
    panelB?.webview.simulateMessage({ type: 'ready' });
    return { connection, panelA, panelB };
  }

  /** 指定した会話を上限で失敗させる（issue #1199で読むようにした`turn/completed`のstatus）。 */
  function failByUsageLimit(connection: FakeAppServerConnection, threadId: string): void {
    connection.notify('turn/started', {
      threadId,
      turn: { id: `turn-${threadId}` },
    });
    connection.notify('turn/completed', {
      threadId,
      turn: {
        id: `turn-${threadId}`,
        status: 'failed',
        error: {
          message: '上限に達しました',
          codexErrorInfo: 'usageLimitExceeded',
        },
      },
    });
  }

  type ResumeStatus = { enabled?: boolean; scheduledAt?: number } | undefined;

  function lastResumeStatus(panel: { webview: { sent: unknown[] } } | undefined): ResumeStatus {
    const messages = stateMessagesOf(panel);
    const last = messages[messages.length - 1];
    return (last?.state as unknown as { limitAutoResumeStatus?: ResumeStatus } | undefined)
      ?.limitAutoResumeStatus;
  }

  it('無効の間に止まった2会話は、片方のタブでONにすると両方に予約が入る', async () => {
    // `update`はネストして書くため、初期値もネストで置く（フラットなキーは`getNested`が
    // 先に拾い、トグルの書き込みを隠してしまう）
    __mock.setConfig('agent', { chat: { limitAutoResume: { enabled: false } } });
    const { connection, panelA, panelB } = await openTwoChats();
    failByUsageLimit(connection, 'thread-A');
    failByUsageLimit(connection, 'thread-B');
    await flushStatePosts();
    // 対照: 無効の間はどちらにも予約が無い
    expect(lastResumeStatus(panelA)?.scheduledAt).toBeUndefined();
    expect(lastResumeStatus(panelB)?.scheduledAt).toBeUndefined();

    panelA?.webview.simulateMessage({ type: 'toggleLimitAutoResume' });
    await tick();
    await flushStatePosts();

    // 操作していないタブにも、新しい状態通知を与えずに予約が入る
    expect(typeof lastResumeStatus(panelB)?.scheduledAt).toBe('number');
    expect(typeof lastResumeStatus(panelA)?.scheduledAt).toBe('number');
  });

  it('片方のタブでOFFにすると、もう片方の予約と表示も消える', async () => {
    const { connection, panelA, panelB } = await openTwoChats();
    failByUsageLimit(connection, 'thread-A');
    failByUsageLimit(connection, 'thread-B');
    await flushStatePosts();
    expect(typeof lastResumeStatus(panelB)?.scheduledAt).toBe('number');

    panelA?.webview.simulateMessage({ type: 'toggleLimitAutoResume' });
    await tick();
    await flushStatePosts();

    expect(lastResumeStatus(panelB)?.scheduledAt).toBeUndefined();
    expect(lastResumeStatus(panelB)?.enabled).toBe(false);
    // メニューのボタン（`limitAutoResume`メッセージ）も操作していないタブへ届く
    const toggles = (panelB?.webview.sent ?? []).filter(
      (m): m is { type: string; enabled: boolean } =>
        typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'limitAutoResume',
    );
    expect(toggles[toggles.length - 1]?.enabled).toBe(false);
  });
});

describe('secondaryや別の制限枠も自動再開の判定に使う（Issue #1212）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    __mock.setConfig('codex', {});
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function openChat(): Promise<{
    connection: FakeAppServerConnection;
    panel: ReturnType<typeof __mock.lastCreatedPanel>;
  }> {
    const { manager, connection } = createManager();
    const opened = manager.openNew('/workspace/root');
    await tick();
    connection.resolveFirst('thread/start', threadStartResult('thread-A'));
    await opened;
    const panel = __mock.lastCreatedPanel();
    panel?.webview.simulateMessage({ type: 'ready' });
    return { connection, panel };
  }

  /** 理由を運ばない失敗（古いCLIの`turn/failed`）。上限かどうかは`usage.limited`で決まる。 */
  function failWithoutReason(connection: FakeAppServerConnection): void {
    connection.notify('turn/started', { threadId: 'thread-A', turn: { id: 'turn-1' } });
    connection.notify('turn/failed', { threadId: 'thread-A', turn: { id: 'turn-1' } });
  }

  function scheduledAtOf(panel: { webview: { sent: unknown[] } } | undefined): number | undefined {
    const messages = stateMessagesOf(panel);
    const last = messages[messages.length - 1];
    return (
      last?.state as unknown as { limitAutoResumeStatus?: { scheduledAt?: number } } | undefined
    )?.limitAutoResumeStatus?.scheduledAt;
  }

  it('secondaryだけが上限でも予約が入る', async () => {
    const { connection, panel } = await openChat();
    connection.notify('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 20, windowDurationMins: 300 },
        secondary: { usedPercent: 100, windowDurationMins: 10080 },
      },
    });
    failWithoutReason(connection);
    await flushStatePosts();

    expect(typeof scheduledAtOf(panel)).toBe('number');
  });

  it('待ち時間はsecondaryのリセット時刻を基準にする', async () => {
    const { connection, panel } = await openChat();
    const primaryResetsAt = Math.floor(Date.now() / 1000) + 5 * 60;
    const secondaryResetsAt = Math.floor(Date.now() / 1000) + 2 * 3600;
    connection.notify('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: primaryResetsAt },
        secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: secondaryResetsAt },
      },
    });
    failWithoutReason(connection);
    await flushStatePosts();

    // 30秒の猶予（`LIMIT_AUTO_RESUME_GRACE_MS`）を足した時刻。primary基準なら5分後になる
    expect(scheduledAtOf(panel)).toBe(secondaryResetsAt * 1_000 + 30_000);
  });

  it('別のlimitIdが上限なら、余裕のある枠の通知が後から来ても予約は消えない', async () => {
    const { connection, panel } = await openChat();
    connection.notify('account/rateLimits/updated', {
      rateLimits: { limitId: 'codex-mini', primary: { usedPercent: 100, windowDurationMins: 300 } },
    });
    failWithoutReason(connection);
    await flushStatePosts();
    expect(typeof scheduledAtOf(panel)).toBe('number');

    connection.notify('account/rateLimits/updated', {
      rateLimits: { limitId: 'codex', primary: { usedPercent: 5, windowDurationMins: 300 } },
    });
    await flushStatePosts();

    expect(typeof scheduledAtOf(panel)).toBe('number');
  });

  describe('capabilitiesOf（Issue #2404）', () => {
    interface CapabilitiesEntry {
      cwd: string;
      session: { threadId: string | undefined };
      /** 会話の要求を送る接続（Issue #2427）。 */
      connection: FakeAppServerConnection;
    }
    type CapabilitiesResult = {
      launch: { ok: boolean; items?: Array<Record<string, unknown>>; warnings?: string[] };
      runtime: { ok: boolean; items?: Array<Record<string, unknown>>; warnings?: string[] };
    };

    async function readCapabilities(
      threadId: string | undefined,
      reply: (connection: FakeAppServerConnection) => void,
    ): Promise<CapabilitiesResult> {
      const { manager, connection } = createManager();
      const entry: CapabilitiesEntry = {
        cwd: '/workspace/root',
        session: { threadId },
        connection,
      };
      const pending = (
        manager as unknown as {
          capabilitiesOf: (e: CapabilitiesEntry) => Promise<CapabilitiesResult>;
        }
      ).capabilitiesOf(entry);
      await vi.waitFor(() => expect(connection.requests).toHaveLength(3));
      reply(connection);
      return pending;
    }

    const skillsResult = {
      data: [
        {
          skills: [
            { name: 'review', description: '', path: '/home/u/.codex/skills/review/SKILL.md' },
          ],
        },
      ],
    };

    it('一部の照会が失敗しても警告を添えて残りを表示する', async () => {
      const result = await readCapabilities('thread-1', (c) => {
        c.resolveFirst('config/read', {});
        c.rejectFirst('mcpServerStatus/list', 'サーバー一覧が取れません');
        c.resolveFirst('skills/list', skillsResult);
      });
      expect(result.launch.ok).toBe(true);
      expect(result.runtime.warnings).toContain('MCPサーバー: サーバー一覧が取れません');
      expect(result.launch.items?.some((i) => i['name'] === 'review')).toBe(true);
    });

    it('MCPもskillも失敗したらok:falseを返す', async () => {
      const result = await readCapabilities('thread-1', (c) => {
        c.resolveFirst('config/read', {});
        c.rejectFirst('mcpServerStatus/list', 'MCP失敗');
        c.rejectFirst('skills/list', 'skill失敗');
      });
      expect(result.launch.ok).toBe(false);
      expect(result.runtime.ok).toBe(false);
    });

    it('threadIdが未確定なら、会話に結び付かない状態である警告を足す', async () => {
      const result = await readCapabilities(undefined, (c) => {
        c.resolveFirst('config/read', {});
        c.resolveFirst('mcpServerStatus/list', { data: [] });
        c.resolveFirst('skills/list', skillsResult);
      });
      expect(result.runtime.warnings).toContain(
        'MCPサーバー: 会話がまだ始まっていないため、会話に結び付かない状態を表示しています',
      );
    });

    it('実行時のskillは候補と同じ一覧から作らず、確認中にして警告する', async () => {
      const result = await readCapabilities('thread-1', (c) => {
        c.resolveFirst('config/read', {});
        c.resolveFirst('mcpServerStatus/list', { data: [] });
        c.resolveFirst('skills/list', skillsResult);
      });
      const runtimeSkill = result.runtime.items?.find((i) => i['kind'] === 'skill');
      expect(runtimeSkill?.['state']).toBe('pending');
      expect(result.runtime.warnings).toContain(
        'スキル: Codexは会話ごとのスキル登録を返さないため、実行時の欄では確認中と表示します',
      );
    });
  });

  describe('省リソースの会話のskill選択（Issue #2337）', () => {
    const lastLowResource = (panel: (typeof __mock.createdPanels)[number]) =>
      panel.webview.sent.filter((m) => (m as { type?: string }).type === 'lowResource').at(-1) as {
        enabled: boolean;
        text: string;
      };

    const openReflexChat = async (isLowResource: boolean) => {
      __mock.setConfig('agent', { 'chat.reflex.enabled': true });
      const { manager, connection } = createManager();
      const values = new Map<string, unknown>();
      manager.setLowResourceSessions(
        new LowResourceSessionStore({
          get: <T>(key: string, fallback: T): T => (values.get(key) as T | undefined) ?? fallback,
          update: async (key: string, value: unknown): Promise<void> => {
            values.set(key, value);
          },
        }),
      );
      const opening = manager.openNew(
        '/workspace/a',
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        isLowResource,
      );
      await tick();
      const params = connection.requests.find((r) => r.method === 'thread/start')?.params as {
        config?: { skills?: unknown };
      };
      connection.resolveFirst('thread/start', threadStartResult('thread-low'));
      await opening;
      const internals = manager as unknown as {
        panels: Map<string, object>;
        skillSelectFor: (entry: object) => { enabled: boolean };
      };
      const isSelecting = (): boolean =>
        internals.skillSelectFor(internals.panels.get('thread-low')!).enabled;
      const panel = __mock.createdPanels.at(-1)!;
      const statusText = (): string => lastLowResource(panel).text;
      return { manager, connection, params, isSelecting, panel, statusText };
    };

    it('一覧を隠して始めた会話は、途中で省リソースにしてもskill選択を続ける', async () => {
      const { manager, params, isSelecting, panel, statusText } = await openReflexChat(false);
      expect(params.config?.skills).toEqual({ include_instructions: false });

      const internals = manager as unknown as {
        panels: Map<string, object>;
        skillJudgingSignal: (entry: object, sending: AbortSignal) => AbortSignal;
      };
      const judging = (): AbortSignal =>
        internals.skillJudgingSignal(
          internals.panels.get('thread-low')!,
          new AbortController().signal,
        );
      const running = judging();
      panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });
      expect(running.aborted).toBe(false);
      expect(judging().aborted).toBe(false);
      expect(isSelecting()).toBe(true);
      expect(statusText()).toContain('この会話では続けるもの: skill選択。');
    });

    it('一覧を隠した会話から分岐した先でも、skill選択を続ける', async () => {
      const { manager, connection, panel } = await openReflexChat(false);
      panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });
      const internals = manager as unknown as {
        panels: Map<string, object>;
        forkThread: (entry: object, turnId: undefined, title: string) => Promise<unknown>;
        skillSelectFor: (entry: object) => { enabled: boolean };
      };
      const source = internals.panels.get('thread-low')!;
      const forking = internals.forkThread(source, undefined, '分岐');
      await tick();
      connection.resolveFirst('thread/fork', threadStartResult('thread-fork'));
      expect(await forking).toBe('thread-fork');

      const opening = manager.openThread('thread-fork', '分岐', undefined);
      await tick();
      connection.resolveFirst('thread/resume', threadStartResult('thread-fork'));
      await opening;
      const forked = internals.panels.get('thread-fork')!;
      expect(internals.skillSelectFor(forked).enabled).toBe(true);
      const forkedPanel = __mock.createdPanels.at(-1)!;
      expect(forkedPanel).not.toBe(panel);
      forkedPanel.webview.simulateMessage({ type: 'ready' });
      expect(lastLowResource(forkedPanel).enabled).toBe(true);
    });

    it('一覧を隠した会話の脇道の質問でも、省リソースを継いでskill選択を続ける', async () => {
      const { manager, connection, panel } = await openReflexChat(false);
      panel.webview.simulateMessage({ type: 'setLowResource', enabled: true });
      const internals = manager as unknown as {
        panels: Map<string, object>;
        startSideQuestion: (entry: object, question: string) => Promise<void>;
        skillSelectFor: (entry: object) => { enabled: boolean };
      };
      void internals.startSideQuestion(internals.panels.get('thread-low')!, '質問');
      await tick();
      connection.resolveFirst('thread/fork', threadStartResult('thread-side'));
      await tick();

      expect(internals.skillSelectFor(internals.panels.get('thread-side')!).enabled).toBe(true);
      const sidePanel = __mock.createdPanels.at(-1)!;
      expect(sidePanel).not.toBe(panel);
      sidePanel.webview.simulateMessage({ type: 'ready' });
      const status = lastLowResource(sidePanel);
      expect(status.enabled).toBe(true);
      expect(status.text).toContain('この会話では続けるもの: skill選択。');
    });

    it('省リソースで始めた会話は、一覧を隠さずにskill選択を止める', async () => {
      const { params, isSelecting, panel, statusText } = await openReflexChat(true);
      expect(params.config?.skills).toBeUndefined();
      expect(isSelecting()).toBe(false);

      panel.webview.simulateMessage({ type: 'ready' });
      expect(statusText()).toMatch(/止めている補助処理: [^。]*skill選択/u);
    });
  });

  describe('Mission Controlのcapabilities応答の無害化（Issue #2404）', () => {
    const open = async () => {
      const env = createManager();
      const a = env.manager.openNew('/workspace/a');
      await tick();
      env.connection.resolveFirst('thread/start', threadStartResult('thread-a'));
      await a;
      return env;
    };
    const spyCapabilitiesOf = (manager: ChatViewManager) =>
      vi.spyOn(manager as unknown as { capabilitiesOf: () => Promise<unknown> }, 'capabilitiesOf');

    it('capabilitiesOfが例外を投げたら、メッセージ中のトークンを伏せて返す', async () => {
      const { manager } = await open();
      const token = `ghp_${'a'.repeat(36)}`;
      spyCapabilitiesOf(manager).mockRejectedValue(new Error(`失敗 ${token}`));
      const result = await manager.controlSessionAsync('thread-a', { kind: 'capabilities' });
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(token);
    });

    it('成功時も無害化を通し、改行入りの名前を1行にする', async () => {
      const { manager } = await open();
      const list = {
        ok: true,
        phase: 'launch',
        warnings: [],
        items: [{ name: 'a\nb', origin: 'o', kind: 'tool', state: 'available' }],
      };
      spyCapabilitiesOf(manager).mockResolvedValue({
        launch: list,
        runtime: { ...list, phase: 'runtime' },
        capturedAt: 1,
      });
      const result = await manager.controlSessionAsync('thread-a', { kind: 'capabilities' });
      expect(result.ok).toBe(true);
      const names = JSON.stringify(result);
      expect(names).not.toContain('\\n');
      expect(names).toContain('"name":"a b"');
    });
  });

  describe('子（subagent）の会話の全文（Issue #2438）', () => {
    const CHILD = 'thread-child';
    const open = async () => {
      const env = createManager();
      const a = env.manager.openNew('/workspace/a');
      await tick();
      env.connection.resolveFirst('thread/start', threadStartResult('thread-a'));
      await a;
      env.connection.notify('item/completed', {
        threadId: 'thread-a',
        item: {
          type: 'subAgentActivity',
          id: 'activity-1',
          kind: 'started',
          agentThreadId: CHILD,
          agentPath: 'root/child',
        },
      });
      await tick();
      return env;
    };
    const read = (manager: ChatViewManager, childId: string) =>
      manager.controlSessionAsync('thread-a', { kind: 'childHistory', childId, limit: 50 });
    const thread = (parentThreadId: string) => ({
      thread: {
        id: CHILD,
        parentThreadId,
        turns: [{ id: 't1', items: [{ type: 'agentMessage', id: 'm1', text: '子の報告' }] }],
      },
    });

    it('親の項目が指す子を`thread/read`で読み、依頼文が無いことも伝える', async () => {
      const { manager, connection } = await open();
      const pending = read(manager, CHILD);
      await tick();
      expect(connection.requests.find((r) => r.method === 'thread/read')?.params).toEqual({
        threadId: CHILD,
        includeTurns: true,
      });
      connection.resolveFirst('thread/read', thread('thread-a'));
      const history = (await pending).childHistory;
      expect(history).toMatchObject({
        ok: true,
        page: {
          messages: [{ role: 'agent', text: '子の報告' }],
          coverage: { requestMissing: true },
        },
      });
    });

    it('親に届いた報告（collabAgentToolCallのmessage）と同じ発言は、親にも表示とする', async () => {
      const { manager, connection } = await open();
      connection.notify('item/completed', {
        threadId: 'thread-a',
        item: {
          type: 'collabAgentToolCall',
          id: 'wait-1',
          tool: 'wait',
          status: 'completed',
          receiverThreadIds: [CHILD],
          agentsStates: {
            [CHILD]: { status: 'completed', message: '子の報告' },
            'thread-other': { status: 'completed', message: '別の子の報告\n途中経過\n以上' },
          },
        },
      });
      await tick();
      const pending = read(manager, CHILD);
      await tick();
      const items = [
        { type: 'agentMessage', id: 'm0', text: '途中経過' },
        { type: 'agentMessage', id: 'm1', text: '子の報告' },
      ];
      connection.resolveFirst('thread/read', {
        thread: { id: CHILD, parentThreadId: 'thread-a', turns: [{ id: 't1', items }] },
      });
      const history = (await pending).childHistory;
      expect(history?.ok && history.page.messages.map((m) => [m.text, m.inParent])).toEqual([
        ['途中経過', false],
        ['子の報告', true],
      ]);
    });

    it('親の会話に無い子は、CLIへ問い合わせずにdeniedにする', async () => {
      const { manager, connection } = await open();
      expect((await read(manager, 'thread-other')).childHistory).toMatchObject({ code: 'denied' });
      expect(connection.requests.some((r) => r.method === 'thread/read')).toBe(false);
    });

    it('応答の親が違えば、本文を返さずdeniedにする', async () => {
      const { manager, connection } = await open();
      const pending = read(manager, CHILD);
      await tick();
      connection.resolveFirst('thread/read', thread('thread-b'));
      const result = await pending;
      expect(result.childHistory).toMatchObject({ ok: false, code: 'denied' });
      expect(JSON.stringify(result)).not.toContain('子の報告');
    });

    it('CLIが失敗を返したらfailedにし、生のエラー文を出さない', async () => {
      const { manager, connection } = await open();
      const pending = read(manager, CHILD);
      await tick();
      const request = connection.requests.find((r) => r.method === 'thread/read');
      connection.reject(request?.id ?? -1, 'thread not loaded: /private/path');
      const result = await pending;
      expect(result.childHistory).toMatchObject({ ok: false, code: 'failed' });
      expect(JSON.stringify(result)).not.toContain('/private/path');
    });
  });
});
