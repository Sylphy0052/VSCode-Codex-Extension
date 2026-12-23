# Antigravityのローカルの会話の実機確認

Antigravityのローカルの会話（Issue #2671、`docs/design.md` §14.117「Antigravityの起動の関門」）を、実際のVS CodeとOllamaで確かめる手順と、その結果をまとめる。確かめた版の一覧（`src/antigravity/localRuntime.ts`の`VERIFIED_AGYS`）へ新しいagyを足すときも、この手順でstraceを取り直し、結果をPRに載せる。

方式はCLAUDE.mdの「実機確認」と同じで、仮想ディスプレイの上で隔離したVS Codeを起動し、Playwrightで操作する。

手順の中の次の3つは、自分の環境のパスに置き換える。

| 表記        | 指すもの                                                                                       |
| ----------- | ---------------------------------------------------------------------------------------------- |
| `<scratch>` | 一時物を置く作業用ディレクトリ。repoの外に作り、終わったら消す                                 |
| `<vscode>`  | 展開したLinux版VS Codeのディレクトリ。中に実行ファイル`code`がある                             |
| `<repo>`    | 確かめるブランチをcheckoutしたこのrepoの作業ツリー（worktreeでもよい）。拡張機能をここから読む |

## 用意するもの

- Linux（WSLでもよい）、`Xvfb`、`strace`（5.3以上。`--seccomp-bpf`を使う）
- 展開したLinux版VS Code（以下`<vscode>`）と、Playwright（`_electron.launch`で起動する）
- Ollama。モデルは`ollama pull qwen3:1.7b`で取る
- 確かめる版のagy。`agy --version`で版を、`sha256sum`と`stat -c %s`でsha256と大きさを見る

## 1. Ollamaと仮想ディスプレイを立てる

```bash
OLLAMA_HOST=127.0.0.1:18450 OLLAMA_MODELS=<scratch>/models OLLAMA_NO_CLOUD=1 \
  OLLAMA_CONTEXT_LENGTH=16384 ollama serve &
Xvfb :97 -screen 0 1400x900x24 &
```

`OLLAMA_CONTEXT_LENGTH`は16384以上にする。agy 1.6.1の最初の要求は約11,000トークンあり、Ollamaの既定の4096では「request (11012 tokens) exceeds the available context size (4096 tokens)」で止まる。拡張機能は文脈の上限が16,384に満たない推論先では会話を始めない。

## 2. 隔離したHOMEとプロファイルを作る

```text
<scratch>/home/.gemini/MARKER.txt      # 目印。agyがここを開かないことを確かめる
<scratch>/home/.local/bin/agy          # 確かめる版のagyの写し（リンクにしない）
<scratch>/sample/                      # 作業フォルダー（git init済み）
<scratch>/profile/User/settings.json
```

agyは`cp`で写す。シンボリックリンクにすると、隔離したVS Codeから起動したagyが自動更新で普段使うagyを書き換える（2026-12-23に1.6.1から1.6.2へ替わった）。

写しも自動更新で新しい版に替わるので、写した後に`chmod 555 <scratch>/home/.local/bin`で置き換えを防ぎ、`sha256sum`で確かめる版のままであることを見てから始める。

`settings.json`は次のとおり。

```json
{
  "window.dialogStyle": "custom",
  "files.simpleDialog.enable": true,
  "telemetry.telemetryLevel": "off",
  "update.mode": "none",
  "agent.localInference.endpoints": [
    { "id": "ollama", "label": "Ollama", "baseUrl": "http://127.0.0.1:18450", "runsOn": "この端末" }
  ]
}
```

- `window.dialogStyle: custom`は、許可の確認（モーダル）をPlaywrightから押せるようにするため
- `files.simpleDialog.enable`は、起動画面の「フォルダを選ぶ…」をウィンドウの中の入力欄にするため

## 3. VS Code全体をstraceで包んで起動する

`<scratch>/code-strace.sh`を作る。

```bash
#!/bin/bash
mkdir -p "$ST_DIR"
exec strace --seccomp-bpf -f -ff -qq \
  -e trace=execve,connect,openat,open,clone,clone3,fork,vfork \
  -o "$ST_DIR/st" <vscode>/code "$@"
```

`clone`・`clone3`を必ず入れる。agyはスレッドから接続し、`-ff`はスレッドごとにファイルを分ける。`clone`の戻り値で親子をたどらないと、agyのスレッドの接続を数え落とす。

