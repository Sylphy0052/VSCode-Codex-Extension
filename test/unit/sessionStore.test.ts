import { beforeEach, describe, expect, it } from 'vitest';
import { codexPaths } from '../../src/codex/cliLocator';
import type { SessionSummary } from '../../src/codex/types';
import {
  InMemoryMetaCache,
  type FileSystemPort,
  type ThreadListPort,
  type ThreadNameSetterPort,
} from '../../src/session/ports';
import { SessionStore, isWithinAny } from '../../src/session/sessionStore';

const HOME = '/home/u/.codex';
const paths = codexPaths(HOME);

const ID_A = '019fd79f-1e16-7b60-b9d2-0324b275ed81';
const ID_B = '019fd7a6-d25e-7bd2-b181-751e467277f3';
const ID_C = '019fd7c1-9554-7f62-816e-50e8acf1ed38';
const ID_D = '019fd7d2-aaaa-7bbb-8ccc-0123456789ab';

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

const userLine = (message: string) =>
  JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message } });

/** サブエージェントなど派生スレッドのsession_meta（thread_sourceが'user'以外）。 */
const subagentMetaLine = (id: string, cwd: string) =>
  JSON.stringify({
    type: 'session_meta',
    payload: {
      session_id: id,
      cwd,
      timestamp: '2026-08-06T15:00:00Z',
      thread_source: 'subagent',
    },
  });

const indexLine = (id: string, name: string, updated: string) =>
  JSON.stringify({ id, thread_name: name, updated_at: updated });

class FakeFs implements FileSystemPort {
  firstLineReads = 0;

  constructor(private readonly files: Record<string, string>) {}

  async readTextFile(filePath: string): Promise<string | undefined> {
    return this.files[filePath];
  }

  async readFirstLine(filePath: string): Promise<string | undefined> {
    this.firstLineReads++;
    return this.files[filePath]?.split('\n')[0];
  }

  async readTail(filePath: string, maxBytes: number): Promise<string | undefined> {
    const content = this.files[filePath];
    return content === undefined ? undefined : content.slice(-maxBytes);
  }

  async mtimeMs(filePath: string): Promise<number | undefined> {
    return this.files[filePath] === undefined ? undefined : 0;
  }

  async readBase64File(filePath: string): Promise<string | undefined> {
    const content = this.files[filePath];
    return content === undefined ? undefined : Buffer.from(content).toString('base64');
  }

  async readHead(filePath: string, maxLines: number): Promise<string[]> {
    return (this.files[filePath]?.split('\n') ?? []).slice(0, maxLines);
  }

  async listRollouts(dir: string): Promise<string[]> {
    return Object.keys(this.files).filter(
      (p) => p.startsWith(`${dir}/`) && p.slice(p.lastIndexOf('/') + 1).startsWith('rollout-'),
    );
  }

  async listJsonl(dir: string): Promise<string[]> {
    return Object.keys(this.files).filter((p) => p.startsWith(`${dir}/`) && p.endsWith('.jsonl'));
  }

  async listMarkdown(dir: string): Promise<string[]> {
    return Object.keys(this.files).filter((p) => p.startsWith(`${dir}/`) && p.endsWith('.md'));
  }
}

const buildFs = () =>
  new FakeFs({
    [paths.sessionIndex]: [
      indexLine(ID_A, 'プロジェクトA', '2026-08-06T15:09:29Z'),
      indexLine(ID_B, 'プロジェクトB', '2026-08-06T15:17:53Z'),
      indexLine(ID_C, 'アーカイブ済み', '2026-08-06T15:46:59Z'),
    ].join('\n'),
    [rollout(`${paths.sessions}/2026/08/07`, ID_A)]: metaLine(ID_A, '/work/alpha'),
    [rollout(`${paths.sessions}/2026/08/07`, ID_B)]: metaLine(ID_B, '/work/beta'),
    [rollout(paths.archivedSessions, ID_C)]: metaLine(ID_C, '/work/alpha'),
    // 要約名が確定しておらず index に載っていないセッション
    [rollout(`${paths.sessions}/2026/08/07`, ID_D)]: [
      metaLine(ID_D, '/work/alpha'),
      userLine('テスト用の指示を書く'),
    ].join('\n'),
  });

