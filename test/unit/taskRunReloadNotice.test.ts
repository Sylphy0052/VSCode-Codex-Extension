import { describe, expect, it, vi } from 'vitest';
import { createRestoredTaskPanelHold } from '../../src/orchestrator/restoredTaskPanelHold';
import {
  describeReloadResumeStatus,
  isReloadHoldUnsaved,
  RELOAD_FAILURE_REASON_MAX_LENGTH,
  RELOAD_STALE_TEXT,
  RELOAD_WAITING_TEXT,
} from '../../src/orchestrator/taskRunReloadNotice';

describe('isReloadHoldUnsaved（Issue #2233）', () => {
  const failed = { kind: 'failed' as const, reason: '保存に失敗' };
  const active = { haltedByUser: false, active: true };

  it('失敗で人へ回したのに一時停止になっていない進行中のrunだけを保留中とする', () => {
    expect(isReloadHoldUnsaved(failed, active)).toBe(true);
  });

  it('一時停止できた・終わった・見つからないrunや、失敗以外の知らせは保留中としない', () => {
    expect(isReloadHoldUnsaved(failed, { haltedByUser: true, active: true })).toBe(false);
    expect(isReloadHoldUnsaved(failed, { haltedByUser: false, active: false })).toBe(false);
    expect(isReloadHoldUnsaved(failed, undefined)).toBe(false);
    expect(isReloadHoldUnsaved({ kind: 'staleAfterLeaseWait' }, active)).toBe(false);
    expect(isReloadHoldUnsaved(undefined, active)).toBe(false);
  });
});

describe('describeReloadResumeStatus（Issue #2231）', () => {
  it('何も無ければ文を出さない', () => {
    expect(describeReloadResumeStatus({})).toBeUndefined();
  });

  it('専有権を待っている間は待機中の文を出す', () => {
    expect(describeReloadResumeStatus({ awaitingResume: true })).toBe(RELOAD_WAITING_TEXT);
  });

  it('待った後に一時停止したら、待機中より状態が古い旨を優先する', () => {
    expect(
      describeReloadResumeStatus({
        awaitingResume: true,
        notice: { kind: 'staleAfterLeaseWait' },
      }),
    ).toBe(RELOAD_STALE_TEXT);
  });

  it('失敗の理由は1行にして上限で切る', () => {
    const text = describeReloadResumeStatus({
      notice: { kind: 'failed', reason: `保存に失敗\n偽の行${'x'.repeat(500)}` },
    });

    expect(text).toMatch(
      /^自動再開に失敗した（保存に失敗 偽の行x+.*）。確かめてから「再開」する$/u,
    );
    expect(text).not.toContain('\n');
    expect((text ?? '').length).toBeLessThan(RELOAD_FAILURE_REASON_MAX_LENGTH + 40);
  });

  it('理由が空なら理由不明と出す', () => {
    expect(describeReloadResumeStatus({ notice: { kind: 'failed', reason: '  ' } })).toContain(
      '自動再開に失敗した（理由不明）',
    );
  });
});

describe('createRestoredTaskPanelHold（Issue #2231）', () => {
  it('終わっていないrunの会話のタブは預かる', () => {
    const hold = createRestoredTaskPanelHold({}, (id) => id === 'stage-session');

    expect(hold('stage-session')).toBe(true);
    expect(hold('other')).toBe(false);
  });

  it('前の世代のOrchestratorのタブは預からずに閉じる', () => {
    const holder: { isSuperseded?: (id: string) => boolean } = {};
    const hold = createRestoredTaskPanelHold(holder, () => true);
    expect(hold('old-session')).toBe(true);

    // 判定の口は後から入るので、呼ばれるたびに読む
    holder.isSuperseded = vi.fn((id: string) => id === 'old-session');

    expect(hold('old-session')).toBe(false);
    expect(hold('new-session')).toBe(true);
  });
});
