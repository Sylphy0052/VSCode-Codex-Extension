/** 引き継ぐかを決めるために、応答と項目から読む印。どれも、AIに聞かずに決められる物だけ。 */
import type { Item } from '../../shared/model';

/** 問いかけを探す、終わりからの行の数。 */
const ASKING_LINES = 3;
const ASKING =
  /([？?]|(ます|です|でしょう|ません|ましょう|よい|いい|ない|べき|どれ|どちら)か。?)\s*(\*\*|」|\)|）)?。?\s*$/;
/** 引き継ぎ文の見出しを探す、囲いの始めからの行の数。 */
const HEADING_LINES = 3;
const HANDOFF_HEADING = /^schema:\s*handoff\/v1\s*$/;
const FENCE = /^\s{0,3}(`{3,})([^`]*)$/;

interface Fence {
  /** 始まりと終わりの行の番号。 */
  from: number;
  to: number;
}

/** 閉じてあるコードの囲い。中にある短い囲いは、中身とみなす。 */
function fencesIn(lines: readonly string[]): Fence[] {
  const found: Fence[] = [];
  let open: { from: number; length: number } | undefined;
  lines.forEach((line, index) => {
    const [, marks = '', info = ''] = FENCE.exec(line) ?? [];
    if (marks === '') return;
    if (open === undefined) open = { from: index, length: marks.length };
    else if (marks.length >= open.length && info.trim() === '') {
      found.push({ from: open.from, to: index });
      open = undefined;
    }
  });
  return found;
}

/** AIの応答が、利用者への問いかけで終わっているか。コードの囲いの中は見ない。 */
export function isAsking(text: string): boolean {
  const lines = text.split('\n');
  const fences = fencesIn(lines);
  return lines
    .filter((_, index) => !fences.some(({ from, to }) => from <= index && index <= to))
    .filter((line) => line.trim() !== '')
    .slice(-ASKING_LINES)
    .some((line) => ASKING.test(line));
}

/** AIの応答が、引き継ぎ文の囲いで終わっているか。途中に引用した物や、ほかの囲いの中の見本は数えない。 */
export function endsWithHandoff(text: string): boolean {
  const lines = text.trimEnd().split('\n');
  const last = fencesIn(lines).at(-1);
  if (last?.to !== lines.length - 1) return false;
  return lines
    .slice(last.from + 1, last.to)
    .filter((line) => line.trim() !== '')
    .slice(0, HEADING_LINES)
    .some((line) => HANDOFF_HEADING.test(line.trim()));
}

/** 利用者が、この会話で頼んだか答えたか。許可だけは、新しい頼みではないので数えない。 */
function isUserAct(item: Item): boolean {
  switch (item.kind) {
    case 'user':
      return (
        item.from === undefined &&
        item.isOpening !== true &&
        item.delivery !== 'lost' &&
        item.delivery !== 'queued'
      );
    case 'question':
      return item.state === 'answered';
    case 'plan':
      return item.state === 'approved' || item.state === 'revised';
    default:
      return false;
  }
}
export const countUserActs = (items: readonly Item[]): number => items.filter(isUserAct).length;
