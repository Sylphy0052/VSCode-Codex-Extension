/** 子の操作の失敗で、親の回答の記録を捨てない（Issue #2713）。 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntigravityConversation } from '../../src/antigravity/conversation';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  report: { append: vi.fn(), complete: vi.fn(), discardProgress: vi.fn() },
}));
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
vi.mock('../../src/htmlReport', async (original) => ({
  ...(await original<typeof import('../../src/htmlReport')>()),
  beginConversationReport: () => mocks.report,
}));

afterEach(() => {
  vi.clearAllMocks();
});

const CALL = '00000003-0000-4000-8000-000000000000';
const CHILD_CALL = `00000002-0000-4000-8000-000000000000:${CALL}`;

/** 1回の応答の途中で`toolCallId`の操作が失敗し、その後に親が答えて正常に終わる。 */
async function answerAfterFailure(toolCallId: string): Promise<void> {
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  mocks.spawn.mockReturnValueOnce(proc);
  const reply = (fields: object): void => {
    proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...fields })}\n`);
  };
  const update = (fields: object): void =>
    reply({ method: 'session/update', params: { sessionId: 's', update: fields } });
  proc.stdin.on('data', (data: Buffer) => {
    for (const line of data.toString().trim().split('\n')) {
      const { id, method } = JSON.parse(line) as { id?: number; method: string };
      if (method === 'initialize') reply({ id, result: { protocolVersion: 1 } });
      else if (method === 'session/new') reply({ id, result: { sessionId: 's' } });
      else if (method === 'session/prompt') {
        update({ sessionUpdate: 'tool_call', toolCallId, kind: 'execute', status: 'in_progress' });
        update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '回答' } });
        reply({ id, result: { stopReason: 'end_turn' } });
      }
    }
  });
  const conversation = new AntigravityConversation(
    {
      target: {
        provider: 'antigravity',
        environmentId: 'e',
        accountRef: 'a',
        sessionId: 'new',
        windowId: 'w',
        rootId: 'r',
        generation: 1,
      },
      revision: 0,
    },
    process.cwd(),
    () => true,
    vi.fn(),
  );
  await conversation.ready;
  const ended = vi.fn();
  const execute = (feature: string, payload: object) =>
    conversation.execute(
      {
        feature,
        requestId: feature,
        target: conversation.state.target,
        expectedRevision: conversation.state.revision,
        payload,
      } as never,
      (event) => {
        if (event.kind === 'turnEnded') ended();
      },
    );
  expect(await execute('start', {})).toMatchObject({ ok: true });
  expect(await execute('send', { text: '依頼' })).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(ended).toHaveBeenCalled());
}

describe('操作が失敗した応答の回答の記録', () => {
  it('子の操作の失敗なら、親の回答を記録する', async () => {
    await answerAfterFailure(CHILD_CALL);
    expect(mocks.report.append).toHaveBeenCalledWith('回答', expect.anything());
    expect(mocks.report.complete).toHaveBeenCalledTimes(1);
  });

  it('親の操作の失敗なら、従来どおり記録しない', async () => {
    await answerAfterFailure(CALL);
    expect(mocks.report.complete).not.toHaveBeenCalled();
  });
});
