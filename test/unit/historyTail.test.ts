import { describe, expect, it } from 'vitest';
import { unrecordedTurns } from '../../src/view/historyTail';

// 控えは見出しの後に空行を入れず、応答の断片を区切りなしでつなぐ。会話記録は空行でつなぐ
describe('会話記録にまだ無い発話を、控えから取り出す（Issue #2814）', () => {
  const before = '利用者\n前の指示\n\n応答\n完了しました。';

  it('全部書かれていれば何も返さない', () => {
    const recorded = `${before}\n\n利用者\n続き\n\n応答\n続きの応答`;
    expect(unrecordedTurns(recorded, '利用者\n続き\n応答\n続きの応答')).toBe('');
  });

  it('1ターンに応答が複数あっても、書かれていれば二重に出さない', () => {
    const recorded = `${before}\n\n利用者\n続き\n\n応答\n調べます。\n\n直しました。`;
    expect(unrecordedTurns(recorded, '利用者\n続き\n応答\n調べます。直しました。')).toBe('');
  });

  it('前の応答と同じ文の応答でも、書かれていないターンを落とさない', () => {
    const held = '利用者\n続き\n応答\n完了しました。';
    expect(unrecordedTurns(before, held)).toBe(held);
  });

  it('途中まで書かれているとき、書かれていないターンだけを返す', () => {
    const second = '利用者\n2つ目\n応答\n2つ目の応答';
    const held = `利用者\n1つ目\n応答\n1つ目の応答\n\n${second}`;
    const first = `${before}\n\n利用者\n1つ目\n\n応答\n1つ目の応答`;
    expect(unrecordedTurns(first, held)).toBe(second);
    // 指示と応答の一部だけが書かれたターンは、指示から返す
    expect(unrecordedTurns(`${first}\n\n利用者\n2つ目`, held)).toBe(second);
    expect(unrecordedTurns(`${first}\n\n利用者\n2つ目\n\n応答\n2つ目`, held)).toBe(second);
  });

  it.each([
    ['最後', '利用者\n続き\n応答\n', '利用者\n続き'],
    [
      '途中',
      '利用者\n続き\n応答\n\n\n利用者\n次\n応答\n次の応答',
      '利用者\n続き\n\n利用者\n次\n\n応答\n次の応答',
    ],
  ])('%sのターンに応答が無くても、指示が書かれていれば二重に出さない', (_name, held, written) => {
    expect(unrecordedTurns(`${before}\n\n${written}`, held)).toBe('');
  });

  it('先頭を切り詰めた控えでも、書かれていれば何も返さない', () => {
    const recorded = `${before}\n\n利用者\n続き\n\n応答\n長い応答の終わり`;
    expect(unrecordedTurns(recorded, '応答の終わり')).toBe('');
  });

  it('記録が空なら全部返す', () => {
    const held = '利用者\n続き\n応答\n続きの応答';
    expect(unrecordedTurns('', held)).toBe(held);
  });

  it('同じ字が続く長い発話でも、短い時間で比べ終える', () => {
    const long = 'a'.repeat(64_000);
    const started = performance.now();
    expect(unrecordedTurns(long + 'b', long)).toBe(long);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
