/** 残してある計画の一覧。決定と、その後の結果を付ける。 */
import { basename } from 'node:path';
import type { PlanResult, PlanRow, PlanState } from '../../shared/model';
import type { Overview, SeenConversation } from '../overview';
import type { ConversationStore, StoredPlan } from '../store';

type PlanHead = Pick<StoredPlan, 'itemId' | 'title' | 'summary' | 'createdAt'>;

export class PlanHistory {
  /** 残した計画は書き換わらないので、本文の入ったファイルは1回だけ読む。 */
  private readonly heads = new Map<string, PlanHead>();

  constructor(private readonly store: ConversationStore) {}

  /** 新しい順。1つの会話の記録が壊れていても、ほかの計画は返す。 */
  list(overview: Overview): { rows: PlanRow[]; unreadable: number } {
    let unreadable = overview.unreadable.length;
    const rows = overview.conversations.flatMap((conversation) => {
      try {
        return this.rowsOf(conversation);
      } catch {
        unreadable += 1;
        return [];
      }
    });
    return { rows: rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt)), unreadable };
  }

  private rowsOf(conversation: SeenConversation): PlanRow[] {
    const { id, title, cwd, cli } = conversation;
    const versions = this.store.planVersions(id);
    return versions.flatMap((version) => {
      const plan = this.headOf(id, version);
      if (plan === undefined) return [];
      const isLatest = version === versions.at(-1);
      const decision = this.store.readDecision(id, plan.itemId);
      const approved = decision?.answer.kind === 'plan' ? decision.answer.approve : undefined;
      const state = stateOf(approved, isLatest);
      return [
        {
          conversationId: id,
          version,
          title: plan.title,
          summary: plan.summary,
          conversation: title,
          folder: basename(cwd),
          cli,
          createdAt: plan.createdAt,
          state,
          ...(decision === undefined ? {} : { decidedAt: decision.decidedAt }),
          ...(state === 'approved' ? { result: this.resultOf(conversation, plan, version) } : {}),
        },
      ];
    });
  }

  private headOf(id: string, version: number): PlanHead | undefined {
    const key = `${id}:${version}`;
    const known = this.heads.get(key);
    if (known !== undefined) return known;
    const plan = this.store.readPlan(id, version);
    if (plan === undefined) return undefined;
    const { itemId, title, summary, createdAt } = plan;
    const head = { itemId, title, summary, createdAt };
    this.heads.set(key, head);
    return head;
  }

  private resultOf(
    { id, status, planWork }: SeenConversation,
    { itemId }: PlanHead,
    version: number,
  ): PlanResult {
    const mark = this.store.decisions.mark(id, itemId);
    if (mark !== 'sent') return mark === 'sending' ? 'unsure' : 'unsent';
    // 会話の今の状態は、この計画の作業をしている間だけ、計画のものとして読める
    if (planWork === version) {
      if (status === 'running' || status === 'waiting') return 'running';
      if (status === 'failed') return 'stopped';
    }
    try {
      return this.store.readPlanOutcome(id, version) ?? 'unknown';
    } catch {
      return 'unreadable';
    }
  }
}

function stateOf(approved: boolean | undefined, isLatest: boolean): PlanState {
  if (approved !== undefined) return approved ? 'approved' : 'revised';
  return isLatest ? 'waiting' : 'superseded';
}