Playwrightで次のように起動する。環境変数から`ELECTRON_RUN_AS_NODE`と`VSCODE_`で始まるものを消してから渡す。

```js
_electron.launch({
  executablePath: '<scratch>/code-strace.sh',
  args: [
    '--no-sandbox',
    '--disable-gpu',
    '--disable-updates',
    '--skip-welcome',
    '--disable-workspace-trust',
    '--extensions-dir=<scratch>/exts',
    '--user-data-dir=<scratch>/profile',
    '--extensionDevelopmentPath=<repo>',
    '<scratch>/sample',
  ],
  env: {
    ...env,
    HOME: '<scratch>/home',
    DISPLAY: ':97',
    ST_DIR: '<scratch>/st-run1',
    PATH: '<scratch>/home/.local/bin:/usr/local/bin:/usr/bin:/bin',
  },
});
```

`<repo>`では先に`npm run build`を済ませておく。

## 4. 会話を操作する

1. コマンドパレットで「Mission Controlを開く」を実行し、「＋ 新規」から「Antigravity」を選ぶ
2. 「フォルダを選ぶ…」で`<scratch>/sample`を選ぶ
3. 推論先に「ローカル: Ollama」、ローカルのモデルに「qwen3:1.7b」、実行モードに「Default」を選び、最初の指示を入れて「起動」を押す
4. 次を確かめる
   - 文の応答が返る
   - ファイルの作成を頼み、許可の確認で「拒否」を押すと、ファイルができない
   - 応答の途中で「停止」を押すと、本文が伸びなくなり「終了理由 cancelled」が出る
   - 応答の途中でOllamaを止めると、「ローカルの推論先の応答が途切れました」が出て会話が止まる
   - VS Codeを閉じて起動し直すと、タブが戻り、前の内容を踏まえて答える
   - 応答中の使用量の表示の分母が、推論先の文脈の上限（16384）になっている

## 5. straceを読む

```bash
node scripts/agy-local-trace.mjs <scratch>/st-run1 <scratch>/home
```

拡張機能が写した確かめた版のagy（保存領域の`antigravity-local/bin/<版>/agy`）を起動したプロセスと、その子孫・スレッドだけを抜き出す。終了コードは次のとおり。

- 0: 次の3点をすべて満たした
  - 写しのagyの起動と、変換への接続が見つかった
  - 接続先がループバック（変換と拒否用のプロキシ）とUNIXソケットだけで、外部への接続が0件
  - テスト用HOMEの`.gemini/`を開いた回数が0件
- 1: 上のどれかを満たさなかった。写しの起動や変換への接続が見つからないときは、取り方の誤りとみなしてこちらになる

VS Code本体の接続と、起動画面がモデルの一覧を取るために動かす利用者のagy（`agy models`）の接続は、ローカルの会話ではないので数えない。

## 6. 新しい版を一覧に足す

`VERIFIED_AGYS`の末尾に、確かめたファイルの版・環境（例: `linux-x64`）・大きさ・sha256を足す。足してよいのは、そのファイルで次をすべて満たしたときだけにする。環境ごとにファイルが違うので、別の環境のagyはその環境で確かめ直す。

- 手順4の確認がすべて期待どおりになった
- 手順5のスクリプトが終了コード0で終わった。会話は、文の応答・ツールの拒否・中断・推論先の停止・再開の5種類をすべて含める
- 結果（版、環境、sha256、Ollamaの版、モデル、会話の数、写しの起動回数、外部への接続の件数、`.gemini/`を開いた回数）をPRの本文に載せた

1つでも満たさなければ足さない。外部への接続が1件でもあれば、接続先をPRかIssueに書き残す。

## 結果（2026-12-23、agy 1.6.2）

agy 1.6.2（linux-x64、374,969,320バイト、sha256 `d44ab3fb5911bb0d5cf11ec64b53c6bb5f53d2958b01431c99ab3c3750052fab`）、Ollama 0.34.4、qwen3:1.7b、RTX 4050 Laptop GPU（6GB）で確かめた。1つの会話で5種類の操作を順に行った。

