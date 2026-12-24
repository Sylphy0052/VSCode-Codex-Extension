/**
 * 子（subagent）の会話の全文を、ページ単位で返すための型と純関数（Issue #2438）。
 *
 * `vscode`にも各CLIの読み取りにも依存しない。項目の列（Claudeはtranscript、Codexは
 * `thread/read`から作ったもの）を受け取り、載せる項目を選んで末尾からページに切る。
 * 別ウィンドウ・別の版から届いた応答は`readChildHistoryResult`で読み直してから使う。
 */
import { CLAUDE_FAILED_STATUS, type ChatItem } from '../appserver/chatState';
import {
  childHistoryFailure,
  FAILURE_CODES,
  ROLES,
  MAX_CHILD_MESSAGE_CHARS,
  MAX_CHILD_PAGE_CHARS,
  MAX_CHILD_PAGE_MESSAGES,
  MAX_TITLE_CHARS,
  MAX_TOOL_CHARS,
  type ChildHistoryFailureCode,
  type ChildHistoryMessage,
  type ChildHistoryResult,
} from './childHistoryTypes';

export * from './childHistoryTypes';

/** CLIごとの子の読み取りの結果。項目の配列か、失敗の種類。 */
export type ChildItemsRead =
  { ok: true; items: ChatItem[] } | { ok: false; code: ChildHistoryFailureCode };

/** ツール呼び出しとして載せる項目の種類と、見出しの前置き。実行時間も数える。 */
export const TOOL_TURN_PREFIX: Readonly<Record<string, string>> = {
  commandExecution: '$ ',
  mcpToolCall: 'ツール: ',
  fileRead: '読み取り: ',
  webSearch: '検索: ',
  // Codexのsubagent操作（Issue #2424）。子の作業一覧が起点にする
  collabAgentToolCall: 'エージェント: ',
  // Claude Codeの選択式の質問（Issue #2700）。回答を待つ時間を行に出す
  askUserQuestion: '質問: ',
};

/**
 * 一覧には載せるが、実行時間は数えない種類（Issue #2438）。Codexの`subAgentActivity`は
 * 開始・連絡・停止の通知1件ごとの項目で、1件が所要時間を表さない。
 */
const NOTICE_TURN_PREFIX: Readonly<Record<string, string>> = {
  subAgentActivity: 'エージェント: ',
};

/** やり取りに載せる非発言の項目の見出しの前置き。載せない種類は`undefined`。 */
export function turnPrefixOf(kind: string): string | undefined {
  return TOOL_TURN_PREFIX[kind] ?? NOTICE_TURN_PREFIX[kind];
}

/** やり取りにツール（`tool` / `diff`）として載せ、実行時間を数える種類か（#2412）。 */
export function isToolTurnKind(item: Pick<ChatItem, 'kind'>): boolean {
  return item.kind === 'fileChange' || TOOL_TURN_PREFIX[item.kind] !== undefined;
}

/** 切り詰めは末尾ではなく先頭を残す。発言の書き出しの方が何の話か判りやすい。 */
export function capText(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max
    ? { text: text.slice(0, max), truncated: true }
    : { text, truncated: false };
}

/** やり取りとして載せる項目か（Issue #2157）。 */
export function isTurnItem(item: ChatItem): boolean {
  if (item.kind === 'userMessage' || item.kind === 'agentMessage') {
    return /\S/u.test(item.text);
  }
  if (item.kind === 'fileChange') {
    return item.diffs.length > 0;
  }
  return turnPrefixOf(item.kind) !== undefined;
}

/** 書き込めなかったファイル変更の見出しに付ける印（Issue #2785）。 */
function failureMarkOf(status: string | undefined): string {
  if (status === 'declined') {
    return '（拒否）';
  }
  return status === 'failed' || status === CLAUDE_FAILED_STATUS ? '（失敗）' : '';
}

/** ファイル変更の見出し。失敗した変更は、成功と見分けられるよう先頭に印を付ける。 */
export function diffTitleOf(item: Pick<ChatItem, 'diffs' | 'status'>): string {
  const titles = item.diffs
    .map(
      (diff) =>
        `${diff.kind} ${diff.movePath === undefined ? diff.path : `${diff.path} → ${diff.movePath}`}`,
    )
    .join(', ');
  return `${failureMarkOf(item.status)}${titles}`;
}

/** ファイル変更の本文。 */
export function diffBodyOf(item: Pick<ChatItem, 'diffs'>): string {
  return item.diffs.map((diff) => diff.diff).join('\n');
}

