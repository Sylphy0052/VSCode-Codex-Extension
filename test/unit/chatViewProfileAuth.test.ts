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
import { __mock, ViewColumn, window as fakeWindow } from '../mocks/vscode';

/**
 * プロファイルごとの利用枠・認証切れ・再ログイン後の読み直し（Issue #2427）。
 * 接続を2本（既定とプロファイル）持ち、片方の出来事がもう片方へ及ばないことを偽の接続で確かめる。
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

const chatgpt = (email: string): unknown => ({
  account: { type: 'chatgpt', email, planType: 'plus' },
  requiresOpenaiAuth: true,
});

const window = (usedPercent: number, windowDurationMins: number, resetsAt: number): unknown => ({
  usedPercent,
  windowDurationMins,
  resetsAt,
});

/** `account/read`と`account/rateLimits/read`だけ自動で答え、起動し直しを数える偽の接続。 */
class ProfileConnection extends FakeAppServerConnection {
  account: unknown = { account: null, requiresOpenaiAuth: true };
  /** `account/rateLimits/read`の答え。`undefined`なら失敗させる。 */
  rateLimits: unknown = {
    rateLimits: { limitId: 'codex', primary: window(10, 300, 2_000_000_000) },
  };
  restarts = 0;

  override request(method: string, params: unknown): Promise<JsonRpcMessage> {
    if (method === 'account/read') {
      this.requests.push({ id: 0, method, params });
      // 応答しないapp-serverを模す
      if (this.account === 'never') return new Promise(() => undefined);
      return Promise.resolve({ id: 0, result: this.account });
    }
    if (method === 'account/rateLimits/read') {
      this.requests.push({ id: 0, method, params });
      return this.rateLimits === undefined
        ? Promise.reject(new Error('rate limits unavailable'))
        : Promise.resolve({ id: 0, result: this.rateLimits });
    }
    if (method === 'thread/resume') {
      this.requests.push({ id: 0, method, params });
      const threadId = (params as { threadId: string }).threadId;
      return Promise.resolve({ id: 0, result: { thread: { id: threadId, turns: [] } } });
    }
    if (method === 'config/read') {
      return Promise.resolve({ id: 0, result: {} });
    }
    return super.request(method, params);
  }

  disposed = false;

  override dispose(): void {
    this.disposed = true;
    super.dispose();
  }

  restart(): void {
    this.restarts += 1;
    this.simulateDisconnect();
  }
}

const PROFILES: Record<string, CodexProfile> = {
  p1: { id: 'p1', cli: 'codex', name: '仕事', homeDir: '/fake/codex-home/profiles/p1' },
  p2: { id: 'p2', cli: 'codex', name: '個人', homeDir: '/fake/codex-home/profiles/p2' },
};

