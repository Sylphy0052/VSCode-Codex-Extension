import { UnreadNotifications } from '../../src/view/unreadNotifications';
import { setForkLinkSink } from '../../src/view/workHistoryRecorder';
import { createFakeClaudeSpawn } from '../integration/helpers/chat';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TakeoverOwners } from '../../src/takeover/owners';
import type { ClaudeSessionStore } from '../../src/claude/sessionStore';
import {
  ClaudeStreamSession,
  ControlTimeoutError,
  type ClaudeStreamOptions,
} from '../../src/claude/streamSession';
import { LoopController } from '../../src/loop/loopController';
import type { SideQuestionHistoryEntry } from '../../src/claude/control';
import { MAX_SIDE_QUESTION_HISTORY } from '../../src/claude/sideQuestion';
import type { Logger } from '../../src/log';
import type { FileSystemPort } from '../../src/session/ports';
import { FileMentionCatalog, type FileScanPort } from '../../src/provider/fileMentions';
import { MESSAGING_MCP_SERVER_NAME } from '../../src/orchestrator/messaging';
import type { TaskHandoffRequest, TaskSessionConfig } from '../../src/orchestrator/taskSession';
import { buildControlResponse } from '../../src/claude/control';
import { AutoModelStore } from '../../src/autoModelStore';
import { judgeTaskProfile, type TaskProfileReading } from '../../src/view/taskProfile';
import type { AutoModelRequest } from '../../src/view/sessionHub';
import { SessionModelSettingsStore } from '../../src/sessionModelSettings';
import type { McpServerView } from '../../src/provider/mcpServers';
import type { MementoLike } from '../../src/util/memento';
import { STATE_POST_INTERVAL_MS, type ChatActivity } from '../../src/view/chatShared';
import type { SettingsProvider } from '../../src/view/settingsProvider';
import {
  ManuallyNamedSessionStore,
  type SessionAutoNameHost,
} from '../../src/view/sessionAutoName';
import {
  buildClaudeChatPanelOptions,
  ClaudeChatViewManager,
  deriveTitle,
} from '../../src/view/claudeChatView';
import {
  __mock,
  commands as fakeCommands,
  Uri,
  ViewColumn,
  window as fakeWindow,
  workspace as fakeWorkspace,
  type FakeWebviewPanel,
} from '../mocks/vscode';

// ターン完了のたびに`refreshUsage()`が実CLI (`claude --print /usage`) を起動しないようにする。
// managerごとに使い捨ての`globalStorageDir`を渡すため、実物では間隔制御もロックも効かない。
vi.mock('../../src/claude/usageProbe', () => ({
  ClaudeUsageProbe: class {
    read(): Promise<undefined> {
      return Promise.resolve(undefined);
    }
  },
}));

// 依頼の範囲の照合（Issue #2735）は実CLIを起動するため、判定の呼び出しだけ差し替える。既定は通す
vi.mock('../../src/view/handoffGoalGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/view/handoffGoalGuard')>()),
  passesHandoffGoalGuard: () => Promise.resolve(true),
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

/** `@` のファイル候補。走査を伴わない最小のフェイクで足りる。 */
const fakeScanPort: FileScanPort = {
  scan: async () => [],
  readText: async () => undefined,
};
function fakeMentions(): FileMentionCatalog {
  return new FileMentionCatalog(fakeScanPort);
}

function fakeSettingsProvider(): SettingsProvider {
  const settings = {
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
  };
  return settings as unknown as SettingsProvider;
}

/**
 * `getName` / `rename` はMapで実体化する（issue #199）。ただの no-op スタブだと
 * 「保存してから読み直す」往復を検証するテストが書けないため。
 */
function fakeStore(overrides?: Partial<ClaudeSessionStore>): ClaudeSessionStore {
  const names = new Map<string, string>();
  const store = {
    resolveTranscriptPath: async (_sessionId: string): Promise<string | undefined> => undefined,
    resolveTranscriptPathOrThrow(sessionId: string): Promise<string | undefined> {
      return this.resolveTranscriptPath(sessionId);
    },
    knownTranscriptPath: () => undefined,
    resolveCwd: async () => undefined,
    getName: (sessionId: string) => names.get(sessionId),
    rename: async (sessionId: string, name: string) => {
      names.set(sessionId, name);
    },
    ...overrides,
  };
  return store as unknown as ClaudeSessionStore;
}

const EMPTY_TASK_CONFIG: TaskSessionConfig = { model: '', effort: '', approvalMode: '' };

/** `vscode.Memento` 互換のフェイク。実体はMapだけの単純な実装で足りる。 */
function fakeMemento(): MementoLike {
  const store = new Map<string, unknown>();
  return {
    get: <T>(key: string, defaultValue: T): T =>
      store.has(key) ? (store.get(key) as T) : defaultValue,
    update: (key: string, value: unknown): Thenable<void> => {
      store.set(key, value);
      return Promise.resolve();
    },
  };
}

function createManager(options?: {
  isTaskManagedThread?: (sessionId: string) => boolean;
  store?: ClaudeSessionStore;
  onActivity?: (activity: ChatActivity) => void;
  sessionSettings?: SessionModelSettingsStore;
  /** 引き継ぎのポインタファイル（Issue #1079）の置き場所。 */
  globalStorageDir?: string;
  /** タブ名の自動付け直し（Issue #1426）。 */
  autoName?: SessionAutoNameHost;
  /** 最初のresult前の分岐の保存先（Issue #2209）。 */
  pendingForks?: {
    get<T>(key: string, defaultValue: T): T;
    update(key: string, value: unknown): Thenable<void>;
  };
  /** transcriptの読み出し口（Issue #2210）。 */
  fs?: FileSystemPort;
  spawn?: ConstructorParameters<typeof ClaudeStreamSession>[6];
  limitResumeStore?: MementoLike;
}): {
  manager: ClaudeChatViewManager;
  store: ClaudeSessionStore;
} {
  const store = options?.store ?? fakeStore();
  const manager = new ClaudeChatViewManager(
    () => 'claude',
    options?.fs ?? fakeFileSystem,
    fakeMentions(),
    '/fake/claude-home',
    store,
    fakeSettingsProvider(),
    fakeLogger,
    options?.onActivity ?? (() => undefined),
    () => undefined,
    options?.isTaskManagedThread ?? (() => false),
    () => options?.spawn,
    options?.sessionSettings,
    options?.globalStorageDir ?? mkdtempSync(join(tmpdir(), 'claude-handoff-')),
    undefined,
    options?.autoName,
    undefined,
    undefined,
    options?.pendingForks,
    options?.limitResumeStore,
  );
  return { manager, store };
}

/**
 * `handleMessage` の `send` 分岐は非同期処理を待たずに戻るため、マイクロタスクを流す。
 *
 * `postState` の間引き（`STATE_POST_INTERVAL_MS`、issue #356）で予約に回った分もここで
 * 確定させる。フェイクタイマー越しに進めることで、実時間待ちによるCIの不安定化を避ける
 * （`chatViewManager.test.ts`の`flushStatePosts`と同じ理由）。
 */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(STATE_POST_INTERVAL_MS);
}

type StateItem = {
  id: string;
  detail?: string;
  text?: string;
  diffs?: { diff?: string; editReplace?: unknown }[];
};

type StateMessage = {
  type: string;
  state: { items: StateItem[]; [key: string]: unknown };
  /** 会話項目は差し分で届く（issue #356）。 */
  items?: { mode: string; items: StateItem[]; total: number };
};

/**
 * 送られた状態を、webviewが見るのと同じ形（その時点の全項目つき）へ戻す。
 *
 * 会話項目は差し分で送るため（issue #356）、`state.items` は空で届く。webview側の
 * `mergeItems`（実装は`stateDelta.ts`の`MERGE_ITEMS_SOURCE`）と同じ積み方をここで
 * 再現し、既存のテストが全項目を見られるようにする
 * （`chatViewManager.test.ts`の`stateMessagesOf`と同じ考え方）。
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
      // 実クライアントのmergeItems（stateDelta.tsのMERGE_ITEMS_SOURCE）が持つ安全弁と
      // 同じ検証。積み直した件数がtotalと合わなければbuildItemsDeltaの回帰であり、
      // 実クライアントはstateFull要求へ倒して黙って復旧するが、テストでは見逃さず落とす
      if (merged.length !== delta.total) {
        throw new Error(
          `postStateの差分でtotalが合わない（積み直し後${merged.length}件 / total${delta.total}件）`,
        );
      }
      return { ...m, state: { ...m.state, items: [...merged] } };
    });
}

/**
 * `ClaudeStreamSession.start` は実プロセスを起動する。パネル管理まわりのテストでは
 * 子プロセスの生死を気にしたくないため、呼ばれた引数だけを記録するフェイクに差し替える
 * （design.md §16.10の5「タスク単位の設定」は、この引数を見れば確かめられる）。
 */
function stubStart(): ClaudeStreamOptions[] {
  const calls: ClaudeStreamOptions[] = [];
  vi.spyOn(ClaudeStreamSession.prototype, 'start').mockImplementation(function (
    this: ClaudeStreamSession,
    options: ClaudeStreamOptions,
  ) {
    calls.push(options);
  });
  return calls;
}

/**
 * `stubStart`と同じく実プロセスは起動しないが、`this`（実際の`ClaudeStreamSession`
 * インスタンス）も併せて記録する。`receive()`を直接呼んでターンの完了を模すのに使う
 * （design.md §16.21のpauseLoop/resumeLoopの検証用）。
 */
function stubStartCapturing(): { calls: ClaudeStreamOptions[]; sessions: ClaudeStreamSession[] } {
  const calls: ClaudeStreamOptions[] = [];
  const sessions: ClaudeStreamSession[] = [];
  vi.spyOn(ClaudeStreamSession.prototype, 'start').mockImplementation(function (
    this: ClaudeStreamSession,
    options: ClaudeStreamOptions,
  ) {
    calls.push(options);
    sessions.push(this);
  });
  return { calls, sessions };
}

/** `checkMcpStatus`（design.md §16.21「ツールの可視性の確認」）を差し替える。 */
function stubMcpStatus(servers: McpServerView[] | undefined): void {
  vi.spyOn(ClaudeStreamSession.prototype, 'checkMcpStatus').mockResolvedValue(servers);
}

const initLine = (sessionId: string): string =>
  `${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`;
const resultLine = (): string => `${JSON.stringify({ type: 'result' })}\n`;
/** 発言テキスト1件分の`agentMessage`。`uuid`をそのまま項目idに使う（issue #356の間引きテスト用）。 */
const assistantTextLine = (uuid: string, text: string): string =>
  `${JSON.stringify({
    type: 'assistant',
    uuid,
    message: { id: uuid, content: [{ type: 'text', text }] },
  })}\n`;
/** `can_use_tool`制御要求（issue #286の承認待ち通知テスト用）。 */
const canUseToolLine = (
  requestId: string,
  toolName: string,
  input: Record<string, unknown> = {},
): string =>
  `${JSON.stringify({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: toolName, input },
  })}\n`;

