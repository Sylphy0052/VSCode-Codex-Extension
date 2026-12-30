import * as vscode from 'vscode';
import { makeBoard } from '../core/board';
import type { Overview } from '../core/overview';
import type { ToSidebar } from '../shared/model';
import { RECONCILE_MS, type ConversationHub } from './hub';

/** サイドバーとステータスバーに出す物を1か所で作り、変わったときだけ知らせる。 */
export class BoardWatch {
  private overview: Overview | undefined;
  private current: ToSidebar | undefined;
  private readonly listeners = new Set<(state: ToSidebar) => void>();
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
      setInterval(() => this.refresh(), RECONCILE_MS),
    ];
    for (const timer of this.timers) timer.unref();
  }

  /** 今の状態。まだ1回も読んでいなければundefined。 */
  get state(): ToSidebar | undefined {
    return this.current;
  }

  listen(listener: (state: ToSidebar) => void): void {
    this.listeners.add(listener);
    if (this.current !== undefined) listener(this.current);
  }

  refresh(): void {
    if (this.overview === undefined) return;
    const { hub } = this;
    const board = makeBoard(this.overview, {
      folders: vscode.workspace.workspaceFolders?.map(({ uri }) => uri.fsPath) ?? [],
      isHere: (owner) => hub.isHere(owner),
      blocked: (cli) => hub.limits(cli).blocked,
      now: Date.now(),
    });
    this.publish({ type: 'board', board });
  }

  /** そのフォルダーを開いているウィンドウを、前に出すときに開くURI。 */
  targetOf(folder: string): string | undefined {
    return this.overview?.windows.find(({ folders }) => folders.includes(folder))?.target;
  }

  dispose(): void {
    this.stopWatching();
    for (const timer of this.timers) clearTimeout(timer);
    this.listeners.clear();
  }

  private publish(next: ToSidebar): void {
    if (JSON.stringify(next) === JSON.stringify(this.current)) return;
    this.current = next;
    for (const listener of this.listeners) listener(next);
  }
}
