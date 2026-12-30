/**
 * 1回だけ届ける物の印。計画などへの返事（decisions）と、ほかのウィンドウからの依頼（requests）で同じ形を使う。
 *
 * <番号>.json        届ける中身。初めの1つだけが残る
 * <番号>.sending-1   送り始めた印（送り直すたびに番号を足す）
 * <番号>.sent        CLIが受け取った印
 */
import { existsSync } from 'node:fs';
import { createOnce } from './files';

const ID = /^[A-Za-z0-9-]{1,64}$/;

export type DeliveryMark = 'none' | 'decided' | 'sending' | 'sent';

export function assertId(id: string, name: string): void {
  if (!ID.test(id)) throw new Error(`${name}の番号の形が違う: ${id}`);
}
export function isId(id: string): boolean {
  return ID.test(id);
}

export class LetterBox {
  /** folderOf: 会話の番号から、印を置くフォルダーを決める。 */
  constructor(protected readonly folderOf: (conversationId: string) => string) {}

  mark(conversationId: string, id: string): DeliveryMark {
    if (existsSync(this.path(conversationId, id, 'sent'))) return 'sent';
    if (existsSync(this.path(conversationId, id, 'sending-1'))) return 'sending';
    return existsSync(this.path(conversationId, id, 'json')) ? 'decided' : 'none';
  }

  /** 送る前に呼ぶ。ほかが同じ回を送り始めていればfalseで、送ってはいけない。 */
  claimSending(conversationId: string, id: string, attempt: number): boolean {
    return createOnce(this.path(conversationId, id, `sending-${attempt}`), '');
  }

  attempts(conversationId: string, id: string): number {
    let count = 0;
    while (existsSync(this.path(conversationId, id, `sending-${count + 1}`))) count += 1;
    return count;
  }

  markSent(conversationId: string, id: string): void {
    createOnce(this.path(conversationId, id, 'sent'), '');
  }

  protected path(conversationId: string, id: string, suffix: string): string {
    assertId(id, '要求');
    return `${this.folderOf(conversationId)}/${id}.${suffix}`;
  }
}
