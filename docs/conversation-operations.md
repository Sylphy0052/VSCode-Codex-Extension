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

## Mission Controlの接続（CORE、#2384）

「セッション」のInboxで「会話の接続」を開き、登録済みの会話を選ぶ。既存の履歴一覧とは独立している。操作できないボタンには「未対応」か「権限不足」と表示する。登録がないときはCLIを起動しない。

### #2385〜#2387で接続する手順

1. 各CLIの接続処理は[拡張ホスト](../src/extension.ts)の`missionControl.conversations.register(state, adapter, reload)`に会話ごとに登録する。[登録口](../src/view/missionControlConversations.ts)は`ConversationState`と`ConversationAdapter`を受け取る。`reload(target)`はその対象の現在の版を同期的に返す。読み出せない場合は例外を投げる。登録時には対象の環境、アカウント参照、ウィンドウ、作業場所、起動世代をホスト側で確定させる。
2. 接続処理は対象の会話で確認できた操作だけを`supported`にする。開始時は一時IDで登録し、成功応答の`data.sessionId`で確定する。通知には確定した対象と購読IDを付ける。COREは同じ購読で同じ版の通知を1回だけ表示する。別々の通知には増加する版を付ける。
3. 接続を破棄する前に登録の戻り値の`dispose()`を呼ぶ。再起動時は世代を更新して登録し直す。画面の切替や再読込でも待機を取り消し、元の購読を解除する。CLIのターンを止めるには別途「中断」を使う。

[画面](../src/webview/missionControl/conversationControls.tsx)から[Bridge](../src/webview/missionControl/bridge.ts)を通じて登録キー、期待する版、操作名、送信時の本文を渡す。ホストは登録から対象を引き、承認・ターン・購読のIDを補う。要求IDはホストが発行する。60秒間応答がなければ自動再送せず、下書きを残す。「再読込」で版と対応状況を確認できる。下書きは開いている画面内だけに保存する。

### CHECK8用の確認記録（2026-12-13）

基準はmainの`5ba165a1`、拡張の版は2026.1213.2。既存の[VS Codeモック](../test/mocks/vscode.ts)でMissionControlViewManagerを開き、webviewの送受信をcreateBridgeにつないだ。画面部品はjsdomで描画した。3つの模擬アダプターに同じ会話ID、環境、アカウント参照、ウィンドウ、ルート、世代1、初期版0を設定した。切替順はClaude Code→Codex→Antigravity→Claude Code。

| 模擬操作                                                           | 期待結果と実測（3接続とも一致）            | 判定 |
| ------------------------------------------------------------------ | ------------------------------------------ | ---- |
| 下書きの送信に`denied`を返す                                       | 権限確認を案内し、各接続の下書きが残った   | 合格 |
| 送信時に接続が切れてPromiseが失敗する                              | `failed`を表示し、各接続の下書きが残った   | 合格 |
| 送信後に会話を切り替え、元の成功応答と古い画面状態を届ける         | 切替先で応答前後の画面状態の差は0件        | 合格 |
| 再開後に同じ出力を2回、旧世代の通知を1回届け、送信要求も重複させる | 出力は1回、旧世代の適用と追加送信は各0件   | 合格 |
| 切替後に元の購読から通知する                                       | 解除先は元の接続で、切替先の出力は空のまま | 合格 |

追加の模擬確認では、再読込で版10に更新した後に旧要求が成功しても、版10と下書きを維持した。登録破棄後も下書きを読み出せた。世代2で再登録すると世代1の応答は反映されず、版0のままだった。未対応の開始要求は実行0回。別接続の応答は`stale`となり、版0と下書きを維持した。開始に対応する接続では「開始」を押し、応答前の通知が確定IDへの切替後に表示された。

実機ではClaude Code 2.1.346、Codex CLI 0.177.3、agy 1.5.30の版表示のみ確認した。各CLIの実接続は#2385〜#2387の登録後に確認する。今回の検証指定は模擬応答の確認と実接続の観測に限られるため、単体・静的検査とVS Code統合は未実施。CHECK8で検証の実行が指定された時点で確認し、実機の24通りと区別して記録する。
