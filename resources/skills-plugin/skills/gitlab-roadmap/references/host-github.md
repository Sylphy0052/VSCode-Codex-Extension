# GitHubでのroadmap操作

[ホスト判定](../../gitlab-develop/references/host-routing.md)で確認した`$GITHUB_REPO`を使う。roadmapは`roadmap`ラベル付きのIssue本文で管理する。本文・依存関係・優先度・動作確認ゲートには[共通フォーマット](format.md)を適用する。各モードの参照資料からは判定・編集の手順を適用し、CLIとAPIの操作はこのページの手順に置き換える。

## 一覧と本文の取得

全件が必要な場合、GitHub APIのページを最後まで取得する。RESTのIssue一覧にはPRが含まれるため、`pull_request`フィールドがある項目を除外する。取得に失敗した結果や不正なJSONは使わない。

```bash
gh api --hostname github.com --paginate --slurp \
  "repos/$GITHUB_REPO/issues?state=open&labels=roadmap&per_page=100"
gh issue view <番号> --repo "github.com/$GITHUB_REPO" --json number,title,body,state,labels
```

番号は正の整数のみ使う。コマンドのJSONで`number`をIssue番号、`body`を本文として読む。ユーザーが指定したIssueがroadmapかはラベルで確認する。

## CREATE

[CREATE手順](create.md)のヒアリング・子Issue選定・プレビューを行う。既存の候補は`gh issue list --repo "github.com/$GITHUB_REPO" --search "<キーワード>" --state all --json number,title,state`で取得する。子Issueを新規に作る場合は[GitHub向けIssue起票](../../gitlab-issue/references/host-github.md)へ進む。

`roadmap`ラベルの有無は`gh label list --repo "github.com/$GITHUB_REPO" --search roadmap --json name`で確認する。ラベル名の完全一致がなく、作成を許可されている場合に`gh label create roadmap --repo "github.com/$GITHUB_REPO" --color 8E44AD`で用意する。本文と対象を確認し、起票の許可後に次のコマンドを使う。

```bash
gh issue create --repo "github.com/$GITHUB_REPO" --title "Roadmap: <タイトル>" \
  --label roadmap --body-file <下書き.md>
```

返ったURLと番号を照合し、`gh issue view`で本文とラベルを確認する。

## UPDATE

[UPDATE手順](update.md)の操作を適用し、チェックリストからMermaidを再生成する。下書きはworktreeのローカル作業領域に置く。更新直前に`gh issue view`で本文を再取得し、別の変更が入っていれば差分を見直す。許可済みの変更を次のコマンドで反映する。

```bash
gh issue edit <roadmap番号> --repo "github.com/$GITHUB_REPO" --body-file <更新本文.md>
```

`update --check <Issue番号> --closed`では、一覧取得後にチェックリストのIssue番号が完全一致するroadmapを選ぶ。子Issueが対象リポジトリでクローズ済みであることを確かめる。未分類の優先度を含むroadmapは保留し、分類が必要な行を報告する。優先度があるroadmapでは対象行を`[x]`にしてMermaidを再生成する。呼び出し元にroadmap更新の許可がある場合のみ反映し、更新した番号を返す。

## NEXT / LIST

roadmapを取得したら、[NEXT/LIST手順](next-and-list.md)の依存判定と表示、または進捗の集計を行う。取得エラーと対象0件を区別する。
