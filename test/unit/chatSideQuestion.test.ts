import { describe, expect, it } from 'vitest';
import { ChatSession } from '../../src/appserver/chatSession';
import type { AppServerConnection } from '../../src/appserver/connection';
import type { Logger } from '../../src/log';

/**
 * `thread/fork`（ephemeral: true）の実際の応答形（実測。CLI 0.147.0）を模した固定値。
 * `thread/resume` と同じ形（ルートに `approvalPolicy` / `sandbox`、`thread.turns` に
 * 既存の会話）を持つ。
 */
const FORK_RESULT = {
  thread: {
    id: 'th-side-1',
    name: null,
    turns: [
      {
        id: 'turn-1',
        items: [
          { type: 'userMessage', id: 'item-1', content: [{ type: 'text', text: 'hi' }] },
          { type: 'commandExecution', id: 'cmd-1', command: 'pwd', status: 'inProgress' },
          { type: 'agentMessage', id: 'item-2', text: 'こんにちは', phase: 'final_answer' },
        ],
      },
    ],
  },
  approvalPolicy: 'on-request',
  sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
};

function noopSession(processIdentity?: object): ChatSession {
  // loadForkedThreadは通信を行わないため、connectionは呼ばれない前提のダミーでよい
  const connection = {
    processIdentity,
    async ensureStarted() {
      return undefined;
    },
    async request() {
      throw new Error('この経路は呼ばれないはず');
    },
  } as unknown as AppServerConnection;
  const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
  return new ChatSession(connection, log, () => undefined);
}

describe('ChatSession.loadForkedThread', () => {
  it('fork応答からthreadIdと会話を直接復元する（通信を行わない）', () => {
    const session = noopSession();
    const threadId = session.loadForkedThread(FORK_RESULT);

    expect(threadId).toBe('th-side-1');
    expect(session.threadId).toBe('th-side-1');
    expect(session.getState().items.length).toBeGreaterThan(0);
  });

  it('実行中の脇道のタブも同じ接続へ復帰できる', () => {
    const process = {};
    const session = noopSession(process);
    session.loadForkedThread(FORK_RESULT);
    expect(session.processIdentity).toBe(process);
  });

  it('threadIdを読み取れない応答は投げる', () => {
    const session = noopSession();
    expect(() => session.loadForkedThread({})).toThrow(/脇道のスレッドid/u);
  });

  it('履歴のない分岐では本流を変更せず、発言だけを元の順で表示する', () => {
    const original = noopSession();
    original.loadForkedThread(FORK_RESULT);
    const side = noopSession();
    side.loadForkedThread({ thread: { id: 'th-side-2', turns: [] } }, original.getState().items);

    expect(original.threadId).toBe('th-side-1');
    expect(original.getState().items.map((item) => item.id)).toEqual(['item-1', 'cmd-1', 'item-2']);
    expect(side.getState().items.map((item) => item.text)).toEqual(['hi', 'こんにちは']);
  });
});
