import {
  addUsageMeasurement,
  chatTokenMetrics,
  chatUsageMetrics,
  isUsageCount,
  parseChatUsageLine,
  type ChatUsageMetric,
  type UsageMeasurement,
} from '../provider/chatUsageMetrics';
import type { McChatUsage, McChatUsageRow } from '../webview/missionControl/protocol';

const AUX_PURPOSES = new Set([
  'sessionPurpose',
  'endSummary',
  'goalDraft',
  'advisor',
  'evaluator',
  'other',
]);

function emptyRow(kind: McChatUsageRow['kind'], purpose: string): McChatUsageRow {
  return {
    kind,
    purpose,
    records: 0,
    launches: 0,
    retries: 0,
    skipped: 0,
    metrics: Object.fromEntries(
      chatUsageMetrics.map((key) => [key, { known: 0, missing: 0 }]),
    ) as Record<ChatUsageMetric, UsageMeasurement>,
  };
}

/** 構造化ログと同じ計上単位で加算し、関連付けIDや本文は保持しない。 */
export class WindowChatUsage {
  private readonly main = emptyRow('main', '');
  private readonly auxiliary = new Map<string, McChatUsageRow>();

  record(line: string): boolean {
    const entry = parseChatUsageLine(line);
    if (entry === undefined) {
      return false;
    }
    const { kind, row } = entry;
    const auxiliary = kind === 'auxUsage';
    const target = auxiliary ? this.auxiliaryRow(row.purpose) : this.main;
    target.records += 1;
    if (auxiliary) {
      target.launches += row.launches === 1 ? 1 : 0;
      target.retries += row.retries === 1 ? 1 : 0;
      addUsageMeasurement(target.metrics.waitMs, row.waitMs);
      addUsageMeasurement(target.metrics.runMs, row.runMs);
      if (row.skipped === 1) {
        target.skipped += 1;
        return true;
      }
    }
    for (const key of chatTokenMetrics) {
      addUsageMeasurement(target.metrics[key], row[key]);
    }
    return true;
  }

  rows(): McChatUsageRow[] {
    return [this.main, ...this.auxiliary.values()];
  }

  private auxiliaryRow(value: unknown): McChatUsageRow {
    const purpose = typeof value === 'string' && AUX_PURPOSES.has(value) ? value : 'other';
    const previous = this.auxiliary.get(purpose);
    if (previous !== undefined) {
      return previous;
    }
    const row = emptyRow('aux', purpose);
    this.auxiliary.set(purpose, row);
    return row;
  }
}

function addRow(total: McChatUsageRow, row: McChatUsageRow): void {
  total.records += row.records;
  total.launches += row.launches;
  total.retries += row.retries;
  total.skipped += row.skipped;
  for (const key of chatUsageMetrics) {
    total.metrics[key].known += row.metrics[key].known;
    total.metrics[key].missing += row.metrics[key].missing;
  }
}

/** 現在開いている拡張ホストを各1回足す。旧版・破損したスナップショットは未取得扱い。 */
export function buildMcChatUsage(
  windows: readonly (readonly McChatUsageRow[] | undefined)[],
): McChatUsage {
  const main = emptyRow('main', '');
  const aux = emptyRow('aux', '');
  const purposes = new Map<string, McChatUsageRow>();
  let unavailableWindows = 0;
  for (const rows of windows) {
    if (rows === undefined) {
      unavailableWindows += 1;
      continue;
    }
    for (const row of rows) {
      if (row.kind === 'main') {
        addRow(main, row);
        continue;
      }
      addRow(aux, row);
      const purpose = purposes.get(row.purpose) ?? emptyRow('aux', row.purpose);
      addRow(purpose, row);
      purposes.set(row.purpose, purpose);
    }
  }
  return {
    rows: [main, aux, ...[...purposes.values()].sort((a, b) => a.purpose.localeCompare(b.purpose))],
    unavailableWindows,
  };
}

/** 他ウィンドウからは、個数を制限した集計値だけを受け取る。 */
export function readSharedChatUsage(value: unknown): McChatUsageRow[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > AUX_PURPOSES.size + 1) {
    return undefined;
  }
  const rows: McChatUsageRow[] = [];
  const purposes = new Set<string>();
  for (const item of value as unknown[]) {
    const row = readRow(item);
    if (
      row === undefined ||
      row.kind !== (rows.length === 0 ? 'main' : 'aux') ||
      purposes.has(row.purpose)
    ) {
      return undefined;
    }
    purposes.add(row.purpose);
    rows.push(row);
  }
  return rows;
}

function readRow(value: unknown): McChatUsageRow | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { kind, purpose, records, launches, retries, skipped, metrics } = value as Record<
    string,
    unknown
  >;
  if (
    (kind !== 'main' && kind !== 'aux') ||
    typeof purpose !== 'string' ||
    (kind === 'main' ? purpose !== '' : !AUX_PURPOSES.has(purpose)) ||
    !isUsageCount(records) ||
    !isUsageCount(launches) ||
    !isUsageCount(retries) ||
    !isUsageCount(skipped) ||
    skipped > records ||
    typeof metrics !== 'object' ||
    metrics === null
  ) {
    return undefined;
  }
  const row = emptyRow(kind, purpose);
  for (const key of chatUsageMetrics) {
    const measure = (metrics as Record<string, Partial<UsageMeasurement> | undefined>)[key];
    if (!isUsageCount(measure?.known) || !isUsageCount(measure.missing)) {
      return undefined;
    }
    row.metrics[key] = { known: measure.known, missing: measure.missing };
  }
  return { ...row, records, launches, retries, skipped };
}
