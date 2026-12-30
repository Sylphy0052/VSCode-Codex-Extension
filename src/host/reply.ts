import type { Conversation } from '../core/conversation';
import { NOT_STOPPED, replyStep } from '../core/now';
import type { Undelivered } from '../core/requests';
import type { Item, ReplyStep, ReplyView } from '../shared/model';
import type { ConversationHub } from './hub';

/** ここまで進んだら、もう変わらない。 */
const SETTLED: ReadonlySet<ReplyStep> = new Set(['resumed', 'missed', 'stopped', 'silent']);

export interface ReplyStart {
  /** 送ろうとした文。届かなかったときに見せる。 */
  text: string;
  isNo: boolean;
  onChange(): void;
}

/** 「いま」から送った返事が、CLIに届いて作業が動き出すまでを見届ける。 */
export class Reply {
  view: ReplyView;
  private itemId: string | undefined;
  private hasMoved = false;
  /** 渡している最中か。その間に届いた変化は途中の物なので、渡し終えてから見る。 */
  private isSending = true;
  private stopListening: (() => void) | undefined;
  /** ここから頼んだ送り直しの、結果を待っているか。 */
  private isRedelivering = false;
  /** 送り直しを頼めなかった理由。 */
  private failure: string | undefined;

  constructor(
    hub: ConversationHub,
    private readonly conversation: Conversation,
    private readonly start: ReplyStart,
  ) {
    this.view = { step: 'sent', isNo: start.isNo, text: start.text };
    this.stopListening = hub.listen(conversation.info.id, {
      onChange: (changed) => {
        this.hasMoved ||= changed.some((item) => this.isMove(item));
        this.update();
      },
      takeUndelivered: (failure) => this.takeUndelivered(failure),
      onClose: () => {
        if (this.isSettled) return;
        const reason = '届いたか確かめられない。CLIが反応する前に、会話を閉じた';
        this.set(this.view.step === 'delivered' ? { step: 'stopped' } : { step: 'silent', reason });
      },
    });
  }

  get title(): string {
    return this.conversation.info.title;
  }
  /** もう変わらないか。 */
  get isSettled(): boolean {
    return this.stopListening === undefined;
  }

  /** 要求に答える。できなければ理由を返す。 */
  answer(itemId: string, answer: Parameters<Conversation['answer']>[1]): string | undefined {
    this.itemId = itemId;
    return this.finish(this.conversation.answer(itemId, answer));
  }

  /** 止まった会話を続ける。欄は「続けるときに伝えること」なので、何を書いても続きとして送る。できなければ理由を返す。 */
  resume(text: string): string | undefined {
    const { status, info } = this.conversation;
    // 一覧を見てから押すまでに、動き出していることがある
    if (status === 'running' || status === 'waiting') {
      return this.finish(NOT_STOPPED);
    }
    const refusal = this.conversation.send(text, info.mode, true);
    this.itemId = this.conversation.allItems.findLast(({ kind }) => kind === 'user')?.id;
    return this.finish(refusal);
  }

  /** 届いたか分からない返事を、確かめて送り直すか、届いたことにする。 */
  redeliver(shouldSend: boolean): string | undefined {
    if (this.itemId === undefined) return '送り直す相手が見つからない';
    this.failure = undefined;
    const refusal = this.conversation.redeliver(this.itemId, shouldSend);
    this.isRedelivering = refusal === undefined;
    this.update();
    return refusal;
  }

  dispose(): void {
    this.stopListening?.();
    this.stopListening = undefined;
  }

  private finish(refusal: string | undefined): string | undefined {
    this.isSending = false;
    if (refusal === undefined) this.update();
    else this.dispose();
    return refusal;
  }

  /** この返事のことなら受け取る。同じ会話へ頼んだ別のことは、ほかの画面か通知に任せる。 */
  private takeUndelivered({ id, body, reason }: Undelivered): boolean {
    // 送れなかった発言は、会話の項目に残った理由から出す
    if (body.kind === 'send') return id === this.itemId;
    const isMine = body.kind === 'redeliver' && body.itemId === this.itemId;
    if (!isMine || !this.isRedelivering) return false;
    this.isRedelivering = false;
    this.failure = reason;
    this.update();
    return true;
  }

  /** CLIから届いた、返事とは別の物か。 */
  private isMove(item: Item): boolean {
    // CLIが落ちると、動いていた道具が失敗に変わる。動き出したのではない
    if (item.kind === 'tool' && item.status === 'failed') return false;
    return item.id !== this.itemId && item.kind !== 'user' && item.kind !== 'notice';
  }

  private update(): void {
    if (this.isSending) return;
    const { hasMoved, failure } = this;
    const next = replyStep(this.conversation, this.itemId, { hasMoved, isNo: this.start.isNo });
    if (next.step !== 'unknown') this.isRedelivering = false;
    const isFailed = next.step === 'unknown' && failure !== undefined;
    this.set(isFailed ? { ...next, reason: failure } : next);
  }

  private set(next: Pick<ReplyView, 'step' | 'reason'>): void {
    if (this.isSettled) return;
    const { isNo, text } = this.start;
    const before = this.view;
    this.view = { ...next, isNo, text };
    const { step } = next;
    // 断る返事は、届けば終わり。その後の会話は、別の物として要対応に出る
    const isDone = step === 'delivered' && isNo;
    if (isDone || SETTLED.has(step)) this.dispose();
    if (before.step !== step || before.reason !== next.reason) this.start.onChange();
  }
}
