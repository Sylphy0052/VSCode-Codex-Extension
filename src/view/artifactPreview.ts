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

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  colon: ':',
  sol: '/',
  num: '#',
  lsqb: '[',
  rsqb: ']',
  lpar: '(',
  rpar: ')',
  bsol: '\\',
  excl: '!',
  Tab: '\t',
  NewLine: '\n',
};

function codePoint(value: number, fallback: string): string {
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff
    ? String.fromCodePoint(value)
    : fallback;
}

/** 数値・名前付きのHTMLエンティティを解除する。二重に符号化した分も外す。 */
export function decodeEntities(text: string): string {
  let current = text;
  for (let i = 0; i < 3; i++) {
    const next = current
      .replace(/&#x([0-9a-f]+);?/giu, (m, hex: string) => codePoint(parseInt(hex, 16), m))
      .replace(/&#(\d+);?/gu, (m, dec: string) => codePoint(parseInt(dec, 10), m))
      .replace(/&([a-z]+);/giu, (m, name: string) => NAMED_ENTITIES[name] ?? m);
    if (next === current) break;
    current = next;
  }
  return current;
}

const HTML_TAG_START = /<[A-Za-z!/?]/u;
const MD_IMAGE_SYNTAX = /!\[/u;
// data:以外のスキーム付きURL。「Note: x」のような文は拾わないよう、コロンの直後は空白でない。
const SCHEME_URL = /(?<![A-Za-z0-9+.-])(?!data:)[A-Za-z][A-Za-z0-9+.-]*:(?=[^\s])/iu;
// `//host`のほか、URLとして`//`に読み替えられる`\\host`・`/\host`・`\/host`も拾う。
const PROTOCOL_RELATIVE = /(?<![:\w])[\\/][\\/](?=[^\s])/u;

/**
 * 外部参照または埋め込みコードを含むMarkdownか。迂回されないよう、エンティティと
 * ASCII記号前のバックスラッシュを外した文で次を見る。
 * (a) HTMLタグ・自動リンク・コメント（`<`の直後が英字・`!`・`/`・`?`）が1つでもある。
 * (b) 画像構文（`![`）があり、かつ文書のどこかにdata:以外のスキーム付きURLか`//`始まりの参照がある。
 */
export function markdownNeedsSandbox(text: string): boolean {
  const plain = decodeEntities(text).replace(/\\([!-/:-@[-`{-~])/gu, '$1');
  if (HTML_TAG_START.test(plain)) return true;
  return MD_IMAGE_SYNTAX.test(plain) && (SCHEME_URL.test(plain) || PROTOCOL_RELATIVE.test(plain));
}

const SVG_HREF = /\b(?:xlink:)?href\s*=\s*(?:"\s*([^"]*)"|'\s*([^']*)'|([^\s>]+))/giu;
const CSS_URL_FUNCTION = /url\(\s*['"]?\s*([^\s'"])?/giu;
const SMIL_VALUE = /[\s/"'](?:to|values|from|by)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu;
// URLの`\`は`/`として解釈されるので、`//`と同じに扱う。
const DOUBLE_SLASH = /[\\/][\\/]/u;
const SVG_EVENT_ATTRIBUTE = /[\s/"']on[a-z]+\s*=/iu;

/** CSSのエスケープ（`\72`）を解除する。`u\72l(`のような綴りの迂回を防ぐ。 */
function decodeCssEscapes(text: string): string {
  return text.replace(/\\([0-9a-f]{1,6})\s?/giu, (m, hex: string) =>
    codePoint(parseInt(hex, 16), m),
  );
}

const SVG_DOCTYPE_OR_ENTITY = /<\s*!\s*(?:DOCTYPE|ENTITY)\b/iu;
const SVG_ATTRIBUTE_NAME = /\battributeName\s*=\s*(?:"\s*([^"]*)"|'\s*([^']*)'|([^\s>]+))/giu;
const SVG_HREF_NAME = /^(?:[\w.-]+:)?href$/iu;
const SVG_STYLE_ELEMENT =
  /<\s*(?:[\w.-]+:)?style\b[^>]*>([\s\S]*?)<\s*\/\s*(?:[\w.-]+:)?style\s*>/giu;
const SVG_STYLE_ATTRIBUTE = /[\s/"']style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu;
const CSS_STRING = /"([^"]*)"|'([^']*)'/gu;
// 引用符なしの関数引数（`image-set(http://…)`）。取得されるURLは`//`を持つので、`(scheme://`か`(//`だけを拾う。
// `@media (min-width:100px)`のような条件や`fill:red`の宣言は拾わない。
const CSS_UNQUOTED_ARGUMENT = /\(\s*(?:[A-Za-z][A-Za-z0-9+.-]*:)?[\\/][\\/]/iu;

/**
 * CSSに、data:以外のスキーム付きURLか`//`始まりの参照があるか。文字列リテラル（`image-set("...")`）と
 * 引用符なしの関数引数を見る。
 */
function cssStringsReference(css: string): boolean {
  if (CSS_UNQUOTED_ARGUMENT.test(css)) return true;
  for (const match of css.matchAll(CSS_STRING)) {
    const value = (match[1] ?? match[2] ?? '').trim();
    if (SCHEME_URL.test(value) || PROTOCOL_RELATIVE.test(value)) return true;
  }
  return false;
}

/** 外部参照またはスクリプトを含むSVGか。 */
export function svgNeedsSandbox(source: string): boolean {
  // 名前付き実体で`&h;=`のように属性を組む迂回があるため、DTD宣言は常にsandboxにする。
  if (SVG_DOCTYPE_OR_ENTITY.test(source)) return true;
  const text = decodeCssEscapes(decodeEntities(source));
  if (SVG_DOCTYPE_OR_ENTITY.test(text)) return true;
  for (const match of text.matchAll(SVG_HREF)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!value.startsWith('#')) return true;
  }
  // SMILが`set`・`animate`でhrefを外部URLへ差し替える経路。
  for (const match of text.matchAll(SVG_ATTRIBUTE_NAME)) {
    if (SVG_HREF_NAME.test((match[1] ?? match[2] ?? match[3] ?? '').trim())) return true;
  }
  // SMILの値でstyle等を外部参照へ書き換える経路（`to="background:image-set('//…')"`）。
  for (const match of text.matchAll(SMIL_VALUE)) {
    if (DOUBLE_SLASH.test(match[1] ?? match[2] ?? match[3] ?? '')) return true;
  }
  // 中身の先頭が`#`の文書内参照だけを許す。引用符の中の`'`・`)`で照合がずれないよう、先頭だけを見る。
  for (const match of text.matchAll(CSS_URL_FUNCTION)) {
    if (match[1] !== '#') return true;
  }
  // `url()`を使わない文字列参照。xmlns等で誤検知しないよう、styleの要素・属性の中だけを見る。
  for (const match of text.matchAll(SVG_STYLE_ELEMENT)) {
    if (cssStringsReference(match[1] ?? '')) return true;
  }
  for (const match of text.matchAll(SVG_STYLE_ATTRIBUTE)) {
    if (cssStringsReference(match[1] ?? match[2] ?? match[3] ?? '')) return true;
  }
  return (
    /@import\b/iu.test(text) ||
    /<\s*(?:[\w.-]+:)?script\b/iu.test(text) ||
    /<\s*(?:[\w.-]+:)?foreignObject\b/iu.test(text) ||
    SVG_EVENT_ATTRIBUTE.test(text)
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

export function sandboxSvgHtml(nonce: string, title: string, svg: Uint8Array): string {
  const data = Buffer.from(svg).toString('base64');
  return page(
    nonce,
    title,
    `<img alt="${escapeHtml(title)}" src="data:image/svg+xml;base64,${data}">`,
  );
}
