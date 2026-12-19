/* eslint-disable no-console -- 進捗を出すのがこのファイルの役目 */
/**
 * 計測した指摘を、候補の名前を伏せて2つのモデルに採点させる（Issue #2631、#2642）。
 *
 * ```
 * npx tsx test/bench/docReviewEval/grade.ts main
 * npx tsx test/bench/docReviewEval/grade.ts agy-main  # 観点ごとに、上限に収まるところまで進める
 * ```
 *
 * 結果は`eval-results/doc-review-grades-<phase>.jsonl`へ足す。途中で止めても、同じコマンドで
 * 残りだけを採点する。
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';

import { buildClaudeHeadlessArgs, buildCodexHeadlessArgs } from '../../../src/loop/headlessCli';

import { removeInheritedClaudeEnv } from './claudeTurn';
import { aspectsBySaving } from './costs';
import {
  buildGradingPrompt,
  buildGroups,
  findingsHash,
  parseGrades,
  readReviewedTurns,
  type GradingGroup,
} from './grading';
import {
  appendJsonl,
  gradesFile,
  isAntigravityPhase,
  isUsageLimit,
  meterFor,
  readJsonl,
  runPool,
  type TokenMeter,
} from './store';
import { GRADER_IDS, type GradeRecord, type GraderId } from './types';

const EFFORT = 'high';
const PARALLEL = 3;
const TIMEOUT_MS = 1_200_000;
const MAX_ATTEMPTS = 3;
const ERROR_MAX_CHARS = 600;

interface Reply {
  text: string;
  totalTokens: number;
}

function runCli(command: string, args: string[], stdin: string, cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, timeout: TIMEOUT_MS });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve(stdout);
        return;
      }
      const detail = `${command}が終了: ${code ?? signal} ${stderr} ${stdout}`;
      reject(new Error(detail.slice(0, ERROR_MAX_CHARS)));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdin);
  });
}

function sumOf(usage: Record<string, unknown> | undefined, names: readonly string[]): number {
  return names.reduce((total, name) => total + Number(usage?.[name] ?? 0), 0);
}

async function askOpus(prompt: string, cwd: string): Promise<Reply> {
  const stdout = await runCli('claude', buildClaudeHeadlessArgs('opus', EFFORT), prompt, cwd);
  const parsed = JSON.parse(stdout) as { result?: string; usage?: Record<string, unknown> };
  return {
    text: parsed.result ?? '',
    totalTokens: sumOf(parsed.usage, [
      'input_tokens',
      'cache_read_input_tokens',
      'cache_creation_input_tokens',
      'output_tokens',
    ]),
  };
}

async function askSol(prompt: string, cwd: string): Promise<Reply> {
  const output = path.join(cwd, 'answer.txt');
  const args = buildCodexHeadlessArgs('gpt-6.1-sol', output, EFFORT);
  const stdout = await runCli('codex', args, prompt, cwd);
  const usage = stdout
    .split('\n')
    .filter((line) => line.includes('"turn.completed"'))
    .map((line) => (JSON.parse(line) as { usage?: Record<string, unknown> }).usage)
    .at(-1);
  return {
    text: fs.readFileSync(output, 'utf8'),
    totalTokens: sumOf(usage, ['input_tokens', 'output_tokens']),
  };
}

async function gradeOnce(group: GradingGroup, grader: GraderId): Promise<GradeRecord> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grade-'));
  const startedAt = Date.now();
  let tokens: GradeRecord['tokens'] = null;
  const record = (grades: GradeRecord['grades'], error: string | null): GradeRecord => ({
    key: `${group.id}/${grader}`,
    group: group.id,
    grader,
    findingsHash: findingsHash(group),
    grades,
    error,
    latencyMs: Date.now() - startedAt,
    tokens,
  });
  try {
    const prompt = buildGradingPrompt(group);
    const reply = await (grader === 'opus' ? askOpus(prompt, cwd) : askSol(prompt, cwd));
    tokens = { totalTokens: reply.totalTokens };
    return record(parseGrades(reply.text, group), null);
  } catch (e) {
    return record(null, e instanceof Error ? e.message : String(e));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

interface Job {
  group: GradingGroup;
  grader: GraderId;
}

/** 残りの組を採点する。途中で止めたら、その理由を返す。 */
async function gradeGroups(
  groups: readonly GradingGroup[],
  file: string,
  meter: TokenMeter,
): Promise<string | undefined> {
  const done = new Set(
    readJsonl<GradeRecord>(file)
      .filter((record) => record.grades !== null)
      .map((record) => `${record.key}/${record.findingsHash}`),
  );
  const jobs: Job[] = groups
    .flatMap((group) => GRADER_IDS.map((grader) => ({ group, grader })))
    .filter(({ group, grader }) => !done.has(`${group.id}/${grader}/${findingsHash(group)}`));
  let stopReason = jobs.length === 0 ? undefined : meter.exhausted();
  let failed = 0;
  console.log(`残り${jobs.length}件、使用済み${meter.spent}トークン`);

  const work = async ({ group, grader }: Job): Promise<void> => {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && stopReason === undefined; attempt += 1) {
      const record = await gradeOnce(group, grader);
      if (record.error !== null && isUsageLimit(record.error)) {
        stopReason = `利用枠の上限: ${record.error}`;
        return;
      }
      appendJsonl(file, record);
      meter.add(record);
      stopReason ??= meter.exhausted();
      console.log(
        `${record.key} ${group.findings.length}件 ${Math.round(record.latencyMs / 1000)}秒 累計${meter.spent} ${record.error ?? 'OK'}`,
      );
      if (record.error === null) return;
    }
    failed += 1;
  };

  await runPool(jobs, PARALLEL, () => stopReason !== undefined, work);
  return stopReason ?? (failed > 0 ? `${failed}件の採点に失敗した` : undefined);
}

