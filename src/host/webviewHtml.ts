import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

/** この拡張機能の画面を開くための設定。読めるファイルは画面用の出力だけにする。 */
export function webviewOptions(extensionUri: vscode.Uri): vscode.WebviewOptions {
  return {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')],
  };
}

/** `dist/webview/<entry>.js` と同名のCSSだけを読み込むHTML。外部との通信は許さない。 */
export function webviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  entry: string,
  /** showsImages: 本体から渡した画像を出すか。 */
  options: { runsDocument?: boolean; showsImages?: boolean } = {},
): string {
  const nonce = randomBytes(16).toString('hex');
  const asset = (name: string): string =>
    webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview', name)).toString();
  // 資料の枠は、親の指定も受け継ぐ。資料の中のスクリプトを動かすには、親でも許す必要がある。
  // この画面はPreactだけで描き、外から来た文をHTMLとして入れない。通信は資料にも許さない
  const scripts =
    options.runsDocument === true
      ? [
          `script-src ${webview.cspSource} 'unsafe-inline'`,
          'img-src data: blob:',
          'font-src data:',
          'media-src data: blob:',
        ]
      : [
          `script-src 'nonce-${nonce}'`,
          ...(options.showsImages === true ? ['img-src data: blob:'] : []),
        ];
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    ...scripts,
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${asset(`${entry}.css`)}">
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}" src="${asset(`${entry}.js`)}"></script>
</body>
</html>`;
}
