/** 使った量の記録を読み、期間とCLIごとの表にする。 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isCliId } from '../shared/model';
import {
  addTokens,
  PERIODS,
  type Spent,
  type Tokens,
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

const sizeOf = ({ input, cacheRead, cacheWrite, output }: Tokens): number =>
  input + cacheRead + cacheWrite + output;
const NONE: Tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
const sumOf = (lines: readonly Measured[]): Tokens => lines.reduce<Tokens>(addTokens, NONE);

function tableOf(lines: readonly UsageLine[]): UsageTable {
  const measured = lines.filter((line): line is Measured => !('unknown' in line));
  const rows = [...new Set(measured.map(({ model }) => model))]
    .map((model): Spent => ({ model, ...sumOf(measured.filter((line) => line.model === model)) }))
    .sort((a, b) => sizeOf(b) - sizeOf(a));
  const asked = measured.filter(({ purpose }) => purpose === 'title' || purpose === 'ask');
  const drawn = measured.filter(({ purpose }) => purpose === 'image');
  const unknown = lines.length - measured.length;
  return {
    rows,
    ...(asked.length === 0 ? {} : { asked: sumOf(asked) }),
    ...(drawn.length === 0 ? {} : { drawn: sumOf(drawn) }),
    ...(unknown === 0 ? {} : { unknown }),
  };
}

/** 期間は、ファイルの日付で分ける。 */
export function summarize(days: readonly UsageDay[], now: Date): UsageTables {
  const all = days.flatMap(({ day, text }) =>
    text.split('\n').flatMap((each) => {
      const line = lineIn(each);
      return line === undefined ? [] : [{ day, line }];
    }),
  );
  const tablesOf = (count: number): UsageTables['today'] => {
    const [first, last] = [dayBefore(now, count - 1), dayBefore(now, 0)];
    const lines = all.filter(({ day }) => day >= first && day <= last).map(({ line }) => line);
    const clis = [...new Set(lines.map(({ cli }) => cli))];
    return Object.fromEntries(
      clis.map((cli) => [cli, tableOf(lines.filter((line) => line.cli === cli))]),
    );
  };
  return {
    today: tablesOf(PERIODS.today.days),
    week: tablesOf(PERIODS.week.days),
    month: tablesOf(PERIODS.month.days),
  };
}

/** 読めなければ、使っていないようには見せず、理由を返す。 */
export async function readUsage(folder: string, now: Date): Promise<UsageView> {
  const names = Array.from({ length: PERIODS.month.days }, (_, back) => dayBefore(now, back));
  try {
    const days = await Promise.all(
      names.map(async (day) => ({ day, text: await textIn(join(folder, `${day}.jsonl`)) })),
    );
    return { tables: summarize(days, now) };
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
