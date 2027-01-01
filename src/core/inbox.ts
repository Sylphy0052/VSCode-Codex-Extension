/** ほかのウィンドウから届いた依頼を、会話を動かしているウィンドウが処理する。 */
import type { Choice, HoldReason, ItemOf, Mode, Peer, QueueOp } from '../shared/model';
import type { Courier, Letter } from './courier';
import { isResuming } from './plan/delivery';
import { markerFor, withMarker } from './speech';
import {
  ageOf,
  LATE,
  REQUEST_LIMIT_MS,
  type RequestOf,
  type RequestResult,
  type WindowRequest,
} from './requests';
import type { Direct, Incoming } from './queue';
import { toAnswer } from './peers/words';
import { redact } from './redact';
import type { ConversationMeta, ConversationStore } from './store';

type UserItem = ItemOf<'user'>;
/** 会話に入る文を持つ依頼。 */
type Message = RequestOf<'send' | 'tell'>;

/** 受け付けた後に落ちた発言を、利用者に聞かずに送り直してよい時間。過ぎた物は、本人がもう忘れていることがある。 */
export const RESUME_LIMIT_MS = 5 * 60_000;

export interface InboxHost {
  readonly store: ConversationStore;
  readonly courier: Courier;
  info(): Readonly<ConversationMeta>;
  find(id: string): UserItem | undefined;
  /** 発言を会話に足すか、届き具合を変える。 */
  put(item: UserItem): void;
  /** 発言を受け付けられない理由。受け付けられるときはundefined。 */
  refusal(): string | undefined;
  /** 今すぐは発言を送れない理由。待てば送れる。 */
  busyReason(): string | undefined;
  /** この番号の物を待ち行列で預かっているか、そこから送ったか。 */
  isQueued(id: string): boolean;
  /** 今すぐは送れず、待ち行列に入れる物か。 */
  mustQueue(): boolean;
  /** 待ち行列に入れる。同じ番号の物は、2度は入れない。 */
  enqueue(id: string, text: string, mode: Mode): void;
  /** 送れなかった発言を、待ち行列の先頭に入れる。held: 続けて送らずに止める理由。 */
  takeBack(direct: Direct, held?: HoldReason): void;
  /** 応答の途中へ伝える。できなければ理由を返す。 */
  tell(id: string, text: string, mode: Mode): string | undefined;
  /** 別の会話から届いた文を待ち行列に入れる。できなければ理由を返す。 */
  receive(letter: Incoming): string | undefined;
  /** 会話の流れに混ぜずに質問する。答えられなければ投げる。 */
  ask(id: string, question: string, from: Peer): Promise<string>;
  /** 待ち行列を操作する。できなければ理由を返す。 */
  editQueue(op: QueueOp): string | undefined;
  /** 権限と、選んでいればモデルと深さを変える。 */
  choose(mode: Mode, choice: Choice | undefined): void;
  /** isResume: 止まった作業の続きか。 */
  transmit(text: string, mode: Mode, isResume: boolean): void;
  interrupt(): void;
  halt(): void;
  reveal(): void;
  redeliver(itemId: string, shouldSend: boolean): string | undefined;
}

export class Inbox {
  /** 今答えている質問。 */
  private readonly asking = new Set<string>();
  /** 答えたが、記録に書けなかった質問。 */
  private readonly unwritten = new Set<string>();

  constructor(private readonly host: InboxHost) {}

  /** 質問に答えている途中か。 */
  get isAnswering(): boolean {
    return this.asking.size > 0;
  }

  /** ほかのウィンドウからの依頼が、まだ処理されずに残っているか。会話の流れに残らない質問は数えない。 */
  get hasPending(): boolean {
    const pending = this.host.store.requests.pending(this.conversationId);
    return pending.some(({ kind }) => kind !== 'ask');
  }

  /** 届いているが、まだ読んでいない、利用者の発言の数。待ち行列に入れた物は、もう読んだ物になる。 */
  get countOfUser(): number {
    return this.host.store.requests.pending(this.conversationId).filter(isMessage).length;
  }

