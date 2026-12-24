import { describe, expect, it, vi } from 'vitest';
import { CodexConversations } from '../../src/codex/conversationAdapter';
import type { AppServerConnectionPort } from '../../src/appserver/connection';
import { emptyConfig } from '../../src/codex/types';
import type { Logger } from '../../src/log';
import type {
  ConversationAdapter,
  ConversationEvent,
  ConversationRequest,
  ConversationState,
  ConversationTarget,
} from '../../src/provider/conversation';
import type { PendingPrompt } from '../../src/appserver/prompts';
import type { SessionEndpoint } from '../../src/view/sessionOpening';

/**
 * Issue #2538: Mission Controlの会話画面（`CodexConversations`）でも、Codexの非同期の質問
 * （`agentMessage`の`delivery: "async"`）を要対応へ出し、答えを届ける。
 */

const QUESTION_ITEM = {
  id: 'item-q',
  type: 'agentMessage',
  text: '挨拶の言語は？',
  phase: 'final_answer',
  delivery: 'async',
  questions: [{ title: '挨拶の言語は？', options: ['日本語', '英語'] }],
};

async function setup(refusal?: (id: string) => string | undefined) {
  const requests: Array<[string, Record<string, unknown>]> = [];
  let failing: string | undefined;
  const failNext = (method: string) => {
    failing = method;
  };
  const connection = {
    processIdentity: undefined,
    async ensureStarted() {
      return undefined;
    },
    async request(method: string, params: Record<string, unknown>) {
      requests.push([method, params]);
      if (failing === method) {
        failing = undefined;
        throw new Error('失敗');
      }
      if (method === 'thread/start') {
        return {
          result: {
            thread: { id: 'th-1' },
            approvalPolicy: 'on-request',
            sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
          },
        };
      }
      if (method === 'turn/start') return { result: { turn: { id: 'turn-1' } } };
      if (method === 'thread/resume') return { result: { thread: { id: 'th-1', turns: [] } } };
      return { result: {} };
    },
  } as unknown as AppServerConnectionPort;
  const log = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
  const conversations = new CodexConversations(
    connection,
    log,
    () => emptyConfig,
    () => false,
    refusal,
  );
  let adapter: ConversationAdapter | undefined;
  let state: ConversationState | undefined;
  await conversations.registerRoots(
    {
      register(s, a) {
        if (!adapter) {
          adapter = a;
          state = s;
        }
        return { dispose() {} };
      },
    },
    () => ['/w'],
    'win-1',
    'env-1',
  );
  if (!adapter || !state) throw new Error('接続処理が登録されませんでした');
  const events: ConversationEvent[] = [];
  // 画面と同じく、通知で進んだ版を次の要求の前提にする
  const emit = (event: ConversationEvent) => {
    events.push(event);
    revision = Math.max(revision, event.revision);
  };
  const a = adapter as ConversationAdapter & {
    notify(method: string, params: Record<string, unknown>): void;
    endpoint(target: ConversationTarget): Omit<SessionEndpoint, 'reveal'> | undefined;
  };
  let target = { ...state.target };
  let revision = state.revision;
  const run = async (
    feature: ConversationRequest['feature'],
    payload: unknown,
  ): Promise<Awaited<ReturnType<ConversationAdapter['execute']>>> => {
    const result = await a.execute(
      {
        requestId: `r-${String(revision)}-${feature}`,
        target,
        expectedRevision: revision,
        feature,
        payload,
      } as ConversationRequest,
      emit,
    );
    if (result.ok) revision = result.revision;
    if (result.ok && feature === 'start') {
      target = { ...target, sessionId: (result.data as { sessionId: string }).sessionId };
    }
    return result;
  };
  const opened = await run('start', null);
  const { subscriptionId } = (opened as { data: { subscriptionId: string } }).data;
  // 送信は開始通知を待つ。turn/startの要求が出たら開始通知を返す
  const sendText = async (text: string) => {
    const pending = run('send', { text });
    await vi.waitFor(() => {
      expect(requests.filter(([m]) => m === 'turn/start').length).toBeGreaterThan(sendCount);
    });
    sendCount += 1;
    a.notify('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    return pending;
  };
  let sendCount = 0;
  const askQuestion = (item: Record<string, unknown> = QUESTION_ITEM) =>
    a.notify('item/completed', { threadId: 'th-1', turnId: 'turn-1', item });
  const endTurn = () =>
    a.notify('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed' } });
  const questions = () =>
    events.flatMap((e) => (e.kind === 'question' ? [e.prompt as PendingPrompt] : []));
  const endpoint = () => a.endpoint(target);
  return {
    requests,
    events,
    run,
    sendText,
    askQuestion,
    endTurn,
    questions,
    endpoint,
    failNext,
    subscriptionId,
  };
}

const answer = (pendingRequestId: string) => ({
  pendingRequestId,
  submission: { action: 'submit', values: { q0: ['英語'] } },
});

