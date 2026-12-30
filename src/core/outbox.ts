/** ほかのウィンドウが動かしている会話へ頼み、届いたかを見届ける。 */
import { randomUUID } from 'node:crypto';
import type { RequestBody, Undelivered } from './requests';
import type { ConversationStore } from './store';

/** 続けて頼まれたら1つにまとめる物。ほかは、同じ中身でも1つずつ頼む。 */
const MERGED = new Set<RequestBody['kind']>(['interrupt', 'reveal', 'redeliver']);

/** 頼んだことができなかったときの言い方。 */
const UNDONE: Record<RequestBody['kind'], string> = {
  send: '別のウィンドウへ送れなかった',
  tell: '別のウィンドウへ送れなかった',
  queue: '待ち行列を変えられなかった',
  choose: 'モデルと深さを変えられなかった',
  interrupt: '中断できなかった',
  halt: 'CLIを止められなかった',
  reveal: '動かしているウィンドウを前に出せなかった',
  redeliver: '送り直せなかった',
  message: '別の会話へ送れなかった',
  ask: '別の会話へ質問できなかった',
};

export interface OutboxHost {
  readonly store: ConversationStore;
  conversationId(): string;
  /** summary: 何ができなかったかと、その理由。 */
  onFail(failure: Undelivered, summary: string): void;
}
interface Waiting {
  body: RequestBody;
  postedAt: number;
  /** 伏せる前の文。届かなかったときに、書いた人へ戻す。 */
  draft: string | undefined;
  onSettled: Settled | undefined;
}
/** 結果が分かったら1回呼ぶ。reason: できなかったか、できたか分からない理由。 */
export type Settled = (reason: string | undefined) => void;

export class Outbox {
  private readonly waiting = new Map<string, Waiting>();
  /** 最後に頼んだ時刻。 */
  private lastAt = 0;

  constructor(private readonly host: OutboxHost) {}

  /** 結果を待っている依頼があるか。 */
  get isWaiting(): boolean {
    return this.waiting.size > 0;
  }

  /** 頼んで、その番号を返す。 */
  post(body: RequestBody, draft?: string, onSettled?: Settled): string {
    const { store } = this.host;
    // 続けて押された中断などは、先の1つにまとめる
    const same = [...this.waiting].find(
      ([, { body: other }]) =>
        MERGED.has(body.kind) && JSON.stringify(other) === JSON.stringify(body),
    );
    if (same !== undefined) return same[0];
    const id = randomUUID();
    // 受け取る側は時刻の順に扱う。同じ時刻だと、選び直した権限より先に発言が届くことがある
    this.lastAt = Math.max(Date.now(), this.lastAt + 1);
    const createdAt = new Date(this.lastAt).toISOString();
    store.requests.post(this.host.conversationId(), { ...body, id, createdAt });
    this.waiting.set(id, { body, postedAt: Date.now(), draft, onSettled });
    store.changes.send();
    return id;
  }

  /** 結果を見る。受け付けられないまま時間が過ぎた物は取り消す。定期的に呼ぶ。 */
  poll(): void {
    for (const [id, { body, postedAt, draft, onSettled }] of this.waiting) {
      const state = this.host.store.requests.stateOrLate(this.host.conversationId(), id, postedAt);
      if (state.state === 'delivered' || state.state === 'unknown') {
        this.waiting.delete(id);
        onSettled?.(state.state === 'unknown' ? state.reason : undefined);
      }
      if (state.state !== 'lost' && state.state !== 'refused') continue;
      this.waiting.delete(id);
      const { reason } = state;
      const failure = { id, body, reason, ...(draft === undefined ? {} : { draft }) };
      this.host.onFail(failure, `${UNDONE[body.kind]}: ${reason}`);
      onSettled?.(reason);
    }
  }
}
