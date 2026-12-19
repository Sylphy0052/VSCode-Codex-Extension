/* eslint-disable no-console -- 集計の表を出すのがこのファイルの役目 */
/**
 * 採点を突き合わせ、観点ごとの担当を決める（Issue #2631、#2642）。
 *
 * ```
 * npx tsx test/bench/docReviewEval/score.ts splits main  # 割れた指摘。候補の名前は出さない
 * npx tsx test/bench/docReviewEval/score.ts table main   # 集計の表と、規則で決まった担当
 * npx tsx test/bench/docReviewEval/score.ts save main    # 追跡する採点の結果を書き出す
 * npx tsx test/bench/docReviewEval/score.ts published    # 追跡済みの結果だけで、#2631の表を出す
 * npx tsx test/bench/docReviewEval/score.ts pilot agy-pilot1  # 試しの後に、止める条件を確かめる
 * ```
 *
 * 割れた指摘の裁定は`eval-results/doc-review-adjudications-<phase>.jsonl`へ1件1行で書く。
 */

import * as fs from 'node:fs';
import process from 'node:process';

import { DOC_REVIEW_ASPECTS, type DocReviewAspectId } from '../../../src/docReview/aspects';

import { ANTIGRAVITY_CANDIDATE, CANDIDATES, type CandidateId } from './candidates';
import { currentRows, meanCost } from './costs';
import {
  agrees,
  buildGroups,
  findingsHash,
  fromScoreRow,
  readReviewedTurns,
  withoutLocalPath,
  type GradingGroup,
  type ReviewedTurn,
} from './grading';
import {
  adjudicationsFile,
  gradesFile,
  isAntigravityPhase,
  meterFor,
  readAnswers,
  readJsonl,
  readPublishedRows,
  readValidTurns,
  scoresFile,
} from './store';
import {
  ASSIGNMENTS_BEFORE_2631,
  CURRENT_ASSIGNMENTS,
  decide,
  type Assignments,
  type CandidateScore,
} from './rules';
import {
  GRADER_IDS,
  type Adjudication,
  type Grade,
  type GradeRecord,
  type ScoreRow,
  type ScoreRowFinding,
} from './types';

/**
 * どの採点で集計するか。`final`は2つの採点が揃った判定と、割れた分の裁定。`prior`は、今の担当の
 * 判定だけを#2631のものに替える。
 */
type View = 'final' | 'opus' | 'gpt-6.1-sol' | 'prior';
const VIEWS: readonly View[] = ['final', 'opus', 'gpt-6.1-sol'];

interface ScoredFinding {
  groupId: string;
  aspect: DocReviewAspectId;
  findingsHash: string;
  findingId: string;
  text: string;
  turnKey: string;
  priorGrade: Grade | undefined;
  opus: Grade;
  sol: Grade;
  /** 割れていて、まだ裁定していないなら`undefined`。 */
  final: Grade | undefined;
  adjudicated: boolean;
}

/** 2つの採点役の採点が、全部の組で揃った観点だけを残す。#2642は上限で途中までになりうる。 */
function gradedGroups(phase: string, records: readonly GradeRecord[]): GradingGroup[] {
  const groups = buildGroups(readReviewedTurns(phase)).filter((group) => group.findings.length > 0);
  if (!isAntigravityPhase(phase)) return groups;
  const isGraded = (group: GradingGroup): boolean =>
    GRADER_IDS.every((grader) =>
      records.some(
        (item) =>
          item.group === group.id &&
          item.grader === grader &&
          item.findingsHash === findingsHash(group) &&
          item.grades !== null,
      ),
    );
  const missing = new Set(groups.filter((group) => !isGraded(group)).map((group) => group.aspect));
  return groups.filter((group) => !missing.has(group.aspect));
}

