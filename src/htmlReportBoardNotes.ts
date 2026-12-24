// HTML報告のボードに出す「残り」を、回答の本文から取り出す。追加のAI呼び出しは行わない。

export type BoardKind = 'ask' | 'todo' | 'unverified';

export interface BoardSection {
  kind: BoardKind;
  /** 「なし」とだけ書かれた節は空になる。その種類の残りが無いという記載として扱う。 */
  items: string[];
}

const MAX_LABEL_LENGTH = 40;

const KINDS: readonly { kind: BoardKind; pattern: RegExp }[] = [
  {
    kind: 'ask',
    pattern:
      /^(?:決めてほしい|判断してほしい|確認してほしい|判断が必要|判断待ち|確認待ち|回答待ち|お願い|次の判断)/u,
  },
  {
    kind: 'unverified',
    pattern:
      /^(?:未実行|未確認|未実施|未検証|確かめていない|確認していない|やっていない検証|実行していない|省略した(?:検証|確認|手順))/u,
  },
  {
    kind: 'todo',
    pattern:
      /^(?:残り|残って|残タスク|次の(?:一手|手順|手$|作業|候補|着手|推奨|提案|Issue|セッション)|次に(?:やる|着手|進める)|これからやる|まだやって|やっていないこと|未解決|未着手|今後の(?:作業|予定|対応))/u,
  },
];

/** 見出し語は同じでも、残りの作業を表さないもの。 */
const NOT_REMAINING = /^残り(?:時間|容量|枠|残量|トークン|コンテキスト)|の理由$/u;

/** 残課題の番号（Q01など）を付けて別に管理している見出し。二重に出さない。 */
const NUMBERED = /^(?:残課題|未解決点|残作業|残った指摘|未実測の場面)$/u;

const NOTHING =
  /^(?:特に)?(?:なし|無し|無い|ない|ありません|該当なし|0件)(?:です)?(?:[。．（(].*)?$/u;

const HEADING = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/u;
const BOLD_LINE = /^\s*\*\*([^*]+)\*\*\s*[:：]?\s*$/u;
const LABEL = /^\s*(?:[-*+]\s+)?(?:\*\*)?([^*：:｜。、`]+?)(?:\*\*)?\s*[：:｜](?:\*\*)?\s*(.*)$/u;
const BULLET = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/u;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}/u;

/** カードの1行に使うため、Markdownの記号だけを外す。 */
export function plainText(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\*\*|`/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function kindOf(label: string): BoardKind | undefined {
  const text = plainText(label)
    .replace(/[：:]$/u, '')
    .trim();
  if (text.length > MAX_LABEL_LENGTH || NOT_REMAINING.test(text) || NUMBERED.test(text)) {
    return undefined;
  }
  return KINDS.find(({ pattern }) => pattern.test(text))?.kind;
}

function tableCells(line: string): string {
  return line
    .trim()
    .replace(/^\||\|$/gu, '')
    .split('|')
    .map((cell) => cell.trim())
    .filter(Boolean)
    .join('／');
}

/** 見出しに続く本文を項目に分ける。箇条書きがあれば、前置きの文は項目に数えない。 */
function sectionItems(lines: readonly string[]): string[] {
  const bullets: string[] = [];
  const rows: string[] = [];
  const prose: string[] = [];
  let indent: number | undefined;
  let blank = false;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) {
      blank = true;
      continue;
    }
    const bullet = BULLET.exec(line);
    if (bullet) {
      const depth = bullet[1]?.length ?? 0;
      indent ??= depth;
      if (depth <= indent) bullets.push(bullet[2] ?? '');
    } else if (line.trimStart().startsWith('|')) {
      const isHeader = TABLE_RULE.test(lines[index + 1] ?? '');
      if (!isHeader && !TABLE_RULE.test(line)) rows.push(tableCells(line));
    } else if (blank && (bullets.length > 0 || rows.length > 0) && !/^\s/u.test(line)) {
      // 一覧の後に空行を挟んで始まる文は、別の話題とみなす。
      break;
    } else if (bullets.length === 0 && rows.length === 0) {
      prose.push(line);
    }
    blank = false;
  }
  const items = bullets.length > 0 ? bullets : rows.length > 0 ? rows : prose;
  return items
    .filter((item) => !/^\[[xX]\]\s|^~~.*~~$/u.test(item.trim()))
    .map((item) => plainText(item.replace(/^\s*\[ \]\s+/u, '')))
    .filter((item) => item && !NOTHING.test(item));
}

/** `excluded`は、コード例や引用など本文として読まない行の番号。 */
export function boardSections(result: string, excluded: readonly number[] = []): BoardSection[] {
  const skipped = new Set(excluded);
  const sections: BoardSection[] = [];
  let current: { kind: BoardKind; lines: string[] } | undefined;
  const close = () => {
    if (current?.lines.some((line) => line.trim())) {
      sections.push({ kind: current.kind, items: sectionItems(current.lines) });
    }
    current = undefined;
  };
  for (const [index, line] of result.split('\n').entries()) {
    if (skipped.has(index)) continue;
    const heading = HEADING.exec(line)?.[1] ?? BOLD_LINE.exec(line)?.[1];
    if (heading !== undefined) {
      close();
      const kind = kindOf(heading);
      if (kind) current = { kind, lines: [] };
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,})\s*$/u.test(line)) {
      close();
      continue;
    }
    const label = LABEL.exec(line);
    const kind = label ? kindOf(label[1] ?? '') : undefined;
    if (label && kind) {
      close();
      const body = label[2]?.trim() ?? '';
      if (body) sections.push({ kind, items: sectionItems([body]) });
      else current = { kind, lines: [] };
      continue;
    }
    current?.lines.push(line);
  }
  close();
  return sections;
}
