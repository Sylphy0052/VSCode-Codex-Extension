// プレビュー用ポートの要求と応答（Issue #2410）。画面からURLは渡さず、snapshotと番号で指す。
export type PreviewRequest = { op: 'list' } | { op: 'open'; snapshot: string; index: number };

export interface PreviewItem {
  port: number;
  uri: string;
  verified: boolean;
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
  | { kind: 'opened'; uri: string }
  | { kind: 'unavailable'; reason: string; stale: boolean };
