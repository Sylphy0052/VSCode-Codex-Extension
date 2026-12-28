import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/** 復元パネルの結果の読み上げとフォーカス（Issue #2338）。部品だけをbundleしてJSDOMで動かす。 */
const bundle = buildSync({
  stdin: {
    contents: `
      import { h, render } from 'preact';
      import { RestorePanel } from './restorePanel';
      window.mount = (bridge) =>
        render(h(RestorePanel, { bridge, session: ${JSON.stringify({
          windowId: 'w1',
          provider: 'codex',
          threadId: 't1',
        })} }), document.body);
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

function mount(applyReply: object) {
  const dom = new JSDOM('<body></body>', { runScripts: 'outside-only' });
  const restore = vi.fn(async (_target: unknown, request: { op: string }) => {
    if (request.op === 'list')
      return {
        ok: true,
        restore: { kind: 'list', points: [{ messageId: 'm1', text: '発言', edits: 0 }] },
      };
    if (request.op === 'preview') return { ok: true, restore: { kind: 'preview', preview } };
    return applyReply;
  });
  const late: { fail?: (message: string) => void } = {};
  const onRestoreFailed = (_target: unknown, listener: (message: string) => void) => {
    late.fail = listener;
    return () => undefined;
  };
  dom.window.eval(bundle ?? '');
  (dom.window as unknown as { mount(bridge: object): void }).mount({ restore, onRestoreFailed });
  const doc = dom.window.document;
  const text = (role: string) => doc.querySelector(`[role="${role}"]`)?.textContent;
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
  const run = async () => {
    await press('会話とファイルを戻す');
    await press('影響を確かめる');
    await press('この内容で会話とファイルを戻す');
  };
  return { doc, text, press, run, late };
}

/** フォーカスが移った結果の欄の文。 */
const focusedText = (doc: Document) => doc.activeElement?.textContent;

describe('復元パネル', () => {
  it('成功はstatusで伝え、消えたボタンの代わりに結果へフォーカスを移す', async () => {
    const panel = mount({ ok: true, restore: { kind: 'done', message: '戻しました。' } });
    await panel.run();
    await vi.waitFor(() => expect(focusedText(panel.doc)).toBe('戻しました。'));
    expect([panel.text('status'), panel.text('alert')]).toEqual(['戻しました。', '']);
  });

  it('失敗はalertで伝える', async () => {
    const panel = mount({ ok: false, error: '戻せませんでした。' });
    await panel.run();
    await vi.waitFor(() => expect(focusedText(panel.doc)).toBe('戻せませんでした。'));
    expect([panel.text('status'), panel.text('alert')]).toEqual(['', '戻せませんでした。']);
  });

  it('後から届いた起動の失敗は、成功の文を置き換える', async () => {
    const panel = mount({ ok: true, restore: { kind: 'done', message: '戻しました。' } });
    await panel.run();
    await vi.waitFor(() => expect(panel.text('status')).toBe('戻しました。'));
    panel.late.fail?.('起動できませんでした。');
    await vi.waitFor(() => expect(panel.text('alert')).toBe('起動できませんでした。'));
    expect(panel.text('status')).toBe('');
  });

  it('閉じたら開くボタンへフォーカスを戻す', async () => {
    const panel = mount({ ok: true });
    await panel.press('会話とファイルを戻す');
    await panel.press('閉じる');
    await vi.waitFor(() => expect(focusedText(panel.doc)).toBe('会話とファイルを戻す'));
  });
});
