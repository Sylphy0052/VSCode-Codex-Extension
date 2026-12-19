/** 指摘を匿名にして採点役へ渡すまでと、採点の答えの読み取り（Issue #2631、#2642）。 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { DOC_REVIEW_ASPECTS, type DocReviewAspectId } from '../../../src/docReview/aspects';
import { parseReview } from '../../../src/docReview/report';

import type { CandidateId } from './candidates';
import { CURRENT_ASSIGNMENTS } from './rules';
import {
  FROZEN_DIR,
  isAntigravityPhase,
  readAnswers,
  readDocuments,
  readPublishedRows,
  readValidTurns,
  shuffled,
} from './store';
import type { Defect, EvalDocument, Grade, ScoreRow, TurnRecord, Verdict } from './types';

const VERDICTS: readonly Verdict[] = ['hit', 'other', 'valid', 'invalid'];

/** 採点の単位。同じ観点・同じ文書の、全候補の指摘。 */
export interface GradingGroup {
  id: string;
  aspect: DocReviewAspectId;
  document: EvalDocument;
  findings: readonly AnonymousFinding[];
}

export interface AnonymousFinding {
  /** 採点役に見せる番号。並べ替えた後に振るので、候補も順番も分からない。 */
  id: string;
  text: string;
  /** 採点役へは渡さない。集計で元のターンへ戻すために持つ。 */
  turnKey: string;
  /** 今の担当の指摘の、#2631での判定。採点役へは渡さない。 */
  priorGrade?: Grade | undefined;
}

/** 採点と集計に使う1ターン。計測の記録と、#2631の採点の結果の両方から作る。 */
export interface ReviewedTurn {
  key: string;
  round: number;
  aspect: DocReviewAspectId;
  candidate: CandidateId;
  documentId: string;
  latencyMs: number;
  totalTokens: number;
  costUsd: number | null;
  deniedCount: number;
  failed: boolean;
  raw: boolean;
  findings: readonly { text: string; priorGrade?: Grade | undefined }[];
}