const options = (over: Partial<Parameters<SessionStore['list']>[0]> = {}) => ({
  scope: 'workspace' as const,
  workspaceFolders: ['/work/alpha'],
  maxEntries: 200,
  ...over,
});

describe('SessionStore.list', () => {
  let fs: FakeFs;
  let store: SessionStore;
  let cache: InMemoryMetaCache;

  beforeEach(() => {
    fs = buildFs();
    cache = new InMemoryMetaCache();
    store = new SessionStore(fs, paths, cache);
  });

  it('workspaceスコープでは配下のcwdのセッションだけを返す', async () => {
    const { sessions } = await store.list(options());
    expect(sessions.map((s) => s.id).sort()).toEqual([ID_A, ID_C, ID_D].sort());
  });

  it('indexに載っていないセッションもロールアウトがあれば出す', async () => {
    const { sessions } = await store.list(options({ scope: 'all' }));
    expect(sessions.map((s) => s.id)).toContain(ID_D);
  });

  it('要約名が無ければ最初の指示を表示名にする', async () => {
    const { sessions } = await store.list(options({ scope: 'all' }));
    expect(sessions.find((s) => s.id === ID_D)?.threadName).toBe('テスト用の指示を書く');
  });

  it('更新時刻の降順で並ぶ', async () => {
    const { sessions } = await store.list(options({ scope: 'all', workspaceFolders: [] }));
    // ID_D は index に無いためファイルの更新時刻（Fakeでは0）で最後に来る
    expect(sessions.map((s) => s.threadName)).toEqual([
      'アーカイブ済み',
      'プロジェクトB',
      'プロジェクトA',
      'テスト用の指示を書く',
    ]);
  });

  it('allスコープでは全ワークスペースのセッションを返す', async () => {
    const { sessions } = await store.list(options({ scope: 'all' }));
    expect(sessions).toHaveLength(4);
  });

  it('archived_sessions配下のものにarchivedフラグを立てる', async () => {
    const { sessions } = await store.list(options({ scope: 'all' }));
    expect(sessions.find((s) => s.id === ID_C)?.archived).toBe(true);
    expect(sessions.find((s) => s.id === ID_A)?.archived).toBe(false);
  });

  it('maxEntriesで上位N件に絞り、それ以上のsession_metaを読まない', async () => {
    const { sessions } = await store.list(options({ scope: 'all', maxEntries: 1 }));
    expect(sessions.map((s) => s.id)).toEqual([ID_C]);
    expect(fs.firstLineReads).toBe(1);
  });

  it('2回目の呼び出しはキャッシュを使い、1行目を読み直さない', async () => {
    await store.list(options({ scope: 'all' }));
    const after = fs.firstLineReads;
    await store.list(options({ scope: 'all' }));
    expect(fs.firstLineReads).toBe(after);
  });

  it('ロールアウトが消えたセッションはworkspaceスコープから除外しunresolvedに数える', async () => {
    const partial = new FakeFs({
      [paths.sessionIndex]: indexLine(ID_A, '消えた', '2026-08-06T15:09:29Z'),
    });
    const result = await new SessionStore(partial, paths, new InMemoryMetaCache()).list(options());
    expect(result.sessions).toEqual([]);
    expect(result.unresolved).toBe(1);
  });

  it('実体が消えたエントリは出さず、未解決として数える', async () => {
    // 一覧はロールアウトの実在を骨格にするため、ファイルが無ければ開けない＝出さない
    const partial = new FakeFs({
      [paths.sessionIndex]: indexLine(ID_A, '消えた', '2026-08-06T15:09:29Z'),
    });
    const result = await new SessionStore(partial, paths, new InMemoryMetaCache()).list(
      options({ scope: 'all' }),
    );
    expect(result.sessions).toEqual([]);
    expect(result.unresolved).toBe(1);
  });

  it('indexが無ければ空を返す', async () => {
    const empty = new FakeFs({});
    const result = await new SessionStore(empty, paths, new InMemoryMetaCache()).list(options());
    expect(result).toEqual({ sessions: [], skippedIndexLines: 0, unresolved: 0, filteredOut: 0 });
  });

  it('壊れたindex行を数えつつ残りを返す', async () => {
    const broken = new FakeFs({
      [paths.sessionIndex]: `${indexLine(ID_A, 'ok', '2026-08-06T15:09:29Z')}\n{"id":"019f`,
      [rollout(`${paths.sessions}/2026/08/07`, ID_A)]: metaLine(ID_A, '/work/alpha'),
    });
    const result = await new SessionStore(broken, paths, new InMemoryMetaCache()).list(options());
    expect(result.sessions).toHaveLength(1);
    expect(result.skippedIndexLines).toBe(1);
  });

  it('rolloutの先頭行がsession_metaでなければ未解決として数える', async () => {
    const fs = new FakeFs({
      [paths.sessionIndex]: indexLine(ID_A, '壊れ', '2026-08-06T15:09:29Z'),
      [rollout(`${paths.sessions}/2026/08/07`, ID_A)]: userLine('メタ無し'),
    });
    const result = await new SessionStore(fs, paths, new InMemoryMetaCache()).list(
      options({ scope: 'all' }),
    );
    expect(result.sessions).toEqual([]);
    expect(result.unresolved).toBe(1);
  });

  it('サブエージェントなど派生スレッドは一覧から除きfilteredOutに数える', async () => {
    const fs = new FakeFs({
      [paths.sessionIndex]: indexLine(ID_A, 'サブ', '2026-08-06T15:09:29Z'),
      [rollout(`${paths.sessions}/2026/08/07`, ID_A)]: subagentMetaLine(ID_A, '/work/alpha'),
    });
    const result = await new SessionStore(fs, paths, new InMemoryMetaCache()).list(
      options({ scope: 'all' }),
    );
    expect(result.sessions).toEqual([]);
    expect(result.filteredOut).toBe(1);
  });

  it('ファイル名からIDを取り出せないrolloutは有効・アーカイブどちらも無視する', async () => {
    const fs = new FakeFs({
      [paths.sessionIndex]: indexLine(ID_A, 'ok', '2026-08-06T15:09:29Z'),
      [rollout(`${paths.sessions}/2026/08/07`, ID_A)]: metaLine(ID_A, '/work/alpha'),
      [`${paths.sessions}/2026/08/07/rollout-broken.jsonl`]: 'not-json',
      [`${paths.archivedSessions}/rollout-broken.jsonl`]: 'not-json',
    });
    const result = await new SessionStore(fs, paths, new InMemoryMetaCache()).list(
      options({ scope: 'all' }),
    );
    expect(result.sessions.map((s) => s.id)).toEqual([ID_A]);
  });
});

