import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { selectionRangeIn } from '../../src/webview/missionControl/errorQuote';

/** 画面の選択を出力の文字位置へ直す（Issue #2401）。 */

function setup() {
  // 検索の強調で`mark`に分かれた出力と、切り詰めの印。pre の外にも文字を置く
  const dom = new JSDOM(
    '<p id="outside">outside</p><pre id="out">error <mark>A</mark>: first\nerror B<span>…（続き）</span></pre>',
  );
  const doc = dom.window.document;
  const pre = doc.getElementById('out') as HTMLElement;
  const selection = dom.window.getSelection();
  const select = (startNode: Node, startOffset: number, endNode: Node, endOffset: number) => {
    const range = doc.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    selection?.removeAllRanges();
    selection?.addRange(range);
    return selection;
  };
  return { doc, pre, select, selection };
}

describe('selectionRangeIn', () => {
  it('強調の`mark`をまたぐ選択も、出力の文字位置で返す', () => {
    const { pre, select } = setup();
    const head = pre.firstChild as Text; // "error "
    const tail = pre.childNodes[2] as Text; // ": first\nerror B"
    const range = selectionRangeIn(pre, select(head, 2, tail, 4));
    expect(range).toEqual({ start: 2, end: 11 });
    expect(pre.textContent?.slice(2, 11)).toBe('ror A: fi');
  });

  it('選択が無い・閉じている・出力の外へはみ出すときは返さない', () => {
    const { doc, pre, select } = setup();
    expect(selectionRangeIn(pre, null)).toBeUndefined();
    const head = pre.firstChild as Text;
    expect(selectionRangeIn(pre, select(head, 1, head, 1))).toBeUndefined();
    const outside = (doc.getElementById('outside') as HTMLElement).firstChild as Text;
    expect(selectionRangeIn(pre, select(outside, 0, head, 3))).toBeUndefined();
  });

  it('切り詰めの印まで選んだ位置は出力の長さを超えて返る（quoteErrorが出力の終わりで止める）', () => {
    const { pre, select } = setup();
    const mark = (pre.lastChild as HTMLElement).firstChild as Text;
    const head = pre.firstChild as Text;
    const range = selectionRangeIn(pre, select(head, 0, mark, 2));
    expect(range?.start).toBe(0);
    expect(range?.end).toBe('error A: first\nerror B'.length + 2);
  });
});
