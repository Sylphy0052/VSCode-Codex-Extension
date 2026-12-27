import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppServerConnectionPort,
  NotificationHandler,
  ServerRequestHandler,
} from '../../src/appserver/connection';
import { noDefaults } from '../../src/codex/configToml';
import type { JsonRpcMessage } from '../../src/codex/jsonRpc';
import type { CodexProfile } from '../../src/codex/profileStore';
import type { Logger } from '../../src/log';
import { FileMentionCatalog, type FileScanPort } from '../../src/provider/fileMentions';
import type { FileSystemPort } from '../../src/session/ports';
import { ChatViewManager, type CodexProfileHost } from '../../src/view/chatView';
import type { SettingsProvider } from '../../src/view/settingsProvider';
import { FakeAppServerConnection } from '../helpers/fakeAppServerConnection';
import { __mock } from '../mocks/vscode';

/**
 * 会話ごとのアカウントのプロファイル（Issue #2427）。接続を2本（既定とプロファイル）持ち、
 * 通知・サーバー要求・切断がどの接続から来たかで宛先が分かれることを、偽の接続で確かめる。
 */

const log: Logger = {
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
const scan: FileScanPort = { scan: async () => [], readText: async () => undefined };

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
} as unknown as SettingsProvider;

/** `account/read`だけ自動で答える偽の接続。 */
class AccountConnection extends FakeAppServerConnection {
  account: unknown = { account: null, requiresOpenaiAuth: true };
  disposed = false;

  override request(method: string, params: unknown): Promise<JsonRpcMessage> {
    if (method === 'account/read') {
      this.requests.push({ id: 0, method, params });
      return Promise.resolve({ id: 0, result: this.account });
    }
    return super.request(method, params);
  }

  override dispose(): void {
    this.disposed = true;
    super.dispose();
  }
}

const chatgpt = (email: string): unknown => ({
  account: { type: 'chatgpt', email, planType: 'plus' },
  requiresOpenaiAuth: true,
});

const PROFILES: Record<string, CodexProfile> = {
  p1: { id: 'p1', cli: 'codex', name: '仕事', homeDir: '/fake/codex-home/profiles/p1' },
  p2: { id: 'p2', cli: 'codex', name: '個人', homeDir: '/fake/codex-home/profiles/p2' },
};

function createManager(host?: Partial<CodexProfileHost>): {
  manager: ChatViewManager;
  defaultConn: AccountConnection;
  profileConns: Map<string, AccountConnection>;
  /** プロファイルIDごとの`account/read`の答え。接続が作られる前に決めておく。 */
  accounts: Record<string, unknown>;
  created: string[];
} {
  const accounts: Record<string, unknown> = {};
  const profileConns = new Map<string, AccountConnection>();
  const created: string[] = [];
  let defaultConn: AccountConnection | undefined;
  const factory = (
    onNotification: NotificationHandler,
    onServerRequest: ServerRequestHandler,
    onDisconnect: () => void,
    profileHome?: string,
  ): AppServerConnectionPort => {
    const conn = new AccountConnection(onNotification, onServerRequest, onDisconnect);
    if (profileHome === undefined) {
      defaultConn = conn;
      conn.account = chatgpt('default@example.com');
    } else {
      const id = Object.values(PROFILES).find((p) => p.homeDir === profileHome)?.id ?? profileHome;
      conn.account = accounts[id] ?? conn.account;
      profileConns.set(id, conn);
      created.push(id);
    }
    return conn;
  };
  const profileHost: CodexProfileHost = {
    store: { get: async (id) => PROFILES[id] },
    ensureLayout: async () => ({
      linked: [],
      skipped: [],
      conflicted: [],
      configWritten: false,
    }),
    loginCommand: (home) => `login ${home}`,
    ...host,
  };
  const manager = new ChatViewManager(
    () => 'codex',
    settings,
    '/fake/codex-home',
    fakeFileSystem,
    new FileMentionCatalog(scan),
    log,
    () => undefined,
    () => false,
    () => undefined,
    factory,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    profileHost,
  );
  if (defaultConn === undefined) throw new Error('既定の接続が作られていません');
  return { manager, defaultConn, profileConns, accounts, created };
}

