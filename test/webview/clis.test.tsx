// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeEach, expect, it } from 'vitest';
import type { AffectedChat, CliView, FromClis, ToClis } from '../../src/shared/model';
import { App } from '../../src/webview/clis/App';

let posted: FromClis[];
const send = (data: ToClis) =>
  act(() => void window.dispatchEvent(new MessageEvent('message', { data })));
async function show(...clis: CliView[]) {
  await act(() => render(<App post={(m) => void posted.push(m)} />, document.body));
  await send({ type: 'clis', clis });
}
const text = () => document.body.textContent ?? '';
const button = (name: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll('button')].find((each) => each.textContent === name);
const click = (name: string) => act(() => button(name)?.click());
beforeEach(() => {
  render(null, document.body);
  posted = [];
});

const info = { cli: 'claude', path: '/bin/claude', version: '1.2.3', problems: [], limits: [] };
const view = (more: object = {}): CliView =>
  ({ cli: 'claude', isReading: false, info: { ...info, login: 'in', ...more } }) as CliView;
const chats = [
  { id: 'a', title: '検索を直す', folder: 'repo', state: 'running' as const },
  { id: 'b', title: '索引を作る', folder: 'web', state: 'waiting' as const },
];

it('版・場所・ログイン・できない操作と代わりの方法を出す', async () => {
  await show(
    view({ loginBy: 'claude.ai', limits: [{ what: 'できない事', instead: '代わりの事' }] }),
  );
  for (const part of [
    '1.2.3',
    '/bin/claude',
    'ログイン済み（claude.ai）',
    'できない事',
    '代わりの事',
  ])
    expect(text()).toContain(part);
  expect(button('ログイン')).toBeUndefined();
  await click('確かめ直す');
  await click('起動パスを変える');
  expect(posted.slice(1)).toEqual([{ type: 'refresh' }, { type: 'openSetting', cli: 'claude' }]);
});

it('ログインの状態で、押せる操作を変える。分からなければ両方を出す', async () => {
  await show(view({ login: 'out' }));
  expect(button('ログアウト')).toBeUndefined();
  await click('ログイン');
  expect(posted.at(-1)).toEqual({ type: 'login', cli: 'claude' });
  await show(view({ login: 'unknown', problems: ['確かめられない'] }));
  expect(button('ログイン')).toBeDefined();
  expect(button('ログアウト')).toBeDefined();
  expect(document.querySelector('[role=alert]')?.textContent).toBe('確かめられない');
});

it('見つからないCLIは「使えない」と出し、ログインの操作を出さない', async () => {
  await show(view({ path: undefined, login: undefined, version: undefined, problems: ['無い'] }));
  expect(text()).toContain('使えない');
  expect(button('ログイン')).toBeUndefined();
  expect(button('ログアウト')).toBeUndefined();
  expect(button('起動パスを変える')).toBeDefined();
});

it('読み込み中と、読み直しの間を分けて出す', async () => {
  await act(() => render(<App post={(m) => void posted.push(m)} />, document.body));
  expect(text()).toBe('読み込み中');
  await send({ type: 'clis', clis: [{ cli: 'codex', isReading: true }] });
  expect(text()).toContain('確かめている');
  await send({ type: 'clis', clis: [{ ...view(), isReading: true }] });
  expect(text()).toContain('1.2.3');
  expect(text()).toContain('確かめ直している');
  expect(button('確かめている')?.disabled).toBe(true);
});

it('ログアウトは、止まる会話を見せて確かめる。初めの選択は「やめる」', async () => {
  await show(view());
  await click('ログアウト');
  expect(posted.at(-1)).toEqual({ type: 'askLogout', cli: 'claude' });
  await send({ type: 'confirm', cli: 'claude', chats, isChanged: false, unreadable: 0 });
  expect(text()).toContain('ログアウトすると、これらは止まります');
  for (const part of ['検索を直す', '作業中｜repo', '索引を作る', '返事待ち｜web'])
    expect(text()).toContain(part);
  expect(document.activeElement?.textContent).toBe('やめる');
  await click('やめる');
  expect(document.querySelector('[role=alertdialog]')).toBeNull();
  expect(posted.at(-1)).toEqual({ type: 'askLogout', cli: 'claude' });
  await send({ type: 'confirm', cli: 'claude', chats, isChanged: false, unreadable: 0 });
  await click('ログアウトする');
  expect(posted.at(-1)).toEqual({
    ...{ type: 'logout', cli: 'claude', seen: ['a', 'b'], unreadable: 0 },
  });
  expect(document.querySelector('[role="status"]')?.textContent).toContain('会話を止めている');
  await send({ type: 'failed', text: '応じない' });
  expect(document.querySelector('[role="status"]')).toBeNull();
  expect(document.querySelector('[role=alertdialog]')).toBeNull();
});

it('止まる会話が増えたら知らせ、初めの選択を「やめる」へ戻す。0件なら無いと出す', async () => {
  await show(view());
  await send({ type: 'confirm', cli: 'claude', chats: [], isChanged: false, unreadable: 0 });
  expect(text()).toContain('動いている会話と、返事待ちの会話は無い');
  await act(() => button('ログアウトする')?.focus());
  await send({ type: 'confirm', cli: 'claude', chats, isChanged: true, unreadable: 0 });
  expect(text()).toContain('止まる会話か、読めない会話が増えた');
  expect(document.activeElement?.textContent).toBe('やめる');
  await act(
    () =>
      void document
        .querySelector('[role=alertdialog]')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  );
  expect(document.querySelector('[role=alertdialog]')).toBeNull();
});

it('会話を確かめられなければ、確認を閉じて理由を出す', async () => {
  await show(view());
  await send({ type: 'confirm', cli: 'claude', chats, isChanged: false, unreadable: 0 });
  await send({ type: 'failed', text: '読めない' });
  expect(document.querySelector('[role=alertdialog]')).toBeNull();
  expect(document.querySelector('[role=alert]')?.textContent).toContain('読めない');
});

it('裏の作業と、記録を読めない会話も知らせる。読めない会話があるときは、無いと言い切らない', async () => {
  await show(view());
  const chat = { title: '題', folder: 'repo' };
  const chats: AffectedChat[] = [
    { ...chat, id: 'a', state: 'background' },
    { ...chat, id: 'b', state: 'unsure' },
  ];
  await send({ type: 'confirm', cli: 'claude', chats, isChanged: false, unreadable: 0 });
  expect(text()).toContain('裏の作業中｜repo');
  expect(text()).toContain('裏の作業が残っているかを確かめられない｜repo');
  expect(text()).not.toContain('読めない会話');
  await send({ type: 'confirm', cli: 'claude', chats: [], isChanged: false, unreadable: 2 });
  expect(text()).toContain('記録を読めない会話が2件ある');
  expect(text()).toContain('ほかには、動いている会話と、返事待ちの会話は無い');
});