it('担当CLIの交代で止めた会話へは、会話画面からも送らない（Issue #2428）', async () => {
  let reason: string | undefined = '交代しました';
  const t = await setup((id) => (id === 'th-1' ? reason : undefined));
  expect(await t.run('send', { text: '指示' })).toMatchObject({ ok: false });
  expect(t.requests.some(([method]) => method === 'turn/start')).toBe(false);
  reason = undefined;
  expect(await t.sendText('指示')).toMatchObject({ ok: true });
});

it('再開した会話だけ、開く前の発言が控えに無いことを示す（Issue #2814）', async () => {
  const t = await setup();
  await t.sendText('最初の指示');
  t.endTurn();
  const started = t.endpoint()!;
  expect(started.historyScope?.()).toBeUndefined();

  // 画面で別の会話へ移ると購読が閉じ、戻ると再開になる
  expect(await t.run('unsubscribe', { subscriptionId: t.subscriptionId })).toMatchObject({
    ok: true,
  });
  // 再開に失敗しても、次の再開は通り、印は成功した接続だけに付く
  t.failNext('thread/resume');
  expect(await t.run('resume', null)).toMatchObject({ ok: false });
  expect(t.endpoint()).toBeUndefined();
  expect(await t.run('resume', null)).toMatchObject({ ok: true });
  await t.sendText('続きの指示');
  const resumed = t.endpoint()!;
  expect(resumed.history()).not.toContain('最初の指示');
  expect(resumed.historyScope?.()).toBe('共通画面で開いた後の発言だけを検索しました');
  // 前の接続から取った控えは、再開した後も最初の発言を持つ
  expect(started.history()).toContain('最初の指示');
  expect(started.historyScope?.()).toBeUndefined();
});

describe('会話画面に非同期の質問を出す（Issue #2538）', () => {
  it('非同期の質問が選択肢付きの問い合わせとして画面へ出る', async () => {
    const t = await setup();
    await t.sendText('質問して');
    t.askQuestion();

    const [prompt] = t.questions();
    expect(prompt?.asyncItemId).toBe('item-q');
    expect(prompt?.fields[0]?.label).toBe('挨拶の言語は？');
    expect(prompt?.fields[0]?.options.map((o) => o.value)).toEqual(['日本語', '英語']);
    const event = t.events.find((e) => e.kind === 'question');
    expect(event && 'turnId' in event ? event.turnId : undefined).toBe('turn-1');
  });

  it('同じ項目の完了通知が再び届いても質問を二重に出さない', async () => {
    const t = await setup();
    await t.sendText('質問して');
    t.askQuestion();
    t.askQuestion();

    expect(t.questions()).toHaveLength(1);
  });

  it('応答中に答えるとturn/steerで利用者入力として送る', async () => {
    const t = await setup();
    await t.sendText('質問して');
    t.askQuestion();
    const [prompt] = t.questions();

    const result = await t.run('answerPrompt', answer(String(prompt?.requestId)));

    expect(result.ok).toBe(true);
    const steer = t.requests.find(([m]) => m === 'turn/steer');
    expect(steer?.[1]).toMatchObject({
      threadId: 'th-1',
      expectedTurnId: 'turn-1',
      input: [{ type: 'text', text: '英語' }],
    });
  });

  it('同じ質問に2回は答えられない', async () => {
    const t = await setup();
    await t.sendText('質問して');
    t.askQuestion();
    const id = String(t.questions()[0]?.requestId);

    await t.run('answerPrompt', answer(id));
    const second = await t.run('answerPrompt', answer(id));

    expect(second.ok).toBe(false);
    expect(t.requests.filter(([m]) => m === 'turn/steer')).toHaveLength(1);
  });

  it('ターンが終わっても質問は残り、断ると外れる', async () => {
    const t = await setup();
    await t.sendText('質問して');
    t.askQuestion();
    const id = String(t.questions()[0]?.requestId);
    t.endTurn();

    // ターンの外の答えは画面側がsendに変える。接続処理は送らずに差し戻す
    const submitted = await t.run('answerPrompt', answer(id));
    expect(submitted.ok).toBe(false);
    expect(t.requests.some(([m]) => m === 'turn/steer')).toBe(false);

    const declined = await t.run('answerPrompt', {
      pendingRequestId: id,
      submission: { action: 'decline', values: {} },
    });
    expect(declined.ok).toBe(true);
    const again = await t.run('answerPrompt', {
      pendingRequestId: id,
      submission: { action: 'decline', values: {} },
    });
    expect(again.ok).toBe(false);
  });

  it('次の指示を送ると残っていた質問は外れる', async () => {
    const t = await setup();
    await t.sendText('質問して');
    t.askQuestion();
    const id = String(t.questions()[0]?.requestId);
    t.endTurn();

    await t.sendText('英語');
    const result = await t.run('answerPrompt', {
      pendingRequestId: id,
      submission: { action: 'decline', values: {} },
    });
    expect(result.ok).toBe(false);
  });

  it('非同期でない最終応答は問い合わせにしない', async () => {
    const t = await setup();
    await t.sendText('挨拶して');
    t.askQuestion({ ...QUESTION_ITEM, delivery: null, questions: null });
    expect(t.questions()).toHaveLength(0);
  });
});
