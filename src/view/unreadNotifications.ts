import type * as vscode from 'vscode';
import type { ConversationTarget } from '../provider/conversation';

type Row = { kind: 'item' | 'approval' | 'prompt' | 'end'; id: string };
type Panel = Pick<
  vscode.WebviewPanel,
  'visible' | 'reveal' | 'webview' | 'onDidChangeViewState' | 'onDidDispose'
>;

interface Notice {
  panel: Panel;
  target: ConversationTarget;
  row: Row;
  current: () => boolean;
  markRead: (() => void) | undefined;
}

interface OpenResult {
  notificationId: number;
  target: ConversationTarget;
  opened: boolean;
}

/** 拡張ホストごとに1個。別ウィンドウのSession Hubや履歴からタブを作り直さない。 */
export class UnreadNotifications {
  private sequence = 0;
  private generation = 0;
  private request = 0;
  // 閉じたタブを探索対象から外しても既読にしない。タブの破棄後は参照を残さない。
  private readonly panels = new Set<Panel>();
  private readonly notices = new WeakMap<Panel, Map<number, Notice>>();
  private failedThisCycle = new WeakSet<Notice>();
  private pending?: { panel: Panel; result: Promise<OpenResult> } | undefined;

  constructor(readonly windowId: string) {}

  /** CORE接続前は実際のタブを起動世代とアカウントの境界にする。 */
  bind(
    panel: Panel,
    provider: ConversationTarget['provider'],
    rootId: string,
    session: () => string | undefined,
  ) {
    const generation = ++this.generation;
    const seen = new Set<string>();
    const inbox = new Map<number, Notice>();
    this.notices.set(panel, inbox);
    let closed = false;
    panel.onDidDispose(() => {
      closed = true;
      this.panels.delete(panel);
    });
    return (row: Row, markRead?: () => void, turnId?: string) => {
      const sessionId = session();
      if (closed || !sessionId) return;
      const key = JSON.stringify([sessionId, turnId, row.kind, row.id]);
      if (seen.has(key)) return;
      seen.add(key);
      if (panel.visible) return;
      const target: ConversationTarget = {
        provider,
        sessionId,
        windowId: this.windowId,
        rootId,
        generation,
        environmentId: this.windowId,
        accountRef: 'panel-' + String(generation),
      };
      this.panels.add(panel);
      inbox.set(++this.sequence, {
        panel,
        target,
        row,
        markRead,
        current: () => !closed && session() === sessionId,
      });
    };
  }

  moving(panel: Panel): boolean {
    return this.pending?.panel === panel;
  }

  isUnread(panel: Panel, notificationId: number): boolean {
    return this.notices.get(panel)?.has(notificationId) === true;
  }

  clear(panel: Panel, match: (row: Row) => boolean = () => true): void {
    const inbox = this.notices.get(panel);
    if (!inbox) return;
    for (const [id, notice] of inbox) {
      if (match(notice.row)) inbox.delete(id);
    }
    if (!inbox.size) this.panels.delete(panel);
  }

  openUnread(windowId: string, cursor = Infinity): Promise<OpenResult | undefined> {
    if (windowId !== this.windowId) return Promise.resolve(undefined);
    if (this.pending) return this.pending.result;
    const useRetryCycle = cursor === Infinity;
    let latest: [number, Notice] | undefined;
    let latestUntried: [number, Notice] | undefined;
    for (const panel of this.panels) {
      for (const pair of this.notices.get(panel) ?? []) {
        if (pair[0] < cursor && pair[1].current()) {
          if (pair[0] > (latest?.[0] ?? 0)) latest = pair;
          if (!this.failedThisCycle.has(pair[1]) && pair[0] > (latestUntried?.[0] ?? 0)) {
            latestUntried = pair;
          }
        }
      }
    }
    if (!latest) return Promise.resolve(undefined);
    // 未試行の通知を新着から選び、一巡したら最新の未読を再試行する。
    if (useRetryCycle && !latestUntried) this.failedThisCycle = new WeakSet();
    const [notificationId, notice] = (useRetryCycle ? latestUntried : undefined) ?? latest;
    // revealが同期的に表示イベントを起こしても通常の既読処理を先に走らせない。
    const result = Promise.resolve()
      .then(async () => {
        const opened =
          this.isUnread(notice.panel, notificationId) &&
          notice.current() &&
          (await this.reveal(notice)) &&
          notice.current() &&
          notice.panel.visible &&
          this.isUnread(notice.panel, notificationId);
        if (opened) {
          const inbox = this.notices.get(notice.panel)!;
          inbox.delete(notificationId);
          if (!inbox.size) this.panels.delete(notice.panel);
          notice.markRead?.();
        } else if (useRetryCycle) {
          this.failedThisCycle.add(notice);
        }
        return { notificationId, target: notice.target, opened };
      })
      .finally(() => {
        this.pending = undefined;
      });
    this.pending = { panel: notice.panel, result };
    return result;
  }

  private reveal({ panel, row }: Notice): Promise<boolean> {
    const requestId = ++this.request;
    return new Promise((resolve) => {
      const listeners: vscode.Disposable[] = [];
      const finish = (opened: boolean) => {
        clearTimeout(timer);
        for (const listener of listeners) listener.dispose();
        resolve(opened);
      };
      const timer = setTimeout(() => finish(false), 5000);
      let sent = false;
      const send = () => {
        if (panel.visible && !sent) {
          sent = true;
          void panel.webview.postMessage({ type: 'showUnread', requestId, row }).then(
            () => undefined,
            () => finish(false),
          );
        }
      };
      try {
        listeners.push(panel.onDidDispose(() => finish(false)));
        listeners.push(
          panel.onDidChangeViewState(() => {
            if (panel.visible) send();
            else if (sent) finish(false);
          }),
        );
        listeners.push(
          panel.webview.onDidReceiveMessage((message: unknown) => {
            if (!message || typeof message !== 'object' || !('type' in message)) return;
            if (message.type === 'ready') {
              sent = false;
              send();
            }
            if (
              sent &&
              message.type === 'unreadShown' &&
              'requestId' in message &&
              message.requestId === requestId
            ) {
              finish(panel.visible);
            }
          }),
        );
        panel.reveal();
        send();
      } catch {
        // reveal直前に閉じたタブはVS Codeが例外を返す。
        finish(false);
      }
    });
  }
}
