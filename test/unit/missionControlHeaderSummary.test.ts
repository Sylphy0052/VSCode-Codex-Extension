import { describe, expect, it } from 'vitest';
import { checkWebMessage } from '../../src/view/missionControlWebPolicy';
import {
  isBrowserHiddenCommand,
  isBrowserHiddenRunOp,
} from '../../src/webview/missionControl/browserLimits';
import {
  buildHeaderSummary,
  RUNS_UNAVAILABLE_REASON,
} from '../../src/webview/missionControl/headerSummary';
import type { McKeyCommand } from '../../src/webview/missionControl/keys';
import type {
  McPendingItem,
  McRepo,
  McRun,
  McRunOp,
  McSession,
} from '../../src/webview/missionControl/protocol';

// 集計に使う項目だけを持つ最小の形（Issue #2518）
const session = (id: string, repoKey: string, cwdFull: string, changedCount?: number): McSession =>
  ({
    key: id,
    repoKey,
    cwdFull,
    gitCounts: changedCount === undefined ? undefined : { changedCount },
  }) as unknown as McSession;

const pending = (
  id: string,
  repoKey: string,
  kind: McPendingItem['kind'],
  createdAt: number,
): McPendingItem => ({ id, repoKey, kind, createdAt }) as unknown as McPendingItem;

const run = (runId: string, state: string): McRun => ({ runId, state }) as unknown as McRun;

const repos = [
  { key: 'b', label: 'beta' },
  { key: 'a', label: 'alpha' },
] as unknown as McRepo[];

describe('buildHeaderSummary', () => {
  it('要対応をプロジェクト別・古い順に分け、種類を3区分へまとめる', () => {
    const summary = buildHeaderSummary({
      sessions: [],
      pending: [
        pending('p1', 'b', 'toolApproval', 30),
        pending('p2', 'a', 'askUserQuestion', 20),
        pending('p3', 'b', 'handoff', 10),
        pending('p4', 'x', 'taskRunQuestion', 5),
      ],
      runs: [],
      repos,
    });
    expect(summary.attentionTotal).toBe(4);
    expect(summary.attention.map((g) => g.repoLabel)).toEqual(['alpha', 'beta', 'x']);
    const beta = summary.attention[1];
    expect(beta?.items.map((i) => [i.item.id, i.kind])).toEqual([
      ['p3', 'handoff'],
      ['p1', 'approval'],
    ]);
    expect(summary.attention[2]?.items[0]?.kind).toBe('question');
  });

  it('Runが取れないときは理由を持たせ、取れたときは実行中と待ちだけを出す', () => {
    const none = buildHeaderSummary({ sessions: [], pending: [], runs: undefined, repos });
    expect(none.runs).toEqual({ unavailable: RUNS_UNAVAILABLE_REASON, active: [] });
    const some = buildHeaderSummary({
      sessions: [],
      pending: [],
      runs: [run('r1', 'running'), run('r2', 'done'), run('r3', 'waiting')],
      repos,
    });
    expect(some.runs.unavailable).toBeUndefined();
    expect(some.runs.active.map((r) => r.runId)).toEqual(['r1', 'r3']);
  });

  it('未commit数は作業フォルダーごとに1回だけ数え、取れないフォルダーを別に数える', () => {
    const s1 = session('s1', 'a', '/w/a', 3);
    const summary = buildHeaderSummary({
      sessions: [
        s1,
        session('s2', 'a', '/w/a', 3),
        session('s3', 'a', '/w/a2', 0),
        session('s4', 'b', '/w/b'),
        session('s5', 'b', '/w/b2', 2),
      ],
      pending: [],
      runs: [],
      repos,
    });
    expect(summary.git.changed).toBe(5);
    expect(summary.git.unavailable).toBe(1);
    const [alpha, beta] = summary.git.groups;
    expect(alpha).toMatchObject({ repoLabel: 'alpha', changed: 3, unavailable: 0 });
    expect(alpha?.first).toBe(s1);
    expect(beta).toMatchObject({ repoLabel: 'beta', changed: 2, unavailable: 1 });
    expect(beta?.first?.key).toBe('s5');
  });

  it('同じフォルダーで先頭の会話に数が無くても、数を持つ会話から拾う', () => {
    const summary = buildHeaderSummary({
      sessions: [session('s1', 'a', '/w/a'), session('s2', 'a', '/w/a', 4)],
      pending: [],
      runs: [],
      repos,
    });
    expect(summary.git.changed).toBe(4);
    expect(summary.git.unavailable).toBe(0);
    expect(summary.git.groups[0]?.first?.key).toBe('s2');
  });
});

describe('browserLimits', () => {
  const runOps: McRunOp[] = ['switch', 'pause', 'unpause', 'suspend', 'resume', 'finish'];

  it.each(runOps)('runの操作 %s の表示は、許可表と食い違わない', (op) => {
    const allowed = checkWebMessage({ type: 'runOp', seq: 1, op, runId: 'r' }).allowed;
    expect(isBrowserHiddenRunOp(op)).toBe(!allowed);
  });

  it.each<[McKeyCommand, boolean]>([
    [{ kind: 'sessionOp', op: 'clear' } as McKeyCommand, true],
    [{ kind: 'sessionOp', op: 'rewind' } as McKeyCommand, true],
    [{ kind: 'sessionOp', op: 'fork' } as McKeyCommand, true],
    [{ kind: 'sessionOp', op: 'handoff' } as McKeyCommand, true],
    [{ kind: 'taskOp', op: 'stop' } as McKeyCommand, true],
    [{ kind: 'taskOp', op: 'retry' } as McKeyCommand, false],
    [{ kind: 'lifecycle', op: 'delete' } as McKeyCommand, true],
    [{ kind: 'lifecycle', op: 'archive' } as McKeyCommand, false],
    [{ kind: 'runOp', op: 'pause' } as McKeyCommand, false],
    [{ kind: 'runOp', op: 'finish' } as McKeyCommand, true],
  ])('キーの操作 %o を隠すか: %s', (command, hidden) => {
    expect(isBrowserHiddenCommand(command)).toBe(hidden);
  });
});
