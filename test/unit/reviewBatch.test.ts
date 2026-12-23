import { describe, expect, it } from 'vitest';
import {
  batchFileLabel,
  commonReviewCandidates,
  feedbackLocation,
  REVIEW_BATCH_DROP_ACTION,
  REVIEW_BATCH_RESTORE_ACTION,
  resolveUncertainBatch,
  diffRevisionOf,
  MAX_STORED_DRAFTS,
  restoreDrafts,
  REVIEW_DRAFTS_KEY,
  ReviewDraftStore,
  reviewBatchMessages,
  settleDraftBatches,
  submitReview,
  type NewReviewDraft,
} from '../../src/view/reviewBatch';
import {
  reconcileQueuedFeedback,
  ReviewFeedbackStore,
  type FeedbackMemento,
} from '../../src/view/reviewFeedbackStore';

function memento(): FeedbackMemento & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: (k) => data.get(k),
    update: (k, v) => {
      data.set(k, v);
      return Promise.resolve();
    },
  };
}

const textA = 'const a = 1;\nconst b = 2;\n';
const textB = 'export function f() {\n  return 1;\n}\n';

function draftInput(uri: string, file: string, text: string, line: number): NewReviewDraft {
  return {
    source: { provider: 'claude', threadId: 'src', cwd: '/ws' },
    uri,
    file,
    side: 'modified',
    diffRevision: diffRevisionOf(text),
    startLine: line,
    endLine: line,
    selected: text.split('\n')[line - 1] ?? '',
    comment: `${file}の${line}行目を直す`,
  };
}

function twoFileDrafts(store: ReviewDraftStore) {
  const a = store.add(draftInput('file:///ws/a.ts', 'a.ts', textA, 1));
  const b = store.add(draftInput('file:///ws/b.ts', 'b.ts', textB, 2));
  if (a === undefined || b === undefined) throw new Error('下書きを追加できない');
  return [a, b];
}

describe('submitReview（Issue #2407）', () => {
  it('2ファイルの指摘を1件の依頼にまとめる', () => {
    const store = new ReviewDraftStore(memento());
    const drafts = twoFileDrafts(store);
    const revisions = new Map([
      ['file:///ws/a.ts', diffRevisionOf(textA)],
      ['file:///ws/b.ts', diffRevisionOf(textB)],
    ]);
    const plan = submitReview(revisions, drafts, { provider: 'codex' }, 'b1');
    expect(plan.state).toBe('ready');
    expect(plan.batchId).toBe('b1');
    expect(plan.stalePaths).toEqual([]);
    expect(plan.payload).toContain('2ファイル、2件');
    expect(plan.payload).toContain('ファイル: a.ts');
    expect(plan.payload).toContain('ファイル: b.ts');
    expect(plan.payload).toContain('  return 1;');
    expect(plan.confirmation).toContain('Codexの会話へ');
  });

  it('片方の差分が更新されたら依頼文を作らず、失効したパスだけを返す', () => {
    const store = new ReviewDraftStore(memento());
    const drafts = twoFileDrafts(store);
    const revisions = new Map([
      ['file:///ws/a.ts', diffRevisionOf(textA)],
      ['file:///ws/b.ts', diffRevisionOf(`${textB}// 追記\n`)],
    ]);
    const plan = submitReview(revisions, drafts, { provider: 'claude' }, 'b1');
    expect(plan.state).toBe('stale');
    expect(plan.stalePaths).toEqual(['b.ts']);
    expect(plan.staleDraftIds).toEqual([drafts[1]?.id]);
    expect(plan.payload).toBeUndefined();
  });

  it('未保存の変更がある・読めないファイルも失効として扱う', () => {
    const store = new ReviewDraftStore(memento());
    const drafts = twoFileDrafts(store);
    const revisions = new Map<string, string | undefined>([['file:///ws/a.ts', undefined]]);
    const plan = submitReview(revisions, drafts, { provider: 'claude' }, 'b1');
    expect(plan.state).toBe('stale');
    expect(plan.stalePaths).toEqual(['a.ts', 'b.ts']);
  });

  it('下書きが無ければ empty', () => {
    expect(submitReview(new Map(), [], { provider: 'codex' }, 'b1').state).toBe('empty');
  });
});

