import { describe, expect, it } from 'vitest';
import {
  canTransition,
  reconcileQueuedFeedback,
  MAX_STORED_FEEDBACK,
  ReviewFeedbackStore,
  REVIEW_FEEDBACK_KEY,
  type FeedbackMemento,
  type ReviewFeedbackState,
} from '../../src/view/reviewFeedbackStore';
import { buildAttentionItems } from '../../src/view/attentionIndex';

function memento(initial?: unknown): FeedbackMemento & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  if (initial !== undefined) data.set(REVIEW_FEEDBACK_KEY, initial);
  return {
    data,
    get: (k) => data.get(k),
    update: (k, v) => {
      data.set(k, v);
      return Promise.resolve();
    },
  };
}
const input = {
  provider: 'codex' as const,
  threadId: 't',
  file: 'a.ts',
  startLine: 1,
  endLine: 2,
  comment: 'c',
  payload: 'p',
};

describe('状態遷移', () => {
  it('古い・失敗から直接sendingへは進めない', () => {
    expect(canTransition('stale', 'sending')).toBe(false);
    expect(canTransition('failed', 'sending')).toBe(false);
    expect(canTransition('stale', 'draft')).toBe(true);
    expect(canTransition('draft', 'sending')).toBe(true);
  });
  it('終端から動けない', () => {
    for (const to of ['draft', 'sending', 'sent'] as ReviewFeedbackState[]) {
      expect(canTransition('sent', to)).toBe(false);
      expect(canTransition('discarded', to)).toBe(false);
    }
  });
  it('不正な遷移は例外で、状態は変わらない。二重送信も拒否', () => {
    const store = new ReviewFeedbackStore(memento());
    const r = store.add(input);
    store.transition(r.id, 'sending');
    expect(() => store.transition(r.id, 'sending')).toThrow();
    expect(store.get(r.id)?.state).toBe('sending');
  });
});

describe('保存と復元', () => {
  it('再読込後に復元し、sendingはfailedになる', () => {
    const m = memento();
    const s1 = new ReviewFeedbackStore(m);
    const a = s1.add(input);
    const b = s1.add(input);
    s1.transition(b.id, 'sending');
    const s2 = new ReviewFeedbackStore(m);
    expect(s2.get(a.id)?.state).toBe('draft');
    expect(s2.get(b.id)?.state).toBe('failed');
  });
  it('Antigravityへ送った記録も復元し、知らないCLIの記録は捨てる（Issue #2718）', () => {
    const m = memento();
    const s1 = new ReviewFeedbackStore(m);
    const r = s1.add({ ...input, provider: 'antigravity' });
    s1.transition(r.id, 'sending');
    s1.transition(r.id, 'sent');
    const saved = m.data.get(REVIEW_FEEDBACK_KEY) as object[];
    m.data.set(REVIEW_FEEDBACK_KEY, [
      ...saved,
      { ...saved[0], id: 'x', provider: 'other' },
      { ...saved[0], id: 'y', provider: 'toString' },
    ]);
    expect(new ReviewFeedbackStore(m).list()).toMatchObject([
      { id: r.id, provider: 'antigravity', state: 'sent' },
    ]);
  });
  it('壊れた要素は捨てる', () => {
    expect(new ReviewFeedbackStore(memento([{ x: 1 }, 'a'])).list()).toEqual([]);
  });
  it('保持期間を過ぎた終端状態を消す', () => {
    let now = 0;
    const m = memento();
    const s1 = new ReviewFeedbackStore(m, () => now);
    const r = s1.add(input);
    s1.transition(r.id, 'discarded');
    now = 8 * 24 * 3600 * 1000;
    expect(new ReviewFeedbackStore(m, () => now).list()).toEqual([]);
  });
});

describe('要対応一覧', () => {
  it('失敗と古いだけ出る', () => {
    const store = new ReviewFeedbackStore(memento());
    const states: ReviewFeedbackState[] = [];
    const mk = (path: ReviewFeedbackState[]) => {
      const r = store.add(input);
      for (const to of path) store.transition(r.id, to);
      states.push(path[path.length - 1] ?? 'draft');
    };
    mk([]);
    mk(['sending', 'sent']);
    mk(['sending', 'failed']);
    mk(['sending', 'stale']);
    const items = buildAttentionItems([], [], store.list());
    expect(items).toHaveLength(2);
    expect(items.every((i) => i.target.kind === 'review')).toBe(true);
  });
});

