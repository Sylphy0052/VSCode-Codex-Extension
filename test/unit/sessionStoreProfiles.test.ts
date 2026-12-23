import { describe, expect, it } from 'vitest';
import { codexPaths } from '../../src/codex/cliLocator';
import type { SessionSummary } from '../../src/codex/types';
import { InMemoryMetaCache, type FileSystemPort } from '../../src/session/ports';
import { SessionStore } from '../../src/session/sessionStore';

// Issue #2427: プロファイルのホームの履歴を一覧へ合流する

const HOME = '/home/u/.codex';
const paths = codexPaths(HOME);
const P1 = `${HOME}/profiles/work`;
const P2 = `${HOME}/profiles/private`;
const GONE = `${HOME}/profiles/gone`;

const ID_DEFAULT_OLD = '019fd79f-1e16-7b60-b9d2-0324b275ed81';
const ID_DEFAULT_NEW = '019fd7a6-d25e-7bd2-b181-751e467277f3';
const ID_P1 = '019fd7c1-9554-7f62-816e-50e8acf1ed38';
const ID_P1_ARCHIVED = '019fd7d2-aaaa-7bbb-8ccc-0123456789ab';
const ID_P2 = '019fd7e3-bbbb-7ccc-8ddd-0123456789ab';
const ID_GONE = '019fd7f4-cccc-7ddd-8eee-0123456789ab';
const ID_NOWHERE = '019fd805-dddd-7eee-8fff-0123456789ab';

const rollout = (dir: string, id: string) => `${dir}/rollout-2026-08-07T00-00-00-${id}.jsonl`;
const metaLine = (id: string, cwd: string) =>
  JSON.stringify({
    type: 'session_meta',
    payload: {
      session_id: id,
      cwd,
      timestamp: '2026-08-06T15:00:00Z',
      originator: 'codex_vscode',
      source: 'vscode',
      thread_source: 'user',
    },
  });
const indexLine = (id: string, name: string, updated: string) =>
  JSON.stringify({ id, thread_name: name, updated_at: updated });

class FakeFs implements FileSystemPort {
  readonly reads: string[] = [];
  /** この接頭辞のパスを読むと例外にする。 */
  failPrefix: string | undefined;
  listRolloutCalls = 0;

  constructor(private readonly files: Record<string, string>) {}

  private check(filePath: string): void {
    this.reads.push(filePath);
    if (this.failPrefix !== undefined && filePath.startsWith(this.failPrefix)) {
      throw new Error('読めません');
    }
  }
  async readTextFile(filePath: string): Promise<string | undefined> {
    this.check(filePath);
    return this.files[filePath];
  }
  async readFirstLine(filePath: string): Promise<string | undefined> {
    this.check(filePath);
    return this.files[filePath]?.split('\n')[0];
  }
  async readTail(filePath: string, maxBytes: number): Promise<string | undefined> {
    return this.files[filePath]?.slice(-maxBytes);
  }
  async mtimeMs(filePath: string): Promise<number | undefined> {
    return this.files[filePath] === undefined ? undefined : 0;
  }
  async readBase64File(): Promise<string | undefined> {
    return undefined;
  }
  async readHead(filePath: string, maxLines: number): Promise<string[]> {
    return (this.files[filePath]?.split('\n') ?? []).slice(0, maxLines);
  }
  async listRollouts(dir: string): Promise<string[]> {
    this.check(dir);
    this.listRolloutCalls++;
    return Object.keys(this.files).filter(
      (p) => p.startsWith(`${dir}/`) && p.slice(p.lastIndexOf('/') + 1).startsWith('rollout-'),
    );
  }
  async listJsonl(): Promise<string[]> {
    return [];
  }
  async listMarkdown(): Promise<string[]> {
    return [];
  }
  async listSubdirectories(dir: string): Promise<string[]> {
    this.reads.push(dir);
    const names = new Set<string>();
    for (const p of Object.keys(this.files)) {
      if (p.startsWith(`${dir}/`)) {
        names.add(p.slice(dir.length + 1).split('/')[0] ?? '');
      }
    }
    return [...names];
  }
}