describe('ClaudeChatViewManager', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('セッションの寿命をパネルから切り離す（design.md §16.10の4）', () => {
    it('タスク管理下のセッションはタブを閉じても追跡され続け、開き直しても再起動しない', async () => {
      const calls = stubStart();
      const { manager } = createManager();

      const task = await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      task.open({ preserveFocus: true });
      expect(calls).toHaveLength(1);

      __mock.lastCreatedPanel()?.dispose();

      const panelCountBefore = __mock.createdPanels.length;
      await manager.openThread(task.sessionId, 'task-a', '/workspace/root/task-a');

      // 既存のエントリが見つかったのでタブだけ作り直され、セッションは再起動しない
      expect(calls).toHaveLength(1);
      expect(__mock.createdPanels.length).toBe(panelCountBefore + 1);
    });

    it('人が手で開いた画面は、タブを閉じるとセッションが終わる', async () => {
      const calls = stubStart();
      const { manager } = createManager();

      await manager.openNew('/workspace/root');
      const sessionId = calls[calls.length - 1]?.sessionId;
      expect(sessionId).toBeDefined();

      __mock.lastCreatedPanel()?.dispose();

      await manager.openThread(sessionId as string, 'x', '/workspace/root');

      // 見つからず新規エントリとして作り直されるため、resume経由でstart()がもう一度呼ばれる
      expect(calls).toHaveLength(2);
    });
  });

  describe('自動引き継ぎの初期値の配線（Issue #1091）', () => {
    it('設定が未指定なら新しいセッションはONで始まる', async () => {
      const { sessions } = stubStartCapturing();
      const { manager } = createManager();

      await manager.openNew('/workspace/root');

      expect(sessions[0]?.getState().autoHandoff).toBe(true);
    });

    it('設定をOFFにすると新しいセッションはOFFで始まる', async () => {
      __mock.setConfig('agent', { 'autoHandoff.enabled': false });
      const { sessions } = stubStartCapturing();
      const { manager } = createManager();

      await manager.openNew('/workspace/root');

      expect(sessions[0]?.getState().autoHandoff).toBe(false);
    });
  });

  describe('ループを介さない1回きりの送信（TaskSession.send。design.md §16.23）', () => {
    it('本文をそのままCLIへ送る（promptTransformは通さない）', async () => {
      stubStart();
      const sent: string[] = [];
      vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue').mockImplementation((text: string) => {
        sent.push(text);
        return 'sent';
      });
      const { manager } = createManager();

      const task = await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      task.setPromptTransform((text) => `変換済み: ${text}`);
      task.send('進捗を教えて');

      expect(sent).toEqual(['進捗を教えて']);
    });

    it('作業記録には残さない（design.md §16.23「信頼境界」）', async () => {
      stubStart();
      vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue').mockImplementation(() => 'sent');
      const activities: ChatActivity[] = [];
      const { manager } = createManager({ onActivity: (a) => activities.push(a) });

      const task = await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      task.send('進捗を教えて');

      expect(activities).toHaveLength(0);
    });
  });

  describe('タスク単位の設定（design.md §16.10の5）', () => {
    it('タスクの設定がClaudeStreamSession.startへそのまま渡る', async () => {
      const calls = stubStart();
      const { manager } = createManager();

      await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: { model: 'task-model', effort: 'high', approvalMode: 'plan' },
        // Claudeにsandboxの概念は無いため無視される
        sandbox: 'workspace-write',
      });

      const call = calls[calls.length - 1];
      expect(call?.config).toEqual({
        model: 'task-model',
        effort: 'high',
        permissionMode: 'plan',
        // タスクオーケストレーションはエージェントの語彙を持たないため常に空文字
        agent: '',
        additionalArgs: [],
      });
    });

    it('researchOnlyの会話は、利用者の設定で許可済みの操作も素通しさせない（Issue #2622）', async () => {
      const calls = stubStart();
      const { manager } = createManager();

      await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: { model: 'm', effort: 'high', approvalMode: 'bypassPermissions' },
        sandbox: 'danger-full-access',
        researchOnly: true,
      });

      const config = calls[calls.length - 1]?.config;
      expect(config?.permissionMode).toBe('manual');
      const args = config?.additionalArgs ?? [];
      expect(args).toContain('--setting-sources=');
      expect(args).toContain('--strict-mcp-config');
      const tools = (args[args.indexOf('--tools') + 1] ?? '').split(',');
      expect(tools).toEqual(expect.arrayContaining(['Read', 'WebSearch']));
      for (const tool of ['Write', 'Edit', 'NotebookEdit', 'Agent', 'Task', 'WebFetch']) {
        expect(tools).not.toContain(tool);
      }
    });

    it.each([
      ['設定行の承認方法', { type: 'config', key: 'approvalMode', value: 'acceptEdits' }],
      ['設定行の「既定」', { type: 'config', key: 'approvalMode', value: '' }],
      ['承認レベル', { type: 'approvalLevel', level: 'auto' }],
      ['承認レベル（全承認）', { type: 'approvalLevel', level: 'full' }],
    ])(
      'researchOnlyの会話では、%sを変えても受け付けない（Issue #2622）',
      async (_name, message) => {
        stubStart();
        const applied = vi.spyOn(ClaudeStreamSession.prototype, 'setPermissionMode');
        const { manager } = createManager();
        const session = await manager.openTaskSession({
          cwd: '/workspace/root/task-a',
          config: { model: 'm', effort: 'high', approvalMode: 'manual' },
          sandbox: 'read-only',
          researchOnly: true,
        });
        session.open({ preserveFocus: true });

        await manager.simulateWebviewMessage(session.sessionId, message);
        await flush();

        const { panels } = manager as unknown as {
          panels: Map<string, { permissionMode: string }>;
        };
        expect(panels.get(session.sessionId)?.permissionMode).toBe('manual');
        expect(applied).not.toHaveBeenCalled();
        // 全承認の同意を求める前に断る
        expect(__mock.messages.warnings).toHaveLength(1);
        expect(__mock.messages.warnings.join()).toContain('承認方法は変えられません');
      },
    );

    it('タスクは安全でない組み合わせの確認ダイアログを経由しない（無人実行のため）', async () => {
      const calls = stubStart();
      const { manager } = createManager();

      await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: { model: '', effort: '', approvalMode: 'bypassPermissions' },
        sandbox: '',
      });

      expect(calls).toHaveLength(1);
      expect(__mock.messages.warnings).toHaveLength(0);
    });
  });

  describe('セッション単位のモデル設定（issue #844）', () => {
    it('変更を他セッションへ波及させず、同じsessionIdを開き直すと復元する', async () => {
      __mock.setConfig('claude', { model: 'global-model', effort: 'low' });
      const { calls, sessions } = stubStartCapturing();
      const sessionSettings = new SessionModelSettingsStore();
      const { manager } = createManager({ sessionSettings });

      const firstId = await manager.openNew('/workspace/root');
      expect(firstId).toBeDefined();
      sessions[0]?.receive(initLine(firstId as string));
      const firstPanel = __mock.lastCreatedPanel();

      await manager.simulateWebviewMessage(firstId as string, {
        type: 'config',
        key: 'model',
        value: 'session-model',
      });
      await manager.simulateWebviewMessage(firstId as string, {
        type: 'config',
        key: 'reasoningEffort',
        value: 'high',
      });
      await flush();

      const secondId = await manager.openNew('/workspace/root');
      expect(secondId).toBeDefined();
      sessions[1]?.receive(initLine(secondId as string));

      expect(calls[1]?.config).toMatchObject({ model: 'global-model', effort: 'low' });

      firstPanel?.dispose();
      await manager.openThread(firstId as string, 'A', '/workspace/root');

      expect(calls[2]?.config).toMatchObject({ model: 'session-model', effort: 'high' });
    });
  });

  describe('プロファイルの会話のモデル一覧（Issue #2427）', () => {
    const modelsResponse = (): string =>
      `${JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'init-models',
          response: { models: [{ value: 'profile-only', displayName: 'Profile Only' }] },
        },
      })}\n`;

    it('プロファイルの会話は自分のCLIが返した一覧を出し、既定の会話は全体の一覧のまま', async () => {
      const { sessions } = stubStartCapturing();
      const { manager } = createManager();

      const defaultId = await manager.openNew('/workspace/root');
      sessions[0]?.receive(initLine(defaultId as string));
      const defaultPanel = __mock.lastCreatedPanel();

      const profileSessionId = await manager.openNew('/workspace/root');
      const profileSession = sessions[1] as ClaudeStreamSession;
      profileSession.setProfile({
        id: 'p1',
        configDir: '/home/.claude/profiles/p1',
        settingsPath: '/home/.claude/settings.json',
      });
      profileSession.receive(initLine(profileSessionId as string));
      const profilePanel = __mock.lastCreatedPanel();

      defaultPanel?.webview.simulateMessage({ type: 'ready' });
      profilePanel?.webview.simulateMessage({ type: 'ready' });
      profileSession.receive(modelsResponse());
      await flush();

      const slugsOf = (panel: typeof profilePanel): string[] =>
        (
          stateMessagesOf(panel)
            .map((m) => (m.state as { settings?: { models?: { slug: string }[] } }).settings)
            .filter((x) => x !== undefined)
            .at(-1)?.models ?? []
        ).map((m) => m.slug);
      expect(slugsOf(profilePanel)).toEqual(['profile-only']);
      expect(slugsOf(defaultPanel)).toEqual([]);
      // 既定の会話のCLIが一覧を返しても、プロファイルの一覧には混ざらない
      sessions[0]?.receive(modelsResponse());
      expect(sessions[0]?.getAvailableModels()?.map((m) => m.slug)).toEqual(['profile-only']);
      expect(slugsOf(defaultPanel)).toEqual([]);
    });
  });

  describe('runのプロファイルで工程の会話を開く（Issue #2427）', () => {
    it('プロファイルを決められなければ、既定のアカウントへ落とさず開くのを失敗させる', async () => {
      const { calls } = stubStartCapturing();
      const { manager } = createManager();
      manager.setProfileStore({
        list: () => Promise.resolve([]),
        bindProfile: () => Promise.resolve({ ok: false, reason: '未登録' }),
        findDuplicateAccount: () => Promise.resolve(undefined),
      } as unknown as Parameters<typeof manager.setProfileStore>[0]);

      await expect(
        manager.openTaskSession({
          cwd: '/workspace/root/task-a',
          config: EMPTY_TASK_CONFIG,
          sandbox: '',
          claudeProfileId: 'gone',
        }),
      ).rejects.toThrow('プロファイルで会話を開けません');
      expect(calls).toHaveLength(0);
    });

    it('プロファイルを決められれば、そのプロファイルで工程の会話を開く', async () => {
      const { calls, sessions } = stubStartCapturing();
      const { manager } = createManager();
      // 既定のホーム（/fake/claude-home）は無いので、共有symlinkもauto-memoryの共有も作られない
      const configDir = mkdtempSync(join(tmpdir(), 'claude-profile-'));
      const profile = { id: 'p1', cli: 'claude', name: '試用', configDir };
      manager.setProfileStore({
        list: () => Promise.resolve([profile]),
        bindProfile: () => Promise.resolve({ ok: true, value: { profile, reauthRequired: false } }),
        findDuplicateAccount: () => Promise.resolve(undefined),
      } as unknown as Parameters<typeof manager.setProfileStore>[0]);

      await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        claudeProfileId: 'p1',
      });
      expect(calls).toHaveLength(1);
      expect(sessions[0]?.profileId).toBe('p1');
    });

    it.each([
      [true, 'Read,Glob,Grep,WebSearch'],
      [false, 'Bash,Read,Glob,Grep,WebSearch'],
    ])(
      '調べるだけの会話はプロファイルの--settingsを渡さず、noShell=%sなら使えるツールは%s（Issue #2923）',
      async (noShell, tools) => {
        const { calls, sessions } = stubStartCapturing();
        const { manager } = createManager();
        vi.spyOn(
          manager as unknown as { resolveProfileLaunchForTask: () => Promise<unknown> },
          'resolveProfileLaunchForTask',
        ).mockResolvedValue({
          id: 'p1',
          name: '試用',
          configDir: '/fake/profile',
          settingsPath: '/fake/claude-home/settings.json',
        });

        await manager.openTaskSession({
          cwd: '/workspace/root/task-a',
          config: EMPTY_TASK_CONFIG,
          sandbox: '',
          claudeProfileId: 'p1',
          researchOnly: true,
          noShell,
        });

        const args = calls[0]?.config.additionalArgs ?? [];
        expect(args[args.indexOf('--tools') + 1]).toBe(tools);
        const { profile } = sessions[0] as unknown as { profile?: { settingsPath?: string } };
        expect(profile).toMatchObject({ id: 'p1' });
        expect(profile?.settingsPath).toBeUndefined();
      },
    );

    it('プロファイルが無ければ今までどおり開く', async () => {
      const { calls, sessions } = stubStartCapturing();
      const { manager } = createManager();
      await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      expect(calls).toHaveLength(1);
      expect(sessions[0]?.profileId).toBeUndefined();
    });
  });

  describe('start_roadmap_orchestratorのプロファイル確認（Issue #2427）', () => {
    type Start = (args: {
      reason: string;
      profile?: string;
      roadmapIssueNumber?: number;
      goal?: undefined;
    }) => Promise<{ accepted: boolean; reason: string }>;

    const setup = async (): Promise<{
      manager: ReturnType<typeof createManager>['manager'];
      sessions: ClaudeStreamSession[];
      start: () => Start;
    }> => {
      const { sessions } = stubStartCapturing();
      const { manager } = createManager();
      const configDir = mkdtempSync(join(tmpdir(), 'claude-profile-'));
      const profile = { id: 'p1', cli: 'claude', name: '試用', configDir };
      manager.setProfileStore({
        list: () => Promise.resolve([profile]),
        bindProfile: () => Promise.resolve({ ok: true, value: { profile, reauthRequired: false } }),
        findDuplicateAccount: () => Promise.resolve(undefined),
      } as unknown as Parameters<typeof manager.setProfileStore>[0]);
      let captured: { startRoadmapOrchestrator?: Start } | undefined;
      manager.setSessionMessaging({
        register: (_provider: string, options: typeof captured) => {
          captured = options;
          return { bind: () => undefined, dispose: () => undefined };
        },
      } as unknown as Parameters<typeof manager.setSessionMessaging>[0]);
      await flush();
      return {
        manager,
        sessions: sessions as ClaudeStreamSession[],
        start: () => captured?.startRoadmapOrchestrator as Start,
      };
    };

    it('既定の会話から別のプロファイルで起動するなら確かめ、取り消せばコマンドを実行しない', async () => {
      const { manager, start } = await setup();
      await manager.openNew('/workspace/root');
      const before = __mock.executedCommands.length;
      __mock.showWarningMessageAnswer = undefined;
      const result = await start()({ reason: 'r', profile: 'p1' });
      expect(result).toMatchObject({ accepted: false });
      expect(result.reason).toContain('取り消しました');
      expect(__mock.executedCommands).toHaveLength(before);
    });

    it('確認で「起動する」を選べばコマンドへ進む', async () => {
      const { manager, start } = await setup();
      await manager.openNew('/workspace/root');
      const warn = vi.spyOn(fakeWindow, 'showWarningMessage');
      await start()({ reason: 'r', profile: 'p1' });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('既定のアカウント'),
        { modal: true },
        '起動する',
      );
      expect(warn.mock.calls[0]?.[0]).toContain('試用');
      expect(__mock.executedCommands).toContain('agent.taskRun.startRoadmapFromChat');
    });

    it('呼び出し元と同じプロファイルなら確認しない', async () => {
      const { manager, sessions, start } = await setup();
      await manager.openNew('/workspace/root');
      sessions[0]?.setProfile({ id: 'p1', configDir: '/x', settingsPath: '/s.json' });
      const warn = vi.spyOn(fakeWindow, 'showWarningMessage');
      await start()({ reason: 'r', profile: 'p1' });
      expect(warn).not.toHaveBeenCalled();
    });

    it('既定の会話から指定なしで起動するなら確認しない', async () => {
      const { manager, start } = await setup();
      await manager.openNew('/workspace/root');
      const warn = vi.spyOn(fakeWindow, 'showWarningMessage');
      await start()({ reason: 'r' });
      expect(warn).not.toHaveBeenCalled();
    });

    it('プロファイルの会話から指定なしで起動するなら、既定のアカウントへ移ることを確かめる', async () => {
      const { manager, sessions, start } = await setup();
      await manager.openNew('/workspace/root');
      sessions[0]?.setProfile({ id: 'p1', configDir: '/x', settingsPath: '/s.json' });
      const warn = vi.spyOn(fakeWindow, 'showWarningMessage');
      await start()({ reason: 'r' });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain('「既定のアカウント」');
      expect(warn.mock.calls[0]?.[0]).toContain('（試用）');
    });
  });

  describe('プロファイルの会話の使用率表示（Issue #2427）', () => {
    it('プロファイルの会話だけに、無害化した名前つきの使用率を載せる', async () => {
      const { sessions } = stubStartCapturing();
      const { manager } = createManager();
      // 未登録として返すので、CLIは起動しない（状態は「削除済み」になる）
      manager.setProfileStore({
        list: () =>
          Promise.resolve([{ id: 'p1', cli: 'claude', name: '試用\n偽の行', configDir: '/x' }]),
        bindProfile: () => Promise.resolve({ ok: false, reason: '未登録' }),
      } as unknown as Parameters<typeof manager.setProfileStore>[0]);
      await flush();

      const defaultId = await manager.openNew('/workspace/root');
      sessions[0]?.receive(initLine(defaultId as string));
      const defaultPanel = __mock.lastCreatedPanel();
      const profileId = await manager.openNew('/workspace/root');
      const profileSession = sessions[1] as ClaudeStreamSession;
      profileSession.setProfile({ id: 'p1', configDir: '/x', settingsPath: '/s.json' });
      profileSession.receive(initLine(profileId as string));
      const profilePanel = __mock.lastCreatedPanel();
      defaultPanel?.webview.simulateMessage({ type: 'ready' });
      profilePanel?.webview.simulateMessage({ type: 'ready' });
      profileSession.receive(userTextLine('u1', 'こんにちは'));
      profileSession.receive(
        `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: profileId })}\n`,
      );
      await flush();

      const usageOf = (panel: typeof profilePanel): unknown =>
        stateMessagesOf(panel)
          .map((m) => (m.state as { settings?: { profileUsage?: unknown } }).settings)
          .filter((x) => x !== undefined)
          .at(-1)?.profileUsage;
      expect(usageOf(defaultPanel)).toBeUndefined();
      const view = usageOf(profilePanel) as { name: string; status: string };
      expect(view.status).toBe('deleted');
      expect(view.name).not.toContain('\n');
    });
  });

  describe('タスク管理下スレッドの汎用復元除外（design.md §16.10の7）', () => {
    it('isTaskManagedThreadがtrueを返すスレッドはrestorePanelの対象から外れる', async () => {
      const { manager } = createManager({ isTaskManagedThread: (id) => id === 'session-task' });
      const panel = fakeWindow.createWebviewPanel('claude.chat', 'x', ViewColumn.Active, {});

      await manager.restorePanel(panel, { threadId: 'session-task' });

      expect(panel.disposed).toBe(true);
    });

    it('タスク管理下でないセッションは従来通り復元される', async () => {
      const calls = stubStart();
      const { manager } = createManager({ isTaskManagedThread: () => false });
      const panel = fakeWindow.createWebviewPanel('claude.chat', 'x', ViewColumn.Active, {});

      await manager.restorePanel(panel, { threadId: 'session-normal' });

      expect(panel.disposed).toBe(false);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.target).toEqual({ kind: 'resume', sessionId: 'session-normal' });
    });
  });

  describe('送信キー設定の配線（agent.chat.sendOn、issue #288）', () => {
    it('設定を読んでいなければ既定のctrlEnter扱いの文言のままになる', async () => {
      stubStart();
      const { manager } = createManager();

      await manager.openNew();

      const html = __mock.lastCreatedPanel()?.webview.html ?? '';
      expect(html).toContain('SEND_ON = "ctrlEnter"');
      expect(html).toContain('Ctrl+Enterで送信');
    });

    it('agent.chat.sendOnをenterにするとwebview側の定数とプレースホルダに反映される', async () => {
      __mock.setConfig('agent', { 'chat.sendOn': 'enter' });
      stubStart();
      const { manager } = createManager();

      await manager.openNew();

      const html = __mock.lastCreatedPanel()?.webview.html ?? '';
      expect(html).toContain('SEND_ON = "enter"');
      expect(html).toContain('Enterで送信、Shift+Enterで改行');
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

    it('設定を読んでいなければClaude Code側の実描画でも既定7つが表に残り、インポートを含む残りはメニューへ畳まれる', async () => {
      stubStart();
      const { manager } = createManager();

      await manager.openNew();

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

    it('agent.chat.composerButtonsをreview/workflowMenuに絞るとClaude Code側の実描画にも反映される', async () => {
      __mock.setConfig('agent', { 'chat.composerButtons': ['review', 'workflowMenu'] });
      stubStart();
      const { manager } = createManager();

      await manager.openNew();

      const html = __mock.lastCreatedPanel()?.webview.html ?? '';
      expect(isInOverflowMenu(html, 'review'), 'review は表にあるはず').toBe(false);
      expect(isInOverflowMenu(html, 'workflowMenu'), 'workflowMenu は表にあるはず').toBe(false);
      expect(isInOverflowMenu(html, 'attach'), 'attach は「…」メニューにあるはず').toBe(true);
      expect(isInOverflowMenu(html, 'claudeImport'), 'claudeImport は「…」メニューにあるはず').toBe(
        true,
      );
    });

    it('未知のIDを含む設定は既定へ丸められ、Claude Code側のロガーへ警告が出る', async () => {
      __mock.setConfig('agent', { 'chat.composerButtons': ['attach', 'nope'] });
      stubStart();
      const warnSpy = vi.spyOn(fakeLogger, 'warn');
      const { manager } = createManager();

      await manager.openNew();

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
      const calls = stubStart();
      const { manager } = createManager();

      await manager.openNew();

      expect(calls).toHaveLength(1);
      expect(calls[0]?.target).toEqual({ kind: 'new' });
      expect(__mock.lastCreatedPanel()).toBeDefined();
    });

    it('履歴から開く（openThread）は既に開いていればパネルを増やさない', async () => {
      const calls = stubStart();
      const { manager } = createManager();

      await manager.openThread('session-y', '既存セッション', '/workspace/root');
      const panelCountBefore = __mock.createdPanels.length;
      await manager.openThread('session-y', '既存セッション', '/workspace/root');

      expect(calls).toHaveLength(1);
      expect(__mock.createdPanels.length).toBe(panelCountBefore);
    });
  });

  describe('セッション全体のfork（issue #218、design.md §14.40）', () => {
    it('target.kind=forkで、起動前に決めた新idをsessionIdへ渡す（Issue #2209）', async () => {
      const calls = stubStart();
      const { manager } = createManager();

      await manager.openFork('origin-session-id', '元の会話 (fork)', '/workspace/root');

      expect(calls).toHaveLength(1);
      expect(calls[0]?.target).toEqual({ kind: 'fork', sessionId: 'origin-session-id' });
      const forkId = calls[0]?.sessionId;
      expect(forkId).toMatch(/^[0-9a-f-]{36}$/);
      expect(forkId).not.toBe('origin-session-id');
      expect(__mock.lastCreatedPanel()).toBeDefined();
    });

    it('分岐直後からpanelsのキーが新idで、同じ新idのopenThreadは既存タブへ移る', async () => {
      const calls = stubStart();
      const { manager } = createManager();

      await manager.openFork('origin-session-id', '元の会話 (fork)', '/workspace/root');
      const forkId = calls[0]?.sessionId;
      if (forkId === undefined) {
        throw new Error('分岐先のidが渡されていません');
      }
      const panelCount = __mock.createdPanels.length;

      await manager.openThread(forkId, '分岐先', '/workspace/root');

      expect(calls).toHaveLength(1);
      expect(__mock.createdPanels.length).toBe(panelCount);
    });

    it('元のタブが開いていれば、承認方法とmodel/effortを分岐先へ引き継ぐ（Issue #2209）', async () => {
      const calls = stubStart();
      const { manager } = createManager();
      await manager.openFork('origin-session-id', '元', '/workspace/root');
      const firstId = calls[0]?.sessionId as string;
      const panels = (
        manager as unknown as {
          panels: Map<string, { permissionMode: string; modelSettings: Record<string, unknown> }>;
        }
      ).panels;
      const source = panels.get(firstId);
      if (source === undefined) {
        throw new Error('元のタブがありません');
      }
      source.permissionMode = 'acceptEdits';
      source.modelSettings = { ...source.modelSettings, model: 'opus', effort: 'high' };

      await manager.openFork(firstId, '元 (fork)', '/workspace/root');
      const forkId = calls[1]?.sessionId as string;
      const forked = panels.get(forkId);

      expect(forked?.permissionMode).toBe('acceptEdits');
      expect(forked?.modelSettings).toMatchObject({ model: 'opus', effort: 'high' });
    });

    it.each([
      { planMode: true, expected: [[true, 'acceptEdits']] },
      { planMode: false, expected: [] },
    ])(
      '元のタブのplan modeが$planModeのとき、分岐先のsetPlanModeは$expected（Issue #2217）',
      async ({ planMode, expected }) => {
        const calls = stubStart();
        const setPlanMode = vi
          .spyOn(ClaudeStreamSession.prototype, 'setPlanMode')
          .mockImplementation(() => undefined);
        const { manager } = createManager();
        await manager.openFork('origin-session-id', '元', '/workspace/root');
        const firstId = calls[0]?.sessionId as string;
        const panels = (
          manager as unknown as {
            panels: Map<string, { permissionMode: string; session: { getState: () => unknown } }>;
          }
        ).panels;
        const source = panels.get(firstId);
        if (source === undefined) {
          throw new Error('元のタブがありません');
        }
        source.permissionMode = 'acceptEdits';
        vi.spyOn(source.session, 'getState').mockReturnValue({ planMode });
        setPlanMode.mockClear();

        await manager.openFork(firstId, '元 (fork)', '/workspace/root');

        expect(setPlanMode.mock.calls).toEqual(expected);
      },
    );

    it('元のタブが閉じていれば、元idの保存値（model/effort）を分岐先へ引き継ぐ', async () => {
      const calls = stubStart();
      const sessionSettings = new SessionModelSettingsStore();
      await sessionSettings.set('claude', 'closed-source', {
        model: 'saved-model',
        effort: 'high',
      });
      const { manager } = createManager({ sessionSettings });

      await manager.openFork('closed-source', '元 (fork)', '/workspace/root');
      const forkId = calls[0]?.sessionId as string;
      const panels = (
        manager as unknown as { panels: Map<string, { modelSettings: Record<string, unknown> }> }
      ).panels;

      expect(panels.get(forkId)?.modelSettings).toMatchObject({
        model: 'saved-model',
        effort: 'high',
      });
    });

    it('分岐先のタブ（統括画面と同じ新id）からさらに分岐でき、元idとして解決される', async () => {
      const calls = stubStart();
      const { manager } = createManager();
      await manager.openFork('origin-session-id', '元', '/workspace/root');
      const firstId = calls[0]?.sessionId as string;

      await manager.openFork(firstId, '孫', '/workspace/root');

      expect(calls[1]?.target).toEqual({ kind: 'fork', sessionId: firstId });
      expect(calls[1]?.sessionId).not.toBe(firstId);
    });

    it('復元した未確定の分岐は、分岐元の記録を読めなければ起動しない（Issue #2824）', async () => {
      const calls = stubStart();
      const memento = new Map<string, unknown>();
      const pendingForks = {
        get: <T>(key: string, fallback: T): T => (memento.get(key) as T | undefined) ?? fallback,
        update: (key: string, value: unknown): Promise<void> => {
          memento.set(key, value);
          return Promise.resolve();
        },
      };
      const { manager } = createManager({ pendingForks });
      await manager.openFork('origin-session-id', '元', '/workspace/root');
      const forkId = calls[0]?.sessionId as string;

      __mock.showWarningMessageAnswer = undefined;
      const { manager: reloaded } = createManager({
        pendingForks,
        // 分岐先の記録はまだ無い。読めないのは分岐元だけ
        store: fakeStore({
          resolveTranscriptPath: async (id) =>
            id === 'origin-session-id' ? '/t/origin.jsonl' : undefined,
        }),
        fs: { ...fakeFileSystem, forEachLine: async () => false },
      });
      const panel = fakeWindow.createWebviewPanel('claude.chat', 'x', ViewColumn.Active, {});
      await reloaded.restorePanel(panel, { threadId: forkId });

      expect(calls).toHaveLength(1);
      expect(__mock.messages.warnings.join()).toContain('会話の記録を読めませんでした');
      // 閉じると開き直せない分岐に、閉じるよう案内しない
      panel.webview.simulateMessage({ type: 'ready' });
      await vi.waitFor(() => expect(JSON.stringify(panel.webview.sent)).toContain('Reload Window'));
      expect(JSON.stringify(panel.webview.sent)).not.toContain('閉じてから開き直して');
    });

    it('復元した未確定の分岐は、元タブの承認方法を引き継ぐ', async () => {
      const calls = stubStart();
      const memento = new Map<string, unknown>();
      const pendingForks = {
        get: <T>(key: string, fallback: T): T => (memento.get(key) as T | undefined) ?? fallback,
        update: (key: string, value: unknown): Promise<void> => {
          memento.set(key, value);
          return Promise.resolve();
        },
      };
      const { manager } = createManager({ pendingForks });
      await manager.openFork('origin-session-id', '元', '/workspace/root');
      const firstId = calls[0]?.sessionId as string;
      type P = Map<string, { permissionMode: string }>;
      const source = (manager as unknown as { panels: P }).panels.get(firstId);
      if (source === undefined) {
        throw new Error('元のタブがありません');
      }
      source.permissionMode = 'acceptEdits';
      await manager.openFork(firstId, '孫', '/workspace/root');
      const forkId = calls[1]?.sessionId as string;

      const { manager: reloaded } = createManager({ pendingForks });
      const panel = fakeWindow.createWebviewPanel('claude.chat', 'x', ViewColumn.Active, {});
      await reloaded.restorePanel(panel, { threadId: forkId });

      const restored = (reloaded as unknown as { panels: P }).panels.get(forkId);
      expect(restored?.permissionMode).toBe('acceptEdits');
    });

    it('2本の分岐をほぼ同時に開いても、未確定の記録が両方残る', async () => {
      stubStart();
      const memento = new Map<string, unknown>();
      const pendingForks = {
        get: <T>(key: string, fallback: T): T => (memento.get(key) as T | undefined) ?? fallback,
        // 書き込みを遅らせ、読んで書き戻す更新が重なる状況を作る
        update: async (key: string, value: unknown): Promise<void> => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          memento.set(key, value);
        },
      };
      const { manager } = createManager({ pendingForks });

      await Promise.all([
        manager.openFork('a', 'A', '/workspace/root'),
        manager.openFork('b', 'B', '/workspace/root'),
      ]);

      const all = memento.get('claude.pendingForks') as Record<string, unknown>;
      expect(Object.keys(all)).toHaveLength(2);
    });

    it('分岐のタブは復元されない旨の案内を出さない', async () => {
      const { sessions } = stubStartCapturing();
      const { manager } = createManager();

      await manager.openFork('origin-session-id', '元の会話 (fork)', '/workspace/root');

      const items = sessions[0]?.getState().items ?? [];
      expect(items.find((i) => i.id.startsWith('forkNotice:'))).toBeUndefined();
    });

    it('最初のresult前に再読込で復元するときは、元idからの分岐で起動し直す', async () => {
      const calls = stubStart();
      const memento = new Map<string, unknown>();
      const pendingForks = {
        get: <T>(key: string, fallback: T): T => (memento.get(key) as T | undefined) ?? fallback,
        update: (key: string, value: unknown): Promise<void> => {
          memento.set(key, value);
          return Promise.resolve();
        },
      };
      const { manager } = createManager({ pendingForks });

      await manager.openFork('origin-session-id', '元の会話 (fork)', '/workspace/root');
      const forkId = calls[0]?.sessionId;
      if (forkId === undefined) {
        throw new Error('分岐先のidが渡されていません');
      }

      // 再読込を模して、同じ保存先を持つ新しいmanagerで復元する
      const restoreCalls = stubStart();
      const { manager: reloaded } = createManager({ pendingForks });
      const panel = fakeWindow.createWebviewPanel('claude.chat', 'x', ViewColumn.Active, {});
      await reloaded.restorePanel(panel, { threadId: forkId });

      expect(restoreCalls.at(-1)?.target).toEqual({
        kind: 'fork',
        sessionId: 'origin-session-id',
      });
      expect(restoreCalls.at(-1)?.sessionId).toBe(forkId);
    });

    it('cwd省略時はワークスペースフォルダを使う', async () => {
      const calls = stubStart();
      const { manager } = createManager();

      await manager.openFork('origin-session-id', '元の会話 (fork)', undefined);

      expect(calls).toHaveLength(1);
      expect(__mock.lastCreatedPanel()).toBeDefined();
    });
  });

  describe('会話の途中の発言から分岐・修正（resume-session-at、issue #333、Issue #2210、design.md §14.61）', () => {
    const ORIGIN = '00000000-0000-4000-8000-000000000000';
    const U1 = '11111111-1111-4111-8111-111111111111';
    const A1 = '22222222-2222-4222-8222-222222222222';
    const S1 = '33333333-3333-4333-8333-333333333333';
    const U2 = '44444444-4444-4444-8444-444444444444';
    const U3 = '55555555-5555-4555-8555-555555555555';
    const userEntry = (uuid: string, parentUuid: string | null, text: string): string =>
      JSON.stringify({
        type: 'user',
        uuid,
        parentUuid,
        message: { role: 'user', content: [{ type: 'text', text }] },
      });
    const TRANSCRIPT = [
      userEntry(U1, null, '最初の発言'),
      JSON.stringify({
        type: 'assistant',
        uuid: A1,
        parentUuid: U1,
        message: {
          id: 'm1',
          role: 'assistant',
          content: [{ type: 'text', text: '返答' }],
        },
      }),
      // 親はsystem行（hookの記録など）であることが多い
      JSON.stringify({
        type: 'system',
        subtype: 'stop_hook_summary',
        uuid: S1,
        parentUuid: A1,
      }),
      userEntry(U2, S1, '二番目の発言'),
    ];
    const COMPACTED = [
      ...TRANSCRIPT,
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb',
        parentUuid: null,
      }),
      userEntry(U3, 'cb', 'compactの後'),
    ];

    type PendingForks = {
      get<T>(key: string, defaultValue: T): T;
      update(key: string, value: unknown): Thenable<void>;
    };
    function memento(): PendingForks {
      const map = new Map<string, unknown>();
      return {
        get: <T>(key: string, fallback: T): T => (map.get(key) as T | undefined) ?? fallback,
        update: (key: string, value: unknown): Promise<void> => {
          map.set(key, value);
          return Promise.resolve();
        },
      };
    }

    function transcriptManager(lines: string[] = TRANSCRIPT, pendingForks?: PendingForks) {
      const store = fakeStore({
        resolveTranscriptPath: async () => '/home/user/.claude/x.jsonl',
      });
      const fs: FileSystemPort = {
        ...fakeFileSystem,
        // 空にすると、記録はあるのに読めない状態になる
        readTextFile: async () => (lines.length === 0 ? undefined : lines.join('\n')),
      };
      return createManager({
        store,
        fs,
        ...(pendingForks === undefined ? {} : { pendingForks }),
      });
    }

    /** 元のタブを開き、セッションidを確定させ、対象の発言を画面に載せて応答待ちでない状態にする。 */
    async function openOrigin(
      lines: string[] = TRANSCRIPT,
      pendingForks?: PendingForks,
      cwd = '/workspace/root',
    ) {
      const captured = stubStartCapturing();
      const send = vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue').mockReturnValue('sent');
      const { manager } = transcriptManager(lines, pendingForks);
      await manager.openThread(ORIGIN, '元', cwd);
      const originPanel = __mock.lastCreatedPanel();
      const origin = captured.sessions[0];
      if (origin === undefined) {
        throw new Error('元のセッションが記録されていません');
      }
      origin.receive(initLine(ORIGIN));
      origin.receive(`${userEntry(U2, S1, '二番目の発言')}\n`);
      origin.receive(resultLine());
      await flush();
      return { ...captured, send, manager, originPanel };
    }

    const sentOfType = (
      panel: { webview: { sent: unknown[] } } | undefined,
      type: string,
    ): Record<string, unknown>[] =>
      (panel?.webview.sent ?? []).filter(
        (m): m is Record<string, unknown> =>
          typeof m === 'object' && m !== null && (m as { type?: unknown }).type === type,
      );

    it('会話の記録を読めなければ、読めない理由を出して分岐しない（Issue #2824）', async () => {
      const lines = [...TRANSCRIPT];
      const { calls, manager, originPanel } = await openOrigin(lines);
      lines.length = 0;

      await manager.simulateWebviewMessage(ORIGIN, { type: 'fork', turnId: U2 });
      await vi.waitFor(() => {
        expect(sentOfType(originPanel, 'forkFailed')).toHaveLength(1);
      });

      expect(calls).toHaveLength(1);
      expect(__mock.messages.errors.join()).toContain('会話の記録を読めませんでした');
    });

    it('分岐は --resume-session-at に対象の親uuidを付けて新しいタブで開き、履歴を手前で切って本文を入力欄へ戻す', async () => {
      const { calls, manager, originPanel } = await openOrigin();

      await manager.simulateWebviewMessage(ORIGIN, { type: 'fork', turnId: U2 });
      await vi.waitFor(() => {
        expect(sentOfType(originPanel, 'forkFailed')).toEqual([{ type: 'forkFailed', turnId: U2 }]);
      });

      expect(calls).toHaveLength(2);
      expect(calls[1]?.target).toEqual({
        kind: 'fork',
        sessionId: ORIGIN,
        resumeSessionAt: S1,
      });
      expect(calls[1]?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
      const ids = (calls[1]?.initialItems ?? []).map((i) => i.id);
      expect(ids).toContain(U1);
      expect(ids).not.toContain(U2);
      const forkPanel = __mock.lastCreatedPanel();
      forkPanel?.webview.simulateMessage({ type: 'ready' });
      expect(sentOfType(forkPanel, 'insertComposerText')).toEqual([
        { type: 'insertComposerText', text: '二番目の発言' },
      ]);
      // 分岐ではeditResendResultを返さない
      expect(sentOfType(originPanel, 'editResendResult')).toEqual([]);
      manager.dispose();
    });

    it('分岐先の起動に失敗したらタブを閉じ、古いCLIなら更新を促す', async () => {
      const { sessions, manager } = await openOrigin();

      await manager.simulateWebviewMessage(ORIGIN, { type: 'fork', turnId: U2 });
      await vi.waitFor(() => {
        expect(sessions).toHaveLength(2);
      });
      const forkPanel = __mock.lastCreatedPanel();
      sessions[1]?.onForkLaunch?.({
        ok: false,
        reason: "error: unknown option '--resume-session-at'",
      });
      await vi.waitFor(() => {
        expect(forkPanel?.disposed).toBe(true);
      });
      expect(__mock.messages.errors.some((m) => m.includes('CLIを更新'))).toBe(true);
      manager.dispose();
    });

    it('editResendは起動できたら書き直した本文を送り、editResendResult ok=trueを返す', async () => {
      const { sessions, send, manager, originPanel } = await openOrigin();

      await manager.simulateWebviewMessage(ORIGIN, {
        type: 'editResend',
        turnId: U2,
        text: '書き直した本文',
      });
      await vi.waitFor(() => {
        expect(sessions).toHaveLength(2);
      });
      sessions[1]?.onForkLaunch?.({ ok: true });
      await vi.waitFor(() => {
        expect(sentOfType(originPanel, 'editResendResult')).toEqual([
          { type: 'editResendResult', ok: true },
        ]);
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(sentOfType(originPanel, 'forkFailed')).toHaveLength(1);
      expect(__mock.lastCreatedPanel()?.disposed).toBe(false);
      manager.dispose();
    });

    it('editResendで起動に失敗したらタブを閉じ、editResendResult ok=falseを返す', async () => {
      const { sessions, manager, originPanel } = await openOrigin();

      await manager.simulateWebviewMessage(ORIGIN, {
        type: 'editResend',
        turnId: U2,
        text: '書き直した本文',
      });
      await vi.waitFor(() => {
        expect(sessions).toHaveLength(2);
      });
      const forkPanel = __mock.lastCreatedPanel();
      sessions[1]?.onForkLaunch?.({
        ok: false,
        reason: 'No message found with message.uuid of: x',
      });
      await vi.waitFor(() => {
        expect(sentOfType(originPanel, 'editResendResult')).toEqual([
          { type: 'editResendResult', ok: false },
        ]);
      });
      expect(forkPanel?.disposed).toBe(true);
      expect(__mock.messages.errors.some((m) => m.includes('No message found'))).toBe(true);
      manager.dispose();
    });

    it('compactより前の発言からはタブを開かず理由を出す（editResendはok=false）', async () => {
      const { calls, manager, originPanel } = await openOrigin(COMPACTED);

      await manager.simulateWebviewMessage(ORIGIN, {
        type: 'editResend',
        turnId: U2,
        text: '書き直した本文',
      });
      await vi.waitFor(() => {
        expect(sentOfType(originPanel, 'editResendResult')).toEqual([
          { type: 'editResendResult', ok: false },
        ]);
      });
      expect(calls).toHaveLength(1);
      expect(__mock.messages.errors.some((m) => m.includes('compactより前'))).toBe(true);
      expect(sentOfType(originPanel, 'forkFailed')).toHaveLength(1);
      manager.dispose();
    });

    it('transcriptに無い発言からはタブを開かず理由を出す', async () => {
      const { calls, manager, originPanel } = await openOrigin();

      await manager.simulateWebviewMessage(ORIGIN, { type: 'fork', turnId: U3 });
      await vi.waitFor(() => {
        expect(sentOfType(originPanel, 'forkFailed')).toHaveLength(1);
      });
      expect(calls).toHaveLength(1);
      expect(__mock.messages.errors.some((m) => m.includes('見つけられない'))).toBe(true);
      manager.dispose();
    });

    it('最初の発言の書き直しは --resume-session-at を付けず新しい会話として開いて送る', async () => {
      const { calls, send, manager, originPanel } = await openOrigin();

      await manager.simulateWebviewMessage(ORIGIN, {
        type: 'editResend',
        turnId: U1,
        text: '最初から書き直す',
      });
      await vi.waitFor(() => {
        expect(sentOfType(originPanel, 'editResendResult')).toEqual([
          { type: 'editResendResult', ok: true },
        ]);
      });
      expect(calls).toHaveLength(2);
      expect(calls[1]?.target).toEqual({ kind: 'new' });
      expect(send).toHaveBeenCalledTimes(1);
      manager.dispose();
    });

    it('途中からの分岐を最初のresult前に再読込で復元するときも、同じ位置で切って起動する', async () => {
      const pendingForks = memento();
      const { calls, manager } = await openOrigin(TRANSCRIPT, pendingForks);
      await manager.simulateWebviewMessage(ORIGIN, { type: 'fork', turnId: U2 });
      await vi.waitFor(() => {
        expect(calls).toHaveLength(2);
      });
      const forkId = calls[1]?.sessionId;
      if (forkId === undefined) {
        throw new Error('分岐先のidが渡されていません');
      }
      await vi.waitFor(() => {
        expect(
          Object.keys(pendingForks.get<Record<string, unknown>>('claude.pendingForks', {})),
        ).toContain(forkId);
      });

      const { manager: reloaded } = transcriptManager(TRANSCRIPT, pendingForks);
      const panel = fakeWindow.createWebviewPanel('claude.chat', 'x', ViewColumn.Active, {});
      await reloaded.restorePanel(panel, { threadId: forkId });

      expect(calls.at(-1)?.target).toEqual({
        kind: 'fork',
        sessionId: ORIGIN,
        resumeSessionAt: S1,
      });
      expect(calls.at(-1)?.sessionId).toBe(forkId);
      expect((calls.at(-1)?.initialItems ?? []).map((i) => i.id)).not.toContain(U2);
      manager.dispose();
      reloaded.dispose();
    });

    it('分岐が確定したら、新しく開いた分岐も再読込で復元した分岐も分岐元との関係を記録へ渡す（Issue #2399）', async () => {
      const links: string[][] = [];
      setForkLinkSink((provider, parent, child) => links.push([provider, parent, child]));
      try {
        const pendingForks = memento();
        const { calls, sessions, manager } = await openOrigin(TRANSCRIPT, pendingForks);
        await manager.simulateWebviewMessage(ORIGIN, { type: 'fork', turnId: U2 });
        await vi.waitFor(() => {
          expect(calls).toHaveLength(2);
        });
        const forkId = calls[1]?.sessionId;
        if (forkId === undefined) {
          throw new Error('分岐先のidが渡されていません');
        }
        sessions[1]?.onForkSettled?.(forkId);
        expect(links).toEqual([['claude', ORIGIN, forkId]]);

        // 確定前に再読込した分岐は、復元した記録の分岐元と結ぶ
        await manager.simulateWebviewMessage(ORIGIN, { type: 'fork', turnId: U2 });
        await vi.waitFor(() => {
          expect(calls).toHaveLength(3);
        });
        const secondId = calls[2]?.sessionId;
        if (secondId === undefined) {
          throw new Error('2本目の分岐先のidが渡されていません');
        }
        await vi.waitFor(() => {
          expect(
            Object.keys(pendingForks.get<Record<string, unknown>>('claude.pendingForks', {})),
          ).toContain(secondId);
        });
        const { manager: reloaded } = transcriptManager(TRANSCRIPT, pendingForks);
        const panel = fakeWindow.createWebviewPanel('claude.chat', 'x', ViewColumn.Active, {});
        const before = sessions.length;
        await reloaded.restorePanel(panel, { threadId: secondId });
        // 復元した側のセッションで確定させる
        expect(sessions.length).toBe(before + 1);
        sessions.at(-1)?.onForkSettled?.(secondId);
        expect(links).toEqual([
          ['claude', ORIGIN, forkId],
          ['claude', ORIGIN, secondId],
        ]);
        manager.dispose();
        reloaded.dispose();
      } finally {
        setForkLinkSink(undefined);
      }
    });

    it.each(['success', 'cancel', 'failure'] as const)(
      'ファイルも戻す書き直しはrewind_filesで戻してから分岐先を開く: %s',
      async (scenario) => {
        const preview = vi
          .spyOn(ClaudeStreamSession.prototype, 'previewRewindFiles')
          .mockResolvedValue({
            ok: true,
            filesChanged: ['a.txt'],
            insertions: 1,
            deletions: 0,
            error: undefined,
          });
        const apply = vi
          .spyOn(ClaudeStreamSession.prototype, 'applyRewindFiles')
          .mockResolvedValue({
            ok: scenario !== 'failure',
            filesChanged: [],
            insertions: 0,
            deletions: 0,
            error: scenario === 'failure' ? 'conflict' : undefined,
          });
        const { sessions, send, manager, originPanel } = await openOrigin();
        if (scenario === 'cancel') __mock.showWarningMessageAnswer = undefined;

        await manager.simulateWebviewMessage(ORIGIN, {
          type: 'editResend',
          turnId: U2,
          text: 'revised',
          restoreFiles: true,
        });
        if (scenario === 'success') {
          await vi.waitFor(() => {
            expect(sessions).toHaveLength(2);
          });
          sessions[1]?.onForkLaunch?.({ ok: true });
        }
        await vi.waitFor(() => {
          expect(sentOfType(originPanel, 'editResendResult')).toEqual([
            { type: 'editResendResult', ok: scenario === 'success' },
          ]);
        });
        expect(preview).toHaveBeenCalledWith(U2);
        expect(apply).toHaveBeenCalledTimes(scenario === 'cancel' ? 0 : 1);
        expect(send).toHaveBeenCalledTimes(scenario === 'success' ? 1 : 0);
        expect(sessions).toHaveLength(scenario === 'success' ? 2 : 1);
        manager.dispose();
      },
    );

    it('応答中でも「ここから分岐」は分岐先を開き、元のタブへは何も送らない（Issue #2528）', async () => {
      const { calls, sessions, send, manager, originPanel } = await openOrigin();
      // `system init`でターンが始まり、応答中（busy）になる
      sessions[0]?.receive(initLine(ORIGIN));
      await flush();
      expect(sessions[0]?.getState().busy).toBe(true);

      await manager.simulateWebviewMessage(ORIGIN, { type: 'fork', turnId: U2 });
      await vi.waitFor(() => {
        expect(sentOfType(originPanel, 'forkFailed')).toEqual([{ type: 'forkFailed', turnId: U2 }]);
      });

      expect(calls).toHaveLength(2);
      expect(calls[1]?.target).toEqual({ kind: 'fork', sessionId: ORIGIN, resumeSessionAt: S1 });
      expect(send).not.toHaveBeenCalled();
      expect(__mock.messages.errors).toEqual([]);
      manager.dispose();
    });

    it('応答中のファイルを戻さない修正は分岐先へ本文を送り、元のタブの自動ループを止めない（Issue #2528）', async () => {
      const noteUserAction = vi.spyOn(LoopController.prototype, 'noteUserAction');
      const { sessions, send, manager, originPanel } = await openOrigin();
      sessions[0]?.receive(initLine(ORIGIN));
      await flush();

      await manager.simulateWebviewMessage(ORIGIN, {
        type: 'editResend',
        turnId: U2,
        text: 'revised',
      });
      await vi.waitFor(() => {
        expect(sessions).toHaveLength(2);
      });
      sessions[1]?.onForkLaunch?.({ ok: true });
      await vi.waitFor(() => {
        expect(sentOfType(originPanel, 'editResendResult')).toEqual([
          { type: 'editResendResult', ok: true },
        ]);
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(noteUserAction).not.toHaveBeenCalled();
      manager.dispose();
    });

    it('応答中にファイルも戻す修正は、タブを開かず・ファイルの確認も出さずに止める（Issue #2528）', async () => {
      const preview = vi.spyOn(ClaudeStreamSession.prototype, 'previewRewindFiles');
      const { sessions, send, manager, originPanel } = await openOrigin();
      sessions[0]?.receive(initLine(ORIGIN));
      await flush();

      await manager.simulateWebviewMessage(ORIGIN, {
        type: 'editResend',
        turnId: U2,
        text: 'revised',
        restoreFiles: true,
      });
      await vi.waitFor(() => {
        expect(sentOfType(originPanel, 'editResendResult')).toEqual([
          { type: 'editResendResult', ok: false },
        ]);
      });
      expect(sessions).toHaveLength(1);
      expect(preview).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(__mock.messages.errors).toContain('応答が終わってから分岐してください');
      manager.dispose();
    });

    it.each(['ok: false', '例外'])(
      'CLIが途中まで書いて失敗したら（%s）、人が保存したファイル以外を元へ返す（Issue #2429）',
      async (how) => {
        const cwd = mkdtempSync(join(tmpdir(), 'claude-rewind-'));
        const [byCli, byUser] = [join(cwd, 'a.txt'), join(cwd, 'b.txt')];
        writeFileSync(byCli, 'AIの編集後');
        writeFileSync(byUser, 'AIの編集後');
        const dispose = vi.fn();
        const watch = vi.spyOn(fakeWorkspace, 'onDidSaveTextDocument').mockReturnValue({ dispose });
        const result = { insertions: 0, deletions: 0, error: undefined };
        vi.spyOn(ClaudeStreamSession.prototype, 'previewRewindFiles').mockResolvedValue({
          ...result,
          ok: true,
          filesChanged: [byCli, byUser],
        });
        vi.spyOn(ClaudeStreamSession.prototype, 'applyRewindFiles').mockImplementation(async () => {
          writeFileSync(byCli, '元の内容');
          writeFileSync(byUser, '人の編集');
          watch.mock.calls[0]?.[0]({ uri: Uri.file(byUser) });
          if (how === '例外') throw new Error('crashed');
          return { ...result, ok: false, filesChanged: [], error: 'crashed' };
        });
        const { sessions, manager, originPanel } = await openOrigin(TRANSCRIPT, undefined, cwd);
        try {
          await manager.simulateWebviewMessage(ORIGIN, {
            type: 'editResend',
            turnId: U2,
            text: 'revised',
            restoreFiles: true,
          });
          await vi.waitFor(() => {
            expect(sentOfType(originPanel, 'editResendResult')).toEqual([
              { type: 'editResendResult', ok: false },
            ]);
          });
          expect(readFileSync(byCli, 'utf8')).toBe('AIの編集後');
          expect(readFileSync(byUser, 'utf8')).toBe('人の編集');
          expect(readdirSync(cwd).sort()).toEqual(['a.txt', 'b.txt']);
          const errors = __mock.messages.errors.filter((m) => m.includes('crashed。'));
          expect(errors).toEqual([expect.stringContaining('元へ返していません: b.txt')]);
          expect(sessions).toHaveLength(1);
          expect(dispose).toHaveBeenCalledTimes(1);
        } finally {
          manager.dispose();
          rmSync(cwd, { recursive: true, force: true });
        }
      },
    );

    describe('CLIに戻させる前の控え（Issue #2849）', () => {
      const ok = { ok: true, insertions: 0, deletions: 0, error: undefined };
      let cwd: string;
      let file: string;

      beforeEach(() => {
        cwd = mkdtempSync(join(tmpdir(), 'claude-spare-'));
        file = join(cwd, 'a.txt');
        writeFileSync(file, 'AIの編集後', { mode: 0o640 });
      });

      afterEach(() => {
        rmSync(cwd, { recursive: true, force: true });
      });

      const sparesIn = (dir: string) => readdirSync(dir).filter((f) => f.endsWith('.restore-tmp'));

      function stubRewind(files: string[], write: () => Partial<typeof ok> | undefined) {
        vi.spyOn(ClaudeStreamSession.prototype, 'previewRewindFiles').mockResolvedValue({
          ...ok,
          filesChanged: files,
        });
        return vi
          .spyOn(ClaudeStreamSession.prototype, 'applyRewindFiles')
          .mockImplementation(async () => ({ ...ok, filesChanged: [], ...write() }));
      }

      /** 会話の画面の「ここまで戻す」と、Mission Controlの巻き戻し。失敗の理由を返す。 */
      const routes = {
        会話の画面: async (manager: ClaudeChatViewManager) => {
          await manager.simulateWebviewMessage(ORIGIN, {
            type: 'editResend',
            turnId: U2,
            text: 'revised',
            restoreFiles: true,
          });
          await vi.waitFor(() => expect(__mock.messages.errors).not.toEqual([]));
          return __mock.messages.errors.join('\n');
        },
        'Mission Control': async (manager: ClaudeChatViewManager) => {
          await manager.controlSessionAsync(ORIGIN, { kind: 'rewindPreview', messageId: U2 });
          const result = await manager.controlSessionAsync(ORIGIN, {
            kind: 'rewind',
            messageId: U2,
          });
          return result.error ?? '';
        },
      };
      const names = Object.keys(routes) as (keyof typeof routes)[];

      it.each(names)(
        '%s: CLIが途中まで書いて失敗したら、控えの名前を移して返す（新しく書かない）',
        async (route) => {
          let spare = -1;
          stubRewind([file], () => {
            const [name] = sparesIn(cwd);
            spare = name === undefined ? -1 : statSync(join(cwd, name)).ino;
            writeFileSync(file, '元の');
            return { ok: false, error: '1 file failed' } as never;
          });
          const { manager } = await openOrigin(TRANSCRIPT, undefined, cwd);
          const error = await routes[route](manager);
          expect(error).toContain('1 file failed。 ファイルは戻す前の内容のままです');
          expect(readFileSync(file, 'utf8')).toBe('AIの編集後');
          expect(statSync(file).ino).toBe(spare);
          expect(statSync(file).mode & 0o777).toBe(0o640);
          expect(sparesIn(cwd)).toEqual([]);
          manager.dispose();
        },
      );

      it.each(names)('%s: 戻せたら、控えを残さない', async (route) => {
        let during = 0;
        stubRewind([file], () => {
          during = sparesIn(cwd).length;
          writeFileSync(file, '元の内容');
          return undefined;
        });
        const { manager } = await openOrigin(TRANSCRIPT, undefined, cwd);
        // 成功では通知が出ないので、終わりは待たずにファイルで見る
        void routes[route](manager).catch(() => undefined);
        await vi.waitFor(() => expect(readFileSync(file, 'utf8')).toBe('元の内容'));
        await vi.waitFor(() => expect(sparesIn(cwd)).toEqual([]));
        expect(during).toBe(1);
        manager.dispose();
      });

      it.each(names)(
        '%s: 控えを1件でも書けなければ、CLIに戻させず、書いた分の控えも消す',
        async (route) => {
          const locked = join(cwd, 'locked');
          mkdirSync(locked);
          writeFileSync(join(locked, 'b.txt'), 'AIの編集後');
          chmodSync(locked, 0o555);
          const apply = stubRewind([file, join(locked, 'b.txt')], () => undefined);
          const { manager } = await openOrigin(TRANSCRIPT, undefined, cwd);
          try {
            const error = await routes[route](manager);
            expect(error).toContain('控えを書けないため、ファイルを戻していません');
            expect(apply).not.toHaveBeenCalled();
            expect(sparesIn(cwd)).toEqual([]);
            expect(readFileSync(file, 'utf8')).toBe('AIの編集後');
          } finally {
            chmodSync(locked, 0o755);
            manager.dispose();
          }
        },
      );
    });

    it('ファイルを戻した後に分岐の起動が失敗したら、ファイルを元へ返しokを返さない（Issue #2429）', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'claude-fork-'));
      const file = join(cwd, 'a.txt');
      writeFileSync(file, 'AIの編集後');
      const result = { ok: true, insertions: 1, deletions: 0, error: undefined };
      vi.spyOn(ClaudeStreamSession.prototype, 'previewRewindFiles').mockResolvedValue({
        ...result,
        filesChanged: [file],
      });
      vi.spyOn(ClaudeStreamSession.prototype, 'applyRewindFiles').mockImplementation(async () => {
        writeFileSync(file, '元の内容');
        return { ...result, filesChanged: [] };
      });
      const { sessions, manager, originPanel } = await openOrigin(TRANSCRIPT, undefined, cwd);
      try {
        await manager.simulateWebviewMessage(ORIGIN, {
          type: 'editResend',
          turnId: U2,
          text: 'revised',
          restoreFiles: true,
        });
        await vi.waitFor(() => {
          expect(sessions).toHaveLength(2);
        });
        expect(readFileSync(file, 'utf8')).toBe('元の内容');
        sessions[1]?.onForkLaunch?.({ ok: false, reason: 'boom' });
        await vi.waitFor(() => {
          expect(sentOfType(originPanel, 'editResendResult')).toEqual([
            { type: 'editResendResult', ok: false },
          ]);
        });
        expect(readFileSync(file, 'utf8')).toBe('AIの編集後');
        const errors = __mock.messages.errors.filter((m) => m.includes('boom'));
        expect(errors).toEqual([expect.stringContaining('ファイルは戻す前の内容のままです')]);
      } finally {
        manager.dispose();
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    describe('会話とファイルをまとめて戻すときの分岐（Issue #2429）', () => {
      const U4 = '66666666-6666-4666-8666-666666666666';

      async function openSource(lines: string[] = TRANSCRIPT) {
        const opened = await openOrigin(lines);
        const source = opened.manager.restoreSource(ORIGIN);
        if (source === undefined) throw new Error('戻す会話が無い');
        return { ...opened, source };
      }

      it('起動の失敗がすぐ届けば、タブを閉じて例外で返し、後からの知らせは出さない', async () => {
        const { sessions, manager, source } = await openSource();
        const branch = await source.branch(U2);
        expect(sessions).toHaveLength(1);
        const onFailed = vi.fn();
        const failed = expect(branch.open(onFailed)).rejects.toThrow('boom');
        await vi.waitFor(() => {
          expect(sessions).toHaveLength(2);
        });
        sessions[1]?.onForkLaunch?.({ ok: false, reason: 'boom' });
        await failed;
        expect(onFailed).not.toHaveBeenCalled();
        expect(__mock.lastCreatedPanel()?.disposed).toBe(true);
        manager.dispose();
      });

      it('開いたと返した後に届いた起動の失敗は、onFailedで1回だけ知らせる', async () => {
        const { calls, sessions, send, manager, source } = await openSource();
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const onFailed = vi.fn();
          const opening = (await source.branch(U2)).open(onFailed);
          await vi.advanceTimersByTimeAsync(5_000);
          await opening;
          expect(calls[1]?.target).toEqual({
            kind: 'fork',
            sessionId: ORIGIN,
            resumeSessionAt: S1,
          });
          const forkPanel = __mock.lastCreatedPanel();
          forkPanel?.webview.simulateMessage({ type: 'ready' });
          expect(sentOfType(forkPanel, 'insertComposerText')).toEqual([
            { type: 'insertComposerText', text: '二番目の発言' },
          ]);
          expect(send).not.toHaveBeenCalled();
          expect(onFailed).not.toHaveBeenCalled();
          sessions[1]?.onForkLaunch?.({ ok: false, reason: 'boom' });
          await vi.advanceTimersByTimeAsync(0);
          expect(onFailed.mock.calls).toEqual([[expect.stringContaining('boom')]]);
          expect(forkPanel?.disposed).toBe(true);
        } finally {
          vi.useRealTimers();
          manager.dispose();
        }
      });

      it('compactより前の発言と記録に無い発言は、理由を付けて断り、何も開かない', async () => {
        const { sessions, manager, source } = await openSource([
          ...COMPACTED,
          userEntry(U4, U3, 'compactの後の2件目'),
        ]);
        expect(await source.check(U4)).toBeUndefined();
        expect(await source.check(U2)).toContain('compactより前');
        expect(await source.check(ORIGIN)).toContain('見つけられない');
        await expect(source.branch(U2)).rejects.toThrow('compactより前');
        await expect(source.branch(ORIGIN)).rejects.toThrow('見つけられない');
        expect(sessions).toHaveLength(1);
        manager.dispose();
      });

      it('最初の発言なら、分岐ではなく新しい会話を開く', async () => {
        const { calls, send, manager, source } = await openSource();
        await (await source.branch(U1)).open(vi.fn());
        expect(calls).toHaveLength(2);
        expect(calls[1]?.target).not.toMatchObject({ kind: 'fork' });
        expect(send).not.toHaveBeenCalled();
        manager.dispose();
      });
    });
  });

  describe('reloadSkillsForOpenSessions（issue #202、design.md TP-90）', () => {
    it('開いている会話それぞれのreloadSkillsを呼び、結果を会話に1行残す', async () => {
      const { calls, sessions } = stubStartCapturing();
      vi.spyOn(ClaudeStreamSession.prototype, 'reloadSkills')
        .mockResolvedValueOnce({
          ok: true,
          skills: [
            {
              key: 'zzz-temp',
              name: 'zzz-temp',
              description: '増えた一時skill',
              origin: 'user',
              originDetail: undefined,
              enabled: true,
              toggleable: false,
            },
          ],
          warnings: [],
        })
        .mockResolvedValueOnce({ ok: false, reason: 'Unsupported control request subtype' });
      const { manager } = createManager();

      await manager.openNew('/workspace/root');
      const firstPanel = __mock.lastCreatedPanel();
      await manager.openThread('session-y', '2つ目', '/workspace/root');
      const secondPanel = __mock.lastCreatedPanel();
      expect(calls).toHaveLength(2);
      firstPanel?.webview.simulateMessage({ type: 'ready' });
      secondPanel?.webview.simulateMessage({ type: 'ready' });

      await manager.reloadSkillsForOpenSessions();
      await flush();

      expect(sessions).toHaveLength(2);
      const firstMessages = stateMessagesOf(firstPanel);
      const firstItems = firstMessages[firstMessages.length - 1]?.state.items ?? [];
      expect(firstItems.some((i) => i.detail === '設定 ・ skillsを読み直しました（1件）')).toBe(
        true,
      );
      const secondMessages = stateMessagesOf(secondPanel);
      const secondItems = secondMessages[secondMessages.length - 1]?.state.items ?? [];
      expect(
        secondItems.some(
          (i) =>
            i.detail ===
            '設定 ・ skillsを読み直せませんでした: Unsupported control request subtype',
        ),
      ).toBe(true);
    });

    it('プロセスが無い（閉じている）会話にはreloadSkillsがundefinedを返し、何も書き込まない', async () => {
      stubStartCapturing();
      vi.spyOn(ClaudeStreamSession.prototype, 'reloadSkills').mockResolvedValue(undefined);
      const { manager } = createManager();
      await manager.openNew('/workspace/root');

      await expect(manager.reloadSkillsForOpenSessions()).resolves.toBeUndefined();
    });
  });

  describe('タスク間メッセージングのMCP設定・可視性確認（design.md §16.21、Issue #123）', () => {
    it('input.mcpを渡すと--mcp-configがadditionalArgsへ追加される（実測: type=http）', async () => {
      const calls = stubStart();
      const { manager } = createManager();

      await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        mcp: { url: 'http://127.0.0.1:12345/mcp/abc' },
      });

      const call = calls[calls.length - 1];
      expect(call?.config.additionalArgs).toEqual([
        '--mcp-config',
        JSON.stringify({
          mcpServers: {
            [MESSAGING_MCP_SERVER_NAME]: { type: 'http', url: 'http://127.0.0.1:12345/mcp/abc' },
          },
        }),
      ]);
    });

    it('input.mcpを渡さなければadditionalArgsは空のまま（後方互換）', async () => {
      const calls = stubStart();
      const { manager } = createManager();

      await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });

      expect(calls[calls.length - 1]?.config.additionalArgs).toEqual([]);
    });

    it('mcp_statusでサーバがconnectedならcheckMessagingToolVisible()はtrueを返す', async () => {
      stubStart();
      stubMcpStatus([
        {
          name: MESSAGING_MCP_SERVER_NAME,
          state: 'connected',
          toolCount: 2,
          version: '1',
          reason: undefined,
        },
      ]);
      const { manager } = createManager();

      const task = await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        mcp: { url: 'http://127.0.0.1:12345/mcp/abc' },
      });

      await expect(task.checkMessagingToolVisible()).resolves.toBe(true);
    });

    it('mcp_statusにサーバが現れない、またはconnectedでなければfalseを返す（runは止めない）', async () => {
      stubStart();
      stubMcpStatus(undefined);
      const { manager } = createManager();

      const task = await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
        mcp: { url: 'http://127.0.0.1:12345/mcp/abc' },
      });

      await expect(task.checkMessagingToolVisible()).resolves.toBe(false);
    });

    it('input.mcpを渡していなければ確認そのものを行わず常にtrueを返す', async () => {
      stubStart();
      const { manager } = createManager();

      const task = await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });

      await expect(task.checkMessagingToolVisible()).resolves.toBe(true);
    });
  });

  describe('pauseLoop/resumeLoop（design.md §16.21、Issue #123）', () => {
    it('pauseLoop()するとターンが終わっても継続指示を送らず、resumeLoop()で直ちに送る', async () => {
      const { sessions } = stubStartCapturing();
      const sendCalls: string[] = [];
      vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue').mockImplementation((text: string) => {
        sendCalls.push(text);
        return 'sent';
      });
      const { manager } = createManager();

      const task = await manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: EMPTY_TASK_CONFIG,
        sandbox: '',
      });
      const session = sessions[sessions.length - 1];
      if (session === undefined) {
        throw new Error('セッションが記録されていません');
      }

      task.runLoop({
        initialPrompt: '第1ターン',
        continuePrompt: '続けて',
        maxIterations: 5,
        condition: '',
      });
      // 初回指示（runLoop）とターン完了後の継続指示（1回）
      session.receive(initLine('s1'));
      session.receive(resultLine());
      expect(sendCalls).toEqual(['第1ターン', '続けて']);

      task.pauseLoop();
      session.receive(initLine('s1'));
      session.receive(resultLine());
      // 一時停止中はターンが終わっても継続指示を送らない
      expect(sendCalls).toEqual(['第1ターン', '続けて']);

      task.resumeLoop();
      expect(sendCalls).toEqual(['第1ターン', '続けて', '続けて']);
    });
  });
});

