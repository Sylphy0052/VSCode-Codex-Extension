import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { expect, it, vi } from 'vitest';

it('送信の通知が遅れても、送信直後に入力した追加指示だけが入力欄に残る', async () => {
  const bundle = buildSync({
    entryPoints: ['src/webview/antigravity/main.tsx'],
    bundle: true,
    write: false,
    jsx: 'automatic',
    jsxImportSource: 'preact',
  });
  const { window } = new JSDOM('<body></body>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  try {
    const postMessage = vi.fn();
    window.acquireVsCodeApi = () => ({ postMessage, setState: vi.fn() });
    window.eval(bundle.outputFiles[0]!.text);
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: 'ready' }));
    const receive = (data: object) =>
      window.dispatchEvent(new window.MessageEvent('message', { data }));
    receive({
      type: 'state',
      state: { model: 'm', mode: '', models: [{ id: 'm' }], modes: [], cliOnly: [] },
    });
    const input = window.document.querySelector('textarea')!;
    const button = window.document.querySelector('#send')!;
    const type = (text: string) => {
      input.value = text;
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    };
    type('最初の質問');
    await vi.waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await vi.waitFor(() => expect(input.value).toBe(''));
    type('追加指示');
    receive({ type: 'sent', text: '最初の質問' });
    await vi.waitFor(() =>
      expect(window.document.querySelector('#log .user .body')?.textContent).toBe('最初の質問'),
    );
    expect(input.value).toBe('追加指示');
    expect(postMessage).toHaveBeenLastCalledWith({
      type: 'send',
      text: '最初の質問',
      model: 'm',
      mode: '',
    });

    // 発言の途中に届いた子の操作は、発言を2つに分けない
    receive({ type: 'chunk', role: 'agent', text: '返' });
    receive({ type: 'chunk', role: 'tool', text: '子の処理', isChild: true });
    receive({ type: 'chunk', role: 'agent', text: '答' });
    await vi.waitFor(() =>
      expect(
        Array.from(window.document.querySelectorAll('#log .body'), (body) => body.textContent),
      ).toEqual(['最初の質問', '返答', '子の処理']),
    );
    receive({ type: 'end', operationId: '1' });
    receive({ type: 'chunk', role: 'tool', text: '処理内容' });
    receive({ type: 'sent', text: '次の質問' });
    await vi.waitFor(() => expect(window.document.querySelectorAll('#log button')).toHaveLength(5));
    // F046 後続の発言が届いても、指定した操作の応答行を表示してから確認を返す。
    const reply = window.document.querySelector<HTMLElement>('#log .agent')!;
    const scroll = vi.fn();
    reply.scrollIntoView = scroll;
    reply.getClientRects = () => [new window.DOMRect()] as unknown as DOMRectList;
    receive({ type: 'showUnread', row: { kind: 'end', id: '1' }, requestId: 3 });
    await vi.waitFor(() =>
      expect(postMessage).toHaveBeenLastCalledWith({ type: 'unreadShown', requestId: 3 }),
    );
    expect(scroll).toHaveBeenCalledOnce();
    (window.document.querySelectorAll('#log button')[1] as HTMLButtonElement).click();
    const branch = postMessage.mock.lastCall?.[0];
    expect(branch.type).toBe('branch');
    expect(branch.text).toContain('最初の質問');
    expect(branch.text).toContain('返答');
    expect(branch.text).not.toContain('次の質問');
    expect(branch.text).not.toContain('処理内容');
    receive({ type: 'activity', busy: true, locked: false });
    const waitButton = () =>
      Array.from(window.document.querySelectorAll('button')).find((b) => b.textContent === '待機');
    await vi.waitFor(() => expect(waitButton()).toBeDefined());
    waitButton()!.click();
    await vi.waitFor(() => expect(input.value).toBe(''));
    expect(postMessage).toHaveBeenLastCalledWith({
      type: 'queue',
      text: '追加指示',
      model: 'm',
      mode: '',
    });
    receive({ type: 'queue', items: [{ id: 42, text: '追加指示' }] });
    await vi.waitFor(() => expect(window.document.querySelector('.queued-list')).not.toBeNull());
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'unqueue', index: 42 });
    receive({ type: 'queue', items: [] });
    receive({ type: 'insert', text: '追加指示' });
    await vi.waitFor(() => expect(input.value).toBe('追加指示'));
  } finally {
    window.close();
  }
});
