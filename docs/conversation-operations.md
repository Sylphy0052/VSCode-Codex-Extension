# 3つのCLIに共通する会話操作（BASE、#2382）

COREとCLAUDE・CODEX・AGYは[会話操作の型と照合処理](../src/provider/conversation.ts)を使う。[模擬例](../test/unit/conversationOperations.test.ts)では、同じ会話IDと要求IDを使う別の接続先から応答が先に届く場合も確認できる。

## 要求から応答まで

1. COREはホストで接続先、環境、アカウント参照、会話IDを解決する。これが`ConversationRef`で、ウィンドウ、ルート、起動世代を加えると`ConversationTarget`になる。アカウント参照にはホストで引ける識別子だけを使う。再起動したら世代を更新する。
2. ホストは画面から受けた値の構造、操作内容、権限を検証する。操作ごとに一意の`requestId`を発行し、`ConversationRequest`とホストが保持する現在の対象・版、接続先のアダプターを`prepareConversationRequest`に渡す。対象と版が一致し、接続時にその操作を`supported`と確認できた場合だけ、アダプターの`execute`を1回呼ぶ。
3. 各CLIの担当は`ConversationAdapter`を実装し、通知は`ConversationEvent`、応答は`ConversationResult`に変換する。操作の追加時は`ConversationOperations`に入力と成功時の出力の組を追加する。未確認の操作は`capabilities`から省く。
4. COREは要求ごとに保持した`accept`に応答と適用直前の状態を渡す。要求ID、操作、対象が一致し、現在の版が要求時のままで、応答の版がそれ以上なら1回だけ結果を返す。`undefined`なら適用しない。開始時は一時IDを要求と応答の両方に使い、成功時に限り`nextTarget`の会話IDが確定IDに変わる。
5. 取消・画面切替・破棄時は`cancel()`で待機を終える。開始・再開で得た購読は対象と購読IDで区別し、不要になったら元の対象へ`unsubscribe`を送る。`cancel()`自体はCLIの処理を中断しない。

未確認・未対応（`unsupported`）なら接続先の対応状況、権限不足（`denied`）なら権限を確認する。版違い、取消、タイムアウト、失敗（`stale`、`cancelled`、`timeout`、`failed`）では状態を読み直す。変更が反映されたか不明なときに自動再送しない。

## 確認した範囲

- 模擬検証ではClaude Code、Codex、Antigravityが同じ会話IDを持つ場合に、各接続先の正しい応答だけを1回受け付けた。別会話、旧世代、重複、取消後の遅延応答の誤適用は各0件。未知の接続先は拒否した。
- 履歴の`AgentProvider`、`ProviderId`と既存画面の`McProvider`は従来どおりCodexとClaude Codeの2種類。会話操作は[SessionProvider](../src/orchestrator/sessionBridge.ts)を使う。既存形式の履歴、プリセット、モデル設定の読み出しは次の単体テストで確認した。
- VS Codeの画面接続と3つのCLIの実機動作は未確認。模擬例での対応可否は実機の対応状況を示さない。

```bash
npm test -- test/unit/{conversationOperations,sessionMessaging,sessionStore,claudeSessionStore,sessionPresets,sessionModelSettings,providerRegistry}.test.ts
```
