/** 計測の記録の読み書きと、使ったトークンの合計（Issue #2631、#2642）。 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import type { Defect, EvalDocument, ScoreRow, TurnRecord } from './types';

export const FROZEN_DIR = path.join(__dirname, 'frozen');
export const RESULTS_DIR = path.join(__dirname, '../../../eval-results');

const RESULT_PREFIX = 'doc-review-';
/** #2642の段階（`agy-pilot1`・`agy-main`など）の名前の頭。#2631の記録と分ける。 */
const ANTIGRAVITY_PHASE_PREFIX = 'agy-';

/** 達したら止めて利用者に確かめる、トークンの上限。 */
const BUDGET_2631 = 25_000_000;
const ANTIGRAVITY_TURN_BUDGET = 10_000_000;
const ANTIGRAVITY_GRADE_BUDGET = 1_200_000;
/** #2636の関門と完走確認で使った分。計測の上限に含める。 */
const ANTIGRAVITY_SPENT_BEFORE = 2_910_000;
/** 利用量の無いターンが最初に来たときに使う値。#2636の完走確認4回での最大。 */
const ANTIGRAVITY_LARGEST_BEFORE = 72_633;

export function isAntigravityPhase(phase: string): boolean {
  return phase.startsWith(ANTIGRAVITY_PHASE_PREFIX);
}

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
export function scoresFile(phase: string): string {
  const suffix = isAntigravityPhase(phase) ? '-antigravity' : '';
  return path.join(RESULTS_DIR, `${RESULT_PREFIX}scores${suffix}.jsonl`);
}

/** #2631の採点の結果。今の担当の指摘・採点・費用はここから読む。 */
export function readPublishedRows(): ScoreRow[] {
  return readJsonl<ScoreRow>(scoresFile('main'));
}

interface WithTokens {
  tokens?: { totalTokens?: number | undefined } | null;
}

/** 使ったトークンの合計と上限。利用量の無い回は、0ではなくそれまでの最大とみなす。 */
export class TokenMeter {
  constructor(
    readonly limit: number,
    private total = 0,
    private largest = 0,
  ) {}

  get spent(): number {
    return this.total;
  }

  get remaining(): number {
    return this.limit - this.total;
  }

  add(row: WithTokens): void {
    const tokens = row.tokens?.totalTokens ?? this.largest;
    this.largest = Math.max(this.largest, tokens);
    this.total += tokens;
  }

  /** 上限に達していれば、止める理由。 */
  exhausted(): string | undefined {
    return this.total < this.limit ? undefined : `合計が${this.limit}トークンに達した`;
  }
}

/**
 * これまでの記録から、使ったトークンを数える。無効にしたターンも使った分として数える。
 * #2631は計測と採点を合わせて、#2642は別々に数える。
 */
export function meterFor(phase: string, kind: 'turns' | 'grades'): TokenMeter {
  const isAntigravity = isAntigravityPhase(phase);
  const meter = !isAntigravity
    ? new TokenMeter(BUDGET_2631)
    : kind === 'turns'
      ? new TokenMeter(
          ANTIGRAVITY_TURN_BUDGET,
          ANTIGRAVITY_SPENT_BEFORE,
          ANTIGRAVITY_LARGEST_BEFORE,
        )
      : new TokenMeter(ANTIGRAVITY_GRADE_BUDGET);
  const names = fs.existsSync(RESULTS_DIR) ? fs.readdirSync(RESULTS_DIR).sort() : [];
  for (const name of names) {
    const match = /^doc-review-(turns|grades)-(.*)\.jsonl$/u.exec(name);
    if (match === null || isAntigravityPhase(match[2] ?? '') !== isAntigravity) continue;
    if (isAntigravity && match[1] !== kind) continue;
    for (const row of readJsonl<WithTokens>(path.join(RESULTS_DIR, name))) meter.add(row);
  }
  return meter;
}

/**
 * 利用枠の上限による失敗か。候補の失敗ではないので記録せず、解除を待って続きから測る。
 */
export function isUsageLimit(text: string): boolean {
  return /usage limit|rate.?limit|hit your .{0,20}limit|out of credits|quota|resource.?exhausted|429/iu.test(
    text,
  );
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