/**
 * 会話の名前変更（issue #199）。
 *
 * 表示用の名前は拡張機能側（`ClaudeSessionStore`）を正として持つ設計のため、CLIの応答を
 * 待たずに `store.rename` → `session.setName` の順で即座に反映されることを確かめる
 * （`renameActive` のJSDoc参照）。`session.receive(initLine(...))` で `system init` を
 * 直接流し込み、`stubStart` で実プロセスを起こさずに `threadId` だけ確定させる
 * （既存の pauseLoop/resumeLoop テストと同じ手法）。
 */
/** ユーザー発言1件分のstream-json行。 */
const userTextLine = (uuid: string, text: string): string =>
  `${JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] } })}\n`;

/**
 * タブ名の自動付け直し（Issue #1426）。要約のCLIは `autoName.run` で差し替え、実際には
 * 起こさない。
 */
describe('ClaudeChatViewManagerのタブ名の自動付け直し（Issue #1426）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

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

  async function openWithFirstTurn(
    manager: ClaudeChatViewManager,
    sessions: ClaudeStreamSession[],
    sessionId: string,
  ): Promise<ClaudeStreamSession> {
    await manager.openNew('/workspace/root');
    const session = sessions[sessions.length - 1];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    session.receive(initLine(sessionId));
    session.receive(userTextLine('u1', 'Issue #1426 のタブ名を実装して'));
    session.receive(assistantTextLine('a1', '実装します'));
    return session;
  }

  it('最初のターンが終わると要約した名前をストアとタブ名へ反映する', async () => {
    const { sessions } = stubStartCapturing();
    const store = fakeStore();
    const autoName = fakeAutoName(
      '{"issue": 1426, "mr": null, "pr": null, "slug": "タブ名の自動付け直し"}',
    );
    const { manager } = createManager({ store, autoName });

    const session = await openWithFirstTurn(manager, sessions, 'session-auto');
    session.receive(resultLine());

    await vi.waitFor(() => {
      expect(store.getName('session-auto')).toBe('#1426 タブ名の自動付け直し');
    });
    expect(autoName.prompts).toHaveLength(1);
    expect(autoName.prompts[0]).toContain('Issue #1426 のタブ名を実装して');
    await flush();
    expect(__mock.lastCreatedPanel()?.title).toContain('#1426 タブ名の自動付け直し');
  });

  it('手で名前を変えたセッションは付け直さない', async () => {
    const { sessions } = stubStartCapturing();
    const store = fakeStore();
    const autoName = fakeAutoName('{"issue": 1426, "slug": "自動の名前"}');
    const { manager } = createManager({ store, autoName });

    const session = await openWithFirstTurn(manager, sessions, 'session-manual');
    __mock.showInputBoxAnswer = '手で付けた名前';
    await manager.renameActive();
    expect(autoName.marks.has('claude:session-manual')).toBe(true);

    session.receive(resultLine());
    await flush();
    expect(autoName.prompts).toHaveLength(0);
    expect(store.getName('session-manual')).toBe('手で付けた名前');
  });

  it('保存を待つ間に会話が切り替わったら、今の会話のタブ名は変えない', async () => {
    const { sessions } = stubStartCapturing();
    const names = new Map<string, string>();
    const store = fakeStore({
      getName: (sessionId: string) => names.get(sessionId),
      rename: async (sessionId: string, name: string) => {
        sessions[sessions.length - 1]?.receive(initLine('session-next'));
        names.set(sessionId, name);
      },
    });
    const autoName = fakeAutoName('{"issue": 1426, "slug": "前の会話の名前"}');
    const { manager } = createManager({ store, autoName });

    const session = await openWithFirstTurn(manager, sessions, 'session-prev');
    session.receive(resultLine());

    await vi.waitFor(() => {
      expect(names.get('session-prev')).toBe('#1426 前の会話の名前');
    });
    await flush();
    expect(session.threadId).toBe('session-next');
    expect(session.getState().name).toBeUndefined();
  });

  it('設定で無効にすると付け直さない', async () => {
    __mock.setConfig('agent', { 'sessionAutoName.enabled': false });
    const { sessions } = stubStartCapturing();
    const autoName = fakeAutoName('{"issue": 1426, "slug": "自動の名前"}');
    const { manager } = createManager({ autoName });

    const session = await openWithFirstTurn(manager, sessions, 'session-off');
    session.receive(resultLine());
    await flush();
    expect(autoName.prompts).toHaveLength(0);
  });
});

