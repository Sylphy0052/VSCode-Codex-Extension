/* eslint-disable no-console -- 集計の表を出すのがこのファイルの役目 */
/**
 * 採点を突き合わせ、観点ごとの担当を決める（Issue #2631）。
 *
 * ```
 * npx tsx test/bench/docReviewEval/score.ts splits main  # 割れた指摘。候補の名前は出さない
 * npx tsx test/bench/docReviewEval/score.ts table main   # 集計の表と、規則で決まった担当
 * npx tsx test/bench/docReviewEval/score.ts save main    # 追跡する採点の結果を書き出す
 * ```
 *
 * 割れた指摘の裁定は`eval-results/doc-review-adjudications-<phase>.jsonl`へ1件1行で書く。
 */

import * as fs from 'node:fs';
import process from 'node:process';

import { DOC_REVIEW_ASPECTS, type DocReviewAspectId } from '../../../src/docReview/aspects';

import { CANDIDATES, type CandidateId } from './candidates';
import {
  agrees,
  buildGroups,
  findingsHash,
  findingsOf,
  isFailed,
  type GradingGroup,
} from './grading';
import {
  adjudicationsFile,
  gradesFile,
  readAnswers,
  readJsonl,
  readValidTurns,
  scoresFile,
} from './store';
import type { Adjudication, Grade, GradeRecord, TurnRecord } from './types';
import { decide, type CandidateScore } from './rules';

/** どの採点で集計するか。`final`は2つの採点が揃った判定と、割れた分の裁定。 */
type View = 'final' | 'opus' | 'gpt-6.1-sol';
const VIEWS: readonly View[] = ['final', 'opus', 'gpt-6.1-sol'];

interface ScoredFinding {
  group: GradingGroup;
  findingId: string;
  text: string;
  turnKey: string;
  opus: Grade;
  sol: Grade;
  /** 割れていて、まだ裁定していないなら`undefined`。 */
  final: Grade | undefined;
  adjudicated: boolean;
}

function loadFindings(phase: string): ScoredFinding[] {
  const groups = buildGroups(readValidTurns(phase)).filter((group) => group.findings.length > 0);
  const records = readJsonl<GradeRecord>(gradesFile(phase));
  const adjudications = readJsonl<Adjudication>(adjudicationsFile(phase));
  return groups.flatMap((group) => {
    const hash = findingsHash(group);
    const gradesBy = (grader: GradeRecord['grader']): readonly Grade[] => {
      const record = records.find(
        (item) =>
          item.group === group.id &&
          item.grader === grader &&
          item.findingsHash === hash &&
          item.grades !== null,
      );
      if (!record?.grades) throw new Error(`${group.id}の${grader}の採点がありません`);
      return record.grades;
    };
    const opusGrades = gradesBy('opus');
    const solGrades = gradesBy('gpt-6.1-sol');
    return group.findings.map((finding): ScoredFinding => {
      const opus = opusGrades.find((grade) => grade.id === finding.id);
      const sol = solGrades.find((grade) => grade.id === finding.id);
      if (opus === undefined || sol === undefined) throw new Error(`${group.id} ${finding.id}`);
      // 同じ指摘を裁定し直したら、後の行を使う
      const ruling = adjudications
        .filter(
          (item) =>
            item.group === group.id && item.findingsHash === hash && item.grade.id === finding.id,
        )
        .at(-1)?.grade;
      const same = agrees(opus, sol);
      return {
        group,
        findingId: finding.id,
        text: finding.text,
        turnKey: finding.turnKey,
        opus,
        sol,
        final: same ? opus : ruling,
        adjudicated: !same && ruling !== undefined,
      };
    });
  });
}

function gradeFor(finding: ScoredFinding, view: View): Grade {
  if (view === 'opus') return finding.opus;
  if (view === 'gpt-6.1-sol') return finding.sol;
  if (finding.final === undefined) {
    throw new Error(`裁定していない指摘があります: ${finding.group.id} ${finding.findingId}`);
  }
  return finding.final;
}

function scoreOf(
  turns: readonly TurnRecord[],
  findings: readonly ScoredFinding[],
  candidate: CandidateId,
  view: View,
): CandidateScore {
  const critical = new Set(readAnswers().flatMap((item) => (item.critical ? [item.id] : [])));
  const perTurn = turns.map((turn) => {
    const grades = findings
      .filter((finding) => finding.turnKey === turn.key)
      .map((finding) => gradeFor(finding, view));
    const found = new Set(
      grades.flatMap((grade) => (grade.verdict === 'hit' ? [...grade.defects] : [])),
    );
    const count = (verdict: Grade['verdict']): number =>
      grades.filter((grade) => grade.verdict === verdict).length;
    return {
      round: turn.round,
      detected: found.size,
      criticalDetected: [...found].filter((id) => critical.has(id)).length,
      other: count('other'),
      valid: count('valid'),
      invalid: count('invalid'),
    };
  });
  const total = (pick: (row: (typeof perTurn)[number]) => number): number =>
    perTurn.reduce((sum, row) => sum + pick(row), 0);
  const costs = turns.map((turn) => turn.costUsd);
  return {
    candidate,
    turns: turns.length,
    failed: turns.filter(isFailed).length,
    raw: turns.filter((turn) => findingsOf(turn).raw).length,
    detected: total((row) => row.detected),
    detectedByRound: [1, 2].map((round) =>
      total((row) => (row.round === round ? row.detected : 0)),
    ),
    criticalDetected: total((row) => row.criticalDetected),
    other: total((row) => row.other),
    valid: total((row) => row.valid),
    invalid: total((row) => row.invalid),
    costUsd: costs.reduce<number | null>(
      (sum, cost) => (sum === null || cost === null ? null : sum + cost),
      0,
    ),
    totalTokens: turns.reduce((sum, turn) => sum + (turn.tokens?.totalTokens ?? 0), 0),
    meanSeconds: turns.reduce((sum, turn) => sum + turn.latencyMs, 0) / turns.length / 1000,
    deniedCount: turns.reduce((sum, turn) => sum + turn.deniedCount, 0),
  };
}

