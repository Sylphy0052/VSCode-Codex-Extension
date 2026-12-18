import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { panelIdlePort, whenIdle, type IdlePanel } from '../../src/view/whenIdle';

function makePanel(): IdlePanel & { state: { busy: boolean; queued: unknown[] } } {
  const state = { busy: false, queued: [] as unknown[] };
  return { state, disposed: false, session: { getState: () => state }, stateListeners: [] };
}

function notify(panel: IdlePanel): void {
  for (const listener of [...panel.stateListeners]) listener(undefined as never);
}

function watch(panel: IdlePanel, isListed: () => boolean = () => true) {
  const onIdle = vi.fn();
  const onClosed = vi.fn();
  const wait = whenIdle(panelIdlePort(panel, isListed), { onIdle, onClosed });
  return { onIdle, onClosed, wait };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('whenIdle（Issue #2622）', () => {
  it('既に待機中なら次のティックで1回だけ呼び、購読を残さない', () => {
    const panel = makePanel();
    const { onIdle, onClosed } = watch(panel);
    expect(onIdle).not.toHaveBeenCalled();
    vi.runAllTimers();
    notify(panel);
    vi.runAllTimers();
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(onClosed).not.toHaveBeenCalled();
    expect(panel.stateListeners).toHaveLength(0);
  });

  it('応答中と送信待ちの間は呼ばない', () => {
    const panel = makePanel();
    panel.state.busy = true;
    const { onIdle } = watch(panel);
    vi.runAllTimers();
    panel.state.busy = false;
    panel.state.queued = ['次の送信'];
    notify(panel);
    vi.runAllTimers();
    expect(onIdle).not.toHaveBeenCalled();
    panel.state.queued = [];
    notify(panel);
    vi.runAllTimers();
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('ターンの完了通知の中で次の送信が始まったら、まだ待つ', () => {
    const panel = makePanel();
    panel.state.busy = true;
    const { onIdle } = watch(panel);
    vi.runAllTimers();
    panel.state.busy = false;
    notify(panel);
    panel.state.busy = true;
    vi.runAllTimers();
    expect(onIdle).not.toHaveBeenCalled();
  });

  it('閉じた会話ではonClosedだけを1回呼ぶ', () => {
    const closed = makePanel();
    closed.disposed = true;
    const first = watch(closed);
    vi.runAllTimers();
    expect(first.onClosed).toHaveBeenCalledTimes(1);
    expect(first.onIdle).not.toHaveBeenCalled();

    const second = watch(makePanel(), () => false);
    second.wait.notifyClosed();
    second.wait.notifyClosed();
    vi.runAllTimers();
    expect(second.onClosed).toHaveBeenCalledTimes(1);
    expect(second.onIdle).not.toHaveBeenCalled();
  });

  it('取り消した後はどちらも呼ばない', () => {
    const panel = makePanel();
    const { onIdle, onClosed, wait } = watch(panel);
    wait.cancel();
    wait.notifyClosed();
    vi.runAllTimers();
    expect(onIdle).not.toHaveBeenCalled();
    expect(onClosed).not.toHaveBeenCalled();
    expect(panel.stateListeners).toHaveLength(0);
  });
});
