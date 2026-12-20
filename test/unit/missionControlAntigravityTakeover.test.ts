import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/log';
import { MissionControlViewManager } from '../../src/view/missionControlView';
import type { McSnapshot } from '../../src/webview/missionControl/protocol';
import { __mock, Uri, type FakeWebviewPanel } from '../mocks/vscode';

const log: Logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as never;
const here = '11111111-1111-4111-8111-111111111111';
const there = '22222222-2222-4222-8222-222222222222';
const snapshot = (): McSnapshot => ({
  now: 0,
  windowId: here,
  repos: [],
  sessions: [],
  stallMs: 300_000,
  pending: [],
});

describe('Antigravityの担当CLIの交代の口（Issue #2428）', () => {
  function open(place: (id: string) => string | undefined) {
    const takeovers = {
      status: vi.fn(() => ({ state: 'idle' as const, outcome: undefined })),
      draft: vi.fn(),
      transfer: vi.fn(),
      cancel: vi.fn(),
      recheck: vi.fn(),
      release: vi.fn(),
    };
    const antigravityPlace = vi.fn(place);
    const view = new MissionControlViewManager(
      snapshot,
      vi.fn(async () => ({ ok: false })),
      Uri.file('/ext') as never,
      log,
      undefined,
      {
        takeover: {
          takeovers,
          antigravityPlace,
          identify: () => ({ displayName: undefined, rootLabel: 'WSL' }),
        },
      } as never,
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    panel.webview.simulateMessage({ type: 'ready' });
    const ask = async (seq: number, to: Record<string, unknown>) => {
      panel.webview.simulateMessage({ type: 'takeover', seq, ...to, request: { op: 'status' } });
      await new Promise((resolve) => setImmediate(resolve));
      return (panel.webview.sent as Array<Record<string, unknown>>).find(
        (m) => m.type === 'reply' && m.seq === seq,
      );
    };
    return { view, ask, takeovers, antigravityPlace };
  }
  const target = { windowId: here, provider: 'antigravity', threadId: 'a1' };
  const unavailable = { ok: true, takeover: { kind: 'unavailable' } };

  it('自分のウィンドウで、作業フォルダーが分かる会話だけが交代の口へ進む', async () => {
    const { view, ask, takeovers, antigravityPlace } = open(() => '/w/r');
    expect(await ask(1, target)).toMatchObject({
      takeover: { kind: 'view', view: { place: '/w/r' } },
    });
    expect(antigravityPlace).toHaveBeenCalledWith('a1');
    expect(takeovers.status).toHaveBeenCalledWith({ provider: 'antigravity', sessionId: 'a1' });
    view.dispose();
  });

  it('作業フォルダーが分からない会話は使えない', async () => {
    const { view, ask, takeovers } = open(() => undefined);
    expect(await ask(1, target)).toMatchObject(unavailable);
    expect(takeovers.status).not.toHaveBeenCalled();
    view.dispose();
  });

  it('別ウィンドウ・不正な会話IDは、場所を引かずに使えない', async () => {
    const { view, ask, takeovers, antigravityPlace } = open(() => '/w/r');
    const cases: Array<Record<string, unknown>> = [
      { ...target, windowId: there },
      { ...target, windowId: undefined },
      { ...target, threadId: '' },
      { ...target, threadId: 42 },
      { ...target, threadId: undefined },
      { ...target, threadId: 'a\nb' },
      { ...target, threadId: 'a\rb' },
      { ...target, threadId: 'x'.repeat(257) },
    ];
    let seq = 10;
    for (const c of cases) expect(await ask(seq++, c)).toMatchObject(unavailable);
    expect(antigravityPlace).not.toHaveBeenCalled();
    expect(takeovers.status).not.toHaveBeenCalled();
    view.dispose();
  });

  it('会話IDは256文字ちょうどまで通る', async () => {
    const { view, ask, antigravityPlace } = open(() => '/w/r');
    const id = 'x'.repeat(256);
    expect(await ask(1, { ...target, threadId: id })).toMatchObject({
      takeover: { kind: 'view' },
    });
    expect(antigravityPlace).toHaveBeenCalledWith(id);
    view.dispose();
  });

  it('場所を引く口が無い画面は使えない', async () => {
    const view = new MissionControlViewManager(
      snapshot,
      vi.fn(async () => ({ ok: false })),
      Uri.file('/ext') as never,
      log,
      undefined,
      {
        takeover: {
          takeovers: { status: vi.fn() },
          identify: () => ({ displayName: undefined, rootLabel: 'WSL' }),
        },
      } as never,
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    panel.webview.simulateMessage({ type: 'ready' });
    panel.webview.simulateMessage({
      type: 'takeover',
      seq: 1,
      ...target,
      request: { op: 'status' },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(
      (panel.webview.sent as Array<Record<string, unknown>>).find((m) => m.seq === 1),
    ).toMatchObject(unavailable);
    view.dispose();
  });
});