  /** 終わっていない依頼を、古い順に処理する。会話の持ち主だけが、定期的に呼ぶ。 */
  poll(): void {
    const { store, courier } = this.host;
    for (const request of store.requests.pending(this.conversationId)) {
      if (request.kind === 'ask') {
        const isTaken = this.asking.has(request.id) || this.unwritten.has(request.id);
        if (!isTaken && this.accept(request)) this.respond(request);
        continue;
      }
      // 前に送った物が届いたかを確かめてから、次を受け付ける
      if (courier.isChecking) return;
      if (courier.isWaitingFor(request.id)) continue;
      const mark = store.requests.mark(this.conversationId, request.id);
      // 送り始めた後に、記録の書き込みなどで失敗した物。届いたかを確かめ直す
      if (mark === 'sending' && isMessage(request)) this.deliver(request);
      else if (this.accept(request)) this.run(request);
    }
  }

  /** 前の持ち主が落ちた後、送りかけの発言を続け、会話に残った届き具合を依頼の結果に合わせる。 */
  recover(): void {
    const { store } = this.host;
    for (const request of store.requests.all(this.conversationId)) {
      if (!isMessage(request)) continue;
      const now = store.requests.state(this.conversationId, request.id);
      const item = this.host.find(request.id);
      if (now.state === 'sending') this.deliver(request);
      else if (now.state === 'delivered' && item !== undefined && !isDone(item)) {
        this.host.put({ ...item, delivery: 'sent' });
      } else if ((now.state === 'lost' || now.state === 'refused') && item?.delivery !== 'lost') {
        this.fail(request, now);
      }
    }
  }

  /** この番号の発言を、CLIへ届ける形にする。ほかのウィンドウからの発言でなければundefined。 */
  letter(id: string): Letter | undefined {
    const item = this.host.find(id);
    if (item?.delivery === undefined || !isSendable(item.delivery)) return undefined;
    const request = this.host.store.requests.read(this.conversationId, id);
    return request !== undefined && isMessage(request) ? this.letterOf(item, request) : undefined;
  }

  private get conversationId(): string {
    return this.host.info().id;
  }

  /** 受け付けたか。前の持ち主が受け付けて、送る前に落ちた物も受け付けたとみなす。 */
  private accept(request: WindowRequest): boolean {
    const { requests } = this.host.store;
    if (requests.takenBy(this.conversationId, request.id) === 'owner') return true;
    const isLate = ageOf(request) > REQUEST_LIMIT_MS;
    // 送り手が先に取り消した物は、結果を書く前に送り手が落ちていることがある
    if (!isLate && requests.take(this.conversationId, request.id, 'owner')) return true;
    if (isLate) requests.take(this.conversationId, request.id, 'sender');
    this.fail(request, LATE);
    return false;
  }

  private run(request: WindowRequest): void {
    const { requests } = this.host.store;
    const refusal = this.perform(request);
    if (refusal !== undefined) this.fail(request, { state: 'refused', reason: refusal });
    // 発言は、待ち行列に入れたか、CLIが反応したときに印を付ける。別の会話から届いた文は、待ち行列が進み具合を書く
    else if (!isMessage(request) && request.kind !== 'message')
      requests.markSent(this.conversationId, request.id);
  }

  /** 質問に答える。答えは、会話の項目には残さない。 */
  private respond({ id, question, from }: RequestOf<'ask'>): void {
    const { requests } = this.host.store;
    const { conversationId } = this;
    this.asking.add(id);
    this.host
      .ask(id, question, from)
      .then(toAnswer)
      .then(
        (answer) => requests.answer(conversationId, id, answer),
        (error: unknown) => {
          const reason = redact(error instanceof Error ? error.message : String(error));
          requests.setResult(conversationId, id, { state: 'refused', reason });
        },
      )
      .then(
        () => this.asking.delete(id),
        () => {
          // 記録に書けない。番号を残して、同じ質問で利用枠を使い続けないようにする
          this.unwritten.add(id);
          this.asking.delete(id);
        },
      );
  }

  /** 送り手のウィンドウがもう無くても分かるように、届かなかった発言を会話に残す。 */
  private fail(request: WindowRequest, result: RequestResult): void {
    const { id } = request;
    if (isMessage(request)) {
      const { text } = request;
      this.host.put({ id, kind: 'user', text, delivery: 'lost', reason: result.reason });
    }
    this.host.store.requests.setResult(this.conversationId, id, result);
  }

