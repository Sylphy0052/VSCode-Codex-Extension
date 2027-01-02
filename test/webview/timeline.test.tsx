// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FromTimeline, Timeline, TimelineRow, ToTimeline } from '../../src/shared/model';
import { App, type Saved } from '../../src/webview/timeline/App';

const MINUTE = 60_000;
const day = (date: number) => new Date(2026, 11, date).getTime();
const at = (hour: number, minute = 0) => new Date(2026, 11, 30, hour, minute).getTime();
const row: TimelineRow = {
  conversationId: 'a',
  title: '検索を速くする',
  cli: 'codex',
  bars: [
    { state: 'running', from: at(6), to: at(12) },
    { state: 'waiting', from: at(12), to: at(12, 30) },
    { state: 'running', from: at(12, 30), to: at(13), how: 'done' },
  ],
  isFromBefore: false,
  isToNext: false,
};
const base: Timeline = {
  from: day(30),
  to: day(31),
  folders: [{ path: '/w', name: 'repo', isHere: true, rows: [row] }],
  ...{ hidden: 0, unreadable: 0, attention: 0, hasFolder: true, hasConversations: true },
};
let posted: FromTimeline[];
let saves: Saved[];
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(at(18));
  await act(() => render(null, document.body));
  posted = [];
  saves = [];
});
afterEach(() => vi.useRealTimers());

const open = (saved: Saved = {}) =>
  act(() =>
    render(
      <App saved={saved} post={(m) => void posted.push(m)} save={(s) => void saves.push(s)} />,
      document.body,
    ),
  );
const receive = (data: ToTimeline) =>
  act(() => void window.dispatchEvent(new MessageEvent('message', { data })));
async function show(change: Partial<Timeline> = {}) {
  await open();
  await receive({ type: 'timeline', timeline: { ...base, ...change } });
}
const withRow = (change: Partial<TimelineRow>) =>
  show({ folders: [{ path: '/w', name: 'repo', isHere: true, rows: [{ ...row, ...change }] }] });
const text = () => document.body.textContent ?? '';
const button = (name: string) => {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent.includes(name));
  if (found === undefined) throw new Error(`ボタンが無い: ${name}`);
  return found;
};
const click = (name: string) => act(() => button(name).click());

it('線の位置と長さが時刻と合い、かかった時間と終わり方を文字でも出す', async () => {
  await show();
  const lines = [...document.querySelectorAll<HTMLElement>('.track i')];
  expect(lines.map((e) => [e.className, e.style.left, parseFloat(e.style.width)])).toEqual([
    ['running', '25%', 25],
    ['waiting', '50%', expect.closeTo(2.083, 2)],
    ['running', expect.stringMatching(/^52\.08/), expect.closeTo(2.083, 2)],
  ]);
  const { textContent } = button('検索を速くする');
  for (const part of ['Codex', '6:00〜13:00', '作業中 6時間30分', '返事待ち 30分', '✓ 終わった']) {
    expect(textContent).toContain(part);
  }
  expect(text()).toContain('1つのリポジトリ、1件の仕事');
  await click('検索を速くする');
  expect(posted.at(-1)).toEqual({ type: 'open', conversationId: 'a' });
});

it('続いている線は今まで伸び、時間がたつと延びる', async () => {
  await withRow({ bars: [{ state: 'running', from: at(12) }], state: 'long' });
  const width = () =>
    parseFloat(document.querySelector<HTMLElement>('.track i')?.style.width ?? '');
  expect(width()).toBeCloseTo(25);
  expect(button('検索').textContent).toContain('長い処理');
  await act(() => void vi.advanceTimersByTime(60 * MINUTE));
  expect(width()).toBeCloseTo(29.17, 1);
  expect(text()).toContain('作業中 7時間');
});

it.each([
  ['interrupted', '× 中断した'],
  ['failed', '× 止まった'],
  ['lost', '× 途中で閉じた'],
] as const)('%sは、終わった物と違う文字で出す', async (how, label) => {
  await withRow({ bars: [{ state: 'running', from: at(6), to: at(7), how }] });
  expect(document.querySelector('.state.stopped')?.textContent).toBe(label);
});

it('日をまたぐ仕事は、続きがある端に印を付け、文字でも出す', async () => {
  await withRow({ isFromBefore: true, isToNext: true });
  expect(document.querySelector('.edge.before')).not.toBeNull();
  expect(document.querySelector('.edge.next')).not.toBeNull();
  expect(button('検索').textContent).toContain('前の日〜次の日');
  expect(button('検索').textContent).toContain('次の日へ続く');
  await withRow({});
  expect(document.querySelector('.edge')).toBeNull();
});

it('前の日・次の日・今日へ移り、選んだ日を覚える。今日より先へは行けない', async () => {
  await show();
  expect(posted).toEqual([{ type: 'show', from: day(30), to: day(31) }]);
  expect(button('次の日').disabled).toBe(true);
  await click('前の日');
  expect(posted.at(-1)).toEqual({ type: 'show', from: day(29), to: day(30) });
  expect(saves.at(-1)).toEqual({ day: day(29) });
  // 前に出していた日の中身を、別の日の物として見せない
  expect(text()).toContain('読み込み中');
  expect(text()).not.toContain('検索を速くする');
  await click('前の日');
  await click('次の日');
  expect(posted.at(-1)).toMatchObject({ from: day(29) });
  await click('次の日');
  expect(posted.at(-1)).toMatchObject({ from: day(30) });
  expect(saves.at(-1)).toEqual({});
});

it('読み直されたときは選んだ日へ戻り、今日を見ていれば、日が替わると次の日へ進む', async () => {
  await open({ day: day(28) });
  expect(posted).toEqual([{ type: 'show', from: day(28), to: day(29) }]);
  await click('今日');
  expect(posted.at(-1)).toMatchObject({ from: day(30) });
  await act(() => void vi.advanceTimersByTime(7 * 60 * MINUTE));
  expect(posted.at(-1)).toMatchObject({ from: day(31) });
});

it('0件・読めない会話・開いていないリポジトリ・読めない一覧を、分けて出す', async () => {
  await show({ folders: [], hidden: 2 });
  expect(text()).toContain('この日に動いた仕事は無い');
  expect(text()).toContain('2件ある');
  for (const hasConversations of [true, false]) {
    const broken = { ...base, folders: [], unreadable: 3, hasConversations };
    await receive({ type: 'timeline', timeline: broken });
    expect(text()).toContain('読めない会話が3件');
    expect(text()).not.toMatch(/仕事は無い|会話はまだ無い/);
  }
  await receive({ type: 'timeline', timeline: { ...base, folders: [], hasConversations: false } });
  await click('新しい会話を始める');
  expect(posted.at(-1)).toEqual({ type: 'newChat' });
  const none = { ...base, folders: [], hasConversations: false, hasFolder: false };
  await receive({ type: 'timeline', timeline: none });
  await click('フォルダーを開く');
  expect(posted.at(-1)).toEqual({ type: 'openFolder' });
  await receive({ type: 'failed', text: '壊れた' });
  expect(document.querySelector('[role=alert]')?.textContent).toContain('壊れた');
});

it('要対応があるときだけ、件数の付いたボタンから「いま」を開ける', async () => {
  await show();
  expect(text()).not.toContain('対応する');
  await receive({ type: 'timeline', timeline: { ...base, attention: 2 } });
  await click('対応する（2件）');
  expect(posted.at(-1)).toEqual({ type: 'openNow' });
});
