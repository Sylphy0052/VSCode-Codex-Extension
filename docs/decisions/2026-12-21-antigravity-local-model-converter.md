# AntigravityでローカルのモデルとはなすためにGemini形式の変換処理を作るか

- 状態: 決定（2026-12-21 利用者がBを採った。実装は #2671）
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
| C7 第三者のコードを会話の経路に置く危険 | 2 | 会話の全文と作業フォルダーの中身が通る。LiteLLMは2026-03に不正な版が公開された（F20）。抜け漏れ探索1周目の指摘で足した |

## 事実

| ID | 事実 | 根拠 (file:line・コマンド・URL) |
| --- | --- | --- |
| F1 | agy 1.6.1のモデルURLの形式は`gemini-api://<base_url>/models/<model_name>`・`blade:`・`evergreen:`・`beyond-api://`の4つ。OpenAI互換やOllama形式は無い | `strings $(readlink -f ~/.local/bin/agy)`のエラー文「Expected format: gemini-api://…, blade:…, evergreen:…, or beyond-api://…」 |
| F2 | 公式の手順: `settings.json`に`"modelProvider":"gemini"`、環境変数`GEMINI_API_KEY`、接続先の差し替えは`GOOGLE_GEMINI_BASE_URL`。`GEMINI_API_KEY`が無いと起動しない | https://antigravity.google/docs/cli-settings 、`agy changelog`のGEMINI_API_KEY対応の項と`GOOGLE_GEMINI_BASE_URL`の修正の項 |
| F3 | Ollamaの公式資料にある互換のAPIはOpenAIとAnthropicの2つで、Gemini形式は無い。Gemini形式からOllamaへ変える第三者の物はある | https://docs.ollama.com/llms.txt の目次（OpenAI compatibility・Anthropic compatibility）、Web検索 |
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
| F15 | 以下F15〜F19はHOMEを丸ごと隔離し、`--disable-telemetry`付きの`agy acp`で測った。既定のモード（`default`。ほかに`accept-edits`・`plan`）では、`run_command`のfunctionCallに対して`session/request_permission`（`allow_once`・`reject_once`）が届き、拒否するとツールは`failed`になり、ファイルは作られず、ターンは`end_turn`で終わった。一方`write_file`（作業フォルダー内）は許可の要求なしに書かれた | 2026-12-21の実測（`acp_probe2.py`・`fake_gemini2.py`のtoolモード） |
| F16 | 応答の途中で`session/cancel`を送ると、0.2秒で`stopReason: cancelled`が返り、接続先へのHTTPのストリームは切られた | 同上（hangモード） |
| F17 | 接続先が応答の途中で接続を切ると、届いた分の文だけで`end_turn`になり、エラーとして表に出なかった。再試行も外部への接続も無かった | 同上（dieモード） |
| F18 | 接続先が落ちている（ポートが閉じている）と、同じループバックへ11回つなぎ直し、120秒たっても応答が無かった。外部への接続は0件 | 同上（`GOOGLE_GEMINI_BASE_URL`を閉じたポートにした） |
| F19 | `session/set_model`は`gemini-api://127.0.0.1:…/models/qwen-local`も`qwen-local`も`Unknown model ID`で断った。`agy acp`には`--model`が無い。要求のパスのモデル名は`gemini-3.1-pro-preview`（本体）と`gemini-3.1-flash-lite`（題名）に固定される | 同上、`agy acp --help` |
| F20 | LiteLLMは2026-03-24に、認証情報を盗む不正なコード入りの版（1.82.7・1.82.8）がPyPIへ公開された | https://api.osv.dev/v1/vulns/PYSEC-2026-2 |
| F21 | Ollamaの既定の文脈長はVRAMで決まり、24GiB未満は4k。agyの本体の要求は約49KB・関数15件で、4kを超える | https://docs.ollama.com/context-length.md 、F5 |
| F23 | 試作の変換（Python 207行。Gemini形式の`contents`・`systemInstruction`・関数の宣言・`functionCall`・`functionResponse`をOllamaの`/api/chat`へ変え、NDJSONをSSEへ戻す。起動ごとの乱数の鍵を照合し、`num_ctx`を16kにする）を挟み、Ollama 0.34.4の`qwen3:1.7b`（GPU 6GB）で`agy acp`を動かした。思考を切った設定で、(a) 本体の要求（約10.8kトークン）への応答は、関数の呼び出しを構造化せずJSONの文字列として返した（36秒、モデルの読み込みを含む） (b) 別の回では`run_command`を構造化して呼び、必須の引数が足りないエラーを受けて自分で直して呼び直し、許可の要求を拒否するとファイルは作られなかった（5.6秒） (c) `session/cancel`で0.2秒後に`cancelled`が返り、Ollamaの生成も約4秒で止まった（Ollamaのログで500）。思考を入れた設定で、(d) 文の応答（"Hello"）が8.4秒で返った (e) `run_command`を構造化して呼んだが、引数不足のエラーの後は説明の文で終わり、呼び直さなかった。いずれも外部への接続は0件、拒否用のプロキシへの接続も0件 | 2026-12-21の実測（`gem2ollama.py`・`run_real.sh`、作業用ディレクトリの`real-*/conv.log`・`ollama.log`） |
| F24 | agyはプロキシの環境変数に従う。`--disable-telemetry`無しの`agy -p`の外向きの接続（F7）は、`HTTPS_PROXY`・`HTTP_PROXY`に同じ値で指定したプロキシへの`CONNECT`として届いた（どちらの変数が効いたかは切り分けていない）。ループバックの接続先へはプロキシを通らず直接つないだ | F7の実測の`fake.log`（`PROXY CONNECT play.googleapis.com:443`・`antigravity-cli-auto-updater-…run.app:443`）、F23のstrace |
| F22 | 拡張の`agy acp`の起動には組み替え（`wrap`）の口があり、今はレビュー用の隔離（`bwrap`）が使っている。`spawn`には`env`の指定が無く、VS Codeの環境変数をそのまま渡す。`src/localInference/`には`createServer`・`listen`が無い | `src/antigravity/acp.ts:101-109`、`src/antigravity/reviewJail.ts:183`、`rg -n "createServer|\.listen\(" src/localInference`（0件） |
| F25 | 接続先が502とJSONのエラーを返すと、agyは同じ要求を約2分半繰り返したあと、会話に「⚠ agent executor error: generating and …」を出して`end_turn`で終えた。SSEの途中でエラーの事象を返すと、同じ部分の文を約9回繰り返して表示し、約2分半後に`end_turn`で終えた（エラーとしては表示されなかった） | 2026-12-21の実測（`fake_gemini2.py`のerr502・sseerrモード） |
| F26 | agy 1.6.1のバイナリには、隔離を崩しうる名前が入っている。`NO_PROXY`、Vertex AIへの切り替え（`GOOGLE_GENAI_USE_VERTEXAI`・`GOOGLE_VERTEX_BASE_URL`・`GOOGLE_APPLICATION_CREDENTIALS`）、`GOOGLE_API_KEY`、`XDG_CONFIG_HOME`、keyring（`org.freedesktop.secrets`）、共有のローカルサーバー（`cli-server.json`）、自動更新とその停止（`AGY_CLI_DISABLE_AUTO_UPDATE`）、作業フォルダー側の設定（`.mcp.json`・`hooks.json`・`.agents/`・`.gemini/GEMINI.md`）。実際に効くかは確かめていない | `strings ~/.local/bin/agy`（抜け漏れ探索2周目） |
| F27 | agyは自分で自分を更新し、`~/.local/bin/agy`がその場で置き換わる（1.6.1の公開日にバイナリの更新時刻が一致） | `ls -l`の更新時刻、`~/.gemini/antigravity-cli/updater/update_status.json`（抜け漏れ探索2周目） |

