# 開発ガイド

作り直し版（2.x）に手を入れるための情報をまとめる。何ができるかは[README.md](README.md)、置き場と進め方の決定は[docs/decisions/2026-12-29-rewrite-repo-placement.md](docs/decisions/2026-12-29-rewrite-repo-placement.md)にある。

## セットアップ

```bash
git clone https://github.com/Sylphy0052/VSCode-Codex-Extension.git
cd VSCode-Codex-Extension
npm ci
npm run check
```

Node.js 24系とVS Code 1.90以降を使う。

## npm script

| コマンド                            | 内容                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------ |
| `npm run build`                     | ビルドする                                                                     |
| `npm run typecheck`                 | 型を検査する                                                                   |
| `npm run lint`                      | ESLintで検査する                                                               |
| `npm run format`                    | Prettierで整形する                                                             |
| `npm run format:check`              | 整形に準拠しているかを検査する                                                 |
| `npm test`                          | `test/`のテストを実行する（vitest。VS Codeなし）                               |
| `npm run test:e2e`                  | 隔離したVS Codeを起動し、実際に操作して確かめる                                |
| `npm run test:live -- <cli> [場面]` | 囲いの中で、本物のCLIで計画・再開・変更の拒否・中断・質問を通す                |
| `npm run test:live:ui -- <cli>`     | 囲いの中で、隔離したVS Codeから本物のCLIを使い、計画から資料への指摘までを通す |
| `npm run check`                     | 書式・lint・型・テストを同時に実行し、通ればビルドする                         |
| `npm run package`                   | vsceでVSIXを作る。版は上げない                                                 |

検査を通すためにテストを弱めたりskipしたりしない。

## 動かし方

**順2に合格するまで、2.xを普段のVS Codeへ入れない。** 拡張IDが旧版と同じなので、入れると旧版が置き換わる。

- F5（`Run Extension`）で、開発用のウィンドウを開く
- `npm run test:e2e`で、専用のプロファイルとHOMEを持つVS Codeを仮想ディスプレイの上で動かす。Linuxと`xvfb-run`が要る。VS Codeは、`VSCODE_BIN`に書いた実行ファイルか、`.vscode-test/`にある物を使う。画面は`test/e2e/out/`に残る

## 構成

```text
src/
  shared/         画面とやり取りする型と、届いた値の検査
  core/           AIを動かす側
    agent.ts      CLIごとの差を吸収する約束。CLIを足すときはこれを実装する
    conversation.ts 会話1つ分の状態。発言、許可、計画、中断
    store.ts      会話・計画・返事の保存
    overview.ts   全部のウィンドウの会話の、今の状態
    board.ts      要対応・仕事・件数など、サイドバーに出す物を選ぶ
    adapters/     CLIごとの実装。Claude Code・Codex・Antigravity
    plan/         計画の書き方の指示、版の比較、HTML
    viewer/       資料への返事を、会話へ送る文にする
  host/           VS Codeとの接続。タブの開閉と、画面へ送る値の組み立て
  webview/        画面（Preact）。chatは会話、planは計画、viewerはHTMLの資料、sidebarは左の列
test/
  unit/           VS Codeを起動しないテスト
  webview/        画面のテスト（jsdom）
  e2e/            隔離したVS Codeのテスト。replay/は決まった応答を返すCLIの代役
```

会話は拡張機能の`globalStorage`の`v2/conversations/<会話の番号>/`に残る。計画への返事は、先に1つのファイルとして残してからCLIへ送る。途中で落ちても、開き直すと届いたかを確かめて送り直す。

HTMLの資料（`src/webview/viewer/`）は、中のスクリプトを動かすが、外とは通信させない。

