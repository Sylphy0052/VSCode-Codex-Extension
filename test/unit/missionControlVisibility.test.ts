import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 画面が見えている間だけ動くタイマー（Issue #2336）を、拡張側の通知から通して動かす。 */
const bundle = buildSync({
  stdin: {
    contents: `
      import { h, render } from 'preact';
      import { createBridge } from './bridge';
      import { SideQuestionForm } from './extras';
      import { SpanExportSection } from './spanExport';
      import { visibleInterval, visibleTimeout } from './visibility';
      createBridge({ postMessage() {}, getState() {}, setState() {} }, window);
      const show = (view, props) => render(h(view, props), document.body);
      Object.assign(window, {
        visibleInterval,
        visibleTimeout,
        showSpanExport: (props) => show(SpanExportSection, props),
        showSideQuestion: (props) => show(SideQuestionForm, props),
      });
    `,
    loader: 'ts',
    resolveDir: path.resolve(__dirname, '../../src/webview/missionControl'),
  },
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
}).outputFiles[0]?.text;

type Start = (run: () => void, ms: number) => () => void;
type Show = (props: unknown) => void;

function load() {
  const { window } = new JSDOM('<!DOCTYPE html>', {
    runScripts: 'outside-only',
    // 付けないと、画面が常に隠れている扱いになる
    pretendToBeVisual: true,
  });
  Object.assign(window, { setTimeout, clearTimeout, setInterval, clearInterval });
  window.eval(bundle ?? '');
  const { visibleInterval, visibleTimeout, showSpanExport, showSideQuestion } =
    window as unknown as Record<'visibleInterval' | 'visibleTimeout', Start> &
      Record<'showSpanExport' | 'showSideQuestion', Show>;
  return {
    window,
    showSpanExport,
    showSideQuestion,
    visibleInterval,
    visibleTimeout,
    /** 拡張側の`visibility`が届いたのと同じ状態にする。 */
    notify: (visible: boolean) =>
      window.dispatchEvent(
        new window.MessageEvent('message', { data: { type: 'visibility', visible } }),
      ),
    /** ブラウザーのタブを隠す・戻す。 */
    setTabHidden: (hidden: boolean) => {
      Object.defineProperty(window.document, 'hidden', { value: hidden, configurable: true });
      window.document.dispatchEvent(new window.Event('visibilitychange'));
    },
  };
}

describe('画面が見えている間だけ動くタイマー（Issue #2336）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('間隔の呼び出しは、見えない間は止まり、見えた時点で1回だけ呼んでから続く', () => {
    const { visibleInterval, notify } = load();
    const run = vi.fn();
    visibleInterval(run, 1_000);
    vi.advanceTimersByTime(1_000);
    expect(run).toHaveBeenCalledTimes(1);

    notify(false);
    vi.advanceTimersByTime(5_000);
    expect(run).toHaveBeenCalledTimes(1);

    notify(true);
    expect(run).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1_000);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('回を飛ばさないうちに戻ったら、余分に呼ばない', () => {
    const { visibleInterval, notify } = load();
    const run = vi.fn();
    visibleInterval(run, 1_000);
    notify(false);
    vi.advanceTimersByTime(500);
    notify(true);
    expect(run).not.toHaveBeenCalled();
  });

  it('1回だけの呼び出しは、期限に見えなければ見えた時点まで待ち、2回は呼ばない', () => {
    const { visibleTimeout, notify } = load();
    const run = vi.fn();
    visibleTimeout(run, 1_000);
    notify(false);
    vi.advanceTimersByTime(5_000);
    expect(run).not.toHaveBeenCalled();

    notify(true);
    notify(false);
    notify(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each(['visibleInterval', 'visibleTimeout'] as const)(
    '%sは、見えない間に止めたら、見えても呼ばない',
    (name) => {
      const view = load();
      const run = vi.fn();
      const stop = view[name](run, 1_000);
      view.notify(false);
      vi.advanceTimersByTime(5_000);
      stop();
      view.notify(true);
      vi.advanceTimersByTime(5_000);
      expect(run).not.toHaveBeenCalled();
    },
  );

  it('ブラウザーのタブと拡張側の通知の、どちらかが隠れていれば呼ばない', () => {
    const { visibleInterval, notify, setTabHidden } = load();
    const run = vi.fn();
    visibleInterval(run, 1_000);
    notify(false);
    setTabHidden(true);
    vi.advanceTimersByTime(1_000);
    notify(true);
    expect(run).not.toHaveBeenCalled();
    setTabHidden(false);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('画面の定期の取り直しは、見えない間は止まり、見えた時点で取り直す', async () => {
    const { showSpanExport, notify } = load();
    const spanExport = vi.fn(async () => ({ ok: false }));
    showSpanExport({ bridge: { spanExport } });
    await vi.advanceTimersByTimeAsync(100);
    expect(spanExport).toHaveBeenCalledTimes(1);

    notify(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(spanExport).toHaveBeenCalledTimes(1);
    notify(true);
    expect(spanExport).toHaveBeenCalledTimes(2);
  });

  it('脇道の質問の答えは、期限で捨てられる前に、見えない間も取りに行く', async () => {
    const { window, showSideQuestion, notify } = load();
    const question = { id: 'q', question: '質問', status: 'running' };
    const request = vi.fn(async (_session: unknown, { action }: { action: string }) => ({
      ok: true,
      sideQuestion:
        action === 'sideQuestion' ? question : { ...question, status: 'done', answer: '答え' },
    }));
    showSideQuestion({ session: { key: 's' }, bridge: { request } });
    const input = window.document.querySelector('textarea');
    if (input === null) throw new Error('入力欄が無い');
    input.value = '質問';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(100);
    window.document.querySelector('button')?.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(window.document.body.textContent).toContain('考え中');

    notify(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(window.document.body.textContent).toContain('答え');
  });
});
