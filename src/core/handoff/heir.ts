/** 引き継ぎ先の会話を作る。 */
import { newMeta } from '../record';
import type { ConversationStore } from '../store';
import type { Heir } from './box';

/**
 * 引き継ぎ先の会話の記録を作り、動かすウィンドウになる。途中で落ちてやり直しても、作り直さない。
 * ほかの生きているウィンドウが動かしていればfalse。
 */
export function createHeir(store: ConversationStore, owner: string, heir: Heir): boolean {
  if (!store.claimNew(heir.id, owner)) return false;
  if (store.readMeta(heir.id) !== undefined) return true;
  const { id, title, mode, workMode, origin } = heir;
  store.create({ ...newMeta(heir), id, title, mode, workMode, origin });
  return true;
}