describe('reviewBatchMessages', () => {
  it('引用にバッククォートが続いても囲みが途中で閉じない', () => {
    const store = new ReviewDraftStore(memento());
    const text = 'const s = ```x```;\n';
    const d = store.add(draftInput('file:///ws/c.md', 'c.md', text, 1));
    if (d === undefined) throw new Error('下書きを追加できない');
    const { payload } = reviewBatchMessages('codex', [d]);
    expect(payload).toContain('````\nconst s = ```x```;\n````');
  });

  it('ファイル順・行順に並べ、代表のファイル表示を作る', () => {
    const store = new ReviewDraftStore(memento());
    const b = store.add(draftInput('file:///ws/b.ts', 'b.ts', textB, 1));
    const a2 = store.add(draftInput('file:///ws/a.ts', 'a.ts', textA, 2));
    const a1 = store.add(draftInput('file:///ws/a.ts', 'a.ts', textA, 1));
    if (b === undefined || a1 === undefined || a2 === undefined) throw new Error('追加失敗');
    const { confirmation } = reviewBatchMessages('claude', [b, a2, a1]);
    const lines = confirmation.split('\n').slice(1);
    expect(lines.map((l) => l.split('  ')[0])).toEqual([
      '1. a.ts:1-1',
      '2. a.ts:2-2',
      '3. b.ts:1-1',
    ]);
    expect(batchFileLabel([b, a2, a1])).toBe('a.ts ほか1ファイル');
    expect(batchFileLabel([a1])).toBe('a.ts');
  });
});

describe('commonReviewCandidates', () => {
  const session = (provider: 'codex' | 'claude', threadId: string, cwd: string) => ({
    provider,
    threadId,
    title: threadId,
    cwd,
    activity: 'running',
  });
  const toFsPath = (uri: string) => uri.replace('file://', '');

  it('全下書きに共通する別会話だけを返し、差分元の会話は除く', () => {
    const store = new ReviewDraftStore(memento());
    const drafts = twoFileDrafts(store);
    const sessions = [
      session('claude', 'src', '/ws'),
      session('codex', 'dst', '/ws'),
      session('codex', 'other-tree', '/ws/.claude/worktrees/x'),
    ];
    expect(
      commonReviewCandidates(sessions, drafts, ['/ws'], toFsPath).map((s) => s.threadId),
    ).toEqual(['dst']);
  });

  it('別のworktreeの差分が混ざると共通の送信先は無い', () => {
    const store = new ReviewDraftStore(memento());
    const a = store.add(draftInput('file:///ws/a.ts', 'a.ts', textA, 1));
    const b = store.add({
      ...draftInput('file:///ws/wt/b.ts', 'b.ts', textB, 1),
      source: { provider: 'claude', threadId: 'src2', cwd: '/ws/wt' },
    });
    if (a === undefined || b === undefined) throw new Error('追加失敗');
    const sessions = [session('codex', 'dst', '/ws'), session('codex', 'dst2', '/ws/wt')];
    expect(commonReviewCandidates(sessions, [a, b], ['/ws'], toFsPath)).toEqual([]);
  });
});

