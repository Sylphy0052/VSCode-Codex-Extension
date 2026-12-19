/* eslint-disable no-console -- 進捗を出すのがこのファイルの役目 */
/**
 * 文書レビューの担当の候補を計測する（Issue #2631、#2642）。
 *
 * ```
 * npx tsx test/bench/docReviewEval/run.ts pilot1   # 試し。pilot2・pilot3は、直した後の試し
 * npx tsx test/bench/docReviewEval/run.ts main     # 本番の230ターン
 * npx tsx test/bench/docReviewEval/run.ts agy-pilot1   # Antigravityの試し7ターン
 * npx tsx test/bench/docReviewEval/run.ts agy-main     # Antigravityの本番60ターン
 * ```
 *
 * 結果は`eval-results/doc-review-turns-<phase>.jsonl`へ1ターン1行で足す。途中で止めても、同じ
 * コマンドで残りだけを測る。
 */

import * as path from 'node:path';
import process from 'node:process';

import {
  DOC_REVIEW_ASPECT_IDS,
  DOC_REVIEW_ASPECTS,
  type DocReviewAspectId,
} from '../../../src/docReview/aspects';
import { buildReviewPrompt } from '../../../src/docReview/prompts';

import { EnvironmentProblemError } from './antigravityTurn';
import { ANTIGRAVITY_CANDIDATE, CANDIDATES, type Candidate } from './candidates';
import { removeInheritedClaudeEnv } from './claudeTurn';
import {
  appendJsonl,
  completedKeys,
  FROZEN_DIR,
  isAntigravityPhase,
  isUsageLimit,
  meterFor,
  readDocuments,
  readJsonl,
  runPool,
  shuffled,
  turnsFile,
} from './store';
import { runTurn } from './turn';
import type { EvalDocument, TurnRecord } from './types';

/** `agent.docReview.maxParallel`の既定と同じ。 */
const PARALLEL = 3;
const MAIN_ROUNDS = 2;
const PILOT_DOCUMENT_ID = 'incident';
/** 作業フォルダーの外を読んで無効になったターンを、測り直す回数の上限。 */
const MAX_INVALID_RETRIES = 3;

/** 利用枠の上限の案内とみなす応答の長さ。レビューの本文が上限の話題に触れても止めない。 */
const LIMIT_NOTICE_MAX_CHARS = 200;

interface Job {
  key: string;
  round: number;
  aspect: DocReviewAspectId;
  candidate: Candidate;
  document: EvalDocument;
}

function candidatesOf(phase: string): readonly Candidate[] {
  return isAntigravityPhase(phase) ? [ANTIGRAVITY_CANDIDATE] : CANDIDATES;
}

function jobsFor(
  phase: string,
  round: number,
  documents: readonly EvalDocument[],
  aspectsOf: (candidate: Candidate) => readonly DocReviewAspectId[],
): Job[] {
  return documents.flatMap((document) =>
    candidatesOf(phase).flatMap((candidate) =>
      aspectsOf(candidate).map((aspect) => ({
        key: [phase, round, aspect, candidate.id, document.id].join('/'),
        round,
        aspect,
        candidate,
        document,
      })),
    ),
  );
}

function planJobs(phase: string): Job[] {
  const documents = readDocuments();
  if (phase === 'main' || phase === 'agy-main') {
    // 1回目を全部終えてから2回目へ進む。途中で止めても、全候補を同じ条件で比べられる
    return Array.from({ length: MAIN_ROUNDS }, (_, index) => index + 1).flatMap((round) =>
      shuffled(
        jobsFor(phase, round, documents, (candidate) => candidate.aspects),
        round,
      ),
    );
  }
  if (!/^(?:agy-)?pilot[123]$/u.test(phase)) {
    throw new Error('pilot1〜pilot3かmain、または頭にagy-を付けた段階を指定してください');
  }
  return jobsFor(
    phase,
    1,
    documents.filter((document) => document.id === PILOT_DOCUMENT_ID),
    (candidate) => {
      // X2は起動と内訳の確認だけなので1観点にする
      if (candidate.id === 'X2') return ['reader'];
      return isAntigravityPhase(phase) ? DOC_REVIEW_ASPECT_IDS : candidate.aspects;
    },
  );
}