function createManager(): {
  manager: ChatViewManager;
  defaultConn: ProfileConnection;
  profileConns: Map<string, ProfileConnection>;
  accounts: Record<string, unknown>;
  /** プロファイルIDごとの`account/rateLimits/read`の答え。接続が作られる前に決める。 */
  limits: Record<string, unknown>;
} {
  const accounts: Record<string, unknown> = {
    p1: chatgpt('work@example.com'),
    p2: chatgpt('home@example.com'),
  };
  const limits: Record<string, unknown> = {};
  const profileConns = new Map<string, ProfileConnection>();
  let defaultConn: ProfileConnection | undefined;
  const factory = (
    onNotification: NotificationHandler,
    onServerRequest: ServerRequestHandler,
    onDisconnect: () => void,
    profileHome?: string,
  ): AppServerConnectionPort => {
    const conn = new ProfileConnection(onNotification, onServerRequest, onDisconnect);
    if (profileHome === undefined) {
      defaultConn = conn;
      conn.account = chatgpt('default@example.com');
    } else {
      const id = Object.values(PROFILES).find((p) => p.homeDir === profileHome)?.id ?? profileHome;
      conn.account = accounts[id];
      if (id in limits) conn.rateLimits = limits[id];
      profileConns.set(id, conn);
    }
    return conn;
  };
  const profileHost: CodexProfileHost = {
    store: { get: async (id) => PROFILES[id], list: async () => Object.values(PROFILES) },
    ensureLayout: async () => ({ linked: [], skipped: [], conflicted: [], configWritten: false }),
    loginCommand: (home) => `login ${home}`,
    ownerOf: async (threadId) => (threadId === 'thread-R' ? 'p1' : undefined),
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
  return { manager, defaultConn, profileConns, accounts, limits };
}

interface Entry {
  profileId: string | undefined;
  authNoticed: boolean;
  session: {
    noteLocalEvent: (id: string, text: string) => void;
    getState: () => {
      restore?: { state: string; message?: string | undefined };
      busy: boolean;
      queued: unknown[];
      items: unknown[];
      usage?: { limited?: boolean };
    };
    applyNotification: (m: string, p: unknown) => void;
  };
}
type Internals = {
  panels: Map<string, Entry>;
  settingsSnapshotFor(entry: Entry): { profileUsage?: Record<string, unknown> };
  handleMessage(entry: Entry, message: unknown): Promise<void>;
};
const internals = (m: ChatViewManager): Internals => m as unknown as Internals;

async function open(
  manager: ChatViewManager,
  conn: FakeAppServerConnection,
  threadId: string,
  profileId?: string,
): Promise<Entry> {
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
  const entry = internals(manager).panels.get(threadId);
  if (entry === undefined) throw new Error('会話が無い');
  return entry;
}

/** プロファイルの接続は最初の会話を開くときに作られる。作られた接続で`thread/start`へ答える。 */
async function openProfile(
  ctx: { manager: ChatViewManager; profileConns: Map<string, ProfileConnection> },
  id: string,
  threadId: string,
): Promise<Entry> {
  const opened = ctx.manager.openNew('/workspace/root', undefined, undefined, false, undefined, id);
  await vi.waitFor(() => expect(ctx.profileConns.has(id)).toBe(true));
  const conn = ctx.profileConns.get(id) as ProfileConnection;
  await vi.waitFor(() => expect(conn.requests.some((r) => r.method === 'thread/start')).toBe(true));
  conn.resolveFirst('thread/start', { thread: { id: threadId } });
  expect(await opened).toBe(threadId);
  return internals(ctx.manager).panels.get(threadId) as Entry;
}

async function threeConversations(): Promise<
  ReturnType<typeof createManager> & { d: Entry; p1: Entry; p2: Entry }
> {
  const ctx = createManager();
  const d = await open(ctx.manager, ctx.defaultConn, 'thread-D');
  const p1 = await openProfile(ctx, 'p1', 'thread-P1');
  const p2 = await openProfile(ctx, 'p2', 'thread-P2');
  return { ...ctx, d, p1, p2 };
}

describe('ChatViewManager: プロファイルの利用枠・認証切れ・再ログイン (Issue #2427)', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    __mock.setConfig('codex', {});
    // 通知のボタンは押さない（端末はモックに無い）
    __mock.showWarningMessageAnswer = undefined;
    __mock.showInformationMessageAnswer = undefined;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('利用枠', () => {
    it('会話を開いた直後に1回読み、接続ごとの値を状態欄へ出す。既定の会話には付けない', async () => {
      const ctx = createManager();
      const d = await open(ctx.manager, ctx.defaultConn, 'thread-D');
      ctx.limits['p1'] = {
        rateLimits: {
          limitId: 'codex',
          primary: window(42.4, 300, 2_000_000_000),
          secondary: window(7, 10080, 2_000_100_000),
        },
      };
      const p1 = await openProfile(ctx, 'p1', 'thread-P1');
      const conn = ctx.profileConns.get('p1') as ProfileConnection;

      await vi.waitFor(() =>
        expect(internals(ctx.manager).settingsSnapshotFor(p1).profileUsage).toMatchObject({
          status: 'ok',
          fiveHourPct: 42.4,
          weeklyPct: 7,
          name: '仕事',
        }),
      );
      expect(conn.requests.filter((r) => r.method === 'account/rateLimits/read')).toHaveLength(1);
      // 既定の会話には付かない・既定の接続は読まれない
      expect(internals(ctx.manager).settingsSnapshotFor(d).profileUsage).toBeUndefined();
      expect(ctx.defaultConn.requests.some((r) => r.method === 'account/rateLimits/read')).toBe(
        false,
      );
    });

    it('通知は来た接続のプロファイルだけを更新し、ステータスバー用の読み取りには流れない', async () => {
      const { manager, defaultConn, profileConns, d, p1, p2 } = await threeConversations();
      const view = (e: Entry): Record<string, unknown> | undefined =>
        internals(manager).settingsSnapshotFor(e).profileUsage;
      await vi.waitFor(() => expect(view(p2)).toMatchObject({ status: 'ok' }));

      profileConns.get('p1')?.notify('account/rateLimits/updated', {
        rateLimits: { limitId: 'codex', primary: window(100, 300, 2_000_000_000) },
      });
      expect(view(p1)).toMatchObject({ status: 'ok', fiveHourPct: 100 });
      expect(view(p2)).toMatchObject({ fiveHourPct: 10 });
      // 上限到達の判定も、その会話の接続の値だけ
      expect(p1.session.getState().usage?.limited).toBe(true);
      expect(p2.session.getState().usage?.limited).toBeUndefined();
      expect(d.session.getState().usage?.limited).toBeUndefined();

      // ステータスバーが使う読み取りは既定の接続だけに問い合わせる
      defaultConn.rateLimits = {
        rateLimits: { limitId: 'codex', primary: window(3, 300, 2_000_000_000) },
      };
      const snapshot = await manager.readUsage();
      expect(snapshot?.usedPercent).toBe(3);
      expect(
        profileConns.get('p1')?.requests.filter((r) => r.method === 'account/rateLimits/read'),
      ).toHaveLength(1);

      // 既定の通知もプロファイルの会話へは届かない
      defaultConn.notify('account/rateLimits/updated', {
        rateLimits: { limitId: 'codex', primary: window(100, 300, 2_000_000_000) },
      });
      expect(d.session.getState().usage?.limited).toBe(true);
      expect(view(p2)).toMatchObject({ fiveHourPct: 10 });
      expect(p2.session.getState().usage?.limited).toBeUndefined();
    });

    it('読み取りに失敗したら古い値を出さず、取得できないと分かる', async () => {
      const ctx = createManager();
      ctx.limits['p1'] = undefined;
      const p1 = await openProfile(ctx, 'p1', 'thread-P1');
      await vi.waitFor(() =>
        expect(internals(ctx.manager).settingsSnapshotFor(p1).profileUsage).toMatchObject({
          status: 'failed',
        }),
      );
    });
  });

  describe('認証切れ', () => {
    const expiredTurn = (threadId: string): Record<string, unknown> => ({
      threadId,
      turn: { id: 't1', status: 'failed', error: { message: 'x', codexErrorInfo: 'unauthorized' } },
    });

    it('片方の認証切れはもう片方と既定の会話に出ず、同じ認証切れを重ねない', async () => {
      const { profileConns, d, p1, p2 } = await threeConversations();
      const notes = (e: Entry): ReturnType<typeof vi.spyOn> =>
        vi.spyOn(e.session, 'noteLocalEvent');
      const nd = notes(d);
      const n1 = notes(p1);
      const n2 = notes(p2);
      const conn = profileConns.get('p1') as ProfileConnection;

      conn.notify('turn/completed', expiredTurn('thread-P1'));
      await vi.waitFor(() => expect(n1).toHaveBeenCalledTimes(1));
      expect(String(n1.mock.calls[0]?.[1])).toContain('login /fake/codex-home/profiles/p1');
      expect(String(n1.mock.calls[0]?.[1])).toContain('既定のアカウントには切り替えていません');

      // 同じ会話へ続けて届いても案内は1回
      conn.notify('turn/completed', expiredTurn('thread-P1'));
      conn.notify('error', {
        threadId: 'thread-P1',
        turnId: 't2',
        willRetry: false,
        error: { message: 'x', codexErrorInfo: 'unauthorized' },
      });
      conn.notify('account/updated', { authMode: null });
      await Promise.resolve();
      expect(n1).toHaveBeenCalledTimes(1);
      expect(nd).not.toHaveBeenCalled();
      expect(n2).not.toHaveBeenCalled();
    });

    it('既定の接続の認証切れは既定の会話にだけ、設定パネルと同じコマンドで案内する', async () => {
      const { defaultConn, d, p1 } = await threeConversations();
      const nd = vi.spyOn(d.session, 'noteLocalEvent');
      const n1 = vi.spyOn(p1.session, 'noteLocalEvent');
      defaultConn.notify('account/updated', { authMode: null });
      await vi.waitFor(() => expect(nd).toHaveBeenCalledTimes(1));
      expect(String(nd.mock.calls[0]?.[1])).toContain('`codex login`');
      expect(n1).not.toHaveBeenCalled();
    });

    it('errorはwillRetryがtrueの間は認証切れとして扱わない', async () => {
      const { profileConns, p1 } = await threeConversations();
      const n1 = vi.spyOn(p1.session, 'noteLocalEvent');
      const conn = profileConns.get('p1') as ProfileConnection;
      conn.notify('error', {
        threadId: 'thread-P1',
        turnId: 't1',
        willRetry: true,
        error: { message: 'x', codexErrorInfo: 'unauthorized' },
      });
      await Promise.resolve();
      expect(n1).not.toHaveBeenCalled();
      expect(p1.authNoticed).toBe(false);
    });

    it('authModeのキーが無いaccount/updatedでは何も変えず、文字列なら解除する', async () => {
      const { profileConns, p1 } = await threeConversations();
      const conn = profileConns.get('p1') as ProfileConnection;
      conn.notify('account/updated', { authMode: null });
      expect(p1.authNoticed).toBe(true);

      conn.notify('account/updated', { reason: 'workspaceRoutingReady' });
      expect(p1.authNoticed).toBe(true);

      conn.notify('account/updated', { authMode: 'chatgpt', planType: 'plus' });
      expect(p1.authNoticed).toBe(false);

      // キーが無い通知は、案内が無い状態も変えない
      conn.notify('account/updated', { planType: 'plus' });
      expect(p1.authNoticed).toBe(false);
    });

    it('認証切れのターンを自動で送り直さない', async () => {
      const { profileConns, p1 } = await threeConversations();
      const conn = profileConns.get('p1') as ProfileConnection;
      const before = conn.requests.filter((r) => r.method === 'turn/start').length;
      conn.notify('turn/completed', expiredTurn('thread-P1'));
      await Promise.resolve();
      expect(conn.requests.filter((r) => r.method === 'turn/start')).toHaveLength(before);
      expect(p1.session.getState().busy).toBe(false);
    });
  });

  describe('認証切れの直後の待ち行列', () => {
    const turnEnd = (threadId: string, authFailed: boolean): Record<string, unknown> => ({
      threadId,
      turn: authFailed
        ? { id: 't1', status: 'failed', error: { message: 'x', codexErrorInfo: 'unauthorized' } }
        : { id: 't1', status: 'completed' },
    });

    it.each([
      ['プロファイルの会話', 'p1'],
      ['既定の会話', undefined],
    ])('%sは認証切れで失敗したターンの後に待たせた指示を送らず待ち行列に残す', async (_n, id) => {
      const ctx = await threeConversations();
      const conn =
        id === undefined ? ctx.defaultConn : (ctx.profileConns.get(id) as ProfileConnection);
      const entry = id === undefined ? ctx.d : ctx.p1;
      const threadId = id === undefined ? 'thread-D' : 'thread-P1';
      const starts = (): number => conn.requests.filter((r) => r.method === 'turn/start').length;

      conn.notify('turn/started', { threadId, turn: { id: 't1' } });
      await internals(ctx.manager).handleMessage(entry, { type: 'send', text: 'next' });
      expect(entry.session.getState().queued).toHaveLength(1);
      const before = starts();
      conn.notify('turn/completed', turnEnd(threadId, true));
      await Promise.resolve();
      expect(starts()).toBe(before);
      expect(entry.session.getState().queued).toHaveLength(1);
    });
  });

  describe('再ログインが通らなかった会話', () => {
    it('重複アカウントでは読み込み直さず送信を止め、再試行も判定を通し、後で成功すれば読み込み直す', async () => {
      const { manager, profileConns, p1 } = await threeConversations();
      const c1 = profileConns.get('p1') as ProfileConnection;
      const resumes = (): number => c1.requests.filter((r) => r.method === 'thread/resume').length;
      const items = p1.session.getState().items.length;
      c1.account = chatgpt('default@example.com');

      const failed = await manager.reloginProfile('p1');
      expect(failed.ok).toBe(false);
      expect(resumes()).toBe(0);
      const state = p1.session.getState();
      expect(state.restore?.state).toBe('failed');
      expect(state.restore?.message).toContain('既定のアカウントと同じ');
      expect(state.items.length).toBeGreaterThanOrEqual(items);

      // 送信は止まったまま。「再試行」も確認をやり直すだけで、重複のままresumeしない
      await internals(manager).handleMessage(p1, { type: 'send', text: 'hi' });
      expect(c1.requests.some((r) => r.method === 'turn/start')).toBe(false);
      await internals(manager).handleMessage(p1, { type: 'resume' });
      expect(resumes()).toBe(0);
      expect(p1.session.getState().restore?.state).toBe('failed');

      // 別のアカウントで入り直せば、止めていた会話も読み込み直される
      c1.account = chatgpt('other@example.com');
      const ok = await manager.reloginProfile('p1');
      expect(ok.ok).toBe(true);
      expect(resumes()).toBe(1);
      expect(p1.session.getState().restore).toBeUndefined();
    });

    it('復元しただけで読み込んでいない会話も、確認が通るまで読み込ませない', async () => {
      const { manager, profileConns } = await threeConversations();
      const panel = fakeWindow.createWebviewPanel('codex.chat', 'x', ViewColumn.Active, {});
      await manager.restorePanel(panel, { threadId: 'thread-R' });
      const restored = internals(manager).panels.get('thread-R') as Entry;
      const c1 = profileConns.get('p1') as ProfileConnection;
      const resumed = (): unknown[] =>
        c1.requests
          .filter((r) => r.method === 'thread/resume')
          .map((r) => (r.params as { threadId?: unknown }).threadId);

      // 確認の最中に読み込もうとしても、判定が出る前には再開しない
      c1.account = chatgpt('default@example.com');
      const pending = manager.reloginProfile('p1');
      await internals(manager).handleMessage(restored, { type: 'resume' });
      expect((await pending).ok).toBe(false);
      expect(resumed()).toEqual([]);

      // 確認が通らなかった後も同じ。「会話を読み込む」は確認のやり直しになる
      await internals(manager).handleMessage(restored, { type: 'resume' });
      expect(resumed()).toEqual([]);
      expect(restored.session.getState().restore).toBeDefined();

      // 自動再開も同じところで止まる
      const prepare = (
        restored as unknown as { limitAutoResume: { port: { prepare: () => Promise<void> } } }
      ).limitAutoResume.port.prepare;
      await expect(prepare()).rejects.toThrow('ログインを確認できていません');
      expect(resumed()).toEqual([]);

      // 別のアカウントで入り直せば、止めていた会話と一緒に読み込める
      c1.account = chatgpt('other@example.com');
      await internals(manager).handleMessage(restored, { type: 'resume' });
      expect(resumed()).toEqual(['thread-P1', 'thread-R']);
      expect(restored.session.getState().restore).toBeUndefined();
    });

    it('起動していないプロファイルとの重複で止まった後は、新しい会話も同じ比べ方で断る', async () => {
      const ctx = createManager();
      await openProfile(ctx, 'p1', 'thread-P1');
      const c1 = ctx.profileConns.get('p1') as ProfileConnection;
      const starts = (): number => c1.requests.filter((r) => r.method === 'thread/start').length;
      // p2は一度も開いていない。p2と同じアカウントへ入り直してしまった場合
      c1.account = chatgpt('home@example.com');
      expect((await ctx.manager.reloginProfile('p1')).ok).toBe(false);
      const before = starts();
      const opened = await ctx.manager
        .openNew('/workspace/root', undefined, undefined, false, undefined, 'p1')
        .catch(() => undefined);
      expect(opened).toBeUndefined();
      expect(starts()).toBe(before);
      await ctx.manager.openThread('thread-R', '履歴', '/workspace/root').catch(() => undefined);
      expect(c1.requests.some((r) => r.method === 'thread/resume')).toBe(false);

      // 別のアカウントなら、履歴から開いても読み込める
      c1.account = chatgpt('other@example.com');
      await ctx.manager.openThread('thread-R', '履歴', '/workspace/root');
      expect(c1.requests.some((r) => r.method === 'thread/resume')).toBe(true);
    });

    it('確認の途中で例外が出ても、会話を読み込み中のまま残さず、次の確認で戻る', async () => {
      const { manager, profileConns, p1 } = await threeConversations();
      const c1 = profileConns.get('p1') as ProfileConnection;
      const restart = vi.spyOn(c1, 'restart').mockImplementationOnce(() => {
        throw new Error('起動できません');
      });
      const failed = await manager.reloginProfile('p1');
      expect(failed).toEqual({
        ok: false,
        message: 'ログインを確認できませんでした: 起動できません',
      });
      expect(p1.session.getState().restore?.state).toBe('failed');

      const ok = await manager.reloginProfile('p1');
      expect(ok.ok).toBe(true);
      expect(restart).toHaveBeenCalledTimes(2);
      expect(p1.session.getState().restore).toBeUndefined();
    });

    it('他のプロファイルが応答しなければ期限で打ち切り、一時的な接続を閉じて続ける', async () => {
      const ctx = await threeConversations();
      const internal = ctx.manager as unknown as { closeConnection(id: string): void };
      internal.closeConnection('p2');
      ctx.profileConns.delete('p2');
      ctx.accounts['p2'] = 'never';
      vi.useFakeTimers();
      try {
        const pending = ctx.manager.reloginProfile('p1');
        await vi.advanceTimersByTimeAsync(20_000);
        expect((await pending).ok).toBe(true);
        expect(ctx.profileConns.get('p2')?.disposed).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('未起動のプロファイルとの重複も再ログインで断る', async () => {
      const ctx = await threeConversations();
      // p2の接続を閉じて未起動に戻す（会話を閉じていないので、接続だけ捨てる）
      const internal = ctx.manager as unknown as { closeConnection(id: string): void };
      internal.closeConnection('p2');
      ctx.profileConns.delete('p2');
      const c1 = ctx.profileConns.get('p1') as ProfileConnection;
      c1.account = chatgpt('home@example.com');
      const result = await ctx.manager.reloginProfile('p1');
      expect(result.ok).toBe(false);
      expect(result.message).toContain('同じアカウント');
    });
  });

  describe('再ログイン後の読み直し', () => {
    it('該当の接続だけを起動し直し、同じ接続の会話をresumeして案内を解く', async () => {
      const { manager, defaultConn, profileConns, d, p1, p2 } = await threeConversations();
      const c1 = profileConns.get('p1') as ProfileConnection;
      const c2 = profileConns.get('p2') as ProfileConnection;
      c1.notify('account/updated', { authMode: null });
      expect(p1.authNoticed).toBe(true);

      const result = await manager.reloginProfile('p1');
      expect(result.ok).toBe(true);
      expect(c1.restarts).toBe(1);
      expect(c2.restarts).toBe(0);
      expect(defaultConn.restarts).toBe(0);
      expect(c1.requests.filter((r) => r.method === 'thread/resume')).toHaveLength(1);
      expect(c2.requests.some((r) => r.method === 'thread/resume')).toBe(false);
      expect(defaultConn.requests.some((r) => r.method === 'thread/resume')).toBe(false);
      expect(p1.authNoticed).toBe(false);
      expect(p1.session.getState().restore).toBeUndefined();
      expect(d.authNoticed).toBe(false);
      expect(p2.session.getState().restore).toBeUndefined();
    });

    it('実行中のターンがあれば起動し直さず理由を返す', async () => {
      const { manager, profileConns, p1 } = await threeConversations();
      const c1 = profileConns.get('p1') as ProfileConnection;
      c1.notify('turn/started', { threadId: 'thread-P1', turn: { id: 't1' } });
      expect(p1.session.getState().busy).toBe(true);
      const result = await manager.reloginProfile('p1');
      expect(result.ok).toBe(false);
      expect(result.message).toContain('実行中');
      expect(c1.restarts).toBe(0);
    });

    it('未ログインのままなら案内を残し、別のアカウントに変わっていたら会話へ出す', async () => {
      const { manager, accounts, profileConns, p1 } = await threeConversations();
      const c1 = profileConns.get('p1') as ProfileConnection;
      const note = vi.spyOn(p1.session, 'noteLocalEvent');
      c1.notify('account/updated', { authMode: null });
      await vi.waitFor(() => expect(note).toHaveBeenCalledTimes(1));

      c1.account = { account: null, requiresOpenaiAuth: true };
      const failed = await manager.reloginProfile('p1');
      expect(failed.ok).toBe(false);
      expect(failed.message).toContain('未ログイン');
      expect(p1.authNoticed).toBe(true);

      accounts['p1'] = chatgpt('other@example.com');
      c1.account = chatgpt('other@example.com');
      const changed = await manager.reloginProfile('p1');
      expect(changed.ok).toBe(true);
      expect(note.mock.calls.some((c) => String(c[1]).includes('アカウントが変わりました'))).toBe(
        true,
      );
      expect(p1.authNoticed).toBe(false);
    });

    it('再ログイン先が既定のアカウントと同じなら断り、案内を残す', async () => {
      const { manager, profileConns, p1 } = await threeConversations();
      const c1 = profileConns.get('p1') as ProfileConnection;
      c1.notify('account/updated', { authMode: null });
      c1.account = chatgpt('default@example.com');
      const result = await manager.reloginProfile('p1');
      expect(result.ok).toBe(false);
      expect(result.message).toContain('既定のアカウントと同じ');
      expect(p1.authNoticed).toBe(true);
    });

    it('起動し直しの間は送信と新しい開始・閉じる操作を止める', async () => {
      const { manager, profileConns } = await threeConversations();
      const c1 = profileConns.get('p1') as ProfileConnection;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const original = c1.request.bind(c1);
      vi.spyOn(c1, 'request').mockImplementation(async (method, params) => {
        if (method === 'account/read') await gate;
        return original(method, params);
      });
      const pending = manager.reloginProfile('p1');
      await vi.waitFor(() => expect(c1.restarts).toBe(1));

      expect(manager.closeProfileConnection('p1').ok).toBe(false);
      expect((await manager.reloginProfile('p1')).ok).toBe(false);
      const blocked = await manager.openNew(
        '/workspace/root',
        undefined,
        undefined,
        false,
        undefined,
        'p1',
      );
      expect(blocked).toBeUndefined();
      expect(__mock.messages.errors.some((m) => m.includes('ログインの確認中'))).toBe(true);

      release();
      expect((await pending).ok).toBe(true);
    });
  });
});
