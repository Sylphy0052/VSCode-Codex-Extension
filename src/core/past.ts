/** CLIの側に残っている前の会話を、作り直し版の会話として開けるようにする。 */
import { createHash } from 'node:crypto';
import type { CliId, Item } from '../shared/model';
import { redact, redactAndCut } from './redact';
import type { ConversationMeta, ConversationStore } from './store';
import { firstTitle } from './title';

/** 1つのCLIから一覧に出す数。 */
export const MAX_PAST = 500;
/** 画面に出すやり取りの数。古い分は省く。 */
export const MAX_PAST_ITEMS = 1_000;
/** 前の道具の中身と結果の長さ。 */
const MAX_PAST_OUTPUT = 2_000;
const NO_TITLE = '題の無い会話';

export interface PastSession {
  /** CLIの側の会話の番号。 */
  ref: string;
  cwd: string;
  /** 題か、初めの依頼。伏せる前の全文。分からなければ空。 */
  title: string;
  updatedAt: string;
  /** ほかの画面が、今この会話を開いているか。 */
  isLive?: boolean;
}
export interface PastList {
  /** 新しく動いた順。 */
  sessions: PastSession[];
  /** 多すぎて、古い分を省いたか。 */
  hasMore: boolean;
}

/** 前のやり取りの1件。伏せる前の全文。 */
export type PastItem =
  | { kind: 'user' | 'text'; text: string }
  | {
      kind: 'tool';
      title: string;
      detail?: string;
      output?: string;
      status: 'done' | 'failed';
    };
export interface PastRecord {
  /** 古い順。 */
  items: PastItem[];
  /** 古い分を省いたか。 */
  hasMore: boolean;
}

/** 会話の形をしていなかった物の印。 */
export const BROKEN = 'broken';
/** 一覧の1件を読んだ結果。undefinedは、形は正しいが一覧に出さない物。 */
export type ReadSession = PastSession | typeof BROKEN | undefined;

/** 読めた会話を出す。1つも読めず、形の違う物があれば、0件にせず投げる。 */
export function readable(results: ReadSession[]): PastSession[] {
  const sessions = results.filter((result) => typeof result === 'object');
  if (sessions.length === 0 && results.includes(BROKEN)) {
    throw new Error('CLIの履歴の形が変わっていて読めない');
  }
  return sessions;
}

/** 新しい順に並べ、多すぎる分を省く。同じ会話が2回届いたら、新しいほうだけを残す。 */
export function newestSessions(sessions: PastSession[], hasMore = false): PastList {
  const refs = new Set<string>();
  const sorted = [...sessions]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .filter(({ ref }) => !refs.has(ref) && refs.add(ref));
  return { sessions: sorted.slice(0, MAX_PAST), hasMore: hasMore || sorted.length > MAX_PAST };
}
export function newestItems(items: PastItem[], hasMore = false): PastRecord {
  return {
    items: items.slice(-MAX_PAST_ITEMS),
    hasMore: hasMore || items.length > MAX_PAST_ITEMS,
  };
}

/** 一覧に出す題。 */
export function pastTitle({ title }: Pick<PastSession, 'title'>): string {
  return firstTitle(title) || NO_TITLE;
}

/** 写した後に、作り直し版では続けておらず、CLIの側だけで進んだか。 */
export function isOutdated(meta: Readonly<ConversationMeta>, past: PastSession): boolean {
  return meta.copiedAt !== undefined && Date.parse(past.updatedAt) > Date.parse(meta.copiedAt);
}

/** CLIの記録の時刻が、作り直し版の記録より少し後になることがある。それを、よそで続けた分と取り違えない幅。 */
const CLOCK_GAP_MS = 60_000;

/** 作り直し版で最後に動いた後に、CLIの側だけで進んだか。 */
export function isAhead(meta: Pick<ConversationMeta, 'lastActiveAt'>, past: PastSession): boolean {
  return Date.parse(past.updatedAt) - Date.parse(meta.lastActiveAt) > CLOCK_GAP_MS;
}

/** 写した会話の番号。CLIの会話から決めるので、2つのウィンドウで同時に開いても、同じ会話が2つできない。 */
export function pastId(cli: CliId, ref: string): string {
  return createHash('sha256').update(`${cli}:${ref}`).digest('hex').slice(0, 32);
}

/**
 * 前のやり取りを、作り直し版の会話として写す。CLIの記録は変えない。
 */
export function copyPast(
  store: ConversationStore,
  cli: CliId,
  past: PastSession,
  record: PastRecord,
): string {
  // 読めた物が無いのに開くと、空の会話として続きが始まる
  if (record.items.length === 0) throw new Error('前のやり取りが1件も残っていない');
  const id = pastId(cli, past.ref);
  const meta: ConversationMeta = {
    id,
    cli,
    cwd: past.cwd,
    title: pastTitle(past),
    mode: 'default',
    createdAt: past.updatedAt,
    sessionRef: past.ref,
    running: false,
    status: 'idle',
    lastActiveAt: past.updatedAt,
    waiting: [],
    closed: false,
    copiedAt: past.updatedAt,
  };
  store.copy(meta, [
    ...(record.hasMore ? [omitted()] : []),
    ...record.items.map((item, index) => toItem(item, `past-${index}`)),
  ]);
  return id;
}

function omitted(): Item {
  return { id: 'past-omitted', kind: 'notice', level: 'info', text: 'これより前は省いた' };
}

function toItem(item: PastItem, id: string): Item {
  switch (item.kind) {
    case 'user':
      return { id, kind: 'user', text: redact(item.text) };
    case 'text':
      return { id, kind: 'text', text: redact(item.text), done: true };
    case 'tool': {
      const { title, detail, output, status } = item;
      return {
        id,
        kind: 'tool',
        title: redact(title),
        status,
        ...(detail === undefined ? {} : { detail: redactAndCut(detail, MAX_PAST_OUTPUT) }),
        ...(output === undefined ? {} : { output: redactAndCut(output, MAX_PAST_OUTPUT) }),
      };
    }
  }
}
