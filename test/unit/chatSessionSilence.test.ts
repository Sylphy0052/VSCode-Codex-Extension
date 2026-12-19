import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSession } from '../../src/appserver/chatSession';
import type { AppServerConnection } from '../../src/appserver/connection';
import { emptyConfig } from '../../src/codex/types';
import type { Logger } from '../../src/log';

/** ローカルの推論先が接続を開いたまま黙ったとき、会話へ知らせる（Issue #2630）。 */

const SECOND = 1000;

async function openSession(modelProvider: string): Promise<ChatSession> {
  const connection = {
    ensureStarted: () => Promise.resolve(undefined),
    request: (method: string) =>
      Promise.resolve({
        result:
          method === 'thread/resume'
            ? { thread: { id: 'th-1', turns: [] }, model: 'm', modelProvider }
            : {},
      }),
  } as unknown as AppServerConnection;
  const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
  const session = new ChatSession(connection, log, () => undefined);
  await session.resume('th-1', undefined, { config: emptyConfig });
  return session;
}

const notices = (session: ChatSession): (string | undefined)[] =>
  session
    .getState()
    .items.filter((item) => item.kind === 'settingsChanged')
    .map((item) => item.detail);

const startTurn = (session: ChatSession): void =>
  session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 't-1' } });

const command = (status: string): Record<string, unknown> => ({
  threadId: 'th-1',
  turnId: 't-1',
  item: { id: 'c-1', type: 'commandExecution', command: 'sleep 90', status },
});

describe('ローカルの推論先の無音（Issue #2630）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('60秒何も届かなければ注記を1つ出し、応答中のままにする', async () => {
    const session = await openSession('agent_local_ollama');
    startTurn(session);
    vi.advanceTimersByTime(59 * SECOND);
    expect(notices(session)).toEqual([]);
    vi.advanceTimersByTime(1 * SECOND);
    expect(notices(session)).toEqual([expect.stringContaining('応答が来ていない')]);
    expect(session.getState().busy).toBe(true);
    vi.advanceTimersByTime(200 * SECOND);
    expect(notices(session)).toHaveLength(1);
  });

  it('応答が進めば注記を消し、また黙れば出し直す', async () => {
    const session = await openSession('agent_local_ollama');
    startTurn(session);
    vi.advanceTimersByTime(60 * SECOND);
    session.applyNotification('item/agentMessage/delta', {
      threadId: 'th-1',
      turnId: 't-1',
      itemId: 'a-1',
      delta: 'x',
    });
    expect(notices(session)).toEqual([]);
    vi.advanceTimersByTime(60 * SECOND);
    expect(notices(session)).toHaveLength(1);
  });

  it('届くたびに数え直す。表示の変わらない通知も数え、利用枠の通知は数えない', async () => {
    const session = await openSession('agent_local_ollama');
    startTurn(session);
    vi.advanceTimersByTime(40 * SECOND);
    session.applyNotification('item/unknown/delta', { threadId: 'th-1', turnId: 't-1' });
    vi.advanceTimersByTime(40 * SECOND);
    expect(notices(session)).toEqual([]);
    session.applyNotification('account/rateLimits/updated', {
      rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } },
    });
    vi.advanceTimersByTime(20 * SECOND);
    expect(notices(session)).toHaveLength(1);
  });

  it('ツールの実行中は出さず、終わってから数える', async () => {
    const session = await openSession('agent_local_ollama');
    startTurn(session);
    session.applyNotification('item/started', command('inProgress'));
    vi.advanceTimersByTime(300 * SECOND);
    expect(notices(session)).toEqual([]);
    session.applyNotification('item/completed', command('completed'));
    vi.advanceTimersByTime(59 * SECOND);
    expect(notices(session)).toEqual([]);
    vi.advanceTimersByTime(1 * SECOND);
    expect(notices(session)).toHaveLength(1);
  });

  it('承認待ちの間は出さず、答えてから数える', async () => {
    const session = await openSession('agent_local_ollama');
    startTurn(session);
    const answered = session.requestApproval({
      id: 7,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'th-1', turnId: 't-1', itemId: 'c-1', command: 'ls' },
    });
    expect(session.getState().approvals).toHaveLength(1);
    vi.advanceTimersByTime(300 * SECOND);
    expect(notices(session)).toEqual([]);
    session.decide(7, 'accept');
    await answered;
    vi.advanceTimersByTime(59 * SECOND);
    expect(notices(session)).toEqual([]);
    vi.advanceTimersByTime(1 * SECOND);
    expect(notices(session)).toHaveLength(1);
  });

  it('Codexの再接続の通知が届いたら、その注記へ置き換える', async () => {
    const session = await openSession('agent_local_ollama');
    startTurn(session);
    vi.advanceTimersByTime(60 * SECOND);
    session.applyNotification('error', {
      threadId: 'th-1',
      willRetry: true,
      error: { message: 'Reconnecting... 1/5' },
    });
    vi.advanceTimersByTime(120 * SECOND);
    expect(notices(session)).toEqual([expect.stringContaining('Reconnecting... 1/5')]);
  });

  it('接続断で終わったら注記を消し、以後は出さない', async () => {
    const session = await openSession('agent_local_ollama');
    startTurn(session);
    vi.advanceTimersByTime(60 * SECOND);
    session.markTurnFailed();
    vi.advanceTimersByTime(120 * SECOND);
    expect(notices(session)).toEqual([expect.stringContaining('応答が失敗した')]);
  });

  it('ターンの完了後と画面を閉じた後は出さない', async () => {
    const finished = await openSession('agent_local_ollama');
    startTurn(finished);
    finished.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 't-1', status: 'completed' },
    });
    const closed = await openSession('agent_local_ollama');
    startTurn(closed);
    closed.dispose();
    vi.advanceTimersByTime(120 * SECOND);
    expect(notices(finished)).toEqual([]);
    expect(notices(closed)).toEqual([]);
  });

  it('外部のモデルの会話では出さない', async () => {
    const session = await openSession('openai');
    startTurn(session);
    vi.advanceTimersByTime(300 * SECOND);
    expect(notices(session)).toEqual([]);
  });
});