type Internals = {
  panels: Map<
    string,
    {
      profileId: string | undefined;
      session: {
        applyNotification: (m: string, p: unknown) => void;
        releasePendingApprovals: () => void;
        requestApproval: (r: unknown) => Promise<unknown>;
      };
    }
  >;
  forkFrom(entry: unknown, turnId: string | undefined): Promise<string | undefined>;
  clearFromHub(entry: unknown): Promise<string | undefined>;
  startSideQuestion(entry: unknown, question: string): Promise<void>;
};
const internals = (m: ChatViewManager): Internals => m as unknown as Internals;

async function openIn(
  manager: ChatViewManager,
  conn: FakeAppServerConnection,
  threadId: string,
  profileId?: string,
): Promise<void> {
  const opened = manager.openNew(
    '/workspace/root',
    undefined,
    undefined,
    false,
    undefined,
    profileId,
  );
  await vi.waitFor(() => expect(conn.requests.some((r) => r.method === 'thread/start')).toBe(true));
  conn.resolveFirst('thread/start', { thread: { id: threadId } });
  expect(await opened).toBe(threadId);
}

const approval = (threadId: string): Record<string, unknown> => ({
  threadId,
  itemId: 'i1',
  command: 'ls',
  cwd: '/workspace/root',
});

describe('ChatViewManager: 会話ごとのプロファイル (Issue #2427)', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    __mock.setConfig('codex', {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function twoConversations() {
    const ctx = createManager();
    ctx.accounts['p1'] = chatgpt('work@example.com');
    await openIn(ctx.manager, ctx.defaultConn, 'thread-D');
    // プロファイルの接続は最初の会話を開くときに作られる
    const opened = ctx.manager.openNew(
      '/workspace/root',
      undefined,
      undefined,
      false,
      undefined,
      'p1',
    );
    await vi.waitFor(() => expect(ctx.profileConns.has('p1')).toBe(true));
    const conn = ctx.profileConns.get('p1');
    if (conn === undefined) throw new Error('接続が無い');
    await vi.waitFor(() =>
      expect(conn.requests.some((r) => r.method === 'thread/start')).toBe(true),
    );
    conn.resolveFirst('thread/start', { thread: { id: 'thread-P' } });
    await opened;
    const { panels } = internals(ctx.manager);
    return {
      ...ctx,
      profileConn: conn,
      dEntry: panels.get('thread-D'),
      pEntry: panels.get('thread-P'),
    };
  }

  it('利用枠の通知は、別の接続の会話へ届かない', async () => {
    const { defaultConn, profileConn, dEntry, pEntry } = await twoConversations();
    expect(pEntry?.profileId).toBe('p1');
    const toD = vi.spyOn(dEntry!.session, 'applyNotification');
    const toP = vi.spyOn(pEntry!.session, 'applyNotification');

    defaultConn.notify('account/rateLimits/updated', { rateLimits: {} });
    expect(toD).toHaveBeenCalledTimes(1);
    expect(toP).not.toHaveBeenCalled();

    profileConn.notify('account/rateLimits/updated', { rateLimits: {} });
    expect(toD).toHaveBeenCalledTimes(1);
    expect(toP).toHaveBeenCalledTimes(1);
  });

  it('別の接続の会話のthreadIdを持つ承認要求は、渡さず拒否する', async () => {
    const { defaultConn, profileConn, dEntry, pEntry } = await twoConversations();
    const toD = vi.spyOn(dEntry!.session, 'requestApproval');
    const toP = vi.spyOn(pEntry!.session, 'requestApproval');

    const fromProfile = profileConn.serverRequest(
      1,
      'item/commandExecution/requestApproval',
      approval('thread-D'),
    );
    await expect(fromProfile).resolves.toEqual({ decision: 'decline' });
    const fromDefault = defaultConn.serverRequest(
      2,
      'item/commandExecution/requestApproval',
      approval('thread-P'),
    );
    await expect(fromDefault).resolves.toEqual({ decision: 'decline' });
    expect(toD).not.toHaveBeenCalled();
    expect(toP).not.toHaveBeenCalled();
  });

  it('片方の接続が切れても、もう片方の承認待ちは残り、共通画面の登録も残る', async () => {
    const { manager, defaultConn, profileConn, dEntry, pEntry } = await twoConversations();
    const releaseD = vi.spyOn(dEntry!.session, 'releasePendingApprovals');
    const releaseP = vi.spyOn(pEntry!.session, 'releasePendingApprovals');
    const disconnect = vi.spyOn(manager.conversations, 'disconnect');

    profileConn.simulateDisconnect();
    expect(releaseP).toHaveBeenCalledTimes(1);
    expect(releaseD).not.toHaveBeenCalled();
    // プロファイルの切断で、既定の接続に結び付く共通画面の登録を外さない
    expect(disconnect).not.toHaveBeenCalled();

    defaultConn.simulateDisconnect();
    expect(releaseD).toHaveBeenCalledTimes(1);
    expect(releaseP).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('プロファイルの通知・要求では共通画面の持ち主を引かない', async () => {
    const { manager, profileConn } = await twoConversations();
    const owner = vi.spyOn(manager.conversations, 'owner');
    profileConn.notify('turn/started', { threadId: 'thread-P', turn: { id: 't1' } });
    await profileConn
      .serverRequest(3, 'item/commandExecution/requestApproval', approval('nowhere'))
      .catch(() => undefined);
    expect(owner).not.toHaveBeenCalled();
  });

  it('未ログインのプロファイルでは会話を始めず、既定のアカウントで開かない', async () => {
    const { manager, defaultConn, profileConns } = createManager();
    const result = await manager.openNew(
      '/workspace/root',
      undefined,
      undefined,
      false,
      undefined,
      'p1',
    );
    expect(result).toBeUndefined();
    expect(__mock.messages.errors).toHaveLength(1);
    expect(__mock.messages.errors[0]).toContain('未ログイン');
    expect(__mock.messages.errors[0]).toContain('login /fake/codex-home/profiles/p1');
    expect(defaultConn.requests.some((r) => r.method === 'thread/start')).toBe(false);
    expect(internals(manager).panels.size).toBe(0);
    // ログイン前のプロファイルでapp-serverを残さない
    expect(profileConns.get('p1')?.disposed).toBe(true);
  });

  it('既定のアカウントや他のプロファイルと同じアカウントなら開かない', async () => {
    const same = createManager();
    same.accounts['p1'] = chatgpt('DEFAULT@example.com');
    const probe = same.manager.openNew(
      '/workspace/root',
      undefined,
      undefined,
      false,
      undefined,
      'p1',
    );
    await vi.waitFor(() => expect(same.profileConns.has('p1')).toBe(true));
    const c1 = same.profileConns.get('p1');
    if (c1 === undefined) throw new Error('接続が無い');
    await expect(probe).resolves.toBeUndefined();
    expect(__mock.messages.errors[0]).toContain('既定のアカウントと同じ');

    // 他のプロファイルは、起動済みの接続で確かめた分だけと照合する
    const ctx = createManager();
    ctx.accounts['p1'] = chatgpt('work@example.com');
    ctx.accounts['p2'] = chatgpt('Work@example.com');
    const first = ctx.manager.openNew(
      '/workspace/root',
      undefined,
      undefined,
      false,
      undefined,
      'p1',
    );
    await vi.waitFor(() => expect(ctx.profileConns.has('p1')).toBe(true));
    const p1 = ctx.profileConns.get('p1');
    if (p1 === undefined) throw new Error('接続が無い');
    await vi.waitFor(() => expect(p1.requests.some((r) => r.method === 'thread/start')).toBe(true));
    p1.resolveFirst('thread/start', { thread: { id: 'thread-P' } });
    await first;

    const second = ctx.manager.openNew(
      '/workspace/root',
      undefined,
      undefined,
      false,
      undefined,
      'p2',
    );
    await vi.waitFor(() => expect(ctx.profileConns.has('p2')).toBe(true));
    const p2 = ctx.profileConns.get('p2');
    if (p2 === undefined) throw new Error('接続が無い');
    await expect(second).resolves.toBeUndefined();
    expect(__mock.messages.errors.at(-1)).toContain('「仕事」と同じアカウント');
    expect(p2.disposed).toBe(true);
    expect(p1.disposed).toBe(false);
  });

  it('分岐・クリア・脇道の質問で、元の会話のprofileIdが続く', async () => {
    const { manager, profileConn, pEntry } = await twoConversations();
    const openThread = vi.spyOn(manager, 'openThread').mockResolvedValue(undefined);
    const forked = internals(manager).forkFrom(pEntry, undefined);
    await vi.waitFor(() =>
      expect(profileConn.requests.some((r) => r.method === 'thread/fork')).toBe(true),
    );
    profileConn.resolveFirst('thread/fork', { thread: { id: 'thread-F' } });
    await forked;
    // 会話ごとの承認設定を持たない会話なので、引き継ぐ設定（最後の引数）は無い（Issue #2797）
    expect(openThread).toHaveBeenCalledWith(
      'thread-F',
      expect.any(String),
      undefined,
      'p1',
      undefined,
    );

    const openNew = vi.spyOn(manager, 'openNew').mockResolvedValue(undefined);
    await internals(manager).clearFromHub(pEntry);
    expect(openNew).toHaveBeenCalledWith(
      '/workspace/root',
      undefined,
      undefined,
      false,
      undefined,
      'p1',
      undefined,
      undefined,
      // 引き継ぐ承認設定が無いので、承認の固定も無い（Issue #2883）
      undefined,
      // 元の会話が省リソースでない（Issue #2337）
      false,
    );

    // 脇道の質問のforkは、その会話の接続へ送る（既定の接続には送らない）
    const before = profileConn.requests.filter((r) => r.method === 'thread/fork').length;
    void internals(manager).startSideQuestion(pEntry, 'なぜ?');
    await vi.waitFor(() =>
      expect(profileConn.requests.filter((r) => r.method === 'thread/fork').length).toBe(
        before + 1,
      ),
    );
  });

  it('接続が切れたら、回答待ちの脇道の質問も時間切れを待たずに失敗を返す', async () => {
    const { manager, profileConn, pEntry } = await twoConversations();
    const run = manager as unknown as {
      runSideQuestion(entry: unknown, question: string, signal: AbortSignal): Promise<string>;
    };
    const answer = run.runSideQuestion(pEntry, 'なぜ?', new AbortController().signal);
    const failed = expect(answer).rejects.toThrow('回答が返りませんでした');
    await vi.waitFor(() =>
      expect(profileConn.requests.some((r) => r.method === 'thread/fork')).toBe(true),
    );
    profileConn.resolveFirst('thread/fork', { thread: { id: 'thread-S' } });
    await vi.waitFor(() =>
      expect(profileConn.requests.some((r) => r.method === 'turn/start')).toBe(true),
    );
    profileConn.resolveFirst('turn/start', { turn: { id: 'turn-S' } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    profileConn.simulateDisconnect();
    await failed;
  });

  it('開いている会話があるプロファイルの接続は閉じず、閉じた後は閉じられる', async () => {
    const { manager, profileConn, pEntry } = await twoConversations();
    expect(manager.profileConversationCounts().get('p1')).toBe(1);
    const refused = manager.closeProfileConnection('p1');
    expect(refused.ok).toBe(false);
    expect(profileConn.disposed).toBe(false);

    (manager as unknown as { teardown: (e: unknown) => void }).teardown(pEntry);
    expect(manager.profileConversationCounts().get('p1')).toBeUndefined();
    expect(manager.closeProfileConnection('p1')).toEqual({ ok: true });
    expect(profileConn.disposed).toBe(true);
  });

  it('接続を閉じる途中に始まろうとしている会話があるときは閉じない', async () => {
    const ctx = createManager();
    ctx.accounts['p1'] = chatgpt('work@example.com');
    const opening = ctx.manager.openNew(
      '/workspace/root',
      undefined,
      undefined,
      false,
      undefined,
      'p1',
    );
    await vi.waitFor(() => expect(ctx.profileConns.has('p1')).toBe(true));
    const conn = ctx.profileConns.get('p1');
    if (conn === undefined) throw new Error('接続が無い');
    // 準備中（会話はまだ無い）でも、閉じる要求は断る
    expect(ctx.manager.closeProfileConnection('p1').ok).toBe(false);
    await vi.waitFor(() =>
      expect(conn.requests.some((r) => r.method === 'thread/start')).toBe(true),
    );
    conn.resolveFirst('thread/start', { thread: { id: 'thread-P' } });
    await opening;
  });

  it('managerを閉じると、プロファイルの接続も全部閉じる', async () => {
    const { manager, defaultConn, profileConn } = await twoConversations();
    manager.dispose();
    expect(defaultConn.disposed).toBe(true);
    expect(profileConn.disposed).toBe(true);
  });

  it('プロファイルの差し込みが無いときは、指定されても既定のアカウントで開かない', async () => {
    const { manager, defaultConn } = createManager();
    // store無しのホストを模す
    (manager as unknown as { profileHost: undefined }).profileHost = undefined;
    const result = await manager.openNew(
      '/workspace/root',
      undefined,
      undefined,
      false,
      undefined,
      'p1',
    );
    expect(result).toBeUndefined();
    expect(defaultConn.requests.some((r) => r.method === 'thread/start')).toBe(false);
  });
  it('履歴の持ち主が削除済みのプロファイルなら、既定のアカウントで開かず理由を出す', async () => {
    const { manager, defaultConn } = createManager({ ownerOf: async () => 'gone' });
    await manager.openThread('thread-G', '削除済み', '/workspace/root');
    expect(__mock.messages.errors).toHaveLength(1);
    expect(__mock.messages.errors[0]).toContain('登録されていないプロファイル');
    expect(defaultConn.requests.some((r) => r.method === 'thread/resume')).toBe(false);
    expect(internals(manager).panels.size).toBe(0);
  });

  it('履歴の持ち主を確かめられなければ、既定のアカウントで開かず理由を出す', async () => {
    const { manager, defaultConn } = createManager({
      ownerOf: async () => {
        throw new Error('アカウントを確かめられません');
      },
    });
    await manager.openThread('thread-U', '不明', '/workspace/root');
    expect(__mock.messages.errors).toHaveLength(1);
    expect(__mock.messages.errors[0]).toContain('アカウントを確かめられません');
    expect(defaultConn.requests.some((r) => r.method === 'thread/resume')).toBe(false);
    expect(internals(manager).panels.size).toBe(0);
  });

  it('既定のアカウントと分かっている会話（分岐した直後など）は、持ち主を調べずに開く', async () => {
    const ownerOf = vi.fn(async () => {
      throw new Error('アカウントを確かめられません');
    });
    const { manager, defaultConn } = createManager({ ownerOf });
    void manager.openThread('thread-N', '分岐', '/workspace/root', null);
    await vi.waitFor(() =>
      expect(defaultConn.requests.some((r) => r.method === 'thread/resume')).toBe(true),
    );
    expect(ownerOf).not.toHaveBeenCalled();
  });

  it('持ち主が既定なら（ownerOfが何も返さなければ）従来どおり既定の接続で開く', async () => {
    const { manager, defaultConn, created } = createManager({ ownerOf: async () => undefined });
    void manager.openThread('thread-D2', '既定', '/workspace/root');
    await vi.waitFor(() =>
      expect(defaultConn.requests.some((r) => r.method === 'thread/resume')).toBe(true),
    );
    expect(created).toEqual([]);
  });
});
