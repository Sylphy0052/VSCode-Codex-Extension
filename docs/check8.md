# CHECK8の受入判定（2026年12月13日）

> 旧版（v2026.*）用の文書。作り直し版（2.x）には当てはまらない。

**実機確認が必須の21通りはすべて合格。** [#2396](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2396)で定めた残り3通りのうち、F042のCodexとAntigravityは個別の実機操作と同時保留の模擬結合で合格。F076のAntigravityは対象外・未検証。24通りすべての実機合格とは数えない。

残りの44機能を含む全52機能の結果は、[総合検証の結果](verify-2441.md)にある。

## 8機能×3CLI

[固定したmain](https://github.com/Sylphy0052/VSCode-Codex-Extension/commit/9af5c1413c846f3ea1fce6f6bdc3d6b29e1d47f7)は`9af5c141`（拡張2026.1213.20）。T8・T11取り込み後の[前版](https://github.com/Sylphy0052/VSCode-Codex-Extension/commit/14f45290d4a53d59cfb4c419c859741deba91e4f)は`14f45290`（2026.1213.17）。両版ともUbuntu 22.04、Linux版VS Code 1.150.0、Node.js 24.19.0、Git 2.34.1と表のCLIを使用。Xvfb上でPlaywrightから拡張開発ホストのMission Controlと通常タブを操作した。表の実機・模擬結果はすべて2026.1213.20で再取得した。前版の結果は不合格の経緯を示すためだけに使った。

| 機能              | Claude Code 2.1.346            | Codex 0.177.3                    | Antigravity 1.5.30               |
| ----------------- | ------------------------------ | -------------------------------- | -------------------------------- |
| F140 Git操作      | 合格・AとBを分離               | 合格・AとBを分離                 | 合格・AとBを分離                 |
| F207 Advisor      | 合格・再開後も相談             | 合格・再開後も相談               | 合格・再開後も相談               |
| F134 Git件数      | 合格・1ファイル、1コミット     | 合格・1ファイル、1コミット       | 合格・1ファイル、1コミット       |
| F042 質問と承認   | 合格・質問1件と承認1件→承認1件 | 個別実機合格・同時保留は模擬合格 | 個別実機合格・同時保留は模擬合格 |
| F046 未読通知     | 合格・1番目に移動              | 合格・3番目に移動                | 合格・2番目に移動                |
| F054 復帰と履歴   | 合格・同じPID→終了後は履歴     | 合格・同じPID→終了後は履歴       | 合格・同じPID→終了後は履歴       |
| F076 プリセット   | 合格・manual→plan              | 合格・on-request→untrusted       | **対象外・未検証**               |
| F156 提供元の状態 | 合格・未取得→取得成功          | 合格・未取得→取得成功            | 合格・公式情報源なしと表示       |

今回の実行回は`0736d5a9-534c-44e9-8c1a-02e5f37cfe0e`、前回は`a8f087cc-832c-4216-976b-ed0a4111c160`。ログと画面のファイル名は検証端末の一時記録を指す。本文に入力と観測値を残し、会話IDはSHA-256の先頭10桁で示す。

## 検証対象とF134の再判定

[前回の不合格](https://github.com/Sylphy0052/VSCode-Codex-Extension/blob/b6f9fb8f250c2bb889b33207e1762229926dc36a/docs/check8.md#今回の不合格と再開条件)は、応答済みのAntigravityが会話一覧に現れず、Gitの件数も一覧も確認できなかったため。[#2469](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2469)の修正[PR #2471](https://github.com/Sylphy0052/VSCode-Codex-Extension/pull/2471)で現在のウィンドウのAntigravityの会話も集計対象に加わった。[再試行条件](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2396#issuecomment-7670462481)に従い、`git merge-base --is-ancestor f0a87c2ff07ce01700bd96f7fe78d45f71015d36 9af5c141`が0で終了することを確認した。

専用worktreeで固定したmainに本PRの統合試験2ファイルの差分だけを適用し、`npm run build:integration`、`vsce package --no-dependencies`を実行した。VSIXのSHA-256は`045492367c60d158aa4f29ce7b05c134b75973f49ff92cb1ff5663588e8e1e0a`。展開した`extension/package.json`の版は2026.1213.20。拡張本体、Mission Control、Antigravityの各JSのSHA-256はビルド結果と一致した。今回の実機試験にはこの展開先を指定した（`build.log`、`vsce.log`、`f140/claude.log`）。

初回はAntigravityで送信前に検証側のクリック待ちが20秒を超えた（`pc.log`、`three/failed.png`）。送信ボタンが無効な間に時間切れになった。新しいプロファイルで3CLIとも通常タブの応答を確認してから一覧を開き直した。

### Gitの操作前後（2026.1213.20）

- F134。作業ツリーAに追跡先から空コミットを1件作り、`same`を`staged`でステージしてから`unstaged`に書き換えた。`git status -sb`は`MM same`、ahead 1。応答後の会話は3CLI各1行。各行の「未コミット 1ファイル」は`same`のみ、「未送信 1コミット」は`git log --oneline @{upstream}..HEAD`と同じ`b41ee49 ahead`のみ。6回とも選択した行だけに一覧が開き、接続先の選択は変わらなかった（`ready.log`、`ready/mc.png`、`ready/list0〜2`の各画面）。
- Antigravity。Aの開始→購読解除→再開で会話`9c5ddfcc99`は1行のまま。B（`5ae8719528`）を開始すると、Bの変更一覧は`same`と`second`の2件、未送信は0件で「該当なし」。Aの件数・両一覧は変わらなかった。別リポジトリで初回コミット後に存在しない追跡先を指定すると、未送信の取得不能理由が「初回コミット前」→「Git取得失敗」に変わり、変更一覧は`fourth`だけだった（`multi.log`）。別の会話では追跡先なし→HEAD切り離し→追跡先と同じHEADの順に変更した。未送信は理由付き取得不能→理由付き取得不能→0件、変更一覧は常に`third`のみだった（`edge.log`）。
- 3CLIの一覧確認とAntigravityの再開・切り替えの前後で、AとBのHEAD、状態、未送信履歴、インデックス、作業ファイルのハッシュを照合。記録4点のSHA-256は同じ`47fb5285bead6fc12f1434f68d9292cfc0a5eb13e57e032fc4f6afb08b21bc40`（`before.log`、`after.log`、`after-multi.log`、`after-edge.log`）。誤適用と変更消失は0件。実Gitと模擬画面でも追跡先なし、HEAD切り離し、履歴取得失敗と0件を区別し、履歴取得失敗時も変更3件を保持した（`probe.log`）。
- F140。2つのworktreeで同名の`same`を`base`から`edit-A`と`edit-B`に変更。Aの確認後にBへ移り、古い確認を実行すると再選択を求められた。両indexはbaseのまま。Bをステージ→Aに復帰してステージ→Aだけ解除すると、indexは順に（base、edit-B）→（edit-A、edit-B）→（base、edit-B）。Aでブランチを作成しmainへ戻した後、競合する切り替えはmainで停止した。全段階で両作業ファイルを保持した。3CLIの開始時HEADは表の順に`144ac8ff8f`、`a18681bb61`、`3d2d468036`（`f140/{claude,codex,antigravity}.log`）。

## 会話の操作前後

### F207 作業中の相談

専用プロファイルで`agent.autoHandoff.enabled=false`、相談上限2回、期限60秒、実Copilotの相談先は`gpt-4o-mini`。3CLIとも単純な依頼には相談せず`S11OK`を返した。相談時は合成した質問と送信先を毎回確認した。購読解除後も同じ会話を再開でき、作業フォルダーは0ファイルのまま。版は開始→単純な依頼→相談→再開→再相談の順。実CLIの初期通知や開始・再開応答から作業モデルを記録した（`consult.log`、`model/models.log`）。

| 接続        | 会話ID       | 版           | 作業モデル（再開後も同じ） | 相談→再相談   |
| ----------- | ------------ | ------------ | -------------------------- | ------------- |
| Claude Code | `33826a8d47` | 1→4→7→8→11   | `claude-opus-5-5`          | `S11A`→`S11C` |
| Codex       | `df06e35649` | 1→6→20→21→37 | `gpt-6.2-sol`              | `S11A`→`S11C` |
| Antigravity | `64f292a64d` | 1→4→7→8→11   | `gemini-4-neon-high`       | `S11A`→`S11D` |

[先行実機の並行相談・期限・上限](advisor-check8.md)は参考記録。以下は今回の結合版で例外や順序の違いを模擬した結果。

- Claude Code。[取り込み待ち中の中断](../test/unit/claudeStreamSessionExitRelease.test.ts#L311)でエコーと中断応答を両順序で模擬。中断1件と後続入力の完了1件（入力7）を記録した。
- Codex。HTML報告を有効にして応答を3分割し、2番目だけを購読解除中に届けた。再購読で購読IDが変わり、旧相談は停止したまま。画面に2番目の断片は出ず、報告の保存先に全3断片が1回届いた。完了通知は2回送った。接続と保存先を模擬し、HTMLファイルの生成はこの検査に含めていない（`t6-core.log`）。
- Advisorの承認を2件並行して一方を中断すると、他方だけ許可された。Codexの不正入力10件、Antigravityの8件、各6種類の中断・重複・旧要求などで誤許可0件（模擬、`approval.log`）。

### F042 質問と承認

- Claude Code（`b6dc1dea2f`）。Readに確認を設定してAskUserQuestionと同時に依頼した。会話行で質問と承認が各1件→質問を選んで回答→承認のみ1件（`f042/cc.log`）。
- Codex。検証プロセスだけで`default_mode_request_user_input`を有効にし、`gpt-5.6-luna`を指定。並行依頼では承認のみ届いたため、別々に確認した。`d002f4d9a6`で承認を選択・拒否して0件、`f068b1361e`で構造化質問に回答して0件（`f042/cc.log`、`f042/question.log`）。
- Antigravity（`17744054ca`）。ACPの質問1件に回答した後に承認1件が届き、選択・拒否して0件。古い一覧を再送しても承認欄は再び開かず、購読を維持した（`f042/final.log`）。
- 別画面での解決。Claude Codeは通常タブ、CodexとAntigravityは同じ実CLIの要求に回答する検証用の別ウィンドウを使った。解決後かつ再描画前に各1回選び直し、古い回答欄が開いた回数は各0回。3CLIとも質問0件で購読を維持した（`f042/alternate.log`）。
- CodexとAntigravityの模擬結合。各接続処理からCORE、会話行、回答欄まで通し、同一会話の質問ID 0と承認ID 1を各2回通知した。表示は各1件、回答はID 0に1回だけ、ID 1の承認は1件残った。古い一覧を再送しても質問は復活しなかった（`combined.log`）。[先行記録](conversation-operations.md#模擬結合の記録)の一時再表示は`dec43365`で解消済み。

### F046 未読通知とF054 復帰

- F046。背面の通常タブへCodex→Antigravity→Claude Codeの順に固有の文字列を受信。最新の未読を開くキー、コマンドパレット、キーの順で、`OKCLAUDE789`→`OKANTIGRAVITY789`→`OKCODEX789`の発言へ移動した。4回目は移動なし（`unread.log`）。同じID、閉鎖時の未読維持、別タブへの誤移動防止は[模擬試験](../test/unit/unreadNotifications.test.ts)で確認した。
- F054。履歴から同じ会話に2回復帰し、表示直前に検証用プロセスを終了させると「履歴を開く」に変わった。依頼と回答の両方を表示した。別試行では稼働中に画面を閉じて開き直した。再表示後はClaude CodeとAntigravityで「復帰」、Codexで購読解除後に「履歴を開く」を確認した。3CLIとも会話の再起動と再送信は0件（`f054/core*.log`、`f054/reopen*.log`）。

| 接続        | 連続復帰時のPID→終了後 | 画面を開き直す前後のPID | 操作回数                         |
| ----------- | ---------------------- | ----------------------- | -------------------------------- |
| Claude Code | 1148645→終了           | 1152364→1152364         | user 1回                         |
| Codex       | 1157237→終了           | 1165733→1165733         | thread/start、turn/start各1回    |
| Antigravity | 1154422→終了           | 1160970→1160970         | session/new、session/prompt各1回 |

## 起動設定と提供元の状態

- F076。無効なeffortは両CLIともmedium。プレビュー後に権限を狭めると理由が表示され、再確認まで旧設定での会話開始と初回送信はともに0件。再確認後は各1回送信した。Claude Codeはsonnet、manual→plan、sandbox指定を除外。起動引数と初期通知でplanと`claude-sonnet-5-5`を確認した。Codexは`gpt-6.3-astra`、on-request→untrusted、workspace-write→read-only。thread/startの応答とturn/startで照合した（`f076/stay.log`、`f076/e-codex.log`）。
- F156。Claude CodeとCodexは未取得から公式情報を取得し「障害の報告なし」と表示した。検証用ホストで次の取得に通信断、401、時刻欠落を順に注入し、取得理由だけが変わった。状態と観測時刻（JSTの22:19:44、22:19:45）は変わらなかった。Antigravityは公式情報源なしのため照会ボタンがなく、全段階で「確認不能」だった。確認対象は提供元の状態欄で、CLIの稼働保証ではない（`f156/pc.log`）。

## 結合版の検査（2026.1213.20）

- `taskset -c 8,9 npm run check`でlint、書式、型検査と単体9,978件が合格、失敗0件（`check.log`）。既定で無効な[別機能の実機試行](../test/unit/optimizeRealEngine.test.ts)1件は未実施。
- 接続契約。3CLIでそれぞれ会話IDを同じ値にして、開始→送信→承認を2回拒否→中断→購読解除→再開→旧要求を再度拒否の順に模擬した。各接続で拒否1回、中断1回、購読IDの更新1回を確認した（`parity.log`）。Claude Codeでは中断後の遅延回答は出ず、再開後の新しい回答だけ表示した。Codex・Antigravityは自画面で回答、別経路で解決、中断の3通りずつを模擬した。別会話、別窓、旧世代、旧購読、古い版、重複、取消後の誤適用は試験内で0件（`contract.log`、`t6-core.log`、[共通の受付試験](../test/unit/conversationOperations.test.ts)）。`npm run test:external-cli`はCodexのthread/start 1件合格。
- VS Code統合。前版で検査の前提を更新した[Codex](../test/integration/chatCodexThreadFlow.test.ts)の下書き・履歴再開と[Claude Code](../test/integration/chatClaudeThreadFlow.test.ts)の分岐を含む。Xvfbで[リポジトリ設定](../.vscode-test.mjs)を読み、導入済みのVS Codeと短いIPCパスを指定して模擬CLIで全86件合格（`suite.mjs`、`integration.log`）。
- 今回の検証と自己レビューで把握した未解決medium以上は0件。実装工程の時点で[PR #2468](https://github.com/Sylphy0052/VSCode-Codex-Extension/pull/2468)のレビューコメントは0件。独立レビューは後続工程で行う。

## 次のrunに残す条件

- [#2391](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2391)はOpen。CodexとAntigravityで、同じ会話の質問と別IDの承認が回答前にそろう版・手順を確保する。質問だけに回答して承認1件が残ることを実機で確認し、要求IDと前後の画面を残す。
- [#2394](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2394)はOpen。agy 1.5.30では会話作成前の設定照会が未対応。ACPが対応を通知し、起動前にモデル、思考レベル、モード、承認方針、sandboxの実効値が取得できる版で再開する。
