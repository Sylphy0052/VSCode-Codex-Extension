/** 観点ごとの担当を、計測の前に決めた規則で選ぶ（Issue #2631）。 */

import type { DocReviewAspectId } from '../../../src/docReview/aspects';

import type { CandidateId } from './candidates';

/** 計測した時点の既定の担当を、候補の名前で表したもの。 */
const DEFAULT_CANDIDATES: Readonly<Record<DocReviewAspectId, CandidateId>> = {
  author: 'C2',
  reader: 'X2',
  editor: 'C1',
  manager: 'X2',
  engineer: 'X3',
  novice: 'C1',
  aiSmell: 'C1',
};

const MAX_FAILED = 1;
const MAX_DETECTED_GAP = 2;
const MAX_CRITICAL_GAP = 1;
const MAX_INVALID_GAP_PER_TURN = 1;
/** 今の既定からこの割合以上は安くならないなら、既定を変えない。 */
const MIN_SAVING = 0.2;

export interface CandidateScore {
  candidate: CandidateId;
  turns: number;
  failed: number;
  /** 書式が崩れたターンの数。 */
  raw: number;
  detected: number;
  detectedByRound: readonly number[];
  criticalDetected: number;
  other: number;
  valid: number;
  invalid: number;
  /** 内訳が欠けたターンがあれば`null`。 */
  costUsd: number | null;
  totalTokens: number;
  meanSeconds: number;
  deniedCount: number;
}

export interface Decision {
  chosen: CandidateId;
  /** 規則ごとに、外した候補と理由。 */
  steps: readonly string[];
}

function costOf(score: CandidateScore): number {
  if (score.costUsd === null) throw new Error(`${score.candidate}の換算額を計算できません`);
  return score.costUsd;
}

export function decide(aspect: DocReviewAspectId, scores: readonly CandidateScore[]): Decision {
  const current = DEFAULT_CANDIDATES[aspect];
  const steps: string[] = [];
  let rest = scores;
  const keep = (label: string, isKept: (score: CandidateScore) => boolean): void => {
    const dropped = rest.filter((score) => !isKept(score)).map((score) => score.candidate);
    if (dropped.length > 0) steps.push(`${label}で外した: ${dropped.join('、')}`);
    rest = rest.filter(isKept);
  };

  keep('1 失敗の数', (score) => score.failed <= MAX_FAILED);
  if (rest.length === 0) return { chosen: current, steps: [...steps, '全候補が外れ、既定のまま'] };

  const mostDetected = Math.max(...rest.map((score) => score.detected));
  keep('2 検出数', (score) => mostDetected - score.detected <= MAX_DETECTED_GAP);

  const mostCritical = Math.max(...rest.map((score) => score.criticalDetected));
  keep('3 重大の検出数', (score) => mostCritical - score.criticalDetected <= MAX_CRITICAL_GAP);

  const fewestInvalid = Math.min(...rest.map((score) => score.invalid / score.turns));
  keep(
    '4 成り立たない指摘',
    (score) => score.invalid / score.turns - fewestInvalid <= MAX_INVALID_GAP_PER_TURN,
  );

  const cheapest = rest.reduce((best, score) => (costOf(score) < costOf(best) ? score : best));
  const currentScore = rest.find((score) => score.candidate === current);
  if (currentScore !== undefined && currentScore !== cheapest) {
    const saving = 1 - costOf(cheapest) / costOf(currentScore);
    if (saving < MIN_SAVING) {
      steps.push(`5 ${cheapest.candidate}との差が${(saving * 100).toFixed(0)}%なので既定のまま`);
      return { chosen: current, steps };
    }
  }
  return { chosen: cheapest.candidate, steps };
}
