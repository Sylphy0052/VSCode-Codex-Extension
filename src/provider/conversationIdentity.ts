/**
 * 会話の実行先とアカウントの表示（Issue #2403）の型。webviewからも読むので、Node専用の部品
 * （identity.tsが使うuntrustedText.tsなど）を読み込まないよう型だけを置く。
 */
export interface ConversationIdentity {
  /** 確認できた表示名。無ければ`undefined`（「未確認」と表示する）。 */
  displayName: string | undefined;
  /** 実行環境と作業場所の表示（`ローカル`・`WSL`など）。 */
  rootLabel: string;
  /** 表示名を確認できたか。`displayName`が有るときだけ真（webviewが「未確認」の分岐に使える）。 */
  verified: boolean;
  /** 表示名を確認した時刻（ms）。未確認なら`undefined`。 */
  verifiedAt: number | undefined;
}
