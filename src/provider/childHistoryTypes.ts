/**
 * 子（subagent）の会話の全文の応答の型（Issue #2438）。webviewからも読むため、`vscode`にも
 * `chatState`にも依存させない。
 */

/** ツール呼び出しの出力・diffの上限。折りたたんで出す補足なので短めにとる。 */
export const MAX_TOOL_CHARS = 2_000;

/** `tool` / `diff`の見出しの上限。 */
export const MAX_TITLE_CHARS = 500;

/** 子の全文で、発言1件の上限。 */
export const MAX_CHILD_MESSAGE_CHARS = 100_000;

/** 1ページの件数の上限。 */
export const MAX_CHILD_PAGE_MESSAGES = 50;

/** 1ページに載せる本文の合計の上限。1件目は超えても必ず載せる。 */
export const MAX_CHILD_PAGE_CHARS = 120_000;

/** 失敗の理由は画面（Web版を含む）へ届くため、絶対パス・例外の生の文を入れない定型文にする。 */
export const CHILD_HISTORY_REASONS = {
  denied: 'この子の履歴は読めません（会話が閉じられたか、親の会話に無い子です）',
  stale: '続きの位置が古くなりました。最新を読み直してください',
  failed: '子の記録を読み取れませんでした。しばらくして再試行してください',
  unsupported: 'このCLIは子の全文の読み取りに対応していません',
  unreadable: '子の記録を読めません（記録が無いか、読み取りを許されていません）',
  tooLarge: '子の記録が大きすぎるため読めません',
  format: '子の記録が、確かめてある形式と違うため読めません（CLIの更新で変わった可能性があります）',
} as const;

export type ChildHistoryFailureCode = keyof typeof CHILD_HISTORY_REASONS;

export const FAILURE_CODES: readonly ChildHistoryFailureCode[] = [
  'denied',
  'stale',
  'failed',
  'unsupported',
  'unreadable',
  'tooLarge',
  'format',
];

export type ChildHistoryRole = 'user' | 'agent' | 'tool' | 'diff';

export const ROLES: readonly ChildHistoryRole[] = ['user', 'agent', 'tool', 'diff'];

export interface ChildHistoryMessage {
  /** ページをまたいで安定する識別子。同じIDの項目が並ぶときは2件目以降に`#2`などを付ける。 */
  id: string;
  role: ChildHistoryRole;
  text: string;
  truncated: boolean;
  /** `tool` / `diff`の見出し。 */
  title?: string | undefined;
  /** 親の会話にも出ているか。 */
  inParent: boolean;
}

export interface ChildHistoryCoverage {
  /** このページの先頭が全体の何件目か（0始まり）。 */
  start: number;
  /** このページの末尾の次の位置（0始まり・含まない）。 */
  end: number;
  total: number;
  /** 載せずに除いた推論の件数。 */
  omittedReasoning: number;
  /** 依頼文（子への最初の発言）が記録から取れない。 */
  requestMissing: boolean;
  /** 親に届いた発言かどうかを、一部しか確かめられなかった（Issue #2714）。 */
  originIncomplete?: boolean | undefined;
}

export interface ChildHistoryPage {
  messages: ChildHistoryMessage[];
  /** これより古い発言があるときだけ。読み込んだうち最も古い発言のid。 */
  nextCursor?: string | undefined;
  coverage: ChildHistoryCoverage;
}

export type ChildHistoryResult =
  | { ok: true; page: ChildHistoryPage }
  | { ok: false; code: ChildHistoryFailureCode; reason: string };

export function childHistoryFailure(code: ChildHistoryFailureCode): ChildHistoryResult {
  return { ok: false, code, reason: CHILD_HISTORY_REASONS[code] };
}
