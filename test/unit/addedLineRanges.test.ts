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

  it('編集量が上限を超えるときは、前後の一致を除いた残りを変更とみなす', () => {
    const middle = (prefix: string): string[] =>
      Array.from({ length: 1500 }, (_, i) => `${prefix}${i}`);
    const before = text('head', ...middle('a'), 'tail');
    const after = text('head', ...middle('b'), 'tail');
    expect(addedLineRanges(before, after)).toEqual([{ start: 1, end: 1500 }]);
  });
});