function scoresFor(
  turns: readonly TurnRecord[],
  findings: readonly ScoredFinding[],
  aspect: DocReviewAspectId,
  view: View,
): CandidateScore[] {
  return CANDIDATES.filter((candidate) => candidate.aspects.includes(aspect)).map((candidate) =>
    scoreOf(
      turns.filter((turn) => turn.aspect === aspect && turn.candidate === candidate.id),
      findings,
      candidate.id,
      view,
    ),
  );
}

function printTable(phase: string): void {
  const turns = readValidTurns(phase);
  const findings = loadFindings(phase);
  for (const view of VIEWS) {
    console.log(`\n## 採点: ${view}`);
    for (const aspect of DOC_REVIEW_ASPECTS) {
      const scores = scoresFor(turns, findings, aspect.id, view);
      console.log(`\n### ${aspect.id}`);
      console.log(
        '| 候補 | ターン | 失敗 | 書式崩れ | 検出 | 1回目/2回目 | 重大 | 観点外 | 妥当な追加 | 成り立たない | USD | トークン | 平均秒 |',
      );
      console.log(
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      );
      for (const s of scores) {
        const cells = [
          s.candidate,
          s.turns,
          s.failed,
          s.raw,
          s.detected,
          s.detectedByRound.join('/'),
          s.criticalDetected,
          s.other,
          s.valid,
          s.invalid,
          s.costUsd?.toFixed(3) ?? '-',
          s.totalTokens,
          s.meanSeconds.toFixed(0),
        ];
        console.log(`| ${cells.join(' | ')} |`);
      }
      const decision = decide(aspect.id, scores);
      for (const line of decision.steps) console.log(`- ${line}`);
      console.log(`- 決定: ${decision.chosen}`);
    }
  }
  const split = findings.filter((finding) => !agrees(finding.opus, finding.sol));
  console.log(`\n割れた指摘: ${split.length}/${findings.length}件`);
}

function printSplits(phase: string): void {
  const pending = loadFindings(phase).filter((finding) => finding.final === undefined);
  const describe = (grade: Grade): string =>
    `${grade.verdict} ${grade.defects.join(',')} ${grade.reason}`;
  for (const finding of pending) {
    console.log(
      [
        `# ${finding.group.id} ${finding.findingId} ${findingsHash(finding.group)}`,
        finding.text,
        `A: ${describe(finding.opus)}`,
        `B: ${describe(finding.sol)}`,
        '',
      ].join('\n'),
    );
  }
  console.error(`裁定が要る指摘: ${pending.length}件`);
}

/** 追跡するファイルに、手元の作業フォルダーの絶対パスを残さない。 */
function withoutLocalPath(text: string): string {
  return text.replace(/\/[^\s"'`()]*\/ws-[A-Za-z0-9]{6}/gu, '<作業フォルダー>');
}

function saveScores(phase: string): void {
  const turns = readValidTurns(phase);
  const findings = loadFindings(phase);
  const rows = turns.map((turn) => ({
    key: turn.key,
    round: turn.round,
    aspect: turn.aspect,
    candidate: turn.candidate,
    documentId: turn.documentId,
    model: turn.model,
    effort: turn.effort,
    startedAt: turn.startedAt,
    latencyMs: turn.latencyMs,
    tokens: turn.tokens,
    costUsd: turn.costUsd,
    webSearches: turn.webSearches,
    deniedCount: turn.deniedCount,
    failed: isFailed(turn),
    raw: findingsOf(turn).raw,
    findings: findings
      .filter((finding) => finding.turnKey === turn.key)
      .map((finding) => ({
        id: finding.findingId,
        text: withoutLocalPath(finding.text),
        opus: finding.opus,
        sol: finding.sol,
        final: gradeFor(finding, 'final'),
        adjudicated: finding.adjudicated,
      })),
  }));
  fs.writeFileSync(scoresFile(), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  console.log(`${scoresFile()}へ${rows.length}行を書いた`);
}

const [command, phase = 'main'] = process.argv.slice(2);
if (command === 'splits') printSplits(phase);
else if (command === 'table') printTable(phase);
else if (command === 'save') saveScores(phase);
else throw new Error('splits・table・saveのどれかを指定してください');
