import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/log';
import type { McConfigSyncPort } from '../../src/view/missionControlConfigSync';
import { checkWebMessage } from '../../src/view/missionControlWebPolicy';
import { MissionControlViewManager } from '../../src/view/missionControlView';
import type { McSnapshot } from '../../src/webview/missionControl/protocol';
import { __mock, Uri, type FakeWebviewPanel } from '../mocks/vscode';

const log: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};

const snapshot = (): McSnapshot => ({
  now: 0,
  windowId: '11111111-1111-4111-8111-111111111111',
  repos: [],
  sessions: [],
  stallMs: 300_000,
  pending: [],
});

function open(port: McConfigSyncPort | undefined) {
  const view = new MissionControlViewManager(
    snapshot,
    vi.fn(),
    Uri.file('/ext') as never,
    log,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    port,
  );
  view.show();
  return { view, panel: __mock.lastCreatedPanel() as FakeWebviewPanel };
}

describe('設定の同期の拡張ホスト側（Issue #2414）', () => {
  it('不正なCLI名・同じCLI・形の崩れた選択は、ポートへ渡さず断る', async () => {
    const port: McConfigSyncPort = {
      preview: vi.fn().mockResolvedValue({ ok: false, error: 'x' }),
      apply: vi.fn(),
    };
    const { view, panel } = open(port);
    panel.webview.simulateMessage({ type: 'configSyncPreview', seq: 1, from: 'x', to: 'codex' });
    panel.webview.simulateMessage({
      type: 'configSyncPreview',
      seq: 2,
      from: 'codex',
      to: 'codex',
    });
    panel.webview.simulateMessage({
      type: 'configSyncApply',
      seq: 3,
      from: 'claude',
      to: 'codex',
      destVersion: 'v',
      selectedIds: [1],
    });
    for (const seq of [1, 2, 3]) {
      expect(panel.webview.sent.find((m) => (m as { seq?: number }).seq === seq)).toMatchObject({
        type: 'reply',
        ok: false,
      });
    }
    expect(port.preview).not.toHaveBeenCalled();
    expect(port.apply).not.toHaveBeenCalled();
    view.dispose();
  });

  it('正しい要求はポートへ渡し、結果を返す。staleは画面へ伝える', async () => {
    const port: McConfigSyncPort = {
      preview: vi.fn().mockResolvedValue({ ok: true, preview: { items: [] } }),
      apply: vi.fn().mockResolvedValue({ ok: false, error: '変わりました', stale: true }),
    };
    const { view, panel } = open(port);
    panel.webview.simulateMessage({
      type: 'configSyncPreview',
      seq: 1,
      from: 'claude',
      to: 'codex',
    });
    await vi.waitFor(() =>
      expect(panel.webview.sent.at(-1)).toMatchObject({
        seq: 1,
        ok: true,
        configSyncPreview: { items: [] },
      }),
    );
    panel.webview.simulateMessage({
      type: 'configSyncApply',
      seq: 2,
      from: 'claude',
      to: 'codex',
      destVersion: 'v',
      selectedIds: ['mcp:a'],
    });
    await vi.waitFor(() =>
      expect(panel.webview.sent.at(-1)).toMatchObject({ seq: 2, ok: false, stale: true }),
    );
    view.dispose();
  });

  it('ポート無しの画面では断る。ブラウザー版からは受けない', () => {
    const { view, panel } = open(undefined);
    panel.webview.simulateMessage({
      type: 'configSyncPreview',
      seq: 1,
      from: 'claude',
      to: 'codex',
    });
    expect(panel.webview.sent.at(-1)).toMatchObject({ seq: 1, ok: false });
    expect(checkWebMessage({ type: 'configSyncPreview', seq: 1 }).allowed).toBe(false);
    expect(checkWebMessage({ type: 'configSyncApply', seq: 1 }).allowed).toBe(false);
    view.dispose();
  });
});
