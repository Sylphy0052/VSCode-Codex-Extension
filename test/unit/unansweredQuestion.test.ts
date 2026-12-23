import { describe, expect, it } from 'vitest';
import { initialChatState, type ChatItem, type ChatState } from '../../src/appserver/chatState';
import { hasUnansweredQuestion, isAwaitingUser } from '../../src/view/unansweredQuestion';

describe('未回答の質問の検知（Issue #2727）', () => {
  it.each([
    ['質問で終わる', 'PRを作成した。\n\nマージしてよいか？'],
    ['疑問符の無い問いで終わる', '候補は2つ。A案とB案のどちらにするか。'],
    ['質問の後に推奨が続く', '**質問**: この案で進めるか？\n\n- 推奨: 進める。理由は戻せるため。'],
    ['同じ行で推奨が続く', '**確認**: 削除を取り込んでよいか。取り込む案を推奨する。\n\n以上。'],
    [
      '番号付きの質問の後に説明が続く',
      '1. 旧tagを消してよいですか。\n2. 記録は残してある。\n\n以上。',
    ],
    ['見出しの下に決めることを書く', '## 決めてほしいこと\n\n- 雛形の担当者\n\n残りは済んでいる。'],
    [
      '見出し語と同じ行に決めることを書く',
      '決めてほしいこと: 雛形を誰が書くか\n\n残りは済んでいる。',
    ],
    ['見出しで許可を求める', '## この案で進めてよいか？\n\n理由は戻せるため。'],
    ['回答を求める依頼で終わる', '候補は3つ。どれにするか選んでください。'],
  ])('%s', (_name, text) => {
    expect(hasUnansweredQuestion(text)).toBe(true);
  });

  it.each([
    ['完了報告', '実装とテストが終わった。PRを作成済み。'],
    ['新しいセッションの案内', 'ここで区切ります。続きは新しいセッションで進めてください。'],
    ['新しいセッションで指示を求める案内', '着手するなら新しいセッションで指示してください。'],
    ['handoffの実行の案内', '次へ進むなら、`/handoff`を実行してください。'],
    ['作業の案内', '保存してからブラウザーを再読み込みしてください。'],
    ['途中の自問', '本当に原因はここか？ 調べた結果、原因はキャッシュだった。'],
    ['疑問形の見出し', '## なぜ遅いのか？\n\n索引が無いため。'],
    ['引用', '> 進めてよいか？\n\nこの発言には回答済み。'],
    ['表', '| 進めてよいか？ |\n|---|\n| はい |\n\n以上。'],
    ['かぎ括弧の中の質問', '文面を「進めてよいですか。」に変えた。反映済み。'],
    ['コードブロックの中', '直した。\n\n```ts\n// これでよいか？\n```'],
    ['質問なしの見出し', '**確認したいこと**: なし\n\n以上。'],
    ['次の行で質問なし', '## 質問\n\nありません。'],
    ['空文字', ''],
  ])('陰性対照: %s', (_name, text) => {
    expect(hasUnansweredQuestion(text)).toBe(false);
  });
});

describe('利用者の回答待ちの判定（Issue #2727）', () => {
  const item = (kind: string, text: string): ChatItem => ({
    id: `${kind}:${text}`,
    kind,
    text,
    status: 'completed',
    detail: '',
    turnId: 't1',
    diffs: [],
  });
  const state = (overrides: Partial<ChatState>): ChatState => ({
    ...initialChatState,
    ...overrides,
  });
  const question = item('agentMessage', '進めてよいか？');

  it('最後の応答が質問なら待つ', () => {
    expect(isAwaitingUser(state({ items: [question] }))).toBe(true);
  });

  it('質問の後のツール実行や空の応答は、回答とみなさない', () => {
    const items = [question, item('commandExecution', 'ls'), item('agentMessage', ' ')];
    expect(isAwaitingUser(state({ items }))).toBe(true);
  });

  it('質問の後に利用者の発言があれば待たない', () => {
    expect(isAwaitingUser(state({ items: [question, item('userMessage', 'はい')] }))).toBe(false);
  });

  it('回答後の応答に質問が無ければ待たない', () => {
    const items = [question, item('userMessage', 'はい'), item('agentMessage', '完了した。')];
    expect(isAwaitingUser(state({ items }))).toBe(false);
  });

  it('承認・問い合わせが残っていれば、応答に質問が無くても待つ', () => {
    const items = [item('agentMessage', '完了した。')];
    expect(isAwaitingUser(state({ items, approvals: [{} as never] }))).toBe(true);
    expect(isAwaitingUser(state({ items, prompts: [{} as never] }))).toBe(true);
  });
});