describe('ClaudeChatViewManagerの名前変更（issue #199）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('名前変更は選択中の画面のタブ名と履歴一覧の名前解決に反映する', async () => {
    const { sessions } = stubStartCapturing();
    const store = fakeStore();
    const { manager } = createManager({ store });

    await manager.openNew('/workspace/root');
    const session = sessions[sessions.length - 1];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    session.receive(initLine('session-rename'));

    __mock.showInputBoxAnswer = '設計方針の相談';
    await manager.renameActive();

    // 拡張機能側のストアに保存され、次回以降の名前解決（getName）に反映される
    expect(store.getName('session-rename')).toBe('設計方針の相談');
    // タブ名も即座に追従する（`deriveTitle` が `state.name` を優先するため）。
    // `system init` 直後は`busy: true`（`streamJson.ts`）なので、実行中の印
    // （issue #286、design.md §14.55）が先頭に付く
    expect(__mock.lastCreatedPanel()?.title).toBe('* Claude Code: 設計方針の相談');
  });

  it('変更していない・空文字・キャンセルでは保存しない', async () => {
    const { sessions } = stubStartCapturing();
    const store = fakeStore();
    const { manager } = createManager({ store });

    await manager.openNew('/workspace/root');
    const session = sessions[sessions.length - 1];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    session.receive(initLine('session-cancel'));

    __mock.showInputBoxAnswer = undefined;
    await manager.renameActive();
    expect(store.getName('session-cancel')).toBeUndefined();

    __mock.showInputBoxAnswer = '   ';
    await manager.renameActive();
    expect(store.getName('session-cancel')).toBeUndefined();
  });

  it('アクティブな画面が無ければ案内を出すだけで何もしない', async () => {
    const { manager } = createManager();

    __mock.showInputBoxAnswer = '使われないはずの名前';
    await manager.renameActive();

    expect(__mock.messages.infos).toHaveLength(1);
  });
});

describe('ClaudeChatViewManagerの会話クリア（CLIの /clear 相当）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('いまの会話を閉じて、同じ作業フォルダで新しい会話を開き直す', async () => {
    const { calls, sessions } = stubStartCapturing();
    const { manager } = createManager();

    await manager.openNew('/workspace/root/sub');
    const session = sessions[sessions.length - 1];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    session.receive(initLine('session-old'));
    const oldPanel = __mock.lastCreatedPanel();

    await manager.clearActive();

    expect(oldPanel?.disposed).toBe(true);
    expect(calls).toHaveLength(2);
    // 作業フォルダは引き継ぐ。新しいセッションとして開き直す
    expect(calls[1]?.cwd).toBe('/workspace/root/sub');
    expect(calls[1]?.target).toEqual({ kind: 'new' });
    expect(calls[1]?.sessionId).not.toBe(calls[0]?.sessionId);
  });

  it('アクティブな画面が無ければ案内を出すだけで何もしない', async () => {
    const { calls } = stubStartCapturing();
    const { manager } = createManager();

    await manager.clearActive();

    expect(__mock.messages.infos).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });
});

describe('エディタの選択範囲の送り先（getActiveComposerTarget、issue #292）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('開いているタブが無ければundefined', () => {
    const { manager } = createManager();
    expect(manager.getActiveComposerTarget()).toBeUndefined();
  });

  it('insertComposerDraft（Issue #2180）はwebviewのreadyを待ってから入力欄へ入れる', async () => {
    stubStartCapturing();
    const { manager } = createManager();
    const id = await manager.openNew('/workspace/root');
    expect(id).toBeDefined();
    const panel = __mock.lastCreatedPanel();
    const inserted = (): unknown[] =>
      (panel?.webview.sent ?? []).filter(
        (m) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: unknown }).type === 'insertComposerText',
      );

    expect(manager.insertComposerDraft(id as string, '/gitlab-develop 作業')).toBe(true);
    // 読み込み前に送ると消えるので、まだ送らない
    expect(inserted()).toEqual([]);
    panel?.webview.simulateMessage({ type: 'ready' });
    expect(inserted()).toEqual([{ type: 'insertComposerText', text: '/gitlab-develop 作業' }]);
    // 読み込み済みならすぐ送り、二度目のreadyで繰り返さない
    expect(manager.insertComposerDraft(id as string, '次')).toBe(true);
    panel?.webview.simulateMessage({ type: 'ready' });
    expect(inserted()).toHaveLength(2);
    expect(manager.insertComposerDraft('missing', 'x')).toBe(false);
  });

  it('選択中の画面の入力欄へテキストを挿し込み、そのタブを表に出す', async () => {
    stubStartCapturing();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');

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

  it('activeSequenceは後からアクティブになったタブの方が大きい（Codex側との横断比較に使う）', async () => {
    stubStartCapturing();
    const { manager } = createManager();

    await manager.openNew('/workspace/root/a');
    const first = manager.getActiveComposerTarget();

    await manager.openNew('/workspace/root/b');
    const second = manager.getActiveComposerTarget();

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second?.activeSequence).toBeGreaterThan(first?.activeSequence as number);
  });
});

describe('deriveTitle（issue #199の名前解決順）', () => {
  const baseState = (
    overrides: Partial<Parameters<typeof deriveTitle>[0]> = {},
  ): Parameters<typeof deriveTitle>[0] =>
    ({
      items: [],
      name: undefined,
      ...overrides,
    }) as Parameters<typeof deriveTitle>[0];

  it('人が付けた名前があれば最優先で使う', () => {
    const state = baseState({
      name: '人が付けた名前',
      items: [{ kind: 'userMessage', id: '1', text: '最初の発言' } as never],
    });
    expect(deriveTitle(state)).toBe('Claude Code: 人が付けた名前');
  });

  it('人が付けた名前が無ければ最初の発言から作る', () => {
    const state = baseState({
      items: [{ kind: 'userMessage', id: '1', text: '設計を見直したい' } as never],
    });
    expect(deriveTitle(state)).toBe('Claude Code: 設計を見直したい');
  });

  it('どちらも無ければ undefined（タブ名は前の値のまま）', () => {
    expect(deriveTitle(baseState())).toBeUndefined();
  });

  // Issue #533の時点では chatView.ts 側が state.name !== '' で判定していて挙動が違った
  // （あちらは空白のみの名前をそのまま使った）。Issue #599 でこちらへ揃えたため、
  // これは相違点ではなく両者で同じ挙動になっている
  it('空白のみの名前は空文字扱いとなり、最初の発言から作る（Issue #599でchatView.tsと揃えた）', () => {
    const state = baseState({
      name: '   ',
      items: [{ kind: 'userMessage', id: '1', text: '最初の発言' } as never],
    });
    expect(deriveTitle(state)).toBe('Claude Code: 最初の発言');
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

  it('pinnedNameがあれば、人が付けた名前より優先する', () => {
    const state = baseState({
      name: '人が付けた名前',
      items: [{ kind: 'userMessage', id: '1', text: '最初の発言' } as never],
    });
    expect(deriveTitle(state, 'Claude Code: task-3')).toBe('Claude Code: task-3');
  });

  // pinnedNameは`buildSessionPanelTitle`が組み立てた完成形（ラベルを含む）なので、
  // ここでラベルを重ねない
  it('pinnedNameはそのまま使い、ラベルを重ねない', () => {
    expect(deriveTitle(baseState(), 'Claude Code: 衝突解決 task-9')).toBe(
      'Claude Code: 衝突解決 task-9',
    );
  });

  it('pinnedNameが空白のみなら無視して、次の優先度へ落ちる', () => {
    const state = baseState({ name: '人が付けた名前' });
    expect(deriveTitle(state, '   ')).toBe('Claude Code: 人が付けた名前');
  });

  it('pinnedNameが無ければ従来どおりの優先順位（人が手で開いた画面）', () => {
    const state = baseState({
      items: [{ kind: 'userMessage', id: '1', text: '設計を見直したい' } as never],
    });
    expect(deriveTitle(state, undefined)).toBe('Claude Code: 設計を見直したい');
  });
});

/**
 * 他エージェント（Codex／Gemini）からの設定インポート（issue #200、design.md TP-88）。
 *
 * control protocolに構造化API（Codex側の`externalAgentConfig/detect`相当）が無いことを
 * 実測済み（`streamSession.ts`の`importConfig`参照）のため、拡張機能が保証できるのは
 * 「確認ダイアログで何を・どこから・どこへを明示してから`/import`を送る」ことと
 * 「取り消したら何も送らない」ことだけ。この2点をここで検証する。
 */
describe('ClaudeChatViewManagerの他エージェント設定インポート（issue #200）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function openPanel(manager: ClaudeChatViewManager): Promise<FakeWebviewPanel | undefined> {
    await manager.openNew('/workspace/root');
    return __mock.lastCreatedPanel();
  }

  it('確認ダイアログで対象（Codex/Gemini→Claude Code）を明示してから/importを送る', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    const panel = await openPanel(manager);
    const session = sessions[0];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    const written: string[] = [];
    (
      session as unknown as {
        proc: {
          killed: boolean;
          stdin: { write: (line: string) => void; destroyed: boolean; writable: boolean };
        };
      }
    ).proc = {
      killed: false,
      stdin: { write: (line) => written.push(line), destroyed: false, writable: true },
    };

    panel?.webview.simulateMessage({ type: 'claudeImport' });
    await flush();

    expect(__mock.messages.warnings).toHaveLength(1);
    expect(__mock.messages.warnings[0]).toContain('Codex');
    expect(__mock.messages.warnings[0]).toContain('Gemini');
    expect(__mock.messages.warnings[0]).toContain('Claude Code');
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0]!.trim())).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '/import' }] },
    });
  });

  it('確認ダイアログをキャンセルすると何も送らない', async () => {
    stubStart();
    const { manager } = createManager();
    const panel = await openPanel(manager);
    __mock.showWarningMessageAnswer = undefined;

    panel?.webview.simulateMessage({ type: 'claudeImport' });
    await flush();

    // キャンセル時はimportConfig()自体を呼ばないため、未起動セッションでもエラーにならない
    expect(__mock.messages.errors).toEqual([]);
  });
});

/**
 * 追加クレジット（usage credits）の要求（issue #204、design.md §14.38）。
 *
 * `/usage-credits`は「管理者への要求」を伴いうるためimportConfigと同じく確認ダイアログを
 * 挟む（`streamSession.ts`の`requestUsageCredits`のJSDoc参照）。ここでは「確認してから
 * 送る」ことと「取り消したら何も送らない」ことを検証する。
 */
describe('ClaudeChatViewManagerの追加クレジット要求（issue #204）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function openPanel(manager: ClaudeChatViewManager): Promise<FakeWebviewPanel | undefined> {
    await manager.openNew('/workspace/root');
    return __mock.lastCreatedPanel();
  }

  it('確認ダイアログを経てから/usage-creditsを送る', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    const panel = await openPanel(manager);
    const session = sessions[0];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    const written: string[] = [];
    (
      session as unknown as {
        proc: {
          killed: boolean;
          stdin: { write: (line: string) => void; destroyed: boolean; writable: boolean };
        };
      }
    ).proc = {
      killed: false,
      stdin: { write: (line) => written.push(line), destroyed: false, writable: true },
    };

    panel?.webview.simulateMessage({ type: 'usageCreditsRequest' });
    await flush();

    expect(__mock.messages.warnings).toHaveLength(1);
    expect(__mock.messages.warnings[0]).toContain('usage-credits');
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0]!.trim())).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '/usage-credits' }] },
    });
  });

  it('確認ダイアログをキャンセルすると何も送らない', async () => {
    stubStart();
    const { manager } = createManager();
    const panel = await openPanel(manager);
    __mock.showWarningMessageAnswer = undefined;

    panel?.webview.simulateMessage({ type: 'usageCreditsRequest' });
    await flush();

    // キャンセル時はrequestUsageCredits()自体を呼ばないため、未起動セッションでもエラーにならない
    expect(__mock.messages.errors).toEqual([]);
  });
});

/**
 * CLI側のデバッグログを開く（issue #205、design.md §14.39）。
 *
 * `openDebugLog`はCLIへは何も送らないため確認ダイアログを挟まず、`debugLogCandidates`
 * （このセッション専用のログ→`latest`の順）を順に開けるか試す。開けたら会話に1行残し、
 * 全滅したら案内だけ出す（会話には何も残さない）。
 */
describe('ClaudeChatViewManagerのデバッグログを開く（issue #205）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('このセッション専用のログが開ければそれを開き、会話に記録を残す', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();
    const session = sessions[0];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    session.receive(initLine('session-abc'));
    __mock.setExistingTextDocumentPaths(['/fake/claude-home/debug/session-abc.txt']);

    panel?.webview.simulateMessage({ type: 'openDebugLog' });
    await flush();

    expect(__mock.openedTextDocumentPaths).toEqual(['/fake/claude-home/debug/session-abc.txt']);
    const items = session.getState().items;
    const last = items[items.length - 1];
    expect(last?.detail).toContain('/fake/claude-home/debug/session-abc.txt');
    expect(__mock.messages.infos).toEqual([]);
  });

  it('セッション専用のログが無ければlatestへフォールバックする', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();
    const session = sessions[0];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    session.receive(initLine('session-abc'));
    // session-abc.txtは無く、latestだけ存在する状態を再現する
    __mock.setExistingTextDocumentPaths(['/fake/claude-home/debug/latest']);

    panel?.webview.simulateMessage({ type: 'openDebugLog' });
    await flush();

    expect(__mock.openedTextDocumentPaths).toEqual(['/fake/claude-home/debug/latest']);
  });

  it('候補が全部無ければ案内を出し、会話には何も残さない', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();
    const session = sessions[0];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    const itemsBefore = session.getState().items.length;

    panel?.webview.simulateMessage({ type: 'openDebugLog' });
    await flush();

    expect(__mock.openedTextDocumentPaths).toEqual([]);
    expect(__mock.messages.infos).toHaveLength(1);
    expect(session.getState().items.length).toBe(itemsBefore);
  });
});

/**
 * `/debug`の送信（issue #205、design.md §14.39）。
 *
 * `/usage-credits`と同じく実モデルが動き課金・ツール実行（承認カード）を伴いうるため、
 * `confirmDebugCommand`で必ず確認してから送る。
 */
describe('ClaudeChatViewManagerの/debug送信（issue #205）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('確認ダイアログを経てから/debugを送る', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();
    const session = sessions[0];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    const written: string[] = [];
    (
      session as unknown as {
        proc: {
          killed: boolean;
          stdin: { write: (line: string) => void; destroyed: boolean; writable: boolean };
        };
      }
    ).proc = {
      killed: false,
      stdin: { write: (line) => written.push(line), destroyed: false, writable: true },
    };

    panel?.webview.simulateMessage({ type: 'debugCommand' });
    await flush();

    expect(__mock.messages.warnings).toHaveLength(1);
    expect(__mock.messages.warnings[0]).toContain('/debug');
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0]!.trim())).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '/debug' }] },
    });
  });

  it('確認ダイアログをキャンセルすると何も送らない', async () => {
    stubStart();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();
    __mock.showWarningMessageAnswer = undefined;

    panel?.webview.simulateMessage({ type: 'debugCommand' });
    await flush();

    // キャンセル時はsendDebugCommand()自体を呼ばないため、未起動セッションでもエラーにならない
    expect(__mock.messages.errors).toEqual([]);
  });
});

