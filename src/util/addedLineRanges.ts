/**
 * 変更前と変更後の全文を比べ、変更後側で追加・変更された行の範囲を求める（issue #2800）。
 *
 * Claude CodeのEdit・Write由来の差分はハンク見出しを持たず、差分の文字列からは変更後の
 * 行番号が分からない。差分エディタを開くときには両側の全文がそろっているので、それを使う。
 */

/** 変更後側の行の範囲（0始まり、終端を含む）。 */
export interface LineRange {
  start: number;
  end: number;
}

/** 変更前と変更後で同じ行の組（0始まりの行番号）。 */
interface LineMatch {
  before: number;
  after: number;
}

/** 連続した変更。変更後側に行が無い（削除だけの）ときは `end` が `start - 1` になる。 */
interface Change extends LineRange {
  isInsertionOnly: boolean;
}

/**
 * 比較を打ち切る編集量（削除行と追加行の合計）。途中経過の控えは編集量の2乗に比例して増え、
 * この値で約16MBになる。超えたときは、前後の一致を除いた残り全体を変更とみなす。
 */
const MAX_EDIT_DISTANCE = 2000;

/** 変更後側で追加・変更された行の範囲。削除だけの変更は、変更後側に行が無いため含まない。 */
export function addedLineRanges(before: string, after: string): readonly LineRange[] {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const changes = findChanges(beforeLines, afterLines);
  const ranges = changes.map((change, index) =>
    change.isInsertionOnly
      ? widenInsertion(afterLines, change, {
          start: (changes[index - 1]?.end ?? -1) + 1,
          end: (changes[index + 1]?.start ?? afterLines.length) - 1,
        })
      : { start: change.start, end: change.end },
  );
  return mergeRanges(ranges.filter((range) => range.end >= range.start));
}

/** VS Codeのドキュメントと同じ行の数え方にする。改行コードだけの違いは変更に数えない。 */
function splitLines(text: string): string[] {
  return text.split(/\r\n|\n|\r/u);
}

function findChanges(before: readonly string[], after: readonly string[]): readonly Change[] {
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) {
    head++;
  }
  let tail = 0;
  while (
    tail < shorter - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail++;
  }
  const beforeEnd = before.length - tail;
  const afterEnd = after.length - tail;
  const matches = matchLines(before.slice(head, beforeEnd), after.slice(head, afterEnd)) ?? [];

  const changes: Change[] = [];
  let previous: LineMatch = { before: head - 1, after: head - 1 };
  const boundaries = [
    ...matches.map((match) => ({ before: match.before + head, after: match.after + head })),
    { before: beforeEnd, after: afterEnd },
  ];
  for (const next of boundaries) {
    const isInsertionOnly = next.before === previous.before + 1;
    if (!isInsertionOnly || next.after > previous.after + 1) {
      changes.push({ start: previous.after + 1, end: next.after - 1, isInsertionOnly });
    }
    previous = next;
  }
  return changes;
}

/**
 * 追加だけの変更を、同じ結果になる位置まで前後へ広げる。`bounds` は隣の変更までの範囲。
 *
 * 空行や `}` のような同じ行が隣にあると、どの行が追加されたのかは1つに決まらない
 * （関数を1つ足したとき、前の空行と後ろの空行のどちらが追加分かは区別できない）。差分エディタが
 * 色を付ける位置がこちらの計算とずれても断らないよう、追加とみなせる行をすべて含める。
 */
function widenInsertion(lines: readonly string[], range: LineRange, bounds: LineRange): LineRange {
  const length = range.end - range.start + 1;
  let { start, end } = range;
  while (start > bounds.start && lines[start - 1] === lines[start - 1 + length]) {
    start--;
  }
  while (end < bounds.end && lines[end + 1] === lines[end + 1 - length]) {
    end++;
  }
  return { start, end };
}

/** 重なる範囲と隣り合う範囲をまとめる。選んだ行が1つの範囲に収まるかで判定されるため。 */
function mergeRanges(ranges: readonly LineRange[]): readonly LineRange[] {
  const merged: LineRange[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last !== undefined && range.start <= last.end + 1) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, range.end) };
    } else {
      merged.push(range);
    }
  }
  return merged;
}

/**
 * 最短の編集で一致する行の組を、前から順に求める（Myersの方法）。編集量が上限を超えたら
 * `undefined`。対角線 `k` は「変更前の行番号 - 変更後の行番号」。
 */
function matchLines(
  before: readonly string[],
  after: readonly string[],
): readonly LineMatch[] | undefined {
  const limit = Math.min(before.length + after.length, MAX_EDIT_DISTANCE);
  const center = limit + 1;
  /** 対角線ごとに、最も進んだ変更前の行番号 */
  const furthest = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  for (let distance = 0; distance <= limit; distance++) {
    // 戻り道で読むのは対角線 -distance-1 から distance+1 までなので、その分だけ控える
    trace.push(furthest.slice(center - distance - 1, center + distance + 2));
    for (let k = -distance; k <= distance; k += 2) {
      let x = stepStart(furthest, center, k, distance).x;
      while (x < before.length && x - k < after.length && before[x] === after[x - k]) {
        x++;
      }
      furthest[center + k] = x;
      if (x >= before.length && x - k >= after.length) {
        return backtrack(trace, before.length, after.length);
      }
    }
  }
  return undefined;
}

/** 対角線 `k` へ1手で進む起点。`isAddition` なら変更後の1行を足し、偽なら変更前の1行を消す。 */
function stepStart(
  furthest: Int32Array,
  center: number,
  k: number,
  distance: number,
): { x: number; isAddition: boolean } {
  const fromRemoval = furthest[center + k - 1] ?? 0;
  const fromAddition = furthest[center + k + 1] ?? 0;
  const isAddition = k === -distance || (k !== distance && fromRemoval < fromAddition);
  return { x: isAddition ? fromAddition : fromRemoval + 1, isAddition };
}

/** 控えた途中経過を終点から逆にたどり、一致した行の組を集める。 */
function backtrack(
  trace: readonly Int32Array[],
  beforeLength: number,
  afterLength: number,
): readonly LineMatch[] {
  const matches: LineMatch[] = [];
  let x = beforeLength;
  let y = afterLength;
  for (const [distance, furthest] of [...trace.entries()].reverse()) {
    const step = stepStart(furthest, distance + 1, x - y, distance);
    while (x > step.x) {
      x--;
      y--;
      matches.push({ before: x, after: y });
    }
    if (step.isAddition) {
      y--;
    } else {
      x--;
    }
  }
  return matches.reverse();
}
