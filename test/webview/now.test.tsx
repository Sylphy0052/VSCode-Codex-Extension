// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AttentionRow, FromNow, NowCard, NowView, ToNow } from '../../src/shared/model';
import { App, type Saved } from '../../src/webview/now/App';

const row: AttentionRow = {
  key: 'a:1',
  conversationId: 'a',
  itemId: '1',
  kind: 'permission',
  title: '検索を速くする',
  request: 'Bash',
  folder: 'repo',
  cli: 'claude',
  since: new Date(Date.now() - 3 * 60_000).toISOString(),
  canClose: false,
};
const permission: NowCard = {
  row,
  branch: 'feat/search',
  asked: '検索を速くして',
  item: { id: '1', kind: 'permission', title: 'Bash', detail: 'npm test', state: 'waiting' },
};
const plan: NowCard = {
  row: { ...row, key: 'a:2', itemId: '2', kind: 'plan' },
  html: '<!doctype html><html lang="ja" data-theme="dark"><body>本文</body></html>',
  item: {
    ...{ id: '2', kind: 'plan', version: 2, title: '索引', summary: '', changed: 0 },
    state: 'waiting',
    delivery: 'none',
  },
};
const stopped: NowCard = {
  row: { ...row, key: 'a:stopped', kind: 'stopped', canClose: true },
  error: '落ちた',
  lastText: '途中まで',
};
const base: NowView = { at: 1, count: 2, hasFolder: true, hasConversations: true };

let posted: FromNow[];
let saved: Saved;
async function open(state: Saved = {}) {
  await act(() =>
    render(
      <App saved={state} post={(m) => void posted.push(m)} save={(s) => void (saved = s)} />,
      document.body,
    ),
  );
}
async function receive(data: ToNow) {
  await act(() => void window.dispatchEvent(new MessageEvent('message', { data })));
}
const show = (card: NowCard | undefined, change: Partial<NowView> = {}) =>
  receive({ type: 'now', view: { ...base, ...change, ...(card === undefined ? {} : { card }) } });