/**
 * 会話の1行要約（issue #203、design.md §14.36）。
 *
 * compact/importConfigと違って会話を壊したり書き込みが起きたりしないため、確認ダイアログを
 * 挟まず、Webviewから届いた `recap` メッセージをそのまま `/recap` の発言送信へつなぐだけで
 * よい（`streamSession.ts` の `recap` のJSDoc参照）。ここでは「確認なしで即座に送る」ことを
 * 検証する。
 */
describe('ClaudeChatViewManagerの会話要約（issue #203）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('確認なしで/recapを送る', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();
    const session = sessions[0];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    const written: string[] = [];
    (
      session as unknown as {
        proc: {
          killed: boolean;
          stdin: { write: (line: string) => void; destroyed: boolean; writable: boolean };
        };
      }
    ).proc = {
      killed: false,
      stdin: { write: (line) => written.push(line), destroyed: false, writable: true },
    };

    panel?.webview.simulateMessage({ type: 'recap' });
    await flush();

    expect(__mock.messages.warnings).toHaveLength(0);
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0]!.trim())).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '/recap' }] },
    });
  });

  it('セッションが起動していなければエラーとして報告する', async () => {
    stubStart();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();

    panel?.webview.simulateMessage({ type: 'recap' });
    await flush();

    expect(__mock.messages.errors).toHaveLength(1);
  });
});

/**
 * 自動圧縮の窓サイズ（issue #201、design.md §14.37）。
 *
 * recapと同じく壊れる操作ではないため確認ダイアログを挟まず、Webviewから届いた
 * `autocompactWindow` メッセージをそのまま `setAutocompactWindow` へつなぐだけでよい
 * （`streamSession.ts` の `setAutocompactWindow` のJSDoc参照）。
 */
describe('ClaudeChatViewManagerの自動圧縮窓サイズ設定（issue #201）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function attachFakeProc(session: ClaudeStreamSession): string[] {
    const written: string[] = [];
    (
      session as unknown as {
        proc: {
          killed: boolean;
          stdin: { write: (line: string) => void; destroyed: boolean; writable: boolean };
        };
      }
    ).proc = {
      killed: false,
      stdin: { write: (line) => written.push(line), destroyed: false, writable: true },
    };
    return written;
  }

  it('確認なしで空文字を問い合わせとして/autocompactを送る', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();
    const session = sessions[0];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    const written = attachFakeProc(session);

    panel?.webview.simulateMessage({ type: 'autocompactWindow', window: '' });
    await flush();

    expect(__mock.messages.warnings).toHaveLength(0);
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0]!.trim())).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '/autocompact' }] },
    });
  });

  it('値を渡すと/autocompact <値>を送る', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();
    const session = sessions[0];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    const written = attachFakeProc(session);

    panel?.webview.simulateMessage({ type: 'autocompactWindow', window: '300000' });
    await flush();

    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0]!.trim())).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '/autocompact 300000' }] },
    });
  });

  it('セッションが起動していなければエラーとして報告する', async () => {
    stubStart();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();

    panel?.webview.simulateMessage({ type: 'autocompactWindow', window: 'auto' });
    await flush();

    expect(__mock.messages.errors).toHaveLength(1);
  });
});

describe('ワークフローの導線（issue #250）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    __mock.setConfig('claude', {});
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ワークフローボタンを押すとagent.workflows.menuを実行する', async () => {
    stubStart();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();

    panel?.webview.simulateMessage({ type: 'workflowMenu' });
    await flush();

    expect(__mock.executedCommands).toContain('agent.workflows.menu');
  });

  it('三点メニューのチームモード開始からagent.workflows.teamを実行する', async () => {
    stubStart();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();

    panel?.webview.simulateMessage({ type: 'teamWorkflow' });
    await flush();

    expect(__mock.executedCommands).toContain('agent.workflows.team');
  });

  it('三点メニューのワークフローViewからagent.workflows.viewを実行する', async () => {
    stubStart();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();

    panel?.webview.simulateMessage({ type: 'workflowView' });
    await flush();

    expect(__mock.executedCommands).toContain('agent.workflows.view');
  });

  it('前のセッションを帯へ送り、入口からその会話の年表を開く（Issue #2742）', async () => {
    const { calls, sessions } = stubStartCapturing();
    const { manager } = createManager();
    const asked: string[] = [];
    manager.setLineageOriginReader(async (sessionId) => {
      asked.push(sessionId);
      return { kind: 'handoff', generation: 2 };
    });
    await manager.openNew();
    const sessionId = String(calls[0]?.sessionId);
    sessions[0]?.receive(initLine(sessionId));
    await flush();

    expect(asked).toEqual([sessionId]);
    const executed = vi.spyOn(fakeCommands, 'executeCommand');
    const panel = __mock.lastCreatedPanel();
    expect(panel?.webview.sent).toContainEqual({
      type: 'lineageOrigin',
      origin: { kind: 'handoff', generation: 2 },
    });
    panel?.webview.simulateMessage({ type: 'openLineage', focus: 'parent' });
    panel?.webview.simulateMessage({ type: 'openLineage', focus: 'elsewhere' });
    await flush();

    expect(executed.mock.calls.filter(([id]) => id === 'agent.missionControl.open')).toEqual([
      ['agent.missionControl.open', { ref: `claude:${sessionId}`, focus: 'parent' }],
    ]);
  });

  it('三点メニューのMission Controlからagent.missionControl.openを実行する', async () => {
    stubStart();
    const { manager } = createManager();
    await manager.openNew();

    __mock.lastCreatedPanel()?.webview.simulateMessage({ type: 'missionControl' });
    await flush();

    expect(__mock.executedCommands).toContain('agent.missionControl.open');
  });

  it('セッションが起動していなくてもエラーにしない（会話と独立した操作のため）', async () => {
    stubStart();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();

    panel?.webview.simulateMessage({ type: 'workflowMenu' });
    await flush();

    expect(__mock.messages.errors).toHaveLength(0);
  });
});

describe('タブ名の状態表示・通知（issue #286、design.md §14.55）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    __mock.setConfig('agent', {});
    vi.restoreAllMocks();
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('承認待ちはタブ名の先頭に ! が付く', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();

    const task = await manager.openTaskSession({
      cwd: '/workspace/root/task-a',
      config: EMPTY_TASK_CONFIG,
      sandbox: '',
    });
    task.open({ preserveFocus: true });
    const session = sessions[sessions.length - 1];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }

    session.receive(canUseToolLine('req-1', 'Bash', { command: 'ls' }));
    await flush();

    expect(__mock.lastCreatedPanel()?.title).toBe('! Claude Code');
  });

  async function openHiddenTaskPanel(): Promise<{
    session: ClaudeStreamSession;
    task: Awaited<ReturnType<ClaudeChatViewManager['openTaskSession']>>;
  }> {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();

    const task = await manager.openTaskSession({
      cwd: '/workspace/root/task-a',
      config: EMPTY_TASK_CONFIG,
      sandbox: '',
    });
    task.open({ preserveFocus: true });
    const session = sessions[sessions.length - 1];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    // 既定では作られた直後のパネルは`visible: true`。「背面タブ」を模すため
    // 明示的に見えない状態へ切り替える
    __mock.lastCreatedPanel()?.simulateVisibilityChange(false);
    return { session, task };
  }

  it('非表示のタブで承認待ちになった直後に通知が1回出て、開くでタブを表示する', async () => {
    const { session } = await openHiddenTaskPanel();

    session.receive(canUseToolLine('req-1', 'Bash', { command: 'ls' }));
    await flush();

    expect(__mock.messages.infos).toHaveLength(1);
    expect(__mock.messages.infos[0]).toContain('コマンドの実行を許可しますか');

    // 既定（AUTO_CONFIRM）は通知の最初のボタン（「開く」）を選んだ扱いになる
    await flush();
    expect(__mock.lastCreatedPanel()?.revealCount).toBeGreaterThan(0);
  });

  it('タブが見えている間は通知を出さない', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    const task = await manager.openTaskSession({
      cwd: '/workspace/root/task-a',
      config: EMPTY_TASK_CONFIG,
      sandbox: '',
    });
    task.open({ preserveFocus: true });
    const session = sessions[sessions.length - 1];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    // simulateVisibilityChangeを呼ばないため visible: true のまま

    session.receive(canUseToolLine('req-1', 'Bash', { command: 'ls' }));
    await flush();

    expect(__mock.messages.infos).toHaveLength(0);
  });

  it('同じ承認要求では通知が重複しない（後続の状態更新でも1回のまま）', async () => {
    const { session, task } = await openHiddenTaskPanel();

    session.receive(canUseToolLine('req-1', 'Bash', { command: 'ls' }));
    await flush();
    expect(__mock.messages.infos).toHaveLength(1);

    // 同じ承認要求が保留のまま、無関係な状態更新（レート制限の通知）が続いても
    // 通知は増えない（`state.approvals`自体は変わらない）
    const rateLimitLine = `${JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed' },
    })}\n`;
    session.receive(rateLimitLine);
    session.receive(rateLimitLine);
    expect(__mock.messages.infos).toHaveLength(1);

    task.decideApproval('req-1', 'accept');
  });

  it('設定 agent.notifications.approvalPending を false にすると承認待ちの通知を出さない', async () => {
    __mock.setConfig('agent', { 'notifications.approvalPending': false });
    const { session } = await openHiddenTaskPanel();

    session.receive(canUseToolLine('req-1', 'Bash', { command: 'ls' }));
    await flush();

    expect(__mock.messages.infos).toHaveLength(0);
  });

  it('ターン完了の通知は既定オフ（非表示タブでも出ない）', async () => {
    const { session } = await openHiddenTaskPanel();

    session.receive(initLine('session-turn'));
    session.receive(resultLine());

    expect(__mock.messages.infos).toHaveLength(0);
  });

  it('担当CLIの交代の後任はツール無しで開き、受領までは交代の本文だけを送れる（Issue #2428）', async () => {
    const fake = createFakeClaudeSpawn();
    const { manager } = createManager({
      spawn: fake.spawn as unknown as ConstructorParameters<typeof ClaudeStreamSession>[6],
    });
    const owners = new TakeoverOwners({ get: () => undefined, update: () => Promise.resolve() });
    manager.setTakeoverOwners(owners);
    const source = { provider: 'codex', sessionId: 'before' } as const;
    owners.hold(source);
    const successor = await manager.openTakeoverSuccessor('/workspace/root', (ref) =>
      owners.receiving(ref),
    );
    if (successor === undefined) throw new Error('後任が開かない');
    const { sessionId } = successor.ref;
    const args = fake.calls[0]?.args ?? [];
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    const process = fake.processes[0]!;
    const written = () => JSON.stringify(process.writtenLines());
    await manager.simulateWebviewMessage(sessionId, { type: 'send', text: '割り込みの指示' });
    await flush();
    expect(written()).not.toContain('割り込みの指示');
    await successor.deliver('交代の本文');
    await flush();
    expect(written()).toContain('交代の本文');
    process.emitLine(JSON.parse(initLine(sessionId)));
    await manager.simulateWebviewMessage(sessionId, { type: 'send', text: '割り込みの指示' });
    await flush();
    expect(written()).not.toContain('割り込みの指示');

    process.emitLine(JSON.parse(resultLine()));
    const prepared = successor.prepare();
    await flush();
    process.kill();
    await prepared;
    expect(owners.move(source, successor.ref)).toBe(true);
    successor.activate();
    await manager.simulateWebviewMessage(sessionId, { type: 'send', text: '続きの指示' });
    await flush();
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]?.args).not.toContain('--tools');
  });

  it('F046 中断後にClaudeの成功応答が遅れても移動しない', async () => {
    const fake = createFakeClaudeSpawn();
    const { manager } = createManager({
      spawn: fake.spawn as unknown as ConstructorParameters<typeof ClaudeStreamSession>[6],
    });
    const unread = (manager.unreadNotifications = new UnreadNotifications('w'));
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel()!;
    const process = fake.processes[0]!;
    process.emitLine(JSON.parse(initLine('same')));
    process.emitLine(JSON.parse(userTextLine('u1', '質問')));
    process.emitLine(JSON.parse(assistantTextLine('a1', '途中')));
    panel.simulateVisibilityChange(false);
    panel.webview.simulateMessage({ type: 'interrupt' });
    await flush();
    expect(process.writtenLines().some((line) => JSON.stringify(line).includes('interrupt'))).toBe(
      true,
    );
    process.emitLine({ type: 'result', subtype: 'success' });
    await flush();
    const result = unread.openUnread('w');
    await Promise.resolve();
    expect(panel.revealCount).toBe(0);
    expect(await result).toBeUndefined();
  });

  it('Claudeが何も答えずに終わったとき、hookの差し戻しを未読の返信として知らせない', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    const unread = (manager.unreadNotifications = new UnreadNotifications('w'));
    await manager.openNew('/workspace/root');
    const session = sessions.at(-1)!;
    session.receive(initLine('same'));
    const panel = __mock.lastCreatedPanel()!;
    panel.simulateVisibilityChange(false);
    session.receive(userTextLine('u1', '質問'));
    session.receive(
      `${JSON.stringify({
        type: 'user',
        uuid: 'h1',
        isSynthetic: true,
        hook_feedback: { event: 'Stop', text_at: 0 },
        message: { content: [{ type: 'text', text: '続けて' }] },
      })}\n`,
    );
    expect(session.getState().items.at(-1)?.kind).toBe('hookFeedback');
    session.receive('{"type":"result","subtype":"success"}\n');
    await flush();
    expect(await unread.openUnread('w')).toBeUndefined();
  });

  it('別のセッションからの連絡に何も答えずに終わったとき、前のターンの応答を未読の返信として知らせない', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    const unread = (manager.unreadNotifications = new UnreadNotifications('w'));
    await manager.openNew('/workspace/root');
    const session = sessions.at(-1)!;
    session.receive(initLine('same'));
    const panel = __mock.lastCreatedPanel()!;
    session.receive(userTextLine('u1', '質問'));
    session.receive(assistantTextLine('a1', '前の応答'));
    session.receive('{"type":"result","subtype":"success"}\n');
    await flush();
    panel.simulateVisibilityChange(false);
    expect(await unread.openUnread('w')).toBeUndefined();
    session.receive(
      `${JSON.stringify({
        type: 'user',
        uuid: 'p1',
        isSynthetic: true,
        origin: { kind: 'peer', name: '別の会話', body: '進めて' },
        message: { content: '進めて' },
      })}\n`,
    );
    expect(session.getState().items.at(-1)?.kind).toBe('peerMessage');
    session.receive('{"type":"result","subtype":"success"}\n');
    await flush();
    expect(await unread.openUnread('w')).toBeUndefined();
  });

  it('応答の後にhookの差し戻しが届いて終わっても、手前の応答を未読の返信として知らせる', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    const unread = (manager.unreadNotifications = new UnreadNotifications('w'));
    await manager.openNew('/workspace/root');
    const session = sessions.at(-1)!;
    session.receive(initLine('same'));
    const panel = __mock.lastCreatedPanel()!;
    panel.simulateVisibilityChange(false);
    session.receive(userTextLine('u1', '質問'));
    session.receive(assistantTextLine('a1', '応答'));
    const reply = session.getState().items.at(-1);
    expect(reply?.kind).toBe('agentMessage');
    session.receive(
      `${JSON.stringify({
        type: 'user',
        uuid: 'h1',
        isSynthetic: true,
        hook_feedback: { event: 'Stop', text_at: 0 },
        message: { content: [{ type: 'text', text: '続けて' }] },
      })}\n`,
    );
    session.receive('{"type":"result","subtype":"success"}\n');
    await flush();
    const result = unread.openUnread('w');
    await Promise.resolve();
    panel.simulateVisibilityChange(true);
    expect(panel.webview.sent).toContainEqual({
      type: 'showUnread',
      requestId: 1,
      row: { kind: 'item', id: reply?.id },
    });
    panel.webview.simulateMessage({ type: 'unreadShown', requestId: 1 });
    await result;
  });

  it('F046 Claudeのストリームで通知した発言を開く', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    const unread = (manager.unreadNotifications = new UnreadNotifications('w'));
    await manager.openNew('/workspace/root');
    const session = sessions.at(-1)!;
    session.receive(initLine('same'));
    const panel = __mock.lastCreatedPanel()!;
    panel.simulateVisibilityChange(false);
    session.receive(userTextLine('u1', '質問'));
    session.receive(assistantTextLine('a1', '応答'));
    session.receive('{"type":"result","subtype":"success"}\n');
    await flush();
    const result = unread.openUnread('w');
    await Promise.resolve();
    panel.simulateVisibilityChange(true);
    expect(panel.webview.sent).toContainEqual({
      type: 'showUnread',
      requestId: 1,
      row: { kind: 'item', id: session.getState().items.at(-1)?.id },
    });
    panel.webview.simulateMessage({ type: 'unreadShown', requestId: 1 });
    expect(await result).toMatchObject({
      opened: true,
      target: { provider: 'claude', sessionId: 'same' },
    });
  });

  it('設定 agent.notifications.turnComplete を true にすると非表示タブでターン完了の通知が出る', async () => {
    __mock.setConfig('agent', { 'notifications.turnComplete': true });
    const { session } = await openHiddenTaskPanel();

    session.receive(initLine('session-turn'));
    session.receive(resultLine());

    expect(__mock.messages.infos).toHaveLength(1);
    expect(__mock.messages.infos[0]).toContain('応答が終わりました');
  });
});

describe('buildClaudeChatPanelOptions（Ctrl+Fの検索窓、issue #287、design.md §14.48）', () => {
  it.each([false, true])('検索を有効にし、非表示コンテキスト保持を%sにする', (retain) => {
    expect(retain ? buildClaudeChatPanelOptions(true) : buildClaudeChatPanelOptions()).toEqual({
      enableScripts: true,
      retainContextWhenHidden: retain,
      enableFindWidget: true,
    });
  });
});

/**
 * Claude CodeのEditツール由来の `editReplace`（issue #310）を見るのはホスト側の復元処理
 * だけで、webviewは描画に一切使わない。表示用の `diff` と違い `MAX_DIFF_LINES` の切り詰めが
 * 掛からないため、送信内容からは落とす（issue #320）。
 *
 * `editReplace` を作るのはClaude Codeの会話項目だけなので（`src/claude/transcript.ts`）、
 * 落とし忘れが実害になるのはこの画面の送信経路。
 */
describe('webviewへ送る項目からeditReplaceを落とす（issue #320）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    __mock.setConfig('agent', {});
    vi.restoreAllMocks();
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const editToolLine = (): string =>
    `${JSON.stringify({
      type: 'assistant',
      message: {
        id: 'msg-320',
        content: [
          {
            type: 'tool_use',
            id: 'tool-320',
            name: 'Edit',
            input: {
              file_path: '/workspace/root/a.ts',
              old_string: 'const a = 1;',
              new_string: 'const a = 10;',
            },
          },
        ],
      },
    })}\n`;

  /** 直近に送った `state` メッセージの会話項目。 */
  function lastSentItems(): { diffs?: { diff?: string; editReplace?: unknown }[] }[] {
    // 会話項目は差し分で届く（issue #356）ため、`mergeItems`と同じ積み方で
    // 積み直してから最後の状態を見る（`stateMessagesOf`参照）。
    const messages = stateMessagesOf(__mock.lastCreatedPanel());
    const last = messages[messages.length - 1];
    if (last === undefined) {
      throw new Error('state メッセージが送られていません');
    }
    return last.state.items;
  }

  async function openWithEdit(): Promise<ClaudeStreamSession> {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();

    await manager.openNew('/workspace/root');
    const session = sessions[sessions.length - 1];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    session.receive(initLine('session-320'));
    __mock.lastCreatedPanel()?.webview.simulateMessage({ type: 'ready' });
    session.receive(editToolLine());
    await flush();
    return session;
  }

  it('Edit由来の差分にeditReplaceを載せない', async () => {
    await openWithEdit();

    const diffs = lastSentItems().flatMap((item) => item.diffs ?? []);
    expect(diffs.length).toBeGreaterThan(0);
    for (const diff of diffs) {
      expect(diff.editReplace).toBeUndefined();
    }
  });

  it('表示用の差分本文は残す', async () => {
    await openWithEdit();

    const diffs = lastSentItems().flatMap((item) => item.diffs ?? []);
    expect(diffs[0]?.diff).toBe('-const a = 1;\n+const a = 10;');
  });

  it('ホスト側の状態は書き換えない（復元はeditReplaceを使い続ける）', async () => {
    const session = await openWithEdit();

    const diffs = session.getState().items.flatMap((item) => item.diffs);
    expect(diffs[0]?.editReplace).toEqual({
      oldString: 'const a = 1;',
      newString: 'const a = 10;',
    });
  });
});

/**
 * Claude側の`postState`間引き（issue #356）。
 *
 * `onSessionChange`はNDJSONイベント1件ごとに同期的に発火するため、間引きが無いと
 * ストリーミング中は毎回`state.items`全量が構造化クローンで直列化される
 * （Codex側は`STATE_POST_INTERVAL_MS`と`buildItemsDelta`で既に対処済み、issue #246/#262）。
 * ここではCodex側と同じ挙動がClaude側にも入ったことを確かめる。
 */