## 案

| ID | 概要 | 最も強い長所 | 出所 (依頼・調査・抜け漏れ探索) |
| --- | --- | --- | --- |
| A | 作らない（現状維持）。理由を#2630に残して未対応の表示を続ける。#2434・#2437のAntigravity分は未対応として閉じる | 追加の保守がゼロ。agyの変更に引きずられない | 依頼 |
| B | 拡張機能の中に変換処理を作る。ループバックでGemini形式（`streamGenerateContent`のSSE・`generateContent`）を受け、要求のモデル名を利用者が選んだローカルのモデルへ読み替えて、Ollamaの`/api/chat`へ変える。agyは会話ごとに丸ごと隔離したHOME（`modelProvider:"gemini"`）・許可した環境変数だけ・起動ごとの乱数の`GEMINI_API_KEY`（変換側で照合）・`GOOGLE_GEMINI_BASE_URL`・`--disable-telemetry`・拒否用のループバックのプロキシで起動する | 送り先・中断・ツールを拡張が全部握れる。変換が拡張の中にあるので、失敗を会話へ直接知らせて止められる（F25の弱さを補える）。試作で一巡した（F23） | 依頼 |
| C | 既製の変換プロキシ（LiteLLMなど）を利用者が立て、拡張はAntigravity用の接続先として登録し、Bと同じ隔離の起動で向けるだけにする。モデル名の読み替えはプロキシの設定で行う | 変換を作らずに済む。変換の正しさは既製品の側が保つ | 調査 |

併用策: agyがOpenAI互換やOllamaの形式に対応したら作り直しを検討する再開条件を#2630に書く。

