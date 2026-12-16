import * as vscode from 'vscode';
import { checkWebMessage } from './missionControlWebPolicy';

/**
 * ブラウザー版Mission Control（Issue #2517）の1タブ分のパネル。
 *
 * `MissionControlViewManager`はVS CodeのWebviewPanelを1枚持つ前提で書かれている。同じManagerを
 * ブラウザーのタブにも使うため、WebviewPanelと同じ口を持ち、中身をwebappの受信ストリームと
 * 送信（`webapp/server.js`の`/api/mc/stream`・`/api/mc/post`）に置き換える。
 *
 * - 接続している間を「表示中」とみなす（`visible`は常にtrue）
 * - VS Codeのタブではないので、報告先の判定や通知の抑止に使う`active`は常にfalse
 * - HTMLはwebappが配る（`webview.html`への代入は使わない）
 */
export class WebMissionControlPanel implements vscode.WebviewPanel {
  readonly viewType: string;
  title = 'Mission Control';
  iconPath?: vscode.IconPath;
  readonly options: vscode.WebviewPanelOptions = {};
  readonly viewColumn = undefined;
  readonly active = false;
  readonly visible = true;
  readonly webview: vscode.Webview;
  private disposed = false;
  private readonly disposeEmitter = new vscode.EventEmitter<void>();
  private readonly viewStateEmitter =
    new vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>();
  private readonly messageEmitter = new vscode.EventEmitter<unknown>();
  readonly onDidDispose = this.disposeEmitter.event;
  readonly onDidChangeViewState = this.viewStateEmitter.event;

  constructor(
    viewType: string,
    private readonly send: (message: unknown) => boolean,
  ) {
    this.viewType = viewType;
    this.webview = {
      html: '',
      options: {},
      cspSource: "'self'",
      asWebviewUri: (uri) => uri,
      onDidReceiveMessage: this.messageEmitter.event,
      postMessage: (message: unknown) => Promise.resolve(!this.disposed && this.send(message)),
    };
  }

  /**
   * ブラウザーから届いたメッセージを、webviewから届いたものとして渡す。許可表
   * （`missionControlWebPolicy.ts`）に無い操作はManagerへ渡さず、拒否の応答だけ返す。
   */
  receive(message: unknown): void {
    if (this.disposed) return;
    const check = checkWebMessage(message);
    if (check.allowed) {
      this.messageEmitter.fire(message);
    } else if (check.reply) {
      this.send(check.reply);
    }
  }

  reveal(): void {
    // ブラウザーのタブは拡張から前に出せない
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposeEmitter.fire();
    this.disposeEmitter.dispose();
    this.viewStateEmitter.dispose();
    this.messageEmitter.dispose();
  }
}
