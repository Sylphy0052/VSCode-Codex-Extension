/**
 * 会話のプレビュー画面のHTML（Issue #2431）。
 *
 * 表示するページはiframeに閉じ込め、CSPで転送先のoriginだけを許す。ページから枠のスクリプトや
 * 拡張へ届く経路は作らない（枠のスクリプトは自分のボタンだけを見る）。
 */

import { escapeHtml } from './artifactPreview';

export interface PreviewPageInfo {
  /** 会話の出力から得たURL（`http://localhost:<port>/<path>`）。 */
  readonly uri: string;
  /** `asExternalUri`で変換した、実際に表示するURL。 */
  readonly external: string;
  readonly environmentId: string;
  /** 会話の作業フォルダー（表示用）。 */
  readonly place: string;
}

const STYLE = [
  'html,body{height:100%;margin:0;padding:0}',
  'body{display:flex;flex-direction:column;font-family:var(--vscode-font-family);color:var(--vscode-foreground)}',
  'header{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:6px 10px;border-bottom:1px solid var(--vscode-panel-border)}',
  'header span{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}',
  'button{font:inherit;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground);border:0;padding:4px 10px;cursor:pointer}',
  'button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:1px}',
  'iframe{flex:1;width:100%;border:0;background:#fff}',
  'main{padding:16px;line-height:1.6;overflow-wrap:anywhere}',
].join('');

function page(csp: string, nonce: string, body: string): string {
  return [
    '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    `<title>プレビュー</title><style nonce="${nonce}">${STYLE}</style>`,
    `</head><body>${body}</body></html>`,
  ].join('');
}

function placeLabel(info: PreviewPageInfo): string {
  const via = info.external === info.uri ? '' : ` → ${info.external}`;
  return `${info.environmentId} · ${info.place} · ${info.uri}${via}`;
}

/** 対応するページを表示する画面。`external`はhttpかhttpsであることを呼び出し側が確かめておく。 */
export function previewPageHtml(nonce: string, info: PreviewPageInfo): string {
  const origin = new URL(info.external).origin;
  const csp = `default-src 'none'; frame-src ${origin}; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`;
  const script = [
    'const api=acquireVsCodeApi();',
    "const frame=document.getElementById('page');",
    "document.getElementById('reload').addEventListener('click',()=>{frame.src=frame.dataset.src;});",
    "document.getElementById('external').addEventListener('click',()=>{api.postMessage({type:'openExternal'});});",
  ].join('');
  const src = escapeHtml(info.external);
  return page(
    csp,
    nonce,
    [
      `<header><span>${escapeHtml(placeLabel(info))}</span>`,
      '<button type="button" id="reload">再読み込み</button>',
      '<button type="button" id="external">既定のブラウザーで開く</button></header>',
      `<iframe id="page" title="プレビューするページ" src="${src}" data-src="${src}" sandbox="allow-scripts allow-forms allow-same-origin allow-downloads"></iframe>`,
      `<script nonce="${nonce}">${script}</script>`,
    ].join(''),
  );
}

/** 対応が外れた画面。以前のページは残さず、理由と開き直し方だけを出す。 */
export function previewReleasedHtml(nonce: string, info: PreviewPageInfo, reason: string): string {
  return page(
    `default-src 'none'; style-src 'nonce-${nonce}'`,
    nonce,
    [
      '<main role="status"><p>このプレビューは閉じられました。</p>',
      `<p>理由: ${escapeHtml(reason)}</p>`,
      `<p>表示していた画面: ${escapeHtml(placeLabel(info))}</p>`,
      '<p>Mission Controlの会話で「プレビューを開く」を選ぶと、開けるかを確かめ直します。</p></main>',
    ].join(''),
  );
}
