import type { WorkHistorySessionRecord } from './workHistory';

/**
 * 作業履歴から、系列ごとに着手したIssueと、Issueの間で止まった回数を数える（Issue #2935）。
 * `scripts/summarize-lineage-issues.mjs`が読む。
 *
 * 「Issueの間で止まった」は、次のIssueへ初めて着手するまでに会話が待機へ入り、自動の引き継ぎも
 * 続かなかったことを指す。次の着手までに何度待機しても1回と数える。前のIssueのmergeを記録して
 * いれば、それより前の待機は前のIssueの途中のものとして除く。
 *
 * mergeの記録が無いIssueでは、途中の待機も数に入る。上限の解除後の自動続行や`/loop`など、人の
 * 発話を待たずに再開した待機も区別できない。どちらも実際より多く数える向きに外れる。逆に、失敗が
 * 終了コードに出ないmerge（`gh pr merge 5 | tail`など）と、予約だけの自動mergeもmergeと見なすので、
 * その前の待機を除いて少なく数えることがある。
 */
export interface LineageIssueStats {
  lineageId: string;
  /** 着手した順のIssueと、着手から次のIssueへ移るまでの引き継ぎの回数。 */
  issues: { issue: number; handoffs: number }[];
  /** Issueの間で止まった回数。 */
  stopsBetweenIssues: number;
}

type LineageRecord = Pick<
  WorkHistorySessionRecord,
  'at' | 'event' | 'threadId' | 'lineageId' | 'startedIssue' | 'trigger'
>;

function summarizeOne(lineageId: string, records: readonly LineageRecord[]): LineageIssueStats {
  const handoffsOf = new Map<number, number>();
  const handedOff = new Set<string>();
  let current: number | undefined;
  let isWaiting = false;
  let stopsBetweenIssues = 0;
  for (const { event, threadId, startedIssue, trigger } of records) {
    // 引き継いだ元の会話で利用者が作業を再開した。以後の待機と引き継ぎも数える
    if (event === 'issueStart' || event === 'merge') handedOff.delete(threadId);
    if (event === 'merge') {
      isWaiting = false;
    } else if (event === 'turn') {
      // 引き継いだ後に元の会話のターンが終わっても、作業は引き継ぎ先で続いている
      isWaiting ||= !handedOff.has(threadId);
    } else if (event === 'handoff') {
      isWaiting = trigger === 'manual';
      // 引き継ぎ先を作り直すと同じ親の記録が重なるので、親ごとに1回と数える
      if (current !== undefined && !handedOff.has(threadId)) {
        handoffsOf.set(current, (handoffsOf.get(current) ?? 0) + 1);
      }
      handedOff.add(threadId);
    } else if (event === 'issueStart' && startedIssue !== undefined && startedIssue !== current) {
      if (!handoffsOf.has(startedIssue)) {
        if (current !== undefined && isWaiting) stopsBetweenIssues += 1;
        handoffsOf.set(startedIssue, 0);
        isWaiting = false;
      }
      current = startedIssue;
    }
  }
  return {
    lineageId,
    issues: [...handoffsOf].map(([issue, handoffs]) => ({ issue, handoffs })),
    stopsBetweenIssues,
  };
}

/** Issueへ着手した系列だけを、最初の記録の順に返す。 */
export function summarizeLineageIssues(records: readonly LineageRecord[]): LineageIssueStats[] {
  const byLineage = new Map<string, LineageRecord[]>();
  for (const record of [...records].sort((a, b) => a.at - b.at)) {
    if (record.lineageId === undefined) continue;
    const group = byLineage.get(record.lineageId) ?? [];
    group.push(record);
    byLineage.set(record.lineageId, group);
  }
  return [...byLineage]
    .map(([lineageId, group]) => summarizeOne(lineageId, group))
    .filter((stats) => stats.issues.length > 0);
}
