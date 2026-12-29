import MarkdownIt from 'markdown-it';

// AIの文に含まれるHTMLは、文字として出す
const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
// 外部の画像は読み込まない。説明だけを出す
md.renderer.rules['image'] = (tokens, i) =>
  `<span class="muted">［画像: ${md.utils.escapeHtml(tokens[i]?.content ?? '')}］</span>`;

export function renderMarkdown(text: string): string {
  return md.render(text);
}
