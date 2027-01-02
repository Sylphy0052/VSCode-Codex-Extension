// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FromViewer, ToViewer, ViewerFile } from '../../src/shared/model';
import { App, type Saved } from '../../src/webview/viewer/App';

const file: ViewerFile = {
  path: '/work/report.html',
  html: '<p>初稿</p>',
  targets: [
    { id: 'c1', title: '会話1', place: 'work' },
    { id: 'c2', title: '会話2', place: 'work' },
  ],
  target: 'c1',
};
let posted: FromViewer[];
let saved: Saved | undefined;
async function show(change: Partial<ViewerFile> = {}, state: Partial<Saved> = {}) {
  await act(() =>
    render(
      <App post={(m) => void posted.push(m)} saved={state} save={(s) => void (saved = s)} />,
      document.body,
    ),
  );
  await receive({ type: 'file', file: { ...file, ...change } });
}
async function receive(data: ToViewer, origin = window.origin) {
  await act(() => void window.dispatchEvent(new MessageEvent('message', { data, origin })));
}
async function fromFrame(data: unknown) {
  const source = document.querySelector('iframe')?.contentWindow ?? null;
  const event = new MessageEvent('message', { data, source, origin: 'null' });
  await act(() => void window.dispatchEvent(event));
}
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === label);
const click = (label: string) => act(() => button(label)?.click());
const target = () => document.querySelector('select')?.value;

beforeEach(async () => {
  await act(() => render(null, document.body));
  posted = [];
  saved = undefined;
});

describe('資料の画面', () => {
  it('枠や、その中の子の枠から、本体の知らせを偽れない', async () => {
    await show();
    const fake: ToViewer = { type: 'file', file: { ...file, html: '偽', target: 'c2' } };
    await fromFrame(fake);
    await receive(fake, 'null');
    await receive({ type: 'failed', path: '/etc/hosts', text: '偽' }, 'null');
    expect(document.querySelector('iframe')?.srcdoc).toContain('初稿');
    expect(target()).toBe('c1');
    expect(saved?.path).toBe('/work/report.html');
  });

  it('枠から届いたリンクは、行き先を見せ、少し待ってボタンを押したときだけ開く', async () => {
    vi.useFakeTimers();
    await show();
    await fromFrame({ viewer: 'link', href: 'file:///etc/hosts' });
    expect(document.body.textContent).toContain('file:///etc/hosts');
    await click('開く');
    expect(posted).toEqual([{ type: 'ready' }]);
    await act(() => void vi.advanceTimersByTime(1_000));
    await fromFrame({ viewer: 'link', href: 'file:///etc/hosts' });
    expect(button('開く')?.disabled).toBe(true);
    await act(() => void vi.advanceTimersByTime(1_000));
    await click('開く');
    expect(posted.at(-1)).toEqual({ type: 'openLink', href: 'file:///etc/hosts' });
    vi.useRealTimers();
  });

  it('送り先は資料を作った会話に合わせ、利用者が選んだ後は替えない', async () => {
    await show();
    await receive({ type: 'file', file: { ...file, target: 'c2' } });
    expect(target()).toBe('c2');
    await act(() => {
      const select = document.querySelector('select');
      if (select === null) return;
      select.value = 'c1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await receive({ type: 'file', file: { ...file, target: 'c2' } });
    expect(target()).toBe('c1');
  });

  it('書き直されたら、最後に見ていた所を渡して作り直す', async () => {
    await show();
    const position = { hash: 'b', link: '', y: 420, open: [2] };
    await fromFrame({ viewer: 'position', position });
    await receive({ type: 'file', file: { ...file, html: '<p>第2稿</p>' } });
    const srcdoc = document.querySelector('iframe')?.srcdoc ?? '';
    expect(srcdoc).toContain('第2稿');
    expect(srcdoc).toContain(JSON.stringify(position));
  });
});
