import { describe, expect, it } from 'vitest';
import { applyEvent, initialChatState } from '../../src/appserver/chatState';
import { CodexProfileUsage } from '../../src/codex/profileUsage';
import { readAuthSignal } from '../../src/view/codexAuthSignal';

/** プロファイルごとの利用枠と認証切れの判定（Issue #2427）の部品。 */

const win = (usedPercent: number, windowDurationMins: number, resetsAt: number): unknown => ({
  usedPercent,
  windowDurationMins,
  resetsAt,
});

describe('readAuthSignal', () => {
  it('errorはwillRetryがtrueの間は認証切れとしない', () => {
    const error = { codexErrorInfo: 'unauthorized', message: 'x' };
    expect(readAuthSignal('error', { threadId: 't', willRetry: true, error })).toBeUndefined();
    expect(readAuthSignal('error', { threadId: 't', willRetry: false, error })).toEqual({
      kind: 'expired',
      threadId: 't',
    });
    expect(
      readAuthSignal('error', {
        threadId: 't',
        willRetry: false,
        error: { codexErrorInfo: 'other' },
      }),
    ).toBeUndefined();
  });

  it('account/updatedはauthModeの有無だけで決め、キーが無ければ何もしない', () => {
    expect(readAuthSignal('account/updated', { authMode: null })).toEqual({
      kind: 'expired',
      threadId: undefined,
    });
    expect(readAuthSignal('account/updated', { authMode: null, reason: 'unknown' })).toEqual({
      kind: 'expired',
      threadId: undefined,
    });
    expect(readAuthSignal('account/updated', { authMode: 'chatgpt', reason: 'unknown' })).toEqual({
      kind: 'recovered',
    });
    expect(readAuthSignal('account/updated', { planType: 'plus' })).toBeUndefined();
    expect(readAuthSignal('account/updated', { reason: 'workspaceRoutingReady' })).toBeUndefined();
  });
});

describe('turn/completedのunauthorized', () => {
  const completed = (error: unknown): Record<string, unknown> => ({
    turn: { id: 't1', status: 'failed', error },
  });
  it('turnAuthFailedを立て、失敗区分は他の失敗と同じotherのまま', () => {
    const state = applyEvent(
      { ...emptyState(), turnId: 't1', busy: true },
      'turn/completed',
      completed({ codexErrorInfo: 'unauthorized', message: 'x' }),
    );
    expect(state.turnFailed).toBe(true);
    expect(state.turnAuthFailed).toBe(true);
    expect(state.turnFailureKind).toBe('other');
  });
  it('次のターンの結果で必ず上書きされる', () => {
    const base = { ...emptyState(), turnAuthFailed: true as const };
    const next = applyEvent(base, 'turn/completed', { turn: { id: 't2', status: 'completed' } });
    expect(next.turnAuthFailed).toBe(false);
  });
});

describe('CodexProfileUsage', () => {
  it('5時間枠と週枠に分け、更新は疎な差分として重ねる', () => {
    const usage = new CodexProfileUsage();
    usage.applyRead(
      'p1',
      {
        rateLimits: { limitId: 'codex', primary: win(20, 300, 100), secondary: win(5, 10080, 900) },
      },
      1000,
    );
    usage.applyUpdate('p1', { rateLimits: { limitId: 'codex', primary: win(50, 300, 100) } }, 2000);
    expect(usage.view('p1')).toEqual({
      status: 'ok',
      fiveHourPct: 50,
      weeklyPct: 5,
      resetsAt: 100_000,
      readAt: 2000,
    });
    expect(usage.view('p2')).toEqual({ status: 'unavailable' });
  });

  it('読み取りに失敗したら古い値を捨てる。次の通知でまた採る', () => {
    const usage = new CodexProfileUsage();
    usage.applyRead('p1', { rateLimits: { limitId: 'codex', primary: win(20, 300, 100) } }, 1000);
    usage.markFailed('p1');
    expect(usage.view('p1')).toEqual({ status: 'failed' });
    usage.applyRead('p1', { nothing: true }, 3000);
    expect(usage.view('p1')).toEqual({ status: 'failed' });
    usage.applyUpdate('p1', { rateLimits: { limitId: 'codex', primary: win(1, 300, 100) } }, 4000);
    expect(usage.view('p1')).toMatchObject({ status: 'ok', fiveHourPct: 1 });
    usage.clear('p1');
    expect(usage.view('p1')).toEqual({ status: 'unavailable' });
  });
});

function emptyState(): typeof initialChatState {
  return { ...initialChatState };
}
