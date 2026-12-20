// 担当CLIの交代の要求と応答（Issue #2428）。作業フォルダーと版は拡張が持ち、画面からは受けない。

export type TakeoverProvider = 'claude' | 'codex' | 'antigravity';

/** 交代元の会話。Antigravityの会話もMission Controlの会話と同じ形で指す。 */
export interface TakeoverTarget {
  windowId: string;
  provider: TakeoverProvider;
  threadId: string;
}

/** 利用者が編集して承認する要約。 */
export interface TakeoverSummary {
  goal: string;
  progress: string;
  remaining: string;
  changes: string;
}

export type TakeoverRequest =
  | { op: 'status' }
  | { op: 'draft' }
  | { op: 'transfer'; draftId: string; destination: TakeoverProvider; summary: TakeoverSummary }
  | { op: 'cancel' }
  /** 後任が止まったことを確かめ直す。 */
  | { op: 'recheck' }
  /** 渡した担当をこの会話へ戻す。 */
  | { op: 'release' };

export interface TakeoverDestination {
  provider: TakeoverProvider;
  label: string;
  /** 実行先とアカウント。 */
  where: string;
}

export interface TakeoverDraft {
  id: string;
  summary: TakeoverSummary;
}

export interface TakeoverView {
  place: string;
  destinations: TakeoverDestination[];
  /**
   * - `idle`: 交代していない
   * - `running`: 交代の途中
   * - `unconfirmed`: 失敗したが、後任の停止を確かめられていない
   * - `moved`: 担当を渡した
   * - `void`: 引き継ぎが成立しなかった後任
   */
  state: 'idle' | 'running' | 'unconfirmed' | 'moved' | 'void';
  /** 途中の段階。 */
  step?: string | undefined;
  /** 直前の交代の結果。 */
  outcome?: string | undefined;
}

export type TakeoverResult =
  | {
      kind: 'view';
      view: TakeoverView;
      draft?: TakeoverDraft | undefined;
      message?: string | undefined;
    }
  | { kind: 'unavailable'; reason: string };
