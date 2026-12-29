# プリセットの起動値を確認する（F076、#2394）

> 旧版（v2026.*）用の文書。作り直し版（2.x）には当てはまらない。

Mission Controlで「新規セッション」を開き、プリセットを選ぶ。指定どおりに使えない項目には指定値、起動値、理由、採用元が表示される。「変更なし」を開くと残りの項目も確認できる。Antigravityは起動前に実効値を確定できないため保留中。

## 起動までの処理

1. [起動ダイアログ](../src/webview/missionControl/app.tsx)は選択と起動先をホストに送り、結果が届くまで起動を無効にする。最初の指示はプレビューに送らない。選択を変える前の応答は破棄する。
2. [previewPreset](../src/view/missionControlLaunchOptions.ts)は取得済みのモデル候補と現在の設定を使い、[buildEffectivePresetConfig](../src/sessionPresets.ts)で権限を制限する。選択時に会話やworktreeを作らない。起動先はダイアログの選択を優先する。別のworktreeを作る場合、作成前には親の場所と新規worktreeを使うことを示す。
3. [ホスト](../src/view/missionControlLauncher.ts)は起動要求を受けたとき、フォルダーの準備後、最初の指示の自動送信直前に再計算する。画面が確認した版と異なれば処理を止める。新しい値を確認してから再度起動する。すでに作成したworktreeや開いたタブは残る。自動再送はしない。
4. コマンド「プリセットから新しい会話を開く」では、差があるときに確認画面を出す。プリセットの作業場所は従来どおりワークスペース内に限る。

モデルと推論の深さは、会話で選んだ値、プリセット、拡張機能の設定の順に適用する。コマンドから開く場合、空欄は従来どおりCLIに委ねる。Claude Codeの追加引数は通常の引数より後に付く。引数を省く場合は拡張機能が読み取れる[settings.json](../src/claude/settingsJson.ts)と[config.toml](../src/codex/configToml.ts)の値を表示する。ファイルの値を起動引数には変換しない。CLI内部の既定値やプロファイルなど、ここで確定できない値は「CLIの設定」として扱う。

## Antigravityの会話の採用経路（#2405）

Antigravityの会話タブでは、モデル・実行モードの選択欄の下に採用元と「採用経路」を出す。ACPの会話は最後に成功した`session/set_model`・`session/set_mode`かCLIの`current_mode_update`の値で動き、VS Codeの設定の層は無い。そこで[記録](../src/antigravity/settingOrigin.ts)は設定した経路を時系列で残し、最後の経路を採用、それより前を「上書き済み」として新しい順に並べる。

- 経路は、会話の開始時の値（新規はCLIの既定、読み込みはCLIが復元した値）、起動画面・サイドバー・分岐元・引き継ぎ元の指定、開き直す前の設定、前回の設定、文書レビューの固定、会話の選択欄、Mission Controlからの変更、CLIの通知、変更の失敗
- 会話の分岐、途中の発言からの分岐、リポジトリの追加・変更による開き直しでは、元の会話のモデルと実行モードを適用する（#2696）。CLIは、別のプロセスで開いた会話を既定の値で始めるため。適用できなければ、既定の値で始めずに失敗を示す
- 再読み込みでの復元と履歴から開いた会話は、「前回の設定」として、最後に使っていた値に戻す（#2882）。使えないモデルは「無視」として残し、CLIが復元した値を採用にする。使えない実行モードは選び直させる
- ローカルのモデルの会話では、モデルは推論先のモデルに固定され、CLIは決めない。そこで開始時の行は「CLIの既定」や「読み込んだ会話の値」にせず、「起動画面の指定」「分岐元の会話の設定」「ローカルの推論先の引き継ぎ」のどれかにする（#2696）
- 指定が空なら記録せず、CLIの値のままにする。CLIの既定と同じ値を指定しても、採用元は指定へ移る
- 使えない指定は「無視（この会話では使えない）」として残し、選び直した値を採用にする
- CLIが決めた値の内訳（CLIの設定ファイルなど）は公開されていないので推測せず「未確認」と出す。変更に失敗したときも値を「未確認」にする
- 開始時の指定の適用が途中で失敗したら（モデルを変えた後にモードで失敗したなど）、今の値まで届いた設定だけを記録する
- 指定を外してCLIの既定へ戻す操作はACPに無いため、「上位の指定を解除すると次の値へ戻る」はAntigravityでは未対応

## 2026年12月13日の検証

### PC版VS Codeからの実機確認