/** thread/list の1件を模したSessionSummary（正規化後の形。src/codex/threadList.tsのテスト対象外）。 */
const threadSession = (id: string, cwd: string, updatedAt: string): SessionSummary => ({
  id,
  provider: 'codex',
  threadName: `thread-${id}`,
  updatedAt,
  cwd,
  archived: false,
});

const okPort =
  (sessions: SessionSummary[]): ThreadListPort =>
  async () => ({ ok: true, sessions });

const emptyPort: ThreadListPort = async () => ({ ok: true, sessions: [] });

const failingPort =
  (error: string): ThreadListPort =>
  async () => ({ ok: false, error });

describe('SessionStore.list（thread/list優先・ファイル読みへの退避）', () => {
  it('thread/listが空でなければそれを使い、ファイルは一切読まない', async () => {
    const fs = buildFs();
    const store = new SessionStore(fs, paths, new InMemoryMetaCache());
    store.attachThreadList(okPort([threadSession(ID_A, '/work/alpha', '2026-08-06T15:09:29Z')]));

    const result = await store.list(options({ scope: 'all' }));
    expect(result.sessions.map((s) => s.id)).toEqual([ID_A]);
    expect(result.threadListFallbackReason).toBeUndefined();
    expect(fs.firstLineReads).toBe(0);
  });

  describe('分岐元をロールアウトから補う（Issue #2686）', () => {
    const filePath = rollout(`${paths.sessions}/2026/08/07`, ID_A);
    const forkLine = JSON.stringify({
      type: 'session_meta',
      payload: {
        session_id: ID_A,
        cwd: '/work/alpha',
        timestamp: '2026-08-06T15:00:00Z',
        source: 'vscode',
        forked_from_id: ID_B,
      },
    });
    const listed = {
      ...threadSession(ID_A, '/work/alpha', '2026-08-06T15:09:29Z'),
      rolloutPath: filePath,
    };
    const oldMeta = {
      sessionId: ID_A,
      cwd: '/work/alpha',
      timestamp: '2026-08-06T15:00:00Z',
      originator: undefined,
      source: 'vscode',
      threadSource: undefined,
    };
    const origins = async (store: SessionStore) =>
      (await store.list(options({ scope: 'all' }))).sessions.map((s) => [s.id, s.forkedFromId]);

    it('thread/listに分岐元が無ければ補い、2回目は読み直さない', async () => {
      const fs = new FakeFs({ [filePath]: forkLine });
      const store = new SessionStore(fs, paths, new InMemoryMetaCache());
      store.attachThreadList(okPort([listed]));
      expect(await origins(store)).toEqual([[ID_A, ID_B]]);
      expect(await origins(store)).toEqual([[ID_A, ID_B]]);
      expect(fs.firstLineReads).toBe(1);
    });

    it('thread/listに分岐元があれば、その値を使いファイルを読まない', async () => {
      const fs = new FakeFs({ [filePath]: forkLine });
      const store = new SessionStore(fs, paths, new InMemoryMetaCache());
      store.attachThreadList(okPort([{ ...listed, forkedFromId: ID_C }]));
      expect(await origins(store)).toEqual([[ID_A, ID_C]]);
      expect(fs.firstLineReads).toBe(0);
    });

    it.each([
      ['キャッシュ無し', {}],
      ['古いキャッシュあり', { [ID_A]: oldMeta }],
    ])('1行目が壊れていても一覧に残り、更新されるまで読み直さない（%s）', async (_, cached) => {
      const files = { [filePath]: '{broken' };
      const fs = new FakeFs(files);
      const store = new SessionStore(fs, paths, new InMemoryMetaCache(cached));
      store.attachThreadList(okPort([listed]));
      expect(await origins(store)).toEqual([[ID_A, undefined]]);
      expect(await origins(store)).toEqual([[ID_A, undefined]]);
      expect(fs.firstLineReads).toBe(1);

      files[filePath] = forkLine;
      store.attachThreadList(okPort([{ ...listed, updatedAt: '2026-08-06T16:00:00Z' }]));
      expect(await origins(store)).toEqual([[ID_A, ID_B]]);
    });

    it('補った値はキャッシュの保存が要ると分かり、getSessionsでも返る', async () => {
      const cache = new InMemoryMetaCache();
      const store = new SessionStore(new FakeFs({ [filePath]: forkLine }), paths, cache);
      expect(cache.takeChanged()).toBe(false);
      store.attachThreadList(okPort([listed]));
      await origins(store);
      expect(cache.takeChanged()).toBe(true);
      await origins(store);
      expect(cache.takeChanged()).toBe(false);
      expect((await store.getSessions([ID_A]))[0]?.forkedFromId).toBe(ID_B);
    });

    it('分岐元の有無を持たない古いキャッシュは、一度だけ読み直す', async () => {
      const fs = new FakeFs({ [filePath]: forkLine });
      const store = new SessionStore(fs, paths, new InMemoryMetaCache({ [ID_A]: oldMeta }));
      store.attachThreadList(okPort([listed]));
      expect(await origins(store)).toEqual([[ID_A, ID_B]]);
      expect(await origins(store)).toEqual([[ID_A, ID_B]]);
      expect(fs.firstLineReads).toBe(1);
    });

    it('ファイルから作る一覧にも出る。読めなければ古いキャッシュのまま並べる', async () => {
      const fork = new SessionStore(
        new FakeFs({ [filePath]: forkLine }),
        paths,
        new InMemoryMetaCache(),
      );
      expect(await origins(fork)).toEqual([[ID_A, ID_B]]);
      const broken = new SessionStore(
        new FakeFs({ [filePath]: '{broken' }),
        paths,
        new InMemoryMetaCache({ [ID_A]: oldMeta }),
      );
      expect(await origins(broken)).toEqual([[ID_A, undefined]]);
    });
  });

  it('thread/listの結果にもworkspaceスコープの絞り込みを適用する', async () => {
    const store = new SessionStore(buildFs(), paths, new InMemoryMetaCache());
    store.attachThreadList(
      okPort([
        threadSession(ID_A, '/work/alpha', '2026-08-06T15:09:29Z'),
        threadSession(ID_B, '/work/other', '2026-08-06T15:10:00Z'),
      ]),
    );

    const result = await store.list(options({ scope: 'workspace' }));
    expect(result.sessions.map((s) => s.id)).toEqual([ID_A]);
  });

  it('thread/listの結果にもmaxEntriesの上限を適用する', async () => {
    const store = new SessionStore(buildFs(), paths, new InMemoryMetaCache());
    store.attachThreadList(
      okPort([
        threadSession(ID_A, '/work/alpha', '2026-08-06T15:09:29Z'),
        threadSession(ID_B, '/work/alpha', '2026-08-06T15:10:00Z'),
      ]),
    );

    const result = await store.list(options({ scope: 'all', maxEntries: 1 }));
    // 更新時刻の降順で先頭1件
    expect(result.sessions.map((s) => s.id)).toEqual([ID_B]);
  });

  it('thread/listで名称未設定なら最初の指示を短い表示名にして保存する', async () => {
    const fs = buildFs();
    const store = new SessionStore(fs, paths, new InMemoryMetaCache());
    const filePath = rollout(`${paths.sessions}/2026/08/07`, ID_D);
    const saved: Array<[string, string]> = [];
    const setter: ThreadNameSetterPort = async (id, name) => {
      saved.push([id, name]);
      return true;
    };
    store.attachThreadList(
      okPort([
        {
          ...threadSession(ID_D, '/work/alpha', '2026-08-06T15:09:29Z'),
          threadName: undefined,
          rolloutPath: filePath,
        },
      ]),
    );
    store.attachThreadNameSetter(setter);

    const result = await store.list(options({ scope: 'all' }));

    expect(result.sessions[0]?.threadName).toBe('テスト用の指示を書く');
    expect(saved).toEqual([[ID_D, 'テスト用の指示を書く']]);
  });

  it('thread/listが空応答ならファイル読みへ退避し、理由を残す', async () => {
    const fs = buildFs();
    const store = new SessionStore(fs, paths, new InMemoryMetaCache());
    store.attachThreadList(emptyPort);

    const viaFiles = await new SessionStore(buildFs(), paths, new InMemoryMetaCache()).list(
      options({ scope: 'all' }),
    );
    const result = await store.list(options({ scope: 'all' }));

    expect(result.sessions.map((s) => s.id).sort()).toEqual(
      viaFiles.sessions.map((s) => s.id).sort(),
    );
    expect(result.threadListFallbackReason).toBeDefined();
    expect(fs.firstLineReads).toBeGreaterThan(0);
  });

  it('thread/listが失敗したらファイル読みへ退避し、エラー理由を残す', async () => {
    const store = new SessionStore(buildFs(), paths, new InMemoryMetaCache());
    store.attachThreadList(failingPort('app-serverが応答しませんでした'));

    const result = await store.list(options({ scope: 'all' }));
    expect(result.sessions.length).toBeGreaterThan(0);
    expect(result.threadListFallbackReason).toBe('app-serverが応答しませんでした');
  });

  it('attachThreadListを呼ばなければ従来どおりファイル読みのみで動く', async () => {
    const store = new SessionStore(buildFs(), paths, new InMemoryMetaCache());
    const result = await store.list(options({ scope: 'all' }));
    expect(result.threadListFallbackReason).toBeUndefined();
    expect(result.sessions.length).toBeGreaterThan(0);
  });

  it('rolloutPathが指すファイルが実在しなければ除外し、unresolvedに数える', async () => {
    const store = new SessionStore(buildFs(), paths, new InMemoryMetaCache());
    store.attachThreadList(
      okPort([
        {
          ...threadSession(ID_A, '/work/alpha', '2026-08-06T15:09:29Z'),
          rolloutPath: '/no/such/rollout.jsonl',
        },
      ]),
    );

    const result = await store.list(options({ scope: 'all' }));
    expect(result.sessions).toEqual([]);
    expect(result.unresolved).toBe(1);
  });

  it('要約名もロールアウトも無ければ名称補完をスキップする', async () => {
    const store = new SessionStore(buildFs(), paths, new InMemoryMetaCache());
    store.attachThreadList(
      okPort([
        {
          ...threadSession(ID_A, '/work/alpha', '2026-08-06T15:09:29Z'),
          threadName: undefined,
          rolloutPath: undefined,
        },
      ]),
    );

    const result = await store.list(options({ scope: 'all' }));
    expect(result.sessions[0]?.threadName).toBeUndefined();
  });

  it('最初のユーザー発言が無いロールアウトは表示名を補完できない', async () => {
    const filePath = rollout(`${paths.sessions}/2026/08/07`, ID_A);
    const fs = new FakeFs({ [filePath]: metaLine(ID_A, '/work/alpha') });
    const store = new SessionStore(fs, paths, new InMemoryMetaCache());
    store.attachThreadList(
      okPort([
        {
          ...threadSession(ID_A, '/work/alpha', '2026-08-06T15:09:29Z'),
          threadName: undefined,
          rolloutPath: filePath,
        },
      ]),
    );

    const result = await store.list(options({ scope: 'all' }));
    expect(result.sessions[0]?.threadName).toBeUndefined();
  });

  it('ThreadNameSetterPort未接続なら名称補完の保存要求を送らない', async () => {
    const filePath = rollout(`${paths.sessions}/2026/08/07`, ID_D);
    const store = new SessionStore(buildFs(), paths, new InMemoryMetaCache());
    store.attachThreadList(
      okPort([
        {
          ...threadSession(ID_D, '/work/alpha', '2026-08-06T15:09:29Z'),
          threadName: undefined,
          rolloutPath: filePath,
        },
      ]),
    );

    const result = await store.list(options({ scope: 'all' }));
    expect(result.sessions[0]?.threadName).toBe('テスト用の指示を書く');
  });

  it('名称補完の保存に失敗したら、次回の一覧取得で保存要求をやり直す', async () => {
    const filePath = rollout(`${paths.sessions}/2026/08/07`, ID_D);
    const store = new SessionStore(buildFs(), paths, new InMemoryMetaCache());
    let calls = 0;
    const setter: ThreadNameSetterPort = async () => {
      calls++;
      return false;
    };
    store.attachThreadList(
      okPort([
        {
          ...threadSession(ID_D, '/work/alpha', '2026-08-06T15:09:29Z'),
          threadName: undefined,
          rolloutPath: filePath,
        },
      ]),
    );
    store.attachThreadNameSetter(setter);

    await store.list(options({ scope: 'all' }));
    await Promise.resolve();
    await Promise.resolve();
    await store.list(options({ scope: 'all' }));
    await Promise.resolve();
    await Promise.resolve();

    // 保存が失敗（false）扱いだと保留集合から外れ、次回また保存を試みる
    expect(calls).toBe(2);
  });
});

