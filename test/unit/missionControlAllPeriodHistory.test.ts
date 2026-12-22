import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { previewRequest } from '../../src/codex/threadList';
import type { SessionSummary } from '../../src/codex/types';
import { parseHandoffText, type HandoffLedgerEntry } from '../../src/view/handoffLedger';
import {
  buildAllPeriodHistory,
  MAX_ALL_PERIOD_HISTORY_ITEMS,
  openHistoryTarget,
  parseHandoffQuery,
  resolveHistoryOpen,
  toHandoffListing,
  transcriptPathsToCheck,
} from '../../src/view/missionControlSessions';
import { missingFiles, SessionCatalog } from '../../src/view/sessionCatalog';
import { resumeAntigravity, SessionOpenings } from '../../src/view/sessionOpening';
import { KEY_HELP, mapKey } from '../../src/webview/missionControl/keys';
import {
  EMPTY_HISTORY_FILTER,
  emptyHistoryText,
  filterHistory,
} from '../../src/webview/missionControl/logic';
import { toHandoffQuery } from '../../src/webview/missionControl/ledgerLogic';

const resolveRepo = (cwd: string | undefined) => ({
  key: cwd ?? '',
  label: cwd === undefined ? '不明' : (cwd.split('/').pop() ?? cwd),
  full: cwd ?? '',
});

function summary(id: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    provider: 'claude',
    threadName: `見出し${id}`,
    updatedAt: '2026-11-20T00:00:00.000Z',
    cwd: '/home/u/repo',
    archived: false,
    ...patch,
  };
}

function handoff(sessionId: string, request: string, at: string): HandoffLedgerEntry {
  return parseHandoffText(
    `${sessionId}-2026-11-01T00-00-00-000.md`,
    [
      '## 引き継ぎ元',
      '- CLI: Claude Code',
      `- セッションID: ${sessionId}`,
      `- transcript（jsonl）: /gone/${sessionId}.jsonl`,
      '- 作業ディレクトリ: /home/u/old',
      '- 引き継いだ契機: 手動操作',
      `- 生成時刻: ${at}`,
      '### ユーザー発話（末尾10件まで）',
      `- ${request}`,
    ].join('\n'),
  );
}

describe('SessionCatalog', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'catalog-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('一覧から消えたセッションも残し、見出しと依頼文を引き継ぐ', async () => {
    const path = join(dir, 'catalog.json');
    const first = new SessionCatalog(path);
    await first.merge([summary('a', { firstPrompt: '最初の依頼' })]);
    const second = new SessionCatalog(path);
    const entries = await second.merge([summary('b')]);
    expect(entries.map((e) => e.threadId).sort()).toEqual(['a', 'b']);
    expect(entries.find((e) => e.threadId === 'a')).toMatchObject({
      title: '見出しa',
      firstPrompt: '最初の依頼',
    });
  });

  it('壊れた目録・形の違う行は捨てて作り直す', async () => {
    const path = join(dir, 'catalog.json');
    const warnings: string[] = [];
    const log = { warn: (m: string) => warnings.push(m) };
    await writeFile(path, '{"version":1,"entries":[', 'utf8');
    const entries = await new SessionCatalog(path, log).merge([summary('a')]);
    expect(entries.map((e) => e.threadId)).toEqual(['a']);
    expect(warnings.join('\n')).toContain('作り直します');
    const saved = JSON.parse(await readFile(path, 'utf8')) as { entries: unknown[] };
    expect(saved.entries).toHaveLength(1);

    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        entries: [{ provider: 'evil', threadId: 'x', updatedAt: 0 }, { threadId: 'y' }, null],
      }),
      'utf8',
    );
    const again = await new SessionCatalog(path, log).merge([summary('b')]);
    expect(again.map((e) => e.threadId)).toEqual(['b']);
  });

  it('別のウィンドウが後から書いた分を上書きで消さない', async () => {
    const path = join(dir, 'catalog.json');
    const windowA = new SessionCatalog(path);
    const windowB = new SessionCatalog(path);
    await windowA.merge([summary('a')]);
    await windowB.merge([summary('b')]);
    // Aは最初に読んだ後にBが書いた分を知らない。取り込まずに書くとbが消える
    await windowA.merge([summary('c')]);
    const saved = JSON.parse(await readFile(path, 'utf8')) as { entries: { threadId: string }[] };
    expect(saved.entries.map((e) => e.threadId).sort()).toEqual(['a', 'b', 'c']);
  });

  it('書き換えられた目録の値も1行に均し、idに改行のある行は捨てる', async () => {
    const path = join(dir, 'catalog.json');
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        entries: [
          { provider: 'claude', threadId: 'ok', title: '見出し\n- 偽の行', updatedAt: 1 },
          { provider: 'claude', threadId: 'bad\nid', updatedAt: 1 },
        ],
      }),
      'utf8',
    );
    const entries = await new SessionCatalog(path).merge([]);
    expect(entries.map((e) => e.threadId)).toEqual(['ok']);
    expect(entries[0]?.title).not.toContain('\n');
  });

  it('Claude Codeのtranscriptの在処とCodexのarchiveの状態を書き留める', async () => {
    const path = join(dir, 'catalog.json');
    const entries = await new SessionCatalog(path).merge([
      summary('c1', { transcriptPath: '/p/c1.jsonl' }),
      summary('x1', { provider: 'codex', archived: true, rolloutPath: '/r/x1.jsonl' }),
    ]);
    expect(entries.find((e) => e.threadId === 'c1')?.transcriptPath).toBe('/p/c1.jsonl');
    expect(entries.find((e) => e.threadId === 'x1')).toMatchObject({
      transcriptPath: '/r/x1.jsonl',
      archived: true,
    });
  });
});

