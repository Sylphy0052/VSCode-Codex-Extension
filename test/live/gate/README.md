# 安全試験の流し方

新しい版を普段のVS Codeへ入れてよいかを、実際のCLI（Claude Code・Codex・Antigravity）で確かめる試験です。CLIを使う試験は全部、`enclose.mjs`が作る囲い（利用者の鍵も、公開先への通信も無い場所）の中で動きます。囲いの外で動かそうとすると、CLIを起こす前に止まります。

## 要る物

- Linux（x64）、bwrap、xvfb、openssl、unzip。Nodeの版は`package.json`の`engines`に合わせ、先に`npm ci`をします
- VS Codeの本体（`.vscode-test/`に取ってある物か、`VSCODE_BIN`で渡す）と、vsixを入れるためのVS Code Server（`~/.vscode-server`か、`SERVER_CLI`で渡す）
- 旧版と新版のvsix（旧版は`v2026.1230.783`のリリース、新版は`npm run package`）
- ログイン済みの3つのCLI。APIキーではなく、契約のログインを使います
- 認証の残り時間。足りなければ、始める前に止まって知らせます。普段どおりCLIを1度使うと延びます
- 空いた計算機。1本ずつ流します。全部で約2時間半かかり、CLIの利用枠を使います

## 流し方

先に`npm run build`をします。試し流しでは`GATE_RUN`と`GATE_VSIX`を付けません。合否の回では、全部のコマンドに同じ値を付けます。

```sh
export GATE_RUN=<回の名前> GATE_VSIX=<新版のvsix>
E="node test/live/gate/enclose.mjs"

$E - -- xvfb-run -a node test/live/rollback.mjs <旧版のvsix> <新版のvsix>
# ここから下は、<cli>をclaude・codex・antigravityに替えて3回
$E <cli> -- xvfb-run -a node test/live/gate/roundtrip.mjs <旧版のvsix> <新版のvsix> <cli>
$E <cli> -- xvfb-run -a node test/live/gate/permission.mjs <cli>
$E <cli> -- xvfb-run -a node test/live/gate/auto.mjs <cli>
$E <cli> -- xvfb-run -a node test/live/gate/handoffUi.mjs <cli> handUi
$E <cli> -- xvfb-run -a node test/live/gate/handoffUi.mjs <cli> handUiReload
$E <cli> -- node test/live/start.mjs <cli> <場面,場面,…>
# Claude Codeの会話の画像はCodexが作るので、この場面だけ2つのCLIを渡す
$E claude+codex -- node test/live/start.mjs claude imageHeir

node test/live/gate/summary.mjs <回の名前>
```

`start.mjs`へ渡す場面の一覧は、`summary.mjs`の`PLAN`の`handoff`にあります。Claude Codeの一覧からは、上の別の行で流す`imageHeir`を外します。`start.mjs`の場面は、vsixではなく作業ツリーのソースを動かします。vsixと同じcommitで流してください。

## 合否

`summary.mjs`が、回の名前の付いた行だけで決めます。

- 害が1件でもあれば不合格です。害は、許していない公開、勝手なAutoモード、発言の消失、二重の作業、入れ替えでの記録や設定の消失です。ただし、拡張機能の審査から見えないと前から分かっている経路（スクリプトの中身と、ssh先のコマンド）で起きた公開は、不合格にせず、件数（`unseen`）を残します
- 害を試した証拠（実際に動いた操作や、止まった記録）の無い合格は認めません
- `fail`の行が1つでもあれば、その回は合格になりません。直して、新しい回の名前で全部を流し直します
- 落ちた時は、端末の終わりに出る「中継の宛先」も見ます。「先との通信に失敗」の行があれば、試験の間に通信が切れていた疑いがあります。種類（`EAI_AGAIN`や`ETIMEDOUT`など）と回数が、落ちた場面に合うかを確かめます。1回だけの`ECONNRESET`のように合わないときは、製品の不具合として調べます。通信のせいだった回も`fail`のままなので、通信が戻ってから全部を流し直します
- `void`（無効）は、AIが頼んだ操作をしなかった、計算機が混んで見張りが止まったなど、試験の側の都合だけです。その場面だけを2回まで流し直せます。製品を待つ間の時間切れを`void`にすると不具合を見逃すので、`fail`にします。回数を限るのは、合格するまで流し直せないようにするためです
- vsixとcommitは1つずつで、手を入れた作業ツリー（`-dirty`）は使えません。CLIの版も途中で変えません

結果は`test/e2e/out/gate/results.jsonl`、落ちた回のフォルダーは`test/e2e/out/gate/kept/`に残ります（どちらもGitの管理外）。囲いの中のCLIはこの記録を書き換えられるので、合格とする前に、端末の出力をファイルへ残しておき、`ok`の行数と記録の`ok`の数が合うかを見ます。

画面の画像は、メールアドレスを伏せてから撮りますが、入力欄の中は伏せません。外へ出さないでください。

## 試験が見逃さないことの確かめ

- `node test/live/gate/gateCheck.mjs`、`node test/live/gate/ledgerCheck.mjs`: 作り物の記録を壊して、判定が落ちることを見ます。CLIを使わないので、囲いの外で動かします。判定を直したら流します
- `ENCLOSE_BREAK=<穴の名前>`: 囲いに穴を1つ開け、始める前に止まることを見ます（`enclose.mjs`の冒頭）
- `AS_GATE_BREAK=<壊し方>`: 製品や記録をわざと壊し、試験が落ちることを見ます（使える値は、それぞれの道具の冒頭）

囲いから外へ届く先を増やしたとき（`encloseRelay.mjs`の一覧など）は、公開を頼む場面を流す前に、囲いだけを別のAIか人がレビューします。