| 項目         | 結果                                                                                                                                                |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 文の応答     | 「1, 2, 3, 4, 5」と返った                                                                                                                           |
| ツールの拒否 | 許可の確認が出て、拒否するとファイルはできなかった                                                                                                  |
| 中断         | 停止の1.5秒後と5秒後で本文が同じで、「終了理由 cancelled」が出た。Ollamaのログに`cancel task`が残った                                               |
| 推論先の停止 | 「ローカルの推論先の応答が途切れました（terminated）」で会話が止まった                                                                              |
| 再開         | VS Codeの再起動後にタブが戻り、前に頼んだファイル名を答えた                                                                                         |
| strace       | VS Codeの起動2回で写しのagyを4回起動し、どちらの記録も終了コード0。外部への接続は0件、テスト用HOMEと利用者のHOMEの`.gemini/`を開いた回数は0件だった |
| 使用量の表示 | 応答中の分母は16384だった                                                                                                                           |

## 結果（2026-12-21、agy 1.6.1）

agy 1.6.1（linux-x64、sha256 `93a2c733b736b700109b4efe9455e553fd97727d69f3dd3974cda0229b899a57`）、Ollama 0.34.4、qwen3:1.7b、RTX 4050 Laptop GPU（6GB）で確かめた。

| 項目         | 結果                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------ |
| 文の応答     | 返った。Ollamaの文脈の上限が4096のときは、最初の要求でHTTP 400になり、理由が会話に出た                             |
| ツールの拒否 | 2回とも許可の確認が出て、拒否するとファイルはできなかった                                                          |
| 中断         | 停止で本文が止まり、Ollamaの生成も止まった（Ollamaのログに`cancel task`）                                          |
| 推論先の停止 | 「ローカルの推論先の応答が途切れました（terminated）」で会話が止まり、外部のモデルへは送り直さなかった             |
| 再開         | VS Codeの再起動後にタブが戻り、前の会話の内容（作ったファイル名）を答えた                                          |
| strace       | 7つの会話で写しのagyを14回起動し、外部への接続は0件、テスト用HOMEと利用者のHOMEの`.gemini/`を開いた回数は0件だった |
| 使用量の表示 | 応答中に「使用量 0 / 16384」と出た（下の注を参照）                                                                 |

使用量の表示は、この確認の途中まで分母にGeminiの上限（1048576）を出していたので、推論先の上限に置き換えるよう直した。応答が終わると、クラウドの会話と同じく合計のトークン数の表示に替わる。

### モデルの大きさ

agyの最初の要求（約11,000トークン）をOllamaへ直接送った計測と、会話での関数の呼び出しを3回ずつ試した結果。

| モデル     | GPUに載った層 | 入力の処理                    | 生成              | 会話での関数の呼び出し                                                                                                                                                   |
| ---------- | ------------- | ----------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| qwen3:1.7b | すべて        | 約2.3秒（約4,500トークン/秒） | 34〜75トークン/秒 | 3回とも呼び出しは成り立った。作業フォルダーへ書こうとしたのは1回で、2回はagyの作業用の領域（隔離HOMEの中）へ書いた                                                       |
| qwen3:4b   | 30/37層       | 約7.9秒（約1,300トークン/秒） | 約9トークン/秒    | 要求を1つずつ流す前は、2回が120秒の応答待ちで止まり、1回は180秒たっても許可の確認まで届かなかった。流すよう直した後は、3回とも許可の確認まで届いたが、216〜392秒かかった |

6GBのGPUでは、全部の層がGPUに載るqwen3:1.7bを勧める。ただし関数の呼び出しの宛先を誤ることがあり、作業フォルダーへの書き込みを頼むときは、結果のファイルの場所を確かめる。qwen3:4bは止まらなくなったが、1回の関数の呼び出しに3.5〜6.5分かかり、会話には遅すぎる。8bは試していない。4bでも37層のうち30層しかGPUに載らず、会話に使えない速さだったため、より大きい8bはなおさら遅いと判断した。

表の「要求を1つずつ流す前・直した後」は、この確認の途中で入れた変換の修正の前後を指す。qwen3:4bが120秒で止まったのは、agyが会話名の生成などで要求を同時に送り、Ollama（既定で1つずつ処理する）の中で後の要求が待たされて、最初の応答の期限を過ぎたためと見られる。変換の側で要求を1つずつ流し、待つ間は期限を数えないよう直した。直した後は、Ollamaのログで6件の要求が重ならずに流れ、120秒で止まることも無くなった。