describe('Claude側のpostState間引きと差分送信（issue #356）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    // 「タイマーが進むまで送信されない」ことを確認するテストのため、他のdescribeと違い
    // `shouldAdvanceTime` は立てない（実時間が紛れ込むとDate.now()の差が不安定になる）
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function openWithSession(): Promise<{
    session: ClaudeStreamSession;
    panel: FakeWebviewPanel;
  }> {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const session = sessions[sessions.length - 1];
    const panel = __mock.lastCreatedPanel();
    if (session === undefined || panel === undefined) {
      throw new Error('セッションかパネルが記録されていません');
    }
    session.receive(initLine('session-throttle'));
    panel.webview.simulateMessage({ type: 'ready' });
    return { session, panel };
  }

  it('短時間に連続した状態更新は間引かれ、まとめて1回だけ送られる', async () => {
    const { session, panel } = await openWithSession();
    const sentBefore = panel.webview.sent.length;

    // STATE_POST_INTERVAL_MS未満の間隔で複数件届く（実際のストリーミングを模す）
    session.receive(assistantTextLine('item-a', '1件目'));
    session.receive(assistantTextLine('item-b', '2件目'));

    // タイマーが進むまでは追加の送信が無い（間引かれている）
    expect(panel.webview.sent.length).toBe(sentBefore);

    await flush();

    const stateMessages = panel.webview.sent
      .slice(sentBefore)
      .filter(
        (m): m is StateMessage =>
          typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'state',
      );
    // まとめられて1回だけ送られる（2件がそれぞれ別送信にならない）
    expect(stateMessages.length).toBe(1);
    expect(stateMessages[0]?.items?.mode).toBe('delta');
    expect(stateMessages[0]?.items?.items.map((i) => i.id)).toEqual([
      'item-a:text:0',
      'item-b:text:0',
    ]);
    // 直列化コストを避けるため、`state.items`自体は空で送る
    expect(stateMessages[0]?.state.items).toEqual([]);
  });

  it('間引き中に増えた分も含め、最終状態が必ず送信される（送り漏らしが無い）', async () => {
    const { session, panel } = await openWithSession();

    session.receive(assistantTextLine('item-a', '1件目'));
    await flush();
    session.receive(assistantTextLine('item-b', '2件目'));
    session.receive(assistantTextLine('item-c', '3件目'));
    // ここではまだタイマーを進めない → 直近2件は間引きの予約に乗ったまま
    await flush();

    const messages = stateMessagesOf(panel);
    const last = messages[messages.length - 1];
    expect(last?.state.items.map((i) => i.id)).toEqual([
      'item-a:text:0',
      'item-b:text:0',
      'item-c:text:0',
    ]);
  });

  it('パネルを破棄すると間引きタイマーが解放される（放置されたタイマーが残らない）', async () => {
    const { session, panel } = await openWithSession();

    // 更新を1件だけ届け、間引きの予約（setTimeout）を積ませる
    session.receive(assistantTextLine('item-a', '1件目'));
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    __mock.lastCreatedPanel()?.dispose();

    // タイマーが解放され、以降どれだけ時間を進めても新しい送信は起きない
    expect(vi.getTimerCount()).toBe(0);
    const sentBefore = panel.webview.sent.length;
    await vi.advanceTimersByTimeAsync(STATE_POST_INTERVAL_MS * 5);
    expect(panel.webview.sent.length).toBe(sentBefore);
  });

  it('再表示のreadyで背面応答を含む全量を1回送り、次の応答から差分に戻る', async () => {
    const { session, panel } = await openWithSession();
    const send = vi.spyOn(session, 'sendOrQueue').mockReturnValue('sent');
    panel.webview.simulateMessage({ type: 'send', text: '送信済みの指示' });
    session.receive(assistantTextLine('item-a', '1件目'));
    await flush();

    panel.webview.simulateMessage({ type: 'saveComposerDraft', text: '未送信の下書き' });
    panel.webview.simulateMessage({ type: 'saveChatPosition', top: 120, atBottom: false });
    panel.simulateVisibilityChange(false);
    const before = stateMessagesOf(panel).length;
    session.receive(assistantTextLine('item-b', '背面の応答'));
    await flush();
    expect(stateMessagesOf(panel)).toHaveLength(before);

    panel.simulateVisibilityChange(true);
    expect(stateMessagesOf(panel)).toHaveLength(before);
    panel.webview.simulateMessage({ type: 'ready' });
    expect(panel.webview.sent).toContainEqual({
      type: 'restoreChatView',
      draft: '未送信の下書き',
      position: { top: 120, atBottom: false },
    });
    expect(stateMessagesOf(panel).slice(before)).toHaveLength(1);
    expect(stateMessagesOf(panel).at(-1)?.items).toMatchObject({
      mode: 'full',
      items: [{ id: 'item-a:text:0' }, { id: 'item-b:text:0' }],
    });

    session.receive(assistantTextLine('item-c', '再表示後の応答'));
    await flush();
    expect(stateMessagesOf(panel).at(-1)?.items).toMatchObject({
      mode: 'delta',
      items: [{ id: 'item-c:text:0' }],
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

/**
 * X3（脇道の質問、issue #334）のmanager層配線。
 *
 * X2（会話の途中のターンから分岐、issue #333）は分岐の配線を上の
 * 「会話の途中の発言から分岐・修正」describeで固定しているが、X3は同層のテストが
 * 0件だった（issue #340横断レビュー指摘）。`/btw`のルーティング・
 * `sideQuestionHistory`の蓄積と`capSideQuestionHistory`の実適用・`postCommands`への
 * `/btw`の追加の3点を固定する。
 */
describe('X3: 脇道の質問のmanager層配線（issue #334、issue #340横断レビュー指摘）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    // 状態送信の間引き（issue #356）を確定的に進めるため
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function openPanel(): Promise<FakeWebviewPanel> {
    stubStart();
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();
    if (panel === undefined) {
      throw new Error('パネルが記録されていません');
    }
    return panel;
  }

  it('/btwはCLIへ送らず askSideQuestion を呼び、応答を会話へ1項目として残す（ルーティング）', async () => {
    const askSideQuestion = vi
      .spyOn(ClaudeStreamSession.prototype, 'askSideQuestion')
      .mockResolvedValue({
        ok: true,
        response: '午後3時です',
        synthetic: false,
        refusalFallback: undefined,
        error: undefined,
      });
    const panel = await openPanel();

    panel.webview.simulateMessage({ type: 'ready' });
    panel.webview.simulateMessage({ type: 'send', text: '/btw 今何時？' });
    await flush();

    expect(askSideQuestion).toHaveBeenCalledTimes(1);
    expect(askSideQuestion.mock.calls[0]?.[0]).toBe('今何時？');
    const items = stateMessagesOf(panel).at(-1)?.state.items ?? [];
    expect(items.some((i) => i.text?.includes('午後3時です'))).toBe(true);
  });

  it('sideQuestionHistoryは送るたびに蓄積し、capSideQuestionHistoryでMAX_SIDE_QUESTION_HISTORY件を超えない', async () => {
    let callCount = 0;
    const askSideQuestion = vi
      .spyOn(ClaudeStreamSession.prototype, 'askSideQuestion')
      .mockImplementation(async () => {
        callCount += 1;
        return {
          ok: true,
          response: `応答${callCount}`,
          synthetic: false,
          refusalFallback: undefined,
          error: undefined,
        };
      });
    const panel = await openPanel();

    const total = MAX_SIDE_QUESTION_HISTORY + 3;
    for (let i = 1; i <= total; i += 1) {
      panel.webview.simulateMessage({ type: 'send', text: `/btw 質問${i}` });
      await flush();
    }

    expect(askSideQuestion).toHaveBeenCalledTimes(total);
    // 最後の呼び出しに渡ったhistoryは、直前まで（total-1件）の応答が
    // capSideQuestionHistoryでMAX_SIDE_QUESTION_HISTORY件へ切り詰められている
    const lastCallHistory = askSideQuestion.mock.calls[total - 1]?.[1] as
      readonly SideQuestionHistoryEntry[] | undefined;
    expect(lastCallHistory).toHaveLength(MAX_SIDE_QUESTION_HISTORY);
    // 古いものから捨てられ（FIFO）、直近の質問だけが残る
    expect(lastCallHistory?.[0]?.question).toBe(`質問${total - MAX_SIDE_QUESTION_HISTORY}`);
    expect(lastCallHistory?.[lastCallHistory.length - 1]?.question).toBe(`質問${total - 1}`);
  });

  it('postCommandsが送る候補一覧に、CLIの一覧に無い/btwを足す', async () => {
    const panel = await openPanel();
    const sentBefore = panel.webview.sent.length;

    panel.webview.simulateMessage({ type: 'ready' });
    await flush();

    const commandsMessage = panel.webview.sent
      .slice(sentBefore)
      .find(
        (m): m is { type: string; commands: { name: string }[] } =>
          typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'commands',
      );
    expect(commandsMessage).toBeDefined();
    expect(commandsMessage?.commands.some((c) => c.name === 'btw')).toBe(true);
  });
});

describe('handoffToNewSession（issue #694）', () => {
  beforeEach(() => {
    __mock.reset();
    // 引き継ぎ先のレベル判定（Issue #1082）は実CLIをヘッドレス起動する。ここで見たいのは
    // ポインタファイルの書き出しと初回送信なので、判定は切って外部プロセスに触らせない
    __mock.setConfig('agent', { 'autoHandoff.router': false });
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('アクティブなタブが無ければ何もしない', async () => {
    const { manager } = createManager();
    await manager.handoffToNewSession();
    expect(__mock.messages.errors).toHaveLength(0);
  });

  it('transcriptが解決できれば、ポインタファイルを書いて新セッションへそのパスを送る', async () => {
    stubStartCapturing();
    const sendSpy = vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue').mockReturnValue('sent');
    const store = fakeStore({ resolveTranscriptPath: async () => '/home/user/.claude/x.jsonl' });
    const globalStorageDir = mkdtempSync(join(tmpdir(), 'claude-handoff-'));
    const { manager } = createManager({ store, globalStorageDir });
    await manager.openNew('/workspace/root');

    await manager.handoffToNewSession();

    // 初回プロンプトはポインタファイルのパスを指すだけで、transcript本体は指さない
    const [prompt] = sendSpy.mock.calls[0] ?? [];
    expect(prompt).toContain(join(globalStorageDir, 'handoff'));
    expect(prompt).not.toContain('/home/user/.claude/x.jsonl');
    expect(prompt).toContain('全文読み込まないこと');

    // transcriptの在処と抽出コマンドはポインタファイル側にある
    const pointerPath = /(\/\S+\.md)/u.exec(String(prompt))?.[1];
    expect(pointerPath).toBeDefined();
    const pointer = readFileSync(pointerPath!, 'utf8');
    expect(pointer).toContain('/home/user/.claude/x.jsonl');
    expect(pointer).toContain('isCompactSummary');
    expect(pointer).toContain('file-history-snapshot');

    // 新セッションが増えている（元のタブ+新タブ）
    expect(__mock.createdPanels.length).toBe(2);
  });

  it('transcriptが解決できなければ、短時間リトライ後にエラー通知して新セッションを作らない', async () => {
    stubStartCapturing();
    const sendSpy = vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue');
    const store = fakeStore({ resolveTranscriptPath: async () => undefined });
    const { manager } = createManager({ store });
    await manager.openNew('/workspace/root');
    const panelsBefore = __mock.createdPanels.length;

    const handoff = manager.handoffToNewSession();
    await vi.runAllTimersAsync();
    await handoff;

    expect(sendSpy).not.toHaveBeenCalled();
    expect(__mock.createdPanels.length).toBe(panelsBefore);
    expect(__mock.messages.errors).toContainEqual(
      expect.stringContaining('transcriptが見つかりませんでした'),
    );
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

  /** handoff skillを呼んだ `tool_use`（Issue #1748）。これが無いターンの応答は受理しない。 */
  const handoffSkillLine = (): string =>
    `${JSON.stringify({
      type: 'assistant',
      message: {
        id: 'msg-1748',
        content: [
          { type: 'tool_use', id: 'tool-1748', name: 'Skill', input: { skill: 'handoff' } },
        ],
      },
    })}\n`;

  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * タブを1枚開き、`text` を応答本文としてターンを1回完了させる。
   *
   * 返すのは `ClaudeStreamSession.start` が呼ばれた回数の記録。自動引き継ぎが発火すると
   * 新しいセッションが開くので2件になる。
   */
  async function finishTurnWith(text: string): Promise<ClaudeStreamSession[]> {
    const { sessions } = stubStartCapturing();
    // 引き継ぎ先への初回送信は実プロセスを要求する（`start` を差し替えているので `proc` が
    // 無い）。ここで見たいのは新しいセッションが開いたことなので、送信は空振りさせる
    vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue').mockReturnValue('sent');
    const store = fakeStore({
      resolveTranscriptPath: async () => '/home/user/.claude/projects/repo/session-1150.jsonl',
    });
    const { manager } = createManager({ store });
    await manager.openNew('/workspace/root');
    const session = sessions[0];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    session.receive(initLine('session-1150'));
    session.receive(handoffSkillLine());
    session.receive(assistantTextLine('u1', text));
    session.receive(resultLine());
    await flush();
    return sessions;
  }

  // これが本Issueの主目的。分類器を切っていても、handoffプロンプトが出れば引き継ぐ
  it('router=false でも、handoffプロンプトが出れば新しいセッションを開く', async () => {
    __mock.setConfig('agent', { 'autoHandoff.router': false });
    const sessions = await finishTurnWith(HANDOFF_PROMPT);
    await vi.waitFor(() => {
      expect(sessions).toHaveLength(2);
    });
  });

  it('handoffプロンプトが無ければ、router=false のときは従来どおり発火しない', async () => {
    __mock.setConfig('agent', { 'autoHandoff.router': false });
    const sessions = await finishTurnWith('直しました。次はテストを足す。');
    await flush();
    expect(sessions).toHaveLength(1);
  });

  it('onHandoffPrompt=false なら決定論検知でも発火しない', async () => {
    __mock.setConfig('agent', {
      'autoHandoff.router': false,
      'autoHandoff.onHandoffPrompt': false,
    });
    const sessions = await finishTurnWith(HANDOFF_PROMPT);
    await flush();
    expect(sessions).toHaveLength(1);
  });

  // 地の文の提案だけを止めても、handoffプロンプトの検知は止まらない（Issue #2066）
  it('onAssistantSuggestion=false でも、handoffプロンプトが出れば新しいセッションを開く', async () => {
    __mock.setConfig('agent', {
      'autoHandoff.router': false,
      'autoHandoff.onAssistantSuggestion': false,
    });
    const sessions = await finishTurnWith(HANDOFF_PROMPT);
    await vi.waitFor(() => {
      expect(sessions).toHaveLength(2);
    });
  });

  it('自動引き継ぎ自体がOFFなら発火しない', async () => {
    __mock.setConfig('agent', { 'autoHandoff.enabled': false, 'autoHandoff.router': false });
    const sessions = await finishTurnWith(HANDOFF_PROMPT);
    await flush();
    expect(sessions).toHaveLength(1);
  });
  describe('引き継ぎ元に残ったタブの休止（Issue #2904）', () => {
    const IDLE_MS = 30 * 60_000;

    /** 自動引き継ぎが起きるターンを1回完了させ、引き継ぎ元のセッションと休止の呼び出しを返す。 */
    async function finishHandoffTurn(
      resolveTranscriptPath: () => Promise<string | undefined>,
    ): Promise<{ sessions: ClaudeStreamSession[]; isSourceSuspended: () => boolean }> {
      const { sessions } = stubStartCapturing();
      vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue').mockReturnValue('sent');
      vi.spyOn(ClaudeStreamSession.prototype, 'idleForSuspend', 'get').mockReturnValue(true);
      const suspend = vi.spyOn(ClaudeStreamSession.prototype, 'suspend').mockResolvedValue(true);
      const { manager } = createManager({ store: fakeStore({ resolveTranscriptPath }) });
      await manager.openNew('/workspace/root');
      const source = sessions[0]!;
      source.receive(initLine('session-2904'));
      source.receive(handoffSkillLine());
      source.receive(assistantTextLine('u1', HANDOFF_PROMPT));
      source.receive(resultLine());
      await flush();
      return { sessions, isSourceSuspended: () => suspend.mock.contexts.includes(source) };
    }

    it('引き継ぎ先を開いた後に残ったタブは、使わなければ休止する', async () => {
      __mock.setConfig('agent', { 'autoHandoff.router': false });
      const { sessions, isSourceSuspended } = await finishHandoffTurn(
        async () => '/home/user/.claude/projects/repo/session-2904.jsonl',
      );
      await vi.waitFor(() => {
        expect(sessions).toHaveLength(2);
      });

      await vi.advanceTimersByTimeAsync(IDLE_MS * 2);

      expect(isSourceSuspended()).toBe(true);
    });

    it('引き継ぎの準備中は休止せず、準備が終われば状態の変化が無くても休止する', async () => {
      let finishResolve: (path: string | undefined) => void = () => undefined;
      __mock.setConfig('agent', { 'autoHandoff.router': false });
      const { isSourceSuspended } = await finishHandoffTurn(
        () =>
          new Promise((resolve) => {
            finishResolve = resolve;
          }),
      );

      await vi.advanceTimersByTimeAsync(IDLE_MS * 2);
      expect(isSourceSuspended()).toBe(false);

      // 見つからないまま終える。transcriptの解決は間隔を空けて再試行されるので、
      // 回数と間隔に余裕を持たせて毎回空で返す
      for (let i = 0; i < 10; i += 1) {
        finishResolve(undefined);
        await vi.advanceTimersByTimeAsync(1000);
      }
      await vi.advanceTimersByTimeAsync(IDLE_MS * 2);

      expect(isSourceSuspended()).toBe(true);
    });
  });
});

describe('handoffPrecheckとrearmAutoHandoff（Issue #1580）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    // 既定ONの自動承認（Issue #1585）のまま進める。ここで見たいのはprecheckと委譲先の
    // 呼び分けなので、確認ダイアログの分岐は関心の外
    __mock.setConfig('agent', { 'autoHandoff.router': false });
    vi.restoreAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function attachFakeProc(session: ClaudeStreamSession): string[] {
    const written: string[] = [];
    (
      session as unknown as {
        proc: {
          killed: boolean;
          stdin: { write: (line: string) => void; destroyed: boolean; writable: boolean };
        };
      }
    ).proc = {
      killed: false,
      stdin: { write: (line) => written.push(line), destroyed: false, writable: true },
    };
    return written;
  }

  /** タスクセッションを1枚開き、アクティブなタブにする。 */
  async function openActiveTaskSession(
    sessions: ClaudeStreamSession[],
    manager: ClaudeChatViewManager,
    handoffDelegate: (request: TaskHandoffRequest) => Promise<boolean>,
    handoffPrecheck?: (trigger: 'manual' | 'auto') => boolean,
  ): Promise<{
    task: Awaited<ReturnType<ClaudeChatViewManager['openTaskSession']>>;
    session: ClaudeStreamSession;
  }> {
    const task = await manager.openTaskSession({
      cwd: '/workspace/root/task-a',
      config: EMPTY_TASK_CONFIG,
      sandbox: '',
      handoffDelegate,
      // exactOptionalPropertyTypesのため、未指定なら省略する（`undefined`を明示的に渡さない）
      ...(handoffPrecheck !== undefined ? { handoffPrecheck } : {}),
    });
    // アクティブなタブにする（`preserveFocus: false` → mockの`panel.active`がtrueになる）。
    // 手動引き継ぎ（`handoffToNewSession`）はアクティブなタブしか見ない
    task.open({ preserveFocus: false });
    const session = sessions[sessions.length - 1];
    if (session === undefined) {
      throw new Error('セッションが記録されていません');
    }
    return { task, session };
  }

  it('handoffPrecheckがfalseなら、履歴解決とhandoffDelegateへ進まず手動引き継ぎを見送る', async () => {
    const resolveTranscriptPath = vi.fn(async () => '/home/user/.claude/x.jsonl');
    const store = fakeStore({ resolveTranscriptPath });
    const handoffDelegate = vi.fn(async () => true);
    const handoffPrecheck = vi.fn(() => false);
    const { sessions } = stubStartCapturing();
    const { manager } = createManager({ store });
    await openActiveTaskSession(sessions, manager, handoffDelegate, handoffPrecheck);

    await manager.handoffToNewSession();

    expect(handoffPrecheck).toHaveBeenCalledWith('manual');
    expect(resolveTranscriptPath).not.toHaveBeenCalled();
    expect(handoffDelegate).not.toHaveBeenCalled();
    // 委譲先も開かないので、タブは元の1枚のまま
    expect(__mock.createdPanels.length).toBe(1);
  });

  it('handoffPrecheckがtrueなら、従来どおりhandoffDelegateまで届く', async () => {
    const resolveTranscriptPath = vi.fn(async () => '/home/user/.claude/x.jsonl');
    const store = fakeStore({ resolveTranscriptPath });
    const handoffDelegate = vi.fn<(request: TaskHandoffRequest) => Promise<boolean>>(
      async () => true,
    );
    const handoffPrecheck = vi.fn(() => true);
    const { sessions } = stubStartCapturing();
    const { manager } = createManager({ store });
    await openActiveTaskSession(sessions, manager, handoffDelegate, handoffPrecheck);

    await manager.handoffToNewSession();

    expect(handoffPrecheck).toHaveBeenCalledWith('manual');
    expect(resolveTranscriptPath).toHaveBeenCalledTimes(1);
    expect(handoffDelegate).toHaveBeenCalledTimes(1);
    const request = handoffDelegate.mock.calls[0]?.[0];
    expect(request?.trigger).toBe('manual');
    expect(typeof request?.prompt).toBe('string');
    // 委譲先が代わりに開くので、タブは元の1枚のまま
    expect(__mock.createdPanels.length).toBe(1);
  });

  it('自動引き継ぎは1回発火したら再発火せず、rearmAutoHandoffで次の契機に発火し直す', async () => {
    // タスク管理下のセッションは「安全な区切り」判定を通らない（`!taskManaged`が前提の
    // `passesSafeBoundaryGate`）。ここでは残量の閾値による発火（hard threshold）を使う。
    // 既定の閾値は20%（`DEFAULT_AUTO_HANDOFF_THRESHOLD_PERCENT`）
    const store = fakeStore({ resolveTranscriptPath: async () => '/home/user/.claude/x.jsonl' });
    const handoffDelegate = vi.fn<(request: TaskHandoffRequest) => Promise<boolean>>(
      async () => true,
    );
    const { sessions } = stubStartCapturing();
    const { manager } = createManager({ store });
    const { task, session } = await openActiveTaskSession(sessions, manager, handoffDelegate);
    const written = attachFakeProc(session);

    /**
     * 1ターン完了させ、`get_context_usage`の往復でコンテキスト残量を`remainingPercent`まで下げる。
     * busy: true→falseの遷移で`refreshContext()`が自動的に呼ばれ、control_requestが書かれる
     * （`refreshSessionCost()`分も同時に書かれるため、subtypeで絞って探す）。
     */
    function finishTurn(uuid: string, remainingPercent: number): void {
      const before = written.length;
      session.receive(assistantTextLine(uuid, '作業しました'));
      session.receive(resultLine());
      const contextRequestLine = written
        .slice(before)
        .find(
          (line) =>
            (JSON.parse(line) as { request?: { subtype?: string } }).request?.subtype ===
            'get_context_usage',
        );
      if (contextRequestLine === undefined) {
        throw new Error('get_context_usageが送られていません');
      }
      const { request_id: requestId } = JSON.parse(contextRequestLine) as { request_id: string };
      const contextWindow = 100000;
      const totalTokens = Math.round(contextWindow * (1 - remainingPercent / 100));
      session.receive(buildControlResponse(requestId, { totalTokens, maxTokens: contextWindow }));
    }

    // 履歴が読めないとき、画面の直近5件よりも前にある依頼も未確認のまま残す。
    const messages = ['資料を整理して', '出典を残して', 'はい', '次へ', '了解', 'お願い', '続けて'];
    messages.forEach((text, index) => {
      session.receive(userTextLine('user-' + index, text));
    });
    finishTurn('t1', 5);
    await vi.waitFor(() => {
      expect(handoffDelegate).toHaveBeenCalledTimes(1);
    });

    const prompt = handoffDelegate.mock.calls[0]![0].prompt;
    const pointerPath = /(\/\S+\.md)/u.exec(prompt)?.[1];
    expect(pointerPath).toBeDefined();
    const pointer = readFileSync(pointerPath!, 'utf8');
    expect(pointer).toContain('画面の発話（送信者未確認）');
    expect(pointer).toContain('本人の依頼を確認するまで実行しない');
    expect(pointer).toContain('- 続けて');
    expect(pointer).toContain('- 資料を整理して\n- 出典を残して');
    expect(pointer).not.toContain('- はい');

    // もう一度同じ契機（残量僅少）を満たしても、発火済みなので再発火しない
    finishTurn('t2', 5);
    await flush();
    expect(handoffDelegate).toHaveBeenCalledTimes(1);

    // rearmAutoHandoffで発火済みフラグを戻せば、次の契機成立で再び発火する
    task.rearmAutoHandoff?.();
    finishTurn('t3', 5);
    await vi.waitFor(() => {
      expect(handoffDelegate).toHaveBeenCalledTimes(2);
    });

    // 委譲先が代わりに開くので、タブは元の1枚のまま
    expect(__mock.createdPanels.length).toBe(1);
  });
});

describe('人が止めた自動続行を状態更新で復活させない（Issue #1202）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** レート制限の通知。`status`が`allowed`以外なら上限に当たっている（`streamJson.ts`）。 */
  const rateLimitLine = (status: string): string =>
    `${JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: { status, rateLimitType: 'five_hour' },
    })}\n`;

  /** タブを1枚開き、`system init`まで済ませる。 */
  async function openChat(): Promise<{
    session: ClaudeStreamSession;
    panel: ReturnType<typeof __mock.lastCreatedPanel>;
    sent: string[];
  }> {
    const { sessions } = stubStartCapturing();
    // 自動再開も手動送信も、実プロセスを持たないセッションでは送れない。送信先だけ記録する
    const sent: string[] = [];
    vi.spyOn(ClaudeStreamSession.prototype, 'send').mockImplementation((text: string) => {
      sent.push(text);
    });
    vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue').mockImplementation((text: string) => {
      sent.push(text);
      return 'sent';
    });
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();
    panel?.webview.simulateMessage({ type: 'ready' });
    const session = sessions[0];
    if (session === undefined) {
      throw new Error('セッションが開始されていない');
    }
    // `system init` はターン開始時に届き、`busy: true` になる（`streamJson.ts`）。
    // 中断ボタンが出ているのはこの間だけなので、走っているターンから始める
    session.receive(initLine('s1'));
    return { session, panel, sent };
  }

  /** 上限に当たってターンが失敗した形。`is_error`で`turnFailed`が立つ（`streamJson.ts`）。 */
  const failedResultLine = (): string =>
    `${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true })}\n`;

  /**
   * 上限に当たったターンの確定。
   *
   * 実物の`ClaudeStreamSession.interrupt`は`usage`を残したまま`busy: false`を通知するが、
   * 子プロセスを持たないテストではその通知が出ない。同じ形の状態更新をここで起こす
   * （予約が復活していた経路そのもの）。自動続行の対象は上限で失敗したターンだけなので
   * （Issue #1206）、失敗として確定させる。
   */
  function finishTurn(session: ClaudeStreamSession): void {
    session.receive(failedResultLine());
  }

  type ResumeStatus = { scheduledAt?: number; suppressed?: boolean } | undefined;

  function lastResumeStatus(panel: { webview: { sent: unknown[] } } | undefined): ResumeStatus {
    const messages = stateMessagesOf(panel);
    const last = messages[messages.length - 1];
    return (last?.state as { limitAutoResumeStatus?: ResumeStatus } | undefined)
      ?.limitAutoResumeStatus;
  }

  it('中断しなければ、待ち時間が過ぎた時点で継続指示を送る（対照）', async () => {
    const { session, panel, sent } = await openChat();
    session.receive(rateLimitLine('rejected'));
    finishTurn(session);
    await flush();
    expect(typeof lastResumeStatus(panel)?.scheduledAt).toBe('number');

    await vi.advanceTimersByTimeAsync(31 * 60_000);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('前回の作業を続けて');
  });

  async function replayClaude(saved = fakeMemento()) {
    vi.setSystemTime(new Date('2026-12-07T00:00:00Z'));
    const fake = createFakeClaudeSpawn();
    const input = {
      type: 'user',
      uuid: 'input-1',
      message: { role: 'user', content: [{ type: 'text', text: '固定入力' }] },
    };
    const options = {
      spawn: fake.spawn as unknown as ConstructorParameters<typeof ClaudeStreamSession>[6],
      store: fakeStore({
        resolveCwd: async () => '/workspace/root',
        resolveTranscriptPath: async () => '/fixture.jsonl',
      }),
      fs: { ...fakeFileSystem, readTextFile: async () => JSON.stringify(input) },
      limitResumeStore: saved,
    };
    const { manager } = createManager(options);
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();
    panel?.webview.simulateMessage({ type: 'ready' });
    const process = fake.processes[0]!;
    const sessionId = '5a940000-0000-4000-8000-000000000001';
    process.emitLine(JSON.parse(initLine(sessionId)));
    process.emitLine(input);
    const sendCount = (index = 0) =>
      fake.processes[index]
        ?.writtenLines()
        .filter(
          (line) => line['type'] === 'user' && JSON.stringify(line).includes('前回の作業を続けて'),
        ).length ?? 0;
    const rate = (status: string, resetsAt?: number, limitType: string | null = 'five_hour') =>
      process.emitLine({
        type: 'rate_limit_event',
        rate_limit_info: { status, rateLimitType: limitType, resetsAt },
      });
    const finish = () => process.emitLine(JSON.parse(failedResultLine()));
    const reload = async (limitAutoResumeId: unknown) => {
      const { manager } = createManager(options);
      const panel = fakeWindow.createWebviewPanel('claude', 'x', ViewColumn.Active, {});
      await manager.restorePanel(panel, { threadId: sessionId, limitAutoResumeId });
      return manager;
    };
    return { manager, panel, sendCount, rate, finish, reload };
  }

  it('T10: Claude stdinで遅着・重複した拒否通知と回復を計測する', async () => {
    const chat = await replayClaude();
    chat.rate('rejected');
    chat.finish();
    const resetAt = Math.floor(Date.now() / 1000) + 3600;
    chat.rate('rejected', resetAt);
    chat.rate('rejected', resetAt);
    await vi.advanceTimersByTimeAsync(resetAt * 1000 - Date.now());
    const before = chat.sendCount();
    chat.rate('allowed');
    await vi.advanceTimersByTimeAsync(30_001);
    const after = chat.sendCount() - before;
    chat.manager.dispose();
    expect([before, after]).toEqual([0, 1]);
  });

  it.each([
    ['時刻欠測', undefined, 'five_hour'],
    ['枠欠測', 1796605200, null],
  ] as const)(
    'T10: Claude stdinで%sの既存の待機時間を計測する',
    async (_label, resetAt, limitType) => {
      const chat = await replayClaude();
      chat.rate('rejected', resetAt, limitType);
      chat.finish();
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      const before = chat.sendCount();
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      const after = chat.sendCount() - before;
      chat.manager.dispose();
      expect([before, after]).toEqual([0, 1]);
    },
  );

  it('T10: Claudeの予約を再読み込みで復元し、送信後は再復元しない', async () => {
    const chat = await replayClaude();
    const resetAt = Math.floor(Date.now() / 1000) + 3600;
    chat.rate('rejected', resetAt);
    chat.finish();
    await flush();
    const limitAutoResumeId = (lastResumeStatus(chat.panel) as { id?: string } | undefined)?.id;
    chat.manager.dispose();
    const resumed = await chat.reload(limitAutoResumeId);
    await vi.advanceTimersByTimeAsync(resetAt * 1000 - Date.now());
    const before = chat.sendCount(1);
    await vi.advanceTimersByTimeAsync(30_001);
    const after = chat.sendCount(1) - before;
    resumed.dispose();
    const reloaded = await chat.reload(limitAutoResumeId);
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    const duplicate = chat.sendCount(2);
    reloaded.dispose();
    expect([before, after, duplicate]).toEqual([0, 1, 0]);
  });

  it('拒否通知の回復時刻まで待ち、allowed通知後に継続指示を1回送る', async () => {
    vi.setSystemTime(new Date('2026-12-07T00:00:00Z'));
    const { session, sent } = await openChat();
    session.receive(rateLimitLine('rejected'));
    finishTurn(session);
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const rejected = JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt },
    });
    session.receive(rejected + '\n');
    session.receive(rejected + '\n');
    await vi.advanceTimersByTimeAsync(resetsAt * 1000 - Date.now());
    const duringLimit = sent.length;
    session.receive(rateLimitLine('allowed'));
    await vi.advanceTimersByTimeAsync(30_001);
    expect([duringLimit, sent.length - duringLimit]).toEqual([0, 1]);
  });

  it('手動中断の後にターンの確定が届いても予約が復活しない', async () => {
    const { session, panel } = await openChat();
    session.receive(rateLimitLine('rejected'));
    await flush();

    panel?.webview.simulateMessage({ type: 'interrupt' });
    // 中断したターンが上限で失敗として確定し、そのあとも使用量の更新が届く
    finishTurn(session);
    session.receive(rateLimitLine('rejected'));
    await flush();

    expect(lastResumeStatus(panel)?.scheduledAt).toBeUndefined();
    expect(lastResumeStatus(panel)?.suppressed).toBe(true);
  });

  it('手動中断の後は、待ち時間が過ぎても継続指示を送らない', async () => {
    const { session, panel, sent } = await openChat();
    session.receive(rateLimitLine('rejected'));
    await flush();

    panel?.webview.simulateMessage({ type: 'interrupt' });
    finishTurn(session);
    session.receive(rateLimitLine('rejected'));
    await vi.advanceTimersByTimeAsync(31 * 60_000);

    expect(sent).toEqual([]);
  });

  it('人が自分で送り直すと抑止が解け、次の上限では再び予約する', async () => {
    const { session, panel, sent } = await openChat();
    session.receive(rateLimitLine('rejected'));
    await flush();
    panel?.webview.simulateMessage({ type: 'interrupt' });
    await flush();

    panel?.webview.simulateMessage({ type: 'send', text: '続けて' });
    await flush();
    session.receive(rateLimitLine('rejected'));
    finishTurn(session);
    await flush();

    expect(sent).toEqual(['続けて']);
    expect(lastResumeStatus(panel)?.suppressed).toBe(false);
    expect(typeof lastResumeStatus(panel)?.scheduledAt).toBe('number');
  });

  it('自動続行の設定をOFF→ONし直すと抑止が解ける', async () => {
    const { session, panel } = await openChat();
    session.receive(rateLimitLine('rejected'));
    await flush();
    panel?.webview.simulateMessage({ type: 'interrupt' });
    finishTurn(session);
    await flush();

    // 1回目でOFF、2回目でONへ戻る（トグル）
    panel?.webview.simulateMessage({ type: 'toggleLimitAutoResume' });
    await flush();
    panel?.webview.simulateMessage({ type: 'toggleLimitAutoResume' });
    await flush();

    expect(lastResumeStatus(panel)?.suppressed).toBe(false);
    expect(typeof lastResumeStatus(panel)?.scheduledAt).toBe('number');
  });
});

describe('上限で止まったターンだけを自動続行の対象にする（Issue #1206）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** レート制限の通知。`status`が`allowed`以外なら上限に当たっている（`streamJson.ts`）。 */
  const rateLimitLine = (status: string): string =>
    `${JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: { status, rateLimitType: 'five_hour' },
    })}\n`;

  /** 上限に当たってターンが失敗した形。 */
  const failedResultLine = (): string =>
    `${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true })}\n`;

  /** 成功して終わったターン。実CLIは`subtype`を必ず載せる。 */
  const successResultLine = (): string =>
    `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false })}\n`;

  /** 費用の取得など、ターンとは別の応答で状態が動く場面を模す。 */
  const costLine = (): string =>
    `${JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1_900_000_000 },
    })}\n`;

  async function openChat(): Promise<{
    session: ClaudeStreamSession;
    panel: ReturnType<typeof __mock.lastCreatedPanel>;
    sent: string[];
  }> {
    const { sessions } = stubStartCapturing();
    const sent: string[] = [];
    vi.spyOn(ClaudeStreamSession.prototype, 'send').mockImplementation((text: string) => {
      sent.push(text);
    });
    vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue').mockImplementation((text: string) => {
      sent.push(text);
      return 'sent';
    });
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    const panel = __mock.lastCreatedPanel();
    panel?.webview.simulateMessage({ type: 'ready' });
    const session = sessions[0];
    if (session === undefined) {
      throw new Error('セッションが開始されていない');
    }
    session.receive(initLine('s1'));
    return { session, panel, sent };
  }

  type ResumeStatus = { scheduledAt?: number; awaitingResult?: boolean } | undefined;

  function lastResumeStatus(panel: { webview: { sent: unknown[] } } | undefined): ResumeStatus {
    const messages = stateMessagesOf(panel);
    const last = messages[messages.length - 1];
    return (last?.state as { limitAutoResumeStatus?: ResumeStatus } | undefined)
      ?.limitAutoResumeStatus;
  }

  it('上限の通知が残っていても、成功したターンには予約しない', async () => {
    const { session, panel, sent } = await openChat();
    session.receive(rateLimitLine('rejected'));
    session.receive(successResultLine());
    await flush();

    expect(lastResumeStatus(panel)?.scheduledAt).toBeUndefined();

    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(sent).toEqual([]);
  });

  it('上限で失敗したターンには予約する（対照）', async () => {
    const { session, panel } = await openChat();
    session.receive(rateLimitLine('rejected'));
    session.receive(failedResultLine());
    await flush();

    expect(typeof lastResumeStatus(panel)?.scheduledAt).toBe('number');
  });

  it('自動続行が成功した後は、使用量の応答が届いても予約し直さない', async () => {
    const { session, panel, sent } = await openChat();
    session.receive(rateLimitLine('rejected'));
    session.receive(failedResultLine());
    await flush();

    // 待ち時間が過ぎて継続指示が飛び、そのターンは成功する
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(sent).toHaveLength(1);
    session.receive(initLine('s1'));
    session.receive(successResultLine());
    await flush();
    expect(lastResumeStatus(panel)?.scheduledAt).toBeUndefined();

    // 上限の情報は`allowed`が来るまで残る。その更新だけでは予約しない
    session.receive(costLine());
    await flush();
    expect(lastResumeStatus(panel)?.scheduledAt).toBeUndefined();

    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(sent).toHaveLength(1);
  });

  it('自動続行の結果がまた上限での失敗なら再試行を予約する', async () => {
    const { session, panel, sent } = await openChat();
    session.receive(rateLimitLine('rejected'));
    session.receive(failedResultLine());
    await flush();

    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(sent).toHaveLength(1);
    session.receive(initLine('s1'));
    session.receive(failedResultLine());
    await flush();

    expect(typeof lastResumeStatus(panel)?.scheduledAt).toBe('number');
  });
});
describe('共通の自動再開設定を全会話へ反映する（Issue #1209）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const rateLimitLine = (status: string): string =>
    `${JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: { status, rateLimitType: 'five_hour' },
    })}\n`;

  /** 上限に当たってターンが失敗した形。`is_error`で`turnFailed`が立つ（`streamJson.ts`）。 */
  const failedResultLine = (): string =>
    `${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true })}\n`;

  /** タブを2枚開き、どちらも上限で止まったターンの状態にする。 */
  async function openTwoStoppedChats(): Promise<{
    panelA: ReturnType<typeof __mock.lastCreatedPanel>;
    panelB: ReturnType<typeof __mock.lastCreatedPanel>;
  }> {
    const { sessions } = stubStartCapturing();
    // 実プロセスを持たないセッションでは送れない。自動再開の送信先だけ記録する
    vi.spyOn(ClaudeStreamSession.prototype, 'send').mockImplementation(() => undefined);
    vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue').mockImplementation(() => 'sent');
    const { manager } = createManager();
    await manager.openNew('/workspace/root');
    await manager.openNew('/workspace/root');
    const panelA = __mock.createdPanels[__mock.createdPanels.length - 2];
    const panelB = __mock.createdPanels[__mock.createdPanels.length - 1];
    panelA?.webview.simulateMessage({ type: 'ready' });
    panelB?.webview.simulateMessage({ type: 'ready' });
    const [sessionA, sessionB] = sessions;
    if (sessionA === undefined || sessionB === undefined) {
      throw new Error('セッションが2つ開始されていない');
    }
    for (const [index, session] of [sessionA, sessionB].entries()) {
      session.receive(initLine(`s${index + 1}`));
      session.receive(rateLimitLine('rejected'));
      session.receive(failedResultLine());
    }
    await flush();
    return { panelA, panelB };
  }

  type ResumeStatus = { enabled?: boolean; scheduledAt?: number } | undefined;

  function lastResumeStatus(panel: { webview: { sent: unknown[] } } | undefined): ResumeStatus {
    const messages = stateMessagesOf(panel);
    const last = messages[messages.length - 1];
    return (last?.state as { limitAutoResumeStatus?: ResumeStatus } | undefined)
      ?.limitAutoResumeStatus;
  }

  it('無効の間に止まった2会話は、片方のタブでONにすると両方に予約が入る', async () => {
    // `update`はネストして書くため、初期値もネストで置く（フラットなキーは`getNested`が
    // 先に拾い、トグルの書き込みを隠してしまう）
    __mock.setConfig('agent', {
      chat: { limitAutoResume: { enabled: false } },
    });
    const { panelA, panelB } = await openTwoStoppedChats();
    // 対照: 無効の間はどちらにも予約が無い
    expect(lastResumeStatus(panelA)?.scheduledAt).toBeUndefined();
    expect(lastResumeStatus(panelB)?.scheduledAt).toBeUndefined();

    panelA?.webview.simulateMessage({ type: 'toggleLimitAutoResume' });
    await flush();

    // 操作していないタブにも、新しい状態通知を与えずに予約が入る
    expect(typeof lastResumeStatus(panelB)?.scheduledAt).toBe('number');
    expect(typeof lastResumeStatus(panelA)?.scheduledAt).toBe('number');
  });

  it('片方のタブでOFFにすると、もう片方の予約と表示も消える', async () => {
    const { panelA, panelB } = await openTwoStoppedChats();
    expect(typeof lastResumeStatus(panelB)?.scheduledAt).toBe('number');

    panelA?.webview.simulateMessage({ type: 'toggleLimitAutoResume' });
    await flush();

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

describe('ローカルレビューの指摘の送信（Issue #1376）', () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgo=';

  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('応答中の会話へ送った指摘はqueuedを返し、入力欄の添付を一緒に送らずパネルに残す', async () => {
    const { sessions } = stubStartCapturing();
    vi.spyOn(ClaudeStreamSession.prototype, 'send').mockImplementation(() => undefined);
    const sendOrQueue = vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue');
    const { manager } = createManager();
    const id = await manager.openNew('/workspace/root');
    // `system init` 直後は応答中（busy）になる
    sessions[0]!.receive(initLine(id!));
    await manager.simulateWebviewMessage(id!, { type: 'attach', name: 'shot.png', dataUrl: PNG });
    expect(__mock.messages.warnings).toHaveLength(0);

    expect(manager.sendReviewFeedback(id!, 'レビュー指摘です')).toBe('queued');
    expect(sendOrQueue).toHaveBeenLastCalledWith(expect.stringContaining('レビュー指摘です'), []);

    // 添付は残っており、利用者の次の発言で送られる
    await manager.simulateWebviewMessage(id!, { type: 'send', text: '次の発言' });
    expect(sendOrQueue).toHaveBeenLastCalledWith(
      '次の発言',
      expect.arrayContaining([expect.objectContaining({ name: 'shot.png' })]),
    );
    manager.dispose();
  });

  it('待機中の会話へ送った指摘はsentを返す', async () => {
    const { sessions } = stubStartCapturing();
    vi.spyOn(ClaudeStreamSession.prototype, 'send').mockImplementation(() => undefined);
    const { manager } = createManager();
    const id = await manager.openNew('/workspace/root');
    sessions[0]!.receive(initLine(id!));
    sessions[0]!.receive(resultLine());

    expect(manager.sendReviewFeedback(id!, 'レビュー指摘です')).toBe('sent');
    manager.dispose();
  });

  it('存在しない会話へはsessionUnavailableを返す', () => {
    const { manager } = createManager();
    expect(manager.sendReviewFeedback('missing', 'レビュー指摘です')).toBe('sessionUnavailable');
    manager.dispose();
  });
});

describe('Mission Controlで選んだセッションへの操作（Issue #2160）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** 会話を2つ開く。後に開いたBが最後にアクティブなチャットになる。 */
  const openTwo = async (store = fakeStore()) => {
    const { calls, sessions } = stubStartCapturing();
    const { manager } = createManager({ store });
    const a = (await manager.openNew('/workspace/a'))!;
    const panelA = __mock.lastCreatedPanel();
    sessions.at(-1)!.receive(initLine(a));
    sessions.at(-1)!.receive(userTextLine('u-1', '最初の発言'));
    sessions.at(-1)!.receive(resultLine());
    const b = (await manager.openNew('/workspace/b'))!;
    const panelB = __mock.lastCreatedPanel();
    sessions.at(-1)!.receive(initLine(b));
    await flush();
    return { manager, store, calls, sessions, panelA, panelB, a, b };
  };

  it('名前の変更とクリアは、最後にアクティブなチャットではなく指定したセッションに効く', async () => {
    const { manager, store, calls, panelA, panelB, a, b } = await openTwo();

    const renamed = await manager.controlSessionAsync(a, { kind: 'rename', name: 'A名' });
    expect(renamed).toEqual({ ok: true });
    expect(store.getName(a)).toBe('A名');
    expect(store.getName(b)).toBeUndefined();

    const cleared = await manager.controlSessionAsync(a, { kind: 'clear' });
    expect(cleared).toEqual({ ok: true });
    expect(panelA?.disposed).toBe(true);
    expect(panelB?.disposed).toBe(false);
    expect(calls.at(-1)?.cwd).toBe('/workspace/a');
    // 消した会話のidへの操作は断る（キューが進んで別の会話へ効かない）
    const again = await manager.controlSessionAsync(a, { kind: 'clear' });
    expect(again.ok).toBe(false);
    manager.dispose();
  });

  it('コマンドパレットの名前の変更・クリアは従来どおり最後にアクティブなチャットに効く', async () => {
    const { manager, store, panelA, panelB, a, b } = await openTwo();
    __mock.showInputBoxAnswer = 'B名';
    await manager.renameActive();
    expect(store.getName(b)).toBe('B名');
    expect(store.getName(a)).toBeUndefined();
    await manager.clearActive();
    expect(panelB?.disposed).toBe(true);
    expect(panelA?.disposed).toBe(false);
    manager.dispose();
  });

  it('巻き戻しは確かめた発言とファイルが今と合うときだけ適用する', async () => {
    const files = { current: ['a.txt'] };
    const preview = vi
      .spyOn(ClaudeStreamSession.prototype, 'previewRewindFiles')
      .mockImplementation(() =>
        Promise.resolve({
          ok: true,
          filesChanged: [...files.current],
          insertions: 1,
          deletions: 0,
          error: undefined,
        }),
      );
    const apply = vi.spyOn(ClaudeStreamSession.prototype, 'applyRewindFiles').mockResolvedValue({
      ok: true,
      filesChanged: [],
      insertions: 0,
      deletions: 0,
      error: undefined,
    });
    const { manager, a } = await openTwo();

    // 確かめずに押した・会話に無いidは断る
    expect(
      (await manager.controlSessionAsync(a, { kind: 'rewind', messageId: 'u-1' })).error,
    ).toContain('確かめて');
    expect(
      (await manager.controlSessionAsync(a, { kind: 'rewindPreview', messageId: 'nope' })).ok,
    ).toBe(false);
    expect(preview).not.toHaveBeenCalled();

    // 確かめた後に会話が進んで戻るファイルが増えたら、戻さずに断る
    expect(
      await manager.controlSessionAsync(a, { kind: 'rewindPreview', messageId: 'u-1' }),
    ).toEqual({ ok: true, rewindFiles: ['a.txt'] });
    files.current = ['a.txt', 'b.txt'];
    const stale = await manager.controlSessionAsync(a, { kind: 'rewind', messageId: 'u-1' });
    expect(stale.ok).toBe(false);
    expect(stale.error).toContain('変わりました');
    expect(apply).not.toHaveBeenCalled();

    // 確かめ直せば適用する。適用は同じ発言のidで、指定したセッションに
    await manager.controlSessionAsync(a, { kind: 'rewindPreview', messageId: 'u-1' });
    const done = await manager.controlSessionAsync(a, { kind: 'rewind', messageId: 'u-1' });
    expect(done).toEqual({ ok: true });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith('u-1');
    // 適用した確認は使い切り。もう一度押しても戻さない
    expect((await manager.controlSessionAsync(a, { kind: 'rewind', messageId: 'u-1' })).ok).toBe(
      false,
    );
    expect(apply).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it('巻き戻しは応答中の会話には適用しない', async () => {
    vi.spyOn(ClaudeStreamSession.prototype, 'previewRewindFiles').mockResolvedValue({
      ok: true,
      filesChanged: ['a.txt'],
      insertions: 1,
      deletions: 0,
      error: undefined,
    });
    const apply = vi.spyOn(ClaudeStreamSession.prototype, 'applyRewindFiles');
    const { manager, sessions, a } = await openTwo();
    await manager.controlSessionAsync(a, { kind: 'rewindPreview', messageId: 'u-1' });
    // 確かめた後に次のターンが始まった
    sessions[0]!.receive(initLine(a));
    const result = await manager.controlSessionAsync(a, { kind: 'rewind', messageId: 'u-1' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('実行中');
    expect(apply).not.toHaveBeenCalled();
    manager.dispose();
  });
});

describe('自動圧縮のしきい値（Issue #2417）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    vi.restoreAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function attachFakeProc(session: ClaudeStreamSession): string[] {
    const written: string[] = [];
    (
      session as unknown as {
        proc: {
          killed: boolean;
          stdin: { write: (line: string) => void; destroyed: boolean; writable: boolean };
        };
      }
    ).proc = {
      killed: false,
      stdin: { write: (line) => written.push(line), destroyed: false, writable: true },
    };
    return written;
  }

  /** 1ターン完了させ、`get_context_usage`の応答で使用率を`usedPercent`にする。 */
  function finishTurn(
    session: ClaudeStreamSession,
    written: string[],
    uuid: string,
    usedPercent: number,
  ): void {
    const before = written.length;
    session.receive(assistantTextLine(uuid, '作業しました'));
    session.receive(resultLine());
    const line = written
      .slice(before)
      .find(
        (l) =>
          (JSON.parse(l) as { request?: { subtype?: string } }).request?.subtype ===
          'get_context_usage',
      );
    if (line === undefined) {
      throw new Error('get_context_usageが送られていません');
    }
    const { request_id: requestId } = JSON.parse(line) as { request_id: string };
    session.receive(
      buildControlResponse(requestId, { totalTokens: usedPercent * 1000, maxTokens: 100_000 }),
    );
  }

  const compactCount = (written: string[]): number =>
    written.filter((l) => {
      const parsed = JSON.parse(l) as { message?: { content?: Array<{ text?: string }> } };
      return parsed.message?.content?.[0]?.text === '/compact';
    }).length;

  it('越えたターンの後に/compactを1回だけ送り、既定に戻すと送らない', async () => {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    const id = (await manager.openNew('/workspace/a'))!;
    const session = sessions.at(-1)!;
    session.receive(initLine(id));
    const written = attachFakeProc(session);

    const set = await manager.controlSessionAsync(id, {
      kind: 'changeSetting',
      change: { setting: 'compactThreshold', value: 60 },
    });
    expect(set.ok).toBe(true);
    expect(set.settings?.compaction?.thresholdPercent).toBe(60);

    session.receive(userTextLine('u-1', '進めて'));
    finishTurn(session, written, 't1', 50);
    await flush();
    expect(compactCount(written)).toBe(0);

    session.receive(userTextLine('u-2', '続けて'));
    finishTurn(session, written, 't2', 70);
    await flush();
    expect(compactCount(written)).toBe(1);

    // 圧縮が効かず使用率が下がらなくても、繰り返し要求しない
    finishTurn(session, written, 't3', 70);
    await flush();
    expect(compactCount(written)).toBe(1);

    const reset = await manager.controlSessionAsync(id, {
      kind: 'changeSetting',
      change: { setting: 'compactThreshold', value: null },
    });
    expect(reset.settings?.compaction).toMatchObject({
      thresholdPercent: undefined,
      effective: 'default',
    });
    finishTurn(session, written, 't4', 90);
    await flush();
    expect(compactCount(written)).toBe(1);
  });
});

// 作業の変わり目の判定（Issue #2844）は実CLIを起動するため、判定の呼び出しだけ差し替える
vi.mock('../../src/view/taskProfile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/view/taskProfile')>()),
  judgeTaskProfile: vi.fn(),
}));

