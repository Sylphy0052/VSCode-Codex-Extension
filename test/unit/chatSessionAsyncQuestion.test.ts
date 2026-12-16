import { describe, expect, it } from 'vitest';
import { ChatSession } from '../../src/appserver/chatSession';
import type { AppServerConnection } from '../../src/appserver/connection';
import { emptyConfig } from '../../src/codex/types';
import type { Logger } from '../../src/log';

/**
 * Issue #2533: Codexの非同期の質問（`agentMessage`の`delivery: "async"`）を要対応へ出し、
 * 答えを普通の利用者入力として送る。
 */

const START_RESULT = {
  thread: { id: 'th-1' },
  approvalPolicy: 'on-request',
  sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
};

function fakeSession(): { session: ChatSession; requests: Array<[string, unknown]> } {
  const requests: Array<[string, unknown]> = [];
  const connection = {
    async ensureStarted() {
      return undefined;
    },
    async request(method: string, params: unknown) {
      requests.push([method, params]);
      return { result: method === 'thread/start' ? START_RESULT : {} };
    },
  } as unknown as AppServerConnection;
  const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
  return { session: new ChatSession(connection, log, () => undefined), requests };
}

const QUESTION_ITEM = {
  id: 'item-q',
  type: 'agentMessage',
  text: '挨拶の言語は？',
  phase: 'final_answer',
  delivery: 'async',
  questions: [{ title: '挨拶の言語は？', options: ['日本語', '英語'] }],
};

function askQuestion(session: ChatSession, turnId = 'turn-1'): void {
  session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: turnId } });
  session.applyNotification('item/completed', { threadId: 'th-1', turnId, item: QUESTION_ITEM });
}

describe('非同期の質問を問い合わせに出す（Issue #2533）', () => {
  it('確定した質問が選択肢付きの問い合わせになる', async () => {
    const { session } = fakeSession();
    await session.start('/w', emptyConfig);
    askQuestion(session);

    const [prompt] = session.getState().prompts;
    expect(prompt?.requestId).toBe('async:item-q');
    expect(prompt?.asyncItemId).toBe('item-q');
    expect(prompt?.fields[0]?.label).toBe('挨拶の言語は？');
    expect(prompt?.fields[0]?.options.map((o) => o.value)).toEqual(['日本語', '英語']);
  });

  it('同じ項目の完了通知が重なっても1件だけ', async () => {
    const { session } = fakeSession();
    await session.start('/w', emptyConfig);
    askQuestion(session);
    session.applyNotification('item/completed', {
      threadId: 'th-1',
      turnId: 'turn-1',
      item: QUESTION_ITEM,
    });
    expect(session.getState().prompts).toHaveLength(1);
  });

  it('ターンが終わっても残る', async () => {
    const { session } = fakeSession();
    await session.start('/w', emptyConfig);
    askQuestion(session);
    session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    expect(session.getState().prompts).toHaveLength(1);
  });

  it('応答中の回答は turn/steer で利用者入力として送り、問い合わせを外す', async () => {
    const { session, requests } = fakeSession();
    await session.start('/w', emptyConfig);
    askQuestion(session);
    session.applyNotification('thread/status/changed', {
      threadId: 'th-1',
      status: { type: 'active' },
    });

    const handled = await session.answerAsyncPrompt(
      'async:item-q',
      { action: 'submit', values: { q0: ['日本語'] } },
      emptyConfig,
    );

    expect(handled).toBe(true);
    const steer = requests.find(([m]) => m === 'turn/steer');
    expect(steer?.[1]).toMatchObject({
      threadId: 'th-1',
      expectedTurnId: 'turn-1',
      input: [{ type: 'text', text: '日本語' }],
    });
    expect(session.getState().prompts).toHaveLength(0);
  });

  it('ターンの後の回答は turn/start で送る', async () => {
    const { session, requests } = fakeSession();
    await session.start('/w', emptyConfig);
    askQuestion(session);
    session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });

    await session.answerAsyncPrompt(
      'async:item-q',
      { action: 'submit', values: { q0: ['英語'] } },
      emptyConfig,
    );

    const start = requests.filter(([m]) => m === 'turn/start').at(-1);
    expect(JSON.stringify(start?.[1])).toContain('英語');
    expect(session.getState().prompts).toHaveLength(0);
  });

  it('空の回答は送らず、理由を付けて問い合わせを残す', async () => {
    const { session, requests } = fakeSession();
    await session.start('/w', emptyConfig);
    askQuestion(session);

    await session.answerAsyncPrompt(
      'async:item-q',
      { action: 'submit', values: { q0: [''] } },
      emptyConfig,
    );

    expect(requests.some(([m]) => m === 'turn/start' || m === 'turn/steer')).toBe(false);
    expect(session.getState().prompts[0]?.errors['q0']).toBeDefined();
  });

  it('拒否すると送らずに外れる', async () => {
    const { session, requests } = fakeSession();
    await session.start('/w', emptyConfig);
    askQuestion(session);

    await session.answerAsyncPrompt('async:item-q', { action: 'decline', values: {} }, emptyConfig);

    expect(requests.some(([m]) => m === 'turn/start' || m === 'turn/steer')).toBe(false);
    expect(session.getState().prompts).toHaveLength(0);
  });

  it('利用者が別の指示を送ると外れる', async () => {
    const { session } = fakeSession();
    await session.start('/w', emptyConfig);
    askQuestion(session);
    session.applyNotification('item/completed', {
      threadId: 'th-1',
      turnId: 'turn-1',
      item: { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: '別の指示' }] },
    });
    expect(session.getState().prompts).toHaveLength(0);
  });

  it('非同期の質問でないidは扱わない', async () => {
    const { session } = fakeSession();
    await session.start('/w', emptyConfig);
    const handled = await session.answerAsyncPrompt(
      7,
      { action: 'submit', values: {} },
      emptyConfig,
    );
    expect(handled).toBe(false);
  });
});
