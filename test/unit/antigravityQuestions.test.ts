import { expect, it } from 'vitest';
import type { Event } from '../../src/antigravity/protocol';
import { ChatQuestions } from '../../src/antigravity/questions';
import { McpActivity } from '../../src/antigravity/sidebarMcp';

const form = {
  mode: 'form',
  toolCallId: 'tool',
  requestedSchema: {
    type: 'object',
    properties: { color: { type: 'string', enum: ['red', 'blue'] } },
    required: ['color'],
  },
};

function setup() {
  const events: Event[] = [];
  const questions = new ChatQuestions((event) => events.push(event));
  const result = questions.ask(form);
  const open = events[0];
  if (open?.type !== 'question') throw new Error('質問が表示されていません');
  return { questions, events, result, id: open.detail.requestId };
}

it('選択肢を照合し、別のタブの回答と二重回答を受け付けない', async () => {
  const a = setup();
  const b = setup();
  const answer = { action: 'submit', values: { color: ['blue'] } };
  b.questions.submit(a.id, answer);
  expect(b.questions.size).toBe(1);
  expect(() =>
    a.questions.submit(a.id, { action: 'submit', values: { color: ['green'] } }),
  ).toThrow();
  a.questions.submit(a.id, answer);
  a.questions.submit(a.id, answer);
  await expect(a.result).resolves.toEqual({ action: 'accept', content: { color: 'blue' } });
  expect(a.events).toHaveLength(2);
  b.questions.submit(b.id, { action: 'decline', values: {} });
  await expect(b.result).resolves.toEqual({ action: 'decline' });
});

it('他のツールの終了では質問を残し、対象の終了後は応答を重ねない', async () => {
  const { questions, id, result, events } = setup();
  questions.cancel('other');
  expect(questions.size).toBe(1);
  questions.cancel(form.toolCallId);
  questions.submit(id, { action: 'decline', values: {} });
  await expect(result).resolves.toBeUndefined();
  expect(events[1]).toEqual({ type: 'questionClosed', id });
  await expect(questions.ask(form)).resolves.toEqual({ action: 'cancel' });
});

it('停止後の回答を破棄し、伏せ字の入力は要求しない', async () => {
  const { questions, id, result, events } = setup();
  questions.cancel();
  questions.submit(id, { action: 'submit', values: { color: ['blue'] } });
  await expect(result).resolves.toEqual({ action: 'cancel' });
  await expect(
    questions.ask({
      ...form,
      toolCallId: 'secret',
      requestedSchema: { properties: { token: { type: 'string', format: 'password' } } },
    }),
  ).resolves.toEqual({ action: 'decline' });
  expect(events).toHaveLength(2);
});

it('MCPの結果は同じ会話・ターンで開始を受け取った呼び出しだけに記録する', () => {
  const activity = new McpActivity();
  const start = {
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    toolCallId: 't',
    args: { ServerName: 'demo' },
  };
  const end = { sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed' };
  activity.update(start);
  expect(new McpActivity().update(end)).toBe(false);
  activity.endTurn();
  expect(activity.update(end)).toBe(false);
  activity.update(start);
  expect(activity.update(end)).toBe(true);
  expect(activity.update({ ...end, status: 'failed' })).toBe(false);
  expect(activity.latest.get('demo')?.status).toBe('completed');
});
