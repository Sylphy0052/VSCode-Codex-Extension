/**
 * 議論（Issue #2622）の記録をMarkdownにする。元の会話へ1件の発言として送るので、発言の全文は
 * 載せない（全文は参加者の会話に残る）。`vscode`に依存しない。
 */

import type { DiscussionOutcome, DiscussionResult } from '../discussion/engine';

import type { DebateReplacement } from './askPort';
import { describeMember, type DebateMember } from './members';

export interface DebateRecordInput {
  result: DiscussionResult;
  /** 参加者の識別子から見せる名前。 */
  labelOf(ref: string): string;
  memberOf(ref: string): DebateMember | undefined;
  replacements: readonly DebateReplacement[];
  deniedCount: number;
}

const OUTCOME_LABEL: Readonly<Record<DiscussionOutcome, string>> = {
  completed: '進行役が終了と判断した',
  roundLimit: '周回の上限に達した',
  cancelled: '取り消された',
  allLeft: '参加者が全員離脱した',
  failed: '進行役の答えが得られず中断した',
};

function inline(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function section(title: string, items: readonly string[]): string[] {
  return [`## ${title}`, '', ...(items.length === 0 ? ['- なし'] : items.map((i) => `- ${i}`)), ''];
}

export function renderDebateRecord(input: DebateRecordInput): string {
  const { result, labelOf } = input;
  const rounds = result.statements.reduce((max, s) => Math.max(max, s.round), 0);
  const members = result.participants.map((p, index) => {
    const member = input.memberOf(p.ref);
    const chair = p.ref === result.chair ? '（進行役を兼ねる）' : '';
    return `参加者${index + 1}${chair}: ${member === undefined ? '不明' : describeMember(member)}`;
  });
  return [
    `# 議論の記録 ${result.discussionId}`,
    '',
    `- 議題: ${inline(result.topic)}`,
    `- 終了の理由: ${OUTCOME_LABEL[result.outcome]}`,
    ...(result.error === undefined ? [] : [`- 失敗の内容: ${inline(result.error)}`]),
    `- 周回: ${rounds} / ${result.roundLimit}`,
    `- 拒否した操作の数: ${input.deniedCount}（Codexはsandboxが書き込みを止めるため、数に入らない）`,
    '',
    ...section(
      '合意した結論',
      result.agreements.map((a) => inline(a.text)),
    ),
    ...section('未決', result.openQuestions.map(inline)),
    ...section(
      '少数意見',
      result.dissents.map(
        (d) =>
          `第${d.round}周「${inline(d.pointText)}」に${labelOf(d.from)}が反対: ${inline(d.reason) || '理由なし'}`,
      ),
    ),
    ...section('進行役の最後の要約', result.summary === '' ? [] : [inline(result.summary)]),
    ...section('使った組', members),
    ...(input.replacements.length === 0
      ? []
      : section(
          '置き換え',
          input.replacements.map(
            (r) =>
              `${labelOf(r.ref)}: ${describeMember(r.from)} → ${describeMember(r.to)}（${inline(r.reason)}）`,
          ),
        )),
    ...(result.departures.length === 0
      ? []
      : section(
          '離脱',
          result.departures.map((d) => `第${d.round}周 ${labelOf(d.from)}: ${inline(d.reason)}`),
        )),
  ].join('\n');
}
