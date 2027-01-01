/** 別の会話へ送った文を残し、届くまでを見届ける。送り手の会話の側で動く。 */
import { randomUUID } from 'node:crypto';
import type { ItemOf, Peer } from '../../shared/model';
import type { ConversationStore } from '../store';

export type LetterItem = ItemOf<'letter'>;

/** 同じ相手への同じ文を、新しく送らない間。 */
export const REPEAT_MS = 10 * 60_000;
/** 届くまでを見る長さ。過ぎた物は、最後に分かった状態のまま残す。 */
const WATCH_MS = 24 * 60 * 60_000;
const NO_OWNER = '相手の会話を動かすウィンドウが無い。相手の会話を開き直すまで届かない';

export interface DispatchHost {
  readonly store: ConversationStore;
  /** この会話の項目のうち、送った文。 */
  letters(): LetterItem[];
  /** 送った文を会話に足すか、届き具合を変える。 */
  put(item: LetterItem): void;
}

export class Dispatch {
  private lastAt = 0;

  constructor(private readonly host: DispatchHost) {}

  /** 少し前に同じ相手へ送った、同じ文。 */
  repeated(to: string, text: string): LetterItem | undefined {
    const since = Date.now() - REPEAT_MS;
    return this.host
      .letters()
      .findLast((item) => item.to.id === to && item.text === text && Date.parse(item.at) > since);
  }

  send(from: Peer, to: Peer, text: string, expectReply: boolean): LetterItem {
    const { store } = this.host;
    const id = randomUUID();
    // 受け取る側は時刻の順に扱う。続けて送った文の順を保つ
    this.lastAt = Math.max(Date.now(), this.lastAt + 1);
    const at = new Date(this.lastAt).toISOString();
    const item = { id, kind: 'letter', to, text, at, delivery: 'accepted' } as const;
    // 先に残す。置いた後に残せないと、届くのに送り手に記録が無く、AIがもう一度送る
    this.host.put(item);
    try {
      store.requests.post(to.id, { kind: 'message', text, from, expectReply, id, createdAt: at });
    } catch (error) {
      this.host.put({ ...item, delivery: 'lost', reason: '依頼を書き込めなかった' });
      throw error;
    }
    store.changes.send();
    return item;
  }

  /** 相手の側に残った進み具合を映す。定期的に呼ぶ。 */
  poll(): void {
    const since = Date.now() - WATCH_MS;
    for (const item of this.host.letters()) {
      if (item.delivery === 'sent' || item.delivery === 'lost') continue;
      if (Date.parse(item.at) < since) continue;
      const { delivery, reason } = this.look(item);
      if (delivery === item.delivery && reason === item.reason) continue;
      const { id, kind, to, text, at } = item;
      const why = reason === undefined ? {} : { reason };
      this.host.put({ id, kind, to, text, at, delivery, ...why });
    }
  }

  private look({ id, to, at }: LetterItem): Pick<LetterItem, 'delivery' | 'reason'> {
    const { requests } = this.host.store;
    const now = requests.stateOrLate(to.id, id, Date.parse(at));
    const reason = 'reason' in now && now.reason !== '' ? { reason: now.reason } : {};
    switch (now.state) {
      case 'delivered':
        return { delivery: 'sent' };
      case 'lost':
      case 'refused':
        return { delivery: 'lost', ...reason };
      case 'unknown':
        return { delivery: 'unknown', ...reason };
      case 'posted':
        return { delivery: 'accepted' };
    }
    // 相手が引き継いでいれば、読ませる前の文は、引き継ぎ先が預かっている
    const keeper = this.host.store.heirOf(to.id) ?? to.id;
    if (this.host.store.ownerOf(keeper) === undefined) {
      return { delivery: 'unknown', reason: NO_OWNER };
    }
    return { delivery: now.state === 'sending' ? 'sending' : 'accepted', ...reason };
  }
}
