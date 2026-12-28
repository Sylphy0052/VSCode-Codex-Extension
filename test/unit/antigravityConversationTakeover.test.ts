/** 担当を別のCLIへ渡したAntigravityの会話は、送信を断る（Issue #2428）。 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntigravityConversation } from '../../src/antigravity/conversation';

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

afterEach(() => {
  vi.clearAllMocks();
});

async function open(
  refusal?: (id: string) => string | undefined,
  first: 'start' | 'resume' = 'start',
) {
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  mocks.spawn.mockReturnValueOnce(proc);
  const methods: string[] = [];
  const reply = (fields: object): void => {
    proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...fields })}\n`);
  };
  proc.stdin.on('data', (data: Buffer) => {
    for (const line of data.toString().trim().split('\n')) {
      const { id, method } = JSON.parse(line) as { id?: number; method: string };
      methods.push(method);
      if (method === 'initialize')
        reply({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      else if (method === 'session/new') reply({ id, result: { sessionId: 's' } });
      else if (method === 'session/load') reply({ id, result: {} });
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
    undefined,
    undefined,
    undefined,
    refusal,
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
  expect(await execute(first, {})).toMatchObject({ ok: true });
  return { conversation, execute, methods };
}

describe('担当を渡した会話への送信', () => {
  it('理由が返る会話では、失敗で返し、agyへsession/promptを送らない', async () => {
    const refusal = vi.fn(() => '担当は別のCLIです');
    const { execute, methods } = await open(refusal);
    const result = await execute('send', { text: '依頼' });
    expect(result).toMatchObject({ ok: false, reason: 'failed', recovery: 'reload' });
    expect(refusal).toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(methods).not.toContain('session/prompt');
  });

  it('理由がundefinedなら、従来通りsession/promptを送る', async () => {
    const { execute, methods } = await open(() => undefined);
    expect(await execute('send', { text: '依頼' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(methods).toContain('session/prompt'));
  });

  it('引数を渡さない会話も、従来通り送る', async () => {
    const { execute, methods } = await open();
    expect(await execute('send', { text: '依頼' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(methods).toContain('session/prompt'));
  });
});

describe('控えに無い発言の説明（Issue #2787）', () => {
  it('新しく始めた会話では示さず、既にある会話へ接続したときだけ示す', async () => {
    const started = await open();
    expect(started.conversation.endpoint()?.historyScope?.()).toBeUndefined();
    const resumed = await open(undefined, 'resume');
    expect(resumed.conversation.endpoint()?.historyScope?.()).toBe(
      '共通画面で開いた後の発言だけを検索しました',
    );
  });
});
