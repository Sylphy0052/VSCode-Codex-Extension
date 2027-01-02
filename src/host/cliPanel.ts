import * as vscode from 'vscode';
import { affectedBy, loginArgs, nameOfTerminal, readCli, type RunCommand } from '../core/cliInfo';
import { KILL_AFTER_MS } from '../core/lineProcess';
import { readOverview } from '../core/overview';
import { REQUEST_LIMIT_MS } from '../core/requests';
import {
  CLI_NAMES,
  type AffectedChat,
  type CliId,
  type CliInfo,
  type FromClis,
  type ToClis,
} from '../shared/model';
import type { UsageView } from '../shared/spent';
import { parseFromClis } from '../shared/parse';
import type { ConversationHub } from './hub';
import { webviewHtml, webviewOptions } from './webviewHtml';

export const CLIS_VIEW_TYPE = 'agentSessions.clis';

export interface CliPanelOptions {
  extensionUri: vscode.Uri;
  hub: ConversationHub;
  /** 設定に書いた場所か、探す名前。 */
  command(cli: CliId): string;
  /** 使った量の集計。投げない。 */
  usage(): Promise<UsageView>;
  /** コマンドの動かし方。試験で差し替える。 */
  run?: RunCommand;
  /** 会話を止めた後、CLIが終わり切るまで待つ時間。試験で縮める。 */
  settleMs?: number;
}

/** 別のウィンドウが止め終えるのを待つ上限。受け付けるのを待つ時間より長くする。 */
export const HALT_LIMIT_MS = REQUEST_LIMIT_MS + 10_000;
const MARGIN_MS = 500;
type Logout = Extract<FromClis, { type: 'logout' }>;
const UNREADABLE = '止まる会話を確かめられない';
const CLIS = Object.keys(CLI_NAMES) as CliId[];
const foldersHere = (): string[] =>
  (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.fsPath);

