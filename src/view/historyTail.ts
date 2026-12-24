/** 応答がまだ無いターンの見出し。会話記録には応答の見出しごと無い。 */
const EMPTY_ANSWER = /\n応答\n(?=\s*(?:利用者\n|$))/gu;
const TURN_BOUNDARY = /\n\n(?=利用者\n)/u;

/**
 * 控えと会話記録では、見出しの後の空行と、1ターンに複数ある応答のつなぎ方が違う。
 * 空白を除いて比べる。
 */
function comparable(text: string): string {
  return text.replace(EMPTY_ANSWER, '\n').replace(/\s+/gu, '');
}

/** `head`の先頭と`body`の末尾が重なる最長の長さ（KMP法）。 */
function overlapLength(body: string, head: string): number {
  const fallback = [0];
  const extend = (matched: number, char: string | undefined): number => {
    let length = matched;
    while (length > 0 && head[length] !== char) length = fallback[length - 1] ?? 0;
    return head[length] === char ? length + 1 : 0;
  };
  for (let i = 1; i < head.length; i++) fallback.push(extend(fallback[i - 1] ?? 0, head[i]));
  let matched = 0;
  for (const char of body.slice(-head.length).split('')) matched = extend(matched, char);
  return matched;
}

/**
 * 控え（`held`）のうち、会話記録（`recorded`）にまだ書かれていないターンから後ろを返す
 * （Issue #2814）。全部書かれていれば空文字。途中まで書かれたターンは、指示から返す。
 */
export function unrecordedTurns(recorded: string, held: string): string {
  const head = comparable(held);
  const covered = overlapLength(comparable(recorded), head);
  if (covered === head.length) return '';
  const turns = held.split(TURN_BOUNDARY);
  let end = 0;
  const first = turns.findIndex((_turn, i) => {
    end = comparable(turns.slice(0, i + 1).join('\n\n')).length;
    return end > covered;
  });
  return turns.slice(Math.max(first, 0)).join('\n\n');
}