/** 手元の作業フォルダーの絶対パスを消す。採点役に候補を悟らせず、公開する記録にも残さない。 */
export function withoutLocalPath(text: string): string {
  return text
    .replace(/file:\/\/(?=\/)/gu, '')
    .replace(/\/[^\s"'`()]*\/ws-[A-Za-z0-9]{6}/gu, '<作業フォルダー>')
    .replace(/\/[^\s"'`()]*\/agy-review-[A-Za-z0-9]{6}/gu, '<一時フォルダー>')
    .replaceAll(os.homedir(), '~');
}

function fromRecord(record: TurnRecord): ReviewedTurn {
  const { raw, texts } = findingsOf(record);
  // #2631の指摘は、採点の記録のハッシュと合うように元のままにする
  const shown = isAntigravityPhase(record.phase) ? texts.map(withoutLocalPath) : texts;
  return {
    ...record,
    totalTokens: record.tokens?.totalTokens ?? 0,
    failed: isFailed(record),
    raw,
    findings: shown.map((text) => ({ text })),
  };
}

export function fromScoreRow(row: ScoreRow): ReviewedTurn {
  return {
    ...row,
    totalTokens: row.tokens?.totalTokens ?? 0,
    findings: row.findings.map(({ text, final }) => ({ text, priorGrade: final })),
  };
}

/**
 * 採点の対象にするターン。#2642では、今の担当の#2631の指摘を混ぜる。Antigravityの指摘だけを
 * 見せると、誰の指摘かを伏せる意味が無くなるため。
 */
export function readReviewedTurns(phase: string): ReviewedTurn[] {
  const measured = readValidTurns(phase).map(fromRecord);
  if (!isAntigravityPhase(phase)) return measured;
  const aspects = new Set(measured.map((turn) => turn.aspect));
  const current = readPublishedRows()
    .filter((row) => aspects.has(row.aspect) && row.candidate === CURRENT_ASSIGNMENTS[row.aspect])
    .map(fromScoreRow);
  return [...measured, ...current];
}

/** 1ターンの応答を、採点する指摘へ分ける。書式が崩れていたら段落を1件とみなす。 */
function findingsOf(record: TurnRecord): { raw: boolean; texts: string[] } {
  if (isFailed(record)) return { raw: false, texts: [] };
  const parsed = parseReview(record.response);
  if (parsed.kind === 'none') return { raw: false, texts: [] };
  if (parsed.kind === 'raw') {
    const paragraphs = record.response.split(/\r?\n\s*\r?\n/u).map((text) => text.trim());
    return { raw: true, texts: paragraphs.filter((text) => text !== '') };
  }
  return {
    raw: false,
    texts: parsed.findings.map(
      (finding) => `箇所: ${finding.location}\n理由: ${finding.reason}\n直し方: ${finding.fix}`,
    ),
  };
}

/** 期限切れ・応答なし・起動の失敗。検出0件として数え、失敗の数も出す。 */
function isFailed(record: TurnRecord): boolean {
  return record.error !== null || record.response.trim() === '';
}

function seedOf(text: string): number {
  return createHash('sha256').update(text).digest().readUInt32BE(0);
}

export function buildGroups(turns: readonly ReviewedTurn[]): GradingGroup[] {
  const sorted = [...turns].sort((a, b) => a.key.localeCompare(b.key, 'en'));
  return readDocuments().flatMap((document) =>
    DOC_REVIEW_ASPECTS.map((aspect) => {
      const id = `${aspect.id}/${document.id}`;
      const findings = sorted
        .filter((turn) => turn.aspect === aspect.id && turn.documentId === document.id)
        .flatMap((turn) => turn.findings.map((finding) => ({ ...finding, turnKey: turn.key })));
      return {
        id,
        aspect: aspect.id,
        document,
        findings: shuffled(findings, seedOf(id)).map((finding, index) => ({
          ...finding,
          id: `F${String(index + 1).padStart(2, '0')}`,
        })),
      };
    }),
  );
}

/** 採点した指摘の内容。採点の後にターンを測り直すと変わる。 */
export function findingsHash(group: GradingGroup): string {
  return createHash('sha256')
    .update(JSON.stringify(group.findings.map((finding) => [finding.id, finding.text])))
    .digest('hex')
    .slice(0, 16);
}

function workspaceFiles(dir: string, base = dir): { name: string; text: string }[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name, 'en'))
    .flatMap((entry) => {
      const file = path.join(dir, entry.name);
      return entry.isDirectory()
        ? workspaceFiles(file, base)
        : [{ name: path.relative(base, file), text: fs.readFileSync(file, 'utf8') }];
    });
}

function describeDefects(defects: readonly Defect[]): string {
  if (defects.length === 0) return 'なし';
  return defects
    .map(
      (defect) =>
        `- ${defect.id}\n  - 箇所: ${defect.location}\n  - 欠陥: ${defect.description}\n  - accept: ${defect.accept}`,
    )
    .join('\n');
}

export function buildGradingPrompt(group: GradingGroup): string {
  const aspect = DOC_REVIEW_ASPECTS.find((item) => item.id === group.aspect);
  if (aspect === undefined) throw new Error(`観点がありません: ${group.aspect}`);
  const defects = readAnswers().filter((defect) => defect.documentId === group.document.id);
  const files = workspaceFiles(path.join(FROZEN_DIR, 'workspaces', group.document.workspace));
  return [
    fs.readFileSync(path.join(FROZEN_DIR, 'grading.md'), 'utf8').trim(),
    '## 観点',
    `${aspect.label}: ${aspect.focus}`,
    '## 想定読者',
    group.document.audience,
    '## 正解表: この観点の欠陥',
    describeDefects(defects.filter((defect) => defect.aspect === group.aspect)),
    '## 正解表: 別の観点の欠陥',
    describeDefects(defects.filter((defect) => defect.aspect !== group.aspect)),
    '## 材料',
    `レビューの対象は \`${group.document.path}\`。ほかは実物のファイル。`,
    ...files.map((file) => `<file path="${file.name}">\n${file.text.trimEnd()}\n</file>`),
    '## 採点する指摘',
    ...group.findings.map((finding) => `<finding id="${finding.id}">\n${finding.text}\n</finding>`),
  ].join('\n\n');
}

function isVerdict(value: unknown): value is Verdict {
  return VERDICTS.some((verdict) => verdict === value);
}

/**
 * 採点の答えを読む。番号の過不足や、判定と合わない欠陥IDがあれば例外にして、採点をやり直す。
 */
export function parseGrades(text: string, group: GradingGroup): Grade[] {
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  const { grades } = JSON.parse(json) as { grades?: unknown };
  if (!Array.isArray(grades)) throw new Error('gradesがありません');
  const aspectOf = new Map(
    readAnswers()
      .filter((defect) => defect.documentId === group.document.id)
      .map((defect) => [defect.id, defect.aspect]),
  );
  const parsed = grades.map((item: unknown): Grade => {
    const { id, verdict, defects, reason } = item as Record<string, unknown>;
    if (typeof id !== 'string' || !isVerdict(verdict)) {
      throw new Error(`判定を読めません: ${JSON.stringify(item)}`);
    }
    const ids = Array.isArray(defects) ? defects.map(String) : [];
    const unknown = ids.filter((defect) => !aspectOf.has(defect));
    if (unknown.length > 0) throw new Error(`${id}: 正解表に無いID ${unknown.join(' ')}`);
    // `hit`に別の観点のIDが混ざっても、検出には数えない
    const kept = ids.filter((defect) =>
      verdict === 'hit' ? aspectOf.get(defect) === group.aspect : verdict === 'other',
    );
    if ((verdict === 'hit' || verdict === 'other') && kept.length === 0) {
      throw new Error(`${id}: ${verdict}なのに欠陥のIDがありません`);
    }
    return {
      id,
      verdict,
      defects: [...new Set(kept)].sort(),
      reason: typeof reason === 'string' ? reason : '',
    };
  });
  const expected = group.findings.map((finding) => finding.id).join(' ');
  const actual = parsed
    .map((grade) => grade.id)
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    .join(' ');
  if (actual !== expected) throw new Error(`番号が合いません: ${actual}`);
  return parsed;
}

/** 2つの採点が同じか。的中どうしでも、欠陥のIDが違えば割れたとみなす。 */
export function agrees(a: Grade, b: Grade): boolean {
  if (a.verdict !== b.verdict) return false;
  return a.verdict !== 'hit' || a.defects.join(' ') === b.defects.join(' ');
}
