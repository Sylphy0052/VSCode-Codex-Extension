import { randomUUID } from 'node:crypto';

/** ターンの利用量。取得できたカウンターだけを持ち、明示された0を保持する。 */
export interface TurnTokens {
  /** キャッシュ読み取りを除く入力。Claude Codeのキャッシュ書き込み分は別項目。 */
  inputTokens: number | undefined;
  cachedInputTokens: number | undefined;
  cacheWriteInputTokens: number | undefined;
  outputTokens: number | undefined;
  totalTokens: number | undefined;
  /** キャッシュを含む入力の合計。プロバイダーの入力カウンターから算出する。 */
  totalInputTokens?: number | undefined;
}

export function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function knownTurnTokens(tokens: TurnTokens): TurnTokens | undefined {
  return Object.values(tokens).some((count) => count !== undefined) ? tokens : undefined;
}

export function sumTokenCounts(...counts: (number | undefined)[]): number | undefined {
  let total = 0;
  for (const count of counts) {
    if (count === undefined) {
      return undefined;
    }
    total += count;
  }
  return tokenCount(total);
}

export function readClaudeTurnTokens(usage: unknown): TurnTokens | undefined {
  if (typeof usage !== 'object' || usage === null) {
    return undefined;
  }
  const fields = usage as Record<string, unknown>;
  const inputTokens = tokenCount(fields['input_tokens']);
  const cachedInputTokens = tokenCount(fields['cache_read_input_tokens']);
  const cacheWriteInputTokens = tokenCount(fields['cache_creation_input_tokens']);
  const outputTokens = tokenCount(fields['output_tokens']);
  return knownTurnTokens({
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    totalInputTokens: sumTokenCounts(inputTokens, cachedInputTokens, cacheWriteInputTokens),
    totalTokens: sumTokenCounts(
      inputTokens,
      cachedInputTokens,
      cacheWriteInputTokens,
      outputTokens,
    ),
  });
}

/** Codexの入力にはキャッシュヒット分が含まれる。内訳を比較できるときだけ差を出す。 */
export function uncachedInput(
  input: number | undefined,
  cacheRead: number | undefined,
): number | undefined {
  return input !== undefined && cacheRead !== undefined && input >= cacheRead
    ? input - cacheRead
    : undefined;
}

/** 数値と欠測だけを取り出す。会話本文やCLIの識別子を渡す必要はない。 */
export function tokenLogFields(tokens: TurnTokens | undefined): Record<string, number | null> {
  return {
    input: tokens?.inputTokens ?? null,
    cacheRead: tokens?.cachedInputTokens ?? null,
    cacheWrite: tokens?.cacheWriteInputTokens ?? null,
    output: tokens?.outputTokens ?? null,
    total: tokens?.totalTokens ?? null,
    totalInput: tokens?.totalInputTokens ?? null,
  };
}

/** 拡張ホスト内で生成する、ログの関連付け専用の識別子。 */
export interface TurnUsageRef {
  readonly session: string;
  readonly turn: string;
}

// 完了通知で受け取ったスナップショットにだけ所属を付ける。状態本体や保存データには加えない。
const turnUsageRefs = new WeakMap<object, TurnUsageRef>();

export function turnUsageRefFor(completedState: object): TurnUsageRef | undefined {
  return turnUsageRefs.get(completedState);
}

export class TurnUsageLog {
  private readonly session = randomUUID();

  line(
    provider: 'codex' | 'claude',
    outcome: 'completed' | 'failed' | 'interrupted',
    tokens: TurnTokens | undefined,
    completedState?: object,
  ): string {
    const ref = { session: this.session, turn: randomUUID() };
    if (completedState !== undefined) {
      turnUsageRefs.set(completedState, ref);
    }
    return `[turnUsage] ${JSON.stringify({ provider, outcome, ...ref, ...tokenLogFields(tokens) })}`;
  }
}
