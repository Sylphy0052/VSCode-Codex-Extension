/** CLIが使ったトークンの量。利用枠の残りは、別に読む。 */
import type { CliId } from './model';

export interface Tokens {
  /** キャッシュから読んだ分を除いた入力。 */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** CLIが計算した金額。知らせてこないCLIには無い。 */
  costUsd?: number;
}
/** modelが空なら、分からなかった。 */
export interface Spent extends Tokens {
  model: string;
}
/** CLIを動かしたが、使った量の知らせが届かなかった1件。0とは分ける。 */
export interface Unmeasured {
  model: string;
  isUnknown: true;
}
/** 会話の累計。鍵はモデル。 */
export type Totals = Readonly<Record<string, Tokens>>;

/** 使った量を見る期間。どれも今日を含む。 */
export type Period = 'today' | 'week' | 'month';
export const PERIODS: Record<Period, { name: string; days: number }> = {
  today: { name: '今日', days: 1 },
  week: { name: '7日', days: 7 },
  month: { name: '30日', days: 30 },
};
export interface UsageRow extends Spent {
  /** 金額の分からない応答が混ざっていて、costUsdが一部だけの合計か。 */
  isCostPartial?: true;
}
export interface UsageTable {
  /** モデルごとの合計。多い順。 */
  rows: UsageRow[];
  /** そのうち、題と、流れに残さない質問の分。 */
  asked?: Tokens;
  /** そのうち、画像の生成の分。 */
  drawn?: Tokens;
  /** 量が分からなかった物の数。rowsには入っていない。 */
  unknown?: { answers: number; asked: number; drawn: number };
}
/** 記録が無いCLIの表は無い。 */
export type UsageTables = Record<Period, Partial<Record<CliId, UsageTable>>>;
/** broken: 読めずに飛ばした行の数。problem: 記録を読めなかった理由。 */
export type UsageView =
  { tables: UsageTables; broken: Record<Period, number> } | { problem: string };

/** 2つの量を足す。金額は、どちらにも無ければ無い。 */
export function addTokens(a: Tokens, b: Tokens): Tokens {
  const costs = [a.costUsd, b.costUsd].filter((cost) => cost !== undefined);
  return {
    input: a.input + b.input,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
    ...(costs.length === 0 ? {} : { costUsd: costs.reduce((sum, cost) => sum + cost) }),
  };
}
