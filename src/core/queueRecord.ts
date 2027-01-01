/** 待ち行列の記録の形。会話のフォルダーに残す物と、引き継ぎ先へ渡す物で、同じ形を使う。 */
import { isMode, type HoldReason, type Mode, type QueueEntry } from '../shared/model';
import { isId } from './letters';
import { isCommand } from './speech';

export interface Entry extends Omit<QueueEntry, 'isMasked'> {
  /** 伏せた部分があるか。 */
  hasSecret?: boolean;
  createdAt: string;
  /** 届かずに戻ってきた物か。 */
  isBack?: boolean;
  /** 別の会話から届いた文だけにある物。requestIdは、送り手が進み具合を見る番号。 */
  requestId?: string;
  expectReply?: boolean;
  /** その文が届いた会話。引き継いで移した物だけにある。送り手は、ここの進み具合を見ている。 */
  arrivedAt?: string;
  /** 前の会話から引き継いだ、始めの文か。 */
  isOpening?: boolean;
}
export interface Saved {
  held?: HoldReason | undefined;
  entries: Entry[];
  /** CLIへ渡したが、届いたとまだ分からない物。 */
  sending: Entry[];
  /** 始めの文を送ったら、残りを止めるか。前の会話で止めてあった物を、勝手に送らないため。 */
  isRestHeld?: boolean | undefined;
}
/** 引き継ぎ先へ移す、送信待ちの指示。 */
export interface Carried {
  entries: Entry[];
  /** 前の会話で、送るのを止めてあったか。 */
  isHeld: boolean;
}

const REASONS = new Set<unknown>([
  'interrupted',
  'failed',
  'reopened',
  'editing',
  'left',
  'carried',
] satisfies HoldReason[]);

/** 利用者の発言か。コマンドは会話に効かせる物で、別の会話の文は利用者の頼みではない。 */
export const isWords = ({ from, text }: Entry): boolean => from === undefined && !isCommand(text);
/** 引き継ぎ先に、利用者の発言が続けて届くか。止めてある物は、利用者が続けるまで届かない。 */
export const bringsWords = ({ entries, isHeld }: Carried): boolean =>
  !isHeld && entries.some(isWords);

export const isOpeningEntry = ({ isOpening }: Entry): boolean => isOpening === true;

/** これから作る会話の待ち行列。前の会話から引き継いだ始めの文と、移した指示を、止めた形で入れておく。 */
export function openingQueue(opening: {
  openingId: string;
  text: string;
  mode: Mode;
  queue?: Carried;
}): Saved {
  const { openingId: id, text, mode, queue } = opening;
  const entry: Entry = { id, text, mode, createdAt: new Date().toISOString(), isOpening: true };
  return {
    held: 'reopened',
    entries: [entry, ...(queue?.entries ?? [])],
    sending: [],
    ...(queue?.isHeld === true ? { isRestHeld: true } : {}),
  };
}

/** 待ち行列が無ければ空を返す。形が違えば投げる。 */
export function parseSaved(raw: unknown): Saved {
  if (raw === undefined) return { entries: [], sending: [] };
  const { held, entries, sending } = (raw ?? {}) as Partial<Record<keyof Saved, unknown>>;
  const isWhole =
    (held === undefined || REASONS.has(held)) &&
    [entries, sending].every((list) => Array.isArray(list) && list.every(isEntry));
  if (!isWhole) throw new Error('待ち行列の記録が壊れている');
  return raw as Saved;
}
export function isCarried(raw: unknown): raw is Carried {
  const { entries, isHeld } = (raw ?? {}) as Partial<Record<keyof Carried, unknown>>;
  return Array.isArray(entries) && entries.every(isEntry) && typeof isHeld === 'boolean';
}

function isEntry(raw: unknown): raw is Entry {
  const { id, text, mode, createdAt, arrivedAt } = (raw ?? {}) as Partial<
    Record<keyof Entry, unknown>
  >;
  return (
    typeof id === 'string' &&
    isId(id) &&
    typeof text === 'string' &&
    isMode(mode) &&
    typeof createdAt === 'string' &&
    (arrivedAt === undefined || (typeof arrivedAt === 'string' && isId(arrivedAt)))
  );
}
