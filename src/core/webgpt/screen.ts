/** `browser_snapshot`が返す、画面の木。1行が1つの要素で、字下げが親子を表す。 */

import { CHATGPT } from './request';

export interface Screen {
  /** 読んだままの全文。 */
  all: string;
  /** AIへ渡してよい分。 */
  shown: string;
  /** 省いた分。利用者のほかの会話の題とURLを含む。 */
  hidden: string;
}

const ROW = /^(?: {2})*- \S/;
/** ChatGPTの、会話の履歴が並ぶ所。 */
const SIDE = /^ *- ['"]?(?:navigation|complementary)\b/;
const URL_ROW = /^ *- \/url: "?(.*?)"?$/;
const TALK = /(?:^|\/)c\//;
/** 要素の役割か、リンクの行き先の印。特別な字を含む行は、引用符で囲まれる。 */
const LINK = /^ *- ['"]?(?:link\b|\/url:)/;
const depthOf = (line: string): number => line.length - line.trimStart().length;

/** ChatGPTの会話へのリンクの行き先か。相対の形でも書かれる。 */
function isTalkUrl(line: string): boolean {
  const url = URL_ROW.exec(line)?.[1];
  if (url === undefined || !URL.canParse(url, CHATGPT)) return false;
  const { hostname, pathname } = new URL(url, CHATGPT);
  return hostname === new URL(CHATGPT).hostname && TALK.test(pathname);
}

/** サイドバーと、会話へのリンクを、中身ごと省く。入れ子を読めなければ、省けたと言えないのでundefined。 */
export function readScreen(all: string): Screen | undefined {
  const lines = all.split('\n');
  const isBroken = lines.some(
    (line, at) =>
      !ROW.test(line) || depthOf(line) > (at === 0 ? 0 : depthOf(lines[at - 1] ?? '') + 2),
  );
  if (isBroken) return undefined;
  // 行き先の行の親が、会話へのリンク
  const talks = new Set(
    lines.flatMap((line, at) =>
      isTalkUrl(line)
        ? [lines.findLastIndex((each, above) => above < at && depthOf(each) < depthOf(line))]
        : [],
    ),
  );
  const shown: string[] = [];
  const hidden: string[] = [];
  let head: number | undefined;
  for (const [at, line] of lines.entries()) {
    if (head !== undefined && depthOf(line) <= head) head = undefined;
    if (head === undefined && (SIDE.test(line) || talks.has(at))) head = depthOf(line);
    (head === undefined ? shown : hidden).push(line);
  }
  return { all, shown: shown.join('\n'), hidden: hidden.join('\n') };
}

/** その行の中にある行。 */
function insideOf(lines: readonly string[], at: number): readonly string[] {
  const below = lines.slice(at + 1);
  const end = below.findIndex((line) => depthOf(line) <= depthOf(lines[at] ?? ''));
  return end < 0 ? below : below.slice(0, end);
}

/**
 * refの要素が、リンクか、リンクの中か、リンクを含む物か。画面の文に同じ番号を書いて偽れるので、
 * 番号が出る行を全部見て、1つでも当たればリンクとみなす。
 */
export function isLink(screen: string, ref: string): boolean {
  const lines = screen.split('\n');
  return lines.some((line, at) => line.includes(`[ref=${ref}]`) && isNearLink(lines, at));
}

function isNearLink(lines: readonly string[], at: number): boolean {
  const own = lines[at] ?? '';
  if (LINK.test(own)) return true;
  let depth = depthOf(own);
  for (const line of lines.slice(0, at).reverse()) {
    if (depthOf(line) >= depth) continue;
    depth = depthOf(line);
    if (LINK.test(line)) return true;
  }
  return insideOf(lines, at).some((line) => LINK.test(line));
}
