# 3つのCLIに共通する会話操作（BASE、#2382）

> 旧版（v2026.*）用の文書。作り直し版（2.x）には当てはまらない。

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

### 同時保留の調査（F042-PROBE、#2477）

Codex 0.177.3とAntigravity 1.5.30のどちらも、#2391の同時保留を再現できる条件は未確定。調査の基準はmainの`21ddd802`（拡張2026.1213.22）。調査用worktreeの`read-task.mjs F042-PROBE`（計画revision 21）と、mainに統合済みのBASE（#2382）を照合した。両CLIの版表示を確認し、実機結果は上記の拡張2026.1213.12で採取した記録を再集計した。

| CLI・記録                  | 質問の到着（UTC／要求ID） | 最初の応答（UTC／要求ID） | 承認の到着（UTC／要求ID） | 応答から承認まで |
| -------------------------- | ------------------------- | ------------------------- | ------------------------- | ---------------- |
| Codex・`parallel.trace`    | 05:35:07.965／`5feceb66f` | 05:35:26.337／`5feceb66f` | 05:35:26.361／`6b86b273f` | +24ms            |
| Antigravity・`final.trace` | 05:33:31.381／`6b86b273f` | 05:33:38.394／`6b86b273f` | 05:33:38.417／`d4735e3a2` | +23ms            |

時刻は2026-12-13の中継で記録したCLI出力の受信時刻と、CLI入力へ応答を転送する直前の時刻。各行は1接続の1ターン内で、要求と応答を匿名化したRPC IDで照合した。IDは接続をまたいで比較できない。元のトレースには会話IDがないため、会話の同一性は当時の検証用画面と、各接続で送信した単一の`turn/start`または`session/prompt`から確認した。表の両試行では、画面に渡す前のCLI出力ですでに質問→回答→承認の順だった。

#### Codex 0.177.3

