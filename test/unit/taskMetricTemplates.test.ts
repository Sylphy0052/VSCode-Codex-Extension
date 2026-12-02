import { describe, expect, it } from 'vitest';
import type { RunMetrics } from '../../src/orchestrator/runMetrics';
import {
  DEFAULT_MIN_RUNS,
  DEFAULT_THRESHOLD_PCT,
  metricValue,
} from '../../src/orchestrator/runRetrospective';
import {
  metricTemplateEvidence,
  selectWorsenedTemplateMetric,
  TASK_METRIC_TEMPLATES,
  TASK_METRIC_TEMPLATES_VERSION,
  TEMPLATED_TASK_METRICS,
  type TemplatedTaskMetric,
  type WorseningCriteria,
} from '../../src/orchestrator/retrospectiveMetrics/taskMetricTemplates';

const T0 = Date.parse('2026-11-01T00:00:00.000Z');

type Counts = Partial<Record<TemplatedTaskMetric, number>> & { msPerChildIssue?: number };

function metrics(runId: string, i: number, counts: Counts = {}): RunMetrics {
  return {
    schemaVersion: 1,
    kind: 'task',
    runId,
    startedAt: new Date(T0 + i * 60_000).toISOString(),
    finishedAt: new Date(T0 + i * 60_000 + 30_000).toISOString(),
    childIssues: 1,
    sendBacks: counts.sendBacks ?? 0,
    autoRetries: counts.autoRetries ?? 0,
    maxReached: counts.maxReached ?? 0,
    questions: counts.questions ?? 0,
    optimizeTrials: 0,
    gatesResolved: { reflex: 0, orchestrator: 0, user: 0 },
    msPerChildIssue: counts.msPerChildIssue ?? 60_000,
    keys: {
      extensionVersion: '1.0.0',
      promptHash: 'p1',
      limitsHash: 'l1',
      pluginHash: undefined,
      pluginCommits: {},
    },
  };
}

const criteria: WorseningCriteria = {
  thresholdPct: DEFAULT_THRESHOLD_PCT,
  minAbsDelta: { sendBacks: 0.2, autoRetries: 0.2, maxReached: 0.2, questions: 0.2 },
  minRuns: DEFAULT_MIN_RUNS,
  value: metricValue,
};

/** 過去`n`本（どの指標も0回）。 */
function history(n: number, counts: Counts = {}): RunMetrics[] {
  return Array.from({ length: n }, (_, i) => metrics(`h${String(i)}`, i, counts));
}

describe('taskMetricTemplates', () => {
  it('固定文を持つ各指標で、閾値を超えて悪化したときだけ文が返る', () => {
    for (const metric of TEMPLATED_TASK_METRICS) {
      const picked = selectWorsenedTemplateMetric(
        metrics('cur', 99, { [metric]: 1 }),
        history(DEFAULT_MIN_RUNS),
        criteria,
      );
      expect(picked).toEqual({
        metric,
        current: 1,
        baseline: 0,
        runs: DEFAULT_MIN_RUNS,
        template: TASK_METRIC_TEMPLATES[metric],
        evidence: `metricTemplate:${metric}:v${String(TASK_METRIC_TEMPLATES_VERSION)}`,
      });
    }
  });

  it('過去のrunが最小run数に満たないときは返らない', () => {
    expect(
      selectWorsenedTemplateMetric(
        metrics('cur', 99, { sendBacks: 3 }),
        history(DEFAULT_MIN_RUNS - 1),
        criteria,
      ),
    ).toBeUndefined();
  });

  it('閾値未満の増え方では返らない（率と絶対値の両方を見る）', () => {
    // 率は超えるが絶対値の下限（0.2）に届かない
    expect(
      selectWorsenedTemplateMetric(
        metrics('cur', 99, { sendBacks: 0.1 }),
        history(DEFAULT_MIN_RUNS),
        criteria,
      ),
    ).toBeUndefined();
    // 絶対値は超えるが率（20%）に届かない: 平均2に対して2.3（15%）
    expect(
      selectWorsenedTemplateMetric(
        metrics('cur', 99, { questions: 2.3 }),
        history(DEFAULT_MIN_RUNS, { questions: 2 }),
        criteria,
      ),
    ).toBeUndefined();
    // 減った・変わらないときも返らない
    expect(
      selectWorsenedTemplateMetric(
        metrics('cur', 99),
        history(DEFAULT_MIN_RUNS, { sendBacks: 1 }),
        criteria,
      ),
    ).toBeUndefined();
  });

  it('所要時間だけが悪化したときは返らない（固定文を持たない）', () => {
    expect(
      selectWorsenedTemplateMetric(
        metrics('cur', 99, { msPerChildIssue: 10 * 60 * 60_000 }),
        history(DEFAULT_MIN_RUNS),
        criteria,
      ),
    ).toBeUndefined();
  });

  it('子Issueが0件のrunは比べない', () => {
    const current = { ...metrics('cur', 99, { sendBacks: 3 }), childIssues: 0 };
    expect(
      selectWorsenedTemplateMetric(current, history(DEFAULT_MIN_RUNS), criteria),
    ).toBeUndefined();
    // 過去のrunの子Issue0件は数に入れない
    const past = history(DEFAULT_MIN_RUNS).map((m, i) => (i === 0 ? { ...m, childIssues: 0 } : m));
    expect(
      selectWorsenedTemplateMetric(metrics('cur', 99, { sendBacks: 3 }), past, criteria),
    ).toBeUndefined();
  });

  it('複数が悪化したら、平均と下限の大きい方に対する増え方が最大の1つを選ぶ', () => {
    // sendBacks: (1-0)/0.2=5、questions: (3-1)/1=2 → sendBacks
    const picked = selectWorsenedTemplateMetric(
      metrics('cur', 99, { sendBacks: 1, questions: 3 }),
      history(DEFAULT_MIN_RUNS, { questions: 1 }),
      criteria,
    );
    expect(picked?.metric).toBe('sendBacks');
    expect(picked?.baseline).toBe(0);
  });

  it('固定文はrunに固有の値（数字・パス・ID）を含まない1文で、根拠は指標と版だけで決まる', () => {
    for (const metric of TEMPLATED_TASK_METRICS) {
      const text = TASK_METRIC_TEMPLATES[metric];
      expect(text).not.toMatch(/[0-9０-９]/);
      expect(text).not.toMatch(/[/\\`#]/);
      expect(text.endsWith('。')).toBe(true);
      expect(text.slice(0, -1)).not.toContain('。');
      expect(metricTemplateEvidence(metric)).toBe(
        `metricTemplate:${metric}:v${String(TASK_METRIC_TEMPLATES_VERSION)}`,
      );
    }
    expect(Object.keys(TASK_METRIC_TEMPLATES)).not.toContain('msPerChildIssue');
  });
});
