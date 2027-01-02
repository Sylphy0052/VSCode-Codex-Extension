// @vitest-environment jsdom
/** 入力欄の候補と、文に付けた物。 */
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_IMAGE } from '../../src/shared/images';
import type { ChatMeta, CommandOption, FromChat, Item, ToChat } from '../../src/shared/model';
import { App } from '../../src/webview/chat/App';

const meta: ChatMeta = {
  title: '会話',
  cli: 'claude',
  mode: 'default',
  choice: {},
  status: 'idle',
  isRemote: false,
  folder: 'repo',
};
const ID = '0123456789ab.png';
const MARK = `［画像 ${ID}］`;
let posted: FromChat[];

async function receive(data: ToChat): Promise<void> {
  await act(() => void window.dispatchEvent(new MessageEvent('message', { data })));
}
async function show(items: Item[] = []): Promise<void> {
  const post = (message: FromChat): void => void posted.push(message);
  await act(() => render(<App saved={{}} post={post} save={() => undefined} />, document.body));
  const start = { mode: 'default', choice: {} } as const;
  const clis = [{ id: 'claude', name: 'Claude Code', start }] as const;
  await receive({ type: 'reset', meta, items, clis: [...clis] });
}
beforeEach(async () => {
  await act(() => render(null, document.body));
  posted = [];
  window.scrollTo = vi.fn();
});