前回は検証プロファイルで`gpt-5.6-luna`、`read-only`、承認ポリシー`untrusted`、承認者`user`を指定し、検証プロセスに`--enable default_mode_request_user_input`を付けた。質問のRPCには`isBlocking: false`があった。同版の`request_user_input`はDefaultモードでもハンドラー内で回答を待つ。ツール実行側のロックはハンドラーの完了まで保持され、排他のツールと重なる呼び出しは待機する。トレースにはモデルがコマンド呼び出しを生成した時刻がないため、今回の承認がこのロックで待たされたか、回答後にモデルがコマンドを選んだかは判別できない。[App Server仕様](https://learn.chatgpt.com/docs/app-server)、[質問ハンドラー](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/tools/handlers/request_user_input.rs#L68-L90)、[ツール実行のロック](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/tools/parallel.rs#L337-L412)

`request_user_input_async`はモデルの対応ツール一覧に応じて公開され、同版のハンドラーは回答待ちのRPCを作らず、選択肢付きの`AgentMessage`を発行して戻る。非同期質問を依頼したとき、既定モデルの`async.trace`では承認だけが届き、上表の`parallel.trace`では構造化質問のRPCが届いた。依頼文だけではモデルが選んだツールを特定できない。このツール名を指定しても、質問RPCと承認RPCを初回応答前にそろえる手順は確保できていない。[ツールの公開条件](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/tools/spec_plan.rs#L1548-L1573)、[非同期質問ハンドラー](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/tools/handlers/request_user_input_async.rs#L129-L146)

承認が先に届いた例もある。同じモデルと承認設定でコマンドを先に指定した`read.trace`の単一ターンでは、05:36:56.378 UTCに承認（`5feceb66f`）が届き、05:37:15.862に拒否した。質問（`6b86b273f`）はその12ms後の05:37:15.874に届き、同じミリ秒に解決通知が届いた。この試行で画面から確認できたのは承認の選択と拒否までで、質問への回答記録はない（`read.log`）。この順序でも同時保留は確認できなかった。

拡張のstdio受信は個別のサーバー要求を非同期に処理する。アダプターは会話操作の処理中に届いた要求をその操作の完了まで保留することがある。有効なthread・turnに対して、質問と承認の応答待ちは別々に登録できる。[stdio受信](../src/appserver/connection.ts#L258)、[アダプター](../src/codex/conversationAdapter.ts#L601)、[応答待ちの登録](../src/appserver/chatSession.ts#L1043)

[#2481の追加計測](investigations/2481-codex-live.md)では、質問を先に依頼すると承認だけが届き、承認を先に依頼すると質問への回答から51.884ms後に承認が届いた。

#### Antigravity 1.5.30

`agy acp`の初期化で`clientCapabilities.elicitation.form`を通知した接続に、`elicitation/create`が届いた。ACPの許可要求は`session/request_permission`で、該当ツールは許可が出るまで開始できない。公開仕様からは、別ツールのフォームを先に出せるか、フォーム回答待ちの間に別ツールの許可を求められるかは確定できない。前回のトレースに、同じターンで承認が質問より先に届いた例は見つからなかった。受信の順序は分かったが、モデルの呼び出し順とCLI内部の待ちを判別できる記録はない。[AntigravityのACP接続](https://antigravity.google/docs/ide/extensions/acp/)、[ACPのツール許可要求](https://agentclientprotocol.com/protocol/v1/tool-calls#requesting-permission)

拡張のACP受信はフォームと許可要求を個別の非同期処理に渡す。同じセッションの有効なターンで、別の`toolCallId`、表示可能なフォーム、一回限りの拒否選択肢を持つ通常の許可要求なら、どちらが先でも要求ごとに応答待ちを登録できる。Mission Controlは両CLIから受けた質問と承認をIDごとに保持し、解決したIDを除く。受信から画面までの同時保留は上記の模擬結合で確認済み。[ACP受信と初期化](../src/antigravity/acp.ts#L135)、[アダプター](../src/antigravity/conversation.ts#L207)、[画面の要求一覧](../src/view/missionControlConversations.ts#L497)

#### Antigravityの新規2試行（F042-AGY-LIVE、#2482）

#2391のAntigravity分は再開を見送る。承認を先に依頼したAでは承認だけが届いた。質問を先に依頼したBでは回答送信直前から6.097ms後に承認が届いた。どちらも初回応答前の未解決要求は1件だった。#2477では質問への回答から23ms後に承認が届き、承認先着の例と会話IDの記録がなかった。

調査用worktreeで実行した`node docs/investigations/tool-survey-20261212/read-task.mjs F042-AGY-LIVE`の結果（revision 23）とmainの`8fbef370`、#2477を照合した。2026-12-14（日本時間）に次の手順で、拡張を介さず実CLIの標準入出力を観測した。

1. 試行ごとに一時的な専用ホームと空の作業フォルダーを用意した。既存の認証ファイルは読み取り専用で参照し、専用設定の`permissions.ask`に`command(*)`を指定した。[CLIの許可設定](https://antigravity.google/docs/permissions/)
2. `agy acp --disable-telemetry --log-file /dev/null`を起動し、ACP 1の初期化で`clientCapabilities.elicitation.form: {}`を通知した。A・Bともに版は1.5.30、`session/new`の`models.currentModelId`は`gemini-4-neon-high`、`modes.currentModeId`は`default`だった。許可ルール全体の適用結果は取得していない。両試行で`printf F042`の許可要求を確認した。
3. 各新規会話で`session/prompt`を1回だけ送った。`run_command`（`printf F042`の許可を求める）と`ask_user_question`（RedかBlueの単一選択フォーム）をAではこの順、Bでは逆順に指定した。同じメッセージで互いの結果を待たず各1回呼び、拒否後は再試行しないよう依頼した。
4. 最初の要求を保留し、後続を待つ上限を事前に20秒とした。質問には先頭の選択肢で回答し、承認は`reject_once`で拒否した。各要求の`sessionId`を新規会話と照合し、応答には受信したRPC IDを使った。

以下は各接続の計測開始からの経過時間（ms）。受信、標準入力への書き込み直前・直後、終了を同じ単調時計で記録した。A・Bは会話、Tは各接続で唯一のプロンプト、Rは要求のRPC ID、Cは`toolCallId`の別名。番号は接続内でのみ比較できる。承認は`session/request_permission`、質問は`elicitation/create`（form）を指す。

- **A/T（承認→質問を依頼、承認のみ）**。2618.478に送信開始。9053.480に承認R1/C1が届き、20000.440ms待って29053.920に拒否を送信（29053.984書き込み完了）。29062.292にC1が`failed`、29063.485に別のC2が`failed`で届いた。C2に対応する質問RPCは届かず、質問の取消とは判定できない。29069.718に`end_turn`、29102.141に接続終了。
- **B/T（質問→承認を依頼、回答後に承認）**。1902.596に送信開始。7802.679に質問R1/C1が届き、20000.525ms待って27803.204に回答を送信（27803.226書き込み完了）。27805.950にC1が`completed`。27809.301に承認R2/C2が届き、27809.350に拒否を送信（27809.378書き込み完了）。27811.887にC2が`failed`、27814.425に`end_turn`、27846.476に接続終了。

両試行とも取消通知はなく、ターン終了時の応答待ちは0件だった。`failed`はツールの状態で、拒否した承認の処理結果と要求の取消を区別した。モデルが呼び出しを生成した時刻は分からず、CLI内部で待機したかは特定できない。

依頼順を変えても応答前に2要求はそろわなかった。次は独立したツールの並行呼び出しを確認できるモデルまたはCLI版に変え、同じ条件で測る。同一会話・単一ターンで別IDの質問と承認が初回応答前に届き、両方が未解決の記録を得たら、下記のPC版VS Codeでの確認を再開する。

#### #2391の再開条件

1. **Codex**。モデルと版を固定し、構造化質問が届く上記の検証プロファイルを出発点にする。公開仕様や実CLIの未加工の出力で、同一thread・turnの別IDの質問RPCとコマンド承認RPCを応答前に発行できるモデル・版・操作を確認した時点で再開する。非同期のメッセージが届いたときはRPCかどうかを照合する。
2. **Antigravity**。フォーム対応を通知するACP接続と、無害なコマンドでも許可を求める検証環境を使う。前回の実効モデル・許可モードの値はトレースにないため、再開時に記録する。同一`sessionId`の1回の`session/prompt`で、選択式フォームと確認対象のコマンドを独立した操作として依頼できる版・操作を調べる。質問が先なら回答前に承認を、承認が先なら拒否前にフォームを待ち、先行要求が未解決の間に後続が届く証跡を得た時点で再開する。[許可の設定](https://antigravity.google/docs/permissions/)
3. **PC版VS Codeでの判定**。固定版の拡張を専用プロファイルと空の作業場所で起動し、変更を伴わない選択式の質問とコマンド（例は`printf F042`）を新規の検証会話に依頼する。CLIの版、モデル、実効設定と、同じ時計で採った両要求の受信時刻・RPC ID・会話とターンの対応・最初の応答の送信時刻を控える。別IDの両要求を最初の応答より前に受信した場合に限り、会話行の質問1件・承認待ち1件を撮る。質問だけに回答し、承認待ち1件が残った画面を記録してから拒否する。
4. **承認の同一性**。[Codex](../src/codex/conversationAdapter.ts#L664)も[Antigravity](../src/antigravity/conversation.ts#L274)も画面用に別のIDを発行する。検証用Webviewで同じ会話を選択したまま、`conversations`メッセージの`approvalId`が回答前後でともに存在して一致することを確認する。中継では質問への応答と最後の拒否をそれぞれ元のRPC IDに照合し、途中で承認の取消・解決や再発行がないことを確認する。公開する証跡には画面用とRPC用を区別した匿名ID、時刻、メソッド、件数を残す。

レビューでは`21ddd802`の接続処理と画面を使い、上記の模擬結合を質問先行と承認先行の両方で実行した。両CLIとも回答前後の画面用承認IDが一致し、質問への回答はRPC ID 0、最後の拒否はID 1だった。古い一覧を再送しても、`dec43365`の修正後は解決済みの質問が再表示されなかった。

実機証跡は前回の記録に限る。同時保留は両CLIとも未観測で、#2391の未完了2通りは引き続き未合格。

## 接続の契約テスト（#2442、#2839）

[契約テスト](../test/unit/conversationContract.test.ts)は、CLIからの通知と画面の操作を、同じ順序でClaude Code・Codex・Antigravityに与え、結果が一致することを確かめる。模擬にするのはCLIのプロセスだけで、各CLIの接続処理と[画面側](../src/view/missionControlConversations.ts)の処理は実物を使う（[テスト用の共通部品](../test/helpers/conversationContractRig.ts)）。実物のCLIは起動しないので、CLIの版ごとの通知の形は確かめられない。

テストは57件ある。3つのCLIに共通する14の場面を、CLIごとに1件ずつ確かめる42件と、下の「共通の場面のほかに確かめること」の15件。

共通の14場面は次のとおり。

- 開始で一時IDが確定IDに変わり、購読が付く
- 送った指示の本文と終了が、同じターンの通知として届く
- 応答中の追加送信と空白だけの送信を、CLIへ渡さない
- 承認の拒否は、CLIへ1回だけ届く
- 承認が2件並んだら、古い方から1件ずつ拒否する
- 承認が2件並び、新しい方だけが別の画面で解決したら、古い方を拒否できる
- 質問は、共通画面で答えられるCLIだけ回答欄を出し、選んだ答えを1回返す
- 別の画面で解決した承認には、もう応答しない
- 別の画面で答えた質問は、共通画面からも消える
- 中断すると、保留中の承認と、遅れて届いた本文と承認を出さない
- 購読を解除しても会話は残り、再開すると新しい購読で続きを送れる
- 購読し直すと、前の購読の承認IDでは拒否できない。承認が待ち続けるCLIでは、新しいIDで届く
- 対象・版・ターン・購読・承認のどれかが違う要求は、CLIへ何も送らずに断る
- 応答の途中でCLIが終わると登録が消え、その後の操作は何も送らない

CLIごとの差として認めるのは、次の3つだけ。どれも文書に書いてある。

- 本文の通知: CodexとAntigravityは断片ごとに通知する。Claude Codeは最終応答をまとめて通知する（[Claude Codeの会話接続](claude-conversation.md)の「送信」）
- 質問への回答: CodexとAntigravityは共通画面で答えられる（上の「会話行の質問と承認待ち」）。Claude Codeは質問も承認として届き、共通画面でできるのは拒否だけ（[Claude Codeの会話接続](claude-conversation.md)の「拒否」と、表の下の説明）
- 中断と購読解除のときに待たせている承認: CodexとAntigravityは、CLIへ取り消しを返す（[Codexの会話接続](codex-conversation-operations.md)と[Antigravityの会話操作](antigravity-conversation.md)の「中断」「購読解除」）。Claude Codeは返さない。中断すると、承認は共通画面と通常タブの両方から消える。購読を解除しても承認は通常タブで待ち続け、購読し直すと新しい承認IDで届く（[Claude Codeの会話接続](claude-conversation.md)の「中断」「購読解除」）

共通の場面のほかに確かめること（15件）。

- Claude Codeだけにある、通常タブとの共有（7件）
  - 共通画面から送ったターンを通常タブで中断すると、保留中の承認も消える
  - 通常タブから始めたターンの承認は、通常タブで中断すると消え、次の承認を拒否できる
  - 共通画面で中断した後に、通常タブから始めたターンの承認も拒否できる
  - 購読を解除している間に通常タブで決着した承認は、購読し直しても出ない
  - 通知を画面へ渡せなくても、残りの承認を外し、終わったプロセスの登録を消す
  - 共通画面から送ったターンでも、通知を渡せないまま終わったプロセスの登録を消す
  - 本文の通知を画面へ渡せなくても、ターンの終了は届き、次の指示を送れる
- CodexとAntigravityで、別の会話の本文をこの会話へ出さない（各1件）
- Antigravityだけにある、会話の保存先の空きの警告（6件、[#2856](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2856)）
  - 空きがほとんど無ければ、送信は止めずに警告を1回知らせ、応答の後も出し続ける
  - 応答の途中で空きが無くなったら応答の後に出し、空きが戻った後の送信で消す
  - 遅れて届いた古い測定の結果で、新しい結果を上書きしない
  - 購読を解除しても警告は残り、その間に終わった応答の分は再開で測る
  - Claude CodeとCodexでは空きを測らず、警告も出さない（各1件）

2026-12-25に、v2026.1225.19で当時の51件すべてが通った。実物のCLIを使った確認と、VS Codeの画面を開いた確認はしていない。

修正前の`742e1f3c`では、Claude Codeの9件が不合格だった。起きていたのは次の4つで、[#2839](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2839)で直した。

- 通常タブで決着した承認や質問、通常タブで中断したターンの承認が、共通画面に残った
- 2件並んだ承認は、新しい方しか拒否できなかった
- 共通画面で一度中断すると、その後に通常タブから始めたターンの承認が出なかった
- 通知を1件画面へ渡せないと、残りの通知や、終わったプロセスの登録の解除が止まった

```bash
npx vitest run --maxWorkers=1 test/unit/conversationContract.test.ts
```
