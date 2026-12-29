/** 計画のMarkdownを、決まった欄へ分ける。どの欄にも入らない文は「その他」に全部残す。 */
import MarkdownIt from 'markdown-it';

export const SECTIONS = [
  {
    key: 'conclusion',
    title: '結論',
    aliases: ['概要', '要約', '要旨', 'summary', 'conclusion', 'overview', 'tl;dr', 'goal', '目的'],
  },
  {
    key: 'changes',
    title: '前の版から変えた所',
    aliases: [
      '前の版からの変更',
      '前の版からの変更点',
      '前回からの変更',
      '前回からの変更点',
      'changes from previous version',
      'changes since last version',
      'what changed',
    ],
  },
  {
    key: 'steps',
    title: '進め方',
    aliases: [
      '手順',
      '実装手順',
      '実装計画',
      '実装方針',
      '作業手順',
      '変更内容',
      'steps',
      'plan',
      'approach',
      'implementation',
      'implementation plan',
      'implementation steps',
      'proposed changes',
    ],
  },
  {
    key: 'rejected',
    title: '採らなかった案',
    aliases: [
      '却下した案',
      '代替案',
      '検討した代替案',
      'alternatives',
      'alternatives considered',
      'rejected alternatives',
    ],
  },
  {
    key: 'risks',
    title: 'リスク',
    aliases: ['懸念', '懸念点', '注意点', 'リスクと対策', 'risk', 'risks', 'risks and mitigations'],
  },
  {
    key: 'questions',
    title: '決めてほしいこと',
    aliases: [
      '確認事項',
      '確認したいこと',
      '未決事項',
      '質問',
      'questions',
      'open questions',
      'user review required',
      'decisions needed',
    ],
  },
] as const;

export type SectionKey = (typeof SECTIONS)[number]['key'];

export interface PlanSection {
  /** AIが書いた見出し。決まった見出しと同じなら無い。 */
  heading?: string;
  markdown: string;
}
export interface PlanParts {
  title?: string;
  sections: Partial<Record<SectionKey, PlanSection>>;
  other: string;
}

function normalize(heading: string): string {
  return heading
    .normalize('NFKC')
    .replace(/[*_`]/g, '')
    .replace(/^\s*(?:第?\d+[章節]?[.):、]?|[①-⑳])\s*/, '')
    .replace(/[(（][^)）]*[)）]\s*$/, '')
    .replace(/[:：。.\s]+$/, '')
    .trim()
    .toLowerCase();
}

const KEY_BY_HEADING = new Map<string, SectionKey>(
  SECTIONS.flatMap(({ key, title, aliases }) =>
    [title, ...aliases].map((name) => [normalize(name), key] as const),
  ),
);

function isCanonical(key: SectionKey, heading: string): boolean {
  return SECTIONS.some((section) => section.key === key && section.title === heading.trim());
}

const parser = new MarkdownIt({ html: false }).disable('reference');

interface Heading {
  level: number;
  text: string;
  start: number;
  end: number;
}

/** コードの中の `#` を見出しと取り違えないよう、Markdownとして読んで見出しを拾う。 */
function findHeadings(markdown: string): Heading[] {
  const tokens = parser.parse(markdown, {});
  return tokens.flatMap((token, i) => {
    if (token.type !== 'heading_open' || token.level !== 0 || token.map === null) return [];
    const [start, end] = token.map;
    return [{ level: Number(token.tag.slice(1)), text: tokens[i + 1]?.content ?? '', start, end }];
  });
}

export function splitPlan(markdown: string): PlanParts {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const headings = findHeadings(lines.join('\n'));
  const slice = (from: number, to: number): string => lines.slice(from, to).join('\n').trim();
  const sections: PlanParts['sections'] = {};
  const other: string[] = [slice(0, headings[0]?.start ?? lines.length)];
  let title: string | undefined;
  let current: { key: SectionKey; level: number } | undefined;

  const append = (key: SectionKey, text: string, heading?: string): void => {
    const before = sections[key];
    const body = [before?.markdown, text].filter((t) => t !== undefined && t !== '').join('\n\n');
    const label = before?.heading ?? heading;
    sections[key] = label === undefined ? { markdown: body } : { heading: label, markdown: body };
  };

  const keys = headings.map((heading) => KEY_BY_HEADING.get(normalize(heading.text)));
  const isTitle = (i: number): boolean =>
    i === 0 &&
    headings[0]?.level === 1 &&
    (keys[0] === undefined || headings.some((h, j) => h.level > 1 && keys[j] !== undefined));

  headings.forEach((heading, i) => {
    const end = headings[i + 1]?.start ?? lines.length;
    const body = slice(heading.end, end);
    const whole = slice(heading.start, end);
    const key = keys[i];
    if (isTitle(i)) {
      title = heading.text.trim();
      other.push(body);
    } else if (current !== undefined && heading.level > current.level) {
      append(current.key, whole);
    } else if (key === undefined) {
      current = undefined;
      other.push(whole);
    } else {
      // 同じ欄の見出しが2回出たら、2つ目の見出しも文として残す
      if (sections[key] !== undefined) append(key, whole);
      else if (isCanonical(key, heading.text)) append(key, body);
      else append(key, body, heading.text.trim());
      current = { key, level: heading.level };
    }
  });

  const rest = other.filter((text) => text !== '').join('\n\n');
  return title === undefined ? { sections, other: rest } : { title, sections, other: rest };
}
