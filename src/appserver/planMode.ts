/**
 * Codex画面のPlan mode。
 *
 * app-serverには**Plan modeそのものが無い**。`ThreadSettings` に `collaborationMode`
 * （`plan` / `default`）はあるが、それを設定するメソッドは92あるClientRequestのどれにも
 * 無く、`ModeKind` の説明も「TUIが起動するときの初期モード」となっている。
 *
 * 代わりに `turn/start` の `sandboxPolicy` と `approvalPolicy` で作る。読み取り専用の
 * サンドボックスに落とせば、**プロンプトではなく権限でファイル変更を止められる**
 * （実測: 「plan.txtを作れ」に対し「権限が読み取り専用のため作成できません」と答え、
 * ファイルは作られなかった）。承認を `never` にするのは、書き込みの失敗がサンドボックス
 * 脱出の承認要求へ化けて、そこで許可すると読み取り専用でなくなるため。
 *
 * TUIの `/plan` は計画を促す指示も入れるが、`turn/start` に指示を差し込む口は無い
 * （`developerInstructions` は `thread/start` のみ）。**指示は足さない**。ユーザーが
 * 送った文面をそのまま送る。
 */

/** ターンへ載せる権限。app-serverの形をそのまま持つ。 */
export interface TurnPolicy {
  /** `AskForApproval`。文字列にもオブジェクトにもなる。 */
  approvalPolicy: unknown;
  /** `SandboxPolicy`。`{ type: 'workspaceWrite', ... }` のような形。 */
  sandboxPolicy: unknown;
}

/**
 * Plan mode 中の権限。
 *
 * `turn/start` の指定は「このターン以降」に効く。つまり一度これを送ったら、
 * 抜けるときに明示的に戻さないと読み取り専用のままになる（戻し方は `turnPermissions.ts`）。
 */
export const PLAN_POLICY: TurnPolicy = {
  approvalPolicy: 'never',
  sandboxPolicy: { type: 'readOnly' },
};
