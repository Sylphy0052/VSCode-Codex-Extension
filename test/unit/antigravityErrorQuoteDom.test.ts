import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Antigravityのチャットタブで、処理の出力から選んだエラーを引用して原因を尋ねる（Issue #2401）。
 */

let bundle = '';
beforeAll(() => {
  bundle = buildSync({
    entryPoints: ['src/webview/antigravity/main.tsx'],
    bundle: true,
    write: false,
    jsx: 'automatic',
    jsxImportSource: 'preact',
  }).outputFiles[0]!.text;
});

const windows: { close(): void }[] = [];
afterEach(() => {
  for (const w of windows.splice(0)) w.close();
});

async function setup() {
  const { window } = new JSDOM('<body></body>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  windows.push(window);
  const postMessage = vi.fn();
  window.acquireVsCodeApi = () => ({ postMessage, setState: vi.fn() });
  window.eval(bundle);
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: 'ready' }));
  const doc = window.document;
  const receive = (data: object) =>
    window.dispatchEvent(new window.MessageEvent('message', { data }));
  receive({
    type: 'state',
    state: { model: 'm', mode: '', models: [{ id: 'm' }], modes: [], cliOnly: [] },
  });
  const input = doc.querySelector('textarea')!;
  const type = (text: string) => {
    input.value = text;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  /** n番目（0始まり）の処理の出力のうち、`text`の部分を選ぶ。 */
  const select = (n: number, text: string) => {
    const body = doc.querySelectorAll('#log .tool .body')[n]!;
    const node = body.firstChild as Text;
    const start = node.data.indexOf(text);
    expect(start).toBeGreaterThanOrEqual(0);
    const range = doc.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + text.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  };
  const button = (label: string, root: ParentNode = doc) =>
    Array.from(root.querySelectorAll('button')).find((b) => b.textContent === label);
  const quoteButton = (n: number) =>
    button('原因を質問', doc.querySelectorAll<HTMLElement>('#log .tool')[n]!)!;
  return { window, doc, postMessage, receive, input, type, select, button, quoteButton };
}

/** 2件の処理がそれぞれ失敗した会話。 */
async function twoFailures(t: Awaited<ReturnType<typeof setup>>) {
  t.receive({ type: 'sent', text: 'テストを直して' });
  t.receive({ type: 'end' });
  t.receive({
    type: 'chunk',
    role: 'tool',
    title: 'npm test',
    text: 'npm test\nfailed\nError: first failure at a.ts:3',
  });
  t.receive({ type: 'end' });
  t.receive({
    type: 'chunk',
    role: 'tool',
    title: 'npm run build',
    text: 'npm run build\nfailed\nTypeError: second failure\nAuthorization: Bearer abcdefghijklmnop0123456789',
  });
  await vi.waitFor(() => expect(t.doc.querySelectorAll('#log .tool')).toHaveLength(2));
}

