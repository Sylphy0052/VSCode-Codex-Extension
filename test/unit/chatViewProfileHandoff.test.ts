import * as nodeFs from 'node:fs';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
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
import type { SessionStore } from '../../src/session/sessionStore';
import { ChatViewManager, type CodexProfileHost } from '../../src/view/chatView';
import type { SettingsProvider } from '../../src/view/settingsProvider';
import { FakeAppServerConnection } from '../helpers/fakeAppServerConnection';
import { __mock } from '../mocks/vscode';

/**
 * 引き継ぎ先の会話は、元の会話と同じプロファイルの接続で開く（Issue #2427）。
 * 既定の接続へ落ちると、別アカウントの利用枠で動いてしまう。
 * 組み立ては`chatViewProfiles.test.ts`と同じ（接続2本の偽物）。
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
  email = 'default@example.com';

  override request(method: string, params: unknown): Promise<JsonRpcMessage> {
    if (method === 'account/read') {
      this.requests.push({ id: 0, method, params });
      return Promise.resolve({
        id: 0,
        result: {
          account: { type: 'chatgpt', email: this.email, planType: 'plus' },
          requiresOpenaiAuth: true,
        },
      });
    }
    return super.request(method, params);
  }
}

const PROFILES: Record<string, CodexProfile> = {
  p1: { id: 'p1', cli: 'codex', name: '仕事', homeDir: '/fake/codex-home/profiles/p1' },
};

const threadCount = (conn: FakeAppServerConnection): number =>
  conn.requests.filter((r) => r.method === 'thread/start').length;

function createManager(): {
  manager: ChatViewManager;
  defaultConn: AccountConnection;
  profileConns: Map<string, AccountConnection>;
  globalStorageDir: string;
} {
  const profileConns = new Map<string, AccountConnection>();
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
    } else {
      // 既定と同じアカウントだと起動を断られるので、別のアカウントにする
      conn.email = 'work@example.com';
      const id = Object.values(PROFILES).find((p) => p.homeDir === profileHome)?.id ?? profileHome;
      profileConns.set(id, conn);
    }
    return conn;
  };
  const profileHost: CodexProfileHost = {
    store: { get: async (id) => PROFILES[id] },
    ensureLayout: async () => ({ linked: [], skipped: [], conflicted: [], configWritten: false }),
    loginCommand: (home) => `login ${home}`,
  };
  const store = {
    resolveHandoffRolloutPath: async () => '/home/user/.codex/sessions/rollout-x.jsonl',
  } as unknown as SessionStore;
  const globalStorageDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'codex-handoff-'));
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
    store,
    undefined,
    globalStorageDir,
    undefined,
    undefined,
    undefined,
    profileHost,
  );
  if (defaultConn === undefined) throw new Error('既定の接続が作られていません');
  return { manager, defaultConn, profileConns, globalStorageDir };
}

/** 会話を開き、thread/startへ答える。 */
async function open(
  manager: ChatViewManager,
  conn: () => FakeAppServerConnection | undefined,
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
  await vi.waitFor(() => expect(conn()).toBeDefined());
  const c = conn()!;
  await vi.waitFor(() => expect(c.requests.some((r) => r.method === 'thread/start')).toBe(true));
  c.resolveFirst('thread/start', { thread: { id: threadId } });
  expect(await opened).toBe(threadId);
}

describe('ChatViewManager: 引き継ぎ先の会話のプロファイル (Issue #2427)', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setConfig('codex', {});
    // 引き継ぎ先のレベル判定は実CLIを起動するので切る
    __mock.setConfig('agent', { 'autoHandoff.router': false });
    __mock.setWorkspaceFolder('/workspace/root');
  });
  afterEach(() => {
    vi.useRealTimers();
    __mock.reset();
  });

  /** 元の会話を開いてアクティブにし、手動の引き継ぎを走らせる。 */
  async function handoffFrom(profileId: string | undefined): Promise<{
    ctx: ReturnType<typeof createManager>;
    sourceConn: FakeAppServerConnection;
    otherConn: FakeAppServerConnection;
    done: Promise<void>;
  }> {
    const ctx = createManager();
    if (profileId === undefined) {
      await open(ctx.manager, () => ctx.defaultConn, 'thread-src');
    } else {
      // chatViewProfiles.test.tsと同じく、先に既定の接続で1本開いておく
      await open(ctx.manager, () => ctx.defaultConn, 'thread-D');
      await open(ctx.manager, () => ctx.profileConns.get(profileId), 'thread-src', profileId);
    }
    const profileConn = ctx.profileConns.get('p1');
    const sourceConn = profileId === undefined ? ctx.defaultConn : profileConn!;
    // 反対側: 引き継ぎ先が落ちてはいけない接続
    const otherConn = profileId === undefined ? profileConn : ctx.defaultConn;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const done = ctx.manager.handoffToNewSession();
    return { ctx, sourceConn, otherConn: otherConn as FakeAppServerConnection, done };
  }

  it('プロファイルの会話の引き継ぎ先は、同じプロファイルの接続で開く', async () => {
    const { ctx, sourceConn, done } = await handoffFrom('p1');
    const defaultBefore = threadCount(ctx.defaultConn);

    await vi.waitFor(() => expect(threadCount(sourceConn)).toBe(2));
    sourceConn.resolveFirst('thread/start', { thread: { id: 'thread-dst' } });
    await vi.waitFor(() =>
      expect(sourceConn.requests.some((r) => r.method === 'turn/start')).toBe(true),
    );
    sourceConn.resolveFirst('turn/start', {});
    await done;

    // 既定の接続へは何も飛ばない
    expect(threadCount(ctx.defaultConn)).toBe(defaultBefore);
    const panels = (
      ctx.manager as unknown as { panels: Map<string, { profileId: string | undefined }> }
    ).panels;
    expect(panels.get('thread-dst')?.profileId).toBe('p1');
  });

  it('既定の接続の会話の引き継ぎ先は、プロファイルの接続を作らず既定で開く', async () => {
    const { ctx, sourceConn, done } = await handoffFrom(undefined);

    await vi.waitFor(() => expect(threadCount(sourceConn)).toBe(2));
    sourceConn.resolveFirst('thread/start', { thread: { id: 'thread-dst' } });
    await vi.waitFor(() =>
      expect(sourceConn.requests.some((r) => r.method === 'turn/start')).toBe(true),
    );
    sourceConn.resolveFirst('turn/start', {});
    await done;

    expect(ctx.profileConns.size).toBe(0);
    const panels = (
      ctx.manager as unknown as { panels: Map<string, { profileId: string | undefined }> }
    ).panels;
    expect(panels.get('thread-dst')?.profileId).toBeUndefined();
  });
});
