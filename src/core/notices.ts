/**
 * 利用者に知らせる出来事と、知らせた印。印は会話ごとのフォルダーに、1件につき1つだけ作れる。
 * どのウィンドウも同じ記録から同じ出来事を見つけ、印を作れた1つだけが知らせる。
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CLI_NAMES, type AttentionKind, type Board, type CliId } from '../shared/model';
import { shownIn } from './board';
import { createOnce, isMissing } from './files';
import { toLabel } from './label';
import { assertId } from './letters';
import type { Overview, SeenConversation } from './overview';
import type { WindowInfo } from './windows';

export type NoticeKind = AttentionKind | 'done';
export interface Notice {
  conversationId: string;
  /** 会話の中での印。同じ出来事なら、どのウィンドウでも同じになる。 */
  id: string;
  kind: NoticeKind;
  title: string;
  request?: string;
  cli: CliId;
  folder: string;
  /** 「いま」に出すときの行の印。終わりには無い。 */
  row?: string;
  /** 起動した時からあっても知らせるか。 */
  isLasting: boolean;
  /** 終わったか止まった時刻。 */
  at?: string;
}

/** shown: 知らせた。seen: 見えていたので出さなかった。gone: 出す前に、答えるか取り下げられた。 */
export interface NoticeMark {
  how: 'shown' | 'seen' | 'gone';
  at: string;
  by: string;
  /** 1つの通知にまとめた物は、同じ番号になる。 */
  group: string;
}

export class NoticeBox {
  constructor(private readonly folderOf: (conversationId: string) => string) {}

  /** 印を作る。ほかのウィンドウが先ならfalse。 */
  claim({ conversationId, id }: Notice, mark: NoticeMark): boolean {
    const path = this.path(conversationId, id);
    try {
      return createOnce(path, JSON.stringify(mark));
    } catch (error) {
      if (!isMissing(error)) throw error;
      mkdirSync(this.folderOf(conversationId), { recursive: true, mode: 0o700 });
      return createOnce(path, JSON.stringify(mark));
    }
  }

  has({ conversationId, id }: Notice): boolean {
    return existsSync(this.path(conversationId, id));
  }

  private path(conversationId: string, id: string): string {
    assertId(id, '通知');
    return join(this.folderOf(conversationId), `${id}.json`);
  }
}

const timed = (kind: string, at: string): string => `${kind}-${Date.parse(at)}`;

/** 今ある、知らせる出来事。知らせた後も、答えるか次の作業を始めるまでは残る。 */
export function noticesOf(overview: Overview, board: Board, folders: string[]): Notice[] {
  const { shown, nameOf } = shownIn(overview, folders);
  const byId = new Map(shown.map((conversation) => [conversation.id, conversation]));
  const waiting = board.attention.flatMap((row): Notice[] => {
    const conversation = byId.get(row.conversationId);
    const { conversationId, itemId, kind, title, request, cli, folder, key } = row;
    const common = { conversationId, kind, title, cli, folder, row: key };
    if (kind === 'stalled') return [{ ...common, id: timed(kind, row.since), isLasting: false }];
    if (kind === 'stopped') {
      const at = conversation === undefined ? undefined : stoppedAt(conversation);
      const isLasting = conversation?.isAbandoned === true || conversation?.ended?.how === 'lost';
      return at === undefined ? [] : [{ ...common, id: timed(kind, at), at, isLasting }];
    }
    if (itemId === undefined) return [];
    return [
      { ...common, id: itemId, isLasting: true, ...(request === undefined ? {} : { request }) },
    ];
  });
  const done = shown.flatMap((conversation): Notice[] => {
    const { id, title, cli, cwd, ended, status, closed } = conversation;
    if (closed || status !== 'idle' || ended?.how !== 'done') return [];
    const common = { conversationId: id, title, cli, folder: nameOf(cwd) };
    return [
      { ...common, id: timed('done', ended.at), at: ended.at, kind: 'done', isLasting: false },
    ];
  });
  return [...waiting, ...done];
}

/** 止まった時刻。利用者がウィンドウを閉じて止めた物は、知らせないのでundefined。 */
function stoppedAt({ ended, isAbandoned, lastActiveAt }: SeenConversation): string | undefined {
  if (ended?.how === 'failed' || ended?.how === 'lost') return ended.at;
  return isAbandoned ? lastActiveAt : undefined;
}

/** 利用者が最後に前へ出したウィンドウ。通知はここに出す。 */
export function frontOf(windows: WindowInfo[]): string | undefined {
  const [front] = [...windows].sort(
    (a, b) => (b.focusedAt ?? 0) - (a.focusedAt ?? 0) || a.owner.localeCompare(b.owner),
  );
  return front?.owner;
}

const KIND_TEXTS: Record<NoticeKind, string> = {
  permission: '操作の許可を待っている',
  question: '質問に答えるのを待っている',
  plan: '計画の承認を待っている',
  stopped: '止まった',
  stalled: '応答が無い',
  done: '終わった',
};
const MAX_NAME = 40;
const MAX_NOTICE_REQUEST = 80;
const MAX_NAMES = 3;

export function noticeText(notices: Notice[]): string {
  const [first] = notices;
  if (first === undefined) return '';
  const name = ({ title }: Notice): string => `「${toLabel(title, MAX_NAME)}」`;
  if (notices.length === 1) {
    const request =
      first.request === undefined ? '' : `: ${toLabel(first.request, MAX_NOTICE_REQUEST)}`;
    const place = `（${CLI_NAMES[first.cli]}・${first.folder}）`;
    return withoutLinks(`${name(first)} ${KIND_TEXTS[first.kind]}${request}${place}`);
  }
  const kinds = (Object.keys(KIND_TEXTS) as NoticeKind[]).flatMap((kind) => {
    const count = notices.filter((notice) => notice.kind === kind).length;
    return count === 0 ? [] : [`${KIND_TEXTS[kind]} ${count}件`];
  });
  const names = [
    ...new Map(notices.map((notice) => [notice.conversationId, name(notice)])).values(),
  ];
  const rest = names.length > MAX_NAMES ? `ほか${names.length - MAX_NAMES}つの会話` : '';
  return withoutLinks(`${kinds.join('、')}: ${names.slice(0, MAX_NAMES).join('')}${rest}`);
}

/** 通知の文は[名前](行き先)がリンクになる。AIや利用者の文から、コマンドを動かすリンクを作らせない。 */
export function withoutLinks(text: string): string {
  return text.replaceAll('[', '［').replaceAll(']', '］');
}
