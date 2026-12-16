/**
 * 議論の記録（Issue #2418）をMarkdownにする。VS Codeに依存しない。
 * 他のセッション由来の本文は、見出しや表を壊さないよう引用ブロックへ入れる。
 */

import type { DiscussionOutcome, DiscussionResult } from './engine';

const OUTCOME_LABEL: Record<DiscussionOutcome, string> = {
  completed: '進行役が終了を宣言',
  roundLimit: '周回の上限に達した',
  cancelled: '取り消された',
  allLeft: '参加者が全員離脱',
  failed: '進行役の応答が得られず中断',
};

function quote(text: string): string {
  return text
    .split(/\r?\n/u)
    .map((line) => `> ${line}`)
    .join('\n');
}

function inline(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

export function renderDiscussionRecord(result: DiscussionResult): string {
  const lines: string[] = [];
  lines.push(`# 議論の記録 ${result.discussionId}`, '');
  lines.push(`- 議題: ${inline(result.topic)}`);
  lines.push(`- 進行役: ${result.chair}`);
  result.participants.forEach((p, index) => {
    lines.push(`- 参加者${index + 1}: ${p.ref}（共有範囲: ${p.share}）`);
  });
  lines.push(`- 結果: ${OUTCOME_LABEL[result.outcome]}`);
  if (result.error) lines.push(`- 失敗の理由: ${inline(result.error)}`);
  lines.push(`- 周回上限: ${result.roundLimit}`);
  lines.push(`- 送信数: ${result.sends.used} / ${result.sends.max}`, '');

  if (result.summary) {
    lines.push('## 進行役の最終要約', '', quote(result.summary), '');
  }

  lines.push('## 合意', '');
  if (result.agreements.length === 0) lines.push('- なし');
  for (const a of result.agreements) lines.push(`- ${a.point}: ${inline(a.text)}`);
  lines.push('');

  lines.push('## 少数意見', '');
  if (result.dissents.length === 0) lines.push('- なし');
  for (const d of result.dissents) {
    lines.push(
      `- 第${d.round}周 ${d.point}（${inline(d.pointText)}）: ${d.from} が反対 — ${inline(d.reason) || '理由なし'}`,
    );
  }
  lines.push('');

  lines.push('## 未決事項', '');
  if (result.openQuestions.length === 0) lines.push('- なし');
  for (const q of result.openQuestions) lines.push(`- ${inline(q)}`);
  lines.push('');

  lines.push('## 離脱', '');
  if (result.departures.length === 0) lines.push('- なし');
  for (const d of result.departures) {
    lines.push(`- 第${d.round}周 ${d.from}: ${inline(d.reason)}`);
  }
  lines.push('');

  lines.push('## 発言', '');
  for (const s of result.statements) {
    const role = s.role === 'chair' ? '進行役' : '参加者';
    lines.push(
      `### 第${s.round}周 #${s.seq} ${role} ${s.from}${s.duplicate ? '（前の発言と同じ）' : ''}`,
      '',
    );
    lines.push(quote(s.text));
    for (const stance of s.stances) {
      lines.push(
        '',
        `- ${stance.point}: ${stance.stance === 'agree' ? '賛成' : '反対'}${stance.reason ? ` — ${inline(stance.reason)}` : ''}`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}
