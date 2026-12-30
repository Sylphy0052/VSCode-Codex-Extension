/** 計画の版を残し、それへの返事をCLIへ渡す形にする。1回だけ届けるのは、courier.tsが受け持つ。 */
import { randomUUID } from 'node:crypto';
import {
  CLI_NAMES,
  RESUME_TEXT,
  type Answer,
  type ItemOf,
  type Mode,
  type PlanOutcome,
} from '../../shared/model';
import type { AgentEvent, PlanAnswer } from '../agent';
import type { Courier, Letter } from '../courier';
import { redact } from '../redact';
import type { ConversationMeta, ConversationStore } from '../store';
import { renderPlan } from './html';

type PlanItem = ItemOf<'plan'>;

/** 会話の側に頼むこと。 */
export interface PlanHost {
  readonly store: ConversationStore;
  readonly courier: Courier;
  info(): Readonly<ConversationMeta>;
  /** 古い順。 */
  plans(): PlanItem[];
  put(item: PlanItem): void;
  notice(level: 'info' | 'error', text: string): void;
  /** 要求が残っていれば答え、無ければ次の発言として送る。 */
  reply(itemId: string, answer: PlanAnswer): void;
  /** 前の版の要求には、もう答えない。 */
  forget(itemId: string): void;
  /** 承認した計画の作業が終わった。 */
  endWork(): void;
}

export class PlanDelivery {
  constructor(private readonly host: PlanHost) {}

  /** 返事を待っている計画。いちばん新しい版だけが答えられる。 */
  waiting(): PlanItem | undefined {
    const plan = this.host.plans().at(-1);
    return plan?.state === 'waiting' ? plan : undefined;
  }

  isLatest(item: PlanItem): boolean {
    return item.version === this.host.store.planVersions(this.conversationId).at(-1);
  }

  /** 届いた計画を新しい版として残す。画面へ足す項目を返す。 */
  receive(event: Extract<AgentEvent, { type: 'plan' }>): PlanItem {
    const { store } = this.host;
    const { cli, title: conversation } = this.host.info();
    const markdown = redact(event.markdown);
    const last = store.planVersions(this.conversationId).at(-1);
    const previous =
      last === undefined ? undefined : store.readPlan(this.conversationId, last)?.markdown;
    const createdAt = new Date();
    const draw = (version: number): ReturnType<typeof renderPlan> =>
      renderPlan({
        markdown,
        version,
        cliName: CLI_NAMES[cli],
        conversation,
        createdAt: createdAt.toLocaleString('ja-JP'),
        ...(previous === undefined ? {} : { previous }),
      });
    const { title, summary, changed } = draw(1);
    const itemId = randomUUID();
    const { requestId } = event;
    const version = store.savePlan(
      this.conversationId,
      { itemId, requestId, createdAt: createdAt.toISOString(), title, summary, changed, markdown },
      (n) => draw(n).html,
    );
    this.supersede();
    return {
      ...{ id: itemId, kind: 'plan', version, title, summary, changed },
      state: 'waiting',
      delivery: 'none',
    };
  }

  /** 計画のファイルを書いた後、会話へ足す前に落ちた分を合わせる。 */
  repair(): void {
    const { store } = this.host;
    const latest = store.planVersions(this.conversationId).at(-1);
    const plan = latest === undefined ? undefined : store.readPlan(this.conversationId, latest);
    if (plan === undefined) return;
    const plans = this.host.plans();
    for (const item of plans) {
      if (item.state === 'waiting' && item.version !== latest) {
        this.host.put({ ...item, state: 'superseded' });
      }
    }
    if (plans.some((item) => item.id === plan.itemId)) return;
    const { itemId: id, version, title, summary, changed } = plan;
    this.host.put({
      ...{ id, kind: 'plan', version, title, summary, changed },
      state: 'waiting',
      delivery: 'none',
    });
  }

  /**
   * これから送る発言が、承認した計画の作業の続きなら、その版。
   * 続きになるのは、直前の作業がその計画の物で、承認が届いているときだけ。
   * 計画モードの発言は、止まった後の作り直しの相談で、続きではない。
   */
  resumed(mode: Mode, isResume: boolean): number | undefined {
    const { id, planWork } = this.host.info();
    if (!isResume || mode === 'plan' || planWork === undefined) return undefined;
    const plan = this.host.plans().find(({ version }) => version === planWork);
    const isDelivered =
      plan !== undefined && this.host.store.decisions.mark(id, plan.id) === 'sent';
    return isDelivered ? planWork : undefined;
  }

