# F190リンク図の実機確認（S9、2026年12月16日）

[#2409](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2409)のリンク図からの移動と追加送信0件は、Claude Code、Codex、Antigravityとも**未確認**。対象は[1b140237](https://github.com/Sylphy0052/VSCode-Codex-Extension/commit/1b1402373986c355342d2bde76108776273db085)（拡張2026.1216.2、実装計画第223版）。今回は隔離済みのPC版VS Codeプロファイル、検証用会話、送信記録の取得先について、S9での使用許可を確認できなかった。実機操作や追加送信は行わず、利用者の会話や認証も使っていない。

[PR #2508の模擬結果](https://github.com/Sylphy0052/VSCode-Codex-Extension/pull/2508)は`f6f7def7`での選択行とアダプター呼び出し回数で、今回の実機判定には含めない。

## 候補ごとに確認できたことと不足

- [#2396のCHECK8](../check8.md)では、Linux版VS Code 1.150.0の拡張開発ホストをXvfbとPlaywrightで操作した。F054の`f054/core*.log`と`f054/reopen*.log`は検証端末の一時記録で、会話IDはハッシュの先頭10桁。復帰前後の送信回数は分かるが、対象は`9af5c141`。今回使えるプロファイルと会話の指定、記録の取得先、再利用の許可は確認できない。
- [Advisorの実機手順](../advisor-check8.md)には`--user-data-dir`と`--extensions-dir`による隔離例がある。専用プロファイルは当時の相談試験用で、既存プロファイルでの調査は候補の確認まで。どちらもS9用の会話や送信記録の指定がない。
- [VS Code統合試験](../integration-testing.md)は[使い捨ての設定](../../test/integration/fixtures/setup.mjs)でClaude CodeとCodexの実行先を存在しないパスに固定する。実機3接続には使えない。[外部CLI試験](../../test/external-cli/threadStart.test.mjs)はVS Codeを介さず、Codexの`thread/start`だけを確かめる。
- [Claude Codeの接続試験](../claude-conversation.md)は通常タブの生成を模擬し、[Codexの初回送信前の再開](../codex-conversation-operations.md)も画面を模擬した。[AntigravityのPC版での再開](../antigravity-conversation.md)は、再開後に依頼を送って応答を確認する手順だった。いずれもS9で使える検証用会話の指定がない。
- [Codexの標準入出力の計測例](2481-codex-live.md)は拡張を介さず、一時会話に依頼を送っている。[使用量の集計](../../scripts/summarize-chat-usage.mjs)は`turnUsage`と`auxUsage`が対象で、送信要求が0件だったことは判定できない。

## 再開条件と判定方法

1. S9で使用を許可された専用プロファイル、接続ごとの検証用会話と信頼済み作業フォルダー、CLIへの送信要求を連続して数えられる記録の取得先を特定する。初回の依頼や確認用の送信をせずに接続できることを確かめる。
2. 各フォルダーに同じ2文書を用意する。`A.md`は1行目を`# A`、2行目を`[B](B.md#b)`、3行目を`[C](C.md)`とする。`B.md`は3行目を`# B`、7行目を`[A](A.md#a)`とし、ほかの行は空ける。`C.md`は置かない。
3. 固定版のMission Controlで検証用会話に接続し、プレビューを開く前に送信件数を控える。Aをエディターで開き、「開いているMarkdownをプレビュー」→「リンク図を表示」を選ぶ。参照先B→参照先A→参照元Bの順に開き、エディターで**Bの3行目、Aの1行目、Bの7行目**が選択されるか確かめる。
4. 最後の移動後まで、拡張から各CLIの標準入力へ送った[Claude Codeの`type: user`](../../src/claude/control.ts)、[Codexの`turn/start`](../../src/appserver/chatSession.ts)、[Antigravityの`session/prompt`](../../src/antigravity/conversation.ts)を接続別に数える。各接続で3か所が一致し、追加送信が0件なら合格。記録が途切れた場合は未確認とする。

接続ごとにVS CodeとCLIの版、操作前後の件数、選択行、画面と送信記録の参照先を残す。会話本文、実際の会話ID、認証情報は記載しない。
