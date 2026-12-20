# AntigravityでローカルのモデルとはなすためにGemini形式の変換処理を作るか

- 状態: 調査中
- モード: general
- 開始日: 2026-12-21

## 問い

- 決めたいこと: Antigravity（agy CLI）の会話をOllamaのローカルのモデルで動かすため、Gemini形式とOllamaの間の変換処理を拡張機能が持つか、持たないなら何で代えるか（Issue #2630 項目1・2）
- 目的: Claude Code・Codexと同じく、Antigravityでも会話の内容を外部のモデルへ送らずにローカルのモデルと会話できるようにするか、できないなら理由を残して未対応と表示する。この判断で #2434・#2437 のAntigravity分の扱いが決まる
- 制約 (必ず満たすこと):
  - 会話の内容を、利用者が選んだ接続先以外のモデルへ送らない。確かめられないことがあればクラウドの既定で動かさずに断る（`docs/design.md` §14.117「守ること」）
  - ツールの拒否と応答途中の中断が効く（#2630 受入基準）
  - 利用者のagyの設定（`~/.gemini/antigravity-cli/settings.json`）を拡張が書き換えない
  - 公開repoへ非公開の情報を出さない
- 決めないこと: Claude Code・Codexのローカル会話の作り（実装済み）。#2630 項目6（macOS・Windowsの実機確認）
- 仮定:
  - 利用者は1人で、Antigravityは通常Googleアカウントでログインして使っている（`~/.gemini/`にOAuthのトークンのファイルがある）
  - ローカルの推論先はOllama（`agent.localInference.endpoints`で登録済みのもの）
- 前提の確認:
  - 依頼文の前提「AntigravityはGemini形式の接続先しか受け取れず、Ollamaへ直接はつなげない」は正しい。agy 1.6.1のモデルURLの形式は`gemini-api://`・`blade:`・`evergreen:`・`beyond-api://`の4つだけで（F1）、公式資料の接続先の差し替えもGemini互換の接続先だけ（F2）
  - #2422 にはこの前提の根拠が書かれていなかった。今回、実物で確かめた

## 評価基準

| 基準 | 重み | 理由 |
| --- | --- | --- |
| C1 目的の達成 | 3 | 外部のモデルへ送らずに会話でき、ツールの拒否と中断が効くこと。Issueの受入基準そのもの |
| C2 送り先の検証と断り | 3 | 送り先を確かめられ、確かめられなければ断れること。§14.117の守ることで、外すと事故が公開repoの利用者に及ぶ |
| C3 作る・保つ手間 | 2 | 変換処理の量と、agyの更新への追随。agyは数日おきに版が上がる |
| C4 利用者の手間と既存設定への影響 | 2 | 追加で入れる物、設定の書き換え、ログイン状態との両立 |
| C5 後続の進み | 1 | #2434・#2437のAntigravity分と、総合検証 #2441 が進められるか |
| C6 戻しやすさ | 1 | 採った後にやめる・切り替えるときの手間 |

## 事実