describe('SessionStore.list（thread/listのページ走査、issue #1346）', () => {
  /** 実運用のAppServerClient.listThreadsを模した、consumePageを実際に呼ぶThreadListPort。 */
  const pagedPort =
    (
      pages: Array<{ sessions: SessionSummary[]; nextCursor?: string; rawCount?: number }>,
    ): ThreadListPort =>
    async (_limit, _archivedDir, consumePage) => {
      if (consumePage === undefined) {
        return { ok: true, sessions: pages.flatMap((p) => p.sessions) };
      }
      for (const page of pages) {
        const shouldContinue = await consumePage({
          sessions: page.sessions,
          nextCursor: page.nextCursor,
          rawCount: page.rawCount ?? page.sessions.length,
        });
        if (!shouldContinue || page.nextCursor === undefined) {
          break;
        }
      }
      return { ok: true, sessions: [] };
    };

  it('空ページが続けば打ち切ってファイル読みへ退避する', async () => {
    const fs = buildFs();
    const store = new SessionStore(fs, paths, new InMemoryMetaCache());
    store.attachThreadList(pagedPort([{ sessions: [], nextCursor: 'cursor-1', rawCount: 0 }]));

    const result = await store.list(options({ scope: 'all' }));
    expect(result.threadListFallbackReason).toBe('thread/listの空ページが続きました');
    expect(fs.firstLineReads).toBeGreaterThan(0);
  });

  it('複数ページにわたって候補を集め、maxEntriesに達したページで打ち切る', async () => {
    const store = new SessionStore(buildFs(), paths, new InMemoryMetaCache());
    store.attachThreadList(
      pagedPort([
        {
          sessions: [threadSession(ID_A, '/work/alpha', '2026-08-06T15:09:29Z')],
          nextCursor: 'cursor-1',
        },
        {
          sessions: [threadSession(ID_B, '/work/alpha', '2026-08-06T15:10:00Z')],
        },
      ]),
    );

    const result = await store.list(options({ scope: 'all', maxEntries: 2 }));
    expect(result.sessions.map((s) => s.id)).toEqual([ID_B, ID_A]);
    expect(result.threadListFallbackReason).toBeUndefined();
  });

  it('最終ページまで走査しても候補が0件ならファイル読みへ退避する', async () => {
    const fs = buildFs();
    const store = new SessionStore(fs, paths, new InMemoryMetaCache());
    store.attachThreadList(pagedPort([{ sessions: [], rawCount: 0 }]));

    const result = await store.list(options({ scope: 'all' }));
    expect(result.threadListFallbackReason).toBe('thread/listの応答が空でした');
    expect(fs.firstLineReads).toBeGreaterThan(0);
  });

  it('履歴の最大件数が安全な整数でなければファイル読みへ退避する', async () => {
    const fs = buildFs();
    const store = new SessionStore(fs, paths, new InMemoryMetaCache());
    store.attachThreadList(okPort([threadSession(ID_A, '/work/alpha', '2026-08-06T15:09:29Z')]));

    const result = await store.list(options({ scope: 'all', maxEntries: Infinity }));
    expect(result.threadListFallbackReason).toBe('履歴の最大件数が安全な整数ではありません');
    expect(fs.firstLineReads).toBeGreaterThan(0);
  });

  it('ファイル読みへの退避結果は同じ条件ならキャッシュを使い、thread/listを呼び直さない', async () => {
    const fs = buildFs();
    const store = new SessionStore(fs, paths, new InMemoryMetaCache());
    let calls = 0;
    store.attachThreadList(async (limit, archivedDir, consumePage) => {
      calls++;
      return failingPort('app-serverが応答しませんでした')(limit, archivedDir, consumePage);
    });

    await store.list(options({ scope: 'all' }));
    const readsAfterFirst = fs.firstLineReads;
    await store.list(options({ scope: 'all' }));

    expect(calls).toBe(1);
    expect(fs.firstLineReads).toBe(readsAfterFirst);
  });
});