describe('Antigravityの会話（Issue #2688）', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'catalog-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('再読み込みの後も履歴に出て、そのまま再開できる', async () => {
    const path = join(dir, 'catalog.json');
    await new SessionCatalog(path).noteAntigravity({
      threadId: 'agy1',
      cwd: '/home/u/repo',
      title: 'Antigravity · 調査',
      firstPrompt: '最初の依頼',
      updatedAt: 1_000,
    });
    // 別のインスタンスで読む（再読み込みに当たる）
    const catalog = await new SessionCatalog(path).merge([summary('c1')]);
    const built = buildAllPeriodHistory({
      listed: [summary('c1')],
      catalog,
      handoffs: [],
      missing: new Set(),
      resolveRepo,
    });
    expect(built.items.find((i) => i.threadId === 'agy1')).toMatchObject({
      provider: 'antigravity',
      title: 'Antigravity · 調査',
      firstPrompt: '最初の依頼',
      cwdFull: '/home/u/repo',
      updatedAt: 1_000,
    });
    expect(built.offList).toEqual([]);

    const resume = vi.fn(async () => undefined);
    const openings = new SessionOpenings(
      'w',
      () => [],
      async () => ({ text: '', recorded: false, complete: true }),
      resume,
    );
    const row = openings.list(built.items).find((i) => i.threadId === 'agy1')!;
    expect(row.opening).toMatchObject({ status: 'unknown', resumable: true });
    await openings.openSession('w', 'agy1', row.opening!.generation, 'resume');
    expect(resume).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'agy1', cwdFull: '/home/u/repo' }),
    );
  });

  it('見出しの無い記録では前の見出しを、続きの依頼では前の依頼文を残し、時刻を戻さない', async () => {
    const catalog = new SessionCatalog(join(dir, 'catalog.json'));
    await catalog.noteAntigravity({
      threadId: 'agy1',
      cwd: '/r',
      title: '見出し',
      firstPrompt: '最初',
      updatedAt: 1_000,
    });
    await catalog.noteAntigravity({
      threadId: 'agy1',
      cwd: '/r',
      firstPrompt: '続き',
      updatedAt: 500,
    });
    expect(await catalog.merge([])).toEqual([
      expect.objectContaining({ title: '見出し', firstPrompt: '最初', updatedAt: 1_000 }),
    ]);
    await catalog.noteAntigravity({
      threadId: 'agy1',
      cwd: '/r',
      title: '新しい見出し',
      updatedAt: 2_000,
    });
    expect(await catalog.merge([])).toEqual([
      expect.objectContaining({ title: '新しい見出し', firstPrompt: '最初', updatedAt: 2_000 }),
    ]);
  });

  it('見出しの無い会話は、最初の依頼文を見出しにする。ほかのCLIの表示は変えない', () => {
    const built = buildAllPeriodHistory({
      listed: [],
      catalog: (['antigravity', 'claude'] as const).map((provider) => ({
        provider,
        threadId: provider,
        firstPrompt: '最初の依頼',
        updatedAt: 1,
      })),
      handoffs: [],
      missing: new Set(),
      resolveRepo,
    });
    const titles = Object.fromEntries(built.items.map((i) => [i.threadId, i.title]));
    expect(titles).toEqual({ antigravity: '最初の依頼', claude: '(名称未設定)' });
  });

  it('別のウィンドウの書き込みで落ちた行を、次の機会に書き戻す', async () => {
    const path = join(dir, 'catalog.json');
    const catalog = new SessionCatalog(path);
    await catalog.noteAntigravity({ threadId: 'agy1', cwd: '/r', updatedAt: 1_000 });
    const file = JSON.parse(await readFile(path, 'utf8')) as object;
    await writeFile(path, JSON.stringify({ ...file, entries: [] }));
    await catalog.merge([]);
    expect(await new SessionCatalog(path).merge([])).toEqual([
      expect.objectContaining({ threadId: 'agy1' }),
    ]);
  });

  it('読み戻せないidの会話は書き留めない', async () => {
    const catalog = new SessionCatalog(join(dir, 'catalog.json'));
    for (const threadId of ['', 'a\nb', 'x'.repeat(201)])
      await catalog.noteAntigravity({ threadId, cwd: '/r', updatedAt: 1 });
    expect(await catalog.merge([])).toEqual([]);
  });

  it('開けないときは、理由と会話の作業フォルダーを返す', () => {
    const item = { threadId: 'agy1', cwdFull: '/home/u/other' };
    const open = vi.fn();
    expect(resumeAntigravity({ open }, item)).toBeUndefined();
    expect(open).toHaveBeenCalledWith('/home/u/other', { kind: 'load', sessionId: 'agy1' });
    open.mockImplementation(() => {
      throw new Error('フォルダーを開いてください');
    });
    expect(resumeAntigravity({ open }, item)).toBe(
      'フォルダーを開いてください（この会話の作業フォルダー: /home/u/other）',
    );
  });
});

