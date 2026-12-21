/**
 * Antigravityの会話を、復元点の記録（#2419）と会話の復元（#2429）が読む項目の列にする。
 *
 * ACPの通知から、ユーザーの発言とファイルを変えうるツールの呼出しだけを`ChatItem`の形で並べる。
 * 会話を途中で切る位置には、agyが応答の本文に付ける`messageId`を使う。agyは`session/fork`の
 * `_meta.jetbrains.air.fork.messageId`で、そのIDを含むターンの直後から分岐する。
 */

import type { ChatItem } from '../appserver/chatState';
import { displayPath, type OperationState } from '../chat/workspaceCheckpoints';
import { record, rows, str, type Fields } from './acp';

/** ファイルを書き換えるツールの種類（ACPの`ToolKind`）。 */
const FILE_CHANGE_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);
/** ファイルを変えうるが、対象のパスが分からない種類。復元の一覧で件数だけ示す。 */
const UNTRACKED_KINDS: ReadonlyMap<string, string> = new Map([
  ['execute', 'commandExecution'],
  ['other', 'mcpToolCall'],
]);

/** ACPのツールの状態を、記録器と復元が読む状態にそろえる。 */
export function toolStatusOf(status: string): string | undefined {
  if (status === 'pending' || status === 'in_progress') return 'inProgress';
  if (status === 'completed') return 'completed';
  // 中断された編集も、変えたと分かるとき以外は変えていないとみなす
  if (status === 'failed' || status === 'cancelled') return 'failed';
  return undefined;
}

/**
 * `session/fork`で`messageId`を含むターンの直後から分岐させる、agy独自の指定。
 * 入れ子で渡す。ドット区切りのキーにすると無視され、会話の全体を写してしまう。
 */
export function forkAtMeta(messageId: string): Fields {
  return { _meta: { jetbrains: { air: { fork: { messageId } } } } };
}

/** 完了時の差分のうち、変更前の本文の検算に使う部分。 */
export interface EditOrigin {
  path: string;
  oldText: string;
}

/** 選んだ発言の直前で会話を切る方法。 */
export type AntigravityRestorePoint =
  { kind: 'first'; text: string } | { kind: 'fork'; messageId: string; text: string };

interface UserMark {
  /** この発言を足したときに最後に見えていた応答のID。 */
  after: string | undefined;
  /** 応答中に送った発言。ターンの途中では切れない。 */
  midTurn: boolean;
}

export class AntigravityRestoreTrack {
  private list: readonly ChatItem[] = [];
  private readonly marks = new Map<string, UserMark>();
  private readonly origins = new Map<string, EditOrigin[]>();
  private lastId: string | undefined;
  private seq = 0;
  /** 履歴の再生で、直前の通知もユーザーの発言だったか。 */
  private replayingUser = false;

  /** 記録器へ渡す項目。変わるたびに新しい配列になる。 */
  items(): readonly ChatItem[] {
    return this.list;
  }

  /** 最後に見えた応答のID。 */
  lastMessageId(): string | undefined {
    return this.lastId;
  }

  /** 送った発言を足す。`busy`は応答中に送ったか。 */
  sent(text: string, busy: boolean): void {
    this.replayingUser = false;
    this.addUser(text, busy);
  }

  /** `session/update`を1件読む。`replay`は履歴の再生中か。 */
  update(update: Fields, replay: boolean): void {
    const kind = str(update.sessionUpdate);
    if (kind === 'user_message_chunk') {
      // 送った発言は`sent`で足す。再生では通知を発言の区切りに使う
      if (!replay) return;
      const text = str(record(update.content).text);
      if (this.replayingUser) this.appendUser(text);
      else this.addUser(text, false);
      this.replayingUser = true;
      return;
    }
    this.replayingUser = false;
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const id = str(update.messageId);
      if (id !== '') this.lastId = id;
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') this.tool(update);
  }

