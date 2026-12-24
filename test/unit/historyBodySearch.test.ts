import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HISTORY_PREVIEW_MAX,
  REVOKED_REASON,
  matchHistoryBody,
  searchHistoryBodies,
  type HistoryBody,
  type HistorySearchRow,
} from '../../src/view/historyBodySearch';
import { SessionOpenings, type SessionEndpoint } from '../../src/view/sessionOpening';
import {
  EMPTY_HISTORY_FILTER,
  filterHistoryWithBody,
  splitMatches,
} from '../../src/webview/missionControl/logic';
import type { McHistoryItem } from '../../src/webview/missionControl/protocol';

const recorded = (text: string, complete = true): HistoryBody => ({
  text,
  recorded: true,
  complete,
});

function rows(count: number, provider: HistorySearchRow['provider'] = 'claude') {
  return Array.from({ length: count }, (_, i) => ({ opening: i + 1, provider }));
}

describe('matchHistoryBody', () => {
  it('大小文字を無視して最初の一致の位置・数・抜粋を返す', () => {
    const hit = matchHistoryBody(1, '利用者\nfoo\n応答\nconst Foo = 1; foo()', 'foo');
    expect(hit).toMatchObject({ opening: 1, offset: 4, count: 3, beyondPreview: false });
    expect(hit?.excerpt).toContain('foo');
    expect(matchHistoryBody(1, 'bar', 'foo')).toBeUndefined();
  });

  it('直近の発話より前の一致に印を付ける', () => {
    const text = 'needle' + 'x'.repeat(HISTORY_PREVIEW_MAX);
    expect(matchHistoryBody(1, text, 'needle')?.beyondPreview).toBe(true);
    expect(matchHistoryBody(1, 'x'.repeat(10) + 'needle', 'needle')?.beyondPreview).toBe(false);
  });
});

describe('searchHistoryBodies', () => {
  it('ページ単位で読み、続きの行を返す', async () => {
    const all = rows(30);
    const body = vi.fn(async (opening: number) =>
      recorded(opening % 2 === 0 ? `code ${String(opening)} needle()` : 'other'),
    );
    const base = { rows: all, query: 'NEEDLE', generation: 7, body, isCurrent: () => true };
    const first = await searchHistoryBodies({ ...base, cursor: undefined });
    expect(first).toMatchObject({ generation: 7, stale: false, scanned: 25, total: 30 });
    expect(first.nextCursor).toBe(26);
    expect(first.partial).toBe(true);
    expect(first.hits.map((h) => h.opening)).toEqual([2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24]);
    const second = await searchHistoryBodies({ ...base, cursor: first.nextCursor });
    expect(second.scanned).toBe(5);
    expect(second.nextCursor).toBeUndefined();
    expect(second.partial).toBe(false);
    expect(second.hits.map((h) => h.opening)).toEqual([26, 28, 30]);
  });

  it('時間の目安を超えたらページを打ち切る（最低1行は読む）', async () => {
    let t = 0;
    const result = await searchHistoryBodies({
      rows: rows(5),
      query: 'a',
      cursor: undefined,
      generation: 1,
      body: async () => {
        t += 1000;
        return recorded('a');
      },
      isCurrent: () => true,
      now: () => t,
    });
    expect(result.scanned).toBe(1);
    expect(result.nextCursor).toBe(2);
  });

  it('新しい検索が始まったら打ち切って古い抜粋を返さない', async () => {
    let current = true;
    const result = await searchHistoryBodies({
      rows: rows(3),
      query: 'secret-code',
      cursor: undefined,
      generation: 1,
      body: async () => {
        current = false;
        return recorded('secret-code');
      },
      isCurrent: () => current,
    });
    expect(result).toMatchObject({ stale: true, hits: [] });
  });

  it('一覧から外れた行は結果に入れず、続きの行が無ければ古い検索として返す', async () => {
    const result = await searchHistoryBodies({
      rows: rows(2),
      query: 'x',
      cursor: undefined,
      generation: 1,
      body: async (opening) => (opening === 1 ? undefined : recorded('x')),
      isCurrent: () => true,
    });
    expect(result.hits.map((h) => h.opening)).toEqual([2]);
    const missing = await searchHistoryBodies({
      rows: rows(2),
      query: 'x',
      cursor: 99,
      generation: 1,
      body: async () => recorded('x'),
      isCurrent: () => true,
    });
    expect(missing.stale).toBe(true);
  });

  it('記録の無い行・途中までの行を理由付きで返す', async () => {
    const result = await searchHistoryBodies({
      rows: [
        { opening: 1, provider: 'antigravity' },
        { opening: 2, provider: 'claude' },
        { opening: 3, provider: 'codex' },
      ],
      query: 'x',
      cursor: undefined,
      generation: 1,
      body: async (opening) =>
        opening === 3
          ? recorded('x', false)
          : { text: 'x（依頼文の代わり）', recorded: false, complete: true },
      isCurrent: () => true,
    });
    expect(result.hits.map((h) => h.opening)).toEqual([3]);
    expect(result.skipped).toEqual([
      { opening: 1, reason: expect.stringContaining('Antigravity') },
      { opening: 2, reason: '会話記録が残っていません' },
      { opening: 3, reason: expect.stringContaining('最後まで読めません') },
    ]);
    expect(result.partial).toBe(true);
  });
});