describe('reconcileQueuedFeedback', () => {
  const rec = (id: string, provider: 'codex' | 'claude', state: ReviewFeedbackState) => ({
    ...input,
    id,
    provider,
    state,
    payload: `payload-${id}`,
    createdAt: 1,
    updatedAt: 1,
  });
  const chatState = (queued: string[], cancelled: string[] = []) => ({
    queued: queued.map((text) => ({ text })),
    cancelledQueued: cancelled.map((text) => ({ text })),
  });
  const withIds = (
    queued: [string, string][],
    cancelled: [string, string][] = [],
  ): ReturnType<typeof chatState> => ({
    queued: queued.map(([id, text]) => ({ id, text })),
    cancelledQueued: cancelled.map(([id, text]) => ({ id, text })),
  });

  it('待ち行列に残っていれば据え置く（codexも対象）', () => {
    const r = [rec('a', 'codex', 'queued'), rec('b', 'claude', 'queued')];
    const out = reconcileQueuedFeedback(r, (_p, _t) => chatState(['x payload-a', 'payload-b']));
    expect(out).toEqual([]);
  });
  it('待ち行列から消え、取り消しの記録が無ければsent（履歴は見ない）', () => {
    const r = [rec('a', 'codex', 'queued')];
    expect(reconcileQueuedFeedback(r, () => chatState([]))).toEqual([{ id: 'a', to: 'sent' }]);
  });
  it('待ち行列から消え、取り消しの記録があればdiscarded', () => {
    const r = [rec('a', 'claude', 'queued')];
    expect(reconcileQueuedFeedback(r, () => chatState([], ['x payload-a']))).toEqual([
      { id: 'a', to: 'discarded' },
    ]);
  });
  it('queuedIdがあればidで照合する。同じ本文の別項目の取り消しには巻き込まれない', () => {
    const r = [{ ...rec('a', 'claude', 'queued'), queuedId: 'q2' }];
    // 本文は同じだが、取り消されたのはq1。q2は消えているので送信済み
    expect(reconcileQueuedFeedback(r, () => withIds([], [['q1', 'payload-a']]))).toEqual([
      { id: 'a', to: 'sent' },
    ]);
    // q2が取り消された
    expect(
      reconcileQueuedFeedback(r, () => withIds([['q1', 'payload-a']], [['q2', 'payload-a']])),
    ).toEqual([{ id: 'a', to: 'discarded' }]);
    // q2が残っている間は同じ本文のq1が無くても据え置き
    expect(reconcileQueuedFeedback(r, () => withIds([['q2', 'payload-a']]))).toEqual([]);
  });
  it('会話が無ければfailed。queued以外は触らない', () => {
    const r = [rec('a', 'codex', 'queued'), rec('b', 'codex', 'sent')];
    expect(reconcileQueuedFeedback(r, () => undefined)).toEqual([{ id: 'a', to: 'failed' }]);
  });
  it('控えた項目idを渡し、その項目を知らない会話ならfailedにする（Issue #2718）', () => {
    const r = [
      { ...rec('a', 'codex', 'queued'), provider: 'antigravity' as const, queuedId: 'k:1' },
    ];
    const calls: unknown[][] = [];
    const out = reconcileQueuedFeedback(r, (...args) => {
      calls.push(args);
      return undefined;
    });
    expect(calls).toEqual([['antigravity', 't', 'k:1']]);
    expect(out).toEqual([{ id: 'a', to: 'failed' }]);
  });
  it('件数上限ではqueuedより先にsentを捨てる', () => {
    const store = new ReviewFeedbackStore(memento());
    const q = store.add(input);
    store.transition(q.id, 'sending');
    store.transition(q.id, 'queued');
    for (let i = 0; i < MAX_STORED_FEEDBACK + 5; i++) {
      const r = store.add(input);
      store.transition(r.id, 'sending');
      store.transition(r.id, 'sent');
    }
    expect(store.list()).toHaveLength(MAX_STORED_FEEDBACK);
    expect(store.get(q.id)?.state).toBe('queued');
  });
});