[#2457](https://github.com/Sylphy0052/VSCode-Codex-Extension/pull/2457)の対象はClaude CodeとCodex。両方で起動前の表示と起動値が一致した。Antigravityは対象外で、起動前の照合は未検証。[#2394](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2394)はマージ後もOpenで保持する。

`3619b417`からビルドした拡張2026.1213.3をLinux版VS Code 1.150.0（Xvfb、1680×1100）で開いた。試行ごとに空の作業フォルダーと専用プロファイルを用意した。PlaywrightでMission Controlの「新規セッション」からプリセットを選び、最初の指示を入力した。画面の表示を、拡張ホストから起動した実CLIの引数と標準入出力に照らした。

1. 両CLIでプリセットのeffortに`invalid`、拡張の設定に`medium`を指定した。画面は「値が不正」と表示し、拡張の`medium`を採用した。モデルは「変更なし（1件）」に折りたたまれた。
2. プレビュー後にVS Codeの設定で権限を狭めて「起動」を押した。両方で「プレビュー後に権限または設定が変わりました。最新の起動値と理由を確認し、再度起動してください。」と表示され、制限された項目の理由は「拡張機能の権限制約」だった。
3. 初回の表示から再度「起動」を押すまで、Claude Codeの会話用プロセス起動と`user`送信は各0件、Codexの`thread/start`、`thread/resume`、`turn/start`も各0件だった。候補の取得に使う接続は会話開始に含めていない。

**Claude Code 2.1.346**　承認の指定は`acceptEdits`。起動値は`manual`から`plan`に変わった。sandboxの`read-only`は「Claude Codeの起動引数では未対応」と表示され、起動値は「指定なし」だった。再確認後の起動は1回で、引数は`--model sonnet --effort medium --permission-mode plan`（該当項目のみ）、sandbox引数はなかった。`initialize`の`current_permission_mode`は`plan`、`system.init`は`claude-sonnet-5-5`と`plan`。送信は1件で`result`は`success`だった。

**Codex 0.177.3**　承認の指定は`never`、sandboxは`danger-full-access`。起動値はそれぞれ`on-request`から`untrusted`、`workspace-write`から`read-only`に変わった。再確認後の`thread/start`は1件で、応答は`gpt-6.3-astra`、`untrusted`、`readOnly`。`turn/start`も同じモデルと権限で、effortは`medium`だった。送信は1件で`turn/completed`は`completed`だった。

Codexでは別の試行でプリセットのモデルを`f076-missing`、effortを`medium`にした。画面には「モデル候補にないため未適用」と表示され、拡張で設定した`gpt-6.3-astra`が採用された。同じ手順で権限を狭め、再確認前の起動と送信は各0件、再確認後の`thread/start`応答と`turn/start`のモデルはともに`gpt-6.3-astra`だった。

- Claude Codeの未対応のsandboxと承認方針を[権限変更前](investigations/2394/claude-before.png)と[再計算後](investigations/2394/claude-changed.png)で比較する。
- Codexの候補外モデル、承認方針、sandboxを[権限変更前](investigations/2394/codex-before.png)と[再計算後](investigations/2394/codex-changed.png)で比較する。

### 先行検証（模擬とCLI単体）

拡張2026.1213.3、Node.js 24.19.0。下表の実機確認では検証用ディレクトリで拡張の解決処理を呼び、結果をCLIに渡した。接続中に権限を変えて送信直前に止める場面は模擬で確認した。

| 対象                      | 指定と条件                                                                                                           | 観測した結果と根拠                                                                                                                                                                                                                                                                 | 判定                   |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| 模擬・Claude CodeとCodex  | プレビュー後にClaudeの承認をacceptEditsからplan、Codexをneverからuntrusted、danger-full-accessからread-onlyへ変更    | [単体テスト](../test/unit/presetPreview.test.ts)で旧版の起動を拒否し、再確認後だけ新しい値で開く。接続中の変更では初回送信を止める                                                                                                                                                 | 模擬で確認             |
| 模擬・共通画面            | Todoから別のCLIのプリセットを選択                                                                                    | [DOMテスト](../test/unit/missionControlDom.test.ts)で応答待ちの起動禁止、未対応理由の表示、変更なしの折りたたみ、起動要求の版を確認                                                                                                                                                | 模擬で確認             |
| 実機・Claude Code 2.1.346 | sonnet、effortにinvalid、承認にacceptEdits、sandboxにread-only。拡張の承認はplan                                     | [起動引数](../src/claude/argvBuilder.ts)はモデルがsonnet、承認がplan。effortとsandboxの指定なし。initializeのcurrent_permission_modeはplan。開始と再開のsystem.initで同じ会話ID、claude-sonnet-5-5、planを確認。どちらも送信成功。別試行でmanualの後にplanを追加するとplanを返した | 開始、送信、再開を確認 |
| 実機・Codex 0.177.3       | model/listの既定gpt-6.3-astra、effortにinvalid、承認にnever、sandboxにdanger-full-access。拡張はuntrustedとread-only | [thread/startとthread/resume](../src/appserver/chatSession.ts)の応答は同じスレッドでgpt-6.3-astra、untrusted、readOnly。1ターン完了。無効なeffortは送らず、サーバーの応答はmedium                                                                                                  | 開始、送信、再開を確認 |
| 実機・Antigravity 1.5.30  | agy acpでinitializeだけを送り、session/newは呼ばない                                                                 | [初期化](../src/antigravity/acp.ts)でACP v1とsessionCapabilitiesのresume、close、load、list、additionalDirectories、forkを確認。モデル・モードの現在値と選択肢は含まれない                                                                                                         | 保留。合格に含めない   |

### Antigravityの起動前と実セッションの比較（S9・S10）

Antigravityの受入基準3は保留。起動前に取得できたのはCLIのモデル候補までで、どの値が選ばれるかは確定できなかった。[公開設定](../package.json)の`agent.sessionPresets`と[プリセットの解析処理](../src/sessionPresets.ts)が受け付ける接続先はCodexとClaude Codeに限られる。

追加調査では拡張のプレビューとは別に、空の作業フォルダーで実機のagy 1.5.30を使った。[cliModelsとAcp](../src/antigravity/acp.ts)で`agy models`を実行してからACP v1で`session/new`を1回呼んだ。MCPサーバーは指定せず、設定変更もプロンプト送信もしていない。

- 起動前の`agy models`と、[既存のチャット画面](../src/antigravity/chat.ts)が読む`models.availableModels`のモデルIDは今回の20件すべてが一致した。`agy models`には現在値の表示がなかった。
- 作成時の`models.currentModelId`は`gemini-4-neon-high`、`modes.currentModeId`は`default`だった。同じ応答の`configOptions`では`model`が8候補中の`gemini-4-neon`、`thought_level`が4候補中の`high`、`mode`が4候補中の`default`だった。モデルIDの末尾から推論の深さを推定していない。
- [AntigravityのACP仕様](https://antigravity.google/docs/ide/extensions/acp/)にあるこの3項目は、[ACP v1のセッション作成時に返る設定](https://agentclientprotocol.com/protocol/v1/session-config-options)に含まれていた。承認方針とsandboxの実効値はこの3項目からは確認できない。[CLIの設定](https://antigravity.google/docs/cli/reference/)にある既定値も、環境やアカウントによって適用条件が変わる。

### 会話を作らずに設定を照会できるか（S9・S10の再調査）

実機のagy 1.5.30では、モデル、思考レベル、モード、承認方針、sandboxの5項目すべてで起動前の値を照会できなかった。2026年12月13日に確認した[Linux x64の公式配布情報](https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json)も1.5.30だった。[AntigravityのACP仕様](https://antigravity.google/docs/ide/extensions/acp/)と[更新履歴](https://antigravity.google/docs/changelog/)では、`session/options`に対応すると明記された別の版を確認できなかった。

検証用バイナリを複製し、普段の環境から切り離したホームと空の作業フォルダーで`agy acp --disable-telemetry`を起動した。接続ごとに`initialize`だけを1回送った。クライアント名は`agent-sessions`、版は`1`、クライアント側の機能指定は空にした。

- [ACP v1ドラフト](https://agentclientprotocol.com/protocol/v1/draft/session-config-options#options-before-a-session-exists-unstable)で確認するのは`agentCapabilities.sessionCapabilities.options`。v1を要求すると、応答はv1で、`sessionCapabilities`には`resume`、`close`、`load`、`list`、`additionalDirectories`、`fork`の6件があった。
- [ACP v2ドラフト](https://agentclientprotocol.com/protocol/v2/draft/session-config-options#options-before-a-session-exists-unstable)で確認するのは`capabilities.session.options`。v2を要求すると、サーバーはv1を選び、同じ6件を返した。

両方とも`options`の通知がないため、仕様に従い`session/options`は送らなかった。`agentCapabilities._meta.antigravity.autoReview`の`true`から承認方針の実効値は推定していない。今回の調査では会話を作成せず、同一設定での実起動との照合は見送った。

`initialize`で`options`を通知する版が利用可能になったら、同じ作業場所と設定で`session/options`の現在値と実起動時の応答を5項目ごとに照合する。候補一覧や前回の会話作成後の値で欠落を補わない。5項目を起動前に確認でき、公開設定の拡張が承認された段階で実装を再開する。

### 検証で分かった制約

- Codexの未送信スレッドは再開時にno rollout foundを返した。gpt-5.4は開始できたが、送信時にmodelNotFoundを返した。model/listで利用可能な既定モデルを選び、1ターン完了後に再開した。
- VS Code 1.150.0の模擬CLI統合は変更側と比較用のmain（c32068b9、更新後のa061b2b1）で各82件合格、3件失敗。同じ3件で期待値と実測が異なった。[Codexの下書きと再開](../test/integration/chatCodexThreadFlow.test.ts)では下書きに検証対象SHAと差分IDが加わり、再開要求にMCP設定が加わった。[Claudeのfork](../test/integration/chatClaudeThreadFlow.test.ts)ではsession-idも渡った。これらの差は#2394では変更していない。
