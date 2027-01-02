/** 使った量の記録を読み、期間とCLIごとの表にする。 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isCliId } from '../shared/model';
import {
  addTokens,
  PERIODS,
  type Tokens,
  type UsageRow,
  type UsageTable,
  type UsageTables,
  type UsageView,
} from '../shared/spent';
import { redact } from './redact';
import { dayBefore, type UsageLine } from './usageLog';

/** 1日分の記録。 */
export interface UsageDay {
  day: string;
  text: string;
}
type Measured = Extract<UsageLine, Tokens>;

const isCount = (value: unknown): boolean =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** 壊れた行はundefined。書きかけで終わることがある。 */
function lineIn(text: string): UsageLine | undefined {
  let line: Partial<Measured & { unknown: unknown }> | null;
  try {
    line = JSON.parse(text) as typeof line;
  } catch {
    return undefined;
  }
  if (line?.v !== 1 || !isCliId(line.cli) || typeof line.model !== 'string') return undefined;
  const counts = [line.input, line.cacheRead, line.cacheWrite, line.output, line.costUsd ?? 0];
  return line.unknown === true || counts.every(isCount) ? (line as UsageLine) : undefined;
}

const isAsked = ({ purpose }: UsageLine): boolean => purpose === 'title' || purpose === 'ask';
const isDrawn = ({ purpose }: UsageLine): boolean => purpose === 'image';
const sizeOf = ({ input, cacheRead, cacheWrite, output }: Tokens): number =>
  input + cacheRead + cacheWrite + output;
const NONE: Tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
const sumOf = (lines: readonly Measured[]): Tokens => lines.reduce<Tokens>(addTokens, NONE);

function rowOf(model: string, lines: readonly Measured[]): UsageRow {
  const isPartial =
    lines.some(({ costUsd }) => costUsd === undefined) &&
    lines.some(({ costUsd }) => costUsd !== undefined);
  return { model, ...sumOf(lines), ...(isPartial ? { isCostPartial: true } : {}) };
}

function tableOf(lines: readonly UsageLine[]): UsageTable {
  const measured = lines.filter((line): line is Measured => !('unknown' in line));
  const rows = [...new Set(measured.map(({ model }) => model))]
    .map((model) =>
      rowOf(
        model,
        measured.filter((line) => line.model === model),
      ),
    )
    .sort((a, b) => sizeOf(b) - sizeOf(a));
  const asked = measured.filter(isAsked);
  const drawn = measured.filter(isDrawn);
  const lost = lines.filter((line) => 'unknown' in line);
  const unknown = {
    answers: lost.filter(({ purpose }) => purpose === undefined).length,
    asked: lost.filter(isAsked).length,
    drawn: lost.filter(isDrawn).length,
  };
  return {
    rows,
    ...(asked.length === 0 ? {} : { asked: sumOf(asked) }),
    ...(drawn.length === 0 ? {} : { drawn: sumOf(drawn) }),
    ...(lost.length === 0 ? {} : { unknown }),
  };
}

/** 期間は、ファイルの日付で分ける。 */
export function summarize(
  days: readonly UsageDay[],
  now: Date,
): Extract<UsageView, { tables: unknown }> {
  const all = days.flatMap(({ day, text }) =>
    text
      .split('\n')
      .filter((each) => each !== '')
      .map((each) => ({ day, line: lineIn(each) })),
  );
  const linesOf = (count: number): (UsageLine | undefined)[] => {
    const [first, last] = [dayBefore(now, count - 1), dayBefore(now, 0)];
    return all.filter(({ day }) => day >= first && day <= last).map(({ line }) => line);
  };
  const brokenIn = (count: number): number =>
    linesOf(count).filter((line) => line === undefined).length;
  const tablesOf = (count: number): UsageTables['today'] => {
    const lines = linesOf(count).filter((line) => line !== undefined);
    const clis = [...new Set(lines.map(({ cli }) => cli))];
    return Object.fromEntries(
      clis.map((cli) => [cli, tableOf(lines.filter((line) => line.cli === cli))]),
    );
  };
  const { today, week, month } = PERIODS;
  return {
    tables: {
      today: tablesOf(today.days),
      week: tablesOf(week.days),
      month: tablesOf(month.days),
    },
    broken: {
      today: brokenIn(today.days),
      week: brokenIn(week.days),
      month: brokenIn(month.days),
    },
  };
}

/** 読めなければ、使っていないようには見せず、理由を返す。 */
export async function readUsage(folder: string, now: Date): Promise<UsageView> {
  const names = Array.from({ length: PERIODS.month.days }, (_, back) => dayBefore(now, back));
  try {
    const days = await Promise.all(
      names.map(async (day) => ({ day, text: await textIn(join(folder, `${day}.jsonl`)) })),
    );
    return summarize(days, now);
  } catch (error) {
    return { problem: redact(error instanceof Error ? error.message : String(error)) };
  }
}

/** 使わなかった日のファイルは無い。 */
async function textIn(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}