const text = () => document.body.textContent ?? '';
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.startsWith(label));
const click = (label: string) => act(() => button(label)?.click());
const area = () => document.querySelector('textarea');
async function write(value: string) {
  await act(() => {
    const box = area();
    if (box === null) throw new Error('書く欄が無い');
    box.value = value;
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** jsdomは大きさを測れないので、試験が決めた高さを返す。 */
let materialHeight: number;
let resized: (() => void)[];
const resize = (height: number) =>
  act(() => {
    materialHeight = height;
    for (const notify of resized) notify();
  });
class FakeResizeObserver {
  constructor(private readonly notify: () => void) {}
  observe() {
    resized.push(this.notify);
  }
  disconnect() {
    resized = resized.filter((notify) => notify !== this.notify);
  }
}
const labels = (selector: string) =>
  [...document.querySelectorAll(`${selector} button`)].map((b) => b.textContent);
const TALL = window.innerHeight * 3;

afterEach(() => void vi.restoreAllMocks());
/** jsdomに無い。 */
const scrollIntoView = vi.fn();
beforeEach(async () => {
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView;
  materialHeight = 0;
  resized = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const isMaterial = this.matches('.material');
    return new DOMRect(0, isMaterial ? -window.scrollY : 0, 0, isMaterial ? materialHeight : 0);
  });
  await act(() => render(null, document.body));
  posted = [];
  saved = {};
});

describe('「いま」の画面', () => {
  it('種類・待った時間・頼んだこと・送り先を文字で出し、許可を送る', async () => {
    await open();
    expect(text()).toBe('読み込み中');
    await show(permission);
    for (const part of [
      '操作の許可 · 3分',
      '1 / 2件目',
      '頼んだこと: 検索を速くして',
      'npm test',
      '送り先: repo｜feat/search｜Claude Code｜検索を速くする',
    ])
      expect(text()).toContain(part);
    await click('許可する');
    expect(posted.at(-1)).toEqual({
      ...{ type: 'answer', key: 'a:1', itemId: '1' },
      answer: { kind: 'permission', allow: true },
    });
    // 結果が届くまで、もう一度は押せない
    expect(button('許可する')?.disabled).toBe(true);
  });

  it('許可の要求のファイルの、変更前と後を開ける', async () => {
    await open();
    const files = [{ name: 'a.ts' }, { name: 'b.ts' }];
    const asked = {
      id: '1',
      kind: 'permission',
      title: 'Edit',
      detail: '',
      state: 'waiting',
    } as const;
    await show({ ...permission, item: { ...asked, files } });
    await click('変更前と後を見る: b.ts');
    expect(posted.at(-1)).toEqual({ type: 'openEdit', key: 'a:1', itemId: '1', index: 1 });
    // 見ただけでは答えたことにならない
    expect(button('許可する')?.disabled).toBe(false);
  });

  it('計画の本文を閉じ込めた枠に出し、差し戻しは指摘を書くまで押せない', async () => {
    await open();
    await show(plan);
    const frame = document.querySelector('iframe');
    expect(frame?.getAttribute('sandbox')).toBe('');
    expect(frame?.getAttribute('srcdoc')).toContain('本文');
    expect(button('差し戻す')?.disabled).toBe(true);
    await write('測る枚数を書いて');
    await click('差し戻す');
    expect(posted.at(-1)).toMatchObject({
      key: 'a:2',
      answer: { kind: 'plan', approve: false, comment: '測る枚数を書いて' },
    });
  });

  it('書きかけは1件ごとに残り、断られても消えず、届くと消える', async () => {
    await open({ drafts: { 'a:stopped': { text: '別の書きかけ' } } });
    await show(plan);
    expect(area()?.value).toBe('');
    await write('測る枚数を書いて');
    await click('差し戻す');
    await receive({ type: 'refused', text: '先に決まっていた' });
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('先に決まっていた');
    expect(area()?.value).toBe('測る枚数を書いて');
    expect(button('差し戻す')?.disabled).toBe(false);
    expect(saved).toMatchObject({ key: 'a:2', drafts: { 'a:2': { text: '測る枚数を書いて' } } });
    const reply = { isNo: true, text: '測る枚数を書いて' };
    await show({ ...plan, reply: { step: 'sent', ...reply } });
    await show({ ...plan, reply: { step: 'missed', reason: '受け付けなかった', ...reply } });
    await show(plan);
    expect(area()?.value).toBe('測る枚数を書いて');
    await show({ ...plan, reply: { step: 'delivered', ...reply } }, { arrived: ['a:2'] });
    expect(saved.drafts).toEqual({ 'a:stopped': { text: '別の書きかけ' } });
    await show(stopped);
    expect(area()?.value).toBe('別の書きかけ');
  });

  it.each([
    ['sent', false, ['送った'], '作業が再開した（まだ）'],
    ['delivered', false, ['送った', '届いた'], '作業が再開した（まだ）'],
    ['resumed', false, ['送った', '届いた', '作業が再開した'], ''],
    ['delivered', true, ['送った', '届いた', '許可しなかった'], 'この操作は実行していない'],
    ['missed', false, ['送った'], '届かなかった: 作業が終わった'],
    ['stopped', false, ['送った', '届いた'], '届いた後に、作業が止まった'],
  ] as const)('返事の経過を分けて出す（%s、断る: %s）', async (step, isNo, done, part) => {
    await open();
    const reply = {
      step,
      isNo,
      text: '',
      ...(step === 'missed' ? { reason: '作業が終わった' } : {}),
    };
    await show({ ...permission, reply }, { next: { key: 'b:1', title: '画面を直す' } });
    const on = [...document.querySelectorAll('.steps .on')].map((li) => li.textContent);
    expect(on).toEqual(done.map((name) => `✓ ${name}`));
    expect(text()).toContain(part);
    expect(button('許可する')).toBeUndefined();
    await click('次の1件へ: 画面を直す');
    expect(posted.at(-1)).toEqual({ type: 'show', key: 'b:1' });
  });

  it('断られた理由は、別の1件に替わっても、次に何かを押すまで残る', async () => {
    await open();
    await show(plan);
    await receive({ type: 'refused', text: '先に決まっていた' });
    await show(permission);
    expect(text()).toContain('先に決まっていた');
    await click('後にする');
    expect(text()).not.toContain('先に決まっていた');
  });

  it('許可を求める操作の名前が長ければ、切れた見出しとは別に全部を出す', async () => {
    await open();
    const title = `${'深い/'.repeat(80)}鍵.txt`;
    const item = { id: '1', kind: 'permission', title, detail: '', state: 'waiting' } as const;
    await show({ ...permission, row: { ...row, request: title.slice(0, 200) }, item });
    expect(document.querySelector('h1')?.textContent).toContain('…」を許可するか');
    expect(document.querySelector('section pre')?.textContent).toBe(title);
  });

  it('送り直しを頼めなかった理由と、何も返らなかったことを出す', async () => {
    await open();
    const reply = { isNo: false, text: '' };
    await show({ ...plan, reply: { step: 'unknown', reason: '送り直せなかった', ...reply } });
    expect(text()).toContain('送り直せなかった');
    expect(button('確かめて送り直す')).toBeDefined();
    await show({ ...stopped, reply: { step: 'silent', reason: '何も返らない', ...reply } });
    expect(text()).toContain('何も返らない。会話を開いて確かめるか、もう一度続ける');
    expect([...document.querySelectorAll('.steps .on')]).toHaveLength(1);
  });

  it('届いたか分からない返事は、送り直すかを選べる', async () => {
    await open();
    await show({ ...plan, reply: { step: 'unknown', isNo: false, text: '' } });
    await click('確かめて送り直す');
    expect(posted.at(-1)).toEqual({ type: 'redeliver', key: 'a:2', send: true });
    await click('届いたことにする');
    expect(posted.at(-1)).toEqual({ type: 'redeliver', key: 'a:2', send: false });
  });

  it('新しい版が届いたら、古い版の承認を無くして、新しい版へ移れる', async () => {
    await open();
    await show({ ...plan, gone: '新しい版が届いた', newer: { key: 'a:3' } });
    expect(button('承認して進める')).toBeUndefined();
    expect(document.querySelector('.gone')?.getAttribute('role')).toBe('alert');
    await click('新しい版を見る');
    expect(posted.at(-1)).toEqual({ type: 'show', key: 'a:3' });
  });

  it('止まった会話は、続けるか閉じるかを選べる', async () => {
    await open();
    await show(stopped);
    expect(text()).toContain('落ちた');
    expect(text()).toContain('途中まで');
    await write('テストから');
    await click('続ける');
    expect(posted.at(-1)).toEqual({ type: 'resume', key: 'a:stopped', text: 'テストから' });
    await show(stopped);
    await click('会話を閉じる');
    expect(posted.at(-1)).toEqual({ type: 'close', key: 'a:stopped' });
  });

  it('応答なしは中断でき、後回しはほかに1件以上あるときだけ押せる', async () => {
    await open();
    const stalled: NowCard = { row: { ...row, kind: 'stalled' } };
    await show(stalled, { count: 1 });
    expect(button('後にする')?.disabled).toBe(true);
    await click('中断する');
    expect(posted.at(-1)).toEqual({ type: 'interrupt', key: 'a:1' });
    await show(stalled);
    await click('後にする');
    expect(posted.at(-1)).toEqual({ type: 'later', key: 'a:1' });
  });

  it('押したボタンが消えたら、見出しへ焦点を移す', async () => {
    await open();
    await show(permission);
    button('許可する')?.focus();
    await show({ ...permission, reply: { step: 'sent', isNo: false, text: '' } });
    expect(document.activeElement?.tagName).toBe('H1');
  });

  it('0件・材料を読めない・一覧を読めないを、分けて出す', async () => {
    await open();
    await show(undefined, { count: 0 });
    expect(text()).toContain('返事を待つ物は無い');
    expect(button('新しい会話を始める')).toBeUndefined();
    await click('全体を見る');
    expect(posted.at(-1)).toEqual({ type: 'openTimeline' });
    await show(undefined, { count: 0, hasConversations: false });
    expect(button('全体を見る')).toBeUndefined();
    await click('新しい会話を始める');
    expect(posted.at(-1)).toEqual({ type: 'newChat' });
    await show(undefined, { count: 0, hasConversations: false, hasFolder: false });
    await click('フォルダーを開く');
    expect(posted.at(-1)).toEqual({ type: 'openFolder' });
    await show({ row, problem: '記録が壊れている' });
    expect(text()).toContain('答える材料を読めない: 記録が壊れている');
    await receive({ type: 'failed', text: 'EIO' });
    expect(text()).toBe('会話の一覧を読めない: EIO。5秒ごとに読み直す');
    await show(permission);
    expect(text()).toContain('npm test');
  });
});

it('計画には、承認の後の権限を出す', async () => {
  await open();
  await show({ ...plan, nextMode: 'edit' });
  expect(text()).toContain('承認の後の権限: 編集は任せる');
  await show(permission);
  expect(text()).not.toContain('承認の後の権限');
});

describe('許可の帯', () => {
  const ask = (change: object = {}): NowCard => ({
    ...permission,
    item: {
      ...{ id: '1', kind: 'permission', title: 'Bash', detail: 'a\nb\n\nc', state: 'waiting' },
      ...change,
    },
  });

  it('材料が収まれば、全部の返事と送り先を帯に並べる', async () => {
    await open();
    await show(ask({ isSpeaking: true }));
    expect(labels('.band')).toEqual(['許可する', 'この会話の間は許可する', '許可しない']);
    expect(document.querySelector('.band')?.textContent).toContain('送り先: repo');
    await click('この会話の間は許可する');
    expect(posted.at(-1)).toMatchObject({ answer: { allow: true, isForAll: true } });
  });

  it('材料が収まらなければ、許すボタンだけを材料の後へ移す', async () => {
    materialHeight = TALL;
    await open();
    await show(ask({ isSpeaking: true }));
    expect(labels('.tail')).toEqual(['許可する', 'この会話の間は許可する']);
    expect(labels('.band')).toEqual(['許可しない', '続きを見る']);
    await click('許可しない');
    expect(posted.at(-1)).toMatchObject({ answer: { kind: 'permission', allow: false } });
  });

  it('計画の承認を待つ間は、断る返事を先に目立たせ、収まらなくても注意を出す', async () => {
    await open();
    await show(ask({ isPlanning: true }));
    expect(labels('.band')).toEqual(['許可しない', '許可する']);
    expect(button('許可しない')?.className).toBe('primary');
    await resize(TALL);
    expect(labels('.tail')).toEqual(['許可する']);
    expect(labels('.band')).toEqual(['許可しない', '続きを見る']);
    expect(document.querySelector('.material')?.textContent).toContain('承認の前に動きます');
  });

  it('大きさが変わったら判定し直し、押そうとしていたボタンの焦点を保つ', async () => {
    await open();
    await show(ask());
    button('許可する')?.focus();
    await resize(TALL);
    expect(document.activeElement?.textContent).toBe('許可する');
    expect(document.activeElement?.closest('.tail')).not.toBeNull();
    await resize(0);
    expect(document.activeElement?.closest('.band')).not.toBeNull();
    await resize(TALL);
    // 無くなるボタンに焦点があれば、見出しへ移す
    button('続きを見る')?.focus();
    await resize(0);
    expect(document.activeElement?.tagName).toBe('H1');
  });

  it('「続きを見る」は、帯の分と重なりを除いた1画面ぶん進み、動きを減らす設定では滑らかにしない', async () => {
    const scrollBy = vi.spyOn(window, 'scrollBy').mockImplementation(() => undefined);
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    materialHeight = TALL;
    await open();
    await show(ask());
    await click('続きを見る');
    const [{ top = 0, behavior }] = scrollBy.mock.calls[0] as unknown as [ScrollToOptions];
    expect(behavior).toBe('smooth');
    expect(top).toBeGreaterThan(window.innerHeight / 2);
    expect(top).toBeLessThan(window.innerHeight);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    await click('続きを見る');
    expect(scrollBy.mock.calls[1]?.[0]).toMatchObject({ behavior: 'auto' });
  });

  it('2行以上なら行数を出し、コマンドには余計な字を足さない', async () => {
    await open();
    await show(ask());
    expect(text()).toContain('全4行');
    expect(document.querySelector('pre')?.textContent).toBe('a\nb\n\nc');
    await show(ask({ detail: 'npm test\n' }));
    expect(text()).not.toContain('全1行');
  });

  it('本体が続きを省いた内容を、全部とは言わない', async () => {
    materialHeight = TALL;
    await open();
    await show(ask({ detail: 'a\nb\n…（残り9文字を省いた）' }));
    expect(text()).toContain('初めの2行');
    expect(text()).not.toContain('全3行');
    expect(text()).not.toContain('ここまでが全部');
    expect(document.querySelector('.band')?.textContent).toContain('〜2行目を表示');
  });

  it('下まで送った後に大きさが変わっても、長い許可の「許可する」を帯へ戻さない', async () => {
    materialHeight = TALL;
    await open();
    await show(ask());
    vi.stubGlobal('scrollY', TALL - 1);
    await resize(TALL);
    expect(labels('.tail')).toEqual(['許可する']);
    vi.stubGlobal('scrollY', 0);
  });

  it('別の許可に替わったら、押そうとしていた「許可する」の焦点を引き継がない', async () => {
    await open();
    await show(ask());
    button('許可する')?.focus();
    expect(document.activeElement?.textContent).toBe('許可する');
    const other = ask({ id: '9', detail: 'rm -r old' });
    await show({ ...other, row: { ...row, key: 'b:9', itemId: '9' } });
    expect(text()).toContain('rm -r old');
    expect(document.activeElement?.tagName).not.toBe('BUTTON');
  });
});

describe('直前の説明', () => {
  const before = '|置き場|検索|\n|-|-|\n|ファイル|0.3秒|\n\n**比べた**';
  const question: NowCard = {
    row: { ...row, kind: 'question' },
    item: {
      ...{ id: '1', kind: 'question', state: 'waiting' },
      questions: [{ id: 'q', text: '色', options: [{ label: '赤' }], multiple: false }],
    },
  };

  it.each([
    ['許可', permission],
    ['質問', question],
  ])('%sに、表を表として出し、無ければ見出しも出さない', async (_, card) => {
    await open();
    await show({ ...card, before });
    expect(text()).toContain('AIが直前に書いた説明');
    expect([...document.querySelectorAll('td')].map((td) => td.textContent)).toEqual([
      ...['ファイル', '0.3秒'],
    ]);
    expect(document.querySelector('.before strong')?.textContent).toBe('比べた');
    await show(card);
    expect(text()).not.toContain('AIが直前に書いた説明');
  });

  it('リンク・HTML・外部の画像は、効かない文字として出す', async () => {
    await open();
    const parts = [
      '[資料](https://example.com/a)',
      'https://example.com/b',
      '<https://example.com/c>',
      '<button>許可する</button>',
    ];
    await show({ ...permission, before: [...parts, '![図](https://example.com/d)'].join('\n\n') });
    const box = document.querySelector('.before');
    for (const part of parts) expect(box?.textContent).toContain(part);
    expect(box?.textContent).toContain('［画像: 図］');
    expect(box?.querySelector('a, button, img')).toBeNull();
  });
});

describe('質問の帯', () => {
  const ask = (count: number): NowCard => ({
    row: { ...row, kind: 'question' },
    item: {
      ...{ id: '1', kind: 'question', state: 'waiting' },
      questions: Array.from({ length: count }, (_, at) => ({
        ...{ id: `q${at}`, text: `問${at}`, multiple: false },
        options: [{ label: `甲${at}` }, { label: `乙${at}` }],
      })),
    },
  });
  const band = () => document.querySelector('.band')?.textContent;

  it('1問なら、選ぶまで答えられず、選んだ答えを出して送る', async () => {
    await open();
    await show(ask(1));
    expect(band()).toContain('まだ選んでいない');
    expect(button('答える')?.disabled).toBe(true);
    await click('乙0');
    expect(band()).toContain('選んだ答え: 乙0');
    await click('答える');
    expect(posted.at(-1)).toMatchObject({ answer: { kind: 'question', answers: { q0: ['乙0'] } } });
  });

  it('残っている問を出し、押すとその問の最初の選択肢へ移る', async () => {
    await open();
    await show(ask(3));
    await click('甲1');
    expect(labels('.band')).toEqual(['答える', '1問目', '3問目']);
    await click('3問目');
    expect(document.activeElement?.textContent).toBe('甲2');
    expect(scrollIntoView.mock.contexts[0]).toBe(document.querySelectorAll('fieldset')[2]);
    await click('甲2');
    // 自分で書いた答えも、答えに数える
    await write('書いた答え');
    expect(band()).toContain('選んだ答え: 書いた答え、甲1、甲2');
    expect(button('答える')?.disabled).toBe(false);
  });
});

it('止まった会話と応答なしの返事と送り先は、帯に出す', async () => {
  await open();
  await show(stopped);
  expect(labels('.band')).toEqual(['続ける', '会話を閉じる']);
  expect(document.querySelector('.band')?.textContent).toContain('送り先: repo');
  expect(document.querySelector('.material')?.textContent).toContain('途中まで');
  await show({ row: { ...row, kind: 'stalled' } });
  expect(labels('.band')).toEqual(['中断する']);
  expect(document.querySelector('.band')?.textContent).toContain('待つときは「後にする」を押す');
  expect(document.querySelector('.band')?.textContent).toContain('送り先: repo');
});
