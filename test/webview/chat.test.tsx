// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatMeta,
  CliId,
  CliOption,
  FromChat,
  Item,
  Start,
  ToChat,
} from '../../src/shared/model';
import { App, type Saved } from '../../src/webview/chat/App';

const meta: ChatMeta = {
  title: '会話',
  cli: 'claude',
  mode: 'default',
  choice: {},
  status: 'idle',
  isRemote: false,
  folder: 'repo',
};
const start: Start = { mode: 'default', choice: {} };
const clis: CliOption[] = [
  { id: 'claude', name: 'Claude Code', start },
  { id: 'codex', name: 'Codex', blocked: 'まだ', start },
];

let posted: FromChat[];
/** モデルの候補を頼んだCLI。画面を開くと必ず頼むので、ほかの操作とは別に見る。 */
let listed: CliId[];
const post = (message: FromChat): void => {
  if (message.type === 'catalog') listed.push(message.cli);
  else posted.push(message);
};
let saved: Saved[];
async function show(items: Item[], change: Partial<ChatMeta> = {}, state: Saved = {}) {
  await act(() =>
    render(<App saved={state} post={post} save={(s) => void saved.push(s)} />, document.body),
  );
  await receive({ type: 'reset', meta: { ...meta, ...change }, items, clis: [...clis] });
}
async function receive(data: ToChat) {
  await act(() => void window.dispatchEvent(new MessageEvent('message', { data })));
}
const composer = () => document.querySelector<HTMLTextAreaElement>('.composer > textarea');
async function type(text: string, box = composer()) {
  if (box === null) throw new Error('入力欄が無い');
  await act(() => {
    box.value = text;
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function press(init: KeyboardEventInit) {
  await act(
    () => void composer()?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init })),
  );
}
async function click(label: string) {
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent === label);
  if (button === undefined) throw new Error(`ボタンが無い: ${label}`);
  await act(() => button.click());
}
const labels = () => [...document.querySelectorAll('button')].map((b) => b.textContent);

beforeEach(() => {
  render(null, document.body);
  [posted, listed] = [[], []];
  saved = [];
  window.scrollTo = vi.fn();
});

describe('入力欄', () => {
  it('Enterで送り、欄を空にする', async () => {
    await show([]);
    await type('検索を速くして');
    await press({ key: 'Enter' });
    expect(posted.at(-1)).toEqual({
      type: 'send',
      text: '検索を速くして',
      cli: 'claude',
      mode: 'default',
      choice: {},
    });
    expect(composer()?.value).toBe('');
  });

  it.each([
    ['変換の確定', { key: 'Enter', isComposing: true }],
    ['改行', { key: 'Enter', shiftKey: true }],
  ])('%sでは送らない', async (_name, init) => {
    await show([]);
    await type('けんさく');
    await press(init);
    expect(posted).toEqual([{ type: 'ready' }]);
  });

  it('作業中に送ると待ち行列に入ると分かり、今すぐ伝えることも、中断もできる', async () => {
    await show([], { conversationId: 'c', status: 'running' });
    expect(labels()).toContain('待ち行列に入れる');
    await type('次');
    await press({ key: 'Enter' });
    expect(posted.at(-1)).toMatchObject({ type: 'send', text: '次' });
    await type('急ぎ');
    await click('今すぐ伝える');
    expect(posted.at(-1)).toEqual({ type: 'tell', text: '急ぎ', mode: 'default' });
    expect(composer()?.value).toBe('');
    await click('中断する');
    expect(posted.at(-1)).toEqual({ type: 'interrupt' });
  });

  it('許可を待っている間は、待ち行列には入れられるが、今すぐは伝えられない', async () => {
    const asked: Item = {
      id: 'p',
      kind: 'permission',
      title: 'Bash',
      detail: 'ls',
      state: 'waiting',
    };
    await show([asked], { conversationId: 'c', status: 'waiting' });
    await type('次');
    await click('今すぐ伝える');
    expect(posted).toEqual([{ type: 'ready' }]);
    await click('待ち行列に入れる');
    expect(posted.at(-1)).toMatchObject({ type: 'send', text: '次' });
  });

  it('送れなかった文は、理由と一緒に手元へ戻る', async () => {
    await show([]);
    await type('やって');
    await press({ key: 'Enter' });
    await receive({ type: 'refused', text: '先にフォルダーを開く', draft: 'やって' });
    expect(composer()?.value).toBe('やって');
    expect(document.querySelector('[role=alert]')?.textContent).toBe('先にフォルダーを開く');
  });

  it('次の文を書き始めた後に戻ってきた文は、書きかけの前に足す', async () => {
    await show([]);
    await type('書きかけ');
    await receive({ type: 'refused', text: '作業中', draft: '送れなかった文' });
    expect(composer()?.value).toBe('送れなかった文\n書きかけ');
  });

  it('書きかけを残し、開き直すと戻る', async () => {
    await show([]);
    await type('書きかけ');
    expect(saved.at(-1)).toMatchObject({ draft: '書きかけ' });
    render(null, document.body);
    await show([], {}, saved.at(-1));
    expect(composer()?.value).toBe('書きかけ');
  });

  it('別のウィンドウが動かしている会話からも、送る・中断する・そのウィンドウを開くができる', async () => {
    await show([], { conversationId: 'c', isRemote: true });
    expect(document.body.textContent).toContain('別のウィンドウが動かしている');
    await type('続き');
    await press({ key: 'Enter' });
    expect(posted.at(-1)).toMatchObject({ type: 'send', text: '続き' });
    await click('そのウィンドウを開く');
    expect(posted.at(-1)).toEqual({ type: 'reveal' });
    await receive({
      type: 'patch',
      meta: { ...meta, isRemote: true, status: 'running' },
      items: [],
    });
    await click('中断する');
    expect(posted.at(-1)).toEqual({ type: 'interrupt' });
  });

  it('このウィンドウの会話には、別のウィンドウの案内を出さない', async () => {
    await show([], { conversationId: 'c' });
    expect(labels()).not.toContain('そのウィンドウを開く');
  });

  it('送り先を出す', async () => {
    await show([], { folder: 'repo-a', branch: 'main' });
    expect(document.querySelector('.dest')?.textContent).toBe(
      '送り先: repo-a › main › Claude Code',
    );
  });
});

