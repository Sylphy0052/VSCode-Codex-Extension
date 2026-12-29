import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { summarizeLineageIssues } from '../../src/view/lineageIssueStats';

type Row = Parameters<typeof summarizeLineageIssues>[0][number];

let at = 0;
const row = (event: Row['event'], threadId = 't1', extra: Partial<Row> = {}): Row => ({
  at: (at += 1),
  event,
  threadId,
  lineageId: 'L',
  ...extra,
});
const start = (startedIssue: number, threadId = 't1') =>
  row('issueStart', threadId, { startedIssue });
const handoff = (threadId: string, trigger = 'threshold') => row('handoff', threadId, { trigger });
const stops = (rows: Row[]) => summarizeLineageIssues(rows)[0]?.stopsBetweenIssues;

describe('summarizeLineageIssues（Issue #2935）', () => {
  it('mergeの後に待機してから次のIssueへ着手したら、1回止まったと数える', () => {
    expect(stops([start(1), row('merge'), row('turn'), row('turn'), start(2)])).toBe(1);
  });

  it('同じターンの中で次へ進んだときと、mergeより前の待機は数えない', () => {
    expect(stops([start(1), row('merge'), start(2)])).toBe(0);
    expect(stops([start(1), row('turn'), row('merge'), start(2)])).toBe(0);
  });

  it('mergeの記録が無ければ、途中の待機も数える', () => {
    expect(stops([start(1), row('turn'), start(2)])).toBe(1);
  });

  it('自動の引き継ぎで続いたときは数えず、手動の引き継ぎは数える', () => {
    const rows = (trigger: string) => [
      start(1),
      row('merge'),
      row('turn'),
      handoff('t1', trigger),
      start(2, 't2'),
    ];
    expect(stops(rows('threshold'))).toBe(0);
    expect(stops(rows('manual'))).toBe(1);
  });

  it('引き継いだ後に元の会話のターンが終わっても、止まったと数えない', () => {
    const rows = [start(1), row('merge'), handoff('t1'), row('turn', 't1'), start(2, 't2')];
    expect(stops(rows)).toBe(0);
  });

  it('前のIssueへ戻っても新しい着手とは数えない', () => {
    const rows = [start(1), row('turn'), start(2), row('turn'), start(1), row('turn'), start(2)];
    expect(summarizeLineageIssues(rows)).toEqual([
      {
        lineageId: 'L',
        issues: [
          { issue: 1, handoffs: 0 },
          { issue: 2, handoffs: 0 },
        ],
        stopsBetweenIssues: 1,
      },
    ]);
  });

  it('前のIssueへ戻ってから次へ初めて着手しても、その間の待機を数える', () => {
    expect(stops([start(1), start(2), row('turn'), start(1), start(3)])).toBe(1);
  });

  it('引き継ぎを、そのとき着手していたIssueごとに数える（作り直しは1回）', () => {
    const rows = [
      handoff('t0'),
      start(1),
      handoff('t1'),
      handoff('t1'),
      handoff('t2'),
      start(2, 't3'),
      handoff('t3'),
    ];
    expect(summarizeLineageIssues(rows)[0]?.issues).toEqual([
      { issue: 1, handoffs: 2 },
      { issue: 2, handoffs: 1 },
    ]);
  });

  it('引き継いだ元の会話で作業を再開したら、その後の待機と引き継ぎも数える', () => {
    const rows = [
      start(1),
      handoff('t1'),
      start(2, 't1'),
      row('merge', 't1'),
      row('turn', 't1'),
      start(3, 't1'),
      handoff('t1'),
    ];
    expect(summarizeLineageIssues(rows)[0]).toMatchObject({
      issues: [
        { issue: 1, handoffs: 1 },
        { issue: 2, handoffs: 0 },
        { issue: 3, handoffs: 1 },
      ],
      stopsBetweenIssues: 1,
    });
  });

  it('系列ごとに分け、時刻の順に数える。系列の無い記録と着手の無い系列は除く', () => {
    const rows = [start(1), row('merge'), row('turn'), start(2)];
    const result = summarizeLineageIssues([
      ...rows.reverse(),
      { ...start(9, 'x'), lineageId: 'M' },
      { ...start(3), lineageId: undefined },
      row('turn', 'y', { lineageId: 'N' }),
    ]);
    expect(result.map((s) => [s.lineageId, s.stopsBetweenIssues])).toEqual([
      ['L', 1],
      ['M', 0],
    ]);
  });
});

describe('scripts/summarize-lineage-issues.mjs', () => {
  it('作業履歴のディレクトリを読み、壊れた行を飛ばして数だけを出す', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lineage-issues-'));
    try {
      const line = (record: Row) =>
        JSON.stringify({ v: 1, kind: 'session', title: '題名の文', ...record });
      const [first, ...rest] = [start(1), row('merge'), row('turn'), start(2)].map(line);
      writeFileSync(path.join(dir, '2026-12-28.jsonl'), `${first}\nbroken\n`);
      writeFileSync(path.join(dir, '2026-12-29.jsonl'), `${rest.join('\n')}\n`);
      const script = path.resolve(__dirname, '../../scripts/summarize-lineage-issues.mjs');
      const output = execFileSync(process.execPath, [script, dir], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      expect(output).not.toContain('題名の文');
      expect(JSON.parse(output)).toMatchObject({
        lineages: 1,
        multiIssueLineages: 1,
        laterStarts: 1,
        stopsBetweenIssues: 1,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
