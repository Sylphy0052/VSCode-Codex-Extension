import * as vscode from 'vscode';
import { affectedBy, loginArgs, nameOfTerminal, readCli, type RunCommand } from '../core/cliInfo';
import {
  CLI_NAMES,
  type AffectedChat,
  type CliId,
  type CliInfo,
  type ToClis,
} from '../shared/model';
import { parseFromClis } from '../shared/parse';
import type { ConversationHub } from './hub';
import { webviewHtml, webviewOptions } from './webviewHtml';

export const CLIS_VIEW_TYPE = 'agentSessions.clis';

export interface CliPanelOptions {
  extensionUri: vscode.Uri;
  hub: ConversationHub;
  /** 設定に書いた場所か、探す名前。 */
  command(cli: CliId): string;
  /** コマンドの動かし方。試験で差し替える。 */
  run?: RunCommand;
}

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
          void this.logout(message.cli, message.seen);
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
  private async logout(cli: CliId, seen: string[]): Promise<void> {
    if (this.infos.get(cli)?.path === undefined) {
      this.fail(`${CLI_NAMES[cli]}の実行ファイルが見つからない`);
      return;
    }
    if (this.leaving.has(cli)) return;
    this.leaving.add(cli);
    try {
      const chats = this.affected(cli);
      if (chats.some(({ id }) => !seen.includes(id))) {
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
      // 止めている間に、始まった作業があるかもしれない。計画の返事待ちは、止めた後も残る
      const isBusy = this.affected(cli).some(
        ({ id, state }) => state !== 'waiting' || !seen.includes(id),
      );
      if (isBusy) this.confirm(cli, true);
      else this.runInTerminal(cli, 'logout');
    } catch (error) {
      this.fail(`${UNREADABLE}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.leaving.delete(cli);
    }
  }

  /** 読めなければ投げる。 */
  private affected(cli: CliId): AffectedChat[] {
    let chats: AffectedChat[] = [];
    this.options.hub.readAll({
      onChange: (overview) => (chats = affectedBy(overview, cli, foldersHere())),
      onError: (text) => {
        throw new Error(text);
      },
    });
    return chats;
  }

  /** 会話のCLIを止める。止められなければ理由を返す。 */
  private halt({ id, title }: AffectedChat): Promise<string | undefined> {
    const { hub } = this.options;
    // 動かすウィンドウが無い会話は、もう止まっている
    if (hub.store.ownerOf(id) === undefined) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const chat = hub.open(id);
      if (chat === undefined) resolve(`「${title}」の記録が見つからない`);
      chat?.halt((reason) =>
        resolve(reason === undefined ? undefined : `「${title}」を止められない: ${reason}`),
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