function loadFindings(phase: string): ScoredFinding[] {
  const records = readJsonl<GradeRecord>(gradesFile(phase));
  const groups = gradedGroups(phase, records);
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
        groupId: group.id,
        aspect: group.aspect,
        findingsHash: hash,
        findingId: finding.id,
        text: finding.text,
        turnKey: finding.turnKey,
        priorGrade: finding.priorGrade,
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
  if (view === 'prior' && finding.priorGrade !== undefined) return finding.priorGrade;
  if (finding.final === undefined) {
    throw new Error(`裁定していない指摘があります: ${finding.groupId} ${finding.findingId}`);
  }
  return finding.final;
}

function scoreOf(
  turns: readonly ReviewedTurn[],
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
    failed: turns.filter((turn) => turn.failed).length,
    raw: turns.filter((turn) => turn.raw).length,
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
    totalTokens: turns.reduce((sum, turn) => sum + turn.totalTokens, 0),
    meanSeconds: turns.reduce((sum, turn) => sum + turn.latencyMs, 0) / turns.length / 1000,
    deniedCount: turns.reduce((sum, turn) => sum + turn.deniedCount, 0),
  };
}

interface Study {
  turns: readonly ReviewedTurn[];
  findings: readonly ScoredFinding[];
  views: readonly View[];
  /** 規則で比べる基準にする、変更前の担当。 */
  baseline: Assignments;
  candidatesOf(aspect: DocReviewAspectId): readonly CandidateId[];
}

const STUDY_2631 = {
  views: VIEWS,
  baseline: ASSIGNMENTS_BEFORE_2631,
  candidatesOf: (aspect: DocReviewAspectId): CandidateId[] =>
    CANDIDATES.filter((item) => item.aspects.includes(aspect)).map((item) => item.id),
};

function readStudy(phase: string): Study {
  const turns = readReviewedTurns(phase);
  const findings = loadFindings(phase);
  if (!isAntigravityPhase(phase)) return { turns, findings, ...STUDY_2631 };
  const graded = new Set(findings.map((finding) => finding.aspect));
  return {
    turns,
    findings,
    views: [...VIEWS, 'prior'],
    baseline: CURRENT_ASSIGNMENTS,
    candidatesOf: (aspect) =>
      graded.has(aspect) ? [CURRENT_ASSIGNMENTS[aspect], ANTIGRAVITY_CANDIDATE.id] : [],
  };
}

/** 計測の記録が無い環境でも、追跡済みの結果だけで#2631の集計をやり直す。 */
function publishedStudy(): Study {
  const rows = readPublishedRows();
  const findings = rows.flatMap((row) =>
    row.findings.map((finding) => ({
      ...finding,
      groupId: `${row.aspect}/${row.documentId}`,
      aspect: row.aspect,
      findingsHash: '',
      findingId: finding.id,
      turnKey: row.key,
      priorGrade: undefined,
    })),
  );
  return { turns: rows.map(fromScoreRow), findings, ...STUDY_2631 };
}

function printTable({ turns, findings, views, baseline, candidatesOf }: Study): void {
  for (const view of views) {
    console.log(`\n## 採点: ${view}`);
    for (const aspect of DOC_REVIEW_ASPECTS) {
      console.log(`\n### ${aspect.id}`);
      const scores = candidatesOf(aspect.id).map((candidate) =>
        scoreOf(
          turns.filter((turn) => turn.aspect === aspect.id && turn.candidate === candidate),
          findings,
          candidate,
          view,
        ),
      );
      if (scores.length === 0) {
        console.log('未採点');
        continue;
      }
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
      const decision = decide(baseline[aspect.id], scores);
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
        `# ${finding.groupId} ${finding.findingId} ${finding.findingsHash}`,
        finding.text,
        `A: ${describe(finding.opus)}`,
        `B: ${describe(finding.sol)}`,
        '',
      ].join('\n'),
    );
  }
  console.error(`裁定が要る指摘: ${pending.length}件`);
}

