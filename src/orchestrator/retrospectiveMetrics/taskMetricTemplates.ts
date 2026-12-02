/**
 * task runで悪化した指標から、工程プロンプトの定型文へ足す固定文を選ぶ（Issue #2246）。
 *
 * - 改善案の入口が教訓（`.agents/run-notes.jsonl`）だけだと、taskのrunからは昇格できる教訓が
 *   作られず、改善案が1件も出ない。指標ごとの固定文をコードに置き、悪化した指標の文を直接選ぶ
 * - 固定文はrunに固有の値（件数・ID・パス・工程名）を含めず、単独で意味が通る1文にする。
 *   文言を変えたら`TASK_METRIC_TEMPLATES_VERSION`を上げる（改善案の冪等キーと墓標が版で決まるため）
 * - 悪化の判定は、改善の評価と同じ閾値・最小run数を使う。値は呼び出し側から受け取り、ここでは決めない
 *
 * `vscode`にも入出力にも依存しない純粋関数。
 */

import type { RunMetrics } from '../runMetrics';

/** 固定文の表の版。文言を1つでも変えたら上げる。 */
export const TASK_METRIC_TEMPLATES_VERSION = 1;

/** 固定文を持つtaskの指標。所要時間（`msPerChildIssue`）は子Issueの大きさで揺れ、1文で狙えないので持たない。 */
export const TEMPLATED_TASK_METRICS = [
  'sendBacks',
  'autoRetries',
  'maxReached',
  'questions',
] as const;
export type TemplatedTaskMetric = (typeof TEMPLATED_TASK_METRICS)[number];

/** 指標ごとの固定文（版`TASK_METRIC_TEMPLATES_VERSION`）。工程セッションへ渡す定型文の候補。 */
export const TASK_METRIC_TEMPLATES: Readonly<Record<TemplatedTaskMetric, string>> = {
  sendBacks: 'レビューへ渡す前に、受入基準の各項目を満たしているかを自分で順に確かめる。',
  autoRetries: 'やり直す前に、前回の失敗の原因を出力とログで確かめ、同じ手順を繰り返さない。',
  maxReached:
    '作業を小さな区切りに分け、区切りごとに終えてから次へ進み、送信回数の上限の内側で工程を終える。',
  questions:
    '質問する前に、Issueの本文・コード・ドキュメントで確かめられることを調べ、調べても決まらないことだけを質問する。',
};

/** 改善案の根拠（`ImprovementSpec.evidence`）に入れる値。指標と表の版だけで決まる。 */
export function metricTemplateEvidence(metric: TemplatedTaskMetric): string {
  return `metricTemplate:${metric}:v${String(TASK_METRIC_TEMPLATES_VERSION)}`;
}

/** 悪化の判定に使う条件。改善の評価（`evaluateImprovement`）と同じ値を渡す。 */
export interface WorseningCriteria {
  /** 過去の平均に対する増え方（%）。これを超えたら悪化。 */
  thresholdPct: number;
  /** 増え方の絶対値の下限。 */
  minAbsDelta: Readonly<Record<TemplatedTaskMetric, number>>;
  /** 比べる過去のrunの最小数。値を持つ過去のrunがこれに満たない指標は判定しない。 */
  minRuns: number;
  /** runの指標の値（子Issueあたりに均した値）。値が無ければ`undefined`。 */
  value: (m: RunMetrics, metric: TemplatedTaskMetric) => number | undefined;
}

/** 悪化した指標と、拡張が計算した値。 */
export interface WorsenedTemplateMetric {
  metric: TemplatedTaskMetric;
  /** 今回のrunの値。 */
  current: number;
  /** 過去のrunの平均。 */
  baseline: number;
  /** 平均に使った過去のrunの数。 */
  runs: number;
  /** 固定文。 */
  template: string;
  /** 根拠（`metricTemplate:<指標>:v<版>`）。 */
  evidence: string;
}

/**
 * 固定文を持つ指標のうち、今回のrunが過去のrunの平均から閾値を超えて悪化したものを1つ選ぶ。
 * 複数あれば`selectTargetMetric`と同じ比べ方（平均と下限の大きい方に対する増え方）で最も悪化した
 * ものにする。悪化した指標が無ければ`undefined`（先頭の指標へ退避しない）。
 */
export function selectWorsenedTemplateMetric(
  current: RunMetrics,
  history: readonly RunMetrics[],
  criteria: WorseningCriteria,
): WorsenedTemplateMetric | undefined {
  let best: WorsenedTemplateMetric | undefined;
  let bestExcess = 0;
  for (const metric of TEMPLATED_TASK_METRICS) {
    const value = criteria.value(current, metric);
    if (value === undefined) {
      continue;
    }
    const past = history.flatMap((m) => {
      const v = criteria.value(m, metric);
      return v === undefined ? [] : [v];
    });
    if (past.length < criteria.minRuns) {
      continue;
    }
    const baseline = past.reduce((a, b) => a + b, 0) / past.length;
    const minAbsDelta = criteria.minAbsDelta[metric];
    const worsened =
      value > baseline * (1 + criteria.thresholdPct / 100) && value - baseline >= minAbsDelta;
    if (!worsened) {
      continue;
    }
    const excess = (value - baseline) / Math.max(baseline, minAbsDelta);
    if (best === undefined || excess > bestExcess) {
      bestExcess = excess;
      best = {
        metric,
        current: value,
        baseline,
        runs: past.length,
        template: TASK_METRIC_TEMPLATES[metric],
        evidence: metricTemplateEvidence(metric),
      };
    }
  }
  return best;
}
