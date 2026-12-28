import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/** 復元パネルの結果の読み上げとフォーカス（Issue #2338）。拡張とのやりとりは実物のbridgeを通す。 */
const bundle = buildSync({
  stdin: {
    contents: `
      import { h, render } from 'preact';
      import { createBridge } from './bridge';
      import { RestorePanel } from './restorePanel';
      const bridge = createBridge(
        { postMessage: (m) => window.receive(m), getState() {}, setState() {} },
        window,
      );
      window.show = (threadId) =>
        render(
          h('div', null, h('input', { id: 'other' }),
            h(RestorePanel, { key: threadId, bridge, session: { windowId: 'w1', provider: 'codex', threadId } })),
          document.body,
        );
    `,
    resolveDir: path.resolve(__dirname, '../../src/webview/missionControl'),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
}).outputFiles[0]?.text;

const preview = {
  previewId: 'p1',
  messageId: 'm1',
  text: '発言',
  files: [],
  untracked: 0,
  blocked: [],
};
const LIST = '会話とファイルを戻す';
const PREVIEW = '影響を確かめる';
const APPLY = 'この内容で会話とファイルを戻す';
const FAILED = { ok: false, error: '戻せませんでした。' };
const DONE = { ok: true, restore: { kind: 'done', message: '戻しました。' } };

function mount(applyReply: object) {
  const { window } = new JSDOM('<body></body>', { runScripts: 'outside-only' });
  const doc = window.document;
  const posted: Array<Record<string, unknown>> = [];
  const deliver = (data: object) =>
    window.dispatchEvent(new window.MessageEvent('message', { data }));
  const held: { answer?: () => void } = {};
  const receive = (message: Record<string, unknown>) => {
    posted.push(message);
    if (message.type !== 'restore') return;
    const { op } = message.request as { op: string };
    const reply = (body: object) => deliver({ type: 'reply', seq: message.seq, ...body });
    if (op === 'apply') held.answer = () => reply(applyReply);
    else
      setTimeout(() =>
        reply({
          ok: true,
          restore:
            op === 'list'
              ? { kind: 'list', points: [{ messageId: 'm1', text: '発言', edits: 0 }] }
              : { kind: 'preview', preview },
        }),
      );
  };
  // 時間切れは10分後なので、画面のタイマーを控えて手で進める
  const heldTimers = new Map<number, () => void>();
  const setTimer = window.setTimeout.bind(window);
  const clearTimer = window.clearTimeout.bind(window);
  const setTimeoutOrHold = (run: () => void, ms = 0) => {
    if (ms < 60_000) return setTimer(run, ms);
    // 本物のタイマーの番号と重ならないよう、負の番号を使う
    const id = -1 - posted.length;
    heldTimers.set(id, run);
    return id;
  };
  const clearHeldTimeout = (id: number) => {
    if (!heldTimers.delete(id)) clearTimer(id);
  };
  Object.assign(window, {
    receive,
    setTimeout: setTimeoutOrHold,
    clearTimeout: clearHeldTimeout,
  });
  window.eval(bundle ?? '');
  let isActive = true;
  window.document.hasFocus = () => isActive;
  /** エディタなど別の場所へ移る。戻ると`focus`が届く。 */
  const leave = (): void => {
    isActive = false;
  };
  const comeBack = (): void => {
    isActive = true;
    window.dispatchEvent(new window.Event('focus'));
  };
  const show = (window as unknown as { show(threadId: string): void }).show;
  show('t1');
  const press = async (label: string) => {
    const button = await vi.waitFor(() => {
      const found = [...doc.querySelectorAll('button')].find(
        (b) => b.textContent === label && !b.disabled,
      );
      if (!found) throw new Error(`ボタンが無い: ${label}`);
      return found;
    });
    button.focus();
    button.click();
  };
  return {
    doc,
    deliver,
    show,
    press,
    leave,
    comeBack,
    text: (role: string) => doc.querySelector(`[role="${role}"]`)?.textContent,
    focused: () => doc.activeElement?.textContent,
    shown: () => posted.filter((m) => m.type === 'restoreShown'),
    /** 「戻す」を押し、返事を待たせる。`answer`で返す。 */
    apply: async () => {
      await press(LIST);
      await press(PREVIEW);
      await press(APPLY);
      await vi.waitFor(() => expect(held.answer).toBeDefined());
    },
    answer: () => held.answer?.(),
    expire: () => heldTimers.forEach((run) => run()),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('復元パネル', () => {
  it('成功はstatusで伝え、消えたボタンの代わりに結果へフォーカスを移す', async () => {
    const panel = mount(DONE);
    await panel.apply();
    panel.answer();
    await vi.waitFor(() => expect(panel.focused()).toBe('戻しました。'));
    expect([panel.text('status'), panel.text('alert')]).toEqual(['戻しました。', '']);
    expect(panel.shown()).toEqual([]);
  });

  it('失敗はalertで伝え、表示したと拡張へ答える', async () => {
    const panel = mount(FAILED);
    await panel.apply();
    panel.answer();
    await vi.waitFor(() => expect(panel.focused()).toBe('戻せませんでした。'));
    expect([panel.text('status'), panel.text('alert')]).toEqual(['', '戻せませんでした。']);
    expect(panel.shown()).toEqual([{ type: 'restoreShown', previewId: 'p1' }]);
  });

  it('待つ間に別の会話へ切り替えたら、表示したと答えない', async () => {
    const panel = mount(FAILED);
    await panel.apply();
    panel.show('t2');
    panel.answer();
    await settle();
    expect(panel.text('alert')).toBe('');
    expect(panel.shown()).toEqual([]);
  });

  it('返事が来ないまま時間切れになったら、表示したと答えない', async () => {
    const panel = mount(FAILED);
    await panel.apply();
    panel.expire();
    await vi.waitFor(() => expect(panel.text('alert')).toBe('拡張機能から応答がありませんでした'));
    expect(panel.shown()).toEqual([]);
  });

  it('待つ間に他の場所へ移っていれば、フォーカスを奪わない', async () => {
    const panel = mount(FAILED);
    await panel.apply();
    panel.doc.getElementById('other')?.focus();
    panel.answer();
    await vi.waitFor(() => expect(panel.text('alert')).toBe('戻せませんでした。'));
    expect(panel.doc.activeElement?.id).toBe('other');
  });

  it('別の場所で入力している間は奪わず、戻ってきたら結果へ移す', async () => {
    const panel = mount(FAILED);
    await panel.apply();
    // 実際の画面では、無効になったボタンからフォーカスが外れる
    (panel.doc.activeElement as HTMLElement).blur();
    panel.leave();
    panel.answer();
    await vi.waitFor(() => expect(panel.text('alert')).toBe('戻せませんでした。'));
    await settle();
    expect(panel.doc.activeElement).toBe(panel.doc.body);
    panel.comeBack();
    expect(panel.focused()).toBe('戻せませんでした。');
  });

  it('影響を確かめた後は、押したボタンに残る', async () => {
    const panel = mount(DONE);
    await panel.press(LIST);
    await panel.press(PREVIEW);
    // 実際の画面では、無効になったボタンからフォーカスが外れる
    (panel.doc.activeElement as HTMLElement).blur();
    await vi.waitFor(() => expect(panel.focused()).toBe(PREVIEW));
  });

  it('後から届いた起動の失敗は、同じ会話のものだけが成功の文を置き換える', async () => {
    const panel = mount(DONE);
    await panel.apply();
    panel.answer();
    await vi.waitFor(() => expect(panel.text('status')).toBe('戻しました。'));
    const failure = { type: 'restoreFailed', provider: 'codex', message: '起動できませんでした。' };
    panel.deliver({ ...failure, threadId: 't2' });
    panel.deliver({ ...failure, provider: 'claude', threadId: 't1' });
    await settle();
    expect(panel.text('status')).toBe('戻しました。');
    panel.deliver({ ...failure, threadId: 't1' });
    await vi.waitFor(() => expect(panel.text('alert')).toBe('起動できませんでした。'));
    expect(panel.text('status')).toBe('');
  });

  it('閉じたら開くボタンへフォーカスを戻す', async () => {
    const panel = mount(DONE);
    await panel.press(LIST);
    await panel.press('閉じる');
    await vi.waitFor(() => expect(panel.focused()).toBe(LIST));
  });
});
