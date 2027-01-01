/** 「いま」に出す1件を選び、答える材料を集める。会話の持ち主にならないよう、記録を読むだけにする。 */
import { numberImages } from '../shared/images';
import type { AttentionRow, Item, ItemOf, NowCard, ReplyView } from '../shared/model';
import type { Conversation } from './conversation';
import { planHtml } from './plan/stored';
import { nextMode, type ConversationMeta, type ConversationStore } from './store';

/** 待った時間の長い順。後回しにした物は、後回しにした順で最後に並べる。 */
export function queueOf(attention: AttentionRow[], later: readonly string[]): AttentionRow[] {
  const put = later.flatMap((key) => attention.find((row) => row.key === key) ?? []);
  return [...attention.filter((row) => !put.includes(row)), ...put];
}

export interface Material {
  /** 会話の作業場。 */
  cwd?: string;
  shown: Pick<
    NowCard,
    'asked' | 'before' | 'item' | 'html' | 'nextMode' | 'lastText' | 'error' | 'problem'
  >;
}

export function materialOf(store: ConversationStore, row: AttentionRow): Material {
  try {
    const meta = store.readMeta(row.conversationId);
    if (meta === undefined) return { shown: { problem: '会話の記録が見つからない' } };
    return { cwd: meta.cwd, shown: shownOf(store, meta, row) };
  } catch (error) {
    return { shown: { problem: error instanceof Error ? error.message : String(error) } };
  }
}

function shownOf(
  store: ConversationStore,
  meta: ConversationMeta,
  row: AttentionRow,
): Material['shown'] {
  const items = store.readItems(meta.id);
  if (row.itemId === undefined) {
    const error = items.findLast((item) => item.kind === 'notice' && item.level === 'error');
    return {
      ...given('asked', textOf(items, 'user')),
      ...given('lastText', textOf(items, 'text')),
      ...given('error', error?.kind === 'notice' ? error.text : undefined),
    };
  }
  const at = items.findIndex(({ id }) => id === row.itemId);
  const item = items[at];
  const asked = given('asked', textOf(at < 0 ? items : items.slice(0, at), 'user'));
  if (item?.kind === 'permission' || item?.kind === 'question') {
    return { ...asked, ...given('before', beforeOf(items.slice(0, at), item)), item };
  }
  const html = item?.kind === 'plan' ? planHtml(store, meta, item.version) : undefined;
  if (item?.kind !== 'plan' || html === undefined) {
    return { ...asked, problem: '求められた内容の記録が見つからない' };
  }
  return { ...asked, item, html, nextMode: nextMode(meta) };
}

function given<K extends string>(key: K, value: string | undefined): { [P in K]?: string } {
  return value === undefined ? {} : ({ [key]: value } as { [P in K]?: string });
}

function textOf(items: Item[], kind: 'user' | 'text'): string | undefined {
  // 待ち行列に戻した指示は、まだ頼んでいない。引き継いだ文は、利用者の言葉ではない
  const isAsked = (i: Item): boolean =>
    i.kind !== 'user' || (i.delivery !== 'queued' && i.isOpening !== true);
  const item = items.findLast((i) => i.kind === kind && isAsked(i));
  return item !== undefined && 'text' in item ? numberImages(item.text) : undefined;
}

/**
 * 要求のすぐ前に、AIが書いた文。itemsは、要求より前の項目。
 * 別の応答の文と、利用者の発言や済んだ操作を挟んだ文は、その要求の説明とは限らないので出さない。
 */
