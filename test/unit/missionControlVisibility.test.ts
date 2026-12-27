import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 画面が見えている間だけ動くタイマー（Issue #2336）を、拡張側の通知から通して動かす。 */
const bundle = buildSync({
  stdin: {
    contents: `
      import { createBridge } from './bridge';
      import { visibleInterval, visibleTimeout } from './visibility';
      createBridge({ postMessage() {}, getState() {}, setState() {} }, window);
      Object.assign(window, { visibleInterval, visibleTimeout });
    `,
    loader: 'ts',
    resolveDir: path.resolve(__dirname, '../../src/webview/missionControl'),
  },
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
}).outputFiles[0]?.text;

type Start = (run: () => void, ms: number) => () => void;

function load() {
  const { window } = new JSDOM('<!DOCTYPE html>', {
    runScripts: 'outside-only',
    // 付けないと、画面が常に隠れている扱いになる
    pretendToBeVisual: true,
  });
  Object.assign(window, { setTimeout, clearTimeout, setInterval, clearInterval });
  window.eval(bundle ?? '');
  const { visibleInterval, visibleTimeout } = window as unknown as Record<
    'visibleInterval' | 'visibleTimeout',
    Start
  >;
  return {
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
});
