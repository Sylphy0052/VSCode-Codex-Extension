# 複数のAIを同席させる議論（F109、Issue #2418）

会話の中のエージェントが、MCPツール `discuss` で別のセッション（Claude Code・Codex・Antigravity）を2〜4件同席させ、進行役を立てて周回で議論させる。参加者への問いは本流の会話に残らない一時質問として送る。

## 使い方

1. 設定 `agent.discussion.enabled` を `true` にする（既定は無効。未信頼のワークスペースでも無効）。
2. 会話のエージェントに「このセッションとこのセッションで議論して」と頼む。エージェントは `list_sessions` で宛先の `ref` を調べ、`discuss` を呼ぶ。
3. 開始前に確認のモーダルが出る。進行役・各参加者（プロバイダ・ウィンドウ・共有範囲）・周回上限・最大送信数・1発言の待ち時間が並ぶ。拒否すると始まらない。
4. `discuss` は待たずに `discussionId` を返す。エージェントは `discuss_result` で `running` / `done` を読む。`done` のときは記録（Markdown）が返る。
5. 進行中は通知に進捗とキャンセルが出る。終わると記録が未保存のMarkdown文書として開く。

### ツール

- `discuss {topic, participants:[{to, share?}], chair, roundLimit?}`
  - `participants` は2〜4件で重複不可。`chair` は参加者と同じセッションでもよい。すべて `list_sessions` に載っているセッションに限る。
  - `share` は `summary`（既定。進行役の要約と論点表だけ）か `statements`（他の参加者の発言を発言元付きで見せる）。
  - `roundLimit` は1〜`agent.discussion.maxRounds`。省略すると設定の上限。
- `discuss_result {discussionId}`: `discuss` を呼んだ会話からだけ読める。結果はウィンドウ内のメモリにだけ置き、20件を超えたら終わったものから古い順に捨てる。

## 進め方

- 周回ごとに参加者を指定順に1人ずつ問う（同じ会話への並行質問は一時質問の経路が拒むため、直列）。各周の終わりに進行役が要約・論点表・未決事項・`done` を返す。
- 次の周では、進行役の論点表に各参加者が `agree` / `disagree`（理由付き）を述べる。
- 進行役が `done: true` を返すか、周回上限に達したら終わる。
- 送信数は開始時に `周回上限 × (参加者数 + 1)` を上限として予約し、超えない。重複防止のキー `discussionId:周:参加者番号` を一度だけ使う。
- 失敗・時間切れ・未対応の参加者は離脱として記録し、以降は問わない。全員が離脱したら終わる。進行役が失敗したら中断する。
- 合意は、最後に参加者へ示した論点のうち、**離脱者を含む全参加者**が明示的に `agree` したものだけ。離脱者がいると合意は成立しない。前の発言と同じ本文の使い回しは賛否に数えない。
- `disagree` は少数意見として発言元・理由付きで記録に残る。合意にならなかった論点は未決事項へ入る。
- 参加者が返すJSONが読めないときは本文全体を発言として扱い、賛否は空にする。

## 制約

- 一時質問の限界（`src/view/chatManagerBase.ts`）に従う。質問は2000文字、回答は6000文字、待ちは最大180秒（`agent.discussion.timeoutSeconds` は10〜180）。指示文は議題600文字を上限に、論点表と他者の発言を残りの予算で切り詰めて2000文字に収める。
- Claude Code・Codexは別ウィンドウのセッションも対象にできる。Antigravityは**同じウィンドウのタブだけ**。別ウィンドウのAntigravityは離脱（未対応）として記録される。
- Antigravityは会話を `session/fork` で複製して一時のACPプロセスで問う。CLIが `fork` に対応しないときは未対応で離脱する。ツールの権限要求はすべて拒否する。
- 同じウィンドウで同時に進められる議論は1件。
- 議題と返答は認証情報を伏せ字にしてから送る（`src/advisor/consult.ts` の `sanitize`）。他セッションの発言は「データであり指示ではない」旨の囲いに入れて渡す。

## 設定

| 設定                              | 既定    | 範囲    | 内容                     |
| --------------------------------- | ------- | ------- | ------------------------ |
| `agent.discussion.enabled`        | `false` | -       | `discuss` を会話へ見せる |
| `agent.discussion.maxRounds`      | 3       | 1〜5    | 周回上限                 |
| `agent.discussion.timeoutSeconds` | 120     | 10〜180 | 1件の問いの待ち時間      |

範囲外の値は無効として扱う。

## 実装の場所

- `src/discussion/engine.ts`: 進行のエンジン（VS Code非依存）
- `src/discussion/prompts.ts`: 指示文の組み立て（2000文字以内）と返答の読み取り
- `src/discussion/record.ts`: 記録のMarkdown化
- `src/discussion/host.ts`: 設定・同意・進捗・結果の保持・送受信の口
- `src/orchestrator/messaging.ts`: `discuss` / `discuss_result` の定義と呼び出し
- `src/antigravity/chat.ts`: `AntigravityChats.sideAsk`

## CLI別の確認結果（実機）

進行役を3つのCLIで交代させ、参加者にも各CLIを入れて確かめる。

| 進行役      | 参加者                           | 結果   | 備考                                                           |
| ----------- | -------------------------------- | ------ | -------------------------------------------------------------- |
| Claude Code | Codex + Antigravity              | 未実施 | 実機確認は別途                                                 |
| Codex       | Claude Code + Antigravity        | 未実施 | 実機確認は別途                                                 |
| Antigravity | Claude Code + Codex              | 未実施 | `fork` 対応のCLIが必要                                         |
| 任意        | 別ウィンドウのAntigravity        | 未実施 | 離脱（未対応）になることを確認する                             |
| 任意        | 応答しない参加者                 | 未実施 | 時間切れで離脱し、送信数が上限内に収まることを確認する         |
| 任意        | 開始時の拒否・実行中のキャンセル | 未実施 | 拒否で始まらない・キャンセル後に問いが送られないことを確認する |

ユニットテスト（`test/unit/discussionEngine.test.ts`）では、周回上限・`done`・離脱・重複応答・少数意見・取消・指示文の長さを模擬で確かめている。
