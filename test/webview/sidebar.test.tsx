// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AttentionRow, Board, FromSidebar, ToSidebar } from '../../src/shared/model';
import { lengthSince } from '../../src/webview/common/ago';
import { App, type Saved } from '../../src/webview/sidebar/App';

const empty: Board = {
  attention: [],
  work: [],
  older: 0,
  others: [],
  blocked: [],
  running: 0,
  unreadable: 0,
  here: ['repo'],
};
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const asked: AttentionRow = {
  key: 'a:1',
  conversationId: 'a',
  kind: 'permission',
  title: '検索を速くする',
  request: 'npm test',
  folder: 'repo',
  cli: 'claude',
  since: ago(3),
  canClose: false,
};
const stopped: AttentionRow = {
  key: 'b:stopped',
  conversationId: 'b',
  kind: 'stopped',
  title: '画面を直す',
  folder: 'web',
  cli: 'codex',
  since: ago(125),
  canClose: true,
};

let posted: FromSidebar[];
let saved: Saved[];
async function open(state: Saved = {}) {
  await act(() =>
    render(
      <App saved={state} post={(m) => void posted.push(m)} save={(s) => void saved.push(s)} />,
      document.body,
    ),
  );
}
async function receive(data: ToSidebar) {
  await act(() => void window.dispatchEvent(new MessageEvent('message', { data })));
}
async function show(change: Partial<Board>, state: Saved = {}) {
  await open(state);
  await receive({ type: 'board', board: { ...empty, ...change } });
}
const text = () => document.body.textContent ?? '';
async function click(label: string) {
  const button = [...document.querySelectorAll('button')].find((b) =>
    (b.getAttribute('aria-label') ?? b.textContent ?? '').includes(label),
  );
  if (button === undefined) throw new Error(`ボタンが無い: ${label}`);
  await act(() => button.click());
}

beforeEach(async () => {
  await act(() => render(null, document.body));
  posted = [];
  saved = [];
});