function beforeOf(items: Item[], request: ItemOf<'permission' | 'question'>): string | undefined {
  // 下位のエージェントの要求の前にあるのは、親が書いた文
  if (request.kind === 'permission' && request.agent !== undefined) return undefined;
  for (const item of items.toReversed()) {
    switch (item.kind) {
      case 'text':
        if (item.text.trim() === '') break;
        return turnOf(item.id) === request.turnId ? numberImages(item.text) : undefined;
      case 'user':
        // 待ち行列に入れた指示は、まだ伝えていない
        if (item.delivery !== 'queued') return undefined;
        break;
      case 'letter':
        return undefined;
      case 'tool':
      case 'agent':
        if (item.status !== 'running') return undefined;
        break;
      case 'permission':
      case 'question':
      case 'plan':
        if (item.state !== 'waiting') return undefined;
        break;
      case 'notice':
        break;
    }
  }
  return undefined;
}
/** 項目の番号（src/core/talk.tsの`起動:応答:番号`）のうち、どの応答の物かを示す部分。 */
function turnOf(id: string): string {
  return id.split(':', 2).join(':');
}

/** 見ている間に要対応から外れた1件について、外れた理由を言う。 */
export function goneReason(store: ConversationStore, row: AttentionRow): string {
  if (row.kind === 'stopped') return NOT_STOPPED;
  if (row.kind === 'stalled') return 'この会話は、応答なしではなくなった';
  try {
    const item = store.readItems(row.conversationId).find(({ id }) => id === row.itemId);
    if (item === undefined || !('state' in item)) return UNKNOWN_GONE;
    if (item.state === 'superseded') return '新しい版が届いた。この版にはもう答えられない';
    if (item.state === 'expired') return '返事の前に作業が終わった。この操作は実行していない';
    const isDecided = store.readDecision(row.conversationId, item.id) !== undefined;
    return isDecided ? 'ほかの画面で答えた' : UNKNOWN_GONE;
  } catch (error) {
    return `${UNKNOWN_GONE}: ${error instanceof Error ? error.message : String(error)}`;
  }
}
const UNKNOWN_GONE = '返事を待つ物ではなくなった';
export const NOT_STOPPED = 'この会話は、もう止まっていない';

/**
 * 送った返事が、どこまで進んだか。
 * hasMoved: 送った後に、CLIから別の物が届いたか。isNo: 許可しないか、差し戻す返事か。
 */
export function replyStep(
  conversation: Pick<Conversation, 'allItems' | 'status'>,
  itemId: string | undefined,
  { hasMoved, isNo }: { hasMoved: boolean; isNo: boolean },
): Pick<ReplyView, 'step' | 'reason'> {
  const { allItems, status } = conversation;
  const item = allItems.find(({ id }) => id === itemId);
  if (item === undefined) return { step: 'sent' };
  if (item.kind === 'user') {
    if (item.delivery === 'lost') return missed(item.reason ?? '届かなかった');
    if (item.delivery === 'unknown') return { step: 'unknown' };
    if (item.delivery === 'sending') return { step: 'sent' };
    // このウィンドウで動かす会話の発言には、届いた印が付かない。CLIが何か返すまでは、送っただけとみなす
    if (item.delivery === undefined && !hasMoved) {
      if (status === 'running' || status === 'waiting') return { step: 'sent' };
      const end = status === 'failed' ? '止まった' : '終わった';
      const reason = `届いたか確かめられない。CLIが何も返さないまま、作業が${end}`;
      return { step: 'silent', reason };
    }
  } else if (item.kind === 'plan') {
    // 承認した後でも、届く前に新しい版が来ると、古い版への返事は送らない
    const isReplaced =
      item.delivery === 'none' &&
      allItems.some((other) => other.kind === 'plan' && other.version > item.version);
    if (item.state === 'superseded' || isReplaced) return missed('新しい版と入れ違いになった');
    if (item.delivery === 'unknown') return { step: 'unknown' };
    if (item.delivery !== 'sent') return { step: 'sent' };
  } else if (item.kind === 'permission' || item.kind === 'question') {
    if (item.state === 'waiting') return { step: 'sent' };
    if (item.state === 'expired') return missed('返事の前に作業が終わった');
  }
  if (status === 'failed') return { step: 'stopped' };
  if (hasMoved) return { step: 'resumed' };
  // 届いた後、何も始まらないまま終わった。中断したときなど
  return { step: status === 'idle' && !isNo ? 'stopped' : 'delivered' };
}
function missed(reason: string): Pick<ReplyView, 'step' | 'reason'> {
  return { step: 'missed', reason };
}