const box = (): HTMLTextAreaElement => {
  const found = document.querySelector<HTMLTextAreaElement>('.compose textarea');
  if (found === null) throw new Error('入力欄が無い');
  return found;
};
async function type(text: string): Promise<void> {
  await act(() => {
    box().value = text;
    box().setSelectionRange(text.length, text.length);
    box().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function press(key: string): Promise<void> {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key });
  await act(() => void box().dispatchEvent(event));
}
async function paste(...files: File[]): Promise<Event> {
  return pasteWith('', ...files);
}
async function pasteWith(text: string, ...files: File[]): Promise<Event> {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.assign(event, { clipboardData: { files, getData: () => text } });
  await act(() => void box().dispatchEvent(event));
  return event;
}
const options = () =>
  [...document.querySelectorAll('[role=option]')].map((o) => o.querySelector('b')?.textContent);
const chosen = () => document.querySelector('[aria-selected=true] b')?.textContent;
const of = <K extends FromChat['type']>(kind: K) =>
  posted.filter((m): m is Extract<FromChat, { type: K }> => m.type === kind);
const alert = () =>
  document.querySelector('.composer .refused, .composer [role=alert]')?.textContent;

describe('`/`の候補', () => {
  const commands: CommandOption[] = [
    { name: 'code-review', note: '見直す' },
    { name: 'code', hint: '<やること>' },
    { name: 'encode' },
    { name: 'compact' },
  ];
  const open = async (): Promise<void> => {
    await show();
    await receive({ type: 'catalog', cli: 'claude', catalog: { models: [], commands } });
  };

  it('書いた名前と同じ物、始めから合う物の順に出し、Enterで選んでも送らない', async () => {
    await open();
    await type('/code');
    expect(options()).toEqual(['/code <やること>', '/code-review', '/encode']);
    await press('ArrowDown');
    expect(chosen()).toBe('/code-review');
    await press('Enter');
    expect(box().value).toBe('/code-review ');
    expect(of('send')).toEqual([]);
    expect(options()).toEqual([]);
  });

  it('最後まで書いてあれば、Enterで送る', async () => {
    await open();
    await type('/code');
    await press('Enter');
    expect(of('send')).toMatchObject([{ text: '/code' }]);
  });

  it('Escで候補を閉じると、Enterは書いたとおりに送る', async () => {
    await open();
    await type('/co');
    await press('Escape');
    expect(options()).toEqual([]);
    await press('Enter');
    expect(of('send')).toMatchObject([{ text: '/co' }]);
  });

  it('一覧を読めなければ、理由を出す', async () => {
    await show();
    await type('/');
    expect(document.querySelector('.options')?.textContent).toBe('コマンドを読み込み中');
    await receive({ type: 'catalog', cli: 'claude', problem: 'ログインが切れた' });
    expect(document.querySelector('.options')?.textContent).toContain('ログインが切れた');
    const catalog = { models: [], commandsProblem: 'skillが壊れている' };
    await receive({ type: 'catalog', cli: 'claude', catalog });
    expect(document.querySelector('.options')?.textContent).toContain('skillが壊れている');
  });

  it('計画への指摘では、動かせないので出さない', async () => {
    const plan = { id: 'x', kind: 'plan', version: 1, title: '検索', summary: '索引' } as const;
    await show([{ ...plan, changed: 0, state: 'waiting', delivery: 'none' }]);
    await receive({ type: 'catalog', cli: 'claude', catalog: { models: [], commands } });
    await type('/co');
    expect(options()).toEqual([]);
  });
});

describe('`@`の候補', () => {
  it('書くたびに頼み、選んだファイルを文に入れる', async () => {
    await show();
    await type('見て @que');
    expect(of('files').at(-1)).toEqual({ type: 'files', query: 'que' });
    await receive({ type: 'files', query: 'que', paths: ['src/queue.ts', 'a b/queue.md'] });
    await press('ArrowUp');
    await press('Tab');
    expect(box().value).toBe('見て @"a b/queue.md" ');
  });

  it('書いた分の候補が届くまでは、前の候補を選ばず、書きかけも送らない', async () => {
    await show();
    await type('@q');
    await receive({ type: 'files', query: 'q', paths: ['q.ts'] });
    await type('@qu');
    await press('Enter');
    expect(box().value).toBe('@qu');
    expect(of('send')).toEqual([]);
    expect(document.querySelector('.options')?.textContent).toContain('候補を探している');
    await receive({ type: 'files', query: 'qu', paths: ['queue.ts'] });
    await press('Enter');
    expect(box().value).toBe('@queue.ts ');
  });

  it('合うファイルが無ければ、Enterで送る', async () => {
    await show();
    await type('@aを直して');
    await receive({ type: 'files', query: 'aを直して', paths: [] });
    await press('Enter');
    expect(of('send')).toMatchObject([{ text: '@aを直して' }]);
  });

  it('空白の無い長い文は、ファイルの名前とみなさず、そのまま送れる', async () => {
    await show();
    const text = `@a${'を直して'.repeat(100)}`;
    await type(text);
    expect(of('files')).toEqual([]);
    await press('Enter');
    expect(of('send')).toMatchObject([{ text }]);
  });

  it('読めなければ、理由を出す', async () => {
    await show();
    await type('@q');
    await receive({ type: 'files', query: 'q', paths: [], problem: '読めない' });
    expect(document.querySelector('.options')?.textContent).toContain('読めない');
  });

  it('全部を探せていなければ、候補と一緒に伝える', async () => {
    await show();
    await type('@q');
    await receive({ type: 'files', query: 'q', paths: ['q.ts'], note: '一部から探している' });
    expect(options()).toEqual(['q.ts']);
    expect(document.querySelector('.options')?.textContent).toContain('一部から探している');
  });
});

describe('画像', () => {
  const picture = (size = 3): File =>
    new File([new Uint8Array(size)], 'a.png', { type: 'image/png' });

  it('貼り付けると中身を渡し、読み終わるまでは送らない', async () => {
    await show();
    await type('見て');
    await paste(picture());
    await press('Enter');
    expect(of('send')).toEqual([]);
    await vi.waitFor(() => expect(of('paste')).toEqual([{ type: 'paste', data: 'AAAA' }]));
    await receive({ type: 'insert', isPasted: true, text: MARK });
    expect(box().value).toBe(`見て ${MARK} `);
    await press('Enter');
    expect(of('send')).toMatchObject([{ text: `見て ${MARK} ` }]);
  });

  it('断られたら、理由を出し、文だけで送れる', async () => {
    await show();
    await type('見て');
    await paste(picture());
    await vi.waitFor(() => expect(of('paste')).toHaveLength(1));
    await receive({ type: 'insert', isPasted: true, problem: 'この形の画像は送れない' });
    expect(alert()).toBe('この形の画像は送れない');
    await press('Enter');
    expect(of('send')).toMatchObject([{ text: '見て' }]);
  });

  it('5MBを超える物は、読まずに断る', async () => {
    await show();
    await paste(picture(MAX_IMAGE + 1));
    expect(alert()).toContain('5MBまで');
    expect(of('paste')).toEqual([]);
  });

  it('文だけの貼り付けは、そのまま欄に任せる', async () => {
    await show();
    await paste(new File(['x'], 'a.txt', { type: 'text/plain' }));
    expect(of('paste')).toEqual([]);
  });

  it('文と画像が一緒に来たら、文は欄に任せ、画像を外したと伝える', async () => {
    await show();
    const event = await pasteWith('A1\tB1', picture());
    expect(event.defaultPrevented).toBe(false);
    expect(of('paste')).toEqual([]);
    expect(alert()).toContain('文だけを貼り付けた');
  });

  it.each(['a.png', '/home/me/a.png', 'C:\\絵\\a.png\r\na.png'])(
    '文がファイルの名前かパスだけなら、画像を付ける: %s',
    async (words) => {
      await show();
      const event = await pasteWith(words, picture());
      expect(event.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(of('paste')).toHaveLength(1));
    },
  );

  it('付けた画像を見せ、外すと文からも消える', async () => {
    await show();
    await receive({ type: 'insert', text: MARK });
    expect(of('image')).toEqual([{ type: 'image', id: ID }]);
    await receive({ type: 'image', id: ID, src: 'data:image/png;base64,AAAA' });
    const image = document.querySelector<HTMLImageElement>('.compose img');
    expect([image?.alt, image?.src]).toEqual(['画像 1', 'data:image/png;base64,AAAA']);
    const drop = document.querySelector<HTMLButtonElement>('[aria-label="画像 1を外す"]');
    await act(() => drop?.click());
    expect(box().value.trim()).toBe('');
    expect(document.querySelector('.compose img')).toBeNull();
  });

  it('送った発言には、番号と画像を出し、外すボタンは出さない', async () => {
    await show([{ id: 'u', kind: 'user', text: `見て ${MARK}` }]);
    await receive({ type: 'image', id: ID, problem: '残っていない' });
    expect(document.querySelector('.said')?.textContent).toBe('見て ［画像 1］');
    expect(document.querySelector('.msg .images')?.textContent).toContain('残っていない');
    expect(document.querySelector('.msg .images button')).toBeNull();
  });
});

it('エディターから届いた範囲を、書きかけの文の後ろへ入れる', async () => {
  await show();
  await type('これを直して');
  await receive({ type: 'insert', text: 'a.ts の1行目:\n```\nx\n```\n' });
  expect(box().value).toBe('これを直して\na.ts の1行目:\n```\nx\n```\n');
});

it('「ファイルを付ける」で、選ぶ画面を頼む', async () => {
  await show();
  const button = [...document.querySelectorAll('button')].find(
    (b) => b.textContent === 'ファイルを付ける',
  );
  await act(() => button?.click());
  expect(of('pickFiles')).toHaveLength(1);
});
