import type { ChatMeta, CliId, CliOption, Item, ToChat } from '../../shared/model';

type Told<K extends ToChat['type'], P extends string> = Pick<
  Extract<ToChat, { type: K }>,
  P & keyof Extract<ToChat, { type: K }>
>;
/** `@`の候補。 */
export type FilesState = Told<'files', 'query' | 'paths' | 'problem' | 'note'>;
/** 文に付いた画像。 */
export type ImageState = Told<'image', 'src' | 'problem'>;
/** AIが作った画像の中身か、出せない理由。 */
export type PictureState = Told<'picture', 'data' | 'mime' | 'problem'>;
/** 選べるモデルか、読めなかった理由。 */
export type CatalogState = Pick<Extract<ToChat, { type: 'catalog' }>, 'catalog' | 'problem'>;

/** 読んだ利用枠。読み直せなかったときは、前の値と理由の両方を持つ。 */
export type UsageState = Pick<Extract<ToChat, { type: 'usage' }>, 'usage' | 'problem'>;

/** 会話の全変更か、読めなかった理由。 */
export type ChangesState = Told<'changes', 'changes' | 'problem'>;

export interface ChatView {
  meta: ChatMeta;
  items: Item[];
  clis: CliOption[];
  catalogs: Partial<Record<CliId, CatalogState>>;
  usages: Partial<Record<CliId, UsageState>>;
  files?: FilesState;
  /** 頼んで、まだ届いていなければ無い。 */
  changes?: ChangesState;
  images: Readonly<Record<string, ImageState>>;
  /** 鍵は、項目の番号。 */
  pictures: Readonly<Record<string, PictureState>>;
  /** 資料を、利用者の手元のブラウザーで開ける環境か。 */
  canBrowse: boolean;
  /** ブラウザーの起動を待っている資料。 */
  browsing: readonly string[];
  /** できなかった理由。次に何かを送るまで出す。 */
  refused?: string | undefined;
}

/** 届いた知らせで画面の中身を作り直す。初めの全体が届くまでは何も出さない。 */
export function reduce(view: ChatView | undefined, message: ToChat): ChatView | undefined {
  if (message.type === 'reset') {
    const { meta, items, clis, canBrowse = false } = message;
    const { catalogs = {}, usages = {}, images = {}, pictures = {}, browsing = [] } = view ?? {};
    const kept = { catalogs, usages, images, pictures, browsing };
    return { meta, items, clis, canBrowse, ...kept };
  }
  if (view === undefined) return view;
  if (message.type === 'catalog') {
    return { ...view, catalogs: { ...view.catalogs, [message.cli]: message } };
  }
  if (message.type === 'usage') {
    const { cli, usage = view.usages[cli]?.usage, problem } = message;
    const state = {
      ...(usage === undefined ? {} : { usage }),
      ...(problem === undefined ? {} : { problem }),
    };
    return { ...view, usages: { ...view.usages, [cli]: state } };
  }
  if (message.type === 'files') return { ...view, files: message };
  if (message.type === 'browsing') return { ...view, browsing: message.hrefs };
  if (message.type === 'changes') return { ...view, changes: message };
  if (message.type === 'image') {
    return { ...view, images: { ...view.images, [message.id]: message } };
  }
  if (message.type === 'picture') {
    return { ...view, pictures: { ...view.pictures, [message.itemId]: message } };
  }
  // 文に入れる物は、入力欄が受け取る
  if (message.type === 'insert') {
    return message.problem === undefined ? view : { ...view, refused: message.problem };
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
