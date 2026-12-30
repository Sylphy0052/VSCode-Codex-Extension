/** 全部の会話の状態から、サイドバーとステータスバーに出す物を選ぶ。 */
import { basename, dirname, join } from 'node:path';
import {
  CLI_NAMES,
  STALL_MS,
  type AttentionRow,
  type Board,
  type CliId,
  type FolderRow,
  type WorkRow,
  type WorkState,
} from '../shared/model';
import type { Overview, SeenConversation } from './overview';

/** 終わった会話を、一覧に残す時間。 */
export const RECENT_MS = 24 * 60 * 60_000;

/** 一覧に出す順。同じ順の中では新しい物が上。 */
const RANK: Record<WorkState, number> = {
  waiting: 0,
  stalled: 1,
  failed: 1,
  running: 2,
  long: 2,
  idle: 3,
};

export interface BoardPlace {
  /** このウィンドウで開いているフォルダー。 */
  folders: string[];
  /** このウィンドウが動かしているか。フォルダーが違っても、このウィンドウの仕事に入れる。 */
  isHere(owner: string | undefined): boolean;
  /** CLIを起動できない理由。 */
  blocked(cli: CliId): string | undefined;
  now: number;
  /** PCがスリープから戻った時刻。寝ている間は何も届かないので、待った時間に数えない。 */
  wokeAt?: number | undefined;
}

/** 一覧と通知で扱う会話。VS Codeで開いているリポジトリの分と、開いていたウィンドウが落ちた分だけ。 */
export function shownIn(
  overview: Overview,
  folders: string[],
): { shown: SeenConversation[]; openFolders: Set<string>; nameOf(path: string): string } {
  const openFolders = new Set([...folders, ...overview.windows.flatMap((w) => w.folders)]);
  const shown = overview.conversations.filter(
    (c) => c.owner !== undefined || c.isAbandoned || openFolders.has(c.cwd),
  );
  return { shown, openFolders, nameOf: folderNames([...openFolders, ...shown.map((c) => c.cwd)]) };
}

export function makeBoard(overview: Overview, place: BoardPlace): Board {
  const { folders, now } = place;
  const clis = Object.keys(CLI_NAMES) as CliId[];
  const reasons = new Map(clis.map((cli) => [cli, place.blocked(cli)]));
  const { shown, openFolders, nameOf } = shownIn(overview, folders);
  const isHere = ({ owner, cwd }: SeenConversation): boolean =>
    folders.includes(cwd) || place.isHere(owner);
  const seen = shown.map((c) => ({
    conversation: c,
    state: stateOf(c, now, place.wokeAt),
    isHere: isHere(c),
  }));

  const attention = seen
    .flatMap(({ conversation, state }) => {
      // 起動できないCLIの会話は1件ずつ並べず、CLIの状態に1つだけ出す
      const isHidden = state === 'failed' && reasons.get(conversation.cli) !== undefined;
      if (conversation.closed || isHidden) return [];
      // ほかのウィンドウが動かしている会話は、そのウィンドウでしか閉じられない
      const canClose = conversation.owner === undefined || place.isHere(conversation.owner);
      return attentionOf(conversation, state, canClose, nameOf);
    })
    .sort((a, b) => a.since.localeCompare(b.since));

  const here = seen.filter((s) => s.isHere);
  const work = here
    .filter(({ conversation, state }) => isListed(conversation, state, now))
    .sort(
      (a, b) =>
        RANK[a.state] - RANK[b.state] ||
        orderOf(b.conversation, b.state).localeCompare(orderOf(a.conversation, a.state)),
    )
    .map(({ conversation, state }) => workRow(conversation, state));

  return {
    attention,
    work,
    older: here.length - work.length,
    others: otherFolders(seen, attention, openFolders, folders, nameOf),
    blocked: clis.flatMap((cli) => {
      const reason = reasons.get(cli);
      return reason === undefined ? [] : [{ name: CLI_NAMES[cli], reason }];
    }),
    running: seen.filter(({ state }) => isRunning(state)).length,
    unreadable: overview.unreadable.length,
    here: folders.map(nameOf),
  };
}