const buildFiles = (): Record<string, string> => ({
  [paths.sessionIndex]: [
    indexLine(ID_DEFAULT_OLD, '既定の古い会話', '2026-08-01T00:00:00Z'),
    indexLine(ID_DEFAULT_NEW, '既定の新しい会話', '2026-08-05T00:00:00Z'),
  ].join('\n'),
  [rollout(`${paths.sessions}/2026/08/01`, ID_DEFAULT_OLD)]: metaLine(ID_DEFAULT_OLD, '/work/a'),
  [rollout(`${paths.sessions}/2026/08/05`, ID_DEFAULT_NEW)]: metaLine(ID_DEFAULT_NEW, '/work/a'),
  [`${P1}/session_index.jsonl`]: [
    indexLine(ID_P1, 'workの会話', '2026-08-04T00:00:00Z'),
    indexLine(ID_P1_ARCHIVED, 'workの保管済み', '2026-08-06T00:00:00Z'),
  ].join('\n'),
  [rollout(`${P1}/sessions/2026/08/04`, ID_P1)]: metaLine(ID_P1, '/work/a'),
  [rollout(`${P1}/archived_sessions`, ID_P1_ARCHIVED)]: metaLine(ID_P1_ARCHIVED, '/work/a'),
  [`${P2}/session_index.jsonl`]: indexLine(ID_P2, 'privateの会話', '2026-08-03T00:00:00Z'),
  [rollout(`${P2}/sessions/2026/08/03`, ID_P2)]: metaLine(ID_P2, '/work/a'),
  // 登録が消えたのにディレクトリが残るプロファイル
  [rollout(`${GONE}/sessions/2026/08/02`, ID_GONE)]: metaLine(ID_GONE, '/work/a'),
});

const options = (over: Partial<Parameters<SessionStore['list']>[0]> = {}) => ({
  scope: 'all' as const,
  workspaceFolders: [],
  maxEntries: 200,
  ...over,
});

const registered = [
  { id: 'work', homeDir: P1 },
  { id: 'private', homeDir: P2 },
];

function build(over: { fs?: FakeFs; profiles?: typeof registered | undefined } = {}) {
  const fs = over.fs ?? new FakeFs(buildFiles());
  const cache = new InMemoryMetaCache();
  const store = new SessionStore(fs, paths, cache);
  if (over.profiles !== undefined) {
    const profiles = over.profiles;
    store.attachProfileHomes(async () => profiles);
  }
  return { fs, cache, store };
}

