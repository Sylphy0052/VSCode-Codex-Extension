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
  completedTurnIds?: ReadonlySet<string> | undefined;
  acceptReplay?: boolean | undefined;
  baseline?: Totals | undefined;
  latest?: Totals | undefined;
  highWater?: Totals | undefined;
  seenSnapshots?: ReadonlySet<string> | undefined;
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
  return { turnId, completedTurnIds: usage?.completedTurnIds, baseline: usage?.latest };
}

export function finishCodexTurnUsage(
  usage: CodexTurnUsage | undefined,
  turnId: string | undefined,
): CodexTurnUsage {
  const completedId = turnId ?? usage?.turnId;
  const completedTurnIds =
    completedId === undefined
      ? usage?.completedTurnIds
      : new Set(usage?.completedTurnIds).add(completedId);
  return { completedTurnIds, latest: usage?.latest };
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
): { usage: CodexTurnUsage; tokens: TurnTokens | undefined } | undefined {
  const latest = readTotals(rawTotal);
  const hasTotals = Object.keys(latest).length > 0;
  const last = readTotals(rawLast);
  // 既出の累計と直近値の組は再送として扱い、最後に観測した累計を巻き戻さない。
  const snapshot = JSON.stringify(COUNTERS.map((counter) => [latest[counter], last[counter]]));
  if (hasTotals && usage.seenSnapshots?.has(snapshot) === true) {
    return undefined;
  }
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
      const lastCount = last[counter];
      return (
        before !== undefined &&
        after !== undefined &&
        after > before &&
        lastCount !== undefined &&
        after - before !== lastCount
      );
    });
  const baseline = reset || gap ? undefined : usage.baseline;
  const delta = (counter: Counter): number | undefined => {
    const before = baseline?.[counter];
    const after = latest[counter];
    return before === undefined || after === undefined ? undefined : after - before;
  };
  const cacheRead = delta('cachedInputTokens');
  const totalInput = delta('inputTokens');
  return {
    usage: {
      ...usage,
      baseline,
      latest,
      highWater: hasTotals ? { ...(reset ? undefined : previous), ...latest } : usage.highWater,
      seenSnapshots: hasTotals ? new Set(usage.seenSnapshots).add(snapshot) : usage.seenSnapshots,
    },
    tokens: knownTurnTokens({
      inputTokens: uncachedInput(totalInput, cacheRead),
      totalInputTokens: totalInput,
      cachedInputTokens: cacheRead,
      cacheWriteInputTokens: delta('cacheWriteInputTokens'),
      outputTokens: delta('outputTokens'),
      totalTokens: delta('totalTokens'),
    }),
  };
}
