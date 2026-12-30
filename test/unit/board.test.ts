import { describe, expect, it } from 'vitest';
import { makeBoard, type BoardPlace } from '../../src/core/board';
import type { Overview, SeenConversation } from '../../src/core/overview';
import type { WaitingRequest } from '../../src/shared/model';

const NOW = Date.parse('2026-12-30T12:00:00.000Z');
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const HERE = '/repos/here';
const THERE = '/repos/there';

function chat(id: string, change: Partial<SeenConversation> = {}): SeenConversation {
  return {
    id,
    cli: 'claude',
    cwd: HERE,
    title: `会話${id}`,
    mode: 'default',
    createdAt: ago(60),
    running: false,
    status: 'idle',
    lastActiveAt: ago(1),
    waiting: [],
    closed: false,
    isAbandoned: false,
    ...change,
  };
}
function waits(...requests: [kind: WaitingRequest['kind'], minutes: number][]) {
  const waiting = requests.map(([kind, minutes], at) => {
    return { itemId: `r${at}`, kind, title: `${kind}の中身`, since: ago(minutes) };
  });
  return { status: 'waiting', waiting, owner: 'me' } as const;
}
const runs = (change: Partial<SeenConversation> = {}) =>
  ({ status: 'running', running: true, owner: 'me', ...change }) as const;

function board(conversations: SeenConversation[], change: Partial<BoardPlace & Overview> = {}) {
  const windows = [
    { owner: 'me', folders: [HERE] },
    { owner: 'you', folders: [THERE] },
  ];
  return makeBoard(
    { conversations, unreadable: [], windows, ...change },
    {
      folders: [HERE],
      isHere: (owner) => owner === 'me',
      blocked: () => undefined,
      now: NOW,
      ...change,
    },
  );
}
const attention = (...args: Parameters<typeof board>) =>
  board(...args).attention.map(({ conversationId, kind }) => `${conversationId} ${kind}`);
const work = (...args: Parameters<typeof board>) =>
  board(...args).work.map(({ conversationId, state }) => `${conversationId} ${state}`);

describe('要対応', () => {
  it('質問・計画・許可・停止を、リポジトリをまたいで、待った時間の長い順に1件ずつ出す', () => {
    const all = [
      chat('a', waits(['permission', 3], ['question', 30])),
      chat('b', { ...waits(['plan', 10]), owner: 'you', cwd: THERE }),
      chat('c', { status: 'failed', lastActiveAt: ago(20) }),
      chat('d', runs()),
      chat('e'),
    ];
    expect(attention(all)).toEqual(['a question', 'c stopped', 'b plan', 'a permission']);
    const rows = board(all).attention;
    expect(new Set(rows.map(({ key }) => key)).size).toBe(4);
    expect(rows[2]).toMatchObject({ title: '会話b', request: 'planの中身', folder: 'there' });
  });

  it('VS Codeで開いていないリポジトリの分と、利用者が閉じた会話は出さない', () => {
    const all = [
      chat('a', { status: 'failed', cwd: '/repos/not-open' }),
      chat('b', { status: 'failed', closed: true }),
      chat('c', { ...waits(['plan', 1]), closed: true }),
    ];
    expect(attention(all)).toEqual([]);
    expect(board(all).others.map(({ name }) => name)).toEqual(['there']);
  });

  it('ウィンドウが落ちた会話は、そのリポジトリをどこでも開いていなくても出す', () => {
    const away = { cwd: '/repos/not-open', isAbandoned: true };
    const all = [chat('a', { status: 'failed', ...away }), chat('b', away)];
    expect(attention(all)).toEqual(['a stopped']);
    expect(board(all).others.map(({ name }) => name)).toEqual(['there']);
  });

  it('閉じられるのは、持ち主が居ないか、このウィンドウが動かしている、止まった会話だけ', () => {
    const stalled = { lastActiveAt: ago(30) };
    const all = [
      chat('crashed', { status: 'failed' }),
      chat('mine', runs(stalled)),
      chat('yours', runs({ ...stalled, owner: 'you' })),
      chat('asked', waits(['plan', 1])),
    ];
    const closable = board(all).attention.filter((row) => row.canClose);
    expect(closable.map((row) => row.conversationId).sort()).toEqual(['crashed', 'mine']);
  });

  it('PCが寝ていた間は、応答を待った時間に数えない', () => {
    const all = [chat('a', runs({ lastActiveAt: ago(600) }))];
    const woke = (minutes: number) => ({ wokeAt: NOW - minutes * 60_000 });
    expect(attention(all, woke(9))).toEqual([]);
    expect(attention(all, woke(10))).toEqual(['a stalled']);
  });

  it('10分間何も届かない作業は「応答なし」にし、道具が動いていれば長い処理として分ける', () => {
    const all = [
      chat('a', runs({ lastActiveAt: ago(10) })),
      chat('b', runs({ lastActiveAt: ago(9.9) })),
      chat('c', runs({ lastActiveAt: ago(50), runningTool: 'npm test' })),
    ];
    expect(attention(all)).toEqual(['a stalled']);
    expect(work(all).sort()).toEqual(['a stalled', 'b running', 'c long']);
    expect(board(all).running).toBe(2);
    expect(board(all).work.find((w) => w.state === 'long')?.tool).toBe('npm test');
  });

  it('CLIを起動できないときは、止まった会話を並べず、CLIの状態に1つだけ出す', () => {
    const all = [
      chat('a', { status: 'failed', cli: 'codex' }),
      chat('b', { status: 'failed', cli: 'codex' }),
      chat('c', { status: 'failed' }),
      // 計画だけは、CLIが動いていなくても読んで答えられる
      chat('d', { ...waits(['plan', 5]), cli: 'codex' }),
    ];
    const blocked = (cli: string) => (cli === 'codex' ? '見つからない' : undefined);
    expect(attention(all, { blocked }).sort()).toEqual(['c stopped', 'd plan']);
    expect(board(all, { blocked }).blocked).toEqual([{ name: 'Codex', reason: '見つからない' }]);
  });
});