/** 難しい作業への変わり目。会話の最初でなくても3段目・highになる。 */
const HARD_TASK: TaskProfileReading = {
  moves: [0, 0, 1, 0],
  levels: [0, 0, 1, 0],
  depths: [0, 1, 0],
};

describe('ClaudeChatViewManager: 作業の変わり目での切り替え（Issue #2844）', () => {
  async function open(config: Record<string, unknown> = {}) {
    __mock.setConfig('agent', { 'chat.taskProfile.enabled': true, ...config });
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    const id = (await manager.openNew('/workspace/a'))!;
    const session = sessions.at(-1)!;
    session.setProfile({ id: 'p1', configDir: '/p1', settingsPath: '/p1/settings.json' });
    session.receive(initLine(id));
    session.receive(
      `${JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'init-models',
          response: {
            models: ['sonnet', 'opus'].map((value) => ({
              value,
              displayName: value,
              supportsEffort: true,
              supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
            })),
          },
        },
      })}\n`,
    );
    session.receive(resultLine());
    const entry = (
      manager as unknown as {
        panels: Map<
          string,
          {
            composerDraft?: string;
            composerSend?: { phase: string };
            modelSettings: { model: string; effort: string };
            taskManaged: boolean;
          }
        >;
      }
    ).panels.get(id)!;
    Object.assign(entry.modelSettings, { model: 'sonnet', effort: 'medium' });
    const switchModel = vi.spyOn(session, 'switchModel').mockResolvedValue('applied');
    const setModel = vi.spyOn(session, 'setModel').mockImplementation(() => undefined);
    const setEffort = vi.spyOn(session, 'setEffort').mockImplementation(() => undefined);
    const sent = vi.spyOn(session, 'sendOrQueue').mockReturnValue('sent');
    const send = async (text = 'ここを修正して') => {
      delete entry.composerSend;
      await manager.simulateWebviewMessage(id, { type: 'send', text });
      await vi.waitFor(() =>
        expect(['sent', 'failed', 'cancelled']).toContain(entry.composerSend?.phase),
      );
    };
    const notes = () =>
      session
        .getState()
        .items.map((item) => `${item.text}${item.detail}`)
        .filter((text) => /変わり目|自動切り替え/.test(text));
    return { entry, id, manager, notes, send, sent, session, setEffort, setModel, switchModel };
  }

  beforeEach(() => {
    __mock.reset();
    vi.restoreAllMocks();
    vi.mocked(judgeTaskProfile).mockReset().mockResolvedValue(HARD_TASK);
  });

  it('CLIがmodelを受け付けた後に、effortの案内を出さずに変えて送り、1行で知らせる', async () => {
    const { entry, notes, send, sent, setEffort, switchModel } = await open();
    sent.mockImplementation(() => {
      expect(entry.modelSettings).toMatchObject({ model: 'opus', effort: 'high' });
      return 'sent';
    });
    await send();
    expect(switchModel.mock.calls.map(([model]) => model)).toEqual(['opus']);
    expect(setEffort.mock.calls).toEqual([['high', true]]);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(notes()).toEqual([expect.stringContaining('opus / high')]);
  });

  it('送信に失敗したら、CLIと設定を元の値へ戻し、指示を残す', async () => {
    const { entry, send, sent, setEffort, setModel } = await open();
    sent.mockImplementation(() => {
      throw new Error('送れない');
    });
    await send();
    await vi.waitFor(() => expect(setModel).toHaveBeenCalledWith('sonnet'));
    expect(setEffort).toHaveBeenLastCalledWith('medium', true);
    expect(entry.modelSettings).toMatchObject({ model: 'sonnet', effort: 'medium' });
    expect(entry.composerDraft).toBe('ここを修正して');
  });

  it('元が「既定」なら、観測したmodelとその既定のeffortを明示して戻す', async () => {
    const { entry, send, sent, session, setEffort, setModel } = await open();
    Object.assign(entry.modelSettings, { model: '', effort: '' });
    vi.spyOn(session, 'getState').mockReturnValue({
      ...session.getState(),
      observedModel: { model: 'claude-sonnet-5-6', source: 'messageStart' },
    });
    sent.mockImplementation(() => {
      throw new Error('送れない');
    });
    await send();
    await vi.waitFor(() => expect(setModel).toHaveBeenCalledWith('claude-sonnet-5-6'));
    expect(setEffort).toHaveBeenLastCalledWith('medium', true);
  });

  it('元のmodelを確かめられないまま送信に失敗したら、保存した値は「既定」へ戻して知らせる', async () => {
    const { entry, send, sent, session } = await open();
    Object.assign(entry.modelSettings, { model: '', effort: '' });
    vi.spyOn(session, 'getState').mockReturnValue({
      ...session.getState(),
      observedModel: undefined,
    } as never);
    sent.mockImplementation(() => {
      throw new Error('送れない');
    });
    const noted = vi.spyOn(session, 'noteLocalEvent');
    await send();
    await vi.waitFor(() =>
      expect(noted.mock.calls.flat().join()).toContain('元のモデルとeffortへ戻せませんでした'),
    );
    expect(entry.modelSettings).toMatchObject({ model: '', effort: '' });
  });

  it('modelの切り替えを待つ間にeffortだけを手で選んだら、modelを元へ戻して選んだeffortで送る', async () => {
    const { entry, id, manager, send, sent, setModel, switchModel } = await open();
    switchModel.mockImplementation(async () => {
      await manager.simulateWebviewMessage(id, {
        type: 'config',
        key: 'reasoningEffort',
        value: 'xhigh',
      });
      return 'applied';
    });
    sent.mockImplementation(() => {
      expect(setModel).toHaveBeenLastCalledWith('sonnet');
      return 'sent';
    });
    await send();
    expect(sent).toHaveBeenCalledTimes(1);
    expect(entry.modelSettings).toMatchObject({ model: 'sonnet', effort: 'xhigh' });
  });

  it('/modelで指定した後の切り替えで送信に失敗したら、指定したmodelへ戻す', async () => {
    const { entry, send, sent, setModel } = await open();
    await send('/model haiku');
    await send('続けて');
    sent.mockImplementation(() => {
      throw new Error('送れない');
    });
    await send();
    await vi.waitFor(() => expect(setModel).toHaveBeenLastCalledWith('haiku'));
    expect(entry.modelSettings).toMatchObject({ model: 'haiku', effort: 'medium' });
  });

  it('/modelの後に別の経路でmodelが変わったら、送信の失敗ではその値へ戻す', async () => {
    const { entry, send, sent, setModel } = await open();
    await send('/model haiku');
    await send('続けて');
    Object.assign(entry.modelSettings, { model: 'fable' });
    sent.mockImplementation(() => {
      throw new Error('送れない');
    });
    await send();
    await vi.waitFor(() => expect(setModel).toHaveBeenLastCalledWith('fable'));
    expect(entry.modelSettings).toMatchObject({ model: 'fable', effort: 'medium' });
  });

  it('送る指示の判定中は、自動引き継ぎを始めない', async () => {
    const { entry, manager, session } = await open();
    const held = () =>
      (
        manager as unknown as { autoHandoffHeld: (entry: unknown, state: unknown) => boolean }
      ).autoHandoffHeld(entry, session.getState());
    expect(held()).toBe(false);
    entry.composerSend = { phase: 'choosingModel' };
    expect(held()).toBe(true);
    entry.composerSend = { phase: 'sent' };
    expect(held()).toBe(false);
  });

  it('手で選んだ後にCLIのコマンドを挟んでも、次の指示は選んだ値で送る', async () => {
    const { id, manager, send } = await open();
    await manager.simulateWebviewMessage(id, { type: 'config', key: 'model', value: 'opus' });
    await vi.waitFor(() => expect(manager['panels'].get(id)?.modelSettings.model).toBe('opus'));
    await send('/context');
    await send();
    expect(judgeTaskProfile).not.toHaveBeenCalled();
    await send();
    expect(judgeTaskProfile).toHaveBeenCalledTimes(1);
  });

  it('ローカルの推論先と、自動選択が有効な会話では判定しない', async () => {
    const local = await open();
    vi.spyOn(
      local.manager as unknown as { conversationInferenceOf: (entry: unknown) => string },
      'conversationInferenceOf',
    ).mockReturnValue('local');
    await local.send();
    const chosen = await open();
    vi.spyOn(
      chosen.manager as unknown as { autoModelOf: (entry: unknown) => unknown },
      'autoModelOf',
    ).mockReturnValue({
      isActive: true,
      prepare: async () => ({ kind: 'send', onSent: async () => {}, onFailed: async () => {} }),
    });
    await chosen.send();
    expect(local.sent).toHaveBeenCalledTimes(1);
    expect(chosen.sent).toHaveBeenCalledTimes(1);
    expect(judgeTaskProfile).not.toHaveBeenCalled();
  });

  it('CLIがmodelの変更に応答しなければ、休止して元の値で送る', async () => {
    const { entry, notes, send, sent, session, switchModel } = await open();
    const suspend = vi.spyOn(session, 'suspend').mockResolvedValue(true);
    switchModel.mockRejectedValue(new ControlTimeoutError('時間切れ'));
    await send();
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(entry.modelSettings).toMatchObject({ model: 'sonnet', effort: 'medium' });
    expect(notes()[0]).toContain('今のモデルとeffortで送ります');
  });

  it('手で選んだ直後の1回は判定せず送り、次の送信から判定する', async () => {
    const { id, manager, send, sent, switchModel } = await open();
    await manager.simulateWebviewMessage(id, { type: 'config', key: 'model', value: 'opus' });
    await vi.waitFor(() => expect(manager['panels'].get(id)?.modelSettings.model).toBe('opus'));
    await send();
    expect(sent).toHaveBeenCalledTimes(1);
    expect(judgeTaskProfile).not.toHaveBeenCalled();
    expect(switchModel).not.toHaveBeenCalled();
    await send();
    expect(judgeTaskProfile).toHaveBeenCalledTimes(1);
  });

  it('/modelをCLIへ直接送った次の1回も判定しない', async () => {
    const { send } = await open();
    await send('/model opus');
    await send();
    expect(judgeTaskProfile).not.toHaveBeenCalled();
    await send();
    expect(judgeTaskProfile).toHaveBeenCalledTimes(1);
  });

  it('OFF・タスク用の会話・応答中・CLIのコマンドでは判定しない', async () => {
    await (await open({ 'chat.taskProfile.enabled': false })).send();
    const task = await open();
    task.entry.taskManaged = true;
    await task.send();
    const busy = await open();
    vi.spyOn(busy.session, 'getState').mockReturnValue({ ...busy.session.getState(), busy: true });
    await busy.send();
    await (await open()).send('/compact');
    expect(judgeTaskProfile).not.toHaveBeenCalled();
  });

  it.each([
    ['指定なしで開いたら判定する', false, 1],
    ['modelを選んで開いたら、その値で送る', true, 0],
  ])('新しい会話の最初の指示も、%s', async (_name, isPicked, calls) => {
    const { manager } = await open();
    vi.spyOn(ClaudeStreamSession.prototype, 'switchModel').mockResolvedValue('applied');
    const sent = vi.spyOn(ClaudeStreamSession.prototype, 'sendOrQueue').mockReturnValue('sent');
    const id = await manager.openNewWithPrompt(
      '/workspace/a',
      '設計して',
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      isPicked,
    );
    expect(id).toBeDefined();
    expect(sent).toHaveBeenCalledTimes(1);
    expect(judgeTaskProfile).toHaveBeenCalledTimes(calls);
  });
});

