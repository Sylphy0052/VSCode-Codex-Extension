import { describe, expect, it } from 'vitest';
import {
  canTransition,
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