describe('このウィンドウの仕事', () => {
  it('動いている物・返事待ち・24時間以内に動いた物だけを出し、ほかは数だけにする', () => {
    const day = 24 * 60;
    const all = [
      chat('old', { lastActiveAt: ago(day) }),
      chat('oldFailed', { status: 'failed', lastActiveAt: ago(day + 1) }),
      chat('closed', { closed: true }),
      chat('recent', { lastActiveAt: ago(day - 1) }),
      chat('longWait', { ...waits(['plan', day * 3]), lastActiveAt: ago(day * 3) }),
      chat('longRun', runs({ lastActiveAt: ago(day * 2), runningTool: 'build' })),
    ];
    expect(work(all)).toEqual(['longWait waiting', 'longRun long', 'recent idle']);
    expect(board(all).older).toBe(3);
  });

  it('待ち行列に残っている指示の数を出す', () => {
    const [row] = board([chat('a', runs({ queued: 2 }))]).work;
    expect(row?.queued).toBe(2);
  });

  it('作業中の会話は、文が届くたびに並び替わらない', () => {
    const order = (first: number, second: number) =>
      work([
        chat('new', runs({ createdAt: ago(5), lastActiveAt: ago(first) })),
        chat('old', runs({ createdAt: ago(50), lastActiveAt: ago(second) })),
      ]);
    expect(order(2, 1)).toEqual(order(1, 2));
  });

  it('このウィンドウが動かす会話は、フォルダーが違ってもここに出す', () => {
    const all = [chat('a', runs({ cwd: '/repos/removed' }))];
    expect(work(all)).toEqual(['a running']);
    expect(board(all).others.map(({ name }) => name)).toEqual(['there']);
  });
});

describe('ほかのリポジトリ', () => {
  it('開いているリポジトリごとに、返事待ち・止まった・作業中を数える', () => {
    const there = { cwd: THERE, owner: 'you' };
    const { others } = board([
      chat('a', { ...waits(['permission', 1], ['question', 2]), ...there }),
      chat('b', { status: 'failed', cwd: THERE }),
      chat('c', runs({ ...there, lastActiveAt: ago(30) })),
      chat('d', runs(there)),
      chat('e', runs()),
    ]);
    expect(others).toEqual([{ path: THERE, name: 'there', waiting: 2, stopped: 2, running: 1 }]);
  });

  it('同じ名前のフォルダーは、上のフォルダーの名前を付けて見分ける', () => {
    const windows = [{ owner: 'you', folders: ['/x/app', '/y/app', '/y/web'] }];
    const names = board([], { windows }).others.map(({ name }) => name);
    expect(names).toEqual(['web', 'x/app', 'y/app']);
  });
});
