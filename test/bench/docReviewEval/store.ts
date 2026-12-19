/** 計測の記録の読み書きと、使ったトークンの合計（Issue #2631）。 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import type { Defect, EvalDocument, TurnRecord } from './types';

export const FROZEN_DIR = path.join(__dirname, 'frozen');
export const RESULTS_DIR = path.join(__dirname, '../../../eval-results');
/** 試し・本番・採点の合計がここに達したら止め、利用者に確かめる。 */
export const TOKEN_BUDGET = 25_000_000;

const RESULT_PREFIX = 'doc-review-';

export function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

export function readDocuments(): EvalDocument[] {
  return readJson<EvalDocument[]>(path.join(FROZEN_DIR, 'documents.json'));
}

export function readAnswers(): Defect[] {
  return readJson<Defect[]>(path.join(FROZEN_DIR, 'answers.json'));
}

export function readJsonl<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as T);
}

export function appendJsonl(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`, 'utf8');
}

export function turnsFile(phase: string): string {
  return path.join(RESULTS_DIR, `${RESULT_PREFIX}turns-${phase}.jsonl`);
}

/** 有効なターンだけを読む。作業フォルダーの外を読んで無効にした分は除く。 */
export function readValidTurns(phase: string): TurnRecord[] {
  return readJsonl<TurnRecord>(turnsFile(phase)).filter((record) => record.valid);
}

export function gradesFile(phase: string): string {
  return path.join(RESULTS_DIR, `${RESULT_PREFIX}grades-${phase}.jsonl`);
}

export function adjudicationsFile(phase: string): string {
  return path.join(RESULTS_DIR, `${RESULT_PREFIX}adjudications-${phase}.jsonl`);
}

/** 追跡する採点の結果。ほかの計測の記録と違い、commitする。 */
export function scoresFile(): string {
  return path.join(RESULTS_DIR, `${RESULT_PREFIX}scores.jsonl`);
}

interface WithTokens {
  tokens?: { totalTokens?: number | undefined } | null;
}

/** 試し・本番・採点の全記録の、総トークン数の合計。無効にしたターンも使った分として数える。 */
export function spentTokens(): number {
  if (!fs.existsSync(RESULTS_DIR)) return 0;
  return fs
    .readdirSync(RESULTS_DIR)
    .filter((name) => /^doc-review-(?:turns|grades)-.*\.jsonl$/u.test(name))
    .flatMap((name) => readJsonl<WithTokens>(path.join(RESULTS_DIR, name)))
    .reduce((sum, row) => sum + (row.tokens?.totalTokens ?? 0), 0);
}

/**
 * 利用枠の上限による失敗か。候補の失敗ではないので記録せず、解除を待って続きから測る。
 */
export function isUsageLimit(text: string): boolean {
  return /usage limit|rate.?limit|hit your .{0,20}limit|out of credits|quota|429/iu.test(text);
}

export function completedKeys(records: readonly TurnRecord[]): Set<string> {
  return new Set(records.filter((record) => record.valid).map((record) => record.key));
}

/** 種から決まる並べ替え。同じ種なら、再開しても同じ順番になる。 */
export function shuffled<T>(items: readonly T[], seed: number): T[] {
  const result = [...items];
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    const a = result[i];
    const b = result[j];
    if (a === undefined || b === undefined) continue;
    result[i] = b;
    result[j] = a;
  }
  return result;
}

/** 同時に動かす数を抑えて順に処理する。`shouldStop`が真になったら新しい分を始めない。 */
export async function runPool<T>(
  items: readonly T[],
  parallel: number,
  shouldStop: () => boolean,
  work: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      if (shouldStop()) return;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
}