describe('サイドバーの画面', () => {
  it('狭い幅で省かれる文は、行の吹き出しで全部読める', async () => {
    const row = { conversationId: 'c', title: '題', state: 'running', cli: 'codex' } as const;
    await show({
      attention: [asked],
      work: [{ ...row, lastActiveAt: ago(1), queued: 2, tool: 'Bash: npm test' }],
    });
    const tips = [...document.querySelectorAll<HTMLElement>('button.item')].map((b) => b.title);
    // 最後の行は「前の会話」への入口
    expect(tips.filter(Boolean)).toEqual([
      '検索を速くする\nnpm test\nrepo · Claude Code',
      '題\n作業中 · Codex · 待ち行列 2件 · Bash: npm test',
    ]);
  });

  it('要対応は、種類・中身・リポジトリ・CLI・待った時間を文字で出し、押すと開く', async () => {
    await show({ attention: [asked] });
    for (const part of ['検索を速くする', '操作の許可: npm test', 'repo · Claude Code', '3分'])
      expect(text()).toContain(part);
    await click('検索を速くする');
    expect(posted.at(-1)).toEqual({ type: 'answer', key: 'a:1' });
  });

  it('閉じるボタンは閉じられる物だけに出て、押すとその会話を閉じる', async () => {
    const remote = { ...stopped, key: 'c', conversationId: 'c', canClose: false };
    await show({ attention: [asked, stopped, remote] });
    expect(document.querySelectorAll('.close')).toHaveLength(1);
    await click('「画面を直す」を閉じて');
    expect(posted.at(-1)).toEqual({ type: 'close', conversationId: 'b' });
  });

  it('待った時間は、知らせが届かなくても進む', async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    await show({ attention: [{ ...asked, since: ago(0) }] });
    expect(document.querySelector('.time')?.textContent).toBe('今');
    await act(() => void vi.advanceTimersByTime(90_000));
    expect(document.querySelector('.time')?.textContent).toBe('1分');
  });

  it('作業中・長い処理・応答なしを、文字で分けて出す', async () => {
    const row = { title: '題', cli: 'claude', lastActiveAt: ago(1) } as const;
    await show({
      work: [
        { ...row, conversationId: 'a', state: 'running' },
        { ...row, conversationId: 'b', state: 'long', tool: 'npm test' },
        { ...row, conversationId: 'c', state: 'stalled', queued: 2 },
      ],
    });
    const lines = [...document.querySelectorAll('.sub')].map((line) => line.textContent);
    expect(lines).toEqual([
      '作業中 · Claude Code',
      '長い処理 · Claude Code · npm test',
      '応答なし · Claude Code · 待ち行列 2件',
    ]);
  });

  it('「要対応だけ」を押すと、ほかの一覧を隠し、次に開いたときも続く', async () => {
    const change = { attention: [asked], older: 2 };
    await show(change);
    expect(text()).toContain('前の会話 2件');
    await click('要対応だけ');
    expect(text()).not.toContain('前の会話');
    expect(text()).toContain('検索を速くする');
    await act(() => render(null, document.body));
    await show(change, saved.at(-1));
    expect(text()).not.toContain('前の会話');
  });

  it('届くまでは読み込み中と出し、読めないときは理由を出す', async () => {
    await open();
    expect(text()).toBe('読み込み中');
    expect(posted).toEqual([{ type: 'ready' }]);
    await receive({ type: 'failed', text: 'EACCES' });
    expect(text()).toContain('EACCES');
    expect(text()).not.toContain('会話はまだ無い');
  });

  it.each([
    ['会話が無い', ['repo'], '新しい会話を始める', 'newChat'],
    ['フォルダーを開いていない', [], 'フォルダーを開く', 'openFolder'],
  ])('%sときは、次にすることのボタンを出す', async (_name, here, label, type) => {
    await show({ here });
    await act(() => document.querySelector<HTMLButtonElement>('.primary')?.click());
    expect(document.querySelector('.primary')?.textContent).toBe(label);
    expect(posted.at(-1)).toEqual({ type });
  });

  it('ここの会話が無くても、CLIの履歴を開ける', async () => {
    await show({ older: 0 });
    await click('CLIの履歴から開く');
    expect(posted.at(-1)).toEqual({ type: 'pick' });
  });

  it('前の会話だけがあるときは、まだ無いと言わず、一覧を開ける', async () => {
    await show({ older: 4 });
    expect(text()).not.toContain('会話はまだ無い');
    await click('前の会話 4件とCLIの履歴');
    expect(posted.at(-1)).toEqual({ type: 'pick' });
  });

  it('ほかのリポジトリは0でない件数だけを出し、押すとそのウィンドウを呼ぶ', async () => {
    const counts = { waiting: 2, stopped: 0, running: 1 };
    await show({ others: [{ path: '/x/web', name: 'web', ...counts }] });
    expect(document.querySelector('.counts')?.textContent).toBe('返事待ち 2作業中 1');
    await click('web');
    expect(posted.at(-1)).toEqual({ type: 'focusFolder', path: '/x/web' });
  });

  it('「CLIの管理」を押すと開く。使えないCLIがあっても押せる', async () => {
    for (const blocked of [[], [{ name: 'Codex', reason: 'codex が見つからない' }]]) {
      posted = [];
      await show({ blocked });
      await click('CLIの管理');
      expect(posted.at(-1)).toEqual({ type: 'openClis' });
    }
  });

  it('「全体」を開くボタンは、要対応だけにしても残る', async () => {
    for (const onlyWaiting of [false, true]) {
      posted = [];
      await show({}, { onlyWaiting });
      await click('1日の流れを見る（全体）');
      expect(posted.at(-1)).toEqual({ type: 'openTimeline' });
    }
  });

  it('使えないCLIの理由と、読めない会話の数は、要対応だけにしても残る', async () => {
    const blocked = [{ name: 'Codex', reason: 'codex が見つからない' }];
    await show({ blocked, unreadable: 2 }, { onlyWaiting: true });
    expect(text()).toContain('Codexを使えないcodex が見つからない');
    expect(text()).toContain('読めない会話が2件');
  });
});

describe('待った時間', () => {
  it.each([
    [59, '今'],
    [60, '1分'],
    [3_599, '59分'],
    [3_600, '1時間'],
    [86_399, '23時間'],
    [86_400, '1日'],
    // 別のPCの時計が進んでいても、負の数は出さない
    [-5, '今'],
  ])('%d秒前は「%s」', (seconds, expected) => {
    const now = Date.parse('2026-12-30T00:00:00.000Z');
    expect(lengthSince(new Date(now - seconds * 1_000).toISOString(), now)).toBe(expected);
  });
});