describe('SessionStore: プロファイルの履歴の合流', () => {
  it('既定とプロファイルを合流し、新しい順に並べてprofileIdを付ける', async () => {
    const { store } = build({ profiles: registered });
    const { sessions } = await store.list(options());
    expect(sessions.map((s) => [s.id, s.profileId])).toEqual([
      [ID_P1_ARCHIVED, 'work'],
      [ID_DEFAULT_NEW, undefined],
      [ID_P1, 'work'],
      [ID_P2, 'private'],
      [ID_DEFAULT_OLD, undefined],
    ]);
    // 既定の会話はprofileIdのキー自体を持たない
    expect('profileId' in (sessions[1] as SessionSummary)).toBe(false);
  });

  it('最大件数は合流後に適用する', async () => {
    const { store } = build({ profiles: registered });
    const { sessions } = await store.list(options({ maxEntries: 2 }));
    expect(sessions.map((s) => s.id)).toEqual([ID_P1_ARCHIVED, ID_DEFAULT_NEW]);
  });

  it('thread/listの結果にも合流する', async () => {
    const { store } = build({ profiles: registered });
    store.attachThreadList(async (_limit, _dir, consume) => {
      const page = {
        rawCount: 1,
        nextCursor: undefined,
        sessions: [
          {
            id: ID_DEFAULT_NEW,
            provider: 'codex' as const,
            threadName: '既定',
            updatedAt: '2026-08-05T00:00:00Z',
            cwd: '/work/a',
            archived: false,
            rolloutPath: rollout(`${paths.sessions}/2026/08/05`, ID_DEFAULT_NEW),
          },
        ],
      };
      await consume?.(page);
      return { ok: true, sessions: page.sessions };
    });
    const { sessions } = await store.list(options());
    expect(sessions.map((s) => s.id)).toEqual([ID_P1_ARCHIVED, ID_DEFAULT_NEW, ID_P1, ID_P2]);
  });

  it('1つのプロファイルの読み込みに失敗しても、既定と他のプロファイルは出す', async () => {
    const fs = new FakeFs(buildFiles());
    fs.failPrefix = P1;
    const { store } = build({ fs, profiles: registered });
    const { sessions } = await store.list(options());
    expect(sessions.map((s) => s.id)).toEqual([ID_DEFAULT_NEW, ID_P2, ID_DEFAULT_OLD]);
  });

  it('プロファイルが無いときはプロファイルのファイルを読まない', async () => {
    const { fs, store } = build({ profiles: [] });
    const { sessions } = await store.list(options());
    expect(sessions.map((s) => s.id)).toEqual([ID_DEFAULT_NEW, ID_DEFAULT_OLD]);
    expect(fs.reads.filter((p) => p.includes('/profiles'))).toEqual([]);
  });

  it('既定の走査は同じ会話を二重に出さない', async () => {
    const { store } = build({ profiles: registered });
    const { sessions } = await store.list(options());
    const ids = sessions.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    // 登録が消えたプロファイルの会話は一覧に出さない
    expect(ids).not.toContain(ID_GONE);
  });

  it('listArchivedはarchive済みを合流する', async () => {
    const { store } = build({ profiles: registered });
    const archived = await store.listArchived(options());
    expect(archived.map((s) => [s.id, s.profileId])).toEqual([[ID_P1_ARCHIVED, 'work']]);
  });

  it('getSessionsは既定に無いIDをプロファイルから引く', async () => {
    const { store } = build({ profiles: registered });
    const found = await store.getSessions([ID_P2, ID_DEFAULT_NEW, ID_NOWHERE]);
    expect(found.map((s) => [s.id, s.profileId, s.threadName])).toEqual([
      [ID_P2, 'private', 'privateの会話'],
      [ID_DEFAULT_NEW, undefined, '既定の新しい会話'],
    ]);
  });

  it('getSessionsは既定だけで足りればプロファイルを読まない', async () => {
    const { fs, store } = build({ profiles: registered });
    await store.getSessions([ID_DEFAULT_NEW]);
    expect(fs.reads.filter((p) => p.includes('/profiles'))).toEqual([]);
  });

  it('resolveRolloutPathとresolveHandoffRolloutPathは持ち主のホームのrolloutを返す', async () => {
    const { store } = build({ profiles: registered });
    expect(await store.resolveRolloutPath(ID_P1)).toBe(rollout(`${P1}/sessions/2026/08/04`, ID_P1));
    const calls: Array<[string, string | undefined]> = [];
    store.attachPersistedThreadLookup(async (id, profileId) => {
      calls.push([id, profileId]);
      return true;
    });
    expect(await store.resolveHandoffRolloutPath(ID_P1)).toBe(
      rollout(`${P1}/sessions/2026/08/04`, ID_P1),
    );
    expect(await store.resolveHandoffRolloutPath(ID_DEFAULT_NEW)).toBe(
      rollout(`${paths.sessions}/2026/08/05`, ID_DEFAULT_NEW),
    );
    expect(calls).toEqual([
      [ID_P1, 'work'],
      [ID_DEFAULT_NEW, undefined],
    ]);
  });

  it('pruneCacheはプロファイルのrolloutのメタを捨てない', async () => {
    const { store, cache } = build({ profiles: registered });
    await store.list(options());
    expect(cache.keys()).toContain(ID_P1);
    expect(await store.pruneCache()).toBe(0);
    expect(cache.keys()).toContain(ID_P1);
  });

  it('pruneCacheはプロファイルを読めないとき何も捨てない', async () => {
    const fs = new FakeFs(buildFiles());
    const { store, cache } = build({ fs, profiles: registered });
    await store.list(options());
    fs.failPrefix = P2;
    cache.set('stale-id', { sessionId: 'stale-id', cwd: '/x' } as never);
    expect(await store.pruneCache()).toBe(0);
    expect(cache.keys()).toContain('stale-id');
  });
});