describe('一覧に無いセッションを開く', () => {
  it('transcriptが消えたClaude Codeのセッションは開き直さず、archive済みのCodexは印を渡す', () => {
    const built = buildAllPeriodHistory({
      listed: [],
      catalog: [
        {
          provider: 'claude',
          threadId: 'gone',
          title: '消えた',
          updatedAt: 2,
          transcriptPath: '/p/gone.jsonl',
        },
        {
          provider: 'codex',
          threadId: 'arch',
          title: '古い',
          updatedAt: 1,
          transcriptPath: '/r/arch.jsonl',
          archived: true,
        },
      ],
      handoffs: [],
      missing: new Set(['/p/gone.jsonl']),
      resolveRepo,
    });
    expect(built.items.find((i) => i.threadId === 'gone')?.transcriptMissing).toBe(true);
    expect(resolveHistoryOpen([], built.offList, 'claude', 'gone').kind).toBe('error');
    const arch = resolveHistoryOpen([], built.offList, 'codex', 'arch');
    expect(arch.kind === 'offList' && arch.session.archived).toBe(true);
    expect(built.offList.find((o) => o.threadId === 'arch')?.transcriptPath).toBe('/r/arch.jsonl');
    expect(built.items.find((i) => i.threadId === 'arch')).not.toHaveProperty('transcriptPath');
    expect(built.omitted).toBe(0);
  });

  it('一覧に無いarchive済みのCodexは、archiveを解除してから開き、解除に失敗したら開かない', async () => {
    const offList = [
      {
        provider: 'codex' as const,
        threadId: 'arch',
        title: '古い',
        cwd: '/w',
        transcriptMissing: false,
        archived: true,
      },
    ];
    const calls: string[] = [];
    const deps = (code: number) => ({
      unarchive: (id: string) => {
        calls.push(`unarchive:${id}`);
        return Promise.resolve({ code, stderr: 'refused\n' });
      },
      unarchived: (s: SessionSummary) => calls.push(`unarchived:${s.id}`),
      open: (s: SessionSummary) => calls.push(`open:${s.id}:${String(s.archived)}`),
    });
    const target = resolveHistoryOpen([], offList, 'codex', 'arch');
    expect(await openHistoryTarget(target, deps(0))).toBeUndefined();
    expect(calls).toEqual(['unarchive:arch', 'unarchived:arch', 'open:arch:true']);

    calls.length = 0;
    expect(await openHistoryTarget(target, deps(1))).toBe('archiveを解除できませんでした: refused');
    expect(calls).toEqual(['unarchive:arch']);

    calls.length = 0;
    const live = resolveHistoryOpen(
      [],
      [{ ...offList[0]!, threadId: 'live', archived: false }],
      'codex',
      'live',
    );
    expect(await openHistoryTarget(live, deps(0))).toBeUndefined();
    expect(calls).toEqual(['open:live:false']);
  });

  it('件数の上限を超えたら古い方を落とし、落とした数を返す', () => {
    const catalog = Array.from({ length: MAX_ALL_PERIOD_HISTORY_ITEMS + 3 }, (_, i) => ({
      provider: 'codex' as const,
      threadId: `t${String(i)}`,
      updatedAt: i + 1,
    }));
    const built = buildAllPeriodHistory({
      listed: [],
      catalog,
      handoffs: [],
      missing: new Set<string>(),
      resolveRepo,
    });
    expect(built.items).toHaveLength(MAX_ALL_PERIOD_HISTORY_ITEMS);
    expect(built.omitted).toBe(3);
    expect(built.items.some((i) => i.threadId === 't0')).toBe(false);
  });
});

