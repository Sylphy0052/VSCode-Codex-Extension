// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AffectedChat, CliView, FromClis, ToClis } from '../../src/shared/model';
import type { UsageTable, UsageTables } from '../../src/shared/spent';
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
beforeEach(async () => {
  await act(() => render(null, document.body));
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

describe('使用量の表', () => {
  const tokens = (input: number, output = 1) => ({
    ...{ input, cacheRead: 4_500_000, cacheWrite: 999, output },
  });
  const empty: UsageTables = { today: {}, week: {}, month: {} };
  const codex = { cli: 'codex', isReading: true } as const;
  const none = { today: 0, week: 0, month: 0 };
  const use = (usage: { tables: UsageTables; broken?: typeof none } | { problem: string }) =>
    send({ type: 'usage', usage: 'tables' in usage ? { broken: none, ...usage } : usage });
  const cells = (name: string): string[][] =>
    [...document.querySelectorAll(`[aria-label="${name}"] tr`)].map((row) =>
      [...row.children].map((cell) => cell.textContent ?? ''),
    );

  it('初めは7日の表を出し、期間を全部のCLIで一緒に切り替える', async () => {
    await show(view(), codex);
    expect(text()).not.toContain('この期間の記録は無い');
    const rows = (model: string) => ({ rows: [{ model, ...tokens(12_345) }] });
    await use({
      tables: {
        today: { claude: rows('今日の分') },
        week: { claude: rows('7日の分'), codex: rows('7日の分') },
        month: { codex: rows('30日の分') },
      },
    });
    const pressed = () => document.querySelector('[aria-pressed=true]')?.textContent;
    expect(pressed()).toBe('7日');
    expect([cells('Claude Code')[1]?.[0], cells('Codex')[1]?.[0]]).toEqual(['7日の分', '7日の分']);
    await click('今日');
    expect(pressed()).toBe('今日');
    expect(cells('Claude Code')[1]?.[0]).toBe('今日の分');
    expect(document.querySelector('[aria-label="Codex"]')?.textContent).toContain(
      'この期間の記録は無い',
    );
    await click('30日');
    expect(cells('Codex')[1]?.[0]).toBe('30日の分');
    expect(text().split('定額のプランの請求とは違う')).toHaveLength(2);
  });

  it('金額の列は、知らせるCLIにだけ出す。分からない名前と金額は「不明」にする', async () => {
    await show(view(), codex);
    const claude = [
      { model: 'opus', ...tokens(12_345, 999_950), costUsd: 1.234 },
      { model: '', ...tokens(0, 999_949), costUsd: 0.001 },
      { model: 'b', ...tokens(1_000) },
    ];
    await use({
      tables: {
        ...empty,
        week: { claude: { rows: claude }, codex: { rows: [{ model: 'g', ...tokens(1) }] } },
      },
    });
    const head = ['モデル', '入力', 'キャッシュ読み', 'キャッシュ書き', '出力'];
    expect(cells('Claude Code')).toEqual([
      [...head, '金額'],
      ['opus', '12.3K', '4.5M', '999', '1.0M', '$1.23'],
      ['不明', '0', '4.5M', '999', '999.9K', '$0.01未満'],
      ['b', '1.0K', '4.5M', '999', '1', '不明'],
    ]);
    expect(cells('Codex')).toEqual([head, ['g', '1', '4.5M', '999', '1']]);
  });

  it('一部の応答の金額が分からなければ、全額のように見せない', async () => {
    await show(view());
    const row = { model: 'opus', ...tokens(1), costUsd: 1.234 };
    await use({ tables: { ...empty, week: { claude: { rows: [row] } } } });
    expect(text()).not.toContain('不明');
    const rows = [{ ...row, isCostPartial: true as const }];
    await use({ tables: { ...empty, week: { claude: { rows } } } });
    expect(cells('Claude Code')[1]?.at(-1)).toBe('$1.23 + 不明');
    expect(text()).toContain('一部の応答の金額が分からない');
  });

  it('読めない行の数を、選んだ期間の分だけ出す', async () => {
    await show(view());
    await use({ tables: empty, broken: { today: 0, week: 2, month: 5 } });
    expect(text()).toContain('読めない記録が2行');
    await click('30日');
    expect(text()).toContain('読めない記録が5行');
    await click('今日');
    expect(text()).not.toContain('読めない記録');
  });

  it('裏で頼んだ分を目的で分け、量が分からない物は、0と見せずに種類ごとの数を出す', async () => {
    await show(codex);
    const week = (table: UsageTable) => use({ tables: { ...empty, week: { codex: table } } });
    await week({ rows: [{ model: 'g', ...tokens(1) }], asked: tokens(1_500), drawn: tokens(7) });
    expect(text()).toContain('うち、題と引き継ぎの判定: 入力1.5K、');
    expect(text()).toContain('うち、画像の生成: 入力7、');
    expect(text()).not.toContain('量が分からない');
    await week({ rows: [], unknown: { answers: 2, asked: 0, drawn: 1 } });
    expect(text()).toContain('量が分からない物がある: 応答2件、画像の生成1件');
    await week({ rows: [], unknown: { answers: 0, asked: 3, drawn: 0 } });
    expect(text()).toContain('量が分からない物がある: 題と引き継ぎの判定3件');
    expect(document.querySelector('table')).toBeNull();
    expect(text()).not.toContain('この期間の記録は無い');
  });

  it('読めなければ理由を出し、記録が無いとは見せない。ログアウトの確認は消さない', async () => {
    await show(view());
    await send({ type: 'confirm', cli: 'claude', chats, isChanged: false, unreadable: 0 });
    await use({ problem: 'EACCES' });
    expect(document.querySelector('[role=alert]')?.textContent).toContain('読めない: EACCES');
    expect(text()).not.toContain('この期間の記録は無い');
    expect(document.querySelector('[role=alertdialog]')).not.toBeNull();
  });
});