describe('SessionStore: 読めないプロファイル', () => {
  it('一覧から抜けたことを1回だけ警告し、読めるようになったら次の更新で出す', async () => {
    const fs = new FakeFs(buildFiles());
    fs.failPrefix = P1;
    const { store } = build({ fs });
    const warnings: string[] = [];
    store.attachProfileHomes(
      async () => registered,
      (message) => warnings.push(message),
    );
    expect((await store.list(options())).sessions.map((s) => s.id)).not.toContain(ID_P1);
    await store.list(options());
    expect(warnings).toEqual(['プロファイルworkの履歴を読めません: 読めません']);
    fs.failPrefix = undefined;
    expect((await store.list(options())).sessions.map((s) => s.id)).toContain(ID_P1);
  });

  it('どこにも無いIDを引くたびにプロファイルを読み直さない', async () => {
    const { fs, store } = build({ profiles: registered });
    await store.getSessions([ID_NOWHERE]);
    const first = fs.listRolloutCalls;
    await store.getSessions([ID_NOWHERE]);
    const cached = fs.listRolloutCalls - first;
    expect(cached).toBeLessThan(first);
    store.invalidateFileFallback();
    await store.getSessions([ID_NOWHERE]);
    expect(fs.listRolloutCalls - first - cached).toBe(first);
  });
});

describe('SessionStore.resolveRolloutPathOrThrow', () => {
  it('読めないプロファイルがあって見つからないときだけ例外にする', async () => {
    const fs = new FakeFs(buildFiles());
    const { store } = build({ fs, profiles: registered });
    expect(await store.resolveRolloutPathOrThrow(ID_NOWHERE)).toBeUndefined();
    fs.failPrefix = P1;
    store.invalidateFileFallback();
    await expect(store.resolveRolloutPathOrThrow(ID_P1)).rejects.toThrow('読めないプロファイル');
    expect(await store.resolveRolloutPathOrThrow(ID_P2)).toContain(ID_P2);
    // ほかの呼び出し元の扱いは変えない
    expect(await store.resolveRolloutPath(ID_P1)).toBeUndefined();
  });
});

describe('SessionStore.ownerOf', () => {
  it('既定のホームの会話は既定、プロファイルの会話はそのID', async () => {
    const { store } = build({ profiles: registered });
    expect(await store.ownerOf(ID_DEFAULT_NEW)).toBeUndefined();
    expect(await store.ownerOf(ID_P1)).toBe('work');
    expect(await store.ownerOf(ID_P2)).toBe('private');
  });

  it('どこにも無ければ既定として扱う', async () => {
    const { store } = build({ profiles: registered });
    expect(await store.ownerOf(ID_NOWHERE)).toBeUndefined();
  });

  it('登録が消えたプロファイルのディレクトリにあれば、そのIDを返す', async () => {
    const { store } = build({ profiles: registered });
    expect(await store.ownerOf(ID_GONE)).toBe('gone');
  });

  it('一覧で分かった結果を先に見て、再探索しない', async () => {
    const { fs, store } = build({ profiles: registered });
    await store.list(options());
    const before = fs.listRolloutCalls;
    expect(await store.ownerOf(ID_P1)).toBe('work');
    expect(await store.ownerOf(ID_DEFAULT_NEW)).toBeUndefined();
    expect(fs.listRolloutCalls).toBe(before);
  });

  it('プロファイルの読み込みに失敗しても例外にしない', async () => {
    const fs = new FakeFs(buildFiles());
    fs.failPrefix = P1;
    const { store } = build({ fs, profiles: registered });
    expect(await store.ownerOf(ID_P2)).toBe('private');
  });

  it('読めないプロファイルがあって見つからなければ、既定とせず例外にする', async () => {
    const fs = new FakeFs(buildFiles());
    fs.failPrefix = P1;
    const { store } = build({ fs, profiles: registered });
    await expect(store.ownerOf(ID_P1)).rejects.toThrow('アカウントを確かめられません');
    // 既定のホームにある会話は、プロファイルが読めなくても既定
    expect(await store.ownerOf(ID_DEFAULT_NEW)).toBeUndefined();
  });

  it('プロファイルの一覧が読めないときも、ディレクトリから持ち主を見つける。無ければ例外', async () => {
    const { store } = build();
    const warnings: string[] = [];
    store.attachProfileHomes(
      async () => {
        throw new Error('索引が壊れています');
      },
      (message) => warnings.push(message),
    );
    expect(await store.ownerOf(ID_P1)).toBe('work');
    await expect(store.ownerOf(ID_NOWHERE)).rejects.toThrow('アカウントを確かめられません');
    // 同じ失敗の警告は重ねない
    expect(warnings).toEqual(['プロファイルの一覧を読めません: 索引が壊れています']);
  });
});
