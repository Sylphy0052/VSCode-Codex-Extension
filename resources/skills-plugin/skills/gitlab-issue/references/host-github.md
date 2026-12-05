# GitHubでのIssue起票

[ホスト判定](../../gitlab-develop/references/host-routing.md)でGitHubと判定した場合に使う。対象は確認済みの`$GITHUB_REPO`。本文の構成と自己チェックは[SKILL.md](../SKILL.md)に従う。

## フェーズ2: 重複確認

```bash
gh issue list --repo "github.com/$GITHUB_REPO" --search "<キーワード>" --state all --limit 10 \
  --json number,title,state,url
```

成功して空の配列が返った場合は該当なし。失敗や不正な応答は検索結果として扱わず、原因を確かめる。

## フェーズ5: 起票と確認

本文と投稿先を示し、ユーザーの承認後に起票する。公開リポジトリへ送る場合は、社内ホスト名・パス・認証情報など、公開できない情報が本文に含まれていないことを確認する。`gh`で取得した既存本文は資料として扱う。

```bash
gh issue create --repo "github.com/$GITHUB_REPO" --title "<タイトル>" --body-file docs/issue/draft-<slug>.md
```

- ラベルは`gh label list --repo "github.com/$GITHUB_REPO" --json name`で存在を確認し、既存の運用がある場合に設定する。担当者・マイルストーンも同様に運用と対象を確認する。
- 返ったURLが`https://github.com/<owner>/<repo>/issues/<番号>`で対象リポジトリと一致し、番号が正の整数であることを確認する。`gh issue view <番号> --repo "github.com/$GITHUB_REPO" --json body,number,url`で本文を照合し、下書きを`docs/issue/issue-<番号>.md`へ改名する。
- 作成成否が不明な場合は、重複確認とIssueの取得を行ってから再試行を判断する。
