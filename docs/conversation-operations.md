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
3. 接続を破棄する前に登録の戻り値の`dispose()`を呼ぶ。再起動時は世代を更新して登録し直す。別の行に移ると元の購読を解除する。開始・再開の応答待ちに移った場合は、元の登録に確定した会話IDと版を残し、開通した購読を解除する。応答前に元の行へ戻っても、待機中は二重に開始できない。再読込や選択解除で待機を取り消した場合は、遅れて開通した購読の解除だけを行う。CLIのターンを止めるには別途「中断」を使う。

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

### 開始応答前に行を切り替えた場合の再確認（F5）

拡張2026.1213.3のCOREと、#2451のCodex接続（`71e93f97`）を模擬サーバーにつないだ。修正前（`f9e508ea`）は、開始応答の前に別行に移ると元の登録が`new-1`・版0のまま残り、再開は`stale`になった。

修正後は、別行で応答を待つ、応答前に元の行へ戻る、戻ってもう一度開始を求める、の3通りを確認した。いずれも元の購読を1回解除し、確定ID`A`・版1で再開して版2になった。模擬アダプターで再読込と選択解除も確認した。どちらも遅れて開通した購読を1回解除し、画面と登録に応答を適用しなかった。

## 会話行の質問と承認待ち（F042、#2391）

「質問」「承認待ち」を選ぶと、その会話で選んだ種類のうち最も古い未処理項目を開く。[件数の集計](../src/provider/pendingByKind.ts)では、会話と種別が同じ要求IDを重複して数えない。Claude Codeは通常タブの保留一覧、CodexとAntigravityは[購読中の接続](../src/view/missionControlConversations.ts)で選択時に照合する。

### PC版VS Codeでの実機記録

2026-12-13の実行回`3f17c202`で、拡張2026.1213.12（`3990ca08`）をLinux版VS Code 1.150.0の拡張開発ホストで動かした。Xvfb上でPlaywrightを使って会話行を操作し、画面の件数とCLIの送受信順を照合した。以下のIDは同じ接続内で要求を区別するためのハッシュの先頭9桁。

- **Claude Code 2.1.346**（`parallel.trace`）はReadを要確認に設定した。Read（`f4f2f4792`）とAskUserQuestion（`121eb259f`）が同じ行に各1件ある状態で質問だけに回答した。応答は後者だけで、承認待ち1件が残った。
- **Codex 0.177.3**（`parallel.trace`）は検証プロセスで`default_mode_request_user_input`を有効にし、`gpt-5.6-luna`を指定した。`item/tool/requestUserInput`（`5feceb66f`）に回答した24ms後に`item/commandExecution/requestApproval`（`6b86b273f`）が届いた。承認待ちを選んで拒否し、残りは0件になった。既定モデルで試したときは構造化質問が届かなかった。
- **Antigravity 1.5.30**（`final.trace`）はACPのフォームに対応する接続で、`elicitation/create`（`6b86b273f`）に回答した23ms後に`session/request_permission`（`d4735e3a2`）が届いた。承認待ちを選んで拒否し、残りは0件になった。

別画面で回答し、解決通知後、一覧の再描画前に質問を各1回選び直した。3接続とも古い回答欄の再表示は0回、更新後の質問は0件だった（`alternate.log`、`alternate.trace`）。Claude Codeは通常タブを使った。CodexとAntigravityは検証用の別ウィンドウから中継を通して実CLIの同じ要求に回答した。別のVS Codeプロセスからの回答は未確認。

### 模擬結合の記録

実行回`61369c37`では、CodexとAntigravityの各接続処理に、同一会話の質問（ID 0）と承認（ID 1）を応答前に2回ずつ届けた。COREで集計し、JSDOMで[会話行](../src/webview/missionControl/app.tsx)の質問を開いて回答した。

1. 質問1件・承認待ち1件から、ID 0だけに1回回答した。承認待ち1件が残り、同じ承認を選べた。重複通知で件数は増えなかった。
2. 回答前の一覧を強制的に再送すると質問件数は一時的に戻った。その質問を選び直すと古い回答欄を開かず、承認待ち1件に更新した（`combined-reselect.log`）。
3. 自画面で回答、別経路で解決、中断の3通りを各接続で確認した。別会話、別窓、旧世代、旧購読、古い版、重複、解決・取消後の遅延回答による誤適用は0件だった（`contract.log`）。
4. [共有一覧の読み取り](../src/view/pendingItem.ts)では3形式とも2件中2件を取り込んだ（`replay.log`）。Antigravity形式の共有ファイルを使った実行回`3f17c202`の模擬でも、同じ会話ID・要求IDの2窓に各1件ずつ質問と承認が表示され、質問を除いた窓だけ承認1件になった（`final.log`）。

CodexとAntigravityの実機では、回答前に両要求がそろう条件を確認できていない。両方が届く版または手順で、回答前後の行と要求IDを再確認するまで#2391をOpenで残す。