describe('Antigravityのチャットタブで原因を質問する', () => {
  it('選んだエラーだけを、発生場所と伏せ字付きで、入力済みの文章を残して入力欄へ入れる', async () => {
    const t = await setup();
    await twoFailures(t);
    t.type('先に書いた文');
    t.select(1, 'TypeError: second failure\nAuthorization: Bearer');
    t.quoteButton(1).click();

    const preview = await vi.waitFor(() => {
      const found = t.doc.querySelector('.quote-preview');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(preview.querySelector('.quote-source')?.textContent).toContain('npm run build');
    const excerpt = preview.querySelector('.quote-excerpt')?.textContent ?? '';
    expect(excerpt).toContain('TypeError: second failure');
    expect(excerpt).not.toContain('first failure');
    expect(excerpt).not.toContain('abcdefghijklmnop0123456789');
    // プレビューを開いただけでは入力欄を変えない
    expect(t.input.value).toBe('先に書いた文');

    // プレビュー中に入力した文章も、入れたときに消えない
    t.type('先に書いた文\nプレビュー中に足した文');
    t.button('指示欄に入れる', preview)!.click();
    await vi.waitFor(() => expect(t.doc.querySelector('.quote-preview')).toBeNull());
    const value = t.input.value;
    expect(value.startsWith('先に書いた文\nプレビュー中に足した文')).toBe(true);
    expect(value).toContain('発生場所: npm run build');
    expect(value).toContain('TypeError: second failure');
    expect(value).not.toContain('first failure');
    expect(value).not.toContain('abcdefghijklmnop0123456789');
    // 入れるだけで送信はしない
    const sent = t.postMessage.mock.calls.map(([m]) => (m as { type: string }).type);
    expect(sent).not.toContain('send');
    expect(sent).not.toContain('queue');
  });

  it('取消では入力欄を変えず、入力済みの文章が残る', async () => {
    const t = await setup();
    await twoFailures(t);
    t.type('書きかけ');
    t.select(0, 'Error: first failure');
    t.quoteButton(0).click();
    const preview = await vi.waitFor(() => {
      const found = t.doc.querySelector('.quote-preview');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(preview.querySelector('.quote-excerpt')?.textContent).toContain('first failure');
    t.button('取消', preview)!.click();
    await vi.waitFor(() => expect(t.doc.querySelector('.quote-preview')).toBeNull());
    expect(t.input.value).toBe('書きかけ');
  });

  it('同じ範囲を選び直すと、同じ内容と発生場所のプレビューになる', async () => {
    const t = await setup();
    await twoFailures(t);
    const open = async () => {
      t.select(0, 'Error: first failure');
      t.quoteButton(0).click();
      return vi.waitFor(() => {
        const found = t.doc.querySelector('.quote-preview');
        expect(found).not.toBeNull();
        return {
          source: found!.querySelector('.quote-source')?.textContent,
          excerpt: found!.querySelector('.quote-excerpt')?.textContent,
        };
      });
    };
    const first = await open();
    t.button('取消', t.doc.querySelector('.quote-preview')!)!.click();
    await vi.waitFor(() => expect(t.doc.querySelector('.quote-preview')).toBeNull());
    expect(await open()).toEqual(first);
    expect(first.source).toContain('npm test');
  });

  it('処理の出力の中を選ばずに押すと、理由を出してプレビューを開かない', async () => {
    const t = await setup();
    await twoFailures(t);
    t.window.getSelection()!.removeAllRanges();
    t.quoteButton(0).click();
    await vi.waitFor(() =>
      expect(t.doc.querySelector('[role=alert]')?.textContent).toContain('範囲を選んでから'),
    );
    expect(t.doc.querySelector('.quote-preview')).toBeNull();
  });

  it('依頼や応答の行には「原因を質問」を出さない', async () => {
    const t = await setup();
    await twoFailures(t);
    t.receive({ type: 'end' });
    t.receive({ type: 'chunk', role: 'agent', text: '直します' });
    await vi.waitFor(() => expect(t.doc.querySelector('#log .agent')).not.toBeNull());
    expect(t.button('原因を質問', t.doc.querySelector('#log .user')!)).toBeUndefined();
    expect(t.button('原因を質問', t.doc.querySelector('#log .agent')!)).toBeUndefined();
  });

  it('入力欄の途中にカーソルがあれば、その位置へ入れて前後の文章を残す', async () => {
    const t = await setup();
    await twoFailures(t);
    t.type('前の文後の文');
    t.input.setSelectionRange(3, 3);
    t.select(0, 'Error: first failure');
    t.quoteButton(0).click();
    const preview = await vi.waitFor(() => {
      const found = t.doc.querySelector('.quote-preview');
      expect(found).not.toBeNull();
      return found!;
    });
    t.button('指示欄に入れる', preview)!.click();
    await vi.waitFor(() => expect(t.input.value).toContain('first failure'));
    const value = t.input.value;
    expect(value.startsWith('前の文\nこのエラーの原因を調べてください。')).toBe(true);
    expect(value.endsWith('--- 引用ここまで ---\n後の文')).toBe(true);
  });

  it('2つの処理の出力にまたがって選ぶと、理由を出してプレビューを開かない', async () => {
    const t = await setup();
    await twoFailures(t);
    const bodies = t.doc.querySelectorAll('#log .tool .body');
    const range = t.doc.createRange();
    range.setStart(bodies[0]!.firstChild!, 0);
    range.setEnd(bodies[1]!.firstChild!, 5);
    const selection = t.window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    t.quoteButton(0).click();
    await vi.waitFor(() =>
      expect(t.doc.querySelector('[role=alert]')?.textContent).toContain('出力の中だけで'),
    );
    expect(t.doc.querySelector('.quote-preview')).toBeNull();
  });

  it('見出しの違う処理の行はつなげず、引用の発生場所が別の処理にならない', async () => {
    const t = await setup();
    await twoFailures(t);
    // 処理の出力の直後に、見出しの無い思考の行が続く
    t.receive({ type: 'chunk', role: 'tool', text: '思考: 型を確かめる' });
    await vi.waitFor(() => expect(t.doc.querySelectorAll('#log .tool')).toHaveLength(3));
    t.select(2, '型を確かめる');
    t.quoteButton(2).click();
    const preview = await vi.waitFor(() => {
      const found = t.doc.querySelector('.quote-preview');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(preview.querySelector('.quote-source')?.textContent).not.toContain('npm run build');
  });

  it('接続が切れたら、開いていたプレビューを閉じる', async () => {
    const t = await setup();
    await twoFailures(t);
    t.select(0, 'Error: first failure');
    t.quoteButton(0).click();
    await vi.waitFor(() => expect(t.doc.querySelector('.quote-preview')).not.toBeNull());
    t.receive({ type: 'fatal', text: '接続が切れました' });
    await vi.waitFor(() => expect(t.doc.querySelector('.quote-preview')).toBeNull());
  });
});