/** 親の会話のうち、子の履歴の「親にも表示」の判定に使う材料。 */
export interface ChildParentView {
  /** 親の会話の項目のid。 */
  itemIds: ReadonlySet<string>;
  /** 親側でこの子を起動した項目（root）の本文。 */
  rootTexts: readonly string[];
  /**
   * 発言が親に届いたかを、CLIの記録から直接決められるときの判定。渡すと`rootTexts`とは照合しない。
   * `text`は切り詰める前の本文。
   */
  isDelivered?: (item: ChatItem, text: string) => boolean;
}

export const NO_PARENT: ChildParentView = { itemIds: new Set(), rootTexts: [] };

interface Eligible {
  id: string;
  item: ChatItem;
}

/** 同じidが並んだら、2件目以降に`#2`のような連番を付ける。全項目に対して決定的に付く。 */
function assignIds(items: readonly ChatItem[]): Eligible[] {
  const taken = new Set(items.map((item) => item.id));
  const seen = new Map<string, number>();
  return items.map((item) => {
    const count = (seen.get(item.id) ?? 0) + 1;
    seen.set(item.id, count);
    if (count === 1) {
      return { id: item.id, item };
    }
    let n = count;
    let candidate = `${item.id}#${n}`;
    while (taken.has(candidate)) {
      n += 1;
      candidate = `${item.id}#${n}`;
    }
    taken.add(candidate);
    return { id: candidate, item };
  });
}

/** 行ごとに前後の空白を落とし、空行を除く。 */
export function comparableLines(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join('\n');
}

/**
 * 発言が親側の起動項目の本文に出ているか。行の区切りで丸ごと一致するときだけ真にする。
 *
 * 部分一致にすると、「OK」のような短い発言が別の文の一部に当たって真になる。Claude Codeは子の
 * 最終報告に前置きを付け、各行を字下げして親へ渡すので、字下げと空行の違いは無視する。
 */
function appearsIn(comparableRoots: readonly string[], text: string): boolean {
  const own = comparableLines(text);
  return own !== '' && comparableRoots.some((root) => `\n${root}\n`.includes(`\n${own}\n`));
}

function toMessage(entry: Eligible, parent: ChildParentView): ChildHistoryMessage {
  const { item } = entry;
  if (item.kind === 'userMessage' || item.kind === 'agentMessage') {
    const full = item.text.trim();
    const capped = capText(full, MAX_CHILD_MESSAGE_CHARS);
    return {
      id: entry.id,
      role: item.kind === 'userMessage' ? 'user' : 'agent',
      ...capped,
      inParent: parent.isDelivered?.(item, full) ?? appearsIn(parent.rootTexts, full),
    };
  }
  if (item.kind === 'fileChange') {
    return {
      id: entry.id,
      role: 'diff',
      ...capText(diffBodyOf(item), MAX_TOOL_CHARS),
      title: capText(diffTitleOf(item), MAX_TITLE_CHARS).text,
      inParent: parent.itemIds.has(item.id),
    };
  }
  const output = capText(item.text, MAX_TOOL_CHARS);
  return {
    id: entry.id,
    role: 'tool',
    text: output.text,
    // 退避した出力（issue #1325）は`text`が末尾のプレビューだけなので、続きがあるものとして扱う
    truncated: output.truncated || item.truncated === true || item.outputOffloaded === true,
    title: capText(`${turnPrefixOf(item.kind) ?? ''}${item.detail}`, MAX_TITLE_CHARS).text,
    inParent: parent.itemIds.has(item.id),
  };
}

function sizeOf(message: ChildHistoryMessage): number {
  return message.text.length + (message.title?.length ?? 0);
}

/**
 * 子の項目の列から、末尾側のページを返す。
 *
 * `cursor`は前のページが返した`nextCursor`（読み込んだうち最も古い発言のid）で、その発言より
 * 前を返す。列に無ければ`stale`。載せるのは発言（依頼を含む）・ツール・差分だけで、推論と
 * skillなどの注入は除く（推論は件数だけ`coverage`へ）。
 */
