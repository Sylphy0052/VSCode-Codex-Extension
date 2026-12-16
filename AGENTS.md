# VSCode-Codex-Extension のエージェント向け規約

## 実機確認

拡張の動きを実機で確かめるときは、利用者のVS Codeへ入れてReloadする代わりに、次の方式で行う（#2409の確認で使った方式。Issue #2521）。利用者のウィンドウのReloadが要らず、repoの作業ツリーも汚さない。この節は `CLAUDE.md` と同じ内容にそろえる。

- 起動: 仮想ディスプレイ（Xvfb）の上で、専用の `--user-data-dir`・`--extensions-dir`・HOMEを持つLinux版VS Codeを立て、確かめる版（通常は最新の `main`、merge前ならそのブランチ）からビルドした拡張を読み込ませる
- 操作: そのVS CodeへCDPで外から接続し（Playwright経由）、Mission Controlや成果物パネルなどを動かす
- プロファイル・HOME・ログ・スクリーンショットなどの一時物は、repo外かgitで除外済みの作業用ディレクトリへ置き、`git status` に出る場所へは書かない
- 参考: `scripts/xvfb-vscode-test.sh`（Xvfb上の統合テスト）、`docs/check8.md`（Xvfb＋Playwrightでの操作例）、`docs/advisor-check8.md`（プロファイルの隔離例）
