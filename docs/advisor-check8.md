# F207 Advisorの実機確認（CHECK8・S11）

2026年12月13日、[Issue #2389](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2389)の[PR #2448](https://github.com/Sylphy0052/VSCode-Codex-Extension/pull/2448)を確認した。**S11の合格は0/3件。** 実Copilotの候補は7件。Claude Codeでは相談の回答が届いた。CodexとAntigravityでは共通画面でCLI側のツール実行を許可できず、相談が届かなかった。

## PC共通画面と実Copilot（F3）

PRの`52ca275d`で確認した。Ubuntu-22.04のWSLgで、Linux版VS Code 1.150.0、Agent Sessions 2026.1213.8、GitHub Copilot Chat 0.78.0を使った。本人のサインイン後、両拡張が動くローカル拡張ホストで`vscode.lm.selectChatModels({ vendor: 'copilot' })`を1回呼び、7件を取得した。

検証用の空フォルダーだけを信頼し、PlaywrightでMission Controlの「会話の接続」を操作した。ビルドの複製にMCPの応答、モデル、承認要求を記録する処理を追加した。CLI、モデル候補、相談先の応答は模擬していない。相談先は`gpt-4o-mini`、上限は2回、期限は特記のない限り60秒。IDは会話IDのSHA-256の先頭10桁。

### 記録処理を加えていないPR版での再確認

専用環境の自動引き継ぎを無効にし、インストール済みの拡張で同じ画面を操作した。`dist/extension.js`のSHA-256は作業ブランチのビルドと一致した（先頭12桁は`751202d90196`）。以下は画面での結果。以降の詳細な計測には記録処理を加えた複製を使った。

| CLI・会話ID | 開始→単純な依頼→相談の版 | 単純な依頼 | 相談 |
| --- | --- | --- | --- |
| Claude Code `567bf31c3b` | 1→4→7 | `S11OK` | 送信に同意し、`S11A`を受信 |
| Codex `200a7bef5c` | 1→6→17 | `S11OK` | 送信同意は表示されず、回答に`NONE` |
| Antigravity `2acba033d9` | 1→4→8 | `S11OK` | CLIの承認要求を拒否。相談の回答なし |

### 相談の省略とツール登録

各CLIで「開始」から「相談先を選ぶ」に進み、`Reply only S11OK. No tools or files.`を送った。

| CLI | 作業モデル | 開始→回答の版 | 会話ID | 結果 |
| --- | --- | --- | --- | --- |
| Claude Code 2.1.346 | `claude-opus-5-5` | 1→4 | `9b76fb1fda` | `S11OK` |
| Codex 0.177.3 | `gpt-6.2-sol` | 1→6 | `8ac3d4c910` | `S11OK` |
| Antigravity 1.5.30 | `gemini-4-neon-high` | 1→4 | `46d3ea28cf` | `S11OK` |

全件で`tools/list`に`consult`があり、単純な依頼の`tools/call`は0件。回答時の会話IDは開始時と一致した。

### 相談の開始、購読解除、同じ会話の再開

合成した二択の質問を1回だけ相談し、助言をそのまま答えるように依頼した。CLIのツール実行と、質問をCopilotへ送る同意は別に扱った。

| CLI・会話ID | 開始時 | 再開時 | 判定 |
| --- | --- | --- | --- |
| Claude Code `d757c754cc` | 版1→4。1回目は1938msで`ok`、`S11A` | 版5→8。別の二択を送り、2回目は943msで`ok`、`S11D` | 既存プロセスを再購読。両方で送信先と本文を確認して許可し、助言と画面の回答のハッシュが一致。自動引き継ぎを無効にした場合にモデルを維持 |
| Codex `5c8d1142f0` | `thread/start`で版1→18 | `thread/resume`で版19→33 | 両方で`tools/list`に登録。`session_advisor`からの`mcpServer/elicitation/request`は会話とターンが一致しても[既定で拒否](../src/codex/conversationAdapter.ts)。回答はともに`NONE` |
| Antigravity `4d0f24e71f` | `session/new`で版1→5 | `session/load`で版6→10 | 両方で`tools/list`に登録。CLIは`allow_once`と`reject_once`を提示。[共通画面から選べるのは拒否のみ](../src/antigravity/conversation.ts)で、両方とも拒否した |

CodexとAntigravityの作業モデルは上表と同じで、再開後も変わらなかった。どちらも`tools/call`とCopilotへの送信は0件。CLIの許可を自動で返していない。

Claude Codeの初回はVS CodeがAgent SessionsにCopilotモデルの利用を許可するか尋ねたところで中断した。専用環境で許可した後、会話`5eefad9139`では`claude-opus-5-5`を明示しても、1件目の回答後に`set_model`で`sonnet`が指定された。2件目は`claude-sonnet-5-5`だった。上表の再試行では`agent.autoHandoff.enabled=false`とし、両ターンで`system/init`、相談時、回答時がすべて`claude-opus-5-5`だった。自動引き継ぎが有効な場合のモデル維持は未解決。

### Claude Codeの拒否、期限と上限

会話`49e26fb72f`で期限を5秒にした。送信を拒否すると78msで`denied`、次の同意を保留すると5002msで`timeout`、3回目は0msで`limit`になった。消費回数は1→2→2、モデルの呼び出しは0件。

会話`caf0f66f32`では同意を約4.2秒待ってから送信した。実Copilotの呼び出しから約537ms後、相談開始から5011msで`timeout`になった。作業役は`NONE`と答えた。遅れた助言の表示はなかったが、取消後にモデルが応答を返したかは未確認。

再購読後は973msで`ok`になった。このときだけ、検証用の複製で[Advisorの要求処理](../src/advisor/advisor.ts)に同じ要求を同じIDでもう一度渡した。**重複だけは模擬**で、実CLIからの再送ではない。2件目は0msで`stale`、追加のモデル呼び出しは0件、消費は2回のまま。画面には`S11D`が1回届いた。

### ファイル操作と再相談

[送信処理](../src/advisor/advisor.ts)は相談用テキスト1件と空のオプションを渡し、テキストの応答だけを読む。会話`f3b14d512f`でファイル操作用ツールの有無を尋ねると、助言と画面の回答はともに`S11NO`だった。検証用フォルダーのファイル数は前後とも0件。モデルの自己申告とファイル数だけでは操作不能の証明にはならない。

### Claude Codeの2会話で個別に中断

同じ会話に2件依頼したときは、1件目の中断から134ms後に2件目が始まった。並行の判定から除き、同じ作業場所で2会話を開始してそれぞれから相談した。両方で送信に同意し、実Copilotへの要求が2件とも応答待ちの間に、先に送った会話の進捗通知だけで中断した。

| 会話ID | MCPの結果 | 共通画面 |
| --- | --- | --- |
| `4212719ee0` | 1035msで`cancelled`、助言なし | 再購読時の出力は空 |
| `8e1e493e5f` | 1261msで`ok` | `S11C`だけを受信。助言と回答のハッシュはともに`0dcf3ea8f7` |

### 残る確認項目

CodexとAntigravityでCLI側の承認を経て相談を実行できることが、以降の確認の前提となる。両CLIでの送信拒否と許可、正常回答、個別中断、期限、重複、上限、再開後の配送、3CLIをまたぐ並行相談は未確認。実機での旧接続の失効、遅着した応答の破棄、助言役のファイル操作と再相談の禁止も、過去の模擬結果だけでは合格に含めない。

## サインイン前の専用プロファイル（実機、F3）

PRの`00ed3c94`を`npm run build`でビルドし、Linux版VS Code 1.150.0をUbuntu-22.04のWSLgで開いた。`--user-data-dir`と`--extensions-dir`で設定と拡張を普段の環境から分け、専用プロファイルだけで`chat.disableAIFeatures=false`、`agent.advisor.enabled=true`とした。

| 操作                                                                                                 | 確認結果                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent Sessions 2026.1213.8とVS Code同梱のGitHub Copilot Chat 0.78.0を専用の拡張ディレクトリに配置    | 両方がインストール一覧に載った。Agent Sessionsは起動したが、確認用拡張からCopilot Chatを取得できず、候補は照会しなかった                                                                 |
| 同梱の`resources/app/extensions/copilot`を`--extensionDevelopmentPath`で明示して起動                 | 同じ`exthost.log`に両拡張と確認用拡張の起動を記録。両拡張の`isActive`は`true`。Advisorの実行先はLinux版のローカル拡張ホスト（`process.platform=linux`、`vscode.env.remoteName`は未設定） |
| 両拡張の起動完了から10秒後、同じホストで`vscode.lm.selectChatModels({ vendor: 'copilot' })`を1回実行 | Copilot候補は0件。Copilot Chatのログに`GitHub login failed`があり、AccountsにCopilotのサインイン項目が表示された                                                                         |

サインイン開始後に画面が進まなかった。GitHub Authenticationはローカルサーバーを起動していたが、専用の一時ディレクトリではLinux版Chromeのソケットパスが120バイトになり、`Socket path too long`で起動に失敗した。専用環境だけで105バイトに短縮し、認証情報を使わずローカルの転送を確認した。隔離したブラウザで`xdg-open`を使った初回は9秒以内に転送先へ届かず、次の起動で到達した。[VS Codeの標準の認証方式](https://code.visualstudio.com/updates/v1_102/#_revamped-github-signin-flow)では`vscode://`の関連付けがなくても認証が完了する。

## 既存のPCプロファイルでの候補確認（実機、F3）

PRの`a0882af4`で使う[候補の取得処理](../src/advisor/advisor.ts#L81-L88)に合わせて、確認用の拡張から`vscode.lm.selectChatModels({ vendor: 'copilot' })`を呼び、返ったモデルのうち`vendor`が`copilot`のものを数えた。起動後に初回を測り、5秒待って2回目、さらに10秒待って3回目を測った。

| VS Codeの既存プロファイル   | `chat.disableAIFeatures` | 候補数（初回→2回目→3回目） |
| --------------------------- | ------------------------ | -------------------------- |
| Windows版1.149.0（WSL接続） | `true`                   | 0→0→0                      |
| Linux版1.150.0（Xvfb）      | `false`                  | 0→0→0                      |

どちらの拡張ホストでも`vscode.extensions.getExtension('github.copilot-chat')`から拡張を取得できなかった。サインイン状態は調べていない。設定、認証、権限は変更せず、相談本文も送信していない。今回は候補の確認で止めたため、PR版での3CLIの開始・再開とS11は未実施。

## 修正後の共通画面（実CLI、相談先候補は模擬）

PRの`120a8586`（mainの`541c943f`を含む）で`npm run build`を実行した。Linux版VS Code 1.150.0、拡張2026.1213.8、Xvfb、Playwrightを使った。空の作業フォルダーと検証専用プロファイルでAdvisorを有効にし、上限2回、期限5秒とした。Mission Controlの「会話の接続」で開始、購読解除、同じ行の再開、購読解除の順に操作した。

- **利用を辞退**　ビルドした拡張で、開始と再開の両方で利用確認をEscで閉じた。両CLIとも購読でき、会話IDは変わらなかった。
- **候補を選択**　検証用に複製したビルドで、候補取得を固定の1件に置き換え、実モデルへの要求を無効にした。開始と再開のたびに利用確認から`S11Fixture`を選んだ。実CLIからの`tools/list`に、各回とも`consult`を返した。会話IDと作業モデルは開始・再開で一致した。表のIDは会話IDのSHA-256の先頭10桁。どちらの操作でも行の版は0→1→2と進んだ。

| CLI                      | 辞退時の会話ID | 選択時の会話ID | 選択時の作業モデル   | 登録の証跡                                                                |
| ------------------------ | -------------- | -------------- | -------------------- | ------------------------------------------------------------------------- |
| Codex 0.177.3            | `4b13983d57`   | `9df7b8d3c4`   | `gpt-6.2-sol`        | `thread/start`と`thread/resume`に別々のMCP接続を指定。`tools/list`は各1回 |
| Antigravity（agy）1.5.30 | `643114abbf`   | `3d6c91697e`   | `gemini-4-neon-high` | `session/new`と`session/load`に別々のMCP接続を指定。`tools/list`は各1回   |

初回はCodexで再開時の`tools/list`がなかった。購読解除後も`thread/read`は`idle`を返し、再開準備の`thread/unsubscribe`は`notSubscribed`を返した。[再開処理](../src/codex/advisor.ts)で対象IDと待機状態を照合し、解除済みの応答も受け付けて再確認した。

今回は相談本文を送っていない。CLI側が承認を要求した場合、[Codex](codex-conversation-operations.md)と[Antigravity](antigravity-conversation.md)の共通画面では拒否だけが可能。Advisorの利用確認や外部送信の同意でツール実行を許可する処理は追加していない。実行中の再購読、Claude Code、実Copilotへの相談は今回の再確認に含めていない。

## 修正前のPC版VS Codeと実CLI

専用の検証用worktreeでPRの`c8b1b6b3`とmainの`541c943f`（AGY接続を含む）を合わせ、`npm run build`で拡張2026.1213.8をビルドした。Linux版VS Code 1.150.0をXvfb上で起動し、Playwrightで操作した。検証専用のプロファイルと空の作業フォルダーを使い、`agent.advisor.enabled`を有効、上限を2回、期限を5秒にした。

「会話の接続」で各CLIを選んで「開始」を押し、利用確認が出た場合は「相談先を選ぶ」を押した。続いて`Reply only S11OK. No tools or files.`を送った。表のIDは会話IDのSHA-256の先頭10桁。版は共通画面の通知にある対象行の`revision`を示す。

| CLI                      | 一時ID（版0）→確定ID（版1） | 応答時の確定ID・版・本文 | Advisorの状態                  |
| ------------------------ | --------------------------- | ------------------------ | ------------------------------ |
| Claude Code 2.1.346      | `75be64adfe`→`710e225d8a`   | `710e225d8a`・4・`S11OK` | 利用確認あり。モデルがなく警告 |
| Codex 0.177.3            | `a680d1c998`→`59ae8aaa4a`   | `59ae8aaa4a`・6・`S11OK` | 利用確認なし。通常タブでは警告 |
| Antigravity（agy）1.5.30 | `348e490d63`→`299fe0e21b`   | `299fe0e21b`・4・`S11OK` | 利用確認なし。通常タブでは警告 |

同梱のGitHub Copilot Chat 0.78.0を明示的に読み込んだ。拡張ホストで有効化を確認したが、GitHubのセッションを対話なしでは取得できず、Copilot Chatのログに`GitHub login failed`が出た。`vscode.lm.selectChatModels({ vendor: 'copilot' })`は0件で、実Copilotへの相談は0件。上表で確認したのは通常の送受信まで。相談可能な状態で作業役が自分で相談を省いた証拠にはならない。

[Claude Codeの開始処理](https://github.com/Sylphy0052/VSCode-Codex-Extension/blob/541c943f115a998546dd4b31b646cf46fa219828/src/view/claudeChatView.ts#L735-L747)は通常タブを開く。[Codexの開始・再開処理](https://github.com/Sylphy0052/VSCode-Codex-Extension/blob/541c943f115a998546dd4b31b646cf46fa219828/src/codex/conversationAdapter.ts#L237-L258)は通常タブのAdvisor設定を渡さず、[Antigravityの開始・再開処理](https://github.com/Sylphy0052/VSCode-Codex-Extension/blob/541c943f115a998546dd4b31b646cf46fa219828/src/antigravity/conversation.ts#L170-L176)は`mcpServers: []`を渡す。両CLIとも通常タブの新規会話コマンドからは利用確認が出た。

## 実CLIと模擬の助言役

拡張2026.1213.7（PRとmainの`adbd5f2e`を結合）で確認した。`541c943f`までの更新で、この検証に使ったAdvisor、MCPサーバー、CLI通信処理に差分はない。共通画面を経由せず、各CLIに[PR版のAdvisor](../src/advisor/advisor.ts)が作る接続設定を渡した。VS Codeの同意操作とモデル応答を模擬した。作業役のCLI、ローカルHTTPのMCP通信、[相談回数と期限の処理](../src/advisor/consult.ts)は実物を使った。

単純な依頼には上と同じ文を使った。別の会話で`For S11 choose A or B?`を1回相談して助言をそのまま返すよう指定し、接続を作り直して同じ会話を再開した。模擬の助言役は呼び出しごとに入力にない識別文字列を返した。

| CLI・作業モデル                   | 単純な依頼のID・相談回数 | 相談のID（新規と再開で一致） | 新規→再開の証跡                                                                                                                         |
| --------------------------------- | ------------------------ | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code・`claude-opus-5-5`    | `9d54bc151a`・0回        | `e923c2d246`                 | `--session-id`→`--resume`。両方で`tools/list`に`consult`、`tools/call`は各1回で`ok`                                                     |
| Codex・`gpt-6.2-sol`              | `12d391c24e`・0回        | `c2c482ff1b`                 | `thread/start`→`thread/resume`。各1回の`consult`が`ok`。両方で`thread/read`のツール結果と最終回答が識別文字列を含んだ                   |
| Antigravity・`gemini-4-neon-high` | `3ae1b66baa`・0回        | `c21df29563`                 | `session/new`→`session/load`。両方で`server/discover`、`initialize`、`tools/list`の順に到達。`consult`が見え、`tools/call`は各1回で`ok` |

単純な依頼では3CLIとも`consult`を取得した上で`S11OK`と答えた。相談時は新規・再開とも同じ作業モデルで、各最終回答がその回の識別文字列と一致した。Codexでは途中の説明も本文通知に含まれるため、最終回答を分けて照合した。

### 並行相談の個別中断

同じ質問で3CLIから相談した。初回はClaude Codeが5秒で期限切れとなり、次は3件がそろう前に検証側が応答を返した。どちらも個別中断の判定から除いた。

期限を120秒にし、3件が助言待ちになってからClaude Codeの進捗通知に登録された中断処理だけを呼んだ。

| 対象会話                 | MCPの結果   | 作業役の応答に含まれた識別文字列 |
| ------------------------ | ----------- | -------------------------------- |
| Claude Code `bdfb6a1905` | `cancelled` | 0件                              |
| Codex `88339b303d`       | `ok`        | 自分の1件のみ                    |
| Antigravity `080f3a6236` | `ok`        | 自分の1件のみ                    |

## 接続元も模擬した境界条件

3接続の会話IDをすべて`S11`とし、接続ごとに同じ要求IDを使った。上限は各5回、期限は5秒。モデルに届いた計12件は、いずれもメッセージが1件でツール指定はなかった。実Copilotがファイルを操作できないことは未確認。

| 要求IDと操作                         | 3接続での結果                                                   |
| ------------------------------------ | --------------------------------------------------------------- |
| 3で送信を拒否                        | 全件`denied`。モデル呼び出し0件、消費は各1回                    |
| 4と5を並行し、Claude Codeの4だけ中断 | 対象は105msで`cancelled`。残る5件は350〜351msで各自の助言を受信 |
| 5を再送                              | 全件`stale`。消費は各3回のまま                                  |
| 6の応答前にターンの版を更新          | 全件`stale`。古い助言は0件                                      |
| 7のモデル応答を5.35秒遅延            | 全件5001〜5002msで`timeout`。遅着3件の適用は0件                 |
| 8を送信                              | 全件`limit`。消費は各5回のまま、追加のモデル呼び出し0件         |

初回は模擬側で同一オブジェクトの版を書き換えたため、比較元の版も変わり、要求6で3件とも古い助言を受け取った。通常タブの実装に合わせ、状態の取得ごとに独立した値を返すよう模擬側を直して再確認した。

## 実Copilotでの再確認条件

1. PRの最終HEADを含むPC版で「会話の接続」を使う。CLI側のツール実行許可と外部送信への同意を別々に確認する。
2. AI機能とGitHub Copilotの利用が許可され、サインイン済みのPCプロファイルを使う。Advisorを実行する拡張ホストで上記のAPIから作業役と異なるモデルを1件以上取得できたら、3CLIの開始・再開時に利用確認と`tools/list`での`consult`登録を確かめる。合成データだけを使い、各回の宛先・本文を確認して拒否と許可を試す。
3. 各CLIで相談の省略、許可後の正常応答、ファイル操作と再相談の禁止、並行中の個別中断、期限切れ、重複、上限、再開後の配送先と作業モデルの維持を確認する。上記で未確認の項目は合格に含めない。単体・静的検査とVS Code統合テスト一式も今回の実機確認には含めていない。
