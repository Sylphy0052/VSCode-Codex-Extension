import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { expect, it, vi } from 'vitest';

it('子の操作と画像は親の発言を分けず、未読の移動先にもしない。終わった発言にはつながない', async () => {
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
    const say = (text: string) => receive({ type: 'chunk', role: 'agent', text });
    const child = () => receive({ type: 'chunk', role: 'tool', text: '子の処理', isChild: true });
    const replies = () =>
      Array.from(window.document.querySelectorAll('#log .agent .body'), (body) => body.textContent);

    say('返');
    child();
    receive({ type: 'image', url: 'data:image/png;base64,AA==', index: 0, isChild: true });
    say('答');
    receive({ type: 'end', operationId: '1' });
    child();
    say('次');
    await vi.waitFor(() => expect(replies()).toEqual(['返答', '次']));

    const reply = window.document.querySelector<HTMLElement>('#log .agent')!;
    const scroll = vi.fn();
    reply.scrollIntoView = scroll;
    reply.getClientRects = () => [new window.DOMRect()] as unknown as DOMRectList;
    receive({ type: 'showUnread', row: { kind: 'end', id: '1' }, requestId: 3 });
    await vi.waitFor(() => expect(scroll).toHaveBeenCalledOnce());
  } finally {
    window.close();
  }
});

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
    receive({ type: 'sent', text: '最初の質問', images: 0 });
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

    receive({ type: 'chunk', role: 'agent', text: '返答' });
    receive({ type: 'end', operationId: '1' });
    receive({ type: 'chunk', role: 'tool', text: '処理内容' });
    receive({ type: 'sent', text: '次の質問', images: 0 });
    await vi.waitFor(() => expect(window.document.querySelectorAll('#log button')).toHaveLength(4));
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

it('まだ残していない分岐元をタブの状態に保存し、残した後は状態文を消さずに外す（Issue #2721）', async () => {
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
    const setState = vi.fn();
    window.acquireVsCodeApi = () => ({ postMessage, setState });
    window.eval(bundle.outputFiles[0]!.text);
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: 'ready' }));
    const receive = (data: object) =>
      window.dispatchEvent(new window.MessageEvent('message', { data }));
    const target = { cwd: '/w', sessionId: 's2' };
    receive({
      type: 'state',
      state: { ...target, branchedFrom: 's1', models: [], modes: [], cliOnly: [] },
    });
    expect(setState).toHaveBeenLastCalledWith(
      expect.objectContaining({ ...target, branchedFrom: 's1' }),
    );
    receive({ type: 'status', text: '書き込みを止めました' });
    receive({ type: 'forkNoted' });
    expect(setState).toHaveBeenLastCalledWith(
      expect.objectContaining({ ...target, branchedFrom: undefined }),
    );
    await vi.waitFor(() =>
      expect(window.document.body.textContent).toContain('書き込みを止めました'),
    );
  } finally {
    window.close();
  }
});

it('保存先の空きの警告は、別のエラーや応答の終わりでは消えず、解消の知らせで消える（Issue #2850）', async () => {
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
    const alerts = () =>
      [...window.document.querySelectorAll('[role=alert]')].map((e) => e.textContent);
    receive({ type: 'state', state: { models: [], modes: [], cliOnly: [] } });
    receive({ type: 'storage', text: '空きがありません' });
    receive({ type: 'error', text: '送れません' });
    receive({ type: 'end' });
    await vi.waitFor(() => expect(alerts()).toEqual(['空きがありません', '送れません']));
    receive({ type: 'storage', text: '' });
    await vi.waitFor(() => expect(alerts()).toEqual(['送れません']));
  } finally {
    window.close();
  }
});

it('次の送信に付く指示の表示だけを変え、出ている案内は残す（Issue #2340）', async () => {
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
    const shown = () => window.document.body.textContent;
    receive({
      type: 'state',
      state: { models: [], modes: [], cliOnly: [], instructionHint: '古い指示の表示' },
    });
    receive({ type: 'status', text: '入力欄に戻しました' });
    await vi.waitFor(() => expect(shown()).toContain('入力欄に戻しました'));
    expect(shown()).toContain('古い指示の表示');

    receive({ type: 'instructionHint', text: '新しい指示の表示' });
    await vi.waitFor(() => expect(shown()).toContain('新しい指示の表示'));
    expect(shown()).not.toContain('古い指示の表示');
    expect(shown()).toContain('入力欄に戻しました');
  } finally {
    window.close();
  }
});
