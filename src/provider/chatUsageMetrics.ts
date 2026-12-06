// Agent Sessionsの構造化ログと画面で共用する計測の定義。
export const chatTokenMetrics = [
  'input',
  'cacheRead',
  'cacheWrite',
  'output',
  'totalInput',
] as const;
export const chatUsageMetrics = [...chatTokenMetrics, 'waitMs', 'runMs'] as const;
export type ChatUsageMetric = (typeof chatUsageMetrics)[number];

export interface UsageMeasurement {
  known: number;
  missing: number;
}

export function isUsageCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function addUsageMeasurement(total: UsageMeasurement, value: unknown): void {
  if (isUsageCount(value)) {
    total.known += value;
  } else {
    total.missing += 1;
  }
}

export function parseChatUsageLine(line: string):
  | {
      kind: 'turnUsage' | 'auxUsage';
      row: Record<string, unknown> & { provider: 'codex' | 'claude' };
    }
  | undefined {
  const match = /^(?:\[[^\]]+\] INFO +)?\[(turnUsage|auxUsage)\] (\{.*\})$/u.exec(line);
  const kind = match?.[1];
  const json = match?.[2];
  if ((kind !== 'turnUsage' && kind !== 'auxUsage') || json === undefined) {
    return undefined;
  }
  let row: Record<string, unknown>;
  try {
    row = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (row.provider !== 'codex' && row.provider !== 'claude') {
    return undefined;
  }
  return {
    kind,
    row: { ...row, provider: row.provider, totalInput: totalInput(row) },
  };
}

// 旧ログでは、必要な内訳がそろっている場合だけ総入力を復元する。
function totalInput(row: Record<string, unknown>): unknown {
  if ('totalInput' in row) {
    return row.totalInput;
  }
  const parts = [row.input, row.cacheRead];
  if (row.provider === 'claude') {
    parts.push(row.cacheWrite);
  }
  return parts.every(isUsageCount) ? parts.reduce((total, part) => total + part, 0) : null;
}
