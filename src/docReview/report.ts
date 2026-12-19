/**
 * 文書レビュー（Issue #2623）の応答の読み取りと、報告の整形。`vscode`に依存しない。
 */

import { PROVIDER_LABEL } from '../debate/members';

import { DOC_REVIEW_ASPECTS, type DocReviewAspect } from './aspects';
import { FINDING_FIELDS, SEVERITIES } from './prompts';
import type { DocReviewAssignment, DocReviewReplacement } from './settings';

export type Severity = (typeof SEVERITIES)[number];

export interface Finding {
  location: string;
  severity: Severity;
  reason: string;
  fix: string;
}

export type ParsedReview =
  | { kind: 'none' }
  | { kind: 'findings'; findings: readonly Finding[] }
  /** 書式どおりに読めなかった応答。本文をそのまま報告へ載せる。 */
  | { kind: 'raw'; text: string };

const HEADING_RE = /^#{2,4}[ \t]*指摘[ \t]*\d*[ \t]*$/u;
const FIELD_RE =
  /^[ \t]*(?:[-*][ \t]+)?\**(箇所|重大度|理由|直し方)(?:(?<=\*\*(?:箇所|重大度|理由|直し方))[:：]\*\*|\**[ \t]*[:：])[ \t]*(.*)$/u;
