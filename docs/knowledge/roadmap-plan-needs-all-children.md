---
name: roadmap-plan-needs-all-children
description: ロードマップIssueの着手順の区画には、チェックリストの子Issueを1件残らず載せる。一部だけ進めるときはチェックリストを削らず、起動時のissueNumbersで範囲を渡す
updated: 2026-12-01
---

# ロードマップの着手順には、チェックリストの子Issueをすべて載せる

## 何が起きたか

ロードマップ#1457の冒頭には、2026-11-16ごろから「#1324・#1381は着手条件を待っているので、Kanban実行用の着手順には載せていない（着手順に無い子Issueはrunのタスクにならない）」と書かれていた。ところが実際の着手順の区画には、#2181・#1324・#1381が載っていた（オーケストレータが計画を作るときに足していた）。

2026-11-27に#1457を整理したとき、この食い違いに気づいた。コードを確かめると、冒頭の説明のほうが誤っていた。

2026-11-29のrunでは、3件だけを頼んだのに他の4件もタスクになり、着手条件を待つ2件を実装してmergeした（調査 #2218）。runに範囲を渡す手段が無かったため。#2221で範囲の引数を足した。

## なぜ

- `src/orchestrator/roadmapImport.ts`の`validateRoadmapPlan`は、チェックリストの子Issue（`- [ ] #<番号>` / `- [x] #<番号>`の行）がすべて計画に載っているかを確かめる。1件でも欠けていれば`子Issue#<番号>が計画にありません`のエラーを出す
- 区画が検証に落ちると、チャットからの起動（`start_roadmap_orchestrator`）はrunを作らずに理由を返す。KanbanのUIからの起動は、警告を出して全子Issueを依存なしで始める
- つまり「チェックリストには載せるが、着手順からは外す」という状態は作れない

## どうするか

- 着手順の区画には、チェックリストの子Issueを1件残らず載せる
- 一部の子Issueだけを進めるときは、チェックリストを削らず、`start_roadmap_orchestrator`の`issueNumbers`にその番号を渡す。外の子Issueのタスクは「範囲外（始めない）」になる。同じロードマップのrunがあれば範囲を置き換え、省略すれば前回の範囲のままになる
- 着手条件を待つIssueは、`issueNumbers`から外して起動する。KanbanのUIからの起動には範囲を渡せない
- 着手条件はIssue本文に書く。範囲に入った場合、実装工程は条件を満たすと確かめられなければ`ask_orchestrator`で止める（プロンプトの指示であり、拡張が機械的に止める関門ではない）
- ロードマップの本文を書き換えたら、反映後の本文を`extractRoadmapChildren`・`findRoadmapPlanSection`・`parseRoadmapPlanSection`・`validateRoadmapPlan`に通し、エラーが0件か確かめる。4つの関数を`src/orchestrator/roadmapImport.ts`からimportする小さな`.ts`をscratchに書き、`node_modules/.bin/esbuild <script>.ts --bundle --platform=node --external:vscode --outfile=<scratch>/check_plan.cjs`で束ね、`gh issue view <番号> --json body -q .body`で取った本文のファイルを`node <scratch>/check_plan.cjs <本文>`に渡す。本文が空でないこと（`test -s`）を先に確かめる
- ロードマップの説明文に、コードの挙動についての主張（「〜はrunのタスクにならない」など）を書くときは、該当コードを確かめてから書く

関連: #1457、#2221
