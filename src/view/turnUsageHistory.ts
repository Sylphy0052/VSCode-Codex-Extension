import { appendFileSync, mkdirSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tokenCount } from '../provider/turnUsage';
import type {
  ModelTurnUsage,
  TurnUsageRecord,
  TurnUsageReport,
  TurnUsageStatus,
  UsageCli,
} from '../provider/turnUsageReport';
import { cleanText, dayFileName, dayStartOf, retentionCutoff } from './workHistory';

/**
 * ターンごとの利用量の履歴（Issue #2432）。保存領域（`globalStorageUri`）の
 * `turn-usage/YYYY-MM-DD.jsonl`へ、1ターン1行で追記する。
 *
 * - 作業履歴（`work-history/`）とは別のファイルにする。作業履歴の大半は利用枠の値の行で、
 *   読み出しは種類で絞っても全行を読むため、期間別の集計が重くなる
 * - 保持日数は作業履歴と同じ設定（`agent.missionControl.historyRetentionDays`）に合わせる
 * - 会話の本文やアカウント名は残さない。残すのはIDとモデル名と数値だけ
 * - 同じターンの行が複数あってよい（暫定値と確定値、再送）。1件にまとめるのは集計側
 *
 * vscodeに依らない部分。
 */

export const TURN_USAGE_DIR_NAME = 'turn-usage';
export const TURN_USAGE_VERSION = 1;

export const ID_MAX = 200;
export const MODEL_MAX = 80;
const MAX_MODELS = 20;
const MAX_LINE_LENGTH = 64 * 1024;
/** 1日のファイルの読み込み上限。1行は数百バイトで、これを超える日は壊れているか異常に多い。 */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

/** この起動以降に、保存できなかった記録の数。画面で「欠けている」と分かるように数える。 */
let unrecordedTurns = 0;
export function unrecordedTurnCount(): number {
  return unrecordedTurns;
}
const CLIS: readonly UsageCli[] = ['claude', 'codex', 'antigravity'];
const STATUSES: readonly TurnUsageStatus[] = ['final', 'provisional', 'missing'];

export function turnUsageDir(globalStorageDir: string): string {
  return join(globalStorageDir, TURN_USAGE_DIR_NAME);
}

export function finiteCost(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizeModel(raw: unknown): ModelTurnUsage | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const fields = raw as Record<string, unknown>;
  const model =
    typeof fields['model'] === 'string' ? cleanText(fields['model'], MODEL_MAX) : undefined;
  const row: ModelTurnUsage = { model: model ?? 'unknown' };
  const counters = [
    'inputTokens',
    'cachedInputTokens',
    'cacheWriteInputTokens',
    'outputTokens',
    'totalTokens',
  ] as const;
  for (const key of counters) {
    const count = tokenCount(fields[key]);
    if (count !== undefined) row[key] = count;
  }
  const cost = finiteCost(fields['costUsd']);
  if (cost !== undefined) row.costUsd = cost;
  return row;
}

/** 形の合わない行は`undefined`。外部由来の文字列は1行化して長さを切る。 */
export function normalizeTurnUsageRecord(input: unknown): TurnUsageRecord | undefined {
  if (typeof input !== 'object' || input === null) {
    return undefined;
  }
  const raw = input as Record<string, unknown>;
  const cli = CLIS.find((c) => c === raw['cli']);
  const status = STATUSES.find((s) => s === raw['status']);
  const at = raw['at'];
  if (
    cli === undefined ||
    status === undefined ||
    typeof at !== 'number' ||
    !Number.isFinite(at) ||
    // 日付として表せない時刻は、日別のファイル名が作れない
    !Number.isFinite(new Date(at).getTime())
  ) {
    return undefined;
  }
  const account =
    typeof raw['account'] === 'string' ? cleanText(raw['account'], ID_MAX) : undefined;
  const conversation =
    typeof raw['conversation'] === 'string' ? cleanText(raw['conversation'], ID_MAX) : undefined;
  const turnId = typeof raw['turnId'] === 'string' ? cleanText(raw['turnId'], ID_MAX) : undefined;
  if (account === undefined || conversation === undefined || turnId === undefined) {
    return undefined;
  }
  const models = Array.isArray(raw['models'])
    ? (raw['models'] as unknown[])
        .slice(0, MAX_MODELS)
        .map(normalizeModel)
        .filter((m): m is ModelTurnUsage => m !== undefined)
    : [];
  return { v: TURN_USAGE_VERSION, cli, account, conversation, turnId, at, status, models };
}

