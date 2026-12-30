/** 会話を動かしているのがどのウィンドウか。ほかが動かしている間は記録を追い、いなくなれば引き取る。 */
import type { Item, QueueView } from '../shared/model';
import { OWNER_STALE_MS } from './marks';
import type { ConversationRecord } from './record';
import type { ConversationStore } from './store';
import type { Talk } from './talk';

export const OTHER_OWNER = '別のウィンドウがこの会話を動かしている';

/** 会話の側に頼むこと。 */
export interface OwnerHost {
  readonly store: ConversationStore;
  /** このウィンドウの印。 */
  readonly owner: string;
  readonly record: ConversationRecord;
  readonly talk: Talk;
  queue(): QueueView | undefined;
  /** 待ち行列を、記録から読み直す。 */
  reloadQueue(): void;
  /** ほかのウィンドウに引き取られた。動かしている物を手放す。 */
  onLost(): void;
  /** 引き取った。lostAt: 前に動かしていたウィンドウが落ちた時刻。 */
  onTaken(lostAt: string | undefined): void;
  onChange(changed: Item[]): void;
}

export class Owner {
  /** 別のウィンドウが動かしているか。その間は、記録を読むだけにする。 */
  private isRemoteNow = false;
  /** 持ち主だと最後に確かめた時刻。 */
  private heldAt = Date.now();

  constructor(private readonly host: OwnerHost) {}

  get isRemote(): boolean {
    return this.isRemoteNow;
  }

  /** 残してある会話を開いた。動かすウィンドウが無ければ引き取る。 */
  open(): void {
    const lostAt = this.lostAt();
    if (this.claim()) this.host.onTaken(lostAt);
    else {
      this.isRemoteNow = true;
      this.readRecord();
    }
  }

  /** 動かしているのがこのウィンドウか。ほかが引き取っていれば手放す。CLIへ送る前に必ず確かめる。 */
  hold(): boolean {
    if (this.isRemoteNow) return false;
    if (this.host.store.touchOwner(this.conversationId, this.host.owner)) {
      this.heldAt = Date.now();
      return true;
    }
    // 長く止まっている間に引き取られた。記録は新しい持ち主の物なので、ここからは書かない
    this.isRemoteNow = true;
    this.host.onLost();
    this.readRecord();
    this.host.onChange([]);
    return false;
  }
  /** 続けて届く出来事のたびに呼ぶ。長く確かめていないときだけ、ほかが引き取っていないかを確かめる。 */
  holdIfStale(): boolean {
    return Date.now() - this.heldAt <= OWNER_STALE_MS || this.hold();
  }

  /** 動かしているウィンドウが残した変化を映す。いなくなっていれば引き取る。定期的に呼ぶ。 */
  follow(): void {
    const { store, record, talk } = this.host;
    const seen = (): string => JSON.stringify([record.info, this.host.queue()]);
    const before = seen();
    this.readRecord();
    const changed = store
      .readItems(this.conversationId)
      .filter((item) => JSON.stringify(item) !== JSON.stringify(talk.get(item.id)));
    talk.load(changed);
    const lostAt = this.lostAt();
    if (this.claim()) {
      this.isRemoteNow = false;
      record.resetStatus();
      this.host.onTaken(lostAt);
      this.host.onChange(talk.all);
    } else if (changed.length > 0 || seen() !== before) {
      this.host.onChange(changed);
    }
  }

  /** このウィンドウで動かすのをやめる。 */
  release(): void {
    if (this.isRemoteNow) return;
    const { store, owner, record } = this.host;
    // 固まっている間に引き取られていたら、線は新しい持ち主の物なので触らない
    if (store.touchOwner(this.conversationId, owner)) record.cutFlow(new Date().toISOString());
    store.releaseOwner(this.conversationId, owner);
  }

  private get conversationId(): string {
    return this.host.record.info.id;
  }

  /** 引き取ると印が替わるので、その前に見ておく。 */
  private lostAt(): string | undefined {
    return this.host.store.abandonedAt(this.conversationId);
  }
  private claim(): boolean {
    return this.host.store.claimOwner(this.conversationId, this.host.owner);
  }

  /** 動かしているウィンドウが残した状態に合わせる。 */
  private readRecord(): void {
    this.host.record.reread();
    this.host.reloadQueue();
  }
}
