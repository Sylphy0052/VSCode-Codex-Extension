/** 使った量の記録。応答ごとに、1モデルを1行で、日付ごとのファイルへ足す。本文は残さない。 */
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { CliId } from '../shared/model';
import type { Spent, Tokens, Unmeasured } from '../shared/spent';
import { DayLog } from './dayLog';
import { localTime } from './workLog';

/** 記録を残す日数。今日を含む。 */
const KEEP_DAYS = 90;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/**
 * 会話の応答ではなく、拡張機能が裏で頼んだ物の目的。
 * title: 題、ask: 引き継ぎの判定などの、流れに残さない質問、image: 画像の生成。
 */
export type Purpose = 'title' | 'ask' | 'image';
export interface UsageEntry {
  at: Date;
  cli: CliId;
  /** この拡張機能での、会話の番号。画像の生成では、頼んだ会話の物。 */
  conversation: string;
  purpose?: Purpose | undefined;
  models: readonly (Spent | Unmeasured)[];
}
interface LineHead {
  v: 1;
  at: string;
  cli: CliId;
  conversation: string;
  model: string;
  purpose?: Purpose;
}
/** ファイルに書く1行。量が分からなければ、量の欄の代わりにunknownを書く。 */
export type UsageLine = LineHead & (Tokens | { unknown: true });

const isUsed = ({ input, cacheRead, cacheWrite, output, costUsd = 0 }: Spent): boolean =>
  [input, cacheRead, cacheWrite, output, costUsd].some((count) => count > 0);
const tokensOf = ({ input, cacheRead, cacheWrite, output, costUsd }: Spent): Tokens => ({
  ...{ input, cacheRead, cacheWrite, output },
  ...(costUsd === undefined ? {} : { costUsd }),
});

/** 何も使っていないモデルの行は書かない。 */
export function usageLines({ at, cli, conversation, purpose, models }: UsageEntry): UsageLine[] {
  return models
    .filter((each) => 'isUnknown' in each || isUsed(each))
    .map((each) => {
      const head: LineHead = {
        ...{ v: 1, at: at.toISOString(), cli, conversation, model: each.model },
        ...(purpose === undefined ? {} : { purpose }),
      };
      return 'isUnknown' in each ? { ...head, unknown: true } : { ...head, ...tokensOf(each) };
    });
}

/** このPCの日付で、back日前の日。 */
export function dayBefore(now: Date, back: number): string {
  // 夏時間の切り替わりで日がずれないよう、昼で数える
  const noon = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, 12);
  return localTime(noon).slice(0, 10);
}

export class UsageLog {
  private readonly log: DayLog;
  /** 最後に書いた日。 */
  private day = '';

  constructor(
    private readonly folder: string,
    warn: (reason: string) => void,
  ) {
    this.log = new DayLog(() => folder, warn);
  }

  add(entry: UsageEntry): void {
    const lines = usageLines(entry);
    if (lines.length === 0) return;
    const day = dayBefore(entry.at, 0);
    // 何日も開いたままのウィンドウでも、古い物を残さない
    if (day !== this.day) void sweepUsage(this.folder, entry.at);
    this.day = day;
    this.log.add(day, lines);
  }
  settled(): Promise<void> {
    return this.log.settled();
  }
}

/** 古い記録を消す。名前が日付の形でないファイルには触れない。消せなければ、次に開いたときにやり直す。 */
export async function sweepUsage(folder: string, now: Date): Promise<void> {
  const oldest = dayBefore(now, KEEP_DAYS - 1);
  const names = await readdir(folder).catch(() => []);
  const old = names.filter((name) => (DAY_FILE.exec(name)?.[1] ?? oldest) < oldest);
  await Promise.all(old.map((name) => rm(join(folder, name)).catch(() => undefined)));
}