describe('buildAllPeriodHistory', () => {
  it('一覧・目録・handoffを重ね、会話記録が消えたものに印を付ける', () => {
    const listed = [summary('live', { firstPrompt: 'いまの依頼' })];
    const catalog = [
      {
        provider: 'codex' as const,
        threadId: 'old',
        title: '昔の見出し',
        firstPrompt: '昔の依頼',
        cwd: '/home/u/repo',
        updatedAt: Date.parse('2026-10-01T00:00:00Z'),
        transcriptPath: '/gone/old.jsonl',
      },
    ];
    const handoffs = [
      handoff('ho', '後の発話', '2026-10-05T00:00:00Z'),
      handoff('ho', '最初の発話', '2026-10-02T00:00:00Z'),
    ];
    const missing = new Set(['/gone/old.jsonl', '/gone/ho.jsonl']);
    expect(
      buildAllPeriodHistory({
        listed: [
          {
            id: 'forked',
            provider: 'codex',
            threadName: undefined,
            cwd: undefined,
            updatedAt: new Date(5).toISOString(),
            archived: false,
            forkedFromId: 'src',
          },
        ],
        catalog: [],
        handoffs: [],
        missing: new Set<string>(),
        resolveRepo,
      }).items[0]?.forkedFrom,
    ).toBe('src');
    const { items, offList } = buildAllPeriodHistory({
      listed,
      catalog,
      handoffs,
      missing,
      resolveRepo,
    });
    expect(items.map((i) => i.threadId)).toEqual(['live', 'ho', 'old']);
    expect(items[0]).toMatchObject({ firstPrompt: 'いまの依頼', transcriptMissing: false });
    expect(items[1]).toMatchObject({
      title: '最初の発話',
      handoffCount: 2,
      handoffRequest: '最初の発話',
      transcriptMissing: true,
    });
    expect(items[2]).toMatchObject({ title: '昔の見出し', transcriptMissing: true });
    expect(offList.map((o) => o.threadId).sort()).toEqual(['ho', 'old']);

    // 見出し・依頼文で全期間を引ける
    const byPrompt = filterHistory(items, { ...EMPTY_HISTORY_FILTER, query: '昔の依頼' });
    expect(byPrompt.map((i) => i.threadId)).toEqual(['old']);
    const byHandoff = filterHistory(items, { ...EMPTY_HISTORY_FILTER, query: '最初の発話' });
    expect(byHandoff.map((i) => i.threadId)).toEqual(['ho']);
  });

  it('一覧に無いセッションの会話記録の在処だけを確かめる', async () => {
    const paths = transcriptPathsToCheck(
      [summary('ho')],
      [],
      [handoff('ho', 'x', '2026-10-02T00:00:00Z'), handoff('other', 'y', '2026-10-02T00:00:00Z')],
    );
    expect(paths).toEqual(['/gone/other.jsonl']);
    const missing = await missingFiles(['/definitely/not/here.jsonl', __filename]);
    expect([...missing]).toEqual(['/definitely/not/here.jsonl']);
  });
});

