import { describe, expect, it } from 'vitest';
import { buildRequirementCoverage } from '../../src/view/missionControlRequirements';
import type {
  OrchestratedTask,
  StageAttempt,
  StageDecision,
} from '../../src/orchestrator/taskRunState';
import { FIXTURE_NOW, makeRun, makeTask } from '../helpers/taskRunFixture';

const SHA = 'a'.repeat(40);
const AT = FIXTURE_NOW.toISOString();

function decision(model: string, effort: string): StageDecision {
  return {
    model,
    effort,
    reason: '',
    instruction: undefined,
    recommended: undefined,
    decidedAt: AT,
  };
}

function attempt(
  id: string,
  model: string,
  effort: string,
  result: 'passed' | 'failed',
): StageAttempt {
  return {
    attemptId: id,
    kind: 'initial',
    startedAt: AT,
    endedAt: AT,
    sessionRef: undefined,
    decision: decision(model, effort),
    requirementRefs: [{ requirementId: 'T1-R1', specRevision: 1 }],
    requirementReport: {
      changeRef: SHA,
      pullRequestNumber: 5,
      results: [{ requirementId: 'T1-R1', specRevision: 1, result, evidence: '根拠' }],
    },
  };
}

function task(overrides: Partial<OrchestratedTask> = {}): OrchestratedTask {
  const base = makeTask('T1', 'review', 'done', {
    title: '題名',
    summary: '要約',
    acceptanceCriteria: ['文言A'],
    pullRequest: { number: 5, url: 'https://github.com/o/r/pull/5' },
  });
  return {
    ...base,
    stages: {
      ...base.stages,
      implement: { ...base.stages.implement, attempts: [attempt('i1', 'sonnet', 'low', 'passed')] },
      review: { ...base.stages.review, attempts: [attempt('r1', 'opus', 'high', 'failed')] },
    },
    ...overrides,
  };
}

describe('要件の比較材料（Issue #2425）', () => {
  it('合否を決めたレビュー回のmodel・effortと入力・文言のダイジェスト、実行先を載せる', () => {
    const run = { ...makeRun([task()]), engine: 'codex' as const };
    const [row] = buildRequirementCoverage(run).coverage;
    expect(row?.criterionDigest).toMatch(/^[0-9a-f]{16}$/u);
    const link = row?.links[0];
    expect(link?.status).toBe('不合格');
    expect(link?.decidedAttemptId).toBe('r1');
    expect(link?.model).toBe('opus');
    expect(link?.effort).toBe('high');
    expect(link?.engine).toBe('codex');
    expect(link?.inputDigest).toMatch(/^[0-9a-f]{16}$/u);
  });

  it('文言が違えば判定基準のダイジェストが、題名が違えば入力のダイジェストが変わる', () => {
    const a = buildRequirementCoverage(makeRun([task()])).coverage[0];
    const b = buildRequirementCoverage(makeRun([task({ acceptanceCriteria: ['文言B'] })]))
      .coverage[0];
    const c = buildRequirementCoverage(makeRun([task({ title: '別の題名' })])).coverage[0];
    expect(a?.criterionDigest).not.toBe(b?.criterionDigest);
    expect(a?.criterionDigest).toBe(c?.criterionDigest);
    expect(a?.links[0]?.inputDigest).not.toBe(c?.links[0]?.inputDigest);
  });

  it('合否が未確定ならmodel・effortを載せない', () => {
    const base = task();
    const open = {
      ...base,
      stages: { ...base.stages, review: { ...base.stages.review, attempts: [] } },
      pullRequest: undefined,
    };
    const link = buildRequirementCoverage(makeRun([open])).coverage[0]?.links[0];
    expect(link?.status).not.toBe('合格');
    expect(link?.status).not.toBe('不合格');
    expect(link?.decidedAttemptId).toBeUndefined();
    expect(link?.model).toBeUndefined();
    expect(link?.effort).toBeUndefined();
  });
});