describe('SessionStore.resolveHandoffRolloutPath', () => {
  it('履歴一覧に出ないセッションもJSONLの先頭IDと直接照会が一致すれば返す', async () => {
    const store = new SessionStore(buildFs(), paths, new InMemoryMetaCache());
    store.attachThreadList(emptyPort);
    store.attachPersistedThreadLookup(async (threadId) => threadId === ID_A);

    await expect(store.resolveHandoffRolloutPath(ID_A)).resolves.toBe(
      rollout(`${paths.sessions}/2026/08/07`, ID_A),
    );
  });

  it('ロールアウト自体が存在しないセッションIDは返さない', async () => {
    const store = new SessionStore(buildFs(), paths, new InMemoryMetaCache());
    store.attachPersistedThreadLookup(async () => true);
    await expect(store.resolveHandoffRolloutPath('not-a-known-id')).resolves.toBeUndefined();
  });

  it('直接照会で保存済みのスレッドを確認できない間は返さない', async () => {
    const store = new SessionStore(buildFs(), paths, new InMemoryMetaCache());
    store.attachPersistedThreadLookup(async () => false);

    await expect(store.resolveHandoffRolloutPath(ID_A)).resolves.toBeUndefined();
  });

  it('ロールアウト先頭のsession IDが異なれば返さない', async () => {
    const path = rollout(`${paths.sessions}/2026/08/07`, ID_A);
    const fs = new FakeFs({ [path]: metaLine(ID_B, '/work/alpha') });
    const store = new SessionStore(fs, paths, new InMemoryMetaCache());
    store.attachPersistedThreadLookup(async () => true);

    await expect(store.resolveHandoffRolloutPath(ID_A)).resolves.toBeUndefined();
  });

  it('直接照会が未接続ならJSONLの先頭IDが一致しても返さない', async () => {
    const store = new SessionStore(buildFs(), paths, new InMemoryMetaCache());
    await expect(store.resolveHandoffRolloutPath(ID_A)).resolves.toBeUndefined();
  });
});