async function measure(phase: string, job: Job): Promise<TurnRecord> {
  const aspect = DOC_REVIEW_ASPECTS.find((item) => item.id === job.aspect);
  if (aspect === undefined) throw new Error(`観点がありません: ${job.aspect}`);
  const outcome = await runTurn({
    candidate: job.candidate,
    workspace: path.join(FROZEN_DIR, 'workspaces', job.document.workspace),
    prompt: buildReviewPrompt({
      aspect,
      target: { delivery: 'path', label: job.document.path, path: job.document.path },
      audience: job.document.audience,
    }),
  });
  return {
    key: job.key,
    phase,
    round: job.round,
    aspect: job.aspect,
    candidate: job.candidate.id,
    documentId: job.document.id,
    ...outcome,
  };
}

async function main(): Promise<void> {
  const phase = process.argv[2] ?? '';
  removeInheritedClaudeEnv(process.env);
  const file = turnsFile(phase);
  const jobs = planJobs(phase);
  const before = readJsonl<TurnRecord>(file);
  if (before.some((record) => record.filesChanged)) {
    throw new Error('ファイルを変更したターンが記録にあります。続ける前に利用者へ相談してください');
  }
  const done = completedKeys(before);
  const pending = jobs.filter((job) => !done.has(job.key));
  const meter = meterFor(phase, 'turns');
  let stopReason = meter.exhausted();
  let finished = jobs.length - pending.length;
  console.log(
    `${phase}: 全${jobs.length}件、残り${pending.length}件、使用済み${meter.spent}トークン`,
  );

  const work = async (job: Job): Promise<void> => {
    for (let attempt = 0; attempt <= MAX_INVALID_RETRIES; attempt += 1) {
      let record: TurnRecord;
      try {
        record = await measure(phase, job);
      } catch (error) {
        if (!(error instanceof EnvironmentProblemError)) throw error;
        stopReason ??= `計測できない環境: ${error.message}`;
        return;
      }
      // 上限の案内は、失敗ではなく短い応答として届くこともある
      const notice =
        record.error ?? (record.response.length < LIMIT_NOTICE_MAX_CHARS ? record.response : '');
      if (isUsageLimit(`${notice}${record.error === null ? '' : record.response}`)) {
        stopReason ??= `利用枠の上限: ${notice}`;
        // 測り直すが、使った分は上限の計算に残す
        if (isAntigravityPhase(phase)) appendJsonl(file, { ...record, valid: false });
        return;
      }
      appendJsonl(file, record);
      meter.add(record);
      stopReason ??= meter.exhausted();
      if (record.filesChanged) stopReason ??= `${job.key}でファイルが変更された`;
      const state = record.valid
        ? (record.error ?? 'OK')
        : `無効: ${record.outsidePaths.join(' ')}`;
      if (record.valid) finished += 1;
      console.log(
        `${finished}/${jobs.length} ${job.key} ${Math.round(record.latencyMs / 1000)}秒 ${record.tokens?.totalTokens ?? '-'}トークン 累計${meter.spent} ${state}`,
      );
      if (record.valid || stopReason !== undefined) return;
    }
    stopReason ??= `${job.key}が${MAX_INVALID_RETRIES + 1}回続けて無効になった`;
  };

  const rounds = [...new Set(pending.map((job) => job.round))];
  for (const round of rounds) {
    await runPool(
      pending.filter((job) => job.round === round),
      PARALLEL,
      () => stopReason !== undefined,
      work,
    );
  }
  console.log(stopReason === undefined ? '完了' : `停止: ${stopReason}`);
  if (stopReason !== undefined) process.exitCode = 1;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