describe('ClaudeChatViewManager: モデルの自動選択の設定（Issue #2426）', () => {
  const price = (model: string) => ({
    model,
    currency: 'USD',
    effectiveFrom: '2026-01-01',
    input: 1,
    output: 1,
  });

  async function open(hasStore = true) {
    const { sessions } = stubStartCapturing();
    const { manager } = createManager();
    if (hasStore) {
      manager.setAutoModel({ store: new AutoModelStore(), claudeUsedPercent: () => undefined });
    }
    const id = (await manager.openNew('/workspace/a'))!;
    const session = sessions.at(-1)!;
    session.setProfile({ id: 'p1', configDir: '/p1', settingsPath: '/p1/settings.json' });
    session.receive(initLine(id));
    session.receive(
      `${JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'init-models',
          response: {
            models: ['light-1', 'heavy-1', 'free-1'].map((value) => ({
              value,
              displayName: value,
            })),
          },
        },
      })}\n`,
    );
    const change = (value: AutoModelRequest | null) =>
      manager.controlSessionAsync(id, {
        kind: 'changeSetting',
        change: { setting: 'autoModel', value },
      });
    return { change, manager, id, session };
  }

  beforeEach(() => {
    __mock.reset();
    vi.restoreAllMocks();
    __mock.setConfig('agent', {
      'missionControl.tokenPrices': [price('light-1'), price('heavy-1')],
    });
  });

  it('候補にあり単価の分かる違う2モデルだけで有効にし、解除できる', async () => {
    const { change } = await open();
    const rejected: [AutoModelRequest, string][] = [
      [{ light: 'light-1', heavy: 'other', amount: 1 }, 'other'],
      [{ light: 'light-1', heavy: 'light-1', amount: 1 }, '違うモデル'],
      [{ light: 'light-1', heavy: 'free-1', amount: 1 }, 'tokenPrices'],
    ];
    for (const [value, reason] of rejected) {
      const result = await change(value);
      expect(result.ok).toBe(false);
      expect(result.error).toContain(reason);
      expect(result.settings?.autoModel).toEqual({ history: [] });
    }

    const on = await change({ light: 'light-1', heavy: 'heavy-1', amount: 0.5 });
    expect(on.ok).toBe(true);
    expect(on.settings?.autoModel?.settings).toEqual({
      light: 'light-1',
      heavy: 'heavy-1',
      budget: { amount: 0.5, currency: 'USD' },
    });

    const off = await change(null);
    expect(off.ok).toBe(true);
    expect(off.settings?.autoModel?.settings).toBeUndefined();
    expect(off.settings?.autoModel?.history).toMatchObject([{ kind: 'off' }]);
  });

  /** 手動で`free-1`を選んだ後に、2モデルの自動選択を有効にした会話。 */
  async function openActive() {
    const opened = await open();
    const { manager, id, session, change } = opened;
    // 応答中は選び直さないので、ターンを終えておく
    session.receive(resultLine());
    expect(session.getState().busy).toBe(false);
    const setModel = vi.spyOn(session, 'setModel').mockImplementation(() => undefined);
    const pickModel = (value: string) =>
      manager.controlSessionAsync(id, {
        kind: 'changeSetting',
        change: { setting: 'model', value },
      });
    await pickModel('free-1');
    expect((await change({ light: 'light-1', heavy: 'heavy-1', amount: 5 })).ok).toBe(true);
    setModel.mockClear();
    const switchModel = vi.spyOn(session, 'switchModel').mockResolvedValue('applied');
    const sent = vi.spyOn(session, 'sendOrQueue').mockReturnValue('sent');
    const suspend = vi.spyOn(session, 'suspend').mockResolvedValue(true);
    const entry = (
      manager as unknown as {
        panels: Map<
          string,
          {
            modelSettings: { model: string };
            composerDraft?: string;
            composerSend?: { phase: string };
            panel: { webview: { simulateMessage(message: unknown): void } };
          }
        >;
      }
    ).panels.get(id)!;
    /** 送り、結果が決まるまで待つ。 */
    const send = async () => {
      delete entry.composerSend;
      await manager.simulateWebviewMessage(id, { type: 'send', text: '送る指示' });
      await vi.waitFor(() =>
        expect(['sent', 'failed', 'cancelled']).toContain(entry.composerSend?.phase),
      );
    };
    return { ...opened, entry, pickModel, send, sent, setModel, suspend, switchModel };
  }

  it('CLIが受け付けた後に、選んだモデルで1回だけ送る', async () => {
    const { entry, send, sent, switchModel } = await openActive();
    sent.mockImplementation(() => {
      expect(entry.modelSettings.model).toBe('light-1');
      return 'sent';
    });
    await send();
    expect(switchModel.mock.calls.map(([model]) => model)).toEqual(['light-1']);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('CLIに断られたら送らず、元のモデルと指示を残す', async () => {
    const { entry, send, sent, suspend, switchModel } = await openActive();
    switchModel.mockRejectedValue(new Error('使えない'));
    await send();
    expect(sent).not.toHaveBeenCalled();
    expect(suspend).not.toHaveBeenCalled();
    expect(entry.modelSettings.model).toBe('free-1');
    expect(entry.composerDraft).toBe('送る指示');
  });

  it('応答が時間切れなら送らずにCLIを休止し、休止できなければ元のモデルへの変更を積む', async () => {
    const { entry, send, sent, setModel, suspend, switchModel } = await openActive();
    switchModel.mockRejectedValue(new ControlTimeoutError('時間切れ'));
    await send();
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(setModel).not.toHaveBeenCalled();
    suspend.mockResolvedValue(false);
    await send();
    expect(setModel).toHaveBeenCalledWith('free-1');
    expect(sent).not.toHaveBeenCalled();
    expect(entry.modelSettings.model).toBe('free-1');
  });

  it('送信に失敗したら、CLIと設定を元のモデルへ戻し、指示を残す', async () => {
    const { entry, send, sent, setModel } = await openActive();
    sent.mockImplementation(() => {
      throw new Error('送れない');
    });
    await send();
    await vi.waitFor(() => expect(setModel).toHaveBeenCalledWith('free-1'));
    expect(entry.modelSettings.model).toBe('free-1');
    expect(entry.composerDraft).toBe('送る指示');
  });

  it('応答を待つ間に利用者が選んだモデルは、上書きせずに送る', async () => {
    const { entry, pickModel, send, sent, switchModel } = await openActive();
    switchModel.mockImplementation(async () => {
      await pickModel('heavy-1');
      return 'applied';
    });
    await send();
    expect(entry.modelSettings.model).toBe('heavy-1');
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('応答を待つ間に取り消したら送らず、元のモデルと指示を残す', async () => {
    const { entry, send, sent, setModel, switchModel } = await openActive();
    switchModel.mockImplementation(async () => {
      entry.panel.webview.simulateMessage({ type: 'cancelSkillSelection' });
      return 'applied';
    });
    await send();
    expect(sent).not.toHaveBeenCalled();
    expect(setModel).toHaveBeenCalledWith('free-1');
    expect(entry.modelSettings.model).toBe('free-1');
    expect(entry.composerDraft).toBe('送る指示');
  });

  it('保存先が無ければ欄を出さず、変更も断る', async () => {
    const { change } = await open(false);
    const result = await change({ light: 'light-1', heavy: 'heavy-1', amount: 1 });
    expect(result.ok).toBe(false);
    expect(result.settings?.autoModel).toBeUndefined();
  });
});

/** 子（subagent）の全文を読む照合（Issue #2438）。記録は作り物で、本文はテスト用の短い文だけにする。 */
describe('ClaudeChatViewManager: 子の全文の照合', () => {
  const PROJECT = '/proj/slug';
  const CHILD = 'toolu_child_1';

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 記録の置き場のフェイク。`gate`を渡すと、子の記録を読み始めた所で止められる。 */
  const makeFs = (sessionId: string, gate?: { wait: Promise<void>; started: () => void }) => {
    const dir = `${PROJECT}/${sessionId}/subagents`;
    const side = (o: Record<string, unknown>): string =>
      JSON.stringify({ isSidechain: true, userType: 'external', ...o });
    const files = new Map<string, string>([
      [`${dir}/agent-a1.meta.json`, JSON.stringify({ toolUseId: CHILD })],
      [
        `${dir}/agent-a1.jsonl`,
        [
          side({
            type: 'user',
            uuid: 'c1',
            message: { role: 'user', content: [{ type: 'text', text: '調べてください' }] },
          }),
          JSON.stringify({ type: 'api-request', isSidechain: true, payload: 'x' }),
          side({
            type: 'assistant',
            uuid: 'c2',
            message: { id: 'c2', content: [{ type: 'text', text: '子の最終報告' }] },
          }),
        ].join('\n'),
      ],
    ]);
    const fs: FileSystemPort = {
      ...fakeFileSystem,
      readTextFile: async (target) => files.get(target),
      listDirectory: async (target) =>
        target === dir ? [...files.keys()].map((f) => f.slice(dir.length + 1)) : undefined,
      realPath: async (target) =>
        files.has(target) || target === dir || target === PROJECT ? target : undefined,
      fileInfo: async (target) => {
        const text = files.get(target);
        return text === undefined ? undefined : { isFile: true, size: text.length };
      },
      forEachLine: async (target, onLine) => {
        const text = files.get(target);
        if (text === undefined) return false;
        gate?.started();
        await gate?.wait;
        for (const line of text.split('\n')) onLine(line);
        return true;
      },
    };
    return fs;
  };

  const open = async (gate?: { wait: Promise<void>; started: () => void }) => {
    const { sessions } = stubStartCapturing();
    // 会話のidはopenNewが決めるので、フェイクの置き場は後から差し替える
    let fsFor: FileSystemPort = fakeFileSystem;
    const store = fakeStore({
      resolveTranscriptPath: async (id: string) => `${PROJECT}/${id}.jsonl`,
    });
    const { manager } = createManager({
      store,
      fs: new Proxy(fakeFileSystem, { get: (_t, key) => Reflect.get(fsFor, key) }),
    });
    const id = (await manager.openNew('/workspace/a'))!;
    fsFor = makeFs(id, gate);
    const session = sessions.at(-1)!;
    session.receive(initLine(id));
    session.receive(userTextLine('u-1', '子に調べさせて'));
    session.receive(
      `${JSON.stringify({
        type: 'assistant',
        uuid: 'a-1',
        message: {
          id: 'a-1',
          content: [
            {
              type: 'tool_use',
              id: CHILD,
              name: 'Agent',
              input: { subagent_type: 'x', prompt: 'p' },
            },
            {
              type: 'tool_use',
              id: 'toolu_child_2',
              name: 'Agent',
              input: { subagent_type: 'x', prompt: 'q' },
            },
          ],
        },
      })}\n`,
    );
    session.receive(
      `${JSON.stringify({
        type: 'user',
        uuid: 'r-1',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: CHILD, content: '子の最終報告' }],
        },
      })}\n`,
    );
    await flush();
    return { manager, id };
  };

  const read = (manager: ClaudeChatViewManager, id: string, childId: string) =>
    manager.controlSessionAsync(id, { kind: 'childHistory', childId, limit: 50 });

  it('親の項目が指す子だけ読め、親に出ている発言と子の記録だけの発言を区別する', async () => {
    const { manager, id } = await open();
    const result = await read(manager, id, CHILD);
    expect(result.ok).toBe(true);
    const history = result.childHistory;
    expect(history?.ok).toBe(true);
    if (history?.ok !== true) return;
    expect(history.page.messages.map((m) => [m.role, m.text, m.inParent])).toEqual([
      ['user', '調べてください', false],
      ['agent', '子の最終報告', true],
    ]);
    expect(history.page.coverage).toMatchObject({ total: 2, requestMissing: false });
  });

  it('親の会話に無い子IDは読まずにdeniedにする', async () => {
    const { manager, id } = await open();
    const result = await read(manager, id, 'toolu_other');
    expect(result.childHistory).toMatchObject({ ok: false, code: 'denied' });
  });

  it('閉じた会話はdeniedにする', async () => {
    const { manager, id } = await open();
    await manager.closeSession(id);
    expect((await read(manager, id, CHILD)).childHistory).toMatchObject({
      ok: false,
      code: 'denied',
    });
  });

  it('入力欄を閉じた会話でも読める（読み取りだけのため）', async () => {
    const { manager, id } = await open();
    const panels = (manager as unknown as { panels: Map<string, { inputLock: boolean }> }).panels;
    panels.get(id)!.inputLock = true;
    expect((await read(manager, id, CHILD)).childHistory?.ok).toBe(true);
  });

  it('読み取りの途中で会話が閉じたら、読んだ本文を返さずdeniedにする', async () => {
    let release: () => void = () => undefined;
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { manager, id } = await open({ wait, started });
    const pending = read(manager, id, CHILD);
    await startedPromise;
    await manager.closeSession(id);
    release();
    const result = await pending;
    expect(result.childHistory).toMatchObject({ ok: false, code: 'denied' });
    expect(JSON.stringify(result)).not.toContain('子の最終報告');
  });

  it('親に残る子でも記録が見つからなければfailedで、理由に絶対パスを含めない', async () => {
    const { manager, id } = await open();
    const result = await read(manager, id, 'toolu_child_2');
    expect(result.childHistory).toMatchObject({ ok: false, code: 'failed' });
    expect(JSON.stringify(result.childHistory)).not.toContain('/');
  });
});
