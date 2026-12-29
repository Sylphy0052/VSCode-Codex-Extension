import { guard, type FromFrame, type Position } from './guard';

/** 文書の中のスクリプトは動かすが、外とは通信させない。 */
const CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

/** スクリプトの中に置いても、そこでスクリプトが終わらない形にする。 */
function toScriptJson(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

/** 枠に入れる文書。文書の指定より先に、通信の禁止と見張りを置く。 */
export function frameHtml(source: string, saved: Position | undefined): string {
  const script = `(${guard.toString()})(${toScriptJson(saved ?? null)})`;
  return [
    '<!doctype html>',
    `<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
    '<meta http-equiv="x-dns-prefetch-control" content="off">',
    `<script>${script}</script>`,
    neutralize(source),
  ].join('');
}

/** タグの終わりの次の位置。値を囲む引用符の中の `>` では終わらない。閉じていなければ-1。 */
function endOfTag(source: string, from: number): number {
  let before = '';
  for (let i = from; i < source.length; i += 1) {
    const c = source[i] ?? '';
    if (c === '>') return i + 1;
    if ((c === '"' || c === "'") && before === '=') {
      i = source.indexOf(c, i + 1);
      if (i < 0) return -1;
    }
    if (!/\s/.test(c)) before = c;
  }
  return -1;
}

/** 先につなぎに行く指定の`link`を外す。 */
function dropHints(source: string): string {
  const start = /<link\b/gi;
  let out = '';
  let done = 0;
  for (let found = start.exec(source); found !== null; found = start.exec(source)) {
    const end = endOfTag(source, start.lastIndex);
    if (end < 0) break;
    const tag = source.slice(found.index, end);
    out += source.slice(done, found.index);
    if (!/\brel\s*=\s*["']?[^"'>]*(?:pre|dns-)/i.test(tag)) out += tag;
    done = end;
    start.lastIndex = end;
  }
  return out + source.slice(done);
}

/** 読み込んだ時点で外へつながる物を、文書を渡す前に外す。スクリプトが後から足す分は見張りが外す。 */
export function neutralize(source: string): string {
  return dropHints(source)
    .replace(/<(\/?)(?:iframe|frame|object|embed)(?=[\s/>])/gi, '<$1x-blocked')
    .replace(/\bshadowroot(?=[a-z]*\s*=)/gi, 'x-shadowroot');
}

/** 枠から届いた知らせ。中の文書は偽の知らせも送れるので、形と長さを確かめる。 */
export function parseFromFrame(value: unknown): FromFrame | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const m = value as Record<string, unknown>;
  const text = (key: string, max: number): string | undefined =>
    typeof m[key] === 'string' ? m[key].slice(0, max) : undefined;
  switch (m['viewer']) {
    case 'position': {
      const p = parsePosition(m['position']);
      return p === undefined ? undefined : { viewer: 'position', position: p };
    }
    case 'select': {
      const [selected, heading] = [text('text', 4_000), text('heading', 200)];
      if (selected === undefined || heading === undefined) return undefined;
      return { viewer: 'select', text: selected, heading };
    }
    case 'link': {
      const href = text('href', 4_000);
      return href === undefined ? undefined : { viewer: 'link', href };
    }
    case 'blocked': {
      const what = text('what', 200);
      return what === undefined ? undefined : { viewer: 'blocked', what };
    }
    default:
      return undefined;
  }
}

export function parsePosition(value: unknown): Position | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { hash, link, y, open } = value as Record<string, unknown>;
  if (typeof hash !== 'string' || typeof link !== 'string') return undefined;
  if (typeof y !== 'number' || !Array.isArray(open)) return undefined;
  if (!open.every((n) => typeof n === 'number')) return undefined;
  return {
    hash: hash.slice(0, 500),
    link: link.slice(0, 500),
    y,
    open: open.slice(0, 5_000) as number[],
  };
}
