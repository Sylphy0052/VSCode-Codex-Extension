import type { ChatMeta, CliId, CliOption, Item, ToChat } from '../../shared/model';

/** 選べるモデルか、読めなかった理由。 */
export type CatalogState = Pick<Extract<ToChat, { type: 'catalog' }>, 'catalog' | 'problem'>;

export interface ChatView {
  meta: ChatMeta;
  items: Item[];
  clis: CliOption[];
  catalogs: Partial<Record<CliId, CatalogState>>;
  /** できなかった理由。次に何かを送るまで出す。 */
  refused?: string;
}

/** 届いた知らせで画面の中身を作り直す。初めの全体が届くまでは何も出さない。 */
export function reduce(view: ChatView | undefined, message: ToChat): ChatView | undefined {
  if (message.type === 'reset') {
    const { meta, items, clis } = message;
    return { meta, items, clis, catalogs: view?.catalogs ?? {} };
  }
  if (view === undefined) return view;
  if (message.type === 'catalog') {
    return { ...view, catalogs: { ...view.catalogs, [message.cli]: message } };
  }
  if (message.type === 'refused') return { ...view, refused: message.text };
  const changed = new Map(message.items.map((item) => [item.id, item]));
  const kept = view.items.map((item) => {
    const next = changed.get(item.id);
    changed.delete(item.id);
    return next ?? item;
  });
  return { ...view, meta: message.meta, items: [...kept, ...changed.values()] };
}