describe('SessionStore.pruneCache', () => {
  it('実体が消えたエントリだけを落とす', async () => {
    const fs = buildFs();
    const cache = new InMemoryMetaCache();
    const store = new SessionStore(fs, paths, cache);
    await store.list(options({ scope: 'all' }));
    expect(cache.keys()).toHaveLength(4);

    const shrunk = new FakeFs({
      [paths.sessionIndex]: '',
      [rollout(`${paths.sessions}/2026/08/07`, ID_A)]: metaLine(ID_A, '/work/alpha'),
    });
    const removed = await new SessionStore(shrunk, paths, cache).pruneCache();
    expect(removed).toBe(3);
    expect(cache.keys()).toEqual([ID_A]);
  });
});

describe('isWithinAny', () => {
  it('配下と一致を真とする', () => {
    expect(isWithinAny('/work/alpha', ['/work/alpha'])).toBe(true);
    expect(isWithinAny('/work/alpha/src', ['/work/alpha'])).toBe(true);
  });

  it('前方一致だけの別ディレクトリを誤って含めない', () => {
    expect(isWithinAny('/work/alpha-old', ['/work/alpha'])).toBe(false);
    expect(isWithinAny('/work', ['/work/alpha'])).toBe(false);
  });

  it('末尾スラッシュの有無を吸収する', () => {
    expect(isWithinAny('/work/alpha/', ['/work/alpha'])).toBe(true);
    expect(isWithinAny('/work/alpha/src', ['/work/alpha/'])).toBe(true);
  });

  it('フォルダが無ければ常に偽', () => {
    expect(isWithinAny('/work/alpha', [])).toBe(false);
  });
});
