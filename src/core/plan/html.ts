/** 計画を、1つで完結したHTMLにする。中の文は全部ただの文字で、押しても何も起きない。 */
import MarkdownIt from 'markdown-it';
import { PLAN_CSS } from './style';
import { SECTIONS, splitPlan } from './sections';

type Token = ReturnType<InstanceType<typeof MarkdownIt>['parse']>[number];
type Marks = { previous?: Set<string>; changed: number };

const md = new MarkdownIt({ html: false, linkify: false, breaks: true });
// `[注]: …` の形の行は、参照の定義として読むと画面から消える。書かれた文は全部見せる
md.disable('reference');
const escape = (text: string): string => md.utils.escapeHtml(text);
const attr = (token: Token | undefined, name: string): string => String(token?.attrGet(name) ?? '');

// リンクは移動させず、行き先を文字で見せる。画像は読み込まず、説明と場所を見せる
md.validateLink = () => true;
md.renderer.rules['link_open'] = (tokens, i) =>
  `<span class="link" title="${escape(attr(tokens[i], 'href'))}">`;
md.renderer.rules['link_close'] = (tokens, i) => {
  let open = i;
  while (open >= 0 && tokens[open]?.type !== 'link_open') open -= 1;
  const href = attr(tokens[open], 'href');
  const label = tokens
    .slice(open + 1, i)
    .map((t) => t.content)
    .join('');
  return label === href ? '</span>' : `</span> <span class="url">${escape(href)}</span>`;
};
md.renderer.rules['image'] = (tokens, i) => {
  const token = tokens[i];
  return `<span class="image">［画像: ${escape(token?.content ?? '')} ${escape(attr(token, 'src'))}］</span>`;
};

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
/** 比べる単位。段落・箇条書きの1項目・見出し・表の1マス・コードの塊。 */
function isUnit(token: Token): boolean {
  return token.type === 'inline' || token.type === 'fence' || token.type === 'code_block';
}
/** 飾りの記号を落とす。題名と要約は、Markdownとして描かない所にも出す。 */
const plain = (text: string): string =>
  text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|`/g, '')
    .trim();

function unitsOf(markdown: string): string[] {
  return md
    .parse(markdown, {})
    .filter(isUnit)
    .map((t) => normalize(t.content))
    .filter((t) => t !== '');
}

/** 前の版に無かった単位へ、印を付けて描く。 */
function render(markdown: string, marks: Marks): string {
  const tokens = md.parse(markdown, {});
  tokens.forEach((token, i) => {
    if (!isUnit(token) || marks.previous === undefined) return;
    const text = normalize(token.content);
    if (text === '' || marks.previous.has(text)) return;
    marks.changed += 1;
    // 詰まった箇条書きの段落は描かれないので、外側の項目に印を付ける
    const opener = token.type !== 'inline' ? token : tokens[i - 1];
    const target = opener?.hidden === true ? tokens[i - 2] : opener;
    target?.attrJoin('class', 'chg');
  });
  return md.renderer.render(tokens, md.options, {});
}

export interface PlanSource {
  markdown: string;
  version: number;
  cliName: string;
  conversation: string;
  createdAt: string;
  /** 1つ前の版の本文。 */
  previous?: string;
}
export interface PlanHtml {
  html: string;
  title: string;
  summary: string;
  /** 前の版に無かった文の数。初めの版では0。 */
  changed: number;
}

export function renderPlan(source: PlanSource): PlanHtml {
  const parts = splitPlan(source.markdown);
  const marks: Marks = { changed: 0 };
  if (source.previous !== undefined) marks.previous = new Set(unitsOf(source.previous));

  const title = plain(parts.title ?? '') || '計画';
  const body = SECTIONS.map(({ key, title: name }) => {
    const section = parts.sections[key];
    const alias =
      section?.heading === undefined ? '' : ` <small>${escape(section.heading)}</small>`;
    const isEmpty = section === undefined || section.markdown === '';
    const content = isEmpty ? '<p class="none">記載なし</p>' : render(section.markdown, marks);
    return `<section class="s-${key}"><h2>${name}${alias}</h2>\n${content}</section>`;
  }).join('\n');
  const other =
    parts.other === ''
      ? ''
      : `<section class="s-other"><h2>その他</h2>\n${render(parts.other, marks)}</section>`;

  const now = new Set(unitsOf(source.markdown));
  const removed = [...(marks.previous ?? [])].filter((text) => !now.has(text));
  const removedHtml =
    removed.length === 0
      ? ''
      : `<details class="removed"><summary>前の版から消えた文（${removed.length}件）</summary><ul>${removed
          .map((text) => `<li><del>${escape(text)}</del></li>`)
          .join('')}</ul></details>`;
  const legend =
    marks.previous === undefined
      ? ''
      : `<p class="legend"><span class="chg">左に線のある文</span>が、前の版から変わった所（${marks.changed}件）</p>`;

  const html = `<!doctype html>
<html lang="ja" data-theme="dark">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>${PLAN_CSS}</style>
</head>
<body>
<header><p class="eyebrow">計画 第${source.version}版</p><h1>${escape(title)}</h1>
<p class="meta">${escape(source.cliName)}｜${escape(source.conversation)}｜${escape(source.createdAt)}</p>${legend}</header>
<main>
${body}
${other}
${removedHtml}
</main>
</body>
</html>
`;
  const lead = parts.sections.conclusion?.markdown ?? parts.other;
  return {
    html,
    title,
    summary: plain(unitsOf(lead)[0] ?? '').slice(0, 200),
    changed: marks.changed,
  };
}