| ID | 事実 | 根拠 (file:line・コマンド・URL) |
| --- | --- | --- |
| F1 | agy 1.6.1のモデルURLの形式は`gemini-api://<base_url>/models/<model_name>`・`blade:`・`evergreen:`・`beyond-api://`の4つ。OpenAI互換やOllama形式は無い | `strings $(readlink -f ~/.local/bin/agy)`のエラー文「Expected format: gemini-api://…, blade:…, evergreen:…, or beyond-api://…」 |
| F2 | 公式の手順: `settings.json`に`"modelProvider":"gemini"`、環境変数`GEMINI_API_KEY`、接続先の差し替えは`GOOGLE_GEMINI_BASE_URL`。`GEMINI_API_KEY`が無いと起動しない | https://antigravity.google/docs/cli-settings 、`agy changelog`のGEMINI_API_KEY対応の項と`GOOGLE_GEMINI_BASE_URL`の修正の項 |
| F3 | Ollama本体がGemini形式（`generateContent`）を受ける公式の記載は見つからない。Gemini形式からOllamaへ変える第三者の物はある | Web検索（Ollama Gemini API compatibility generateContent）。Ollamaの公式資料は直接読んでいない |
| F4 | LiteLLMのプロキシは`POST /v1beta/models/{model}:generateContent`と`streamGenerateContent`で、任意のモデルをGemini形式で呼べると公式資料にある | https://docs.litellm.ai/docs/generateContent 、https://docs.litellm.ai/docs/supported_endpoints 。手元では動かしていない |
| F5 | 隔離したHOME（`modelProvider:"gemini"`）、`GEMINI_API_KEY=dummy`、`GOOGLE_GEMINI_BASE_URL`をループバックの偽の接続先にして`agy acp --disable-telemetry`でsession/new→promptを送ると、偽の接続先の応答で会話が終わった（stopReason end_turn）。届いた要求は題名用の`gemini-3.1-flash-lite:streamGenerateContent?alt=sse`（tools無し）と本体の`gemini-3.1-pro-preview:streamGenerateContent?alt=sse`（functionDeclarations 15件、本文約49KB） | 2026-12-21の実測（`acp_probe.py`と偽の接続先`fake_gemini.py`、作業用ディレクトリ） |
| F6 | F5の実行中のconnect()は127.0.0.1への2件と`/var/run/nscd/socket`だけで、外部のアドレスへの接続は0件。プロキシへの接続も0件 | `strace -f -e trace=connect`の集計 |
| F7 | `--disable-telemetry`を付けない`agy -p`では、プロキシへ`CONNECT play.googleapis.com:443`が2件あった（推論は偽の接続先へ届いた） | 2026-12-21の実測 |
| F8 | ACPのsession/newが返すモデルの一覧は組み込みのGeminiの名前（`gemini-4-neon-*`など）で、ローカルのモデル名ではない。要求のパスのモデル名はagyが決める | F5の実測のsession/newの応答 |
| F9 | `customModels`という設定はバイナリと更新履歴にあるが、公式資料に書式が無い | `agy changelog`の該当項、Web検索で資料が見つからない |
| F10 | `agy acp`には`--settings`が無い。`--app-data-dir`・`--cli_dir_name`・`--disable-telemetry`はある。拡張は`agy acp`を起動する | `agy acp --help`、`src/antigravity/acp.ts:108` |
| F11 | `GEMINI_API_KEY`の接続ではRemote Control・`--remote-agent`・音声入力が使えない。Web検索・題名・commitメッセージはFlash-Liteのモデルを使う | `agy changelog`の該当項 |
| F12 | 拡張には、Claude Code・Codex用のローカル推論の部品（接続先の登録・開始前の照合・送信の遮断）が`src/localInference/`に23ファイル・3,736行ある | `ls src/localInference`、`wc -l`、`docs/design.md` §14.117 |
| F13 | #2434・#2437のAntigravity分は「ACPのモデル選択が端末内の推論先に結び付くことを確認する」で、#2630の判断の後に再開すると書かれている | `gh issue view 2434`・`2437`の本文 |
| F14 | agyは短い間隔で版が上がり、要求の中身も変わる（12-17に1.5.32、12-19に1.6.1。独自の接続先へ送る要求から一部の項目を外した修正がある） | #1457のメモ、`agy changelog` |

## 案

| ID | 概要 | 最も強い長所 | 出所 (依頼・調査・抜け漏れ探索) |
| --- | --- | --- | --- |
| A | 作らない（現状維持）。理由を#2630に残して未対応の表示を続ける。#2434・#2437のAntigravity分は未対応として閉じる | 追加の保守がゼロ。agyの変更に引きずられない | 依頼 |
| B | 拡張機能の中に変換処理を作る。ループバックでGemini形式（`streamGenerateContent`のSSE・`generateContent`・モデル一覧）を受け、Ollamaの`/api/chat`へ変える。agyは隔離したapp-data-dir（`modelProvider:"gemini"`）・起動ごとの使い捨ての`GEMINI_API_KEY`・`GOOGLE_GEMINI_BASE_URL`・`--disable-telemetry`で起動する | 送り先・中断・ツールを拡張が全部握れる。既存の`src/localInference/`の照合と遮断をそのまま使える | 依頼 |
| C | 既製の変換プロキシ（LiteLLMなど）を利用者が立て、拡張はAntigravity用の接続先として登録し、Bと同じ隔離の起動で向けるだけにする | 変換を作らずに済む。変換の正しさは既製品の側が保つ | 調査 |

