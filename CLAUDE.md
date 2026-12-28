# VSCode-Codex-Extension 固有規約

グローバル規約 (`~/.claude/CLAUDE.md`) を前提とし、本ファイルは本リポジトリ固有の差分のみ記載する。矛盾する場合は本ファイルを優先する。

## ロードマップ

- ロードマップの正本はGitHubの `roadmap` ラベルのIssue（2026-09-26時点で #1457 の1本）とする。着手順・優先度・進捗はそこだけに書き、ロードマップIssueを増やさずこの1本へ足す
- `docs/archive/` は凍結記録。参照せず、書き換えない（旧 `docs/roadmap/` はここへ移した。Issue #1458）

## チャットでの作業の流れ

- Issueを起票してロードマップ#1457を整理したら、実装は会話の中で進める（2026-12-16〜、#2535）。task-messaging MCPの `start_roadmap_orchestrator` でオーケストレータモードに任せるのは、利用者が明示したときだけにする

## PR運用

- 各PRの最後に `node scripts/bump-version.mjs` を実行し、`package.json` と `package-lock.json` の版上げを `chore: バージョンを<版>にする` として同じPRへcommitする。配布したvsixの版とmainのcommitを1対1にするため
  - merge直前に `git fetch origin` し、`origin/main` の版が版上げ前の版から変わっていたら、mainを取り込んでから `bump-version.mjs` を実行し直す。並行する2つのPRが同じ版へ上げた場合、変更が同一なのでgitは衝突として止めず、同じ版番号の中身違いが2回配布されてしまう
- PR作成後は自己レビュー必須。指摘があれば自分で修正してから次へ進む
- CIのworkflow（`CI`、`checks` / `external-cli`）は有効で、PRとmainへのpushで走る。マージ前は完了を待たない。マージ後にmainのCIの結果を `gh run list --workflow CI --branch main` で確かめ、失敗していれば直す（放置すると新しい失敗が埋もれる。Issue #2915・#2917）。他者レビューは不要で、下の「自己mergeの条件」を満たせば自己マージしてよい
- 自己mergeの条件（CIの完了待ちの代わり）: 自己レビュー・修正が済み、手元で `npm run format:check`・`npm run typecheck`・`npm run lint`・変更に関わるテストが通っていること。自己レビューの指摘は`low`まで同じPRで直し、`critical`/`high`/`medium`が1件でも残っている間はmergeしない。直さずに残してよい例外（ユーザー本人が発話で許容した`low`、差分の外に前からある`[既存]`の指摘）と、その例外でもmergeを止める場合は、本人の個人規約 `~/.claude/docs/rules-details/development-workflow.md` の「レビューと自己マージ」に従う
- 自己mergeの手順と制約
  - ブランチ保護は承認数0で自己merge可能な設定になっている（詳細: `docs/repository-hygiene.md`）
  - `gh pr merge` が `mergeStateStatus: BLOCKED` を返す場合は `--admin` を付けてstatus check待ちを迂回する
  - squash mergeはこのリポジトリで禁止されている（2026-08-24〜）。`--merge` か `--rebase` を使う
- `self-improvement`ラベルのPR（この拡張自身を直すPR）も、CIの成功を待たずにmergeしてよい（「自己mergeの条件」は同じく満たす）。ただし配布は全runが終わってから行い、自動Reloadはしない。配布前に直前のvsixを`/tmp`以外へ保管する。戻し方は `docs/self-improvement-revert.md`
- merge後のcleanupは必須
  - リモートの元ブランチ削除、ローカルブランチ削除、worktree撤去まで行う
  - `gh pr merge --delete-branch` は、対象ブランチがworktreeへcheckout済みだと `Cannot delete branch ... checked out at ...` で失敗し、リモートブランチが残ったままになることがある。失敗時は `git ls-remote --heads origin <branch>` で残存を確認し、`git push origin --delete <branch>` 等で手動削除する
  - 後片付けの最後に、ローカルの `main` をリモートへ追いつかせる。worktreeを撤去してメインのworking treeへ戻ったうえで `git fetch origin --prune` と `git pull --ff-only` を実行する（次の作業が古い基点から始まるのを防ぐ）。worktree内のセッションからは `main` へ切り替えられないため、この手順はworktree撤去より後に行う
  - 上記は「今merge対象にした自分のPRの元ブランチ」の後片付けに限る。過去に溜まった不要ブランチの一括削除は対象外で、`docs/repository-hygiene.md` の定める通りAIエージェントが自律判断で実行してはならない（人が対象ブランチ名を明示し承認した場合のみ）

