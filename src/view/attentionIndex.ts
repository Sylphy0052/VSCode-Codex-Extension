import * as vscode from 'vscode';
import type { WorkflowRunSnapshot } from '../orchestrator/runner';
import { pendingByKind } from '../provider/pendingByKind';
import type { PendingItem } from './pendingItem';
import type { ManagedChatSession } from './chatManagerBase';
import { oldTabKeptLabel } from './handoff';
import { needsAttention, type ReviewFeedbackRecord } from './reviewFeedbackStore';

export type AttentionTarget =
  | { kind: 'chat'; provider: 'codex' | 'claude'; threadId: string }
  | { kind: 'workflow'; runId: string; taskId: string }
  | { kind: 'review'; id: string };

export interface AttentionItem {
  readonly label: string;
  readonly detail: string;
  readonly target: AttentionTarget;
}

/** 人の操作が必要な既存状態を、所有せずにサイドバーへ投影する。 */
export function buildAttentionItems(
  chats: readonly (ManagedChatSession & {
    provider: 'codex' | 'claude';
    pending?: readonly PendingItem[] | undefined;
  })[],
  snapshots: readonly WorkflowRunSnapshot[],
  reviews: readonly ReviewFeedbackRecord[] = [],
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const chat of chats) {
    const provider = chat.provider === 'codex' ? 'Codex' : 'Claude Code';
    const first = chat.pending?.[0];
    if (first && chat.pending) {
      const groups = pendingByKind(first.session, chat.pending, (item) => item.session);
      const counts = [
        groups.questions.length && `質問 ${groups.questions.length}件`,
        groups.approvals.length && `承認待ち ${groups.approvals.length}件`,
        groups.unknown.length && `要確認 ${groups.unknown.length}件`,
      ].filter(Boolean);
      if (counts.length > 0) {
        items.push({
          label: chat.title,
          detail: [provider, ...counts].join('・'),
          target: { kind: 'chat', provider: chat.provider, threadId: chat.threadId },
        });
      }
    } else if (chat.pending === undefined && chat.activity === 'approvalPending') {
      items.push({
        label: chat.title,
        detail: `${provider}・承認待ち`,
        target: { kind: 'chat', provider: chat.provider, threadId: chat.threadId },
      });
    }
    // 引き継いだのに閉じられなかった旧タブ（Issue #1165）。これまではOutputへ1行出るだけで、
    // タブが増えていく側の人からは理由が見えなかった
    if (chat.handoffKept !== undefined) {
      items.push({
        label: chat.title,
        detail: `${provider}・${oldTabKeptLabel(chat.handoffKept)}`,
        target: { kind: 'chat', provider: chat.provider, threadId: chat.threadId },
      });
    }
  }
  for (const snapshot of snapshots) {
    for (const task of snapshot.tasks) {
      if (task.state === 'waitingApproval') {
        items.push({
          label: task.id,
          detail: `${snapshot.name}・承認待ち`,
          target: { kind: 'workflow', runId: snapshot.runId, taskId: task.id },
        });
      }
    }
  }
  // ローカルレビュー指摘（Issue #1381）は失敗と古いものだけ。下書きと送信済みは出さない
  for (const review of reviews.filter(needsAttention)) {
    items.push({
      // まとめて送った指摘（Issue #2407）は範囲が複数あるので代表のファイル表示だけにする
      label: review.batchId !== undefined ? review.file : `${review.file}:${review.startLine}`,
      detail:
        review.batchId !== undefined
          ? 'レビュー指摘のまとまり・送信中に終了'
          : `レビュー指摘・${review.state === 'stale' ? '古い' : '送信失敗'}`,
      target: { kind: 'review', id: review.id },
    });
  }
  return items.sort((a, b) => attentionSortKey(a).localeCompare(attentionSortKey(b), 'en'));
}

/**
 * 要対応の一覧に付けるバッジ（Issue #734 / #1165）。0件のときは付けない。
 *
 * 承認待ち専用の`approvalPendingBadge`とは別に持つ。この一覧は承認待ちに加えて
 * 引き継ぎ元の残存も数えるため、「承認待ち N件」と名乗ると中身と合わない。
 */
export function attentionBadge(count: number): { value: number; tooltip: string } | undefined {
  if (count <= 0) {
    return undefined;
  }
  return { value: count, tooltip: `要対応 ${count}件` };
}

/**
 * 状態に発生時刻が無いため、一覧の順序は発生源とその安定識別子だけで決める。
 *
 * 1つの会話が承認待ちと引き継ぎ元の残存を同時に抱えることがある（Issue #1165）ため、
 * 識別子だけでは同順になる。`detail` を末尾へ足して順序を決めきる。
 */
function attentionSortKey(item: AttentionItem): string {
  if (item.target.kind === 'chat') {
    return `chat:${item.target.provider}:${item.target.threadId}:${item.detail}`;
  }
  if (item.target.kind === 'review') {
    return `review:${item.target.id}`;
  }
  return `workflow:${item.target.runId}:${item.target.taskId}`;
}

export class AttentionIndexProvider
  implements vscode.TreeDataProvider<AttentionItem>, vscode.Disposable
{
  private readonly changed = new vscode.EventEmitter<AttentionItem | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly read: () => readonly AttentionItem[]) {}

  refresh(): void {
    this.changed.fire(undefined);
  }

  getTreeItem(item: AttentionItem): vscode.TreeItem {
    const treeItem = new vscode.TreeItem(item.label, vscode.TreeItemCollapsibleState.None);
    treeItem.description = item.detail;
    treeItem.tooltip = `${item.label}\n${item.detail}`;
    treeItem.iconPath = new vscode.ThemeIcon('bell-dot');
    treeItem.contextValue = 'agentAttention';
    treeItem.command = { command: 'agent.attention.open', title: '開く', arguments: [item.target] };
    return treeItem;
  }

  getChildren(): AttentionItem[] {
    return [...this.read()];
  }

  dispose(): void {
    this.changed.dispose();
  }
}
