import { describe, expect, it } from 'vitest';
import { compareEvidence, compareRuns } from '../../src/webview/missionControl/evidenceComparison';
import type {
  McProvider,
  McRequirement,
  McRequirementLink,
  McRun,
} from '../../src/webview/missionControl/protocol';

interface Spec {
  id?: string;
  status?: McRequirementLink['status'];
  model?: string;
  effort?: string;
  engine?: McProvider;
  criterion?: string;
  input?: string;
}

function req(spec: Spec = {}): McRequirement {
  const status = spec.status ?? '合格';
  const settled = status === '合格' || status === '不合格';
  return {
    requirementId: spec.id ?? 'T1-R1',
    specRevision: 1,
    text: '文言',
    criterionDigest: spec.criterion ?? 'c1',
    links: [
      {
        taskId: 'T1',
        status,
        records: [
          {
            stage: 'review',
            attemptId: 'a1',
            changeRef: 'x',
            pullRequestNumber: 7,
            result: status,
            evidence: '根拠',
          },
        ],
        inputDigest: spec.input ?? 'i1',
        engine: spec.engine ?? 'claude',
        ...(settled ? { model: spec.model ?? 'opus', effort: spec.effort ?? 'high' } : {}),
      },
    ],
  };
}

function run(runId: string, specs: Spec[]): McRun {
  return {
    runId,
    engine: 'claude',
    requirements: {
      coverage: specs.map(req),
      missing: [],
      history: [],
      tasks: [
        {
          taskId: 'T1',
          title: 't',
          design: 'd',
          change: '',
          pullRequestUrl: 'https://github.com/o/r/pull/7',
        },
      ],
    },
  } as unknown as McRun;
}

const verdict = (runs: McRun[], id = 'T1-R1'): string =>
  compareEvidence(runs, 'b', 'a', id).verdict;

