/** 文書レビューの担当の評価（Issue #2631）で、スクリプトの間を受け渡す形。 */

import type { DocReviewAspectId } from '../../../src/docReview/aspects';
import type { TurnTokens } from '../../../src/provider/turnUsage';
import type { EvalToolCall } from '../secondOpinionEval/types';

import type { CandidateId } from './candidates';

/** 測る文書。`frozen/documents.json`に並べる。 */
export interface EvalDocument {
  id: string;
  /** `frozen/workspaces/`の下の、作業フォルダーの名前。 */
  workspace: string;
  /** 作業フォルダーの中の、文書の相対パス。 */
  path: string;
  /** 依頼文へ書く、想定する読者。 */
  audience: string;
  /** 欠陥を仕込んだ文書か、直した版か。 */
  kind: 'defective' | 'clean';
}

/** 仕込んだ欠陥。`frozen/answers.json`に並べる。 */
export interface Defect {
  id: string;
  documentId: string;
  aspect: DocReviewAspectId;
  location: string;
  /** 放置すると、読み手の判断や作業を誤らせるか。 */
  critical: boolean;
  description: string;
  /** 見つけたと認める条件。 */
  accept: string;
}

export interface TurnRecord {
  key: string;
  phase: string;
  round: number;
  aspect: DocReviewAspectId;
  candidate: CandidateId;
  documentId: string;
  model: string;
  effort: string;
  startedAt: string;
  latencyMs: number;
  response: string;
  tokens: TurnTokens | null;
  cacheWrite5mTokens: number | null;
  costUsd: number | null;
  cliCostUsd: number | null;
  toolCalls: readonly EvalToolCall[];
  webSearches: number;
  deniedCount: number;
  /** 作業フォルダーの外を読んだパス。1つでもあれば無効にして測り直す。 */
  outsidePaths: readonly string[];
  filesChanged: boolean;
  valid: boolean;
  error: string | null;
}