/** 「CLIの管理」のタブ。1つのウィンドウに1枚。 */
export class CliPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private isReady = false;
  private infos = new Map<CliId, CliInfo>();
  /** 読むたびに進める。前に始めた読み込みの結果は使わない。 */
  private round = 0;
  /** ログアウトの前に、会話を止めている途中のCLI。 */
  private readonly leaving = new Set<CliId>();
  /** ログインとログアウトで開いたターミナル。閉じたら状態を読み直す。 */
  private readonly terminals = new Set<vscode.Terminal>();
  private readonly watch = vscode.window.onDidCloseTerminal((closed) => {
    if (this.terminals.delete(closed)) void this.read();
  });

  constructor(private readonly options: CliPanelOptions) {}

  dispose(): void {
    this.watch.dispose();
  }

  show(): void {
    if (this.panel !== undefined) {
      this.panel.reveal();
      return;
    }
    this.attach(
      vscode.window.createWebviewPanel(
        CLIS_VIEW_TYPE,
        'CLIの管理',
        vscode.ViewColumn.Active,
        webviewOptions(this.options.extensionUri),
      ),
    );
  }

  restore(panel: vscode.WebviewPanel): void {
    if (this.panel !== undefined) {
      panel.dispose();
      return;
    }
    panel.webview.options = webviewOptions(this.options.extensionUri);
    this.attach(panel);
  }

  private attach(panel: vscode.WebviewPanel): void {
    this.panel = panel;
    this.isReady = false;
    panel.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseFromClis(raw);
      switch (message?.type) {
        case 'ready':
          this.isReady = true;
          void this.read();
          break;
        case 'refresh':
          void this.read();
          break;
        case 'login':
          this.runInTerminal(message.cli, 'login');
          break;
        case 'askLogout':
          this.confirm(message.cli);
          break;
        case 'logout':
          void this.logout(message);
          break;
        case 'openSetting':
          void vscode.commands.executeCommand(
            'workbench.action.openSettings',
            `agentSessions.${message.cli}.path`,
          );
          break;
        case undefined:
          break;
      }
    });
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.isReady = false;
      this.round += 1;
    });
    panel.webview.html = webviewHtml(panel.webview, this.options.extensionUri, 'clis');
  }

  private post(message: ToClis): void {
    if (this.isReady) void this.panel?.webview.postMessage(message);
  }

  /** 3つを同時に読み、届いた順に出す。 */
  private async read(): Promise<void> {
    if (!this.isReady) return;
    this.round += 1;
    const { round } = this;
    const waiting = new Set(CLIS);
    const send = (): void => {
      const clis = CLIS.map((cli) => {
        const info = this.infos.get(cli);
        return { cli, isReading: waiting.has(cli), ...(info === undefined ? {} : { info }) };
      });
      this.post({ type: 'clis', clis });
    };
    send();
    void this.options.usage().then((usage) => {
      if (round === this.round) this.post({ type: 'usage', usage });
    });
    await Promise.all(
      CLIS.map(async (cli) => {
        const info = await readCli(cli, this.options.command(cli), this.options.run);
        if (round !== this.round) return;
        this.infos.set(cli, info);
        waiting.delete(cli);
        send();
      }),
    );
  }

  /** ログアウトで止まる会話を見せて、確かめる。isChanged: 見せた後に、止まる会話が増えた。 */
  private confirm(cli: CliId, isChanged = false): void {
    this.options.hub.readAll({
      onChange: (overview) =>
        this.post({
          type: 'confirm',
          ...{ cli, isChanged, chats: affectedBy(overview, cli, foldersHere()) },
          unreadable: overview.unreadable.length,
        }),
      // 影響を示せないまま、ログアウトへ進ませない
      onError: (text) => this.fail(`${UNREADABLE}: ${text}`),
    });
  }

  private fail(text: string): void {
    this.post({ type: 'failed', text });
  }

  /** 見せた会話を全部止め、止まったと確かめてからログアウトする。 */
  private async logout({ cli, seen, unreadable }: Logout): Promise<void> {
    if (this.infos.get(cli)?.path === undefined) {
      this.fail(`${CLI_NAMES[cli]}の実行ファイルが見つからない`);
      return;
    }
    if (this.leaving.has(cli)) return;
    this.leaving.add(cli);
    try {
      const { chats, ...before } = this.affected(cli);
      if (before.unreadable > unreadable || chats.some(({ id }) => !seen.includes(id))) {
        this.confirm(cli, true);
        return;
      }
      // 動いたまま資格情報を消すと、途中で失敗した作業になる
      const refusals = await Promise.all(chats.map((chat) => this.halt(chat)));
      const refusal = refusals.find((each) => each !== undefined);
      if (refusal !== undefined) {
        this.fail(refusal);
        return;
      }
      // 合図に応じないCLIも、この間に強制で終わる
      const settleMs = this.options.settleMs ?? KILL_AFTER_MS + MARGIN_MS;
      if (chats.length > 0) await new Promise((done) => setTimeout(done, settleMs));
      // 止めている間に、始まった作業があるかもしれない。計画の返事待ちは、止めた後も残る
      const after = this.affected(cli);
      const isBusy =
        after.unreadable > unreadable ||
        after.chats.some(({ id, state }) => state !== 'waiting' || !seen.includes(id));
      if (isBusy) this.confirm(cli, true);
      else this.runInTerminal(cli, 'logout');
    } catch (error) {
      this.fail(`${UNREADABLE}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.leaving.delete(cli);
    }
  }

  /** 読めなければ投げる。 */
  private affected(cli: CliId): { chats: AffectedChat[]; unreadable: number } {
    const overview = readOverview(this.options.hub.store);
    return {
      chats: affectedBy(overview, cli, foldersHere()),
      unreadable: overview.unreadable.length,
    };
  }

  /** 会話のCLIを止める。止められなければ理由を返す。 */
  private halt({ id, title }: AffectedChat): Promise<string | undefined> {
    const { hub } = this.options;
    // 動かすウィンドウが無い会話は、もう止まっている
    if (hub.store.ownerOf(id) === undefined) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const finish = (reason?: string): void => {
        clearTimeout(timer);
        resolve(reason);
      };
      // 頼まれたウィンドウが受け付けた直後に落ちると、結果が届かない
      const timer = setTimeout(
        () => finish(`「${title}」が止まったかを確かめられない`),
        HALT_LIMIT_MS,
      );
      const chat = hub.open(id);
      if (chat === undefined) finish(`「${title}」の記録が見つからない`);
      chat?.halt((reason) =>
        finish(reason === undefined ? undefined : `「${title}」を止められない: ${reason}`),
      );
    });
  }

  private runInTerminal(cli: CliId, kind: 'login' | 'logout'): void {
    const path = this.infos.get(cli)?.path;
    if (path === undefined) return;
    const terminal = vscode.window.createTerminal({
      name: nameOfTerminal(cli, kind),
      shellPath: path,
      shellArgs: [...loginArgs(cli, kind)],
      // Claude Codeの中から起動したVS Codeでも、入れ子とみなされないようにする
      env: { CLAUDECODE: null, CLAUDE_CODE_ENTRYPOINT: null },
    });
    this.terminals.add(terminal);
    terminal.show();
  }
}