describe('経過', () => {
  it('同じ項目は書き換え、新しい項目は後ろへ足す', async () => {
    await show([{ id: 'a', kind: 'text', text: '調べ', done: false }]);
    await receive({
      type: 'patch',
      meta,
      items: [
        { id: 'b', kind: 'text', text: '次', done: true },
        { id: 'a', kind: 'text', text: '調べます', done: true },
      ],
    });
    const texts = [...document.querySelectorAll('.markdown')].map((e) => e.textContent?.trim());
    expect(texts).toEqual(['調べます', '次']);
  });

  it.each([
    [{ delivery: 'sending' }, '送信中'],
    [{ delivery: 'sent' }, ''],
    [{}, ''],
    [{ delivery: 'lost', reason: '作業中' }, '届かなかった: 作業中'],
    [{ delivery: 'unknown' }, '届いたか確かめられない'],
  ] as const)('ほかのウィンドウから送った発言の届き具合を出す: %j', async (state, shown) => {
    await show([{ id: 'u', kind: 'user', text: '続き', ...state }]);
    expect(document.querySelector('.msg.me .result')?.textContent ?? '').toBe(shown);
    expect(labels().includes('確かめて送り直す')).toBe(shown.includes('確かめられない'));
  });

  it('届いたか分からない発言は、送り直すか、届いたことにするかを選べる', async () => {
    await show([{ id: 'u', kind: 'user', text: '続き', delivery: 'unknown' }]);
    await click('確かめて送り直す');
    await click('届いたことにする');
    expect(posted.slice(-2)).toEqual([
      { type: 'redeliver', itemId: 'u', send: true },
      { type: 'redeliver', itemId: 'u', send: false },
    ]);
  });

  it('AIの文のHTMLは文字として出し、リンクはVS Codeに渡す', async () => {
    const text = '<img src=x onerror=alert(1)> [場所](src/a.ts:3) ![図](https://example.com/a.png)';
    await show([{ id: 'a', kind: 'text', text, done: true }]);
    expect(document.querySelector('img')).toBeNull();
    // VS Codeの画面の側も、windowまで伝わったリンクのクリックを開く
    const leaked = vi.fn();
    window.addEventListener('click', leaked);
    await act(() => document.querySelector<HTMLAnchorElement>('.markdown a')?.click());
    window.removeEventListener('click', leaked);
    expect(posted.at(-1)).toEqual({ type: 'openLink', href: 'src/a.ts:3' });
    expect(leaked).not.toHaveBeenCalled();
  });

  it.each([
    ['許可する', true],
    ['許可しない', false],
  ])('「%s」を押すと、その要求への返事になる', async (label, allow) => {
    await show(
      [{ id: 'p', kind: 'permission', title: 'Bash', detail: 'npm test', state: 'waiting' }],
      { status: 'waiting' },
    );
    await click(label);
    expect(posted.at(-1)).toEqual({
      type: 'answer',
      itemId: 'p',
      answer: { kind: 'permission', allow },
    });
  });

  it.each([
    [
      { reason: '変数が空かもしれない', reasonType: 'safetyCheck' },
      '安全確認。変数が空かもしれない',
    ],
    [{ reasonType: 'workingDir' }, '作業場所の外'],
    [{ reason: '通信する', reasonType: 'other' }, '通信する'],
    [{ reasonType: 'constructor' }, 'constructor'],
  ])('CLIが付けた確認の理由を見せる %j', async (more, text) => {
    const item = {
      id: 'p',
      kind: 'permission',
      title: 'Bash',
      detail: 'x',
      state: 'waiting',
    } as const;
    await show([{ ...item, ...more }], { status: 'waiting' });
    expect(document.querySelector('.reason')?.textContent).toBe(`確認の理由: ${text}`);
  });

  it('理由も、意味のある種類も無ければ、理由の欄を出さない', async () => {
    const item = { kind: 'permission', title: 'Bash', detail: 'x', state: 'waiting' } as const;
    await show(
      [
        { ...item, id: 'p' },
        { ...item, id: 'q', reasonType: 'other' },
      ],
      { status: 'waiting' },
    );
    expect(document.querySelector('.reason')).toBeNull();
  });

  it('答えた要求にはボタンを出さず、断った操作は実行していないと示す', async () => {
    await show([{ id: 'p', kind: 'permission', title: 'Bash', detail: 'x', state: 'denied' }]);
    expect(labels()).not.toContain('許可する');
    expect(document.querySelector('.result')?.textContent).toMatch(/実行していない/);
  });

  it('質問は、全部に答えるまで送れない', async () => {
    const questions = [
      { id: 'q1', text: '色', options: [{ label: '赤' }, { label: '青' }], multiple: false },
      { id: 'q2', text: '形', options: [], multiple: false },
    ];
    await show([{ id: 'q', kind: 'question', questions, state: 'waiting' }], { status: 'waiting' });
    await click('赤');
    await click('青');
    await click('答える');
    expect(posted).toEqual([{ type: 'ready' }]);
    const other = document.querySelectorAll<HTMLTextAreaElement>('fieldset textarea')[1];
    await act(() => {
      if (other === undefined) return;
      other.value = '丸';
      other.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('答える');
    expect(posted.at(-1)).toMatchObject({ answer: { answers: { q1: ['青'], q2: ['丸'] } } });
  });

  it('1つだけ選ぶ質問は、後から書いた答えと選んだ答えのどちらか1つを送り、書きかけも残す', async () => {
    const questions = [{ id: 'q1', text: '色', options: [{ label: '赤' }], multiple: false }];
    const item: Item = { id: 'q', kind: 'question', questions, state: 'waiting' };
    await show([item], { status: 'waiting' });
    await click('赤');
    const other = document.querySelector<HTMLTextAreaElement>('fieldset textarea');
    await act(() => {
      if (other === null) return;
      other.value = '紫';
      other.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const kept = saved.at(-1);
    render(null, document.body);
    await show([item], { status: 'waiting' }, kept);
    await click('答える');
    expect(posted.at(-1)).toMatchObject({ answer: { answers: { q1: ['紫'] } } });
  });

  it('計画の返事待ちでは、書いた文が指摘になると分かる', async () => {
    const plan: Item = {
      id: 'x',
      kind: 'plan',
      version: 2,
      title: '検索',
      summary: '索引',
      changed: 3,
      state: 'waiting',
      delivery: 'none',
    };
    await show([plan], { status: 'waiting' });
    expect(labels()).toContain('指摘を送る');
    await click('計画を開く');
    expect(posted.at(-1)).toEqual({ type: 'openPlan', version: 2 });
  });
});

it('モデルと権限は、CLIが返した値だけを出す', async () => {
  await show([{ id: 'u', kind: 'user', text: '前の依頼' }]);
  expect(document.body.textContent).toContain('次に送ったときにCLIへ確かめて出す');
  const profile = { model: 'opus', permission: 'default' };
  await receive({ type: 'patch', meta: { ...meta, profile }, items: [] });
  expect(document.body.textContent).toContain('CLIが返した設定: モデル opus · 権限 default');
});

describe('待ち行列', () => {
  const entries = [
    { id: 'a', text: '先の指示', mode: 'default' },
    { id: 'b', text: '後の指示', mode: 'plan', isMasked: true },
  ] as const;
  const rows = () => [...document.querySelectorAll('.queue li')];
  const clickIn = async (at: number, name: string) => {
    const button = [...(rows()[at]?.querySelectorAll('button') ?? [])].find(
      (b) => (b.getAttribute('aria-label') ?? b.textContent) === name,
    );
    if (button === undefined) throw new Error(`ボタンが無い: ${name}`);
    await act(() => button.click());
  };
  const editBox = () => document.querySelector<HTMLTextAreaElement>('.queue textarea');
  const ops = () => posted.flatMap((m) => (m.type === 'queue' ? [m.op] : []));
  const open = (change: Partial<ChatMeta> = {}, state?: Saved) =>
    show(
      [],
      { conversationId: 'c', status: 'running', queue: { entries: [...entries] }, ...change },
      state,
    );

  it('待っている指示を順に出し、並べ替え・消す・今すぐ伝えるを頼める', async () => {
    await open();
    expect(document.querySelector('.queue')?.textContent).toContain('待ち行列 2件');
    expect(rows().map((r) => r.querySelector('.queued')?.textContent)).toEqual([
      '先の指示',
      '先に計画を出す後の指示',
    ]);
    expect(rows()[1]?.textContent).toContain('伏せた文のまま送る');
    await clickIn(0, '上へ動かす');
    await clickIn(1, '下へ動かす');
    expect(ops()).toEqual([]);
    await clickIn(1, '上へ動かす');
    await clickIn(0, '消す');
    await clickIn(1, '今すぐ伝える');
    expect(ops()).toEqual([
      { op: 'up', id: 'b' },
      { op: 'remove', id: 'a' },
      { op: 'tell', id: 'b' },
    ]);
  });

  it('直し始めたと知らせ、保存した文を送る。やめると元のまま続ける', async () => {
    await open();
    await clickIn(0, '直す');
    await type('直した指示', editBox());
    await click('保存する');
    await clickIn(1, '直す');
    await click('やめる');
    expect(ops()).toEqual([
      { op: 'edit', id: 'a' },
      { op: 'save', id: 'a', text: '直した指示' },
      { op: 'edit', id: 'b' },
      { op: 'cancel' },
    ]);
  });

  it('直している途中の文を残し、開き直すと直す欄ごと戻る', async () => {
    await open();
    await clickIn(0, '直す');
    await type('途中まで直した', editBox());
    const state = saved.at(-1);
    render(null, document.body);
    await open({ queue: { entries: [...entries], held: 'editing' } }, state);
    expect(editBox()?.value).toBe('途中まで直した');
    expect(labels()).not.toContain('続けて送る');
  });

  it('直す欄がこの画面に無ければ、そう示して続けられるようにする', async () => {
    await open({ queue: { entries: [...entries], held: 'editing' } });
    expect(document.querySelector('.queue')?.textContent).toContain('ほかの画面で直しているか');
    await click('続けて送る');
    expect(ops()).toEqual([{ op: 'resume' }]);
  });

  it('直している間に先に送られたら、書いた文を下の入力欄に移して知らせる', async () => {
    await open();
    await clickIn(0, '直す');
    await type('途中まで直した', editBox());
    await open({ queue: { entries: [entries[1]] } });
    expect(rows()).toHaveLength(1);
    expect(composer()?.value).toBe('途中まで直した');
    expect(document.querySelector('[role=alert]')?.textContent).toContain('入力欄に移した');
  });

  it('止めている理由を出し、続けて送るを頼める', async () => {
    await open({ status: 'idle', queue: { entries: [...entries], held: 'interrupted' } });
    expect(document.querySelector('.queue')?.textContent).toContain('中断したので');
    await clickIn(0, '今すぐ伝える');
    await click('続けて送る');
    expect(ops()).toEqual([{ op: 'resume' }]);
  });

  it('待ち行列に移した発言は、会話に二重に出さない', async () => {
    await show([{ id: 'u', kind: 'user', text: '後の指示', delivery: 'queued' }]);
    expect(document.querySelector('.talk')?.textContent).toBe('');
  });
});
