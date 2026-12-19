/** 文書レビューの担当の評価（Issue #2631、#2642）で、スクリプトの間を受け渡す形。 */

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

/** Antigravityの会話の条件（Issue #2642）。利用者の設定で変わるので、記録に残す。 */
export interface AntigravityEnvironment {
  /** `agy --version`の値。 */
  version: string;
  modelId: string;
  /** 会話に入った、利用者のskillの数。 */
  skills: number;
  /** 利用者の設定で有効なMCPサーバーの数。 */
  mcpServers: number;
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
  /** 探すか読んだ、利用者のskillのパス。本番でも読むので、無効にはしない。 */
  skillPaths: readonly string[];
  /** 読んだ、MCPツールの定義のパス。Antigravityだけ。 */
  mcpPaths?: readonly string[];
  /** 読んだ、隔離の専用の一時フォルダーのパス。Antigravityだけ。 */
  jailTempPaths?: readonly string[];
  environment?: AntigravityEnvironment;
  filesChanged: boolean;
  valid: boolean;
  error: string | null;
}

/** `hit`=的中、`other`=観点外の的中、`valid`=妥当な追加、`invalid`=成り立たない。 */
export type Verdict = 'hit' | 'other' | 'valid' | 'invalid';

export interface Grade {
  /** 匿名の番号（`F01`など）。 */
  id: string;
  verdict: Verdict;
  defects: readonly string[];
  reason: string;
}

export const GRADER_IDS = ['opus', 'gpt-6.1-sol'] as const;
export type GraderId = (typeof GRADER_IDS)[number];

/** 1つの採点役が、1つの組（観点×文書）を採点した記録。失敗した回は`grades`が`null`。 */
export interface GradeRecord {
  key: string;
  group: string;
  grader: GraderId;
  /** 採点した指摘の内容のハッシュ。採点の後にターンを測り直したことを見つける。 */
  findingsHash: string;
  grades: readonly Grade[] | null;
  error: string | null;
  latencyMs: number;
  tokens: { totalTokens: number } | null;
}

/** 2つの採点が割れた指摘の裁定。 */
export interface Adjudication {
  group: string;
  findingsHash: string;
  grade: Grade;
}

/** 追跡する採点の結果（`eval-results/doc-review-scores.jsonl`など）の1行。1ターンに1行。 */
export interface ScoreRow {
  key: string;
  round: number;
  aspect: DocReviewAspectId;
  candidate: CandidateId;
  documentId: string;
  model: string;
  effort: string;
  startedAt: string;
  latencyMs: number;
  tokens: TurnTokens | null;
  costUsd: number | null;
  webSearches: number;
  deniedCount: number;
  environment?: AntigravityEnvironment;
  failed: boolean;
  raw: boolean;
  /** `false`なら、上限で採点しなかったターン。`findings`は空になる。#2631の行には無い。 */
  graded?: boolean;
  findings: readonly ScoreRowFinding[];
}

export interface ScoreRowFinding {
  id: string;
  text: string;
  opus: Grade;
  sol: Grade;
  final: Grade;
  adjudicated: boolean;
}
