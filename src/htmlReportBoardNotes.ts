// HTML報告のボードに出す「残り」を、回答の本文から取り出す。追加のAI呼び出しは行わない。

import { HANDOFF_ACCEPTED_TOKEN } from './view/handoffAcceptance';

export const BOARD_KINDS = ['ask', 'todo', 'unverified'] as const;
export type BoardKind = (typeof BOARD_KINDS)[number];

export interface BoardSection {
  kind: BoardKind;
  /** 「なし」とだけ書かれた節は空になる。その種類の残りが無いという記載として扱う。 */
  items: string[];
}

const MAX_LABEL_LENGTH = 40;
const RECEIPT_LINE = new RegExp(`^\\s*${HANDOFF_ACCEPTED_TOKEN}\\s+\\S+\\s*$`, 'u');

/** 引き継ぎの受領だけを伝える行か。作業の中身ではないので、題名・冒頭の文・残りには使わない。 */
export function isReceiptLine(line: string): boolean {
  return RECEIPT_LINE.test(line);
}

const KINDS: readonly { kind: BoardKind; pattern: RegExp }[] = [
  {
    kind: 'ask',
    pattern:
      /^(?:決めてほしい|判断してほしい|確認してほしい|判断が必要|判断待ち|確認待ち|回答待ち|お願い(?:$|が|したい|事項)|次の判断)/u,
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

/** 「残りの2件も修正しました」のように、終わったことを述べる文。残りの一覧の見出しではない。 */
const FINISHED = /(?:ました|だった|された|できます|(?<!未)(?:済み|完了))$/u;

/** 「残っている作業はありません」のように、残りが無いことを見出しで述べたもの。 */
const NOTHING_LABEL = /(?:ありません|なし|無し)$/u;

/** 「なし。ただし…」のように条件が続くものは、項目として残す。 */
const NOTHING =
  /^(?:残り(?:の作業)?は)?(?:特に)?(?:なし|無し|ありません|該当なし|0件)(?:です)?(?:[（(](?:すべて|全て|全部|いずれも)[^（()）]*[)）])?[。．]?(?:以上(?:です)?[。．]?)?$/u;

const BOLD_LINE = /^\*\*([^*]+)\*\*(?:[（(][^（()）]*[)）])?[:：]?$/u;
const BULLET = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/u;
const TABLE_RULE = /^\|?\s*:?-{2,}/u;
/** 1行が長い回答で照合に時間をかけないよう、ラベルはこの長さまでの間で探す。 */
const LABEL_SEARCH_MAX = 80;
const BOLD_LEVEL = 7;
const LABEL_LEVEL = 8;

/** カードの1行に使うため、Markdownの記号だけを外す。 */
export function plainText(text: string): string {
  return text
    .replace(/!?\[([^\][]{0,300})\]\([^()]{0,500}\)/gu, '$1')
    .replace(/\*\*|`/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

interface Label {
  kind: BoardKind;
  isNothing: boolean;
}

function readLabel(label: string): Label | undefined {
  // 先頭の番号や記号と、末尾の補足の括弧は見出し語に数えない。
  const text = plainText(label)
    .replace(/^[^\p{L}]+/u, '')
    .replace(/[（(].*$/u, '')
    .replace(/[：:]$/u, '')
    .trim();
  if (text.length > MAX_LABEL_LENGTH || NOT_REMAINING.test(text) || NUMBERED.test(text)) {
    return undefined;
  }
  const kind = KINDS.find(({ pattern }) => pattern.test(text))?.kind;
  if (!kind) return undefined;
  if (NOTHING_LABEL.test(text)) return { kind, isNothing: true };
  return FINISHED.test(text) ? undefined : { kind, isNothing: false };
}

/** Markdownの見出しと、太字だけの行。`level`が小さいほど上位。 */
function readHeading(line: string): { text: string; level: number } | undefined {
  const marks = /^#{1,6}(?=\s)/u.exec(line)?.[0];
  if (marks) return { text: line.slice(marks.length).trim(), level: marks.length };
  const bold = BOLD_LINE.exec(line)?.[1];
  return bold === undefined ? undefined : { text: bold, level: BOLD_LEVEL };
}

/** 括弧の中の区切りは、ラベルの終わりとみなさない。 */
function labelEnd(text: string): number {
  let depth = 0;
  for (let index = 0; index < Math.min(text.length, LABEL_SEARCH_MAX); index++) {
    const char = text.charAt(index);
    if (/[（(]/u.test(char)) depth++;
    else if (/[)）]/u.test(char)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && /[：:｜]/u.test(char)) return index;
  }
  return -1;
}

function readInlineLabel(line: string): (Label & { body: string }) | undefined {
  const text = line.replace(/^[-*+]\s+/u, '');
  const at = labelEnd(text);
  if (at <= 0 || /[。、`]/u.test(text.slice(0, at))) return undefined;
  const label = readLabel(text.slice(0, at));
  return (
    label && {
      ...label,
      body: text
        .slice(at + 1)
        .replace(/^\s*\*\*/u, '')
        .trim(),
    }
  );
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
      const isHeader = TABLE_RULE.test((lines[index + 1] ?? '').trim());
      if (!isHeader && !TABLE_RULE.test(line.trim())) rows.push(tableCells(line));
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
  // 小見出しごとに一覧が分かれるため、本文は小見出しの単位で持つ。
  let current: { kind: BoardKind; level: number; blocks: string[][] } | undefined;
  const close = () => {
    if (current?.blocks.some((lines) => lines.some((line) => line.trim()))) {
      sections.push({ kind: current.kind, items: current.blocks.flatMap(sectionItems) });
    }
    current = undefined;
  };
  for (const [index, line] of result.split('\n').entries()) {
    if (skipped.has(index) || isReceiptLine(line)) continue;
    const text = line.trim();
    const heading = readHeading(text);
    if (heading) {
      const label = readLabel(heading.text);
      if (!label && current && heading.level > current.level) {
        current.blocks.push([]);
        continue;
      }
      close();
      if (label?.isNothing) sections.push({ kind: label.kind, items: [] });
      else if (label) current = { kind: label.kind, level: heading.level, blocks: [[]] };
      continue;
    }
    if (/^(?:-{3,}|\*{3,})$/u.test(text)) {
      close();
      continue;
    }
    const label = readInlineLabel(text);
    if (label) {
      close();
      if (label.body || label.isNothing) {
        sections.push({
          kind: label.kind,
          items: label.isNothing ? [] : sectionItems([label.body]),
        });
      } else current = { kind: label.kind, level: LABEL_LEVEL, blocks: [[]] };
      continue;
    }
    current?.blocks.at(-1)?.push(line);
  }
  close();
  return sections;
}