function toLinesByDay(reports: readonly TurnUsageReport[]): Map<string, string> {
  const lines = new Map<string, string>();
  for (const report of reports) {
    const normalized = normalizeTurnUsageRecord(report);
    if (normalized === undefined) {
      continue;
    }
    const fileName = dayFileName(normalized.at);
    // 先頭にも改行を置く。前回の書き込みが途中で切れて改行が無くても、この行を巻き込まない
    lines.set(fileName, `${lines.get(fileName) ?? ''}\n${JSON.stringify(normalized)}\n`);
  }
  return lines;
}

/** ターンごとの利用量の書き手。追記は1本の列に並べて順序を保ち、失敗は`onError`へ渡す。 */
export class TurnUsageStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly globalStorageDir: string,
    private readonly onError: (message: string) => void,
  ) {}

  get dir(): string {
    return turnUsageDir(this.globalStorageDir);
  }

  append(report: TurnUsageReport): Promise<void> {
    const lines = this.toLines(report);
    if (lines.size === 0) {
      return this.queue;
    }
    this.queue = this.queue.then(async () => {
      try {
        await mkdir(this.dir, { recursive: true });
        for (const [fileName, text] of lines) {
          await appendFile(join(this.dir, fileName), text, 'utf8');
        }
      } catch (e: unknown) {
        unrecordedTurns++;
        this.onError(`利用量の履歴を追記できませんでした: ${errorText(e)}`);
      }
    });
    return this.queue;
  }

  /** 拡張の停止中など、非同期の書き込みが終わる保証が無いときの追記。 */
  appendSync(report: TurnUsageReport): void {
    const lines = this.toLines(report);
    if (lines.size === 0) {
      return;
    }
    try {
      mkdirSync(this.dir, { recursive: true });
      for (const [fileName, text] of lines) {
        appendFileSync(join(this.dir, fileName), text, 'utf8');
      }
    } catch (e: unknown) {
      unrecordedTurns++;
      this.onError(`利用量の履歴を追記できませんでした: ${errorText(e)}`);
    }
  }

  /** 保持期間を過ぎた日のファイルを消す。追記の列に並べて、消す前の追記を待つ。 */
  prune(now: number, retentionDays: number): Promise<number> {
    const result = this.queue.then(() => pruneTurnUsage(this.globalStorageDir, now, retentionDays));
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private toLines(report: TurnUsageReport): Map<string, string> {
    try {
      return toLinesByDay([report]);
    } catch (e: unknown) {
      this.onError(`利用量の履歴を追記できませんでした: ${errorText(e)}`);
      return new Map();
    }
  }
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 保持期間を過ぎた日のファイルを消す。日の終わり（翌日0時）が境目より前のファイルだけを
 * 消すので、境目をまたぐ日の記録は残る（集計側で`at`により落とす）。
 */
export async function pruneTurnUsage(
  globalStorageDir: string,
  now: number,
  retentionDays: number,
): Promise<number> {
  return pruneDayFiles(turnUsageDir(globalStorageDir), now, retentionDays);
}

/** 日別のjsonlを置いたディレクトリから、保持期間を過ぎた日のファイルを消す（予測の保存も使う）。 */
export async function pruneDayFiles(
  dir: string,
  now: number,
  retentionDays: number,
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0;
    }
    throw e;
  }
  const cutoff = retentionCutoff(now, retentionDays);
  let removed = 0;
  let firstError: unknown;
  for (const name of names) {
    const start = dayStartOf(name);
    if (start === undefined) {
      continue;
    }
    const d = new Date(start);
    const nextDayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    if (nextDayStart > cutoff) {
      continue;
    }
    try {
      await unlink(join(dir, name));
      removed++;
    } catch (e: unknown) {
      // 別のウィンドウが同時に消した分は消えたものとして扱う。他の失敗も残りは続けて消す
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        firstError ??= e;
      }
    }
  }
  if (firstError !== undefined) {
    throw firstError;
  }
  return removed;
}

