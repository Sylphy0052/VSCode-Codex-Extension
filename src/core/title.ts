/** 会話の題。始めは依頼の1行目で、最初の応答の後に1回だけ、CLIが作った短い題に替える。 */
import { toLabel, toLine } from './label';

const MAX_TITLE = 40;
/** 題を作らせるときに渡す、依頼の長さ。 */
const MAX_TITLE_SOURCE = 2_000;
/** `#12`や`Issue 12`のような、Issueなどの番号。 */
const NUMBERS =
  /(?:[#!]|\b(?:issue|pull request|pr|mr|bug|ticket)s?\b|\b(?:pr|mr)(?=\d)|課題|イシュー|チケット)[\s:-]*[#!]?(\d+)/gi;

export function firstTitle(request: string): string {
  return toLabel(request.trim().split('\n')[0] ?? '', MAX_TITLE);
}

/** 題を作らせるときに渡す文。伏せてから切る。 */
export function titleSource(request: string): string {
  return toLabel(request, MAX_TITLE_SOURCE);
}

/** CLIが返した題。使えなければundefined。 */
export function usableTitle(raw: string | undefined, request: string): string | undefined {
  const title = toLine(raw ?? '')
    .replace(/^["'「『`]+|["'」』`。]+$/gu, '')
    .trim();
  if (title === '') return undefined;
  // 依頼に無い番号は、別のIssueの仕事に見える
  const known = new Set(request.normalize('NFKC').match(/\d+/g));
  const numbers = [...title.normalize('NFKC').matchAll(NUMBERS)].map(([, number = '']) => number);
  return numbers.every((number) => known.has(number)) ? toLabel(title, MAX_TITLE) : undefined;
}