describe('SessionOpenings.searchBodies', () => {
  const item = (provider: McHistoryItem['provider'], threadId: string): McHistoryItem => ({
    provider,
    threadId,
    title: threadId,
    repoKey: '/work',
    repoLabel: 'work',
    cwdFull: '/work',
    updatedAt: 1,
    archived: false,
  });

  it('会話記録と終了したタブの控えを検索し、記録の無いAntigravityは範囲外と示す', async () => {
    const read = vi.fn(async (i: McHistoryItem) => recorded(`応答\n${i.threadId} needle`));
    const openings = new SessionOpenings('w', () => [], read, vi.fn());
    const ended: SessionEndpoint = {
      provider: 'antigravity',
      threadId: 'agy-saved',
      cwd: '/work',
      title: 'agy',
      process: undefined,
      session: {},
      request: undefined,
      history: () => '利用者\nneedle in agy',
      reveal: vi.fn(),
    };
    openings.ended(ended);
    const listed = openings.list([
      item('claude', 'c1'),
      item('codex', 'x1'),
      item('antigravity', 'agy-none'),
    ]);
    const result = await openings.searchBodies('Needle', undefined, 3);
    const byThread = new Map(listed.map((i) => [i.opening!.generation, i.threadId]));
    expect(result.hits.map((h) => byThread.get(h.opening)).sort()).toEqual([
      'agy-saved',
      'c1',
      'x1',
    ]);
    expect(result.skipped.map((s) => byThread.get(s.opening))).toEqual(['agy-none']);
    expect(read).toHaveBeenCalledTimes(2);
  });

  describe('控えが切り詰められたClaude CodeとCodexの会話（Issue #2801）', () => {
    const first = '最初の語';
    const full = `利用者\n${first}\n\n応答\n${'a'.repeat(HISTORY_PREVIEW_MAX)}末尾の語`;
    const closed = (provider: 'claude' | 'codex', history: string): SessionEndpoint => ({
      provider,
      threadId: 't',
      cwd: '/work',
      title: 't',
      process: undefined,
      session: {},
      request: undefined,
      history: () => history,
      reveal: vi.fn(),
    });
    const search = async (
      provider: 'claude' | 'codex',
      history: string,
      body: HistoryBody,
      query: string,
    ) => {
      const read = vi.fn(async (_item: McHistoryItem, _whole?: boolean) => body);
      const openings = new SessionOpenings('w', () => [], read, vi.fn());
      openings.ended(closed(provider, history));
      openings.list([item(provider, 't')]);
      const result = await openings.searchBodies(query, undefined, 1);
      return { read, hits: result.hits, reasons: result.skipped.map((s) => s.reason) };
    };

    it.each(['claude', 'codex'] as const)(
      '%sは、記録を読んで最初の発言の語で一致する',
      async (provider) => {
        const { read, hits, reasons } = await search(provider, full, recorded(full), first);
        expect(hits).toHaveLength(1);
        expect(hits[0]!.excerpt).toContain(first);
        expect(reasons).toEqual([]);
        expect(read).toHaveBeenCalledWith(expect.objectContaining({ threadId: 't' }), true);
      },
    );

    it.each([
      ['claude', 'Claude Code'],
      ['codex', 'Codex'],
    ] as const)('%sの記録が残っていなければ、控えを検索して範囲を示す', async (provider, label) => {
      const missing: HistoryBody = { text: '', recorded: false, complete: true };
      const reasons = [`${label}の会話: 直近の発言だけを検索しました`];
      const tail = await search(provider, full, missing, '末尾の語');
      expect(tail.hits).toHaveLength(1);
      expect(tail.reasons).toEqual(reasons);
      const head = await search(provider, full, missing, first);
      expect(head.hits).toEqual([]);
      expect(head.reasons).toEqual(reasons);
    });

    it('記録を読めなければ、控えの抜粋も出さず、読めなかったことを示す', async () => {
      const unreadable: HistoryBody = {
        text: '',
        recorded: false,
        complete: false,
        unreadable: true,
      };
      const { hits, reasons } = await search('claude', full, unreadable, '末尾の語');
      expect(hits).toEqual([]);
      expect(reasons).toEqual(['会話記録を読めませんでした']);
    });

    it.each([
      ['claude', 'a'.repeat(HISTORY_PREVIEW_MAX - 6) + 'needle'],
      ['codex', 'needle'],
    ] as const)('%sの64,000字以下の控えは、記録を読まずに検索する', async (provider, history) => {
      const { read, hits, reasons } = await search(provider, history, recorded('別'), 'needle');
      expect(hits).toHaveLength(1);
      expect(reasons).toEqual([]);
      expect(read).not.toHaveBeenCalled();
    });
  });

  describe('途中から開いたClaude CodeとCodexの会話（Issue #2814）', () => {
    const scope = '共通画面で開いた後の発言だけを検索しました';
    const held = '利用者\n続きの指示\n応答\n続きの応答';
    const before = '利用者\n再開前の語\n\n応答\n前の応答';
    const whole = `${before}\n\n利用者\n続きの指示\n\n応答\n続きの応答`;
    const missing: HistoryBody = { text: '', recorded: false, complete: true };
    const unreadable: HistoryBody = { ...missing, complete: false, unreadable: true };
    const setup = (
      isOpen: boolean,
      body: HistoryBody,
      joined: string | null = scope,
      history = held,
    ) => {
      const e: SessionEndpoint = {
        provider: 'codex',
        threadId: 't',
        cwd: '/work',
        title: 't',
        process: undefined,
        session: {},
        request: undefined,
        history: () => history,
        historyScope: () => joined ?? undefined,
        reveal: vi.fn(),
      };
      const read = vi.fn(async (_item: McHistoryItem, _whole?: boolean) => body);
      const openings = new SessionOpenings('w', () => (isOpen ? [e] : []), read, vi.fn());
      if (!isOpen) openings.ended(e);
      const { generation } = openings.list([item('codex', 't')])[0]!.opening!;
      return {
        read,
        search: async (query: string) => {
          const { hits, skipped } = await openings.searchBodies(query, undefined, 1);
          return { hits: hits.length, reasons: skipped.map((s) => s.reason) };
        },
        show: async () => {
          const shown = await openings.openSession('w', 't', generation, 'history');
          return shown.kind === 'history' ? shown.text : undefined;
        },
      };
    };

    describe.each([
      ['開いているタブ', true],
      ['閉じたタブ', false],
    ])('%s', (_name, isOpen) => {
      it('記録を読んで、再開前の語でも一致し、範囲の説明は出さない', async () => {
        const { read, search } = setup(isOpen, recorded(whole));
        expect(await search('再開前の語')).toEqual({ hits: 1, reasons: [] });
        expect(read).toHaveBeenCalledWith(expect.objectContaining({ threadId: 't' }), true);
      });

      it('記録がまだ追い付いていない発言も、控えから一致する', async () => {
        const { search } = setup(isOpen, recorded(before));
        expect(await search('続きの応答')).toEqual({ hits: 1, reasons: [] });
      });

      it('記録が残っていなければ、控えを検索して範囲を示す', async () => {
        const { search } = setup(isOpen, missing);
        const reasons = [`Codexの会話: ${scope}`];
        expect(await search('続きの応答')).toEqual({ hits: 1, reasons });
        expect(await search('再開前の語')).toEqual({ hits: 0, reasons });
      });

      it('記録を読めなければ、控えの抜粋も出さない', async () => {
        const { search } = setup(isOpen, unreadable);
        expect(await search('続きの応答')).toEqual({
          hits: 0,
          reasons: ['会話記録を読めませんでした'],
        });
      });

      it('履歴の表示にも再開前の発言を出す', async () => {
        expect(await setup(isOpen, recorded(whole)).show()).toBe(whole);
      });

      it('履歴の表示で、記録がまだ追い付いていない発言を落とさない', async () => {
        expect(await setup(isOpen, recorded(before)).show()).toBe(
          `${before}\n\n…（以下は、会話記録にまだ無い発話）\n${held}`,
        );
      });

      it.each([
        ['残っていない', missing, ''],
        ['読めない', unreadable, '会話記録を読めませんでした。\n'],
      ])('履歴の表示は、記録が%sことと範囲を示す', async (_case, body, reason) => {
        expect(await setup(isOpen, body).show()).toBe(
          `${reason}…（この画面で開いた後の発話を表示）\n${held}`,
        );
      });
    });

    it('控えが切り詰められていて記録も無ければ、残っている直近の範囲を示す', async () => {
      const long = `利用者\n続き\n応答\n${'a'.repeat(HISTORY_PREVIEW_MAX)}末尾の語`;
      const { search } = setup(false, missing, scope, long);
      expect(await search('末尾の語')).toEqual({
        hits: 1,
        reasons: ['Codexの会話: 直近の発言だけを検索しました'],
      });
    });

    it('最初から開いていた会話は、記録を読まず今までどおり控えを使う', async () => {
      const { read, search, show } = setup(true, recorded(whole), null);
      expect(await search('続きの応答')).toEqual({ hits: 1, reasons: [] });
      expect(await show()).toBe(held);
      expect(read).not.toHaveBeenCalled();
    });
  });

  describe('控えに無い発言があるAntigravityの会話（Issue #2787）', () => {
    const endpoint = (
      history: string,
      scope: string | undefined,
      provider: SessionEndpoint['provider'] = 'antigravity',
    ): SessionEndpoint => ({
      provider,
      threadId: 't',
      cwd: '/work',
      title: 't',
      process: undefined,
      session: {},
      request: undefined,
      history: () => history,
      historyScope: () => scope,
      reveal: vi.fn(),
    });
    const search = async (e: SessionEndpoint, isOpen: boolean, query: string) => {
      const openings = new SessionOpenings('w', () => (isOpen ? [e] : []), vi.fn(), vi.fn());
      if (!isOpen) openings.ended(e);
      openings.list([item(e.provider, 't')]);
      const { hits, skipped } = await openings.searchBodies(query, undefined, 1);
      return { hits: hits.length, reasons: skipped.map((s) => s.reason) };
    };

    it.each([
      ['開いているタブで一致', true, 'needle', 1],
      ['開いているタブで不一致', true, 'absent', 0],
      ['終了した会話で一致', false, 'needle', 1],
      ['終了した会話で不一致', false, 'absent', 0],
    ])('%sしても、検索した範囲を示す', async (_name, isOpen, query, hits) => {
      expect(await search(endpoint('needle', '範囲の説明'), isOpen, query)).toEqual({
        hits,
        reasons: ['Antigravityの会話: 範囲の説明'],
      });
    });

    it('全部残っている会話では示さない', async () => {
      expect(await search(endpoint('needle', undefined), true, 'needle')).toEqual({
        hits: 1,
        reasons: [],
      });
    });

    // Claude CodeとCodexは記録を読む（Issue #2801の節で確かめる）
    it('終了時に表示範囲へ切り詰めた控えでも示す', async () => {
      const long = 'a'.repeat(HISTORY_PREVIEW_MAX) + 'needle';
      expect((await search(endpoint(long, undefined), false, 'needle')).reasons).toEqual([
        'Antigravityの会話: 直近の発言だけを検索しました',
      ]);
    });
  });

  describe('一致した後に会話記録を読めなくなったとき（Issue #2791）', () => {
    let dir = '';
    beforeEach(async () => {
      dir = await mkdtemp(path.join(tmpdir(), 'body-search-'));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });
    const fileOf = (threadId: string) => path.join(dir, threadId);
    /** `threadIds`の会話を並べ、読むたびに`onRead`を呼ぶ。1ページは25件まで。 */
    const open = async (threadIds: string[], onRead: (threadId: string) => Promise<void>) => {
      await Promise.all(threadIds.map((id) => writeFile(fileOf(id), 'needle')));
      const openings = new SessionOpenings(
        'w',
        () => [],
        async (i) => {
          await onRead(i.threadId);
          return { ...recorded('needle'), file: fileOf(i.threadId) };
        },
        vi.fn(),
      );
      const listed = openings.list(threadIds.map((id) => item('claude', id)));
      return { openings, id: (n: number) => listed[n]!.opening!.generation };
    };
    const names = Array.from({ length: 30 }, (_, i) => `c${String(i)}`);

    it('前のページで返した一致を、続きのページで消させる', async () => {
      const { openings, id } = await open(names, async () => {});
      const first = await openings.searchBodies('needle', undefined, 1);
      expect(first.hits.map((h) => h.opening)).toContain(id(0));
      expect(first.revoked).toBeUndefined();
      await rm(fileOf('c0'));
      const last = await openings.searchBodies('needle', first.nextCursor, 1);
      expect(last.nextCursor).toBeUndefined();
      expect(last.revoked).toEqual([id(0)]);
      expect(last.skipped).toEqual([{ opening: id(0), reason: REVOKED_REASON }]);
      expect(last.hits).toHaveLength(names.length - first.hits.length);
    });

    it('同じページで読めなくなった一致は返さない', async () => {
      const { openings, id } = await open(['c0', 'c1'], async (threadId) => {
        if (threadId === 'c1') await rm(fileOf('c0'));
      });
      const result = await openings.searchBodies('needle', undefined, 1);
      expect(result.hits.map((h) => h.opening)).toEqual([id(1)]);
      expect(result.skipped).toEqual([{ opening: id(0), reason: REVOKED_REASON }]);
    });

    it('前の検索の一致は、新しい検索の結果に混ぜない', async () => {
      const { openings } = await open(['c0', 'c1'], async () => {});
      await openings.searchBodies('needle', undefined, 1);
      await rm(fileOf('c0'));
      const result = await openings.searchBodies('absent', undefined, 2);
      expect(result.revoked).toBeUndefined();
      expect(result.skipped).toEqual([]);
    });
  });

  it('検索中に一覧を取り直したら古い検索の結果を返さない', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const openings = new SessionOpenings(
      'w',
      () => [],
      async () => {
        await gate;
        return recorded('needle');
      },
      vi.fn(),
    );
    openings.list([item('claude', 'c1')]);
    const pending = openings.searchBodies('needle', undefined, 1);
    openings.list([item('claude', 'c2')]);
    release();
    expect(await pending).toMatchObject({ stale: true, hits: [] });
  });

  it('新しい検索を始めると前の検索を打ち切る', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const openings = new SessionOpenings(
      'w',
      () => [],
      async () => {
        await gate;
        return recorded('needle');
      },
      vi.fn(),
    );
    openings.list([item('claude', 'c1')]);
    const old = openings.searchBodies('needle', undefined, 1);
    const fresh = openings.searchBodies('need', undefined, 2);
    release();
    expect(await old).toMatchObject({ stale: true });
    expect(await fresh).toMatchObject({ stale: false, generation: 2 });
  });

  it('履歴表示は会話記録を読み切れなかったことを本文の後に書く', async () => {
    const openings = new SessionOpenings(
      'w',
      () => [],
      async () => recorded('途中', false),
      vi.fn(),
    );
    const [row] = openings.list([item('claude', 'c1')]);
    expect(
      await openings.openSession('w', 'c1', row!.opening!.generation, 'history'),
    ).toMatchObject({ kind: 'history', text: '途中\n記録を最後まで読めませんでした。' });
  });
});

