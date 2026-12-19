/**
 * 文書レビューの担当の評価（Issue #2631、#2642）で比べる候補と、換算額の計算。
 *
 * 単価は100万トークンあたりUSD（2026-12-19と2026-12-20に公式の料金表で確認）。定額の契約の請求とは
 * 一致しないので、候補どうしを比べる目安としてだけ使う。
 */

import { DOC_REVIEW_ASPECT_IDS, type DocReviewAspectId } from '../../../src/docReview/aspects';
import type { TurnTokens } from '../../../src/provider/turnUsage';

export const CANDIDATE_IDS = ['C1', 'X1', 'X2', 'C2', 'X3', 'G1'] as const;
export type CandidateId = (typeof CANDIDATE_IDS)[number];

export type EvalProvider = 'claude' | 'codex' | 'antigravity';

export interface Candidate {
  id: CandidateId;
  provider: EvalProvider;
  model: string;
  effort: string;
  aspects: readonly DocReviewAspectId[];
}

/** #2631で測った候補。 */
export const CANDIDATES: readonly Candidate[] = [
  {
    id: 'C1',
    provider: 'claude',
    model: 'sonnet',
    effort: 'medium',
    aspects: DOC_REVIEW_ASPECT_IDS,
  },
  {
    id: 'X1',
    provider: 'codex',
    model: 'gpt-6-luna',
    effort: 'medium',
    aspects: DOC_REVIEW_ASPECT_IDS,
  },
  {
    id: 'X2',
    provider: 'codex',
    model: 'gpt-6.1-sol',
    effort: 'medium',
    aspects: DOC_REVIEW_ASPECT_IDS,
  },
  { id: 'C2', provider: 'claude', model: 'opus', effort: 'high', aspects: ['author'] },
  { id: 'X3', provider: 'codex', model: 'gpt-6.1-sol', effort: 'high', aspects: ['engineer'] },
];

/**
 * #2642で測る候補。「AIらしい言い回し」は今の担当が十分に安く、結果によらず既定が変わらないので、
 * 本番では測らない。
 */
export const ANTIGRAVITY_CANDIDATE: Candidate = {
  id: 'G1',
  provider: 'antigravity',
  model: 'gemini-helium',
  effort: 'medium',
  aspects: DOC_REVIEW_ASPECT_IDS.filter((aspect) => aspect !== 'aiSmell'),
};

interface Price {
  input: number;
  cacheRead: number;
  /** キャッシュ書き込み。保持時間の別が分からないときは高いほう。 */
  cacheWrite: number;
  /** 5分保持の書き込み。Claudeだけが別の単価を持つ。 */
  cacheWrite5m?: number;
  output: number;
}

const PRICES: Readonly<Record<string, Price>> = {
  sonnet: { input: 2, cacheRead: 0.1, cacheWrite: 4, cacheWrite5m: 2.5, output: 10 },
  opus: { input: 4, cacheRead: 0.2, cacheWrite: 8, cacheWrite5m: 5, output: 20 },
  'gpt-6-luna': { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 },
  'gpt-6.1-sol': { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 },
  'gemini-helium': { input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5 },
};

const USD_PER_WEB_SEARCH: Readonly<Record<EvalProvider, number>> = {
  claude: 10 / 1000,
  codex: 10 / 1000,
  antigravity: 14 / 1000,
};
const TOKENS_PER_UNIT = 1_000_000;

export interface CostInput {
  provider: EvalProvider;
  model: string;
  tokens: TurnTokens;
  /** キャッシュ書き込みのうち5分保持の分。分からなければ渡さない。 */
  cacheWrite5mTokens?: number | undefined;
  webSearches: number;
}

/** 内訳が欠けていて計算できなければ`undefined`。0円とは区別する。 */
export function estimateCostUsd(input: CostInput): number | undefined {
  const price = PRICES[input.model];
  const { inputTokens, cachedInputTokens, outputTokens } = input.tokens;
  if (
    price === undefined ||
    inputTokens === undefined ||
    cachedInputTokens === undefined ||
    outputTokens === undefined
  ) {
    return undefined;
  }
  const cacheWrite = input.tokens.cacheWriteInputTokens ?? 0;
  const shortWrite = price.cacheWrite5m === undefined ? 0 : (input.cacheWrite5mTokens ?? 0);
  // Codexの`inputTokens`はキャッシュ書き込みを含み、Claude Codeの`inputTokens`は含まない
  const plainInput = input.provider === 'codex' ? inputTokens - cacheWrite : inputTokens;
  const tokensUsd =
    (plainInput * price.input +
      cachedInputTokens * price.cacheRead +
      shortWrite * (price.cacheWrite5m ?? 0) +
      (cacheWrite - shortWrite) * price.cacheWrite +
      outputTokens * price.output) /
    TOKENS_PER_UNIT;
  return tokensUsd + input.webSearches * USD_PER_WEB_SEARCH[input.provider];
}
