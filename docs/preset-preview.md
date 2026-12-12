# プリセットの起動値を確認する（F076、#2394）

Mission Controlで「新規セッション」を開き、プリセットを選ぶ。指定どおりに使えない項目には指定値、起動値、理由、採用元が表示される。「変更なし」を開くと残りの項目も確認できる。Antigravityは起動前に実効値を確定できないため保留中。

## 起動までの処理

1. [起動ダイアログ](../src/webview/missionControl/app.tsx)は選択と起動先をホストに送り、結果が届くまで起動を無効にする。最初の指示はプレビューに送らない。選択を変える前の応答は破棄する。
2. [previewPreset](../src/view/missionControlLaunchOptions.ts)は取得済みのモデル候補と現在の設定を使い、[buildEffectivePresetConfig](../src/sessionPresets.ts)で権限を制限する。選択時に会話やworktreeを作らない。起動先はダイアログの選択を優先する。別のworktreeを作る場合、作成前には親の場所と新規worktreeを使うことを示す。
3. [ホスト](../src/view/missionControlLauncher.ts)は起動要求を受けたとき、フォルダーの準備後、最初の指示の自動送信直前に再計算する。画面が確認した版と異なれば処理を止める。新しい値を確認してから再度起動する。すでに作成したworktreeや開いたタブは残る。自動再送はしない。
4. コマンド「プリセットから新しい会話を開く」では、差があるときに確認画面を出す。プリセットの作業場所は従来どおりワークスペース内に限る。

モデルと推論の深さは、会話で選んだ値、プリセット、拡張機能の設定の順に適用する。コマンドから開く場合、空欄は従来どおりCLIに委ねる。Claude Codeの追加引数は通常の引数より後に付く。引数を省く場合は拡張機能が読み取れる[settings.json](../src/claude/settingsJson.ts)と[config.toml](../src/codex/configToml.ts)の値を表示する。ファイルの値を起動引数には変換しない。CLI内部の既定値やプロファイルなど、ここで確定できない値は「CLIの設定」として扱う。

## 2026年12月13日の検証

拡張2026.1213.3、Node.js 24.19.0。実機は検証用ディレクトリで拡張の解決処理を呼び、結果をCLIに渡した。PC版VS Codeから実CLIへの一連の操作は未確認。模擬と実機を合わせて3CLI合格とは数えない。

| 対象                      | 指定と条件                                                                                                           | 観測した結果と根拠                                                                                                                                                                                                                                                                 | 判定                   |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| 模擬・Claude CodeとCodex  | プレビュー後にClaudeの承認をacceptEditsからplan、Codexをneverからuntrusted、danger-full-accessからread-onlyへ変更    | [単体テスト](../test/unit/presetPreview.test.ts)で旧版の起動を拒否し、再確認後だけ新しい値で開く。接続中の変更では初回送信を止める                                                                                                                                                 | 模擬で確認             |
| 模擬・共通画面            | Todoから別のCLIのプリセットを選択                                                                                    | [DOMテスト](../test/unit/missionControlDom.test.ts)で応答待ちの起動禁止、未対応理由の表示、変更なしの折りたたみ、起動要求の版を確認                                                                                                                                                | 模擬で確認             |
| 実機・Claude Code 2.1.346 | sonnet、effortにinvalid、承認にacceptEdits、sandboxにread-only。拡張の承認はplan                                     | [起動引数](../src/claude/argvBuilder.ts)はモデルがsonnet、承認がplan。effortとsandboxの指定なし。initializeのcurrent_permission_modeはplan。開始と再開のsystem.initで同じ会話ID、claude-sonnet-5-5、planを確認。どちらも送信成功。別試行でmanualの後にplanを追加するとplanを返した | 開始、送信、再開を確認 |
| 実機・Codex 0.177.3       | model/listの既定gpt-6.3-astra、effortにinvalid、承認にnever、sandboxにdanger-full-access。拡張はuntrustedとread-only | [thread/startとthread/resume](../src/appserver/chatSession.ts)の応答は同じスレッドでgpt-6.3-astra、untrusted、readOnly。1ターン完了。無効なeffortは送らず、サーバーの応答はmedium                                                                                                  | 開始、送信、再開を確認 |
| 実機・Antigravity 1.5.30  | agy acpでinitializeだけを送り、session/newは呼ばない                                                                 | [初期化](../src/antigravity/acp.ts)でACP v1とsessionCapabilitiesのresume、close、load、list、additionalDirectories、forkを確認。モデル・モードの現在値と選択肢は含まれない                                                                                                         | 保留。合格に含めない   |

Antigravityの[既存処理](../src/antigravity/chat.ts)はsession/newの応答からcurrentModelId、currentModeId、availableModels、availableModesを読む。agy help acpにもモデルとモードの事前指定はない。effort、承認、sandboxのセッション実効値も初期化応答からは確定できない。セッションを作らずに取得できるようになり、公開設定の拡張が承認された段階で再開する。

### 検証で分かった制約

- Codexの未送信スレッドは再開時にno rollout foundを返した。gpt-5.4は開始できたが、送信時にmodelNotFoundを返した。model/listで利用可能な既定モデルを選び、1ターン完了後に再開した。
- VS Code 1.150.0の模擬CLI統合は変更側と比較用のmain（c32068b9、更新後のa061b2b1）で各82件合格、3件失敗。同じ3件で期待値と実測が異なった。[Codexの下書きと再開](../test/integration/chatCodexThreadFlow.test.ts)では下書きに検証対象SHAと差分IDが加わり、再開要求にMCP設定が加わった。[Claudeのfork](../test/integration/chatClaudeThreadFlow.test.ts)ではsession-idも渡った。これらの差は#2394では変更していない。