describe('handoff台帳の条件と結果', () => {
  it('webviewの条件を確かめる', () => {
    expect(parseHandoffQuery({ query: 'a', session: '', trigger: 'all' })).toEqual({
      query: 'a',
      session: '',
      trigger: 'all',
      fromMs: undefined,
      toMs: undefined,
    });
    expect(parseHandoffQuery({ query: 'a', session: '', trigger: 'bad' })).toBeUndefined();
    expect(parseHandoffQuery({ query: 1, session: '', trigger: 'all' })).toBeUndefined();
    expect(
      parseHandoffQuery({ query: '', session: '', trigger: 'all', fromMs: 'x' }),
    ).toBeUndefined();
    expect(parseHandoffQuery({ query: 'x'.repeat(201), session: '', trigger: 'all' })).toBe(
      undefined,
    );
  });

  it('日付をローカル時刻の範囲にする', () => {
    const query = toHandoffQuery({
      query: ' a ',
      session: '',
      trigger: 'manual',
      from: '2026-11-01',
      to: '2026-11-01',
    });
    expect(query.query).toBe('a');
    expect(query.fromMs).toBe(new Date(2026, 10, 1).getTime());
    expect(query.toMs).toBe(new Date(2026, 10, 2).getTime());
  });

  it('検索結果を画面の形にする', () => {
    const entry = handoff('ho', '依頼', '2026-10-02T00:00:00Z');
    const listing = toHandoffListing(
      { hits: [{ entry, snippet: '…一致…' }], total: 3, truncated: false },
      resolveRepo,
    );
    expect(listing.total).toBe(3);
    expect(listing.items[0]).toMatchObject({
      name: entry.name,
      sessionId: 'ho',
      repoLabel: 'old',
      trigger: 'manual',
      snippet: '…一致…',
    });
  });
});

describe('previewRequest', () => {
  it('IDEの前置きを除いて依頼文だけを取る', () => {
    expect(previewRequest('# Context from my IDE setup:\n\n## My request for Codex:\n直して')).toBe(
      '直して',
    );
    expect(previewRequest('# Context from my IDE setup:\n\n')).toBeUndefined();
    expect(previewRequest('  ')).toBeUndefined();
    expect(previewRequest('ふつうの依頼')).toBe('ふつうの依頼');
  });
});

describe('handoff台帳のキー', () => {
  it('lで台帳を開き、ヘルプに載る', () => {
    expect(
      mapKey({
        key: 'l',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        inEditable: false,
      }),
    ).toEqual({ kind: 'ledger' });
    expect(KEY_HELP.some(([, label]) => label.includes('handoff台帳'))).toBe(true);
  });
});

describe('本文が空の履歴の文（Issue #2688）', () => {
  const opening = { windowId: 'w', generation: 1, status: 'unknown', resumable: true } as const;

  it('再開できるAntigravityの会話には、発話が無いと書かず再開を案内する', () => {
    const text = emptyHistoryText({ provider: 'antigravity', opening });
    expect(text).toContain('再開');
    expect(text).not.toContain('発話がありません');
  });

  it('再開できない会話とほかのCLIの会話には、表示できる発話が無いと書く', () => {
    const none = '表示できる発話がありません。';
    expect(
      emptyHistoryText({ provider: 'antigravity', opening: { ...opening, resumable: false } }),
    ).toBe(none);
    expect(emptyHistoryText({ provider: 'claude', opening })).toBe(none);
    expect(emptyHistoryText({ provider: 'codex', opening })).toBe(none);
  });
});
