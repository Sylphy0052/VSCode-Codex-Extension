/** Antigravityの会話が、応答・切断・中断のそれぞれで実行の結果を正しく渡すかを確かめる（Issue #2433）。 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AntigravityConversation } from '../../src/antigravity/conversation';
import { setRunSpanSink } from '../../src/telemetry/runSpanSink';
import type { RunInterval } from '../../src/telemetry/runSpans';

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: mocks.spawn,
}));
vi.mock('../../src/antigravity/acp', async (original) => ({
  ...(await original<typeof import('../../src/antigravity/acp')>()),
  executable: () => 'agy',
}));
vi.mock('vscode', () => ({
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
  window: {},
}));

const CANCEL_TIMEOUT_MS = 10_000;
let runs: RunInterval[];

beforeEach(() => {
  runs = [];
  setRunSpanSink({ activeGeneration: () => 1, accept: (run) => runs.push(run) });
});
afterEach(() => {
  setRunSpanSink(undefined);
  vi.useRealTimers();
  vi.clearAllMocks();
});

type Message = { readonly id?: number; readonly method: string };

/** 依頼を1つ送り、`session/prompt`の応答を待っている会話を作る。 */
async function sendingConversation() {
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  mocks.spawn.mockReturnValueOnce(proc);
  let promptId: number | undefined;
  const reply = (fields: object): void => {
    proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...fields })}\n`);
  };
  proc.stdin.on('data', (data: Buffer) => {
    for (const line of data.toString().trim().split('\n')) {
      const { id, method } = JSON.parse(line) as Message;
      if (method === 'initialize') reply({ id, result: { protocolVersion: 1 } });
      else if (method === 'session/new') reply({ id, result: { sessionId: 's' } });
      else if (method === 'session/prompt') promptId = id;
    }
  });
  const target = {
    provider: 'antigravity',
    environmentId: 'e',
    accountRef: 'a',
    sessionId: 'new',
    windowId: 'w',
    rootId: 'r',
    generation: 1,
  } as const;
  const conversation = new AntigravityConversation(
    { target, revision: 0 },
    process.cwd(),
    () => true,
    vi.fn(),
  );
  await conversation.ready;
  const execute = (feature: string, payload: object) =>
    conversation.execute(
      {
        feature,
        requestId: feature,
        target: conversation.state.target,
        expectedRevision: conversation.state.revision,
        payload,
      } as never,
      vi.fn(),
    );
  expect(await execute('start', {})).toMatchObject({ ok: true });
  const sent = await execute('send', { text: '依頼' });
  expect(sent).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(promptId).toBeDefined());
  const { turnId } = (sent as unknown as { data: { turnId: string } }).data;
  return {
    conversation,
    execute,
    proc,
    turnId,
    reply: (f: object) => reply({ id: promptId, ...f }),
  };
}

it.each([
  [{ result: { stopReason: 'end_turn' } }, 'ok'],
  [{ result: { stopReason: 'cancelled' } }, 'incomplete'],
  [{ error: { code: -1, message: '失敗' } }, 'error'],
])('応答が%jなら、実行の結果は%s', async (response, expected) => {
  const { reply } = await sendingConversation();
  reply(response);
  await vi.waitFor(() => expect(runs).toMatchObject([{ result: expected }]));
});

it('応答の途中でプロセスが終わったら、失敗として1件だけ渡す', async () => {
  const { proc } = await sendingConversation();
  proc.emit('close', 1);
  proc.emit('exit', 1);
  await vi.waitFor(() => expect(runs).toHaveLength(1));
  await new Promise((resolve) => setImmediate(resolve));
  expect(runs).toMatchObject([{ result: 'error' }]);
});

it('停止の応答が来ずに接続を切ったら、失敗として渡す', async () => {
  const { execute, turnId } = await sendingConversation();
  vi.useFakeTimers();
  await execute('interrupt', { turnId });
  await vi.advanceTimersByTimeAsync(CANCEL_TIMEOUT_MS);
  expect(runs).toMatchObject([{ result: 'error' }]);
});

it('利用者が会話を閉じたら、未完了として渡す', async () => {
  const { conversation } = await sendingConversation();
  conversation.dispose();
  await vi.waitFor(() => expect(runs).toMatchObject([{ result: 'incomplete' }]));
});
