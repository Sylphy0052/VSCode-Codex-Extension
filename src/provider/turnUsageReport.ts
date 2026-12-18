/**
 * `TurnTokens`（`turnUsage.ts`）と構造が合う最小の形。`turnUsage.ts`はNodeのモジュールを読むので、
 * webviewの型検査へ引き込まないよう、ここでは直接importしない。
 */
interface TokenFields {
  inputTokens?: number | undefined;
  cachedInputTokens?: number | undefined;
  cacheWriteInputTokens?: number | undefined;
  outputTokens?: number | undefined;
  totalTokens?: number | undefined;
}

/** 期間別の集計（Issue #2432）へ渡すターンの利用量。会話の本文やアカウント名は持たない。 */
export type UsageCli = 'claude' | 'codex' | 'antigravity';

/**
 * - final: ターンの確定値
 * - provisional: 途中で切れたターンの、最後に見えた値
 * - missing: 利用量を取れなかったターン（件数だけ数える）
 */
export type TurnUsageStatus = 'final' | 'provisional' | 'missing';

/** 1つのモデルが1ターンで使った分。取れなかった項目は持たない（0へ丸めない）。 */
export interface ModelTurnUsage {
  model: string;
  /** キャッシュ読み取りを除く入力。 */
  inputTokens?: number | undefined;
  cachedInputTokens?: number | undefined;
  cacheWriteInputTokens?: number | undefined;
  outputTokens?: number | undefined;
  totalTokens?: number | undefined;
  /** CLIが返した費用（USD）。取れなければ持たない。 */
  costUsd?: number | undefined;
}

export interface TurnUsageReport {
  cli: UsageCli;
  /** アカウントの参照（プロファイルID）。名前ではない。 */
  account: string;
  conversation: string;
  /** 同じターンの再送を1件にするためのCLI側のID。 */
  turnId: string;
  /** ターンの利用量が確定した時刻（ms）。 */
  at: number;
  status: TurnUsageStatus;
  models: readonly ModelTurnUsage[];
}

/** jsonlの1行。 */
export interface TurnUsageRecord extends TurnUsageReport {
  v: 1;
}

export type TurnUsageSink = (report: TurnUsageReport) => void;

/** `TurnTokens`をモデルの行へ直す。何も取れていなければ`undefined`。 */
export function modelUsageFromTokens(
  model: string,
  tokens: TokenFields | undefined,
  costUsd?: number,
): ModelTurnUsage | undefined {
  if (tokens === undefined && costUsd === undefined) {
    return undefined;
  }
  const row: ModelTurnUsage = { model };
  if (tokens?.inputTokens !== undefined) row.inputTokens = tokens.inputTokens;
  if (tokens?.cachedInputTokens !== undefined) row.cachedInputTokens = tokens.cachedInputTokens;
  if (tokens?.cacheWriteInputTokens !== undefined) {
    row.cacheWriteInputTokens = tokens.cacheWriteInputTokens;
  }
  if (tokens?.outputTokens !== undefined) row.outputTokens = tokens.outputTokens;
  if (tokens?.totalTokens !== undefined) row.totalTokens = tokens.totalTokens;
  if (costUsd !== undefined) row.costUsd = costUsd;
  return row;
}
