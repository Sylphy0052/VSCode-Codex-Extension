import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import {
  frontOf,
  noticesOf,
  noticeText,
  withoutLinks,
  type Notice,
  type NoticeMark,
} from '../core/notices';
import type { Overview } from '../core/overview';
import type { Board } from '../shared/model';
import type { BoardWatch } from './boardWatch';
import type { ConversationHub } from './hub';

/** この間に重なった分を、1つの通知にまとめる。 */
export const GROUP_MS = 3_000;
/** 前のウィンドウが知らせないとき、ほかのウィンドウが代わるまでの時間。 */
export const TAKEOVER_MS = 10_000;

export interface NotifierOptions {
  hub: ConversationHub;
  watch: BoardWatch;
  /** このウィンドウの画面に、その1件が出ているか。 */
  isShowing(notice: Notice): boolean;
  openNow(row: string): void;
  openChat(conversationId: string): void;
  pickChat(): void;
}

/** 承認・質問・停止・終了を知らせる。利用者が最後に前へ出したウィンドウが、1件につき1回だけ出す。 */
export class Notifier {
  /** 知らせたか、知らせないと決めた物。 */
  private readonly settled = new Set<string>();
  /** 知らせる前の物と、見つけた時。時計が直されても待ちが延びないように、起動からの時間で測る。 */
  private readonly pending = new Map<string, { notice: Notice; at: number }>();
  private timer: NodeJS.Timeout | undefined;
  /** 起動した時に、もう終わっていた会話と、その終わった時刻。最初の記録を読むまでは無い。 */
  private endedBefore: ReadonlyMap<string, string> | undefined;
  private hasWarned = false;

  constructor(private readonly options: NotifierOptions) {
    options.watch.observe((overview, board) => this.update(overview, board));
  }

  dispose(): void {
    clearTimeout(this.timer);
  }

  private update(overview: Overview, board: Board): void {
    this.endedBefore ??= new Map(
      overview.conversations.flatMap(({ id, ended }) => (ended ? [[id, ended.at]] : [])),
    );
    const folders = vscode.workspace.workspaceFolders?.map(({ uri }) => uri.fsPath) ?? [];
    const notices = new Map(
      noticesOf(overview, board, folders).map((n) => [`${n.conversationId}:${n.id}`, n]),
    );
    for (const [key, { notice }] of this.pending) {
      if (notices.has(key)) continue;
      // 前のウィンドウだけが残す。ほかのウィンドウは、前のウィンドウが知らせた後にも見る
      if (this.isFront()) this.mark(notice, 'gone', randomUUID());
      this.settle(key);
    }
    for (const [key, notice] of notices) {
      if (this.settled.has(key)) continue;
      const known = this.pending.get(key);
      if (known !== undefined) known.notice = notice;
      else if (this.isOld(notice)) this.settled.add(key);
      else if (this.options.hub.store.notices.has(notice)) this.settled.add(key);
      else if (this.isFront() && this.options.isShowing(notice)) {
        this.mark(notice, 'seen', randomUUID());
        this.settled.add(key);
      } else this.pending.set(key, { notice, at: performance.now() });
    }
    this.schedule();
  }

  /**
   * 起動する前に終わった物か。起動のたびや、そのフォルダーを開いたときに、昔の終わりを知らせない。
   * 時計が直されたりPCが眠ったりしても間違えないように、今の時刻とは比べない。
   */
  private isOld({ conversationId, isLasting, at }: Notice): boolean {
    return !isLasting && at !== undefined && this.endedBefore?.get(conversationId) === at;
  }

  private settle(key: string): void {
    this.pending.delete(key);
    this.settled.add(key);
  }

  private schedule(): void {
    if (this.timer !== undefined || this.pending.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // 変化の知らせが届いていないことがある。もう答えた物を知らせないように、今の記録を読む
      this.options.hub.refreshAll();
      this.flush();
      this.schedule();
    }, this.waitOf());
    this.timer.unref();
  }

  /** いちばん古い1件を知らせるまでの残り。前に出るウィンドウは替わるので、長くは待たない。 */
  private waitOf(): number {
    const oldest = Math.min(...[...this.pending.values()].map(({ at }) => at));
    return Math.max(GROUP_MS - (performance.now() - oldest), 1_000);
  }

  private flush(): void {
    const isFront = this.isFront();
    const limit = isFront ? GROUP_MS : GROUP_MS + TAKEOVER_MS;
    const late = [...this.pending].filter(([, { at }]) => performance.now() - at >= limit);
    // 代わるときは、前のウィンドウがこれからまとめる分まで取らない
    const due = isFront && late.length > 0 ? [...this.pending] : late;
    const group = randomUUID();
    const shown: Notice[] = [];
    for (const [key, { notice }] of due) {
      this.settle(key);
      // 後ろのウィンドウに出ていても、利用者が見ているとは限らない
      const how = isFront && this.options.isShowing(notice) ? 'seen' : 'shown';
      if (this.mark(notice, how, group) && how === 'shown') shown.push(notice);
    }
    if (shown.length > 0) void this.show(shown);
  }

  private isFront(): boolean {
    return this.options.hub.isHere(frontOf(this.options.hub.store.windows.list()));
  }

  /** 印を作れたか。書き込めないときも、知らせないよりは重ねて知らせるほうを選ぶ。 */
  private mark(notice: Notice, how: NoticeMark['how'], group: string): boolean {
    const { hub } = this.options;
    try {
      return hub.store.notices.claim(notice, {
        how,
        at: new Date().toISOString(),
        by: hub.owner,
        group,
      });
    } catch (error) {
      if (!this.hasWarned) {
        this.hasWarned = true;
        const reason = error instanceof Error ? error.message : String(error);
        const text = `知らせた記録を残せない。同じ通知が重なることがある: ${reason}`;
        void vscode.window.showWarningMessage(withoutLinks(text));
      }
      return true;
    }
  }

  private async show(notices: Notice[]): Promise<void> {
    const { openNow, openChat, pickChat } = this.options;
    const isStop = notices.some(({ kind }) => kind === 'stopped' || kind === 'stalled');
    const show = isStop ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    const row = notices.find((notice) => notice.row !== undefined)?.row;
    const [first] = notices;
    const label =
      row !== undefined ? '「いま」で見る' : notices.length === 1 ? '会話を開く' : '会話を選ぶ';
    if ((await show(noticeText(notices), label)) !== label) return;
    if (row !== undefined) openNow(row);
    else if (notices.length === 1 && first !== undefined) openChat(first.conversationId);
    else pickChat();
  }
}
