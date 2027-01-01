import MarkdownIt from 'markdown-it';
import './markdown.css';

function create(hasLinks: boolean) {
  // AIの文に含まれるHTMLは、文字として出す
  const md = new MarkdownIt({ html: false, linkify: hasLinks, breaks: true });
  // `[注]: …` の形の行も、消さずに見せる
  md.disable(hasLinks ? 'reference' : ['reference', 'link', 'autolink']);
  // `file:` は既定では通らない。何を開くかは本体の側（src/host/links.ts）で決める
  const isAllowed = md.validateLink.bind(md);
  md.validateLink = (url) => /^file:\/\//i.test(url) || isAllowed(url);
  // 外部の画像は読み込まない。説明だけを出す
  md.renderer.rules['image'] = (tokens, i) =>
    `<span class="muted">［画像: ${md.utils.escapeHtml(tokens[i]?.content ?? '')}］</span>`;
  return md;
}
const linked = create(true);
const unlinked = create(false);

export function renderMarkdown(text: string): string {
  return linked.render(text);
}
/** リンクを作らず、書かれた文字のまま出す。 */
export function renderWithoutLinks(text: string): string {
  return unlinked.render(text);
}