describe('ReviewDraftStore', () => {
  it('まとまりに入った下書きは別のまとまりに入れず、削除もしない', () => {
    const store = new ReviewDraftStore(memento());
    const [a, b] = twoFileDrafts(store);
    if (a === undefined || b === undefined) throw new Error('追加失敗');
    expect(store.lock([a.id], 'b1')).toBe(true);
    expect(store.lock([a.id, b.id], 'b2')).toBe(false);
    expect(store.get(b.id)?.batchId).toBeUndefined();
    store.remove([a.id]);
    expect(store.get(a.id)).toBeDefined();
    expect(store.available().map((d) => d.id)).toEqual([b.id]);
  });

  it('上限を超える追加は古い下書きを捨てずに断る', () => {
    const store = new ReviewDraftStore(memento());
    for (let i = 0; i < MAX_STORED_DRAFTS; i++) {
      expect(store.add(draftInput('file:///ws/a.ts', 'a.ts', textA, 1))).toBeDefined();
    }
    expect(store.add(draftInput('file:///ws/a.ts', 'a.ts', textA, 1))).toBeUndefined();
    expect(store.list()).toHaveLength(MAX_STORED_DRAFTS);
  });

  it('保存した下書きを復元し、壊れた要素は捨てる', () => {
    const m = memento();
    const store = new ReviewDraftStore(m);
    twoFileDrafts(store);
    const saved = m.data.get(REVIEW_DRAFTS_KEY) as unknown[];
    expect(restoreDrafts([...saved, { id: 'x' }, null])).toHaveLength(2);
    expect(new ReviewDraftStore(m).list()).toHaveLength(2);
  });
});

describe('確認の文のCLI名', () => {
  it.each([
    ['codex', 'Codexの会話へ'],
    ['claude', 'Claude Codeの会話へ'],
    ['antigravity', 'Antigravityの会話へ'],
  ] as const)('%sは「%s」と出す（Issue #2718）', (provider, expected) => {
    const drafts = twoFileDrafts(new ReviewDraftStore(memento()));
    expect(reviewBatchMessages(provider, drafts).confirmation.startsWith(expected)).toBe(true);
  });
});

describe('feedbackLocation', () => {
  it('まとめて送った記録は代表のファイル表示だけ、1件送信は行範囲付き', () => {
    const base = {
      id: 'r',
      provider: 'codex' as const,
      threadId: 't',
      file: 'a.ts',
      startLine: 3,
      endLine: 5,
      comment: 'c',
      payload: 'p',
      state: 'failed' as const,
      createdAt: 0,
      updatedAt: 0,
    };
    expect(feedbackLocation(base)).toBe('a.ts:3-5');
    expect(feedbackLocation({ ...base, file: 'a.ts ほか1ファイル', batchId: 'b1' })).toBe(
      'a.ts ほか1ファイル',
    );
  });
});