describe('compareEvidence（Issue #2425）', () => {
  it('不合格から合格は改善、合格から不合格は悪化、同じなら不変', () => {
    expect(verdict([run('b', [{ status: '不合格' }]), run('a', [{}])])).toBe('改善');
    expect(verdict([run('b', [{}]), run('a', [{ status: '不合格' }])])).toBe('悪化');
    expect(verdict([run('b', [{}]), run('a', [{}])])).toBe('不変');
  });

  it('悪化だけを抜き出せ、比較不能は件数に入らない', () => {
    const before = run('b', [
      { id: 'X', status: '合格' },
      { id: 'Y', status: '合格' },
      { id: 'Z', status: '不合格' },
      { id: 'W', status: '合格', model: 'sonnet' },
    ]);
    const after = run('a', [
      { id: 'X', status: '不合格' },
      { id: 'Y', status: '合格' },
      { id: 'Z', status: '合格' },
      { id: 'W', status: '不合格' },
    ]);
    const result = compareRuns([before, after], 'b', 'a');
    expect(result.items.filter((i) => i.verdict === '悪化').map((i) => i.requirementId)).toEqual([
      'X',
    ]);
    expect(result.counts).toEqual({ 改善: 1, 悪化: 1, 不変: 1, 比較不能: 1 });
  });

  it('片方だけモデルが違う組は改善に数えず、理由にモデルを示す', () => {
    const result = compareEvidence(
      [run('b', [{ status: '不合格', model: 'sonnet' }]), run('a', [{ model: 'opus' }])],
      'b',
      'a',
      'T1-R1',
    );
    expect(result.verdict).toBe('比較不能');
    expect(result.reason).toContain('モデルが違う');
  });

  it('effortだけが違う組も比較不能', () => {
    const result = compareEvidence(
      [run('b', [{ effort: 'low' }]), run('a', [{ effort: 'high' }])],
      'b',
      'a',
      'T1-R1',
    );
    expect(result.reason).toContain('effortが違う');
  });

  it('実行先だけが違う組は、モデルとeffortが同じなら比べられる', () => {
    const result = compareEvidence(
      [run('b', [{ status: '不合格', engine: 'claude' }]), run('a', [{ engine: 'codex' }])],
      'b',
      'a',
      'T1-R1',
    );
    expect(result.verdict).toBe('改善');
    expect(result.evidence.before?.engine).toBe('claude');
    expect(result.evidence.after?.engine).toBe('codex');
    expect(result.evidence.after?.pullRequestUrl).toBe('https://github.com/o/r/pull/7');
  });

  it('欠測は比較不能にする（片方のrunに無い・合否が決まっていない・runが無い）', () => {
    expect(verdict([run('b', []), run('a', [{}])])).toBe('比較不能');
    expect(verdict([run('b', [{ status: '未確認' }]), run('a', [{}])])).toBe('比較不能');
    expect(verdict([run('a', [{}])])).toBe('比較不能');
    expect(compareEvidence([run('b', [{}])], 'b', 'a', 'T1-R1').reason).toContain('欠測');
  });

  it('同じIDでも文言や入力が違えば比較不能', () => {
    const c = compareEvidence(
      [run('b', [{ criterion: 'c1' }]), run('a', [{ criterion: 'c2' }])],
      'b',
      'a',
      'T1-R1',
    );
    expect(c.verdict).toBe('比較不能');
    expect(c.reason).toContain('判定基準が違う');
    const i = compareEvidence(
      [run('b', [{ input: 'i1' }]), run('a', [{ input: 'i2' }])],
      'b',
      'a',
      'T1-R1',
    );
    expect(i.reason).toContain('入力が違う');
  });

  it('複数タスクのlinkは、全部合格なら合格、不合格が1つでもあれば不合格、それ以外は欠測', () => {
    const multi = (id: string, statuses: McRequirementLink['status'][]): McRun => {
      const r = run(id, [{}]);
      const base = r.requirements?.coverage[0];
      if (!base) throw new Error('fixture');
      base.links = statuses.map((status, n) => ({
        ...req({ status }).links[0]!,
        taskId: `T${String(n + 1)}`,
      }));
      return r;
    };
    expect(verdict([run('b', [{ status: '不合格' }]), multi('a', ['合格', '合格'])])).toBe('改善');
    expect(verdict([run('b', [{ status: '合格' }]), multi('a', ['合格', '不合格'])])).toBe('悪化');
    expect(verdict([run('b', [{ status: '合格' }]), multi('a', ['合格', '未確認'])])).toBe(
      '比較不能',
    );
    // 未確定のタスクはmodelを持たないが、確定したタスクの設定だけで比べる。
    expect(verdict([run('b', [{ status: '合格' }]), multi('a', ['不合格', '未確認'])])).toBe(
      '悪化',
    );
  });

  it('linksが空の要件は欠測、同じIDが複数版あれば最新の版で比べる', () => {
    const empty = run('a', [{}]);
    empty.requirements!.coverage[0]!.links = [];
    expect(verdict([run('b', [{}]), empty])).toBe('比較不能');
    const versions = run('a', [{ status: '合格', criterion: 'old' }, { status: '不合格' }]);
    versions.requirements!.coverage[1]!.specRevision = 2;
    expect(verdict([run('b', [{ status: '合格' }]), versions])).toBe('悪化');
  });

  it('同じrunどうしは不変、存在しないrunIdは欠測で比較不能', () => {
    const runs = [run('a', [{}])];
    expect(compareRuns(runs, 'a', 'a').counts['不変']).toBe(1);
    const missing = compareRuns(runs, 'x', 'a');
    expect(missing.counts['比較不能']).toBe(1);
    expect(missing.items[0]?.reason).toContain('欠測');
  });

  it('根拠は合否を決めた実行回の記録を使う', () => {
    const r = run('a', [{}]);
    const link = r.requirements!.coverage[0]!.links[0]!;
    link.decidedAttemptId = 'a1';
    link.records.push({ ...link.records[0]!, attemptId: 'a2', evidence: '後の記録' });
    const c = compareEvidence([run('b', [{}]), r], 'b', 'a', 'T1-R1');
    expect(c.evidence.after?.attemptId).toBe('a1');
    expect(c.evidence.after?.evidence).toBe('根拠');
  });
});
