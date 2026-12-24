import { describe, expect, it } from 'vitest';
import {
  MAX_ABSENT_DRAFTS,
  pruneAbsentDrafts,
} from '../../src/webview/missionControl/absentDrafts';

describe('一覧から消えた会話の下書きの上限（Issue #2799）', () => {
  it('上限までは残し、超えた分を古い順に捨てる。一覧にある会話と送信中の会話は捨てない', () => {
    const drafts = new Map([
      ['listed', { isSending: false }],
      ['sending', { isSending: true }],
    ]);
    for (let i = 0; i < MAX_ABSENT_DRAFTS; i += 1) drafts.set(`absent${i}`, { isSending: false });
    pruneAbsentDrafts(drafts, new Set(['listed']));
    expect(drafts.size).toBe(MAX_ABSENT_DRAFTS + 2);

    drafts.set('newest', { isSending: false });
    pruneAbsentDrafts(drafts, new Set(['listed']));
    expect(drafts.size).toBe(MAX_ABSENT_DRAFTS + 2);
    expect(drafts.has('absent0')).toBe(false);
    for (const key of ['listed', 'sending', 'absent1', 'newest']) {
      expect(drafts.has(key)).toBe(true);
    }
  });
});