describe('settleDraftBatches', () => {
  it('送信成功の通知が重なっても送信済みは1回だけで、別の下書きは残る', () => {
    let now = 1_000;
    const feedback = new ReviewFeedbackStore(memento(), () => now);
    const drafts = new ReviewDraftStore(memento(), () => now);
    const [a, b] = twoFileDrafts(drafts);
    const other = drafts.add(draftInput('file:///ws/c.ts', 'c.ts', textA, 2));
    if (a === undefined || b === undefined || other === undefined) throw new Error('追加失敗');
    expect(drafts.lock([a.id, b.id], 'b1')).toBe(true);
    const record = feedback.add({
      provider: 'codex',
      threadId: 'dst',
      file: 'a.ts ほか1ファイル',
      startLine: 1,
      endLine: 1,
      comment: 'まとめ',
      payload: 'レビュー指摘です',
      batchId: 'b1',
    });
    feedback.transition(record.id, 'sending');
    feedback.transition(record.id, 'queued', 'q1');
    // キュー待ちの間は下書きを据え置く
    expect(drafts.settle(settleDraftBatches(drafts.list(), feedback.list()))).toEqual({
      removed: 0,
      released: 0,
    });

    // 待ち行列から消えた＝送信済みの通知を2回受ける
    now += 1;
    const emptyQueue = () => ({ queued: [], cancelledQueued: [] });
    let sentCount = 0;
    for (let i = 0; i < 2; i++) {
      for (const { id, to } of reconcileQueuedFeedback(feedback.list(), emptyQueue)) {
        feedback.transition(id, to);
        if (to === 'sent') sentCount++;
      }
      drafts.settle(settleDraftBatches(drafts.list(), feedback.list()));
    }
    expect(sentCount).toBe(1);
    expect(feedback.get(record.id)?.state).toBe('sent');
    expect(drafts.list().map((d) => d.id)).toEqual([other.id]);
  });

  it('破棄・記録なしのまとまりは下書きへ戻す', () => {
    const feedback = new ReviewFeedbackStore(memento());
    const drafts = new ReviewDraftStore(memento());
    const [a, b] = twoFileDrafts(drafts);
    if (a === undefined || b === undefined) throw new Error('追加失敗');
    drafts.lock([a.id], 'failed-batch');
    drafts.lock([b.id], 'missing-batch');
    const record = feedback.add({
      provider: 'claude',
      threadId: 'dst',
      file: 'a.ts',
      startLine: 1,
      endLine: 1,
      comment: 'c',
      payload: 'p',
      batchId: 'failed-batch',
    });
    feedback.transition(record.id, 'sending');
    feedback.transition(record.id, 'failed');
    feedback.transition(record.id, 'discarded');
    expect(drafts.settle(settleDraftBatches(drafts.list(), feedback.list()))).toEqual({
      removed: 0,
      released: 2,
    });
    expect(drafts.available()).toHaveLength(2);
  });

  it('送信中のまま終了したまとまりは、届いたかが分からないので自動では戻さない', () => {
    const m = memento();
    const feedback = new ReviewFeedbackStore(m);
    const drafts = new ReviewDraftStore(memento());
    const [a] = twoFileDrafts(drafts);
    if (a === undefined) throw new Error('追加失敗');
    drafts.lock([a.id], 'b1');
    const record = feedback.add({
      provider: 'codex',
      threadId: 'dst',
      file: 'a.ts',
      startLine: 1,
      endLine: 1,
      comment: 'c',
      payload: 'p',
      batchId: 'b1',
    });
    feedback.transition(record.id, 'sending');
    const restored = new ReviewFeedbackStore(m);
    expect(restored.get(record.id)?.batchId).toBe('b1');
    const result = settleDraftBatches(drafts.list(), restored.list());
    expect(result).toEqual({ completed: [], released: [], uncertain: ['b1'] });
    drafts.settle(result);
    expect(drafts.get(a.id)?.batchId).toBe('b1');
    // 利用者が会話を確かめて「下書きへ戻す」を選んだ場合
    drafts.settle({ completed: [], released: ['b1'] });
    expect(drafts.get(a.id)?.batchId).toBeUndefined();
  });

  it('送信不明のまとまりは、選択に応じて下書きへ戻すか下書きごと消し、記録は破棄にする', () => {
    const m = memento();
    const feedback = new ReviewFeedbackStore(m);
    const drafts = new ReviewDraftStore(memento());
    const [a, b] = twoFileDrafts(drafts);
    if (a === undefined || b === undefined) throw new Error('追加失敗');
    drafts.lock([a.id], 'keep');
    drafts.lock([b.id], 'drop');
    for (const batchId of ['keep', 'drop']) {
      const r = feedback.add({
        provider: 'codex',
        threadId: 'dst',
        file: 'a.ts',
        startLine: 1,
        endLine: 1,
        comment: 'c',
        payload: 'p',
        batchId,
      });
      feedback.transition(r.id, 'sending');
    }
    const restored = new ReviewFeedbackStore(m);
    // 通知を閉じただけなら何もしない
    expect(resolveUncertainBatch(restored, drafts, 'keep', undefined)).toBe(false);
    expect(drafts.get(a.id)?.batchId).toBe('keep');

    expect(resolveUncertainBatch(restored, drafts, 'keep', REVIEW_BATCH_RESTORE_ACTION)).toBe(true);
    expect(drafts.get(a.id)?.batchId).toBeUndefined();
    expect(resolveUncertainBatch(restored, drafts, 'drop', REVIEW_BATCH_DROP_ACTION)).toBe(true);
    expect(drafts.get(b.id)).toBeUndefined();
    expect(restored.list().map((r) => r.state)).toEqual(['discarded', 'discarded']);
    // 2回目の選択（要対応一覧から重ねて選んだ場合）でも例外にならない
    expect(resolveUncertainBatch(restored, drafts, 'drop', REVIEW_BATCH_DROP_ACTION)).toBe(true);
  });
});