除外した案:
- 利用者の`~/.gemini/antigravity-cli/settings.json`に`modelProvider`を書いて切り替える: 制約「利用者のagyの設定を書き換えない」に反する。書くとGoogleアカウントでの通常の会話も切り替わる（F2）
- D 既製の単体の中継を拡張に同梱して起動する: C7の危険を拡張が配布物として負い、同梱物の更新への追随も拡張に来る。変換の範囲は文・関数呼び出し・SSEで、試作が約200行で一巡した（F23）ため、同梱する利点が小さい。同梱できるNode製の候補は探していない
- ACPの`session/set_model`や`customModels`でローカルのモデル名をagyに選ばせる: `set_model`は断られ（F19）、`customModels`は書式が公開されておらず候補にも並ばなかった（周回ログ2）

## 比較表

点は1〜5（高いほど良い）。括弧内は重みを掛けた点。

| 基準（重み） | A 作らない | B 拡張内の変換 | C 既製のプロキシ |
| --- | --- | --- | --- |
| C1 目的の達成（3） | 1（3）: ローカルで会話できない | 4（12）: 文の応答・構造化した関数の呼び出し・拒否・中断を実物のモデルで確かめた（F23）。小さいモデルでは呼び出しが崩れることがある。失敗の表示は変換側で作る（F17・F18・F25） | 3（9）: 同じ経路のはずだが手元で動かしていない（F4）。失敗の表示はagy任せになる（F25） |
| C2 送り先の検証と断り（3） | 5（15）: 送らない | 4（12）: 送り先は拡張の変換だけ。外向きは`--disable-telemetry`・拒否用のプロキシ・環境変数の許可リストで止め、プロキシへの接続を検出できる（F6・F24）。agyの自動更新（F27）とループバックの迂回（F26）は条件6・7で塞ぐ | 2（6）: プロキシの先の送り先を拡張が確かめられない。プロキシの設定次第でクラウドへ流れる |
| C3 作る・保つ手間（2） | 5（10） | 3（6）: HTTPの中継・形式の変換・隔離の起動・テストを新しく作る。追随する相手はGemini形式だが、確かめ済みの版の一覧をagyの更新に合わせて上げ続ける手間がある（条件6） | 4（8）: 登録と起動だけ |
| C4 利用者の手間・既存設定（2） | 5（10） | 3（6）: 追加で入れる物は無い。隔離するので利用者のagyのskill・規約・MCPは読まれない。ツールを構造化して返せる大きさのモデルが要る（F23 d） | 2（4）: Pythonとプロキシの導入・設定・常駐が要る |
| C5 後続の進み（1） | 2（2）: #2434・#2437のAntigravity分は未対応で閉じる | 5（5） | 4（4） |
| C6 戻しやすさ（1） | 5（5） | 4（4）: 設定で止め、部品を消せば戻る | 4（4） |
| C7 第三者のコード（2） | 5（10） | 5（10）: 新しい依存は無い | 1（2）: 会話の全文が第三者のプロキシを通る（F20） |
| 合計 | 55 | 55 | 37 |

AとBは同点。Aの点の多くは「何もしない」ことから来ていて、重みが最も大きい目的（C1）を満たさない。Cは送り先の検証（C2）と第三者のコード（C7）で大きく劣る。

## 推奨

B（拡張内に変換処理を作る）を推奨する。同点のAに対しては、目的（C1）を満たすのがBだけで、Aの利点はBの条件が崩れたときの戻り先として残せる。

Bを採る条件（実装のIssueの受入基準にする。6〜9は抜け漏れ探索2周目で足した）:
1. agyの起動は、会話ごとに隔離したHOME・空の環境から許可した変数だけ・乱数の鍵・ループバックの`GOOGLE_GEMINI_BASE_URL`・`--disable-telemetry`・拒否用のプロキシの6つを必ずそろえる。1つでも欠けたら起動しない（F22の`spawn`は今はVS Codeの環境変数をそのまま渡すので、ここを変える。F26）
2. 拒否用のプロキシへ接続が来たら、その会話を止めて理由を表示する（F24。外向きの接続が増えたagyの版を検出する）
3. 変換は要求のモデル名に関係なく、利用者が選んだローカルのモデルへ送る（F19）。`num_ctx`を指定する（F21）
4. Ollamaの失敗・途中切断は、変換から会話へ直接知らせ、`session/cancel`で止めてエラーを表示する。agyへエラーを返すだけでは、2分半の再試行や同じ文の繰り返しになる（F25）。接続先が落ちているときも同じ（F18）
5. agyの版を上げたときに、外部への接続が0件かをstraceで確かめる手順を残す（CIは無効のため手作業）
6. 確かめ済みの版のagyだけを動かす。利用者のagyが一覧の版のときにバイナリをsha256付きで拡張の保存領域へ写し、ローカルの会話はその写しを起動する。起動のたびにsha256を照合し、合わなければ断る（F27。自動更新で、確かめていない版がそのまま動くのを防ぐ。実装のIssueの計画の批評で、版を照合して断るだけの形から変えた。照合だけではagyが上がるたびにローカルの会話が止まり、照合から起動までの間に置き換わる隙もあるため）
7. 確かめる範囲を「外部への接続0件」から「つなぐ先が変換とプロキシのポートだけ」に強める。ループバック上の別のサーバー（agyの共有サーバーなど）を経由した送信を見逃さないため（F26）
8. 作業フォルダー側のhook・MCP・規約は隔離HOMEでも読まれうる。§14.117と同じく、会話の先頭でそのことを知らせる（F26）
9. 小さいモデルでは関数の呼び出しが崩れる（F23）。推奨するモデルの大きさを、実装のIssueで測って決める