describe('webviewの本文検索の補助', () => {
  it('見出しの一致と本文の一致を合わせ、repoの条件は両方に掛ける', () => {
    const mk = (id: string, generation: number, repoKey: string): McHistoryItem => ({
      provider: 'claude',
      threadId: id,
      title: id,
      repoKey,
      repoLabel: repoKey,
      cwdFull: repoKey,
      updatedAt: generation,
      archived: false,
      opening: { windowId: 'w', generation, status: 'unknown', resumable: true },
    });
    const items = [
      mk('title-hit', 1, 'a'),
      mk('body', 2, 'a'),
      mk('body-other', 3, 'b'),
      mk('none', 4, 'a'),
    ];
    const hits = new Set([2, 3]);
    expect(
      filterHistoryWithBody(items, { ...EMPTY_HISTORY_FILTER, query: 'title' }, hits).map(
        (i) => i.threadId,
      ),
    ).toEqual(['body-other', 'body', 'title-hit']);
    expect(
      filterHistoryWithBody(
        items,
        { ...EMPTY_HISTORY_FILTER, query: 'title', repoKey: 'a' },
        hits,
      ).map((i) => i.threadId),
    ).toEqual(['body', 'title-hit']);
  });

  it('一致を大小文字を無視して区切る', () => {
    expect(splitMatches('a Foo b foo', 'FOO')).toEqual([
      { text: 'a ', match: false },
      { text: 'Foo', match: true },
      { text: ' b ', match: false },
      { text: 'foo', match: true },
    ]);
    expect(splitMatches('abc', '')).toEqual([{ text: 'abc', match: false }]);
  });
});