/** 応答の全体を1つのコードブロックで囲んだもの。 */
const WHOLE_FENCE_RE = /^```[^\r\n]*\r?\n((?:(?!```)[^])*)\r?\n```$/u;
/** 指摘の後ろに付く区切り線。 */
const RULE_RE = /^[ \t]*-{3,}[ \t]*$/u;
const NONE_RE = /^[\s*#>_`「」。.]*指摘なし[\s*#_`「」。.]*$/u;

const SEVERITY_ORDER: Readonly<Record<Severity, number>> = { high: 0, medium: 1, low: 2 };

function isSeverity(value: string): value is Severity {
  return (SEVERITIES as readonly string[]).includes(value);
}

/** 応答を、指摘の一覧か「指摘なし」か原文に分ける。書式が1つでも崩れていれば原文にする。 */
export function parseReview(text: string): ParsedReview {
  const raw: ParsedReview = { kind: 'raw', text };
  const unfenced = WHOLE_FENCE_RE.exec(text.trim())?.[1] ?? text;
  const blocks: string[][] = [];
  for (const line of unfenced.split(/\r?\n/u)) {
    if (HEADING_RE.test(line.trim())) blocks.push([]);
    else if (blocks.length > 0) blocks.at(-1)?.push(line);
    // 見出しの無い指摘を黙って捨てない
    else if (FIELD_RE.test(line)) return raw;
  }
  if (blocks.length === 0) return NONE_RE.test(unfenced.trim()) ? { kind: 'none' } : raw;
  const findings: Finding[] = [];
  for (const block of blocks) {
    const fields = new Map<string, string>();
    let current: string | undefined;
    for (const line of block) {
      const match = FIELD_RE.exec(line);
      if (match !== null) {
        current = match[1];
        if (current === undefined) continue;
        // 同じ項目が2度出たら、見出しの無い別の指摘か引用が混ざっている。上書きで失わない
        if (fields.has(current)) return raw;
        fields.set(current, (match[2] ?? '').trim());
      } else if (current !== undefined && line.trim() !== '' && !RULE_RE.test(line)) {
        fields.set(current, `${fields.get(current) ?? ''}\n${line.trim()}`.trim());
      }
    }
    const [location, severityText, reason, fix] = FINDING_FIELDS.map((name) => fields.get(name));
    const severity = severityText?.replace(/[`*\s]/gu, '').toLowerCase();
    if (
      location === undefined ||
      location === '' ||
      reason === undefined ||
      reason === '' ||
      fix === undefined ||
      fix === '' ||
      severity === undefined ||
      !isSeverity(severity)
    ) {
      return raw;
    }
    findings.push({ location, severity, reason, fix });
  }
  return {
    kind: 'findings',
    findings: findings
      .map((finding, index) => ({ finding, index }))
      .sort(
        (a, b) =>
          SEVERITY_ORDER[a.finding.severity] - SEVERITY_ORDER[b.finding.severity] ||
          a.index - b.index,
      )
      .map(({ finding }) => finding),
  };
}

/** 1観点の結果。 */
export interface AspectOutcome {
  aspect: DocReviewAspect;
  assignment: DocReviewAssignment;
  status: 'done' | 'failed' | 'cancelled';
  /** `done`のときの応答の本文。 */
  text?: string | undefined;
  /** `failed`と`cancelled`のときの理由。 */
  reason?: string | undefined;
  elapsedMs: number;
  /** 会話から読めたときの総トークン数。 */
  totalTokens?: number | undefined;
  /** 拒否した操作の数。 */
  deniedCount: number;
}

export interface ReportInput {
  id: string;
  targetLabel: string;
  audience: string;
  outcomes: readonly AspectOutcome[];
  replacements: readonly DocReviewReplacement[];
  /** 取り消されて、始めなかった観点。 */
  notStarted: readonly DocReviewAspect[];
}

const STATUS_LABEL: Readonly<Record<AspectOutcome['status'], string>> = {
  done: '完了',
  failed: '失敗',
  cancelled: '取り消し',
};

function inline(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function cell(text: string): string {
  return inline(text).replace(/\|/gu, '\\|');
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}秒` : `${Math.floor(seconds / 60)}分${seconds % 60}秒`;
}

export function describeAssignment(assignment: DocReviewAssignment): string {
  return `${PROVIDER_LABEL[assignment.provider]} ${assignment.model}（effort ${assignment.effort}）`;
}

/** 本文に現れない長さの囲みで、応答を原文のまま載せる。 */
function fenced(text: string): string[] {
  let fence = '```';
  while (text.includes(fence)) fence += '`';
  return [fence, text.trimEnd(), fence];
}

function renderSection(outcome: AspectOutcome): string[] {
  const head = `## ${outcome.aspect.label}`;
  if (outcome.status !== 'done') {
    return [
      head,
      '',
      `${STATUS_LABEL[outcome.status]}: ${inline(outcome.reason ?? '理由不明')}`,
      '',
    ];
  }
  const parsed = parseReview(outcome.text ?? '');
  if (parsed.kind === 'none') return [head, '', '指摘なし', ''];
  if (parsed.kind === 'raw') {
    return [
      head,
      '',
      '書式どおりに読めなかったため、応答をそのまま載せる。',
      '',
      ...fenced(parsed.text),
      '',
    ];
  }
  return [
    head,
    '',
    ...parsed.findings.flatMap((finding, index) => [
      `### ${index + 1}. [${finding.severity}] ${inline(finding.location)}`,
      '',
      `- 理由: ${inline(finding.reason)}`,
      `- 直し方: ${inline(finding.fix)}`,
      '',
    ]),
  ];
}

export function renderReport(input: ReportInput): string {
  const failed = input.outcomes.filter((o) => o.status === 'failed');
  const ordered = DOC_REVIEW_ASPECTS.flatMap((aspect) =>
    input.outcomes.filter((o) => o.aspect.id === aspect.id),
  );
  const rows = ordered.map((o) =>
    [
      o.aspect.label,
      describeAssignment(o.assignment),
      STATUS_LABEL[o.status],
      formatDuration(o.elapsedMs),
      o.totalTokens === undefined ? '読めず' : String(o.totalTokens),
      String(o.deniedCount),
    ]
      .map(cell)
      .join(' | '),
  );
  return [
    `# 文書レビューの報告 ${input.id}`,
    '',
    `- 対象: ${inline(input.targetLabel)}`,
    `- 想定する読者: ${input.audience.trim() === '' ? '指定なし' : inline(input.audience)}`,
    `- 失敗した観点: ${failed.length === 0 ? 'なし' : failed.map((o) => o.aspect.label).join('、')}`,
    ...(input.notStarted.length === 0
      ? []
      : [`- 取り消しで始めなかった観点: ${input.notStarted.map((a) => a.label).join('、')}`]),
    ...input.replacements.map(
      (r) =>
        `- 担当の置き換え: ${DOC_REVIEW_ASPECTS.find((a) => a.id === r.aspect)?.label ?? r.aspect}を${describeAssignment(r.from)}から${describeAssignment(r.to)}へ（${r.reason}）`,
    ),
    '',
    '## 担当と所要',
    '',
    '| 観点 | 担当 | 状態 | かかった時間 | 総トークン数 | 拒否した操作 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map((row) => `| ${row} |`),
    '',
    '拒否した操作の数は、Codexではsandboxが書き込みを止めるため数に入らない。',
    '',
    ...ordered.flatMap(renderSection),
  ].join('\n');
}