interface Seen {
  conversation: SeenConversation;
  state: WorkState;
  isHere: boolean;
}

export function stateOf(conversation: SeenConversation, now: number, wokeAt = 0): WorkState {
  if (conversation.status !== 'running') return conversation.status;
  const last = Math.max(Date.parse(conversation.lastActiveAt), wokeAt);
  if (now - last < STALL_MS) return 'running';
  return conversation.runningTool === undefined ? 'stalled' : 'long';
}
function isRunning(state: WorkState): boolean {
  return state === 'running' || state === 'long';
}

function attentionOf(
  { id, title, cli, cwd, waiting, lastActiveAt }: SeenConversation,
  state: WorkState,
  canClose: boolean,
  nameOf: (path: string) => string,
): AttentionRow[] {
  const common = { conversationId: id, title, cli, folder: nameOf(cwd), canClose: false };
  if (state === 'waiting') {
    return waiting.map(({ itemId, kind, title: request, since }) => {
      return { ...common, key: `${id}:${itemId}`, itemId, kind, request, since };
    });
  }
  if (state !== 'failed' && state !== 'stalled') return [];
  const kind = state === 'failed' ? 'stopped' : 'stalled';
  return [{ ...common, key: `${id}:${kind}`, kind, since: lastActiveAt, canClose }];
}

function isListed(conversation: SeenConversation, state: WorkState, now: number): boolean {
  if (conversation.closed) return false;
  if (state === 'waiting' || state === 'stalled' || isRunning(state)) return true;
  return now - Date.parse(conversation.lastActiveAt) < RECENT_MS;
}
/** 動いている間は最後に動いた時刻が変わり続けるので、始めた時刻で並べて行を動かさない。 */
function orderOf(conversation: SeenConversation, state: WorkState): string {
  return state === 'idle' || state === 'failed'
    ? conversation.lastActiveAt
    : conversation.createdAt;
}

function workRow(conversation: SeenConversation, state: WorkState): WorkRow {
  const { id, title, cli, lastActiveAt, runningTool, queued } = conversation;
  return {
    conversationId: id,
    title,
    state,
    cli,
    lastActiveAt,
    ...(isRunning(state) && runningTool !== undefined ? { tool: runningTool } : {}),
    ...(queued === undefined ? {} : { queued }),
  };
}

function otherFolders(
  seen: Seen[],
  attention: AttentionRow[],
  openFolders: ReadonlySet<string>,
  folders: string[],
  nameOf: (path: string) => string,
): FolderRow[] {
  const away = seen.filter((s) => !s.isHere);
  // 落ちたウィンドウの分は、開いているリポジトリには数えない。要対応の行から開ける
  const running = away.filter((s) => s.conversation.owner !== undefined);
  const paths = new Set([...openFolders, ...running.map((s) => s.conversation.cwd)]);
  return [...paths]
    .filter((path) => !folders.includes(path))
    .map((path) => {
      const inside = away.filter((s) => s.conversation.cwd === path);
      const ids = new Set(inside.map((s) => s.conversation.id));
      const rows = attention.filter((row) => ids.has(row.conversationId));
      const stopped = rows.filter(({ kind }) => kind === 'stopped' || kind === 'stalled').length;
      return {
        path,
        name: nameOf(path),
        waiting: rows.length - stopped,
        stopped,
        running: inside.filter(({ state }) => isRunning(state)).length,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** フォルダーの名前。同じ名前が2つあるときは、上のフォルダーの名前も付ける。 */
function folderNames(paths: string[]): (path: string) => string {
  const unique = [...new Set(paths)];
  return (path) => {
    const name = basename(path);
    const isShared = unique.some((other) => other !== path && basename(other) === name);
    return isShared ? join(basename(dirname(path)), name) : name;
  };
}
