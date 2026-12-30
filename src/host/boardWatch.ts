import * as vscode from 'vscode';
import { makeBoard, stateOf } from '../core/board';
import type { Overview, SeenConversation } from '../core/overview';
import type { Board, CliId, ToSidebar, WorkState } from '../shared/model';
import { RECONCILE_MS, type ConversationHub } from './hub';

/** 定期の見直しがこれより長く空いたら、PCが寝ていたとみなす。 */
const SLEEP_MS = 60_000;
/** CLIがあるかを調べ直す間隔。PATHを全部たどるので、見直すたびには調べない。 */
export const RECHECK_MS = 30_000;

/** サイドバーとステータスバーに出す物を1か所で作り、変わったときだけ知らせる。 */
export class BoardWatch {
  private overview: Overview | undefined;
  private current: ToSidebar | undefined;
  private checkedAt = Date.now();
  private wokeAt: number | undefined;
  private readonly blocked = new Map<CliId, { reason: string | undefined; at: number }>();
  private readonly listeners = new Set<(state: ToSidebar) => void>();
  private readonly observers = new Set<(overview: Overview, board: Board) => void>();
  private readonly timers: NodeJS.Timeout[];
  private readonly stopWatching: () => void;

  constructor(private readonly hub: ConversationHub) {
    this.stopWatching = hub.watchAll({
      onChange: (overview) => {
        this.overview = overview;
        this.refresh();
      },
      onError: (reason) => {
        this.overview = undefined;
        this.publish({ type: 'failed', text: reason });
      },
    });
    this.timers = [
      // 起動を待たせないように、始めの1回は起動の後に読む
      setTimeout(() => hub.refreshAll(), 0),
      // 記録が変わらなくても、時間がたつことと、CLIが入ったことで変わる
      setInterval(() => this.check(), RECONCILE_MS),
    ];
    for (const timer of this.timers) timer.unref();
  }

  /** 今の状態。まだ1回も読んでいなければundefined。 */
  get state(): ToSidebar | undefined {
    return this.current;
  }

  /** 最後に読んだ記録。まだ読んでいないか、読めなかったときはundefined。 */
  get seen(): Overview | undefined {
    return this.overview;
  }

  /** 一覧に出しているのと同じ、会話の今の状態。 */
  stateOf(conversation: SeenConversation): WorkState {
    return stateOf(conversation, Date.now(), this.wokeAt);
  }

  listen(listener: (state: ToSidebar) => void): void {
    this.listeners.add(listener);
    if (this.current !== undefined) listener(this.current);
  }

  /** 見直すたびに、変わっていなくても渡す。画面が今の物を出した後に呼ぶ。 */
  observe(observer: (overview: Overview, board: Board) => void): void {
    this.observers.add(observer);
  }

  refresh(): void {
    if (this.overview === undefined) return;
    try {
      const board = this.make(this.overview);
      this.publish({ type: 'board', board });
      for (const observer of this.observers) observer(this.overview, board);
    } catch (error) {
      // 古い表示を残さない。次の見直しで、もう一度作る
      const text = error instanceof Error ? error.message : String(error);
      this.publish({ type: 'failed', text });
    }
  }

  private make(overview: Overview): Board {
    return makeBoard(overview, {
      folders: vscode.workspace.workspaceFolders?.map(({ uri }) => uri.fsPath) ?? [],
      isHere: (owner) => this.hub.isHere(owner),
      blocked: (cli) => this.blockedReason(cli),
      now: Date.now(),
      wokeAt: this.wokeAt,
    });
  }

  private blockedReason(cli: CliId): string | undefined {
    const known = this.blocked.get(cli);
    if (known !== undefined && Date.now() - known.at < RECHECK_MS) return known.reason;
    const reason = this.hub.limits(cli).blocked;
    this.blocked.set(cli, { reason, at: Date.now() });
    return reason;
  }

  private check(): void {
    const now = Date.now();
    if (now - this.checkedAt > SLEEP_MS) this.wokeAt = now;
    this.checkedAt = now;
    this.refresh();
  }

  /** そのフォルダーを開いているウィンドウを、前に出すときに開くURI。 */
  targetOf(folder: string): string | undefined {
    return this.overview?.windows.find(({ folders }) => folders.includes(folder))?.target;
  }

  dispose(): void {
    this.stopWatching();
    for (const timer of this.timers) clearTimeout(timer);
    this.listeners.clear();
    this.observers.clear();
  }

  private publish(next: ToSidebar): void {
    if (JSON.stringify(next) === JSON.stringify(this.current)) return;
    this.current = next;
    for (const listener of this.listeners) listener(next);
  }
}
