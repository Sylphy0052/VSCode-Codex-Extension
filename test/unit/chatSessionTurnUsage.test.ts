import { afterEach, describe, expect, it } from 'vitest';
import { ChatSession } from '../../src/appserver/chatSession';
import type { AppServerConnection } from '../../src/appserver/connection';
import { emptyConfig } from '../../src/codex/types';
import type { Logger } from '../../src/log';
import type { TurnUsageReport } from '../../src/provider/turnUsageReport';
import { setTurnUsageSink } from '../../src/provider/turnUsageSink';

/** Issue #2432: Codexのターン終了時に、ターンごとの利用量を渡す。 */

const START_RESULT = {
  thread: { id: 'th-1' },
  approvalPolicy: 'on-request',
  sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
};

function fakeSession(): { session: ChatSession; reports: TurnUsageReport[] } {
  const reports: TurnUsageReport[] = [];
  setTurnUsageSink((r) => reports.push(r));
  const connection = {
    async ensureStarted() {
      return undefined;
    },
    async request(method: string) {
      return { result: method === 'thread/start' ? START_RESULT : {} };
    },
  } as unknown as AppServerConnection;
  const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
  return { session: new ChatSession(connection, log, () => undefined), reports };
}

function usage(total: number, last: number) {
  const part = (n: number) => ({
    totalTokens: n,
    inputTokens: n - 1,
    cachedInputTokens: 0,
    outputTokens: 1,
    reasoningOutputTokens: 0,
  });
  return { total: part(total), last: part(last), modelContextWindow: 200_000 };
}

afterEach(() => setTurnUsageSink(undefined));

describe('ChatSession: ターンごとの利用量の受け渡し（Issue #2432）', () => {
  it('完了したターンを、app-serverのturnIdで確定値として渡す', async () => {
    const { session, reports } = fakeSession();
    await session.start('/w', emptyConfig);
    session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    session.applyNotification('thread/tokenUsage/updated', {
      threadId: 'th-1',
      turnId: 'turn-1',
      tokenUsage: usage(500, 500),
    });
    session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      cli: 'codex',
      conversation: 'th-1',
      turnId: 'turn-1',
      status: 'final',
    });
    expect(reports[0]!.models).toHaveLength(1);
  });

  it('中断したターンは暫定値で渡す', async () => {
    const { session, reports } = fakeSession();
    await session.start('/w', emptyConfig);
    session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    session.applyNotification('thread/tokenUsage/updated', {
      threadId: 'th-1',
      turnId: 'turn-1',
      tokenUsage: usage(300, 300),
    });
    session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'interrupted' },
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]!.status).toBe('provisional');
  });

  it('利用量が1度も見えなかったターンは欠測にする', async () => {
    const { session, reports } = fakeSession();
    await session.start('/w', emptyConfig);
    session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ turnId: 'turn-1', status: 'missing', models: [] });
  });
});
