/** ほかのウィンドウから届いた依頼を、会話を動かしているウィンドウが処理する。 */
import type { ItemOf, Mode } from '../shared/model';
import type { Courier, Letter } from './courier';
import {
  ageOf,
  LATE,
  REQUEST_LIMIT_MS,
  type RequestOf,
  type RequestResult,
  type WindowRequest,
} from './requests';
import type { ConversationMeta, ConversationStore } from './store';

type UserItem = ItemOf<'user'>;

/** 受け付けた後に落ちた発言を、利用者に聞かずに送り直してよい時間。過ぎた物は、本人がもう忘れていることがある。 */
export const RESUME_LIMIT_MS = 5 * 60_000;

export interface InboxHost {
  readonly store: ConversationStore;
  readonly courier: Courier;
  info(): Readonly<ConversationMeta>;
  find(id: string): UserItem | undefined;
  /** 発言を会話に足すか、届き具合を変える。 */
  put(item: UserItem): void;
  /** 今は発言を送れない理由。送れるときはundefined。 */
  refusal(): string | undefined;
  transmit(text: string, mode: Mode): void;
  interrupt(): void;
  reveal(): void;
  redeliver(itemId: string, shouldSend: boolean): string | undefined;
}

export class Inbox {
  constructor(private readonly host: InboxHost) {}

  /** 終わっていない依頼を、古い順に処理する。会話の持ち主だけが、定期的に呼ぶ。 */
  poll(): void {
    const { store, courier } = this.host;
    for (const request of store.requests.pending(this.conversationId)) {
      // 前に送った物が届いたかを確かめてから、次を受け付ける
      if (courier.isChecking) return;
      // 送っている途中の物。CLIの反応を待つ
      if (store.requests.mark(this.conversationId, request.id) === 'sending') continue;
      if (this.accept(request)) this.run(request);
    }
  }

  /** 前の持ち主が、送っている途中で落ちた発言を続ける。 */
  recover(): void {
    const { store } = this.host;
    for (const request of store.requests.pending(this.conversationId)) {
      if (request.kind !== 'send') continue;
      if (store.requests.mark(this.conversationId, request.id) === 'sending') this.deliver(request);
    }
  }

  /** この番号の発言を、CLIへ届ける形にする。ほかのウィンドウからの発言でなければundefined。 */
  letter(id: string): Letter | undefined {
    const item = this.host.find(id);
    if (item?.delivery === undefined) return undefined;
    const request = this.host.store.requests.read(this.conversationId, id);
    return request?.kind === 'send' ? this.letterOf(item, request) : undefined;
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
    requests.setResult(this.conversationId, request.id, LATE);
    return false;
  }

  private run(request: WindowRequest): void {
    const { requests } = this.host.store;
    const refusal = this.perform(request);
    if (refusal !== undefined) {
      requests.setResult(this.conversationId, request.id, { state: 'refused', reason: refusal });
    } else if (request.kind !== 'send') requests.markSent(this.conversationId, request.id);
  }

  /** できなければ理由を返す。 */
  private perform(request: WindowRequest): string | undefined {
    switch (request.kind) {
      case 'send': {
        const refusal = this.host.refusal();
        if (refusal === undefined) this.deliver(request);
        return refusal;
      }
      case 'interrupt':
        this.host.interrupt();
        return undefined;
      case 'reveal':
        this.host.reveal();
        return undefined;
      case 'redeliver':
        return this.host.redeliver(request.itemId, request.send);
      default:
        // 新しい版のウィンドウから届いた物
        return 'このウィンドウの拡張機能が古く、頼まれた操作を知らない';
    }
  }

  private deliver(request: RequestOf<'send'>): void {
    const { id, text } = request;
    const item = this.host.find(id) ?? ({ id, kind: 'user', text } as const);
    this.host.courier.recover(this.letterOf(item, request));
  }

  private letterOf(item: UserItem, request: RequestOf<'send'>): Letter {
    const { requests } = this.host.store;
    const { id, text, mode } = request;
    const marker = requestMarker(id);
    return {
      id,
      box: requests,
      name: '別のウィンドウからの発言',
      delivery: item.delivery === 'lost' ? undefined : item.delivery,
      marker,
      canResume: ageOf(request) <= RESUME_LIMIT_MS,
      show: (delivery) => {
        this.host.put({ ...item, delivery });
        if (delivery === 'unknown') requests.setResult(this.conversationId, id, UNKNOWN);
        else requests.clearResult(this.conversationId, id);
      },
      send: () => this.host.transmit(`${text}\n\n${marker}`, mode),
    };
  }
}

/** CLIの記録から、この発言を探すための印。 */
export function requestMarker(id: string): string {
  return `［発言の番号 ${id}］`;
}

const UNKNOWN: RequestResult = {
  state: 'unknown',
  reason: 'CLIに届いたかを確かめられなかった',
};
