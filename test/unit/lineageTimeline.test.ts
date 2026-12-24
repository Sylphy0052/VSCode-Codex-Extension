import { describe, expect, it } from 'vitest';
import type { McLineageEdge } from '../../src/webview/missionControl/protocol';
import {
  lineageRows,
  matchesLineageQuery,
  lineageSteps,
} from '../../src/webview/missionControl/lineageTimeline';

const handoff = (parent: string, child: string, at: number, abandoned?: true): McLineageEdge => ({
  parent,
  child,
  kind: 'handoff',
  at,
  abandoned,
});
const fork = (parent: string, child: string, at?: number): McLineageEdge => ({
  parent,
  child,
  kind: 'fork',
  at,
});
const refs = (through: string, edges: McLineageEdge[]): string[] =>
  lineageSteps(through, edges).map((s) => s.ref);

describe('lineageSteps（Issue #2742）', () => {
  // a → b → c → d。bは作り直しで放棄したx、分岐yを持ち、xからはzへ続いた
  const edges = [
    handoff('c', 'd', 30),
    handoff('b', 'c', 20),
    handoff('b', 'x', 15, true),
    fork('b', 'y', 25),
    handoff('x', 'z', 18),
    handoff('a', 'b', 10),
  ];

  it('途中の会話から開いても、最初から最後まで古い順に並ぶ', () => {
    expect(refs('b', edges)).toEqual(['a', 'b', 'c', 'd']);
    expect(refs('d', edges)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('経路に入らない子を、分かれた会話の「別の続き」にし、放棄と分岐を見分ける', () => {
    const steps = lineageSteps('d', edges);
    expect(steps.map((s) => s.branches.length)).toEqual([0, 2, 0, 0]);
    expect(steps[1]?.branches).toEqual(
      expect.arrayContaining([
        { ref: 'x', kind: 'handoff', abandoned: true },
        { ref: 'y', kind: 'fork', abandoned: false },
      ]),
    );
  });

  it('別の続きを選ぶと、その会話を必ず通り、元の続きが「別の続き」に回る', () => {
    expect(refs('x', edges)).toEqual(['a', 'b', 'x', 'z']);
    expect(refs('y', edges)).toEqual(['a', 'b', 'y']);
    const branches = lineageSteps('x', edges)[1]?.branches.map((b) => b.ref);
    expect(branches?.sort()).toEqual(['c', 'y']);
  });

  it('下へは放棄していない最後の引き継ぎ先だけをたどり、分岐の先へは進まない', () => {
    // 記録の並びではなく時刻で最後を決める
    expect(refs('p', [handoff('p', 'new', 9), handoff('p', 'old', 3)])).toEqual(['p', 'new']);
    expect(refs('p', [handoff('p', 'q', 3, true)])).toEqual(['p']);
    expect(refs('p', [fork('p', 'q', 3)])).toEqual(['p']);
  });

  it('1つ前との関係と移った時刻を持ち、先頭の会話には無い', () => {
    expect(lineageSteps('y', edges).map((s) => [s.kind, s.at])).toEqual([
      [undefined, undefined],
      ['handoff', 10],
      ['fork', 25],
    ]);
  });

  it('同じ親子に引き継ぎと分岐があれば1件にまとめ、引き継ぎとして扱う', () => {
    const both = [fork('p', 'q'), handoff('p', 'q', 4), handoff('p', 'r', 5)];
    expect(lineageSteps('p', both)[0]?.branches).toEqual([
      { ref: 'q', kind: 'handoff', abandoned: false },
    ]);
  });

  it('循環した記録と自分自身への関係でも止まり、関係が無ければ1件だけ返す', () => {
    const loop = [handoff('a', 'b', 1), handoff('b', 'a', 2), handoff('a', 'a', 3)];
    expect(refs('a', loop)).toEqual(['b', 'a']);
    expect(refs('solo', [])).toEqual(['solo']);
  });
});

describe('lineageRows（Issue #2810）', () => {
  const steps = ['a', 'b', 'c', 'd', 'e'].map((ref) => ({ ref, branches: [] }));
  const rows = (kept: string) =>
    lineageRows(steps, (step) => kept.includes(step.ref)).map((row) =>
      'ref' in row ? row.ref : `${row.place}${String(row.hidden)}`,
    );

  it('隠れた区間を、前・間・後の件数に置き換える', () => {
    expect(rows('abcde')).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(rows('bd')).toEqual(['before1', 'b', 'between1', 'd', 'after1']);
    expect(rows('ae')).toEqual(['a', 'between3', 'e']);
    expect(rows('')).toEqual([]);
  });
});

describe('matchesLineageQuery（Issue #2810）', () => {
  it('全角・半角と大文字・小文字を区別せず、すべての語を含むものだけに一致する', () => {
    expect(matchesLineageQuery('ａｇｙ　#27', ['#2736 Agyの確認', undefined])).toBe(true);
    expect(matchesLineageQuery('agy 無い語', ['#2736 Agyの確認'])).toBe(false);
  });

  it('別の項目にまたがる文字列には一致しない', () => {
    expect(matchesLineageQuery('確認応答', ['確認', '応答'])).toBe(false);
  });
});