却下した案と理由（各1行）:
- A 作らない: 重みの最も大きい目的（C1）を満たさない。Bの条件が崩れたときの戻り先にする
- C 既製のプロキシ: プロキシの先の送り先を拡張が確かめられず、会話の全文が第三者のコードを通る
- D 同梱の中継: 第三者のコードの危険を配布物として負う割に、試作の量からみて利点が小さい

## 残る不確実性

- 変換がエラーを返したときのagyの扱いは偽の接続先で確かめた（F25）。変換から会話を止める形（条件4）は作っていない
- 実物のモデルは`qwen3:1.7b`の1つだけ、各1〜2回で測った。構造化した呼び出しは3回中2回、自分で直して呼び直したのは1回（F23）
- F26の環境変数・共有サーバー・作業フォルダー側の設定が実際に効くかは確かめていない。条件1・7・8で塞ぐ前提
- 条件6の写したバイナリが元の場所の外でも動き、自分を更新しないかは確かめていない。確かめ済みの版の一覧を上げる頻度はagyの更新の頻度（数日おき、F14）に引きずられるが、一覧を上げるまでは写しで動き続ける
- Linuxでは`bwrap --unshare-net`でネットワークを切り離す手もある。ただ変換へのループバックもつながらなくなり、変換を同じ名前空間に入れるには拡張の外のプロセスへ出す必要がある。macOS・Windowsでは使えないため、3つのOSで共通に使える拒否用のプロキシを採り、`bwrap`は足さない（実装のIssueの計画の批評で検討した）
- 隔離したHOMEでは利用者のagyのskill・規約・MCPが使えない。一部を写すかは決めていない
- `search_web`などGoogleのサービスを使うツールの挙動は測っていない。拒否用のプロキシで外へは出ないが、失敗の表示は未確認
- macOS・Windowsは測っていない（#2630 項目6。この判断の範囲外）
- 作業フォルダー内の`write_file`は許可の要求なしに書かれる（F15）。これはagyの既定の動きで、クラウドの会話でも同じ

## 周回ログ

| 周 | 調べたこと | 新規 (事実/案/反証/基準) | 結論を変えうる指摘 | 次の周で潰すこと |
| --- | --- | --- | --- | --- |

| 1 | agyのバイナリ・更新履歴・`--help`、公式資料、Ollama・LiteLLMの資料、偽の接続先でのACPの実測とstrace、#2422・#2434・#2437の本文 | 14/3/0/6 | 4（HOMEの隔離とF5の条件の差、ツール・中断・接続先停止の未測定、customModelsで名前を結び付けられる可能性、Cの供給網の危険の基準が無い） | 下の2周目の続き |
| 2 | customModelsの書式（`agy -p "/model"`で候補5種を試し、どれもローカル名は並ばず）。`--model gemini-api://…`の`agy -p`は偽の接続先へ届いた。ACPでのツールの拒否・中断・接続先の途中切断と停止・`set_model`（F15〜F19）。LiteLLMの事故とOllamaの互換・文脈長の一次資料（F3・F20・F21）。試作の変換と実物のOllamaでの一巡（F23・F24） | 事実10/案1（D）/反証1（customModelsでの結び付けは不可）/基準1（C7） | 2（agyが外向きの接続を増やす版への備え→条件2、途中切断が黙って成功になる→条件4） | 抜け漏れ探索の2周目 |
| 3 | 前提の検証（premise-verifier）でF22・F23・F24の誤りと根拠不足を直した。思考を入れた設定で文の応答とツールを測り直した。変換の失敗をagyがどう扱うか（F25）。抜け漏れ探索2周目: 環境変数・自動更新・ループバックの迂回・作業フォルダー側の設定（F26・F27） | 事実3/案0/反証1（F23(a)は文の応答ではなかった）/基準0 | 0（順位は変わらない。Bの条件に6〜9と条件1・4の強化を足した） | 無し。結論を変えうる新しい発見が出なかったので周回を終える |
