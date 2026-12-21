/** 会話とファイルをまとめて戻す操作の、画面と拡張のやり取り（Issue #2429）。 */

/** 戻す会話。Antigravityの会話も同じ形で指す。 */
export interface RestoreTarget {
  windowId: string;
  provider: 'claude' | 'codex' | 'antigravity';
  threadId: string;
}

export type RestoreRequest =
  /** 戻す先に選べる発言の一覧。 */
  | { op: 'list' }
  /** 選んだ発言の直前へ戻したときの影響。 */
  | { op: 'preview'; messageId: string }
  /** 確かめた内容で戻す。 */
  | { op: 'apply'; previewId: string };

export interface RestorePoint {
  messageId: string;
  /** 発言の本文の先頭。 */
  text: string;
  /** この発言より後に、記録の対象になったファイル変更の数。 */
  edits: number;
}

export type RestoreFileAction = 'write' | 'create' | 'delete' | 'same';

export interface RestoreFileView {
  path: string;
  action: RestoreFileAction;
  /** AIの最後の編集より後に、内容が変わっている。 */
  changedLater: boolean;
}

export interface RestorePreview {
  previewId: string;
  messageId: string;
  text: string;
  files: RestoreFileView[];
  /** 変更を記録できない操作（コマンド実行など）の数。 */
  untracked: number;
  /** 戻せない理由。1件でもあれば戻せない。 */
  blocked: string[];
}

export type RestoreResult =
  | { kind: 'list'; points: RestorePoint[] }
  | { kind: 'preview'; preview: RestorePreview }
  | { kind: 'done'; message: string }
  | { kind: 'unavailable'; reason: string };