  /** 戻す先として選んだ発言の切り方。切れない発言は`undefined`。 */
  pointOf(messageId: string): AntigravityRestorePoint | undefined {
    const index = this.list.findIndex((i) => i.kind === 'userMessage' && i.id === messageId);
    const target = this.list[index];
    const mark = this.marks.get(messageId);
    if (target === undefined || mark === undefined || mark.midTurn) return undefined;
    const earlier = this.list.slice(0, index).filter((i) => i.kind === 'userMessage');
    if (earlier.length === 0) return { kind: 'first', text: target.text };
    const previous = this.marks.get(earlier[earlier.length - 1]?.id ?? '');
    // 直前の発言の後に応答が無ければ、その発言を含めて切る位置が分からない
    if (mark.after === undefined || previous === undefined || previous.after === mark.after)
      return undefined;
    return { kind: 'fork', messageId: mark.after, text: target.text };
  }

  /** 完了時の差分。記録した変更前の本文の検算に使う。 */
  originsOf(operationId: string): readonly EditOrigin[] {
    return this.origins.get(operationId) ?? [];
  }

  private addUser(text: string, midTurn: boolean): void {
    const id = `agy-user:${++this.seq}`;
    this.marks.set(id, { after: this.lastId, midTurn });
    this.list = [...this.list, blank(id, 'userMessage', text)];
  }

  private appendUser(text: string): void {
    const last = this.list[this.list.length - 1];
    if (last?.kind !== 'userMessage') return;
    this.list = [...this.list.slice(0, -1), { ...last, text: last.text + text }];
  }

  private tool(update: Fields): void {
    const toolCallId = str(update.toolCallId);
    if (toolCallId === '') return;
    const id = `agy-tool:${toolCallId}`;
    const index = this.list.findIndex((i) => i.id === id);
    const existing = index < 0 ? undefined : this.list[index];
    const toolKind = str(update.kind);
    const itemKind =
      existing?.kind ??
      (FILE_CHANGE_KINDS.has(toolKind) ? 'fileChange' : UNTRACKED_KINDS.get(toolKind));
    if (itemKind === undefined) return;
    const status = toolStatusOf(str(update.status)) ?? existing?.status;
    const content = rows(update.content);
    const diffs = content.filter((c) => str(c.type) === 'diff' && str(c.path) !== '');
    const paths = [
      ...(existing?.fileChangePaths ?? []),
      ...rows(update.locations).map((l) => str(l.path)),
      ...diffs.map((d) => str(d.path)),
    ].filter((p) => p !== '');
    if (status === 'completed' && diffs.length > 0)
      this.origins.set(
        id,
        diffs.map((d) => ({ path: str(d.path), oldText: str(d.oldText) })),
      );
    const item: ChatItem = {
      ...(existing ?? blank(id, itemKind, '')),
      detail: str(update.title) || existing?.detail || '',
      status,
      ...(itemKind === 'fileChange' ? { fileChangePaths: [...new Set(paths)] } : {}),
    };
    this.list =
      index < 0
        ? [...this.list, item]
        : [...this.list.slice(0, index), item, ...this.list.slice(index + 1)];
  }
}

/**
 * 記録した変更前の本文が、agyの差分の変更前と食い違えば、記録が書き込みに間に合わなかったとみなす。
 * 自動承認では、ツールの通知から書き込みまでの間が短く、読む前に書き換わることがある。
 * 前後がすべて同じ場合は記録器が`beforeLate`にする。これは一部だけ書き換わった場合を拾う。
 */
export function verifiedState(
  state: OperationState | undefined,
  origins: readonly EditOrigin[],
  cwd: string,
  bodyOf: (hash: string) => Buffer | undefined,
): OperationState | undefined {
  if (state === undefined || !state.view.complete) return state;
  for (const { path, oldText } of origins) {
    const key = displayPath(cwd, path);
    if (oldText === '' || !state.before.has(key)) continue;
    const hash = state.before.get(key) ?? null;
    const body = hash === null ? null : bodyOf(hash);
    // 本文を手放した場合は、復元の計画が保持期限切れとして断る
    if (body === undefined) continue;
    if (body === null || !body.toString('utf8').includes(oldText))
      return { ...state, view: { ...state.view, complete: false, incomplete: 'beforeLate' } };
  }
  return state;
}

function blank(id: string, kind: string, text: string): ChatItem {
  return { id, kind, text, detail: '', status: undefined, turnId: undefined, diffs: [] };
}
