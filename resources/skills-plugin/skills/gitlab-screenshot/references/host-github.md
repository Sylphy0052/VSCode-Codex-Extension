# GitHubでのスクリーンショット添付

[ホスト判定](../../gitlab-develop/references/host-routing.md)で確認した`GITHUB_REPO`を使う。撮影と画像の目視確認は[共通手順](../SKILL.md)に従う。投稿する前に、対象Issue・PRの番号と公開範囲を確認する。

```bash
gh repo view "github.com/$GITHUB_REPO" --json visibility,viewerPermission
```

対象が`PUBLIC`なら画像が公開される。非公開でも添付URLの扱いを考慮し、撮影した画像に秘密情報・個人情報がないことを確認する。公開範囲を取得できない場合は添付を保留する。

## 添付と投稿

利用する`gh`のサブコマンドの`--help`に`--attach`があること、アップロード権限があること、画像が空でないことを確認する。ユーザーが許可した貼付先だけに本文と画像をまとめて送る。

| 貼付先 | コマンド |
| --- | --- |
| Issueコメント | `gh issue comment "$NUMBER" --repo "github.com/$GITHUB_REPO" --body-file "$BODY" --attach "$FILE"` |
| PRコメント | `gh pr comment "$NUMBER" --repo "github.com/$GITHUB_REPO" --body-file "$BODY" --attach "$FILE"` |
| Draft PRの新規作成 | `gh pr create --repo "github.com/$GITHUB_REPO" --draft --base "$BASE" --head "$BRANCH" --title "$TITLE" --body-file "$BODY" --attach "$FILE"` |
| 既存Issue本文 | `gh issue edit "$NUMBER" --repo "github.com/$GITHUB_REPO" --body-file "$BODY" --attach "$FILE"` |
| 既存PR本文 | `gh pr edit "$NUMBER" --repo "github.com/$GITHUB_REPO" --body-file "$BODY" --attach "$FILE"` |

Draft PRの作成そのものが許可されている場合だけ作成コマンドを使う。`--attach`に未対応、または添付権限がない場合は撮影結果の保存先と未添付の理由を報告する。一部の添付が失敗してもコメントやPRが作られる場合があるため、再試行する前に対象の状態を取得する。

既存の本文へ添付する場合は、更新前に最新の本文を取得し、既存文を保った下書きを`BODY`に指定する。位置を指定する場合は本文の画像参照に`--attach`へ渡すファイルパスを使う。更新直前に本文を読み直し、差分があれば追記を組み直す。更新後に本文を再取得し、画像の参照先と既存の内容を確認する。
