// 成果物プレビューの要求と応答。画面からパスは渡さず、snapshotと番号で指す。
export type ArtifactRequest =
  | { op: 'list' }
  | { op: 'open'; snapshot: string; index: number }
  | { op: 'reload'; editorRef: string };

export type ArtifactKind = 'markdown' | 'raster' | 'svg';
export type ArtifactSource = 'git' | 'editor' | 'conversation';

export interface ArtifactEntry {
  /** 作業ルートからの相対パス。表示用。 */
  path: string;
  kind: ArtifactKind;
  sources: ArtifactSource[];
}

export interface ArtifactList {
  snapshot: string;
  entries: ArtifactEntry[];
  /** 一覧に出せなかった範囲の説明。 */
  notes: string[];
}

export type ArtifactResult =
  | { kind: 'list'; list: ArtifactList }
  | { kind: 'opened'; editorRef: string; path: string; mode: 'standard' | 'sandbox' }
  | { kind: 'reloaded'; editorRef: string; path: string }
  /** 開けない・版が違う・消えた。理由と元の場所を持つ。 */
  | {
      kind: 'unavailable';
      path: string;
      reason: string;
      stale: boolean;
      /** プレビューがすでに閉じられている。 */
      closed?: boolean;
    };

export interface ArtifactUpdate {
  editorRef: string;
  path: string;
  /** `ok`は読めない・更新ありの状態から元の版に戻ったこと。 */
  state: 'stale' | 'missing' | 'unreadable' | 'closed' | 'ok';
  /** 読めない理由（unreadable・missingのとき）、または閉じた理由（closedのとき）。 */
  reason?: string;
}