- `frame.ts`が、通信を禁じるCSPと見張りのスクリプト（`guard.ts`）を文書の先頭に入れ、`sandbox="allow-scripts"`の枠で開く
- WebRTCはCSPでは止まらなかった。見張りが口を消し、口を開け直せる子の枠も外す。この状態で外へ出たHTTP・TCP・UDPが0件であることを、`test/e2e/viewer.spec.mjs`で確かめている
- 外部の部品や計測が、うっかり外へつながるのを止めるための物で、悪意を持って書かれたスクリプトまでは防ぎきれない。後から足す`preconnect`とページの移動は、中身は届かないが、つなぎ先の名前と接続だけが外へ出うる。枠の中から読めるのは資料そのものだけで、ほかのファイルや会話は読めない
- 枠の中から届いた知らせは信用しない。位置と選んだ文だけを受け取り、リンクは行き先を見せて利用者に押させる。送信と承認は、枠の外のボタンだけで行う
- 枠の中からは保存とポップアップができない。資料にある「保存」のボタンは動かない

`src/core`は`vscode`モジュールを読み込まない。VS Codeを起動せずにテストできる状態を保つためである。

## コーディング規約

- TypeScript strict
- 整形はPrettier。eslintは整形を見ないので、`format:check`を別に実行する
- 状態は書き換えず、新しい値を返す
- 未知の入力で壊さない。未知のイベント種別や壊れた行で状態を崩さない

## テスト

- テスト名は振る舞いを日本語で書く
- Arrange-Act-Assertで組み、異常系を入れる
- `test/unit/`と`test/e2e/`は、実CLIを起動せずにテストする。CLIのやり取りは、本物を動かして得た形を使う
- CLIの実装を変えたら`npm run test:live`と`npm run test:live:ui`も通す。どちらも、利用者の鍵も公開先への道も無い囲い（`test/live/gate/enclose.mjs`）の中で動く。流し方と合否の決まりは、[`test/live/gate/README.md`](test/live/gate/README.md)にある。ログイン済みのCLIが要り、利用枠を使うので、`npm run check`には入れていない
- 挙動を変えるPRで足すテストの条件は[AGENTS.md](AGENTS.md)にある

## 変更を入れるときの流れ

1. Issueに仕様と受入基準を書く
2. 実装し、テストを足す
3. `npm run check`を通す
4. `node scripts/bump-version.mjs`で版を上げる
5. Conventional Commitsの短い形式でcommitする（`feat:` `fix:` `refactor:` `docs:` `test:` `chore:` `perf:` `ci:`）
6. PRを作り、自己レビューする。squash mergeはしない

## CI

`main`へのpushでだけ、GitHub Actions（`.github/workflows/ci.yml`）の`checks`ジョブが走る。1ジョブで書式・lint・型・テストを同時に実行する。PRでは走らないので、マージ前は手元の`npm run check`で確かめる。カバレッジの下限は無い。

## 版と公開

- 版は2.0.0からのsemver。作る順が1つ合格したら2番目、PRごとに3番目を上げる
- `node scripts/bump-version.mjs [patch|minor]`（既定は`patch`）が`package.json`と`package-lock.json`の版を上げる
- タグ`v2.*`をpushすると`.github/workflows/release.yml`がVSIXを作る。タグと`package.json`の版が違うと止まる
- GitHub Releaseはprereleaseで、「Latest」にしない。`main`へのpushでは公開しない

## 旧版の修正

必要なときだけ、旧版の最後のタグから`release/legacy`を切って直す。VSIXは手元で作る。

```bash
git switch -c release/legacy v2026.1230.783
npm ci
npm run build
npx vsce package --no-dependencies
```

版は、公開済みの旧版の最大より上を手で付ける。旧版の`npm run package`は版を振り直すので使わない。2回目以降は、既にある`release/legacy`を使う。

## 過去の失敗から残している決まり

- 文書を分割・移動するときは、その文書が参照している文書と、その文書を参照している文書の両方を洗い出す。「◯◯にある」という記述はリンクが切れずに内容だけ古くなるので、移動元を名指ししている文も探して直す
- 検査が緑だった、grepが0件だった、と報告する前に、対象がその検査や検索の範囲に入っているかを確かめる。できれば実装を一度わざと壊して検査が落ちること、既知の例をパターンが拾えることを確かめる
- 既存の宣言とそのJSDocの間に新しい定義を挿入すると、JSDocが別の宣言に付け替わる。挿入した後は対応を確かめる
- 受入条件に数値のしきい値を置くときは、CIで強制されている値か、一度測っただけの値かを区別して書く
