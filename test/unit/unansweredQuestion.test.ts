import { describe, expect, it } from 'vitest';
import { initialChatState, type ChatItem, type ChatState } from '../../src/appserver/chatState';
import {
  findOpenQuestionId,
  hasPendingRequest,
  hasUnansweredQuestion,
} from '../../src/view/unansweredQuestion';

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
    ['お願いの形の依頼で終わる', '候補は3つ。ご判断をお願いします。'],
    ['見出し語と同じ行に推奨が続く', '質問: この案で進めるか？ 推奨は進める。\n\n以上。'],
    ['問いの後に括弧書きが付く', '次はどれにする？（推奨: 1）\n\n以上。'],
    ['疑問符の無い問いの後に括弧書きが付く', 'A案とB案のどちらにするか（推奨: A案）'],
    ['途中の行の「か」に括弧書きが付く', '進めてよいですか（推奨: はい）。\n\n以上。'],
    ['途中の行の問いに推奨を添える', '1. この案で進めるか（推奨: 進める）\n\n以上。'],
    ['途中の行で判断を求める', 'A案とB案のどちらにするか、判断してください。\n\n推奨はA案です。'],
    ['途中の行で可否を尋ねる', '進めてよいか教えてください。\n\n以上です。'],
    ['途中の行で選択を求める', 'A案とB案のどちらにするか。\n\n推奨はA案。'],
    ['途中の行で情報を求める', 'ログを見て原因を教えてください。\n\n以上。'],
    ['引き継ぎについて選択を求める', '引き継ぎの方式を選んでください。'],
    ['次のセッションの扱いの判断を求める', '新しいセッションの設定を指定してください。'],
    ['作業の完了の連絡を待つ', '再起動してください。終わったら知らせてください。'],
    ['承認を求める', '準備が終わった。承認をお願いします。'],
    ['質問を並べる前置き', '確認したいことは次の2件です。\n\n1. 対象範囲\n2. 期限'],
    ['見出しで方針を尋ねる', '## この方針で進めますか？\n\n推奨は進める。'],
  ])('%s', (_name, text) => {
    expect(hasUnansweredQuestion(text)).toBe(true);
  });

  it.each([
    ['完了報告', '実装とテストが終わった。PRを作成済み。'],
    ['新しいセッションの案内', 'ここで区切ります。続きは新しいセッションで進めてください。'],
    ['新しいセッションで指示を求める案内', '着手するなら新しいセッションで指示してください。'],
    ['引き継ぎ先で指示を求める案内', '次の作業は引き継ぎ先で指示してください。'],
    ['移ってから指示を求める案内', '新しいセッションへ移って指示してください。'],
    ['handoffの実行の案内', '次へ進むなら、`/handoff`を実行してください。'],
    ['括弧書きで終わる報告', '修正した（原因はキャッシュ）。'],
    ['作業の案内', '保存してからブラウザーを再読み込みしてください。'],
    ['途中の自問', '本当に原因はここか？ 調べた結果、原因はキャッシュだった。'],
    ['疑問形の見出し', '## なぜ遅いのか？\n\n索引が無いため。'],
    ['引用', '> 進めてよいか？\n\nこの発言には回答済み。'],
    ['表', '| 進めてよいか？ |\n|---|\n| はい |\n\n以上。'],
    ['かぎ括弧の中の質問', '文面を「進めてよいですか。」に変えた。反映済み。'],
    ['コードブロックの中', '直した。\n\n```ts\n// これでよいか？\n```'],
    ['質問なしの見出し', '**確認したいこと**: なし\n\n以上。'],
    ['次の行で質問なし', '## 質問\n\nありません。'],
    ['結びの挨拶', '完了しました。ほかにご質問があればお知らせください。'],
    ['不明点の案内', '不明点があれば教えてください。'],
    ['途中の行の操作手順', '1. 一覧からモデルを選んでください。\n2. 保存する。\n\n以上。'],
    ['途中の比較の自問', 'どの方法が速いか。\n\n計測の結果、Aだった。'],
    ['条件付きの案内', '修正した。\n\n- 同じ症状が出たら、状況を教えてください。'],
    ['確認項目の列挙', '- 件数が減るか（A・B）\n- どちらに置かれたか。\n\n順に確かめる。'],
    ['疑問形の説明の見出し', '## なぜ遅くなりますか？\n\n索引が無いため。'],
    ['空文字', ''],
  ])('陰性対照: %s', (_name, text) => {
    expect(hasUnansweredQuestion(text)).toBe(false);
  });
});

