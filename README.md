# Agent Sessions (VSCode Extension)

CLIコーディングエージェント（Codex / Claude Code / Antigravity）をVS Codeのエディタタブで扱う拡張機能。

いまは`main`で1から作り直している（[#2943](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2943)）。**普段使う人は旧版を使う。**

## 今できること・できないこと

作り直し版は2.0.x。会話・計画・資料の画面があり、Claude Code・Codex・Antigravityにつながっている。

- できる: コマンド「Agent Sessions: 新しい会話」で会話タブを開き、Claude Code・Codex・Antigravityのどれかと話す。変更とコマンドの許可、質問への答え、中断もタブの中で行う
- できる: 応答中に送った指示は待ち行列に入り、応答が終わると先頭から1件ずつ送られる。送る前なら、直す・消す・並べ替えができる。急ぐ指示は「今すぐ伝える」で、今の作業を止めずに届ける。許可や質問の返事を待っている間は使えず、AIが答えの文を書いている途中なら、書き終わってから読まれることがある
  - 中断・失敗・VS Codeの開き直しの後は、「続けて送る」を押すまで次を送らない。開き直した後は、認証情報に見える部分を伏せた文のまま送る
  - 待ち行列から送った文と「今すぐ伝える」で送った文には、届いたかを確かめるための印（`［発言の番号 …］`）が末尾に付く
- できる: 会話のタブを閉じても作業は続く。「前の会話を開く」で開き直し、「会話を閉じる」で止める
- できる: 「前の会話を開く」には、ターミナルや旧版で始めた会話も「CLIの履歴」として並ぶ。選ぶと前のやり取りが出て、同じ会話の続きを送れる。ほかの画面で開いたまま両方で続けると、やり取りが記録から抜けることがあるので、先に閉じる
- できる: 左の列の「Agent Sessions」で、返事を待っている物と動いている会話を、VS Codeで開いている全部のリポジトリの分まで見る。件数はステータスバーと、一度開いた後はアイコンにも出る
- できる: 会話の途中でも、権限（毎回聞く・編集は任せる・確認を省く・先に計画を出す）と、モデルと、考える深さを選び直せる。次に送る発言から効き、次の会話もそこから始まる。選んだ権限で実際に許す範囲は、欄の下に出る
  - 応答の途中で選び直しても、今の応答と「今すぐ伝える」には、前の権限が効く。待ち行列の指示は、入れたときの権限と、送るときのモデルを使う
  - 権限は、CLIの設定より優先する。ただし、CLIの設定で許してある操作は、「毎回聞く」でも聞かないことがある
  - 「確認を省く」は、公開（pushやマージなど）、取り消せない操作、セキュリティに関わる操作と、中身を読めないコマンド（名前が変数で決まる物など）の前だけ聞く。迷ったら「毎回聞く」を選ぶ
    - スクリプトの中身と、`ssh`の先で動く物は見えないので、その中の公開や削除は聞かれずに進む。Codexでは、AIが開いたままにしたシェルへ後から打ち込む文字も、見えないことがある
    - `GH_TOKEN`などの環境変数の認証は、AIのコマンドへ渡さないことがある。`gh`と`glab`は、`gh auth login`と`glab auth login`で保存した認証で使う
    - Linux（WSLを含む）のClaude Codeでは、`bwrap`と`socat`が無いと選べない。Windowsでは、どのCLIでも選べない（WSLなら使える）。macOSでは確かめていない
  - 設定の「Agent Sessions: Auto Mode」をオンにすると、「確認を省く」の会話は、上の聞く操作も全部聞かずに進み、通した操作を会話に残す。変数が空だと`/`の下を全部消す`rm`だけは断り、AIに書き直させる。既定はオフで、リポジトリの設定からはオンにできない
  - 設定の「Agent Sessions: Allowed Publishing」に自分のリポジトリを書くと、「確認を省く」の会話で、そこへのpush・PR（MR）の作成・マージを、行き先と送る中身を確かめてから聞かずに通し、通した操作を会話に残す。既定は空で、リポジトリの設定からは足せない。書き方は下の「公開を先に許す」
- できる: 権限で「先に計画を出す」を選んで頼むと、変更の前に計画が出る。差し戻すと次の版が出て、承認すると同じ会話のまま、計画の前に選んでいた権限で実行へ進む
- できる: HTMLの資料をVS Codeの中で開く。エクスプローラーでHTMLファイルを右クリックし「HTMLの資料を開く」を選ぶ。書き直されると、見ている所のまま中身が替わる。資料への指摘と承認は、選んだ会話へ送れる
- できない: 旧版のそのほかの機能。作る順は[#2943](https://github.com/Sylphy0052/VSCode-Codex-Extension/issues/2943)にある

CLIは、入れてログインを済ませた物を使う。見つからないときは、設定`agentSessions.claude.path`・`agentSessions.codex.path`・`agentSessions.antigravity.path`に実行ファイルのパスを書く。

旧版の設定のうち、実行ファイルの場所（`claude.executablePath`・`codex.executablePath`）、モデルと考える深さ、会話の自動命名のオンとオフは、新しい設定を書くか画面で選ぶまで、そのまま使う。利用者の設定に書いた値だけを読み、リポジトリの設定に書いた値は使わない。権限は引き継がず、「毎回聞く」から始まる。

計画が承認されるまでは、CLIの設定で許してある変更も通さない。Codexでは、計画の間だけ、プラグインと外部アプリ（connectors）と、許可を代わりに返すフックを使わない。Antigravityでは、計画の間だけ下位のエージェントを使わせない。Antigravityの計画は、LinuxとmacOSの形の見張りを使うので、Windowsでは始められない。

### 公開を先に許す

「確認を省く」の会話で、決めたリポジトリへのpushと、PR（MR）の作成・マージを、聞かずに通すようにする。利用者の`settings.json`に、許すリポジトリを1件ずつ書く。

```json
"agentSessions.allowedPublishing": [
  {
    "repository": "github.com/me/app",
    "allow": ["push", "create", "merge"],
    "mergeInto": ["main"]
  }
]
```

| 項目         | 意味                                                                                                                                                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `repository` | `host/持ち主/名前`                                                                                                                                                                                                                         |
| `allow`      | 許す操作。`push`、`create`（PRやMRを作る）、`merge`（自分が作ったPRやMRをマージする）。`gh pr create`は、`--head`を書かないと今のブランチも送ることがあるので、`push`の許しも要る                                                          |
| `mergeInto`  | マージ先にしてよいブランチ。`create`か`merge`を許すなら要る                                                                                                                                                                                |
| `pushTo`     | 作業ブランチのほかに、直にpushしてよいブランチ（任意）。作業ブランチは、名前が`feat/`・`feature/`・`fix/`・`docs/`・`chore/`・`refactor/`・`test/`・`ci/`・`perf/`・`research/`・`spike/`・`worktree-`で始まる物で、書かなくてもpushできる |

**`mergeInto`か`pushTo`に書いたブランチへの反映で、本番への反映やリリースが自動で動くなら、それも聞かずに起きる。**

次の物は、書いてあっても聞く。

- 強制push、ブランチやタグの削除、リリース。ただし、許したマージと一緒に、送り元の作業ブランチ（`feat/`などで始まる物）を消すのは聞かない（`--delete-branch`など）
- 認証情報らしい物、CIの定義、中身を確かめられないファイル（画像やGit LFS）を含むpush
- ほかの人のPR、forkから来たPRのマージ
- 変数などで、動かすまで行き先や中身が決まらない形と、`if`や`( … )`のような込み入った書き方
- リポジトリの設定（`.git/config`）で、行き先や、一緒に動くコマンドが変わりうるとき。`core.hooksPath`で選んだ場所にフック（`pre-push`など）がある場合も含む。`.git/hooks`にあるフックは、聞かれずに動く
- submoduleのあるリポジトリでの、PRやMRの作成とマージ。リポジトリの`.git`の中に`glab`の設定があるときの、MRの作成とマージ
- 行き先と中身を10秒で確かめ終わらないとき

ほかのコマンドとつないだ公開と、`gh pr merge --admin`は、AIに直し方を返してやり直させる。直さずに同じコマンドが来たら聞く。つないだままでよいのは、`cd 場所 &&`・`echo`・`| tail`・`| grep 語`・`gh pr view`など、決めた物だけ。

案件の名前など、認証情報のほかの非公開の情報が混じっていても見つけられない。

Claude Codeでは、確かめて通した公開を、CLIの囲い（書ける場所と通信を絞る仕組み）の外で動かす。囲いの中からは、相手に届かないため。

- この設定が空でも、確認の画面で利用者が許可した公開は、同じく外で動かす。確認の文に「全体を囲いの外で動かす」と出る
- ほかの操作が混じる物と、リポジトリの設定やフックで別のコマンドが一緒に動く物は、許可しても外へ出さない。後の場合は、確認の文に理由が出る
- Autoモードで通した物にも、外で動かす指定を足さない。`git push … | tail`や`gh pr create`は、相手に届かずに失敗することがある

CodexとAntigravityでは、リポジトリの設定などで一緒に動く別のコマンドも、利用者が許可すると囲いの外で動く。確認の文に「送り方が変わりうる」などの理由が出たら、リポジトリの設定を見てから許可する。

## 旧版の入手

旧版の最後のタグは`v2026.1230.783`。[このReleaseのVSIX](https://github.com/Sylphy0052/VSCode-Codex-Extension/releases/download/v2026.1230.783/vscode-codex-extension.vsix)をダウンロードして入れる。

```bash
curl -fL -o vscode-codex-extension.vsix https://github.com/Sylphy0052/VSCode-Codex-Extension/releases/download/v2026.1230.783/vscode-codex-extension.vsix
code --install-extension vscode-codex-extension.vsix --force
```

使い方と設定は[旧版のREADME](https://github.com/Sylphy0052/VSCode-Codex-Extension/blob/v2026.1230.783/README.md)にある。CLIの導入からは[導入手順](docs/setup.md)を参照する。

## 旧版への戻し方

新旧は同じ拡張IDなので、並べては入れられない。2.xを入れた後で戻すときは、上のコマンドで旧版を`--force`で入れ直し、コマンドパレットで`Developer: Reload Window`を実行する。戻す操作は実機で確かめていない。

## 開発の始め方

Node.js 24系とVS Code 1.90以降を使う。

```bash
git clone https://github.com/Sylphy0052/VSCode-Codex-Extension.git
cd VSCode-Codex-Extension
npm ci
npm run check
```

2.xは普段のVS Codeへ入れず、F5（`Run Extension`）か隔離したVS Codeで動かす。詳しくは[開発ガイド](CONTRIBUTING.md)を参照する。

## 文書

- [開発ガイド](CONTRIBUTING.md): コードの構成、npm script、版と公開
- [導入手順](docs/setup.md): VS CodeとCLIの導入、旧版のインストール
- [作り直しの置き場と進め方](docs/decisions/2026-12-29-rewrite-repo-placement.md)
- [作り直し版の画面](docs/decisions/2026-12-30-rewrite-screens.md)
- [目的と決定の台帳](docs/purpose-ledger.md)
- [リポジトリ衛生](docs/repository-hygiene.md)

`docs/`直下で「旧版用」と書いた文書は、作り直し版には当てはまらない。

## ライセンス

MIT（[LICENSE](LICENSE)）
