import { expect, it, vi } from 'vitest';
import type { Event } from '../../src/antigravity/protocol';
import { ChatQuestions } from '../../src/antigravity/questions';
import { buildPromptValues } from '../../src/webview/missionControl/logic';
import { McpActivity, sidebarMcp } from '../../src/antigravity/sidebarMcp';

const settings = vi.hoisted(() => ({ user: '{}', workspace: '{}' }));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  realpath: async (path: string) => path,
  lstat: async () => ({ isDirectory: () => true, isFile: () => true, nlink: 1, size: 100 }),
  readFile: async (path: string) => (path.includes('.agents') ? settings.workspace : settings.user),
}));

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

it('一覧に出す要約に、定型文だけでなく質問文も入れる（Issue #2877）', () => {
  const questions = new ChatQuestions(() => undefined);
  void questions.ask({
    ...form,
    message: 'The agent has a question.',
    requestedSchema: {
      type: 'object',
      properties: { q1: { type: 'string', title: '色は?', enum: ['赤', '青'] } },
    },
  });
  expect(questions.list().map(({ summary }) => summary)).toEqual([
    'The agent has a question. 色は?',
  ]);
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

it('20欄は最後まで回答でき、任意欄を含めて21欄なら表示前に断る', async () => {
  const events: Event[] = [];
  const questions = new ChatQuestions((event) => events.push(event));
  const properties = Object.fromEntries(
    Array.from({ length: 20 }, (_, i) => ['f' + String(i), { type: 'string' }]),
  );
  const result = questions.ask({ ...form, requestedSchema: { properties, required: ['f19'] } });
  const open = events[0];
  if (open?.type !== 'question') throw new Error('質問が表示されていません');
  const values = Object.fromEntries(
    Object.keys(properties).map((key) => [key, key === 'f19' ? ['回答'] : []]),
  );
  questions.submit(open.detail.requestId, { action: 'submit', values });
  await expect(result).resolves.toMatchObject({ action: 'accept', content: { f19: '回答' } });
  await expect(
    questions.ask({
      ...form,
      toolCallId: 'next',
      requestedSchema: { properties: { ...properties, extra: { type: 'string' } } },
    }),
  ).resolves.toEqual({ action: 'decline' });
  expect(events).toHaveLength(2);
  expect(questions.size).toBe(0);
});

it('選択数と文字数の上限を超えたときは送信前に修正を促す', () => {
  const fields = [
    {
      id: 'q',
      label: '質問',
      description: '',
      multiple: true,
      options: [],
      allowOther: true,
      required: true,
    },
  ];
  const build = (selected: string[], other = '') =>
    buildPromptValues(fields, new Map([[0, { selected, other }]]));
  const selected = Array.from({ length: 20 }, (_, i) => String(i));
  expect(build(selected)).toEqual({ q: selected });
  expect(build(selected, '追加')).toContain('20件');
  const text = 'あ'.repeat(2000);
  expect(build([], text)).toEqual({ q: [text] });
  expect(build([], text + 'い')).toContain('2000文字');
});

it('設定の変わったサーバーの結果だけを隠し、同名の重複を除外する', async () => {
  const activity = new McpActivity();
  const servers = { one: { serverUrl: 'https://first.example' }, two: { command: 'demo' } };
  settings.user = JSON.stringify({ mcpServers: servers });
  await activity.captureSettings('project');
  for (const name of Object.keys(servers)) {
    activity.update({
      sessionUpdate: 'tool_call',
      name: 'call_mcp_tool',
      toolCallId: name,
      args: { ServerName: name },
      status: 'completed',
    });
  }
  const results = async () =>
    (await sidebarMcp('project', [activity])).map((item) =>
      'last' in item ? item.last?.status : undefined,
    );
  expect(await results()).toEqual(['completed', 'completed']);
  servers.one.serverUrl = 'https://second.example';
  settings.user = JSON.stringify({ mcpServers: servers });
  expect(await results()).toEqual([undefined, 'completed']);
  expect(JSON.stringify(await sidebarMcp('project', [activity]))).not.toContain('second.example');
  settings.workspace = JSON.stringify({ mcpServers: { two: servers.two } });
  expect(await results()).toEqual([undefined, undefined, undefined]);
});
