import { expect, it, vi } from 'vitest';
import { MissionControlConversations } from '../../src/view/missionControlConversations';
import { describeAsyncQuestion, type PendingPrompt } from '../../src/appserver/prompts';
import type {
  ConversationEvent,
  ConversationEventBody,
  ConversationRequest,
  ConversationResult,
} from '../../src/provider/conversation';
import type { McConversationView } from '../../src/webview/missionControl/protocol';

/**
 * Issue #2538: Mission Controlの会話画面で、Codexの非同期の質問はターンの終了・中断の後も
 * 要対応に残し、ターンの外の答えは普通の指示（send）として送る。
 */

const target = {
  provider: 'codex' as const,
  generation: 1,
  sessionId: 'th-1',
  rootId: '/work',
  environmentId: 'local',
  accountRef: 'account',
  windowId: 'w',
};

const asyncPrompt = describeAsyncQuestion('item-q', [
  { title: '挨拶の言語は？', options: ['日本語', '英語'] },
])!;
// サーバー要求の質問（ターンに結び付く）。比較のため非同期の印だけ外す。
const serverPrompt: PendingPrompt = { ...asyncPrompt, requestId: 'req-1', asyncItemId: undefined };

function setup() {
  const views: McConversationView[] = [];
  const requests: ConversationRequest[] = [];
  let emit: ((event: ConversationEvent) => void) | undefined;
  let revision = 0;
  let turns = 0;
  const execute = vi.fn(
    async (
      request: ConversationRequest,
      e: (event: ConversationEvent) => void,
    ): Promise<ConversationResult> => {
      requests.push(request);
      emit = e;
      revision++;
      const head = { requestId: request.requestId, target, revision, ok: true as const };
      switch (request.feature) {
        case 'start':
          return { ...head, feature: 'start', data: { sessionId: 'th-1', subscriptionId: 'sub' } };
        case 'send':
          return { ...head, feature: 'send', data: { turnId: `turn-${String(++turns)}` } };
        case 'interrupt':
          return { ...head, feature: 'interrupt', data: null };
        case 'answerPrompt':
          return { ...head, feature: 'answerPrompt', data: null };
        default:
          return { ...head, feature: request.feature, data: null } as ConversationResult;
      }
    },
  );
  const host = new MissionControlConversations((view) => views.push(view), vi.fn());
  const capabilities = Object.fromEntries(
    (['start', 'send', 'answerPrompt', 'interrupt'] as const).map((f) => [f, 'supported']),
  );
  host.register({ target, revision: 0 }, { provider: 'codex', capabilities, execute }, () => 0);
  const key = views.at(-1)!.entries[0]!.key;
  let seq = 0;
  const receive = (m: Record<string, unknown>) => host.receive({ key, seq: ++seq, ...m });
  const run = async (m: Record<string, unknown>) => {
    const before = requests.length;
    receive({ action: 'execute', expectedRevision: views.at(-1)!.entries[0]!.revision, ...m });
    await vi.waitFor(() => expect(views.at(-1)?.pending).toBeUndefined());
    return requests.slice(before);
  };
  const fire = (body: ConversationEventBody) =>
    emit!({ target, revision: ++revision, subscriptionId: 'sub', ...body });
  const last = () => views.at(-1)!;
  return { receive, run, fire, last };
}

async function started() {
  const t = setup();
  t.receive({ action: 'select' });
  await t.run({ feature: 'start' });
  await t.run({ feature: 'send', text: '質問して' });
  expect(t.last().running).toBe(true);
  return t;
}

it('ターンが終わっても非同期の質問だけ残し、サーバー要求の質問は外す', async () => {
  const t = await started();
  t.fire({ kind: 'question', turnId: 'turn-1', prompt: asyncPrompt });
  t.fire({ kind: 'question', turnId: 'turn-1', prompt: serverPrompt });
  expect(t.last().pendingIds).toEqual([asyncPrompt.requestId, 'req-1']);
  t.fire({ kind: 'turnEnded', turnId: 'turn-1' });
  expect(t.last().running).toBe(false);
  expect(t.last().pendingIds).toEqual([asyncPrompt.requestId]);
});

