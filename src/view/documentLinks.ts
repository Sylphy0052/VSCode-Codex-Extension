import MarkdownIt from 'markdown-it';
import { posix } from 'node:path';
import type { DocumentGraph } from '../webview/missionControl/documentProtocol';

const markdown = new MarkdownIt('commonmark').enable('table');

// 複数行のコードやリンクの改行はインライン解析で消えるため、解析前の「[」の位置を
// 記録し、実際にlink_openになったものだけに元の行を付ける。
const positions = new WeakMap<object, Map<number, number>>();
markdown.inline.ruler.before('link', 'document_position', (state, silent) => {
  if (!silent && state.src[state.pos] === '[') {
    let offsets = positions.get(state);
    if (!offsets) {
      offsets = new Map();
      positions.set(state, offsets);
    }
    offsets.set(state.tokens.length + (state.pending ? 1 : 0), state.pos);
  }
  return false;
});
markdown.inline.ruler2.before('balance_pairs', 'document_line', (state) => {
  let line = 0;
  let previous = 0;
  for (const [index, offset] of positions.get(state) ?? []) {
    const token = state.tokens[index];
    if (token?.type !== 'link_open') continue;
    line += state.src.slice(previous, offset).split('\n').length - 1;
    previous = offset;
    token.map = [line, line + 1];
  }
  return false;
});

export const markdownFile = /\.(?:md|markdown|mdown|mkd)$/iu;
export const excludedFolder = new Set(['.git', 'node_modules', '.worktree', '.agents']);

function destination(from: string, href: string) {
  const hash = href.indexOf('#');
  try {
    const raw = (hash < 0 ? href : href.slice(0, hash)).split('?')[0] ?? '';
    const file = decodeURIComponent(raw);
    if (!file && hash < 0) return;
    if (/^\/|[:\\]/u.test(file) || file.includes('\0')) return;
    const to = file ? posix.join(posix.dirname(from), file) : from;
    if (
      !markdownFile.test(to) ||
      to.startsWith('../') ||
      to.split('/').some((s) => excludedFolder.has(s))
    )
      return;
    return { to, heading: hash < 0 ? '' : decodeURIComponent(href.slice(hash + 1)) };
  } catch {
    // 不正なパーセント符号化はパスとして扱わない。
    return;
  }
}

function slug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '')
    .replace(/\s+/gu, '-');
}

function parseDocument(from: string, text: string) {
  const duplicates = new Map<string, number>();
  const headings = new Map<string, number>();
  const links: { from: string; to: string; sourceLine: number; heading: string }[] = [];
  // 未開封のUTF-8ファイルもエディターと同じ先頭文字から解析する。
  const tokens = markdown.parse(text.replace(/^\uFEFF/u, ''), {});
  // 表のセルにはmapが付かないので行の開始位置を使う。
  let row: number | undefined;
  // 空行を挟むと開始タグと終了タグが別の段落やHTMLブロックに分かれる。
  let codeDepth = 0;
  function trackCode(tag: string): void {
    if (/^<code[\s>]/iu.test(tag)) codeDepth++;
    if (/^<\/code\s*>/iu.test(tag) && codeDepth) codeDepth--;
  }
  for (const [i, token] of tokens.entries()) {
    if (
      token.type === 'html_block' &&
      /<\/?code[\s>]/iu.test(token.content) &&
      !/^\s*<(?:script|style|textarea|pre)[\s>]/iu.test(token.content)
    ) {
      for (const child of markdown.parseInline(token.content, {})[0]?.children ?? []) {
        if (child.type === 'html_inline') trackCode(child.content);
      }
      continue;
    }
    if (token.type === 'tr_open') row = token.map?.[0];
    if (token.type === 'tr_close') row = undefined;
    const start = token.map?.[0] ?? row;
    if (token.type !== 'inline' || start === undefined) continue;
    const children = token.children ?? [];
    if (tokens[i - 1]?.type === 'heading_open') {
      const base = slug(
        children
          .map((part) => {
            if (part.type === 'softbreak' || part.type === 'hardbreak') return ' ';
            return part.type === 'html_inline' ? '' : part.content;
          })
          .join(''),
      );
      let key = base;
      let n = duplicates.get(base) ?? 0;
      while (headings.has(key)) key = base + '-' + ++n;
      duplicates.set(base, n);
      headings.set(key, start);
    }
    for (const child of children) {
      if (child.type === 'html_inline') trackCode(child.content);
      if (codeDepth || child.type !== 'link_open' || !child.map) continue;
      const target = destination(from, child.attrGet('href') ?? '');
      if (target) links.push({ from, ...target, sourceLine: start + child.map[0] });
    }
  }
  return { headings, links };
}

class SkippedPathNode {
  readonly children = new Map<string, SkippedPathNode>();
  excluded = false;
}

// 除外パスに一致する間だけ階層をたどり、深いリンクでも親パスを繰り返し組み立てない。
class SkippedPaths {
  private readonly root = new SkippedPathNode();

  get hasEntries() {
    return this.root.children.size > 0;
  }

  add(path: string): void {
    let node = this.root;
    for (const part of path.split('/')) {
      const child: SkippedPathNode = node.children.get(part) ?? new SkippedPathNode();
      node.children.set(part, child);
      node = child;
    }
    node.excluded = true;
  }

  contains(path: string): boolean {
    let node: SkippedPathNode | undefined = this.root;
    for (const part of path.split('/')) {
      node = node.children.get(part);
      if (!node) return false;
      if (node.excluded) return true;
    }
    return false;
  }
}

// URIは作業フォルダーからの相対パスで統一する。更新ごとに同じ版から両方向を作る。
export class DocumentIndex {
  private readonly files = new Map<string, ReturnType<typeof parseDocument>>();
  private readonly incoming = new Map<string, ReturnType<typeof parseDocument>['links']>();
  readonly skipped = new SkippedPaths();

  constructor(private readonly version: string) {}

  add(uri: string, text: string): void {
    const file = parseDocument(uri, text);
    this.files.set(uri, file);
    for (const link of file.links) {
      const list = this.incoming.get(link.to) ?? [];
      list.push(link);
      this.incoming.set(link.to, list);
    }
  }

  documentLinks(uri: string, version: string, direction: 'in' | 'out' | 'both'): DocumentGraph {
    const file = this.files.get(uri);
    if (!file || version !== this.version) throw new Error('文書を選び直してください');
    const nodes = new Set([uri]);
    const edges: DocumentGraph['edges'] = [];
    const broken: DocumentGraph['broken'] = [];
    const links = new Set([
      ...(direction === 'in' ? [] : file.links),
      ...(direction === 'out' ? [] : (this.incoming.get(uri) ?? [])),
    ]);
    for (const link of links) {
      const { from, to, heading, sourceLine } = link;
      if (this.skipped.contains(to)) continue;
      const target = this.files.get(to);
      const targetLine = heading ? target?.headings.get(slug(heading)) : 0;
      if (!target || targetLine === undefined) {
        if (from === uri)
          broken.push({
            sourceLine,
            destination: to + (heading ? '#' + heading : ''),
            reason: target ? 'heading' : 'file',
          });
        continue;
      }
      nodes.add(from);
      nodes.add(to);
      edges.push({ ...link, targetLine });
    }
    return { nodes: [...nodes], edges, broken };
  }
}
