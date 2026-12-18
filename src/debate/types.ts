/** 議論（Issue #2622）の依頼と受付の結果。MCPサーバーとも共有するため、他に依存しない。 */

/** モデルの段。`top`は設定の組のまま、`deep`は役割ごとの対応表の`deep`の段のモデル。 */
export type DebateTier = 'top' | 'deep';

export interface DebateRequest {
  topic: string;
  context?: string | undefined;
  tier?: DebateTier | undefined;
  roundLimit?: number | undefined;
}

export type DebateStartResult =
  { accepted: true; debateId: string } | { accepted: false; reason: string };
