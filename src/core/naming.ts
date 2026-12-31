/** 会話の題。初めの発言の1行目を付け、最初の応答の後に短い題へ替える。 */
import { randomUUID } from 'node:crypto';
import type { Item, ItemOf } from '../shared/model';
import type { AgentSession } from './agent';
import { NEW_TITLE, type ConversationRecord } from './record';
import type { Talk } from './talk';
import { askTitle, firstTitle } from './title';

/** 会話の側に頼むこと。 */
export interface NamingHost {
  readonly record: ConversationRecord;
  readonly talk: Talk;
  session(): AgentSession | undefined;
  /** 題を自動で付けるか。 */
  canRename(): boolean;
  /** 動かしているのがこのウィンドウか。 */
  holdOwner(): boolean;
}

const isFromUser = (item: Item): item is ItemOf<'user'> =>
  item.kind === 'user' && item.from === undefined && item.isOpening !== true;

export class Naming {
  constructor(private readonly host: NamingHost) {}

  /** 初めの発言なら、会話の題にする。会話に足す前に呼ぶ。別の会話から届いた文は、題にしない。 */
  onUser(item: ItemOf<'user'>): void {
    const { record, talk } = this.host;
    const others = talk.all.filter(({ id }) => id !== item.id);
    const isFirst =
      others.length === 0 || (record.info.title === NEW_TITLE && !others.some(isFromUser));
    if (isFromUser(item) && isFirst) {
      record.update({ title: firstTitle(item.text), isFirstTitle: true });
    }
  }

  start(): void {
    this.rename().catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      // 記録に書けないので、画面にだけ出す
      const text = `会話の題を替えられなかった: ${reason}`;
      this.host.talk.showOnly({ id: randomUUID(), kind: 'notice', level: 'error', text });
    });
  }

  /** 最初の応答の後に1回だけ、短い題に替える。失敗したら、依頼の1行目のままにする。 */
  private async rename(): Promise<void> {
    const { record, talk } = this.host;
    const session = this.host.session();
    const request = talk.all.find(isFromUser)?.text;
    const canRename = record.info.isFirstTitle === true && this.host.canRename();
    if (!canRename || request === undefined || session?.title === undefined) return;
    record.update({ isFirstTitle: undefined });
    const title = await askTitle((source) => session.title?.(source), request);
    if (title !== undefined && this.host.holdOwner()) record.update({ title });
  }
}