  /** できなければ理由を返す。 */
  private perform(request: WindowRequest): string | undefined {
    switch (request.kind) {
      case 'send': {
        const refusal = this.host.refusal();
        if (refusal !== undefined) return refusal;
        // 止まった作業を続ける頼み。もう動いているので、後で送っても意味が無い
        const busy = request.isResume === true ? this.host.busyReason() : undefined;
        if (busy === undefined) this.give(request);
        return busy;
      }
      case 'tell': {
        // 頼んだ後に応答が終わっていれば、ふつうの発言として送る
        if (this.host.busyReason() === undefined) {
          const reason = this.host.refusal();
          const how = this.host.info().ended?.how;
          if (reason !== undefined) return reason;
          // 中断か失敗で終わっていれば、利用者が続けるまで送らない
          if (how === 'interrupted' || how === 'failed') this.takeBack(request, how);
          else this.give(request);
          return undefined;
        }
        const refusal = this.host.tell(queuedId(request), request.text, request.mode);
        if (refusal === undefined) this.absorb(request);
        return refusal;
      }
      case 'queue':
        return this.host.editQueue(request.op);
      case 'choose':
        this.host.choose(request.mode, request.choice);
        return undefined;
      case 'interrupt':
        this.host.interrupt();
        return undefined;
      case 'halt':
        this.host.halt();
        return undefined;
      case 'reveal':
        this.host.reveal();
        return undefined;
      case 'redeliver':
        return this.host.redeliver(request.itemId, request.send);
      case 'message': {
        const { id: requestId, text, from, expectReply } = request;
        return this.host.receive({ requestId, text, from, expectReply });
      }
      default:
        // 新しい版のウィンドウから届いた物
        return 'このウィンドウの拡張機能が古く、頼まれた操作を知らない';
    }
  }

  /** 別の番号で預かった。頼んだウィンドウの画面に「送信中」のまま残さない。 */
  private absorb({ id, text }: Message): void {
    this.host.put({ id, kind: 'user', text, delivery: 'queued' });
    this.host.store.requests.markSent(this.conversationId, id);
  }

  private takeBack(request: Message, held?: HoldReason): void {
    const { id, text, mode, createdAt } = request;
    this.host.takeBack({ id, entryId: queuedId(request), text, mode, createdAt }, held);
    this.host.store.requests.markSent(this.conversationId, id);
  }

  /** 今送るか、待ち行列に入れる。 */
  private give(request: Message): void {
    if (this.host.isQueued(queuedId(request)) || this.host.mustQueue()) {
      this.host.enqueue(queuedId(request), request.text, request.mode);
      this.absorb(request);
    } else this.deliver(request);
  }

  private deliver(request: Message): void {
    const { id, text } = request;
    // 待ち行列に入れた直後に落ちた
    if (this.host.isQueued(queuedId(request))) {
      this.absorb(request);
      return;
    }
    const item = this.host.find(id) ?? ({ id, kind: 'user', text } as const);
    this.host.courier.recover(this.letterOf(item, request));
  }

  private letterOf(item: UserItem, request: Message): Letter {
    const { requests } = this.host.store;
    const { id, text, mode } = request;
    const asked = request.kind === 'send' ? request.isResume : undefined;
    return {
      id,
      box: requests,
      name: '別のウィンドウからの発言',
      delivery: isSendable(item.delivery) ? item.delivery : undefined,
      marker: markerFor(text, id),
      ...(ageOf(request) <= RESUME_LIMIT_MS ? {} : { giveUp: () => this.fail(request, STALE) }),
      takeBack: () => this.takeBack(request),
      show: (delivery) => {
        this.host.put({ ...item, delivery });
        if (delivery === 'unknown') requests.setResult(this.conversationId, id, UNKNOWN);
        else requests.clearResult(this.conversationId, id);
      },
      send: () => this.host.transmit(withMarker(text, id), mode, asked ?? isResuming(text)),
    };
  }
}

function isMessage(request: WindowRequest): request is Message {
  return request.kind === 'send' || request.kind === 'tell';
}

type Told = Exclude<UserItem['delivery'], 'lost' | 'queued'>;
/** 届き具合を、まだ見届ける物か。届かなかった物と、待ち行列に移した物は除く。 */
function isSendable(delivery: UserItem['delivery']): delivery is Told {
  return delivery !== 'lost' && delivery !== 'queued';
}
function isDone({ delivery }: UserItem): boolean {
  return delivery === 'sent' || delivery === 'queued';
}

/** 待ち行列に入れるときの番号。依頼から決めるので、途中で落ちてやり直しても2度は入らない。 */
function queuedId({ id }: WindowRequest): string {
  return `q-${id}`;
}

const STALE: RequestResult = {
  state: 'lost',
  reason: '送る前にウィンドウが落ち、時間がたったので、送り直していない',
};
const UNKNOWN: RequestResult = {
  state: 'unknown',
  reason: 'CLIに届いたかを確かめられなかった',
};
