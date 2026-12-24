import { describe, expect, it } from 'vitest';
import { addedLineRanges } from '../../src/util/addedLineRanges';

const text = (...lines: string[]): string => lines.join('\n');

describe('addedLineRanges（issue #2800: 変更前後の全文から変更後の行を求める）', () => {
  it('置き換えた行だけを返し、前後の行は含めない', () => {
    expect(addedLineRanges(text('a', 'b', 'c'), text('a', 'B', 'c'))).toEqual([
      { start: 1, end: 1 },
    ]);
  });

  it('離れた変更は別々の範囲にし、間の変わらない行は含めない', () => {
    const before = text('1', '2', '3', '4', '5', '6', '7');
    const after = text('1', 'x', '3', '4', 'y', 'z', '6', '7');
    expect(addedLineRanges(before, after)).toEqual([
      { start: 1, end: 1 },
      { start: 4, end: 5 },
    ]);
  });

  it('削除だけの変更は範囲を返さない', () => {
    expect(addedLineRanges(text('a', 'b', 'c'), text('a', 'c'))).toEqual([]);
  });

  it('変更が無ければ範囲を返さない', () => {
    expect(addedLineRanges(text('a', 'b'), text('a', 'b'))).toEqual([]);
  });

  it('先頭と末尾への追加を返す', () => {
    expect(addedLineRanges(text('m'), text('x', 'm', 'y'))).toEqual([
      { start: 0, end: 0 },
      { start: 2, end: 2 },
    ]);
  });

  it('関数を足したときは、前後のどちらの空行も追加分として扱う', () => {
    const before = text('f() {', '  1', '}', '', 'h() {', '  3', '}');
    const after = text('f() {', '  1', '}', '', 'g() {', '  2', '}', '', 'h() {', '  3', '}');
    // 追加は4〜7行目とも、3〜6行目とも、2〜5行目とも読める
    expect(addedLineRanges(before, after)).toEqual([{ start: 2, end: 7 }]);
  });

  it('置き換えた行の隣に同じ行があっても、変わらない行へは広げない', () => {
    expect(addedLineRanges(text('x', 'old', 'x'), text('x', 'x', 'x', 'x'))).toEqual([
      { start: 1, end: 2 },
    ]);
  });

  it('改行コードだけの違いは変更に数えない', () => {
    expect(addedLineRanges('a\r\nb\r\nc', 'a\nB\nc')).toEqual([{ start: 1, end: 1 }]);
  });

  it('追加だけの変更は、後ろの同じ行へも広げる', () => {
    // 追加は「T z」とも「z T」とも読める。先頭の置き換えとは、変わらない q で分かれる
    expect(addedLineRanges(text('A', 'q', 'T'), text('B', 'q', 'T', 'z', 'T'))).toEqual([
      { start: 0, end: 0 },
      { start: 2, end: 4 },
    ]);
  });

  it('広げた範囲が隣の変更と接したら、1つの範囲にまとめる', () => {
    // 追加は「q z」とも「z q」とも読め、置き換えた先頭の行と隣り合う
    const before = text('A', 'q', 'T', 'e');
    const after = text('B', 'q', 'z', 'q', 'T', 'f');
    expect(addedLineRanges(before, after)).toEqual([
      { start: 0, end: 3 },
      { start: 5, end: 5 },
    ]);
  });

  it('隣の変更より先にある変わらない行へは広げない', () => {
    // 先頭の c は、b を消した位置より前にあるので変わらない
    const before = text('c', 'b', 'c', 'a');
    const after = text('c', 'c', 'c', 'a', 'z');
    expect(addedLineRanges(before, after)).toEqual([
      { start: 1, end: 2 },
      { start: 4, end: 4 },
    ]);
  });

  describe('編集量の上限', () => {
    /** 全行が違う `half` 行ずつの間に、変わらない行を1つ挟む */
    const rewritten = (prefix: string, half: number): string => {
      const lines = Array.from({ length: half * 2 }, (_, i) => `${prefix}${i}`);
      return text('head', ...lines.slice(0, half), 'same', ...lines.slice(half), 'tail');
    };

    it('上限までは、間の変わらない行を除く', () => {
      expect(addedLineRanges(rewritten('a', 500), rewritten('b', 500))).toEqual([
        { start: 1, end: 500 },
        { start: 502, end: 1001 },
      ]);
    });

    it('上限を超えたら、前後の一致を除いた残り全体を変更とみなす', () => {
      expect(addedLineRanges(rewritten('a', 501), rewritten('b', 501))).toEqual([
        { start: 1, end: 1003 },
      ]);
    });
  });
});
