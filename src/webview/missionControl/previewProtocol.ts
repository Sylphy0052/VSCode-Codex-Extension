// プレビュー用ポートの要求と応答（Issue #2410）。画面からURLは渡さず、snapshotと番号で指す。
// `preview`は、開いている画面へ戻るか、候補が1件ならそれを開く（Issue #2431）。
export type PreviewRequest =
  { op: 'list' } | { op: 'preview' } | { op: 'open'; snapshot: string; index: number };

export interface PreviewItem {
  port: number;
  uri: string;
  verified: boolean;
  /** この会話の画面として既に開いている（Issue #2431）。 */
  opened: boolean;
  /** 開けない理由。確認済みなら無い。 */
  reason?: string | undefined;
}

export interface PreviewListView {
  snapshot: string;
  /** URLを出力した会話。表示用。 */
  owner: string | undefined;
  /** 会話の実行環境（表示用）。 */
  environmentId: string;
  entries: PreviewItem[];
  /** 一覧に出せなかった範囲や確かめられなかった理由の説明。 */
  notes: string[];
}

export type PreviewResult =
  | { kind: 'list'; list: PreviewListView }
  /** 1つに決められず、一覧から選んでもらう（Issue #2431）。 */
  | { kind: 'choose'; list: PreviewListView; reason: string }
  /** `reused`は、開いていた画面へ戻った場合に真。 */
  | { kind: 'opened'; uri: string; reused: boolean }
  | { kind: 'unavailable'; reason: string; stale: boolean };
