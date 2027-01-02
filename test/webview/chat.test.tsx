// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type {
  ChangedFile,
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
/** 利用枠の頼み。画面を開くと必ず頼む。 */
let asked: FromChat[];
/** 書きかけの文があるかの知らせ。画面を開くと必ず届く。 */
let drafting: boolean[];
const post = (message: FromChat): void => {
  if (message.type === 'catalog') listed.push(message.cli);
  else if (message.type === 'usage') asked.push(message);
  else if (message.type === 'drafting') drafting.push(message.isDrafting);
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
const composer = () => document.querySelector<HTMLTextAreaElement>('.compose textarea');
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

beforeEach(async () => {
  await act(() => render(null, document.body));
  [posted, listed, asked, drafting] = [[], [], [], []];
  saved = [];
  window.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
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
    await act(() => render(null, document.body));
    await show([], {}, saved.at(-1));
    expect(composer()?.value).toBe('書きかけ');
  });

  it('書きかけの文があるかを、変わった時と、書きかけのまま開き直した時に知らせる', async () => {
    await show([]);
    await type('あ');
    await type('あい');
    await type(' ');
    expect(drafting).toEqual([false, true, false]);
    await act(() => render(null, document.body));
    drafting = [];
    await show([], {}, { draft: '途中' });
    await press({ key: 'Enter' });
    expect(drafting).toEqual([true, false]);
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

  describe('応答に出た資料', () => {
    const long = `/mnt/c/reports/${'長いフォルダー/'.repeat(20)}report.html`;
    const text = `\`${long}\` と \`C:\\out\\b.html\` に書いた`;
    const items: Item[] = [{ id: 'a', kind: 'text', text, done: true }];
    const button = (name: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('.documents button')].find(
        (each) => each.getAttribute('aria-label') === name,
      );
    const open = async (canBrowse: boolean) => {
      await show(items);
      await receive({ type: 'reset', meta, items, clis, canBrowse });
    };

    it('場所を省かずに出し、3つのボタンは、書いてあるままの場所を渡す', async () => {
      await open(true);
      const places = [...document.querySelectorAll('.documents .place')];
      expect(places.map((each) => each.textContent)).toEqual([long, 'C:\\out\\b.html']);
      expect(posted.filter(({ type: kind }) => kind !== 'ready')).toEqual([]);
      for (const label of ['資料を開く', 'ブラウザーで開く', 'パスをコピー']) {
        await act(() => button(`${label}: b.html`)?.click());
      }
      const href = 'C:\\out\\b.html';
      expect(posted.slice(-3)).toEqual([
        { type: 'openLink', href },
        { type: 'browse', href },
        { type: 'copyPlace', href },
      ]);
      expect(button('資料を開く: report.html')).toBeDefined();
      expect(button('ブラウザーで開く: b.html')?.title).toMatch(/スクリプトと通信が動く/);
    });

    it('起動を待つ間だけ、その資料のボタンを押せなくする', async () => {
      await open(true);
      await receive({ type: 'browsing', hrefs: ['C:\\out\\b.html'] });
      expect(button('ブラウザーで開く: b.html')?.disabled).toBe(true);
      expect(button('ブラウザーで開く: report.html')?.disabled).toBe(false);
      // 設定が変わると、全体が届き直す
      await receive({ type: 'reset', meta, items, clis, canBrowse: true });
      expect(button('ブラウザーで開く: b.html')?.disabled).toBe(true);
      await receive({ type: 'browsing', hrefs: [] });
      expect(button('ブラウザーで開く: b.html')?.disabled).toBe(false);
    });

    it('手元のブラウザーを起動できない環境では、そのボタンだけを出さない', async () => {
      await open(false);
      expect(button('ブラウザーで開く: b.html')).toBeUndefined();
      expect(button('資料を開く: b.html')).toBeDefined();
      expect(button('パスをコピー: b.html')).toBeDefined();
    });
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

  it('別の会話への送信だけは、この会話の間は聞かずに許すことも選べる', async () => {
    const item = { id: 'p', kind: 'permission', title: '送る', detail: 'x' } as const;
    const label = 'この会話の間は許可する';
    await show([{ ...item, state: 'waiting' }], { status: 'waiting' });
    expect(labels()).not.toContain(label);
    await show([{ ...item, isSpeaking: true, state: 'allowed' }]);
    expect(labels()).not.toContain(label);
    await show([{ ...item, isSpeaking: true, state: 'waiting' }], { status: 'waiting' });
    await click('許可する');
    await click(label);
    expect(posted.flatMap((m) => (m.type === 'answer' ? [m.answer] : []))).toEqual([
      { kind: 'permission', allow: true },
      { kind: 'permission', allow: true, isForAll: true },
    ]);
  });

  it('別の会話から届いた文は、利用者の発言と分けて、送り手を出す', async () => {
    const from = { id: 'other', title: '調べ物', cli: 'codex' } as const;
    await show([
      { id: 'u', kind: 'user', text: '利用者の文' },
      { id: 'v', kind: 'user', text: '届いた文', from },
    ]);
    expect(document.querySelectorAll('.msg.me')).toHaveLength(1);
    expect(document.querySelector('.msg.me')?.textContent).toBe('利用者の文');
    expect(document.querySelector('.msg.peer')?.textContent).toBe(
      '別の会話「調べ物」（Codex）のAIから届いた文届いた文',
    );
  });

  it.each([
    ['accepted', '相手の会話が作業中', '受け付けた。まだ届いていない: 相手の会話が作業中', null],
    ['sending', undefined, '送っている', null],
    ['sent', undefined, '届いた', null],
    ['unknown', '相手が閉じた', '届いたか確かめられない: 相手が閉じた', null],
    ['lost', '相手が断った', '届かなかった: 相手が断った', 'alert'],
  ] as const)(
    '別の会話へ送った文に、宛先と届き具合を出す %s',
    async (delivery, reason, said, role) => {
      const to = { id: 'other', title: '調べ物', cli: 'antigravity' } as const;
      const letter = {
        id: 'l',
        kind: 'letter',
        to,
        text: '頼む',
        at: '2026-12-30T00:00:00Z',
      } as const;
      await show([{ ...letter, delivery, ...(reason === undefined ? {} : { reason }) }]);
      const shown = document.querySelector('.msg.peer');
      expect(shown?.textContent).toContain('別の会話「調べ物」（Antigravity）へAIが送った文');
      expect(shown?.querySelector('.said')?.textContent).toBe('頼む');
      expect(shown?.querySelector('.result')?.textContent).toBe(said);
      expect(shown?.querySelector('.result')?.getAttribute('role')).toBe(role);
    },
  );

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
    await act(() => render(null, document.body));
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

  it('付けた画像は、ファイルの名前ではなく番号で出す', async () => {
    const text = '見て ［画像 0123456789ab.png］';
    await open({ queue: { entries: [{ id: 'a', text, mode: 'default' }] } });
    expect(rows()[0]?.querySelector('.queued')?.textContent).toBe('見て ［画像 1］');
  });

  it('前の会話から引き継いだ内容は、たたんで出し、消すことも直すこともできない', async () => {
    const opening = { id: 'o', text: '長い記録', mode: 'edit', isOpening: true } as const;
    await open({ status: 'idle', queue: { entries: [opening], held: 'reopened' } });
    expect(rows()[0]?.querySelector('details')?.hasAttribute('open')).toBe(false);
    expect(rows()[0]?.textContent).toContain('長い記録');
    expect(rows()[0]?.querySelectorAll('button')).toHaveLength(0);
    expect(document.querySelector('.queue')?.textContent).toContain('続きをまだ始めていない');
  });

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

  it('別の会話から届いた文は、送り手を出し、直させない。消すことはできる', async () => {
    const from = { id: 'other', title: '調べ物', cli: 'codex' } as const;
    const entry = { id: 'a', text: '届いた文', mode: 'plan', from } as const;
    await open({ queue: { entries: [entry, { id: 'b', text: '自分の文', mode: 'plan' }] } });
    expect(rows()[0]?.querySelector('.queued')?.textContent).toBe(
      '別の会話「調べ物」（Codex）から届いた文',
    );
    const names = (at: number) =>
      [...(rows()[at]?.querySelectorAll('button') ?? [])].map((b) => b.textContent);
    expect(names(0)).not.toContain('直す');
    expect(names(1)).toContain('直す');
    await clickIn(0, '消す');
    expect(ops()).toEqual([{ op: 'remove', id: 'a' }]);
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
      { op: 'cancel', id: 'b' },
    ]);
  });

  it('直している途中の文を残し、開き直すと直す欄ごと戻る', async () => {
    await open();
    await clickIn(0, '直す');
    await type('途中まで直した', editBox());
    const state = saved.at(-1);
    await act(() => render(null, document.body));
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

  it.each([
    ['reopened', '開き直したので'],
    ['left', '直し終えていない指示がある'],
    ['editing', 'ほかの画面で直しているか'],
  ] as const)('止めている理由が%sなら「%s」と出す', async (held, reason) => {
    await open({ status: 'idle', queue: { entries: [...entries], held } });
    expect(document.querySelector('.queue')?.textContent).toContain(reason);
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

describe('権限・モデル・深さ', () => {
  const catalog = {
    models: [
      { id: 'opus', name: 'Opus', efforts: ['low', 'high'] },
      { id: 'haiku', name: 'Haiku', efforts: ['low'] },
      { id: 'plain', name: 'Plain', efforts: [] },
    ],
    unset: { name: 'Opus', efforts: ['low', 'high'] },
  };
  const box = (label: string) => {
    const found = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
    if (found === null) throw new Error(`欄が無い: ${label}`);
    return found;
  };
  const values = (label: string) => [...box(label).options].map((o) => o.value);
  const text = () => document.body.textContent ?? '';
  async function pick(label: string, value: string) {
    await act(() => {
      box(label).value = value;
      box(label).dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  const load = () => receive({ type: 'catalog', cli: 'claude', catalog });

  it('候補を頼み、届くまではモデルと深さを選ばせない', async () => {
    await show([]);
    expect(listed).toEqual(['claude']);
    expect([box('モデル').disabled, box('考える深さ').disabled]).toEqual([true, true]);
    expect(text()).toContain('モデルの候補を読んでいる');
    await load();
    expect(values('モデル')).toEqual(['', 'opus', 'haiku', 'plain']);
    expect(values('考える深さ')).toEqual(['', 'low', 'high']);
    expect(text()).toContain('CLIの設定のまま（Opus）');
    expect(text()).not.toContain('モデルの候補を読んでいる');
  });

  it('読めなければ理由を出し、読み直しを頼める', async () => {
    await show([]);
    await receive({ type: 'catalog', cli: 'claude', problem: 'ログインしていない' });
    expect(text()).toContain('モデルの候補を読めない: ログインしていない');
    await click('読み直す');
    expect(listed).toEqual(['claude', 'claude']);
  });

  it('会話の前に選んだ物で始める。モデルに無い深さは、CLIの設定に戻す', async () => {
    await show([]);
    await load();
    await pick('権限', 'edit');
    await pick('モデル', 'opus');
    await pick('考える深さ', 'high');
    const chosen = { mode: 'edit', choice: { model: 'opus', effort: 'high' } };
    expect(posted.at(-1)).toEqual({ type: 'choose', cli: 'claude', ...chosen });
    expect(saved.at(-1)).toMatchObject(chosen);
    await pick('モデル', 'haiku');
    expect(box('考える深さ').value).toBe('');
    await type('頼む');
    await click('送る');
    const choice = { model: 'haiku' };
    expect(posted.at(-1)).toEqual({
      ...{ type: 'send', text: '頼む', cli: 'claude' },
      ...{ mode: 'edit', choice },
    });
    await pick('モデル', 'plain');
    expect(box('考える深さ').disabled).toBe(true);
  });

  it('選んだ権限で実際に許す範囲を出す', async () => {
    await show([]);
    expect(text()).toContain('毎回聞く: 編集とコマンドの前に聞く');
    await pick('権限', 'edit');
    expect(text()).toContain('編集は任せる: 作業場所の編集と');
  });

  it('CLIを替えると、そのCLIで前に選んだ物から始める。戻しても、選んだ物が残る', async () => {
    const codex = { mode: 'edit', choice: { model: 'gpt' } } as const;
    clis[1] = { id: 'codex', name: 'Codex', start: codex };
    onTestFinished(() => void (clis[1] = { id: 'codex', name: 'Codex', blocked: 'まだ', start }));
    await show([]);
    await load();
    await pick('モデル', 'opus');
    await pick('使うCLI', 'codex');
    expect([box('権限').value, box('モデル').value]).toEqual(['edit', 'gpt']);
    expect(listed).toEqual(['claude', 'codex']);
    await pick('使うCLI', 'claude');
    expect([box('権限').value, box('モデル').value]).toEqual(['default', 'opus']);
  });

  it('始めた会話では、記録にある物を出す。続けて選んでも、先に選んだ物を消さない', async () => {
    const choice = { model: 'gone' };
    await show([], { conversationId: 'c', mode: 'edit', choice }, { choice: { model: 'opus' } });
    await load();
    expect([box('権限').value, box('モデル').value]).toEqual(['edit', 'gone']);
    expect(text()).toContain('gone（候補に無い）');
    await pick('モデル', 'opus');
    await pick('考える深さ', 'low');
    expect(posted.at(-1)).toMatchObject({ choice: { model: 'opus', effort: 'low' } });
  });

  it('1度も選んでいない会話で権限だけを変えても、モデルを選んだことにしない', async () => {
    const never: ChatMeta = { ...meta, conversationId: 'c' };
    delete never.choice;
    await act(() => render(<App saved={{}} post={post} save={() => undefined} />, document.body));
    await receive({ type: 'reset', meta: { ...never, status: 'running' }, items: [], clis });
    await pick('権限', 'edit');
    expect(posted.at(-1)).toEqual({ type: 'choose', cli: 'claude', mode: 'edit' });
    expect(text()).toContain('次に送る発言から効く。編集は任せる');
  });

  it('承認で権限が変わると、欄も変わる。返事を待つ間は、権限を変えさせない', async () => {
    const plan: Item = {
      ...{ id: 'p', kind: 'plan', version: 1, title: '索引', summary: '', changed: 0 },
      ...{ state: 'waiting', delivery: 'none' },
    };
    await show([plan], { conversationId: 'c', mode: 'plan', status: 'waiting' });
    expect([box('権限').value, box('権限').disabled]).toEqual(['plan', true]);
    const next: ChatMeta = { ...meta, conversationId: 'c', mode: 'edit', status: 'running' };
    await receive({ type: 'patch', meta: next, items: [{ ...plan, state: 'approved' }] });
    expect([box('権限').value, box('権限').disabled]).toEqual(['edit', false]);
  });

  it('計画モードを使えないCLIでは、理由を出して選ばせず、毎回聞く権限で送る', async () => {
    const [first] = clis;
    if (first === undefined) throw new Error('CLIが無い');
    const planBlocked = 'フックが無い';
    clis[0] = { ...first, planBlocked, start: { mode: 'plan', choice: {} } };
    onTestFinished(() => void (clis[0] = first));
    await show([]);
    const option = [...box('権限').options].find((o) => o.value === 'plan');
    expect(option?.disabled).toBe(true);
    expect(text()).toContain('計画モードは使えない: フックが無い');
    await type('頼む');
    await click('送る');
    expect(posted.at(-1)).toMatchObject({ mode: 'default' });
  });

  it('確認を省く権限を使えないCLIでは、選ばせず、毎回聞く権限で送る', async () => {
    const [first] = clis;
    if (first === undefined) throw new Error('CLIが無い');
    clis[0] = { ...first, trustBlocked: 'まだ', start: { mode: 'trust', choice: {} } };
    onTestFinished(() => void (clis[0] = first));
    await show([]);
    const option = [...box('権限').options].find((o) => o.value === 'trust');
    expect(option?.disabled).toBe(true);
    await type('頼む');
    await click('送る');
    expect(posted.at(-1)).toMatchObject({ mode: 'default' });
  });

  it('Autoモードの間だけ、確認を省く権限では何も聞かないと書く', async () => {
    const [first] = clis;
    if (first === undefined) throw new Error('CLIが無い');
    onTestFinished(() => void (clis[0] = first));
    await show([], { conversationId: 'c', mode: 'trust' });
    expect(text()).not.toContain('Autoモード');
    clis[0] = { ...first, isAuto: true };
    await show([], { conversationId: 'c', mode: 'trust' });
    expect(text()).toContain('Autoモードなので、公開や取り消せない操作も含めて聞かない');
    await show([], { conversationId: 'c', mode: 'edit' });
    expect(text()).not.toContain('Autoモード');
  });

  it('Autoモードで通した操作は、利用者が許可した物と見分けられる', async () => {
    const base = {
      kind: 'permission',
      title: 'Bash',
      detail: 'git push',
      state: 'allowed',
    } as const;
    await show([
      { ...base, id: 'w', reason: 'リポジトリへ送る', isWaived: true },
      { ...base, id: 'a' },
    ]);
    const [waived, allowed] = [...document.querySelectorAll('.result')].map((e) => e.textContent);
    expect(waived).toContain('聞かずに通した');
    expect(allowed).toBe('許可した');
    expect(text()).toContain('ふだんなら聞く理由: リポジトリへ送る');
    expect(waived).toContain('Autoモード');
    await show([
      { ...base, id: 'p', reason: '送る', isWaived: true, waivedTo: 'github.com/me/appのmain' },
    ]);
    const checked = document.querySelector('.result')?.textContent;
    expect(checked).toContain('github.com/me/appのmain');
    expect(checked).not.toContain('Autoモード');
  });
});

it.each([
  [true, ['許可しない', '許可する'], '許可しない'],
  [undefined, ['許可する', '許可しない'], '許可する'],
])('計画中(%s)の許可は、承認の前に動くと断り、許可しないを先に出す', async (flag, order, main) => {
  const item: Item = {
    ...{ id: 'q', kind: 'permission', title: 'Bash', detail: 'npm test', state: 'waiting' },
    ...(flag === undefined ? {} : { isPlanning: flag }),
  };
  await show([item], { status: 'waiting' });
  expect(labels().filter((label) => label?.startsWith('許可'))).toEqual(order);
  const primary = document.querySelector('main button.primary');
  expect(primary?.textContent).toBe(main);
  expect(document.body.textContent?.includes('承認の前に動きます')).toBe(flag === true);
  await click('許可しない');
  expect(posted.at(-1)).toMatchObject({ answer: { kind: 'permission', allow: false } });
});

describe('残量と利用枠', () => {
  const said: Item = { id: 'u', kind: 'user', text: '頼み' };
  const body = () => document.body.textContent;
  const usage = (usedPercent: number, minutesAgo: number, resetsInMinutes: number) => ({
    windows: [
      {
        ...{ name: '1週間', usedPercent },
        resetsAt: new Date(Date.now() + resetsInMinutes * 60_000).toISOString(),
      },
    ],
    readAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  });

  it.each([
    [{ used: 30_000, compactAt: 100_000, max: 200_000 }, '残り70%', '自動で要約する'],
    [{ used: 30_000, max: 200_000 }, '残り85%', 'モデルが1度に読める量'],
  ])('要約が始まる量を上限にし、無ければモデルの上限にする: %o', async (context, rest, why) => {
    await show([said], { context });
    expect(body()).toContain(`会話の残量: ${rest}`);
    expect(body()).toContain(why);
  });

  it('上限が分からなければ、割合を出さない', async () => {
    await show([said], { context: { used: 5_000 } });
    expect(body()).toContain('5,000トークンを使用。上限は分からない');
    expect(body()).not.toContain('%');
  });

  it('利用枠の残りと戻る時刻を出し、残りは切り捨てる', async () => {
    await show([]);
    await receive({ type: 'usage', cli: 'claude', usage: usage(5.2, 1, 60) });
    expect(body()).toContain('1週間 残り94%');
    expect(body()).toContain('に戻る');
    expect(body()).not.toContain('古い');
  });

  it.each([
    ['10分を過ぎた', 11, 60],
    ['枠が戻る時刻を過ぎた', 1, -1],
  ])('%s値は、古いと出す', async (_, minutesAgo, resetsInMinutes) => {
    await show([]);
    await receive({ type: 'usage', cli: 'claude', usage: usage(50, minutesAgo, resetsInMinutes) });
    expect(body()).toContain('古い値');
  });

  it('読み直せなければ、前の値と理由の両方を出す', async () => {
    await show([]);
    await receive({ type: 'usage', cli: 'claude', usage: usage(50, 1, 60) });
    await receive({ type: 'usage', cli: 'claude', problem: '通信できない' });
    expect(body()).toContain('残り50%');
    expect(body()).toContain('読み直せない: 通信できない');
  });

  it('枠が無いCLIでは、その理由を出す', async () => {
    await show([]);
    const readAt = new Date().toISOString();
    await receive({
      ...{ type: 'usage', cli: 'claude' },
      usage: { windows: [], readAt, missing: '契約に無い' },
    });
    expect(body()).toContain('利用枠: 契約に無い');
  });

  it('開いたときと作業が終わったときに頼み、ボタンでは必ず読み直させる', async () => {
    await show([said], { status: 'running' });
    expect(asked).toEqual([]);
    await receive({ type: 'patch', meta, items: [] });
    expect(asked).toEqual([{ type: 'usage', cli: 'claude' }]);
    await click('利用枠を読み直す').catch(() => undefined);
    await receive({ type: 'usage', cli: 'claude', usage: usage(50, 1, 60) });
    await click('利用枠を読み直す');
    expect(asked.at(-1)).toEqual({ type: 'usage', cli: 'claude', isForced: true });
  });
});

describe('下位のエージェント', () => {
  it.each([
    ['running', '作業中'],
    ['done', '終わった'],
    ['failed', '失敗'],
    ['stopped', '止めた'],
    ['unknown', '不明'],
  ] as const)('%sの名前と状態を出す', async (status, label) => {
    await show([{ id: 'a', kind: 'agent', name: '調べ役', status }]);
    const row = document.querySelector('.talk li')?.textContent;
    expect(row).toContain('下位のエージェント: 調べ役');
    expect(row).toContain(label);
  });

  it('許可の要求に、どのエージェントからかを出す', async () => {
    await show([
      {
        ...{ id: 'p', kind: 'permission', title: 'Bash: ls', detail: 'ls' },
        ...{ agent: '調べ役', state: 'waiting' },
      } as Item,
    ]);
    expect(document.body.textContent).toContain('下位のエージェント（調べ役）からの要求');
  });
});

describe('変更前と後', () => {
  it('許可の要求のファイルごとに差分を開ける。出せない物は理由を出す', async () => {
    const files = [{ name: 'a.ts' }, { name: 'b.png', problem: '文字のファイルではない' }];
    const about = { kind: 'permission', title: 'Edit', detail: 'a.ts', state: 'waiting' } as const;
    await show([{ id: 'p', ...about, files: [...files, { name: 'c.ts' }] }]);
    await click('変更前と後を見る: c.ts');
    expect(posted.at(-1)).toEqual({ type: 'openEdit', itemId: 'p', index: 2 });
    expect(labels()).not.toContain('変更前と後を見る: b.png');
    expect(document.body.textContent).toContain('b.pngの差分は出せない: 文字のファイルではない');
  });
});

describe('会話の全変更', () => {
  const file = (name: string, change: Partial<ChangedFile> = {}): ChangedFile => ({
    ...{ path: `/w/${name}`, name, kind: 'changed', isByTool: true, canDiff: true },
    ...change,
  });
  const panel = () => document.querySelector('.changes')?.textContent ?? '';
  async function openPanel(files?: ChangedFile[], notes: string[] = []) {
    await show([{ id: 'm', kind: 'text', text: '直した', done: true }]);
    await click('会話の全変更を見る');
    if (files !== undefined) await receive({ type: 'changes', changes: { files, notes } });
  }

  it('まだ何も話していなければ、ボタンを出さない', async () => {
    await show([]);
    expect(labels()).not.toContain('会話の全変更を見る');
  });

  it('押すと頼み、届くまで読んでいると示す。読み直す間も示す', async () => {
    await openPanel();
    expect(posted.at(-1)).toEqual({ type: 'changes' });
    expect(panel()).toContain('変更を読んでいる');
    expect(panel()).not.toContain('変わったファイルは無い');
    await receive({ type: 'changes', changes: { files: [], notes: [] } });
    expect(panel()).toContain('変わったファイルは無い');
    expect(panel()).not.toContain('変更を読んでいる');

    const { length } = posted;
    await click('変更を読み直す');
    expect(posted.slice(length)).toEqual([{ type: 'changes' }]);
    expect(panel()).toContain('変更を読んでいる');
    await receive({ type: 'changes', changes: { files: [file('a.ts')], notes: [] } });
    expect(panel()).not.toContain('変更を読んでいる');
    expect(panel()).toContain('会話の全変更（1件）');
  });

  it('道具で変えた物とそのほかを分け、変え方と、出せない分の理由を出す', async () => {
    const moved = file('new.ts', {
      kind: 'moved',
      from: { path: '/w/old.ts', name: 'old.ts' },
      isByTool: false,
    });
    const unknown = file('made.log', { kind: 'unknown', canDiff: false });
    await openPanel([file('a.ts', { kind: 'added' }), unknown, moved], ['無視する物は出ない']);
    const lists = [...document.querySelectorAll('.changes ul')].map((list) =>
      [...list.querySelectorAll('li')].map((row) => row.textContent),
    );
    expect(lists).toEqual([
      ['新規a.ts', '変更made.log変更前は分からない'],
      ['移動old.ts → new.ts'],
    ]);
    expect(panel()).toMatch(/道具で変えた物（2件）.*そのほかの変更（1件）/);
    expect(panel()).toContain('無視する物は出ない');
  });

  it('控えと比べていなければ、変更が無いとは言わない', async () => {
    await openPanel();
    const partial = { notes: ['会話の始めの控えが無い'], isPartial: true };
    await receive({ type: 'changes', changes: { files: [], ...partial } });
    expect(panel()).toContain('変わったファイルがあるかは分からない');
    expect(panel()).not.toContain('変わったファイルは無い');
    expect(panel()).toContain('分かる分だけで0件');
  });

  it('1つでも、並べて全部でも開ける。並べる物が1つなら、全部のボタンを出さない', async () => {
    const all = '全部の差分を並べて見る';
    await openPanel([file('a.ts'), file('b.log', { canDiff: false })]);
    expect(labels()).not.toContain(all);
    await click('a.ts');
    expect(posted.at(-1)).toEqual({ type: 'openChange', path: '/w/a.ts' });
    await receive({ type: 'changes', changes: { files: [file('a.ts'), file('b.ts')], notes: [] } });
    await click(all);
    expect(posted.at(-1)).toEqual({ type: 'openChange' });
  });

  it('画面が作り直されても開いたままで、読み直す。閉じた後は開かない', async () => {
    await openPanel([file('a.ts')]);
    const state = saved.at(-1);
    await act(() => render(null, document.body));
    posted = [];
    await show([], {}, state);
    expect(posted).toEqual([{ type: 'ready' }, { type: 'changes' }]);
    expect(panel()).toContain('変更を読んでいる');
    await click('変更を閉じる');
    const closed = saved.at(-1);
    await act(() => render(null, document.body));
    posted = [];
    await show([], {}, closed);
    expect(posted).toEqual([{ type: 'ready' }]);
    expect(document.querySelector('.changes')).toBeNull();
  });

  it('読めなければ、0件とは言わずに理由を出す。閉じると、また開ける', async () => {
    await openPanel();
    await receive({ type: 'changes', problem: 'Gitが時間内に終わらない' });
    expect(panel()).toContain('変更を読めない: Gitが時間内に終わらない');
    expect(panel()).not.toContain('変わったファイルは無い');
    expect(panel()).not.toContain('変更を読んでいる');
    await click('変更を閉じる');
    expect(document.querySelector('.changes')).toBeNull();
    expect(labels()).toContain('会話の全変更を見る');
  });
});

describe('会話の引き継ぎ', () => {
  const button = (name: string) =>
    [...document.querySelectorAll('button')].find((each) => each.textContent?.trim() === name);

  it.each([
    [{ handoff: 'reserved' }, '引き継ぎをやめる', 'cancel'],
    [{ handoff: 'moved' }, '続きを開く', 'openNext'],
    [{ isInherited: true }, '前の会話を開く', 'openPrevious'],
  ] as const)('%jのとき、「%s」を押せる', async (change, name, op) => {
    await show([], change);
    await act(() => button(name)?.click());
    expect(posted).toContainEqual({ type: 'handoff', op });
  });

  it('止めている間は、押す物を出さない', async () => {
    await show([], { handoff: 'stopping' });
    expect(document.body.textContent).toContain('前の作業を止めている');
    expect(button('引き継ぎをやめる')).toBeUndefined();
  });

  it('引き継いだ始めの文は、たたんで出す', async () => {
    await show([{ id: 'o', kind: 'user', text: '長い記録', isOpening: true }]);
    const details = document.querySelector('.msg.me details');
    expect(details?.hasAttribute('open')).toBe(false);
    expect(details?.textContent).toContain('長い記録');
  });
});