  /** 終わった作業が承認した計画の物なら、どう終わったかを残す。残せなくても、会話は続ける。 */
  finish(outcome: PlanOutcome): void {
    const { id, planWork } = this.host.info();
    if (planWork === undefined) return;
    try {
      this.host.store.writePlanOutcome(id, planWork, outcome);
    } catch (error) {
      const reason = redact(error instanceof Error ? error.message : String(error));
      this.host.notice('error', `計画の結果を残せなかった: ${reason}`);
    }
    if (outcome === 'done') this.host.endWork();
  }

  /** 途中で落ちた送信を、記録から続ける。 */
  recover(): void {
    for (const item of this.host.plans()) this.recoverOne(item);
  }

  /** 記録した決定を画面へ映し、CLIへ届ける。 */
  apply(item: PlanItem): void {
    this.host.courier.deliver(this.letterOf(this.show(item, 'none')));
  }

  /** この番号の計画への返事。計画でないか、まだ決まっていなければundefined。 */
  letter(id: string): Letter | undefined {
    const item = this.host.plans().find((plan) => plan.id === id);
    return item === undefined || this.decided(item) === undefined ? undefined : this.letterOf(item);
  }

  private get conversationId(): string {
    return this.host.info().id;
  }

  private supersede(): void {
    for (const item of this.host.plans()) {
      this.host.forget(item.id);
      // 届いたか分からない返事と、確かめている途中の返事。見ていない版の作業を始めないよう、もう送らない
      if (item.delivery === 'unknown' || item.delivery === 'sending') {
        this.host.put({ ...item, delivery: 'none' });
      }
      if (item.state !== 'waiting') continue;
      this.host.put({ ...item, state: 'superseded' });
      if (this.host.store.readDecision(this.conversationId, item.id) !== undefined) {
        this.host.notice(
          'info',
          `第${item.version}版への返事は、新しい版と入れ違いになったので送っていない`,
        );
      }
    }
  }

  private recoverOne(item: PlanItem): void {
    const mark = this.host.store.decisions.mark(this.conversationId, item.id);
    if (mark === 'none') return;
    // 新しい版が届いた後に古い版への返事を送ると、見ていない版の作業が始まる
    if (mark !== 'sent' && !this.isLatest(item)) {
      if (item.delivery !== 'none') this.host.put({ ...item, delivery: 'none' });
      return;
    }
    this.host.courier.recover(this.letterOf(item));
  }

  private letterOf(item: PlanItem): Letter {
    const { store } = this.host;
    const requestId = store.readPlan(this.conversationId, item.version)?.requestId;
    return {
      id: item.id,
      box: store.decisions,
      name: '計画への返事',
      delivery: item.delivery,
      marker: markerOf(item.id),
      ...(requestId === undefined ? {} : { requestId }),
      show: (delivery) => void this.show(item, delivery),
      send: () => {
        const answer = this.decided(item);
        if (answer === undefined) return;
        this.host.reply(item.id, { ...answer, text: replyText(item, answer) });
      },
    };
  }

  /** 記録した決定を画面へ映す。 */
  private show(item: PlanItem, delivery: PlanItem['delivery']): PlanItem {
    const answer = this.decided(item);
    if (answer === undefined) return item;
    const next: PlanItem = {
      ...item,
      state: answer.approve ? 'approved' : 'revised',
      delivery,
      ...(answer.comment === '' ? {} : { comment: answer.comment }),
    };
    this.host.put(next);
    return next;
  }

  private decided(item: PlanItem): Extract<Answer, { kind: 'plan' }> | undefined {
    const answer = this.host.store.readDecision(this.conversationId, item.id)?.answer;
    return answer?.kind === 'plan' ? answer : undefined;
  }
}

/** 案内のとおりに「続けて」とだけ書いた発言か。 */
export function isResuming(text: string): boolean {
  return text.trim().replace(/[。.!！]+$/, '') === RESUME_TEXT;
}

/** CLIの記録から、この返事を探すための印。 */
export function markerOf(itemId: string): string {
  return `［返事の番号 ${itemId}］`;
}

function replyText(item: PlanItem, answer: Extract<Answer, { kind: 'plan' }>): string {
  const head = answer.approve
    ? `計画の第${item.version}版を承認する。計画のとおりに進める。`
    : `計画の第${item.version}版を差し戻す。まだ変更はせず、指摘を反映した計画を出し直す。`;
  return [head, answer.comment, markerOf(item.id)].filter((line) => line !== '').join('\n\n');
}