/** 1観点の採点の見込み。#2631の実績から出した6観点で約130万を、観点の数で割った値。 */
const FIRST_ASPECT_FORECAST = 220_000;

/**
 * 安くなる幅の大きい観点から順に採点し、次の観点が上限に収まらなくなったら終える。
 * 2つ目からの見込みには、それまでの観点での最大を使う。
 */
async function gradeByAspect(
  phase: string,
  groups: readonly GradingGroup[],
  file: string,
  meter: TokenMeter,
): Promise<string | undefined> {
  const order = aspectsBySaving(phase);
  let largest = 0;
  for (const [index, aspect] of order.entries()) {
    const own = groups.filter((group) => group.aspect === aspect);
    const recordsOfAspect = (): GradeRecord[] =>
      readJsonl<GradeRecord>(file).filter((record) =>
        own.some((group) => group.id === record.group),
      );
    const forecast = largest === 0 ? FIRST_ASPECT_FORECAST : largest;
    if (recordsOfAspect().length === 0 && forecast > meter.remaining) {
      console.log(`上限に収まらないので終える。未採点: ${order.slice(index).join('、')}`);
      return undefined;
    }
    console.log(`## ${aspect}`);
    const stopReason = await gradeGroups(own, file, meter);
    if (stopReason !== undefined) return stopReason;
    const used = recordsOfAspect().reduce(
      (sum, record) => sum + (record.tokens?.totalTokens ?? 0),
      0,
    );
    largest = Math.max(largest, used);
  }
  return undefined;
}

async function main(): Promise<void> {
  const phase = process.argv[2] ?? '';
  removeInheritedClaudeEnv(process.env);
  const file = gradesFile(phase);
  const groups = buildGroups(readReviewedTurns(phase)).filter((group) => group.findings.length > 0);
  const meter = meterFor(phase, 'grades');
  const stopReason = isAntigravityPhase(phase)
    ? await gradeByAspect(phase, groups, file, meter)
    : await gradeGroups(groups, file, meter);
  if (stopReason !== undefined) process.exitCode = 1;
  console.log(stopReason === undefined ? '完了' : `停止: ${stopReason}`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