export interface ReadTurnUsageOptions {
  /** これ以降（ms、含む）の行だけ返す。 */
  since?: number | undefined;
  /** これより前（ms、含まない）の行だけ返す。 */
  until?: number | undefined;
  /** 読めなかった日のファイルごとに呼ぶ（権限・種類・サイズ上限）。残りの日は読み続ける。 */
  onSkip?: ((fileName: string) => void) | undefined;
}

/** 日のファイルを読む。無ければ`undefined`。読めない・大きすぎるときは`'skipped'`。 */
async function readDayFile(path: string): Promise<string | undefined | 'skipped'> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) {
      return 'skipped';
    }
    return await readFile(path, 'utf8');
  } catch (e: unknown) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'skipped';
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 日別のjsonlを読み、`normalize`が受け入れた行を時刻の古い順に返す。壊れた行・形の合わない行は捨てる。
 * ファイルの日付は記録時の地方時なので、前後1日のファイルまで読んでから`at`で絞る。
 * 保持期間より古い行（境目をまたぐ日のファイルに残る分）は、呼び出し側が`retentionCutoff`で扱う。
 */
export async function readDayJsonl<T>(
  dir: string,
  options: ReadTurnUsageOptions,
  normalize: (raw: unknown) => T | undefined,
  timeOf: (row: T) => number,
): Promise<T[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw e;
  }
  const records: T[] = [];
  for (const name of names.sort()) {
    const start = dayStartOf(name);
    if (start === undefined) {
      continue;
    }
    if (options.until !== undefined && start > options.until + DAY_MS) {
      continue;
    }
    if (options.since !== undefined && start + 2 * DAY_MS < options.since) {
      continue;
    }
    const text = await readDayFile(join(dir, name));
    if (text === undefined) {
      continue;
    }
    if (text === 'skipped') {
      options.onSkip?.(name);
      continue;
    }
    for (const line of text.split('\n')) {
      if (line === '' || line.length > MAX_LINE_LENGTH) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const record = normalize(parsed);
      if (record === undefined) {
        continue;
      }
      const at = timeOf(record);
      if (options.since !== undefined && at < options.since) continue;
      if (options.until !== undefined && at >= options.until) continue;
      records.push(record);
    }
  }
  records.sort((a, b) => timeOf(a) - timeOf(b));
  return records;
}

/** ターンごとの利用量を読む。時刻の古い順に並べて返す。 */
export function readTurnUsage(
  globalStorageDir: string,
  options: ReadTurnUsageOptions = {},
): Promise<TurnUsageRecord[]> {
  return readDayJsonl(
    turnUsageDir(globalStorageDir),
    options,
    normalizeTurnUsageRecord,
    (record) => record.at,
  );
}

/**
 * 記録の始まり（最も古い行の時刻、ms）。記録が無ければ`undefined`。最も古い日のファイルだけを読む。
 * 期間別の集計は導入後の記録だけなので、これより前は「対象外の期間」として示す。
 */
export async function firstTurnUsageAt(globalStorageDir: string): Promise<number | undefined> {
  const dir = turnUsageDir(globalStorageDir);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw e;
  }
  const days = names
    .map((name) => ({ name, start: dayStartOf(name) }))
    .filter((d): d is { name: string; start: number } => d.start !== undefined)
    .sort((a, b) => a.start - b.start);
  for (const { name } of days) {
    const text = await readDayFile(join(dir, name));
    if (text === undefined || text === 'skipped') {
      continue;
    }
    let first: number | undefined;
    for (const line of text.split('\n')) {
      if (line === '' || line.length > MAX_LINE_LENGTH) continue;
      try {
        const record = normalizeTurnUsageRecord(JSON.parse(line));
        if (record !== undefined && (first === undefined || record.at < first)) first = record.at;
      } catch {
        continue;
      }
    }
    if (first !== undefined) {
      return first;
    }
  }
  return undefined;
}
