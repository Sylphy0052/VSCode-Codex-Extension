import { describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { window } from '../mocks/vscode';
import { UnreadNotifications } from '../../src/view/unreadNotifications';
import type { ConversationTarget } from '../../src/provider/conversation';

function tab(index: UnreadNotifications, provider: ConversationTarget['provider']) {
  const panel = window.createWebviewPanel(provider, provider, 1);
  panel.simulateVisibilityChange(false);
  const read = vi.fn();
  const session = { id: 'same' };
  const notify = index.bind(
    panel as unknown as vscode.WebviewPanel,
    provider,
    'root',
    () => session.id,
  );
  const receive = () =>
    notify({ kind: provider === 'antigravity' ? 'end' : 'item', id: 'row' }, read, 'turn');
  function shown(requestId: number) {
    panel.webview.simulateMessage({ type: 'unreadShown', requestId });
  }
  return { panel, read, receive, shown, session, notify };
}

describe('F046 最新の未読通知', () => {
  it('同じ会話IDの3タブを作成順と異なる順で通知し、再配信を除いて最新から表示する', async () => {
    const index = new UnreadNotifications('w');
    const claude = tab(index, 'claude');
    const codex = tab(index, 'codex');
    const agy = tab(index, 'antigravity');
    codex.receive();
    agy.receive();
    claude.receive();
    codex.receive();
    expect(await index.openUnread('other')).toBeUndefined();
    let request = 0;
    for (const t of [claude, agy, codex]) {
      const result = index.openUnread('w');
      expect(index.openUnread('w')).toBe(result);
      await Promise.resolve();
      expect(t.panel.revealCount).toBe(1);
      t.panel.simulateVisibilityChange(true);
      expect(t.panel.webview.sent).toEqual([
        {
          type: 'showUnread',
          requestId: ++request,
          row: {
            kind: t === agy ? 'end' : 'item',
            id: 'row',
          },
        },
      ]);
      t.shown(request - 1);
      expect(t.read).not.toHaveBeenCalled();
      t.shown(request);
      t.shown(request);
      expect(await result).toMatchObject({
        notificationId: 4 - request,
        opened: true,
        target: { sessionId: 'same', windowId: 'w', provider: t.panel.viewType },
      });
      expect(t.read).toHaveBeenCalledTimes(1);
    }
    expect(await index.openUnread('w')).toBeUndefined();
  });

  it.each(['claude', 'codex', 'antigravity'] as const)(
    '%sの移動先が閉じても既読にせず、別窓へ移動しない',
    async (provider) => {
      const index = new UnreadNotifications('w');
      const local = tab(index, provider);
      const other = tab(new UnreadNotifications('other'), provider);
      local.receive();
      other.receive();
      const result = index.openUnread('w');
      await Promise.resolve();
      local.panel.simulateVisibilityChange(true);
      local.panel.dispose();
      local.shown(1);
      expect(await result).toMatchObject({ opened: false });
      expect(local.read).not.toHaveBeenCalled();
      expect(index.isUnread(local.panel as unknown as vscode.WebviewPanel, 1)).toBe(true);
      expect(other.panel.revealCount).toBe(0);
      expect(await index.openUnread('w')).toBeUndefined();
    },
  );

  it('表示できなかった行の再試行で、前の要求や別タブからの応答を適用しない', async () => {
    const index = new UnreadNotifications('w');
    const local = tab(index, 'codex');
    const other = tab(index, 'claude');
    local.receive();
    const first = index.openUnread('w');
    await Promise.resolve();
    local.panel.simulateVisibilityChange(true);
    local.panel.simulateVisibilityChange(false);
    expect(await first).toMatchObject({ opened: false });
    const retry = index.openUnread('w');
    await Promise.resolve();
    local.panel.simulateVisibilityChange(true);
    local.shown(1);
    other.shown(2);
    await Promise.resolve();
    expect(local.read).not.toHaveBeenCalled();
    local.shown(2);
    expect(await retry).toMatchObject({ notificationId: 1, opened: true });
    expect(local.read).toHaveBeenCalledTimes(1);
  });

  it('失敗した通知を未読に保ち、新着と古い通知を開いてから再試行する', async () => {
    const index = new UnreadNotifications('w');
    const a = tab(index, 'codex');
    const b = tab(index, 'antigravity');
    const c = tab(index, 'claude');
    const d = tab(index, 'codex');
    a.receive();
    b.receive();
    c.receive();

    const first = index.openUnread('w');
    await Promise.resolve();
    c.panel.simulateVisibilityChange(true);
    c.panel.simulateVisibilityChange(false);
    expect(await first).toMatchObject({ notificationId: 3, opened: false });
    expect([a, b, c, d].map((t) => t.panel.revealCount)).toEqual([0, 0, 1, 0]);

    d.receive();
    for (const [t, notificationId, requestId] of [
      [d, 4, 2],
      [b, 2, 3],
      [a, 1, 4],
    ] as const) {
      const result = index.openUnread('w');
      await Promise.resolve();
      t.panel.simulateVisibilityChange(true);
      t.shown(requestId);
      expect(await result).toMatchObject({ notificationId, opened: true });
      expect(t.read).toHaveBeenCalledTimes(1);
      expect(c.read).not.toHaveBeenCalled();
      expect(index.isUnread(c.panel as unknown as vscode.WebviewPanel, 3)).toBe(true);
    }
    expect([a, b, c, d].map((t) => t.panel.revealCount)).toEqual([1, 1, 1, 1]);

    const retry = index.openUnread('w');
    await Promise.resolve();
    c.panel.simulateVisibilityChange(true);
    c.shown(5);
    expect(await retry).toMatchObject({ notificationId: 3, opened: true });
    expect(c.read).toHaveBeenCalledTimes(1);
    expect(await index.openUnread('w')).toBeUndefined();
  });

  it('同じ会話の承認と質問は、表示した通知だけを既読にする', async () => {
    const index = new UnreadNotifications('w');
    const t = tab(index, 'claude');
    t.notify({ kind: 'approval', id: 'tool' });
    t.notify({ kind: 'prompt', id: 'question' });
    const latest = index.openUnread('w');
    await Promise.resolve();
    t.panel.simulateVisibilityChange(true);
    t.shown(1);
    expect(await latest).toMatchObject({ notificationId: 2, opened: true });
    const previous = index.openUnread('w', 2);
    await Promise.resolve();
    t.shown(2);
    expect(await previous).toMatchObject({ notificationId: 1, opened: true });
    expect(t.panel.webview.sent).toEqual([
      { type: 'showUnread', requestId: 1, row: { kind: 'prompt', id: 'question' } },
      { type: 'showUnread', requestId: 2, row: { kind: 'approval', id: 'tool' } },
    ]);
  });

  it('移動中に会話が変わった場合は既読にせず、削除済みのタブを飛ばす', async () => {
    const index = new UnreadNotifications('w');
    const local = tab(index, 'claude');
    const deleted = tab(index, 'codex');
    local.receive();
    deleted.receive();
    deleted.panel.dispose();
    const result = index.openUnread('w');
    await Promise.resolve();
    local.panel.simulateVisibilityChange(true);
    local.session.id = 'new';
    local.shown(1);
    expect(await result).toMatchObject({ notificationId: 1, opened: false });
    expect(local.read).not.toHaveBeenCalled();
    expect(deleted.panel.revealCount).toBe(0);
  });
});