it('中断の後も非同期の質問を残す', async () => {
  const t = await started();
  t.fire({ kind: 'question', turnId: 'turn-1', prompt: asyncPrompt });
  t.fire({ kind: 'question', turnId: 'turn-1', prompt: serverPrompt });
  await t.run({ feature: 'interrupt' });
  expect(t.last().pendingIds).toEqual([asyncPrompt.requestId]);
});

it('ターンの外の答えはsendで送り、送った後は質問を外す', async () => {
  const t = await started();
  t.fire({ kind: 'question', turnId: 'turn-1', prompt: asyncPrompt });
  t.fire({ kind: 'turnEnded', turnId: 'turn-1' });
  const id = asyncPrompt.requestId;
  t.receive({ action: 'inspect', pendingRequestId: id });
  expect(t.last().question).toBeDefined();
  const sent = await t.run({
    feature: 'answerPrompt',
    pendingRequestId: id,
    submission: { action: 'submit', values: { q0: ['英語'] } },
  });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ feature: 'send', payload: { text: '英語' } });
  expect(t.last().pendingIds).toEqual([]);
  expect(t.last().running).toBe(true);
});

it('応答中の答えはanswerPromptのまま送る', async () => {
  const t = await started();
  t.fire({ kind: 'question', turnId: 'turn-1', prompt: asyncPrompt });
  const id = asyncPrompt.requestId;
  t.receive({ action: 'inspect', pendingRequestId: id });
  const sent = await t.run({
    feature: 'answerPrompt',
    pendingRequestId: id,
    submission: { action: 'submit', values: { q0: ['日本語'] } },
  });
  expect(sent[0]).toMatchObject({
    feature: 'answerPrompt',
    payload: { pendingRequestId: id, submission: { action: 'submit' } },
  });
  expect(t.last().pendingIds).toEqual([]);
});

it('ターンの外で断るときはanswerPromptのまま送り、質問を外す', async () => {
  const t = await started();
  t.fire({ kind: 'question', turnId: 'turn-1', prompt: asyncPrompt });
  t.fire({ kind: 'turnEnded', turnId: 'turn-1' });
  const id = asyncPrompt.requestId;
  t.receive({ action: 'inspect', pendingRequestId: id });
  const sent = await t.run({
    feature: 'answerPrompt',
    pendingRequestId: id,
    submission: { action: 'decline', values: {} },
  });
  expect(sent[0]).toMatchObject({ feature: 'answerPrompt', payload: { pendingRequestId: id } });
  expect(t.last().pendingIds).toEqual([]);
});

it('普通の指示を送っても、ターンに結び付いた要求は外さない', async () => {
  const t = await started();
  t.fire({ kind: 'question', turnId: 'turn-1', prompt: asyncPrompt });
  t.fire({ kind: 'question', turnId: 'turn-1', prompt: serverPrompt });
  await t.run({ feature: 'send', text: '追加の指示' });
  expect(t.last().pendingIds).toEqual(['req-1']);
});

it('新しい指示を送ると残っていた非同期の質問を外す', async () => {
  const t = await started();
  t.fire({ kind: 'question', turnId: 'turn-1', prompt: asyncPrompt });
  t.fire({ kind: 'turnEnded', turnId: 'turn-1' });
  expect(t.last().pendingIds).toEqual([asyncPrompt.requestId]);
  await t.run({ feature: 'send', text: '別の話' });
  expect(t.last().pendingIds).toEqual([]);
});

it('参照資料の引用を含む本文は、共有先を照合できないので送らずに断る（Issue #2416）', async () => {
  const t = setup();
  t.receive({ action: 'select' });
  await t.run({ feature: 'start' });
  const sent = await t.run({ feature: 'send', text: '前置き\n[[ref:a@1]] 資料\n本文\n[[/ref:a]]' });
  expect(sent).toEqual([]);
  expect(t.last().failure).toMatchObject({ ok: false, reason: 'denied' });
  // 境界行の無い本文はそのまま送る
  const plain = await t.run({ feature: 'send', text: '行の途中の [[ref:a@1]] は境界ではない' });
  expect(plain).toMatchObject([{ feature: 'send' }]);
});