export function childHistoryPage(
  items: readonly ChatItem[],
  cursor: string | undefined,
  limit: number,
  parent: ChildParentView = NO_PARENT,
): ChildHistoryResult {
  const count = Number.isFinite(limit)
    ? Math.min(Math.max(Math.trunc(limit), 1), MAX_CHILD_PAGE_MESSAGES)
    : MAX_CHILD_PAGE_MESSAGES;
  const eligible = assignIds(items).filter((entry) => isTurnItem(entry.item));
  const total = eligible.length;
  let end = total;
  if (cursor !== undefined) {
    const at = eligible.findIndex((entry) => entry.id === cursor);
    if (at < 0) {
      return childHistoryFailure('stale');
    }
    end = at;
  }
  const comparable: ChildParentView = {
    ...parent,
    rootTexts: parent.rootTexts.map(comparableLines),
  };
  const messages: ChildHistoryMessage[] = [];
  let chars = 0;
  let start = end;
  while (start > 0 && messages.length < count) {
    const entry = eligible[start - 1];
    if (entry === undefined) {
      break;
    }
    const message = toMessage(entry, comparable);
    const size = sizeOf(message);
    if (messages.length > 0 && chars + size > MAX_CHILD_PAGE_CHARS) {
      break;
    }
    messages.unshift(message);
    chars += size;
    start -= 1;
  }
  const first = messages[0];
  return {
    ok: true,
    page: {
      messages,
      ...(start > 0 && first !== undefined ? { nextCursor: first.id } : {}),
      coverage: {
        start,
        end,
        total,
        omittedReasoning: items.filter((item) => item.kind === 'reasoning').length,
        requestMissing: eligible[0] !== undefined && eligible[0].item.kind !== 'userMessage',
      },
    },
  };
}

function rec(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function natural(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function readMessage(value: unknown): ChildHistoryMessage | undefined {
  const v = rec(value);
  if (v === undefined) {
    return undefined;
  }
  const role = ROLES.find((r) => r === v['role']);
  const id = v['id'];
  const text = v['text'];
  const title = v['title'];
  if (
    role === undefined ||
    typeof id !== 'string' ||
    id === '' ||
    id.length > 300 ||
    typeof text !== 'string' ||
    text.length > MAX_CHILD_MESSAGE_CHARS ||
    typeof v['truncated'] !== 'boolean' ||
    typeof v['inParent'] !== 'boolean' ||
    (title !== undefined && (typeof title !== 'string' || title.length > MAX_TITLE_CHARS))
  ) {
    return undefined;
  }
  return {
    id,
    role,
    text,
    truncated: v['truncated'],
    inParent: v['inParent'],
    ...(title !== undefined ? { title: title as string } : {}),
  };
}

/**
 * 別ウィンドウ・別の版から届いた応答を、形と大きさを確かめて読み直す。壊れた形は
 * `undefined`にする（空の成功にしない）。失敗の理由の文は届いた文を使わず、定型文に置き換える。
 */
export function readChildHistoryResult(value: unknown): ChildHistoryResult | undefined {
  const v = rec(value);
  if (v === undefined) {
    return undefined;
  }
  if (v['ok'] === false) {
    const code = FAILURE_CODES.find((c) => c === v['code']);
    return code === undefined ? undefined : childHistoryFailure(code);
  }
  if (v['ok'] !== true) {
    return undefined;
  }
  const page = rec(v['page']);
  const coverage = rec(page?.['coverage']);
  const rawMessages = page?.['messages'];
  if (page === undefined || coverage === undefined || !Array.isArray(rawMessages)) {
    return undefined;
  }
  if (rawMessages.length > MAX_CHILD_PAGE_MESSAGES) {
    return undefined;
  }
  const messages: ChildHistoryMessage[] = [];
  let chars = 0;
  for (const raw of rawMessages) {
    const message = readMessage(raw);
    if (message === undefined) {
      return undefined;
    }
    chars += sizeOf(message);
    messages.push(message);
  }
  // 1件目は上限を超えて載せる仕様なので、2件以上のときだけ合計を確かめる
  if (messages.length > 1 && chars > MAX_CHILD_PAGE_CHARS) {
    return undefined;
  }
  const start = natural(coverage['start']);
  const end = natural(coverage['end']);
  const total = natural(coverage['total']);
  const omittedReasoning = natural(coverage['omittedReasoning']);
  const nextCursor = page['nextCursor'];
  if (
    start === undefined ||
    end === undefined ||
    total === undefined ||
    omittedReasoning === undefined ||
    typeof coverage['requestMissing'] !== 'boolean' ||
    start > end ||
    end > total ||
    // 件数と範囲・続きの有無が食い違う応答は、画面の範囲表示と合わないので使わない
    messages.length !== end - start ||
    (nextCursor === undefined) !== (start === 0) ||
    (nextCursor !== undefined &&
      (typeof nextCursor !== 'string' || nextCursor === '' || nextCursor.length > 300))
  ) {
    return undefined;
  }
  return {
    ok: true,
    page: {
      messages,
      ...(typeof nextCursor === 'string' ? { nextCursor } : {}),
      coverage: {
        start,
        end,
        total,
        omittedReasoning,
        requestMissing: coverage['requestMissing'],
      },
    },
  };
}
