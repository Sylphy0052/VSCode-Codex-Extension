# GitHubでの初期設定

[ホスト判定](../../gitlab-develop/references/host-routing.md)で確認した`GITHUB_REPO`を各リポジトリ操作に指定する。点検と適用を分ける。

## オンボーディング

`command -v gh`、`gh auth status --hostname github.com`でCLIと認証を確認する。CLIが無い場合は導入方法を示す。認証が必要なら`gh auth login --hostname github.com`を案内する。ローカルの`AGENTS.md`・`CLAUDE.md`・`CONTRIBUTING.md`を確認し、作業場所、ブランチ、検証の規約を把握する。

## セットアップ

```bash
gh repo view "github.com/$GITHUB_REPO" \
  --json defaultBranchRef,visibility,viewerPermission,mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed,deleteBranchOnMerge,hasWikiEnabled
gh api --hostname github.com "repos/$GITHUB_REPO/rulesets"
```

- 設定取得に失敗した項目は不明とする。デフォルトブランチは`defaultBranchRef.name`で確認する。
- マージコミットを作れるか、squashが設定上有効か、マージ後にブランチが自動削除されるかを確認する。自動削除は明示許可済みの操作に限るので、有効ならマージ前に影響を伝える。
- 設定変更はユーザーが選んだ項目だけを、変更権限のあるアカウントで行う。例としてマージコミットを有効にし、squashを無効にする場合は`gh repo edit "github.com/$GITHUB_REPO" --enable-merge-commit=true --enable-squash-merge=false`を使う。適用後は再取得する。
- ブランチ保護・rulesetと必須チェックは読み取りの範囲で確認する。APIの権限エラーを保護設定がない根拠にしない。
- 規約の追加が許可された場合は、`gh`の使用と対象リポジトリのブランチ運用、自己マージ・削除の条件を`AGENTS.md`または`CLAUDE.md`に記録する。
