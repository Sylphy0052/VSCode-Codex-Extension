/** 利用者の最後の発言。引き継いだ後に利用者が何も言っていなければ、引き継ぎ元までさかのぼる。 */
import type { Item } from '../../shared/model';
import type { ConversationMeta, ConversationStore } from '../store';

/** 利用者が書いて、CLIに届いた発言か。 */
const isWord = (item: Item): boolean =>
  item.kind === 'user' &&
  item.from === undefined &&
  item.isOpening !== true &&
  (item.delivery === undefined || item.delivery === 'sent');

/** 発言ごとに違う文を返す。元の会話を読めなければ、たどれた所までの会話で1つにする。 */
export function lastWordOf(
  store: ConversationStore,
  { id, origin }: Pick<ConversationMeta, 'id' | 'origin'>,
  items: readonly Item[],
): string {
  let [at, parent, said] = [id, origin?.conversationId, items];
  const seen = new Set([id]);
  for (;;) {
    const word = said.findLast(isWord)?.id;
    if (word !== undefined) return `${at}:${word}`;
    if (parent === undefined || seen.has(parent)) return at;
    seen.add(parent);
    try {
      const meta = store.readMeta(parent);
      if (meta === undefined) return at;
      [at, parent, said] = [meta.id, meta.origin?.conversationId, store.readItems(meta.id)];
    } catch {
      return at;
    }
  }
}