併用策: agyがOpenAI互換やOllamaの形式に対応したら作り直しを検討する再開条件を#2630に書く。

除外した案:
- 利用者の`~/.gemini/antigravity-cli/settings.json`に`modelProvider`を書いて切り替える: 制約「利用者のagyの設定を書き換えない」に反する。書くとGoogleアカウントでの通常の会話も切り替わる（F2）

### 2周目で潰すこと（中断時点の申し送り）

1. 偽の接続先（作業用ディレクトリの`bin/fake_gemini2.py`。モードはファイル`mode`で`tool`・`hang`・`die`・`text`を切り替える）とACPのクライアント（`bin/acp_probe.py`。`session/request_permission`へ拒否を返す処理と`session/cancel`を足す）で次を測る: (a) functionCall（`write_file`）を返したときに許可の要求が来て、拒否するとファイルが作られず、functionResponseが戻るか (b) `session/cancel`でHTTPのストリームが切れるか (c) 応答の途中で接続先を切ったときに再試行の先と外部への接続（strace）
2. ACPの`session/set_model`に`gemini-api://…`のモデルURLを渡せるか（F8の名前の結び付き）
3. Bの起動はF5と同じく、HOMEを丸ごと隔離する形に書き直す（指摘1）。隔離で利用者のagyのskill・規約・MCPが読み込まれないことを案Bの短所に書く
4. 評価基準に「C7 第三者のコードを会話の経路に置く危険」（重み2）を足す。理由: LiteLLMはPyPIで2026年に2回乗っ取られた（https://osv.dev/vulnerability/PYSEC-2026-2 、抜け漏れ探索1周目の指摘。一次資料は未読）
5. F3を更新: Ollamaの公式資料の互換はOpenAIとAnthropicだけ（https://docs.ollama.com/ 、抜け漏れ探索1周目が確認）
7. 外部への接続0件（F6）は`--disable-telemetry`付きの結果だけ。付けないと`play.googleapis.com`へ接続する（F7）。B・Cは拡張が必ず付けて起動することを条件にし、C2の評価に書く
6. 案D（既製の単体の中継を拡張が同梱して起動する）を案に足すか、除外の根拠を書く。文脈長（約49KB・関数15件、Ollamaの既定4k）はB・C共通の注意として書く

## 比較表

## 推奨

## 残る不確実性

## 周回ログ

| 周 | 調べたこと | 新規 (事実/案/反証/基準) | 結論を変えうる指摘 | 次の周で潰すこと |
| --- | --- | --- | --- | --- |
| 1 | agyのバイナリ・更新履歴・`--help`、公式資料、Ollama・LiteLLMの資料、偽の接続先でのACPの実測とstrace、#2422・#2434・#2437の本文 | 14/3/0/6 | 4（HOMEの隔離とF5の条件の差、ツール・中断・接続先停止の未測定、customModelsで名前を結び付けられる可能性、Cの供給網の危険の基準が無い） | 下の2周目の続き |
| 2（途中） | customModelsの書式（`agy -p "/model"`で候補5種を試し、どれもローカル名は並ばず）。`--model gemini-api://127.0.0.1:18431/models/qwen-local`の`agy -p`は偽の接続先へ届き、パスは`/v1beta/models/127.0.0.1:18431/models/qwen-local:streamGenerateContent`になった（名前は届く）。本体の要求の関数は15件: read_file・run_command・manage_task・update_steps・send_message・schedule・invoke_subagent・define_subagent・manage_subagents・write_file・edit_file・search_web・run_workflow・swarm・ask_question | 事実2/案0/反証0/基準0（未記入） | 未実施（抜け漏れ探索はまだ） | 次の(1)〜(6) |
