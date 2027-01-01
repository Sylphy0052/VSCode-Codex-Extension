/** 引き継ぎ先の会話を作る。 */
import { openingQueue } from '../queueRecord';
import { newMeta } from '../record';
import type { ConversationStore } from '../store';
import type { Heir } from './box';

/**
 * 引き継ぎ先の会話の記録を作り、動かすウィンドウになる。途中で落ちてやり直しても、作り直さない。
 * 始めの文と移した指示を先に残すので、会話があれば、それらも必ずある。ほかの生きているウィンドウが作っている途中ならfalse。
 */
export function createHeir(store: ConversationStore, owner: string, heir: Heir): boolean {
  const isMine = store.claimNew(heir.id, owner);
  if (store.readMeta(heir.id) !== undefined) return true;
  if (!isMine) return false;
  const { id, title, mode, workMode, origin } = heir;
  const queue = openingQueue(heir);
  for (const { text } of heir.queue?.entries ?? []) {
    store.images.copy(origin.conversationId, id, text);
  }
  store.writeQueue(id, queue);
  const queued = queue.entries.length;
  store.create({ ...newMeta(heir), id, title, mode, workMode, origin, queued });
  return true;
}
