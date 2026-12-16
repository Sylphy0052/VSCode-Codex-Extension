// 成果物プレビューの純関数。vscodeに依存しない。

export type ArtifactKind = 'markdown' | 'raster' | 'svg';
export type ArtifactMode = 'standard' | 'sandbox';

export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const RASTER_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

function extension(file: string): string {
  const dot = file.lastIndexOf('.');
  return dot === -1 ? '' : file.slice(dot + 1).toLowerCase();
}

/** 拡張子から形式を決める。対応外は undefined。 */
export function artifactKind(file: string): ArtifactKind | undefined {
  const ext = extension(file);
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'svg') return 'svg';
  return ext in RASTER_TYPES ? 'raster' : undefined;
}

export function artifactMediaType(file: string): string | undefined {
  const kind = artifactKind(file);
  if (kind === 'markdown') return 'text/markdown';
  if (kind === 'svg') return 'image/svg+xml';
  return RASTER_TYPES[extension(file)];
}

export function artifactLimit(kind: ArtifactKind): number {
  return kind === 'raster' ? MAX_IMAGE_BYTES : MAX_TEXT_BYTES;
}

const EXTERNAL = String.raw`(?:https?:|//)`;
const MD_INLINE_IMAGE = new RegExp(String.raw`!\[[^\]]*\]\(\s*<?\s*${EXTERNAL}`, 'iu');
const MD_REF_DEFINITION = new RegExp(String.raw`^\s{0,3}\[[^\]]+\]:\s*<?\s*${EXTERNAL}`, 'imu');
const MD_RAW_HTML = /<\s*(?:img|iframe|script|object|embed|link|style|video|audio|source)\b/iu;

/** 外部参照または埋め込みコードを含むMarkdownか。 */
export function markdownNeedsSandbox(text: string): boolean {
  return MD_INLINE_IMAGE.test(text) || MD_REF_DEFINITION.test(text) || MD_RAW_HTML.test(text);
}

const SVG_HREF = /\b(?:xlink:)?href\s*=\s*(?:"\s*([^"]*)"|'\s*([^']*)'|([^\s>]+))/giu;

/** 外部参照またはスクリプトを含むSVGか。 */
export function svgNeedsSandbox(text: string): boolean {
  for (const match of text.matchAll(SVG_HREF)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!value.startsWith('#')) return true;
  }
  for (const match of text.matchAll(/url\(\s*(['"]?)\s*([^)'"]*)\1\s*\)/giu)) {
    if (!(match[2] ?? '').trim().startsWith('#')) return true;
  }
  return (
    /@import\b/iu.test(text) ||
    /<\s*script\b/iu.test(text) ||
    /<\s*foreignObject\b/iu.test(text) ||
    /<[^>]*\son[a-z]+\s*=/iu.test(text)
  );
}

/** 標準のエディタで開けるか、独自の無効化した表示領域が要るか。 */
export function decideMode(kind: ArtifactKind, text: string | undefined): ArtifactMode {
  if (kind === 'raster' || text === undefined) return 'standard';
  const risky = kind === 'markdown' ? markdownNeedsSandbox(text) : svgNeedsSandbox(text);
  return risky ? 'sandbox' : 'standard';
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

/** 外部へ出ない表示領域のCSP。 */
export function sandboxCsp(nonce: string): string {
  return `default-src 'none'; img-src data:; style-src 'nonce-${nonce}'`;
}

const EXTERNAL_URL = /(?:https?:)?\/\/[^\s)>\]"']+/giu;

/** 全テキストをエスケープし、外部URLは表示しない旨に置き換える。 */
export function renderMarkdownSafe(text: string): string {
  const plain = text.replace(new RegExp('^\\uFEFF', 'u'), '').replace(/\r\n?/gu, '\n');
  const lines = plain.split('\n').map((line) => {
    const replaced: string[] = [];
    let last = 0;
    for (const match of line.matchAll(EXTERNAL_URL)) {
      replaced.push(escapeHtml(line.slice(last, match.index)));
      replaced.push(`[外部参照のため表示しません: ${escapeHtml(match[0])}]`);
      last = match.index + match[0].length;
    }
    replaced.push(escapeHtml(line.slice(last)));
    return replaced.join('');
  });
  return lines.join('\n');
}

function page(nonce: string, title: string, body: string): string {
  return [
    '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${sandboxCsp(nonce)}">`,
    `<title>${escapeHtml(title)}</title>`,
    `<style nonce="${nonce}">body{font-family:var(--vscode-font-family);padding:12px}pre{white-space:pre-wrap;word-break:break-word}img{max-width:100%}</style>`,
    `</head><body>${body}</body></html>`,
  ].join('');
}

export function sandboxMarkdownHtml(nonce: string, title: string, text: string): string {
  return page(nonce, title, `<pre>${renderMarkdownSafe(text)}</pre>`);
}

export function sandboxSvgHtml(nonce: string, title: string, svg: Uint8Array | string): string {
  const data = Buffer.from(svg as Uint8Array).toString('base64');
  return page(
    nonce,
    title,
    `<img alt="${escapeHtml(title)}" src="data:image/svg+xml;base64,${data}">`,
  );
}
