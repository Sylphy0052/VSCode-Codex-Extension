import { knownTurnTokens, tokenCount, uncachedInput, type TurnTokens } from '../provider/turnUsage';

const COUNTERS = [
  'totalTokens',
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'outputTokens',
] as const;

type Counter = (typeof COUNTERS)[number];
type Totals = Partial<Record<Counter, number>>;

export interface CodexTurnUsage {
  turnId?: string | undefined;
  completedTurnId?: string | undefined;
  acceptReplay?: boolean | undefined;
  baseline?: Totals | undefined;
  latest?: Totals | undefined;
  highWater?: Totals | undefined;
}

export const NEW_CODEX_TURN_USAGE: CodexTurnUsage = {
  latest: {
    totalTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
  },
};

export function startCodexTurnUsage(
  usage: CodexTurnUsage | undefined,
  turnId: string | undefined,
): CodexTurnUsage {
  return { turnId, completedTurnId: usage?.completedTurnId, baseline: usage?.latest };
}

export function finishCodexTurnUsage(
  usage: CodexTurnUsage | undefined,
  turnId: string | undefined,
): CodexTurnUsage {
  return { completedTurnId: turnId ?? usage?.turnId, latest: usage?.latest };
}

export function replayCodexTurnUsage(
  usage: CodexTurnUsage,
  rawTotal: Record<string, unknown> | undefined,
): CodexTurnUsage {
  return { ...usage, latest: readTotals(rawTotal) };
}

function readTotals(raw: Record<string, unknown> | undefined): Totals {
  const totals: Totals = {};
  for (const counter of COUNTERS) {
    const count = tokenCount(raw?.[counter]);
    if (count !== undefined) {
      totals[counter] = count;
    }
  }
  return totals;
}

export function updateCodexTurnUsage(
  usage: CodexTurnUsage,
  rawTotal: Record<string, unknown> | undefined,
  rawLast: Record<string, unknown> | undefined,
): { usage: CodexTurnUsage; tokens: TurnTokens | undefined } {
  const latest = readTotals(rawTotal);
  const previous = usage.highWater ?? usage.baseline;
  const reset = COUNTERS.some((counter) => {
    const before = previous?.[counter];
    const after = latest[counter];
    return before !== undefined && after !== undefined && after < before;
  });
  // 前のターン末尾の通知を取り逃すと、初回の差分にその分まで入る。最初のAPI呼び出しと
  // 比較できる項目で食い違えば、境界を確定できない。累計が変わらない通知は再送でも届く。
  const gap =
    usage.highWater === undefined &&
    COUNTERS.some((counter) => {
      const before = usage.baseline?.[counter];
      const after = latest[counter];
      const last = tokenCount(rawLast?.[counter]);
      return (
        before !== undefined &&
        after !== undefined &&
        after > before &&
        last !== undefined &&
        after - before !== last
      );
    });
  const baseline = reset || gap ? undefined : usage.baseline;
  const delta = (counter: Counter): number | undefined => {
    const before = baseline?.[counter];
    const after = latest[counter];
    return before === undefined || after === undefined ? undefined : after - before;
  };
  const cacheRead = delta('cachedInputTokens');
  return {
    usage: {
      ...usage,
      baseline,
      latest,
      highWater:
        Object.keys(latest).length === 0
          ? usage.highWater
          : { ...(reset ? undefined : previous), ...latest },
    },
    tokens: knownTurnTokens({
      inputTokens: uncachedInput(delta('inputTokens'), cacheRead),
      cachedInputTokens: cacheRead,
      cacheWriteInputTokens: delta('cacheWriteInputTokens'),
      outputTokens: delta('outputTokens'),
      totalTokens: delta('totalTokens'),
    }),
  };
}
