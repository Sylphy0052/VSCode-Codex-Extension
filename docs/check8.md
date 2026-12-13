# CHECK8の受入判定（2026年12月13日）

**判定は保留。** [#2396](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2396)で実機合格を求める21通りのうち、20通りが合格し、F134×Antigravityが不合格だった。残り3通りは、個別の実機操作と模擬結合で合格した2通りと、対象外・未検証の1通り。当初の目標だった実機24通りの全合格には達していない。

## 8機能×3CLI

[検証したmain](https://github.com/Sylphy0052/VSCode-Codex-Extension/commit/14f45290d4a53d59cfb4c419c859741deba91e4f)はT8・T11取り込み後の`14f45290`。Ubuntu 22.04、Linux版VS Code 1.150.0、拡張2026.1213.17、Node.js 24.19.0、Git 2.34.1を使用。Xvfb上でPlaywrightから拡張開発ホストのMission Controlと通常タブを操作した。各欄は実機での操作結果を示す。例外を再現するために模擬した部分は後述する。

| 機能              | Claude Code 2.1.346            | Codex 0.177.3                    | Antigravity 1.5.30               |
| ----------------- | ------------------------------ | -------------------------------- | -------------------------------- |
| F140 Git操作      | 合格・AとBを分離               | 合格・AとBを分離                 | 合格・AとBを分離                 |
| F207 Advisor      | 合格・再開後も相談             | 合格・再開後も相談               | 合格・再開後も相談               |
| F134 Git件数      | 合格・1ファイル、1コミット     | 合格・1ファイル、1コミット       | **不合格・会話行なし**           |
| F042 質問と承認   | 合格・質問1件と承認1件→承認1件 | 個別実機合格・同時保留は模擬合格 | 個別実機合格・同時保留は模擬合格 |
| F046 未読通知     | 合格・1番目に移動              | 合格・3番目に移動                | 合格・2番目に移動                |
| F054 復帰と履歴   | 合格・同じPID→終了後は履歴     | 合格・同じPID→終了後は履歴       | 合格・同じPID→終了後は履歴       |
| F076 プリセット   | 合格・manual→plan              | 合格・on-request→untrusted       | **対象外・未検証**               |
| F156 提供元の状態 | 合格・未取得→取得成功          | 合格・未取得→取得成功            | 合格・公式情報源なしと表示       |

実行回は`a8f087cc-832c-4216-976b-ed0a4111c160`。以下のログ名は検証端末の一時記録を識別するためのもの。再確認に必要な入力、観測値と判定を本文に残す。会話IDはSHA-256の先頭10桁で示す。

## 今回の不合格と再開条件

F134（[元のIssue](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2390)）で、同じ作業場所に空のCodexタブと3CLIの応答済みタブを開いた。接続候補には3CLIがあり、Antigravityの応答へも移動できた。会話一覧はCodexが2行、Claude Codeが1行、Antigravityが0行で、Antigravityの件数と一覧を開けなかった（`common.log`の56〜89行、`pc-common/mc.png`）。

[共有する会話](../src/extension.ts#L1806-L1825)はCodexとClaude Codeの2種類。[Git集計](../src/view/missionControlView.ts#L360-L367)はその一覧だけを受け取り、[件数とリンク](../src/webview/missionControl/app.tsx#L2542-L2602)を会話行に表示する。共通接続から開くF140のGit画面では未送信の一覧を確認できない。

F134担当の後続修正がmainに入ったら、その版を固定し、次のGit条件でAntigravityの行、件数、両リンクの内容を照合する。他の2CLIでも同じ操作を繰り返し、結合版の検査と未解決medium以上の確認を終えてから判定を更新する。

### Gitの操作前後

- F134。追跡先より1コミット進めた作業ツリーで、同じ`same`にステージ済みと未ステージの変更を作った。Gitは`MM same`、ahead 1。Claude CodeとCodexの一覧は変更が`same`だけ、未送信が`f3dfbc7 ahead`だけだった。操作後もindexは`staged`、作業ファイルは`unstaged`。別の作業ツリーで初回コミット前→追跡先なし→追跡先と同じHEADにすると、変更1件を維持し、未送信は理由付き取得不能→理由付き取得不能→0件になった（`edge.log`）。Gitの履歴取得失敗は実Gitと模擬画面で再現し、変更3件を保持した（`probe.cjs.log`）。
- F140。2つのworktreeで同名の`same`を`base`から`edit-A`と`edit-B`に変更。Aの確認後にBへ移り、古い確認を実行すると再選択を求められた。両indexはbaseのまま。Bをステージ→Aに復帰してステージ→Aだけ解除すると、indexは順に（base、edit-B）→（edit-A、edit-B）→（base、edit-B）。Aでブランチを作成しmainへ戻した後、競合する切り替えはmainで停止した。全段階で両作業ファイルを保持した。3CLIの開始時HEADは表の順に`83755f72ce`、`181ac2f9a5`、`e02660a2e4`（`f140/e-*.log`）。

## 会話の操作前後

### F207 作業中の相談

専用プロファイルで`agent.autoHandoff.enabled=false`、相談上限2回、期限60秒、実Copilotの相談先は`gpt-4o-mini`。3CLIとも単純な依頼には相談なしで`S11OK`を返し、1回目の相談で`S11A`、購読解除後に同じ会話を再開して`S11C`を返した。送信内容を毎回確認し、作業フォルダーは0ファイルのまま。次の値は開始→単純な依頼→相談→再開→再相談の会話の版（`consult.log`）。

| 接続        | 会話ID       | 版           |
| ----------- | ------------ | ------------ |
| Claude Code | `5fec8c0da2` | 1→4→7→8→11   |
| Codex       | `4da72471ac` | 1→6→22→23→37 |
| Antigravity | `c4837f7d2a` | 1→4→7→8→11   |

[先行実機の並行相談・期限・上限](advisor-check8.md)も照合した。今回の結合版での追加確認は次のとおり。

- Claude Code。[取り込み待ち中の中断](../test/unit/claudeStreamSessionExitRelease.test.ts#L311)でエコーと中断応答を両順序で模擬。中断1件と後続入力の完了1件（入力7）を記録した。
- Codex。HTML報告を有効にして応答を3分割し、2番目だけを購読解除中に届けた。再購読で購読IDが変わり、旧相談は停止したまま。画面に2番目の断片は出ず、報告の保存先に全3断片が1回届いた。完了通知は2回送った。接続と保存先を模擬し、HTMLファイルの生成はこの検査に含めていない（`t6-core.log`）。
- Advisorの承認を2件並行して一方を中断すると、他方だけ許可された。Codexの不正入力10件、Antigravityの8件、各6種類の中断・重複・旧要求などで誤許可0件（模擬、`approval.log`）。

### F042 質問と承認

- Claude Code（`8e7d0a9a8a`）。Readに確認を設定してAskUserQuestionと同時に依頼した。会話行で質問と承認が各1件→質問を選んで回答→承認のみ1件。
- Codex。検証プロセスだけで`default_mode_request_user_input`を有効にし、`gpt-5.6-luna`を指定。並行依頼では承認のみ届いたため、別々に確認した。`3d3f5fdec1`で承認を選択・拒否して0件、`058954f706`で構造化質問に回答して0件。
- Antigravity（`33a1dd87c4`）。ACPの質問1件に回答した後に承認1件が届き、選択・拒否して0件。以上は`f042/attempt2.log`と`f042/question.log`。
- 別画面での解決。Claude Codeは通常タブ、CodexとAntigravityは同じ実CLIの要求に回答する検証用の別ウィンドウを使った。解決後かつ再描画前に各1回選び直し、古い回答欄が開いた回数は各0回。3CLIとも質問0件で購読を維持した（`f042/alternate.log`）。
- CodexとAntigravityの模擬結合。各接続処理からCORE、会話行、回答欄まで通し、同一会話の質問ID 0と承認ID 1を各2回通知した。表示は各1件、回答はID 0に1回だけ、ID 1の承認は1件残った。古い一覧を再送しても質問は復活しなかった（`combined.log`）。[先行記録](conversation-operations.md#模擬結合の記録)の一時再表示は`dec43365`で解消済み。

### F046 未読通知とF054 復帰

- F046。背面の通常タブへCodex→Antigravity→Claude Codeの順に固有の文字列を受信。最新の未読を開くキー、コマンドパレット、キーの順で、`OKCLAUDE789`→`OKANTIGRAVITY789`→`OKCODEX789`の発言へ移動した。4回目は移動なし（`common.log`）。同じID、閉鎖時の未読維持、別タブへの誤移動防止は[模擬試験](../test/unit/unreadNotifications.test.ts)で確認した。
- F054。履歴から同じ会話に2回復帰し、表示直前に検証用プロセスを終了させると「履歴を開く」に変わった。依頼と回答の両方を表示した。別試行では稼働中に画面を閉じて開き直した。3CLIとも再起動と再送信は0件（`f054/e-*.log`、`f054/reopen-*.log`）。

| 接続        | 連続復帰時のPID→終了後 | 画面を開き直す前後のPID | 操作回数                         |
| ----------- | ---------------------- | ----------------------- | -------------------------------- |
| Claude Code | 1874112→終了           | 1898942→1898942         | user 1回                         |
| Codex       | 1861032→終了           | 1904454→1904454         | thread/start、turn/start各1回    |
| Antigravity | 1884101→終了           | 1910190→1910190         | session/new、session/prompt各1回 |

## 起動設定と提供元の状態

- F076。無効なeffortは両CLIともmedium。プレビュー後に権限を狭めると理由が表示され、再確認まで旧設定での起動と初回送信はともに0件。再確認後は各1回送信した。Claude Codeはsonnet、manual→plan、sandbox指定を除外。起動引数と初期通知でplanと`claude-sonnet-5-5`を確認した。Codexは`gpt-6.3-astra`、on-request→untrusted、workspace-write→read-only。thread/startの応答とturn/startで照合した（`f076/stay.log`、`f076/e-codex.log`）。
- F156。Claude CodeとCodexは未取得から公式情報を取得し「障害の報告なし」と表示した。検証用ホストで次の取得に通信断、401、時刻欠落を順に注入し、取得理由だけが変わった。状態と観測時刻（JSTの18:02:28、18:02:29）は変わらなかった。Antigravityは公式情報源なしのため照会ボタンがなく、全段階で「確認不能」だった。確認対象は提供元の状態欄で、CLIの稼働保証ではない（`f156/pc.log`）。

## 結合版の検査

- `npm run check`でlint、書式、型検査に合格。初回の単体は9,971件合格、2件失敗、1件スキップ。画像生成のログ試験が5秒を超え、検証コマンド中断後の孫プロセスが3秒以内に終了しなかった。関連5ファイルの45件が通り、制限時間を変えずに`npm test -- --maxWorkers=2`で9,973件合格、失敗0件。CPUを2個に絞って一括検査も再実行し、`taskset -c 8,9 npm run check`で同じ件数と`ALL PASS`を確認した。既定で無効な[別機能の実機試行](../test/unit/optimizeRealEngine.test.ts)1件は未実施。
- 接続契約。3CLIでそれぞれ会話IDを同じ値にして、開始→送信→承認を2回拒否→中断→購読解除→再開→旧要求を再度拒否の順に模擬した。各接続で拒否1回、中断1回、購読IDの更新1回を確認した（`parity.log`）。Claude Codeでは中断後の遅延回答は出ず、再開後の新しい回答だけ表示した。Codex・Antigravityは自画面で回答、別経路で解決、中断の3通りずつを模擬した。別会話、別窓、旧世代、旧購読、古い版、重複、取消後の誤適用は試験内で0件（`contract.cjs.log`、`t6-core.log`、[共通の受付試験](../test/unit/conversationOperations.test.ts)）。`npm run test:external-cli`はCodexのthread/start 1件合格。
- VS Code統合。模擬CLIで当初83件合格、3件失敗。下書きのSHAと差分ID、履歴再開時のメッセージング設定、fork先の事前採番を検査するよう[Codex](../test/integration/chatCodexThreadFlow.test.ts)と[Claude Code](../test/integration/chatClaudeThreadFlow.test.ts)の期待値を更新した。`npm run build:integration`でビルドし、更新後は`npm run compile:integration`で再コンパイル。Xvfbで[リポジトリ設定](../.vscode-test.mjs)を読み、導入済みのVS Codeと短いIPCパスを指定して全86件合格（`it-updated.log`）。

## 次のrunに残す条件

- [#2391](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2391)はOpen。CodexとAntigravityで、同じ会話の質問と別IDの承認が回答前にそろう版・手順を確保する。質問だけに回答して承認1件が残ることを実機で確認し、要求IDと前後の画面を残す。
- [#2394](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2394)はOpen。agy 1.5.30では会話作成前の設定照会が未対応。ACPが対応を通知し、起動前にモデル、思考レベル、モード、承認方針、sandboxの実効値が取得できる版で再開する。
