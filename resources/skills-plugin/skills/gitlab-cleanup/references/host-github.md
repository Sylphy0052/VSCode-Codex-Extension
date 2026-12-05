# GitHubでのマージ後の整理

[ホスト判定](../../gitlab-develop/references/host-routing.md)で確認した`$GITHUB_REPO`を使う。[SKILL.md](../SKILL.md)の順序に沿って、削除の可否と実行を分ける。完了記録は[記載例](note-template.md)を参照し、GitHubではコメントとして扱う。

## PRと作業ブランチを確認する

```bash
gh pr list --repo "github.com/$GITHUB_REPO" --state merged --limit 5 --json number,title,headRefName,baseRefName
gh pr view <PR番号> --repo "github.com/$GITHUB_REPO" \
  --json state,mergeCommit,baseRefName,headRefName,headRefOid,isCrossRepository,closingIssuesReferences
```

- 指定済みなら一覧は省略する。PR番号とIssue番号は正の整数と確認してから使う。
- `MERGED`、対象の統合ブランチ、マージコミット、作業ブランチの対応を確認する。`git fetch origin --prune`の後、マージコミットと削除候補のtipが統合ブランチの祖先であることをそれぞれ確認する。統合ブランチへの反映は対象のworktreeで`git pull --ff-only`を使い、失敗したら理由を報告する。
- Issueは`closingIssuesReferences`の対象リポジトリとの一致とユーザーの指定から確定する。対象を確定できないときはIssueへの書き込みを保留する。
- 統合ブランチ、作業中のブランチ、未マージのtipは削除候補から外す。ローカルとリモートのtipを別々に確認し、当該PRの`headRefOid`に一致するものだけを削除候補にする。同名ブランチのtipが異なる場合は残して報告する。フォークからのPRでは元リポジトリのブランチを削除対象にしない。

## Issueを締め、roadmapに反映する

ユーザーが許可した範囲で実行する。ローカルの作業記録を読み、必要なら`gh issue view <Issue番号> --repo "github.com/$GITHUB_REPO" --json body,state,url`で最新状態を取得する。完了条件を満たしたことを確認できた場合に完了記録を投稿する。

```bash
gh issue comment <Issue番号> --repo "github.com/$GITHUB_REPO" --body-file <完了記録.md>
gh issue close <Issue番号> --repo "github.com/$GITHUB_REPO"
```

マージ時に閉じられたIssueにはcloseを重ねない。本文に状態欄があり、その更新も許可されている場合は最新本文との変更箇所を確認し、`gh issue edit <Issue番号> --repo "github.com/$GITHUB_REPO" --body-file <更新本文.md>`で反映する。別の更新が入ったことを確認した場合は本文の上書きを保留する。

roadmapへの反映は[GitHub向けroadmap手順](../../gitlab-roadmap/references/host-github.md)の`update --check <Issue番号> --closed`に沿って行う。

## 許可された作業対象を削除する

ブランチ、worktree、ローカル作業ファイルは、削除対象と影響範囲を示し、明示許可を得た項目だけを削除する。実行直前にtipと作業状態を再確認する。

- 作業ディレクトリに変更や未追跡ファイルがある場合は、内容を確認して報告する。自動でstashや破棄を行わない。
- 対象ブランチに他のworktreeがある場合は、`git worktree list`とそのworktreeの状態を確認する。削除が許可された、変更のないworktreeだけを`git worktree remove <パス>`で撤去する。現在のworktreeで対象をチェックアウト中なら、他で使用中でない統合ブランチに安全に移れる場合に限り移る。対象ブランチを使用中のworktreeが残る場合はローカルブランチの削除を保留する。
- ローカルは祖先と`headRefOid`への一致を再確認し、実行環境が許可する場合に`git branch -d <ブランチ>`を使う。保護フックで拒否された項目は保留し、対象と理由を報告する。
- リモートは[ホスト判定](../../gitlab-develop/references/host-routing.md)に従い送信先を照合し、`git ls-remote --heads origin refs/heads/<ブランチ>`で残存とtipを確認する。すでに自動削除されていれば完了とする。保護設定や実行環境が削除を拒否したら、対象、確認したtip、保留理由を利用者へ伝える。実行環境が削除を許可していて、tipが`headRefOid`に一致する場合だけ、`git push --force-with-lease=refs/heads/<ブランチ>:<headRefOid> origin --delete <ブランチ>`を使う。
- 許可済みのローカル作業ファイルを対象パスごとに削除する。統合ブランチのworktreeで`git fetch origin --prune`と`git pull --ff-only`を行い、残存と未処理の理由を報告する。

## Wikiを判断する

`gh repo view "github.com/$GITHUB_REPO" --json hasWikiEnabled`で可否を確認する。変更内容に対応するWikiページがあり、Wikiの更新・コミット・pushまで許可されている場合は、同じリポジトリのGitHub Wikiに反映する。