describe('未回答の質問の追跡（Issue #2727）', () => {
  const item = (id: string, kind: string, text: string): ChatItem => ({
    id,
    kind,
    text,
    status: 'completed',
    detail: '',
    turnId: 't1',
    diffs: [],
  });
  const question = item('q', 'agentMessage', '進めてよいか？');
  const report = item('a', 'agentMessage', 'テストが終わった。');

  it('最後の応答が質問なら、その応答を返す', () => {
    expect(findOpenQuestionId([question])).toBe('q');
  });

  it('質問の後のツール実行や空の応答は、回答とみなさない', () => {
    const items = [question, item('c', 'commandExecution', 'ls'), item('e', 'agentMessage', ' ')];
    expect(findOpenQuestionId(items)).toBe('q');
  });

  it('利用者の発言が無いまま次のターンの応答が増えても、同じ質問を待つ', () => {
    expect(findOpenQuestionId([question, report], 'q')).toBe('q');
  });

  it.each(['<task-notification>完了</task-notification>', '<cross-session-message from="x">報告'])(
    '差し込まれた本文は回答とみなさない: %s',
    (text) => {
      const items = [question, item('n', 'userMessage', text), report];
      expect(findOpenQuestionId(items, 'q')).toBe('q');
    },
  );

  it('無人で走るタスク用の会話では、別のセッションからの連絡を回答とみなす', () => {
    const items = [question, item('n', 'userMessage', '<cross-session-message>進めて'), report];
    expect(findOpenQuestionId(items, 'q', true)).toBeUndefined();
    const notified = [question, item('n', 'userMessage', '<task-notification>完了'), report];
    expect(findOpenQuestionId(notified, 'q', true)).toBe('q');
  });

  it('CLIの機能で届いた連絡は、タスク用の会話でだけ回答とみなす', () => {
    const items = [question, item('n', 'peerMessage', '進めて'), report];
    expect(findOpenQuestionId(items, 'q', true)).toBeUndefined();
    expect(findOpenQuestionId(items, 'q')).toBe('q');
  });

  it('hookの差し戻しは、どの会話でも回答とみなさない', () => {
    const items = [question, item('n', 'hookFeedback', '根拠を添えて'), report];
    expect(findOpenQuestionId(items, 'q', true)).toBe('q');
    expect(findOpenQuestionId(items, 'q')).toBe('q');
  });

  it('ターンの途中の問いは、知られていなければ質問に数えない', () => {
    expect(findOpenQuestionId([question, report])).toBeUndefined();
  });

  it('利用者の発言があれば待たない', () => {
    const reply = item('u', 'userMessage', 'はい');
    expect(findOpenQuestionId([question, reply], 'q')).toBeUndefined();
    expect(findOpenQuestionId([question, reply, report], 'q')).toBeUndefined();
  });

  it('承認・問い合わせが残っているかを返す', () => {
    const state = (overrides: Partial<ChatState>): ChatState => ({
      ...initialChatState,
      ...overrides,
    });
    expect(hasPendingRequest(state({}))).toBe(false);
    expect(hasPendingRequest(state({ approvals: [{} as never] }))).toBe(true);
    expect(hasPendingRequest(state({ prompts: [{} as never] }))).toBe(true);
  });
});