function saveScores(phase: string): void {
  const findings = loadFindings(phase);
  const graded = new Set(findings.map((finding) => finding.aspect));
  const findingsFor = (key: string): ScoreRowFinding[] =>
    findings
      .filter((finding) => finding.turnKey === key)
      .map((finding) => ({
        id: finding.findingId,
        text: withoutLocalPath(finding.text),
        opus: finding.opus,
        sol: finding.sol,
        final: gradeFor(finding, 'final'),
        adjudicated: finding.adjudicated,
      }));
  const reviewed = new Map(readReviewedTurns(phase).map((turn) => [turn.key, turn]));
  const measured = readValidTurns(phase).map((turn): ScoreRow => {
    const { environment } = turn;
    return {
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
      ...(environment === undefined ? {} : { environment }),
      failed: reviewed.get(turn.key)?.failed ?? false,
      raw: reviewed.get(turn.key)?.raw ?? false,
      ...(isAntigravityPhase(phase) ? { graded: graded.has(turn.aspect) } : {}),
      findings: findingsFor(turn.key),
    };
  });
  // 混ぜて採点し直した、今の担当の#2631の指摘。元の行と同じ`key`で残す
  const regraded = isAntigravityPhase(phase)
    ? [...graded].flatMap((aspect) =>
        currentRows(aspect).map((row) => ({ ...row, findings: findingsFor(row.key) })),
      )
    : [];
  const rows = [...measured, ...regraded];
  const file = scoresFile(phase);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  console.log(`${file}へ${rows.length}行を書いた`);
}

/** 試しで許す失敗の数。 */
const PILOT_MAX_FAILED = 1;
/** 本番のターン数。6観点×5文書×2回。 */
const MAIN_TURNS = 60;

/** 試しの後に、本番へ進んでよいかを確かめる。 */
function checkPilot(phase: string): void {
  const turns = readReviewedTurns(phase).filter(
    (turn) => turn.candidate === ANTIGRAVITY_CANDIDATE.id,
  );
  const own = turns.filter((turn) => ANTIGRAVITY_CANDIDATE.aspects.includes(turn.aspect));
  if (own.length !== ANTIGRAVITY_CANDIDATE.aspects.length) {
    throw new Error(`試しが終わっていません: ${own.length}ターン`);
  }
  const currentCost = (turn: ReviewedTurn): number =>
    meanCost(currentRows(turn.aspect, turn.documentId));
  for (const turn of own) {
    const [cost, before] = [meanCost([turn]), currentCost(turn)];
    console.log(`${turn.aspect}: ${cost.toFixed(4)}ドル（今の担当${before.toFixed(4)}）`);
  }
  const total = own.reduce((sum, turn) => sum + meanCost([turn]), 0);
  const current = own.reduce((sum, turn) => sum + currentCost(turn), 0);
  const failed = turns.filter((turn) => turn.failed).length;
  const tokens = own.reduce((sum, turn) => sum + turn.totalTokens, 0);
  const forecast = Math.round((tokens / own.length) * MAIN_TURNS);
  const { remaining } = meterFor(phase, 'turns');
  console.log(`換算額の合計: ${total.toFixed(3)}ドル（今の担当${current.toFixed(3)}）`);
  console.log(`失敗: ${failed}/${turns.length}ターン`);
  console.log(`本番の見込み: ${forecast}トークン（残り${remaining}）`);
  const isOk = total < current && failed <= PILOT_MAX_FAILED && forecast <= remaining;
  console.log(isOk ? '本番へ進める' : '止める条件に当たった');
  if (!isOk) process.exitCode = 1;
}

const [command, phase = 'main'] = process.argv.slice(2);
if (command === 'splits') printSplits(phase);
else if (command === 'table') printTable(readStudy(phase));
else if (command === 'published') printTable(publishedStudy());
else if (command === 'save') saveScores(phase);
else if (command === 'pilot') checkPilot(phase);
else throw new Error('splits・table・save・published・pilotのどれかを指定してください');
