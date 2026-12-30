/** 計画の版を残し、それへの返事を1回だけ届ける。届いたか分からない返事は、利用者に聞く。 */
import { randomUUID } from 'node:crypto';
import { CLI_NAMES, type Answer, type ItemOf } from '../../shared/model';
import type { AgentEvent, AgentProvider, PlanAnswer } from '../agent';
import { redact } from '../redact';
import type { ConversationMeta, ConversationStore } from '../store';
import { renderPlan } from './html';

type PlanItem = ItemOf<'plan'>;

/** 会話の側に頼むこと。 */
export interface PlanHost {
  readonly store: ConversationStore;
  readonly provider: AgentProvider | undefined;
  info(): Readonly<ConversationMeta>;
  /** 古い順。 */
  plans(): PlanItem[];
  put(item: PlanItem): void;
  notice(level: 'info' | 'error', text: string): void;
  /** 動かしているのがこのウィンドウか。送る前に必ず確かめる。 */
  holdOwner(): boolean;
  /** 要求が残っていれば答え、無ければ次の発言として送る。 */
  reply(itemId: string, answer: PlanAnswer): void;
  /** 前の版の要求には、もう答えない。 */
  forget(itemId: string): void;
}

export class PlanDelivery {
  /** 送ったが、CLIの反応をまだ見ていない返事。 */
  private unconfirmed: string | undefined;
  /** 前の返事が届いたかを、CLIの記録で確かめている途中か。 */
  private isVerifying = false;
  /** 閉じるか、ほかのウィンドウへ渡すたびに変える。その前に始めた確認の結果で送らないため。 */
  private life = 0;

  constructor(private readonly host: PlanHost) {}

  get isChecking(): boolean {
    return this.isVerifying;
  }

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

  /** 途中で落ちた送信を、記録から続ける。 */
  recover(): void {
    for (const item of this.host.plans()) this.recoverOne(item);
  }

  /** 記録した決定を画面へ映し、CLIへ届ける。 */
  apply(item: PlanItem): void {
    this.deliver(this.show(item, 'none'), 1);
  }

  /** 届いたか確かめられなかった返事を、利用者の判断で送り直すか、届いた物として扱う。 */
  redeliver(item: PlanItem, shouldSend: boolean): void {
    if (item.delivery !== 'unknown' || !this.host.holdOwner()) return;
    if (shouldSend) this.verify(this.show(item, 'sending'), true);
    else this.confirm(item);
  }

  /** CLIが反応した。直前に送った返事は届いている。 */
  onReply(): void {
    const item = this.takeUnconfirmed();
    if (item !== undefined) this.confirm(item);
  }

  /** 送った返事への反応を見る前に、CLIが止まった。 */
  lose(): void {
    const item = this.takeUnconfirmed();
    if (item !== undefined) this.host.put({ ...item, delivery: 'unknown' });
  }

  /** 始めてある確認の結果では、もう送らない。 */
  stopChecking(): void {
    this.life += 1;
    this.isVerifying = false;
  }

  /** ほかのウィンドウが引き取った。記録は新しい持ち主の物なので、結果を書かない。 */
  abandon(): void {
    this.stopChecking();
    this.unconfirmed = undefined;
  }

  private get conversationId(): string {
    return this.host.info().id;
  }

  private takeUnconfirmed(): PlanItem | undefined {
    const id = this.unconfirmed;
    this.unconfirmed = undefined;
    return id === undefined ? undefined : this.host.plans().find((item) => item.id === id);
  }

  private supersede(): void {
    for (const item of this.host.plans()) {
      this.host.forget(item.id);
      if (item.delivery === 'unknown') this.host.put({ ...item, delivery: 'none' });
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
    const mark = this.host.store.deliveryMark(this.conversationId, item.id);
    // 新しい版が届いた後に古い版への返事を送ると、見ていない版の作業が始まる
    if (mark !== 'sent' && !this.isLatest(item)) {
      if (item.delivery !== 'none') this.host.put({ ...item, delivery: 'none' });
      return;
    }
    if (mark === 'decided') this.apply(item);
    else if (mark === 'sent' && item.delivery !== 'sent') this.show(item, 'sent');
    else if (mark === 'sending') this.verify(this.show(item, 'sending'), false);
  }

  /** CLIの記録を見て、届いていなければ送り直す。 */
  private verify(item: PlanItem, shouldSendUnknown: boolean): void {
    const { store, provider } = this.host;
    const { cwd, sessionRef: ref } = this.host.info();
    const requestId = store.readPlan(this.conversationId, item.version)?.requestId;
    const check =
      provider === undefined || ref === undefined || requestId === undefined
        ? Promise.resolve('unknown' as const)
        : provider
            .wasDelivered({ cwd, ref, marker: markerOf(item.id), requestId })
            .catch(() => 'unknown' as const);
    this.isVerifying = true;
    const { life } = this;
    check
      .then((result) => {
        if (life !== this.life) return;
        this.isVerifying = false;
        const current = this.host.plans().find(({ id }) => id === item.id);
        if (current?.delivery !== 'sending' || !this.host.holdOwner()) return;
        if (result === 'delivered') {
          this.confirm(current);
          this.host.notice('info', '計画への返事は届いている。続けるときは「続けて」と送る');
        } else if (result === 'missing' || shouldSendUnknown) {
          this.deliver(current, store.sendingAttempts(this.conversationId, item.id) + 1);
        } else this.host.put({ ...current, delivery: 'unknown' });
      })
      .catch((error: unknown) => this.host.notice('error', `返事を送り直せない: ${String(error)}`));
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

  private deliver(item: PlanItem, attempt: number): void {
    const answer = this.decided(item);
    if (answer === undefined || !this.isLatest(item)) return;
    if (!this.host.store.claimSending(this.conversationId, item.id, attempt)) return;
    this.host.put({ ...item, delivery: 'sending' });
    this.unconfirmed = item.id;
    this.host.reply(item.id, { ...answer, text: replyText(item, answer) });
  }

  private confirm(item: PlanItem): void {
    this.host.store.markSent(this.conversationId, item.id);
    this.host.put({ ...item, delivery: 'sent' });
  }

  private decided(item: PlanItem): Extract<Answer, { kind: 'plan' }> | undefined {
    const answer = this.host.store.readDecision(this.conversationId, item.id)?.answer;
    return answer?.kind === 'plan' ? answer : undefined;
  }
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