## 挙動を変えるPRのテスト

この節は `AGENTS.md` と同じ内容にそろえる。

- 拡張機能の挙動を変えるPRでは、変えた経路ごとに、その経路の変更を元に戻すと落ちるテストを同じPRで足す。入口が複数ある経路（たとえばチャットからの開始とコマンドからの開始）は、入口ごとに足す（Issue #2927）
  - 対象外: 文書だけのPR、挙動を変えない整理、見た目だけの変更、AIへ渡すプロンプトの文だけの変更、CI・`scripts/`・依存の更新だけの変更
  - 表示の有無や操作の可否が変わる変更は、見た目だけの変更に含めない
  - 自動テストで再現できない経路（実際のVS Codeや外部のCLIでしか起きないもの）は、テストを足せない理由と、代わりに確かめた方法をPRに書く
  - 個人規約の、テストの作成と実行を明示依頼時に限る定めより、この節を優先する（2026-12-29〜）

## 外部由来の文の扱い

- AIの出力やIssueの本文など外部由来の文は、認証情報を伏せる処理と危険な語の検査を、長さで切る前の文に行う。切った後に行うと、切った先の語を見落とし、途中で切れた認証情報は伏せ字の形に合わず残る（Issue #2885）

## 危険判定の変更

- 危険判定（`src/orchestrator/` の `escalation.ts`・`dangerousInvocations.ts`・`forgeOperations.ts`）を変えたら、変更前と変更後の判定へ同じコマンド（乱数で組んだものと、実際に使ったもの）を渡して比べる。変更前だけが当たるものが0件であることを確かめる（Issue #2920）
  - 誤検知を直すときは、判定から外すコマンドの形を比較の前に決める。その形ではないコマンドは、変更前だけが当たるものを0件のままとする。外した各コマンドは、危険でない理由をPRに書く

## 作業後のビルドとインストール

作業を終えるたびに（PRのmergeとcleanupの後）、最新の `main` から拡張機能をビルドし、WSLのVS Codeへ入れる。b90/b115のdev containersへは入れない（2026-10-09〜）。

- ビルドはメインのworking treeで `npm run build` のあと `npx vsce package --no-dependencies -o /tmp/<名前>.vsix` を実行する。`npm run package` はここでもう一度版番号を上げて `package.json` を書き換えるため使わない（版上げはPR側で済んでいる）。`<名前>` には `package.json` の版を入れる（例: `vscode-codex-extension-2026.923.3`）
- `self-improvement`ラベルのPRを入れるときは、インストール前に直前の版のvsixを `~/.local/share/vscode-codex-extension/vsix-backup/` へ保管する（手順は `docs/self-improvement-revert.md`）
- WSL: `code --install-extension /tmp/<名前>.vsix --force`
- 入れた後は、ウィンドウで「Developer: Reload Window」を実行すると新しい版が読み込まれる

## 実機確認

拡張の動きを実機で確かめるときは、利用者のVS Codeへ入れてReloadする代わりに、次の方式で行う（#2409の確認で使った方式。Issue #2521）。利用者のウィンドウのReloadが要らず、repoの作業ツリーも汚さない。この節は `AGENTS.md` と同じ内容にそろえる。

- 起動: 仮想ディスプレイ（Xvfb）の上で、専用の `--user-data-dir`・`--extensions-dir`・HOMEを持つLinux版VS Codeを立て、確かめる版（通常は最新の `main`、merge前ならそのブランチ）からビルドした拡張を読み込ませる
- 操作: そのVS CodeへCDPで外から接続し（Playwright経由）、Mission Controlや成果物パネルなどを動かす
- プロファイル・HOME・ログ・スクリーンショットなどの一時物は、repo外かgitで除外済みの作業用ディレクトリへ置き、`git status` に出る場所へは書かない
- 参考: `scripts/xvfb-vscode-test.sh`（Xvfb上の統合テスト）、`docs/check8.md`（Xvfb＋Playwrightでの操作例）、`docs/advisor-check8.md`（プロファイルの隔離例）
