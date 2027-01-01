import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { antigravityProvider } from '../../src/core/adapters/antigravity';
import { frozenFile, respond, seenFile } from '../../src/core/adapters/antigravityGuard';
import { claudeProvider } from '../../src/core/adapters/claude';
import { codexProvider } from '../../src/core/adapters/codex';
import {
  FROZEN_REASON,
  REPLY_WAIT_MS,
  STILL_WORKING,
  STOP_WAIT_MS,
  SWEEP_MS,
  UNGUARDED,
} from '../../src/core/adapters/speaking';
import type { AgentEvent, AgentProvider, AgentSession, AgentStart } from '../../src/core/agent';
import type { Connect } from '../../src/core/adapters/rpc';
import type { LineProcessOptions } from '../../src/core/lineProcess';
import { FakeTools, temporaryDir } from './helpers';

// 計画への返事を待つ間、接続部がCLIごとの手順で道具を断り、作業を止めるか。行の形は、実際のCLIの応答から取った
type Raw = Record<string, unknown>;
let sent: Raw[];
let events: AgentEvent[];
let stops: number;
let line: LineProcessOptions;
let folder: string;

beforeEach(() => {
  [sent, events, stops, folder] = [[], [], 0, temporaryDir()];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => void vi.useRealTimers());

const receive = (...messages: Raw[]): void => messages.forEach((m) => line.onMessage(m));
const pass = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const failures = (): string[] =>
  events.flatMap((e) => (e.type === 'failure' && e.fatal ? [e.message] : []));

/** onSend: CLIの代わりに返す行。 */
const connectTo =
  (onSend: (message: Raw) => Raw[]): Connect =>
  (options) => {
    line = options;
    const send = (message: unknown): boolean => {
      sent.push(message as Raw);
      const replies = onSend(message as Raw);
      queueMicrotask(() => replies.forEach((reply) => options.onMessage(reply)));
      return true;
    };
    return { send, stop: () => void (stops += 1) };
  };

async function begin(provider: AgentProvider): Promise<AgentSession> {
  const start: AgentStart = {
    cwd: '/work',
    mode: 'default',
    tools: new FakeTools(),
    onSession: () => undefined,
    emit: (event) => void events.push(event),
  };
  const session = provider.start(start);
  session.send('直して', 'default');
  await pass();
  return session;
}

describe('Claude Codeを止める', () => {
  const controls = (subtype: string): Raw[] =>
    sent
      .filter((m) => m['type'] === 'control_request')
      .map((m) => m['request'] as Raw)
      .filter((request) => request['subtype'] === subtype);
  const replyTo = (id: string): Raw | undefined =>
    sent
      .map((m) => m['response'] as Raw | undefined)
      .find((response) => response?.['request_id'] === id)?.['response'] as Raw | undefined;
  const request = (request_id: string, body: Raw): Raw => ({
    type: 'control_request',
    request_id,
    request: body,
  });
  const ask = (id: string): Raw =>
    request(id, { subtype: 'can_use_tool', tool_name: 'Bash', input: {}, tool_use_id: id });
  const hook = (id: string): Raw =>
    request(id, {
      subtype: 'hook_callback',
      callback_id: 'plan-guard',
      input: { permission_mode: 'default', tool_name: 'Read', tool_input: { file_path: '/a' } },
    });
  const init: Raw = {
    ...{ type: 'system', subtype: 'init', session_id: 's1' },
    permissionMode: 'default',
  };
  const approve: Raw = {
    type: 'assistant',
    message: {
      id: 'm1',
      content: [
        {
          ...{ type: 'tool_use', id: 'plan1' },
          ...{ name: 'mcp__task-messaging__request_plan_approval', input: {} },
        },
      ],
    },
    parent_tool_use_id: null,
  };
  const approved: Raw = {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'plan1', content: 'ok' }] },
    parent_tool_use_id: null,
  };
  const working = (...ids: string[]): Raw => ({
    ...{ type: 'system', subtype: 'background_tasks_changed' },
    tasks: ids.map((task_id) => ({ task_id })),
  });
  const open = (): Promise<AgentSession> =>
    begin(claudeProvider({ command: () => 'claude', connect: connectTo(() => []) }));

  it('待っている許可と、後から来た許可とフックを、下位のエージェントの分も断る', async () => {
    const session = await open();
    receive(init, ask('before'), hook('free'));
    expect(replyTo('before')).toBeUndefined();
    expect(replyTo('free')).toEqual({});
    session.freeze();
    receive(ask('after'), hook('held'));
    const denied = { behavior: 'deny', message: FROZEN_REASON };
    expect([replyTo('before'), replyTo('after')]).toEqual([denied, denied]);
    expect(replyTo('held')).toMatchObject({
      hookSpecificOutput: {
        permissionDecision: 'deny',
        permissionDecisionReason: FROZEN_REASON,
      },
    });
    session.send('承認', 'default');
    receive(hook('again'));
    expect(replyTo('again')).toEqual({});
  });

  it('承認のツールの返事が渡ってから、応答と裏の作業を止める', async () => {
    const session = await open();
    receive(init, working('b1', 'b2'), approve);
    session.freeze();
    expect(controls('interrupt')).toHaveLength(0);
    receive(approved);
    expect(controls('interrupt')).toHaveLength(1);
    expect(controls('stop_task').map((each) => each['task_id'])).toEqual(['b1', 'b2']);
  });

  it('返事が渡ったと分からなくても、時間で止める', async () => {
    const session = await open();
    receive(init);
    session.freeze();
    await pass(REPLY_WAIT_MS - 1);
    expect(controls('interrupt')).toHaveLength(0);
    await pass(1);
    expect(controls('interrupt')).toHaveLength(1);
  });

  it('返事を待つ間に自分から始めた応答も止める。返事を送った後は止めない', async () => {
    const session = await open();
    receive(init, { type: 'result', subtype: 'success', is_error: false });
    session.freeze();
    const before = controls('interrupt').length;
    receive(init);
    expect(controls('interrupt')).toHaveLength(before + 1);
    session.send('承認', 'default');
    receive(init);
    expect(controls('interrupt')).toHaveLength(before + 1);
  });

  it.each([
    ['残っていれば、CLIごと止める', ['b1'], [STILL_WORKING]],
    ['無くなっていれば、続ける', [], []],
  ])('裏の作業が%s', async (_name, left, expected) => {
    const session = await open();
    receive(init, working('b1'), approve);
    session.freeze();
    receive(approved, working(...left));
    await pass(STOP_WAIT_MS);
    expect(failures()).toHaveLength(expected.length);
    expected.forEach((reason, index) => expect(failures()[index]).toContain(reason));
    expect(stops).toBe(expected.length);
  });
});

describe('Codexを止める', () => {
  /** フックが、Codexの一覧に出るか。 */
  let isListed: boolean;
  beforeEach(() => void (isListed = true));
  /** 起動の引数で渡したフックのコマンド。 */
  const command = (): string =>
    JSON.parse(/command=("(?:[^"\\]|\\.)*")/.exec(line.args.join(' '))?.[1] ?? '""') as string;
  const runHook = (): string =>
    spawnSync('sh', ['-c', command()], { input: '{}', encoding: 'utf8' }).stdout;
  const note = (method: string, more: Raw): Raw => ({
    method,
    params: { threadId: 'th1', ...more },
  });
  const hookSeen = note('hook/completed', {
    run: { source: 'sessionFlags', eventName: 'preToolUse', status: 'completed' },
  });
  const approved = note('item/completed', {
    item: {
      ...{ type: 'mcpToolCall', id: 'plan1', server: 'task-messaging' },
      ...{ tool: 'request_plan_approval', status: 'completed' },
    },
  });
  const called = (method: string): Raw[] =>
    sent.filter((m) => m['method'] === method).map((m) => m['params'] as Raw);
  const answerTo = (id: number): Raw | undefined =>
    sent.find((m) => m['id'] === id && m['method'] === undefined);
  const askRun = (id: number, threadId = 'th1'): Raw => ({
    id,
    method: 'item/commandExecution/requestApproval',
    params: { threadId, itemId: `c${id}`, command: 'touch a' },
  });
  const child = (type: string): Raw[] => [
    {
      method: 'thread/status/changed',
      params: { threadId: 'child', status: { type } },
    },
  ];
  /** 下位のエージェントを始め、その応答が動いている所まで進める。 */
  const startChild = (): void =>
    receive(
      note('item/started', {
        item: {
          ...{ type: 'subAgentActivity', kind: 'started' },
          ...{ agentThreadId: 'child', agentPath: '/root/a' },
        },
      }),
      ...child('active'),
      { method: 'turn/started', params: { threadId: 'child', turn: { id: 'turn-child' } } },
    );
  const open = (): Promise<AgentSession> => {
    const reply = ({ id, method, params }: Raw): Raw[] => {
      if (id === undefined || typeof method !== 'string') return [];
      const results: Record<string, Raw> = {
        'config/read': { config: {} },
        'model/list': { data: [], nextCursor: null },
        'hooks/list': {
          data: [
            {
              hooks: [
                { key: 'other', command: 'true', currentHash: 'x' },
                ...(isListed ? [{ key: 'own', command: command(), currentHash: 'hash1' }] : []),
              ],
              errors: [],
            },
          ],
        },
        'thread/backgroundTerminals/list': {
          data: [{ processId: `p-${String((params as Raw)['threadId'])}` }],
        },
      };
      const opened = {
        ...{ thread: { id: 'th1' }, model: 'm', reasoningEffort: 'low' },
        ...{ activePermissionProfile: null, approvalPolicy: 'on-request' },
        sandbox: { type: 'readOnly' },
      };
      const started = note('turn/started', { turn: { id: 'turn1' } });
      return [
        { id, result: results[method] ?? (/^thread\/\w+$/.test(method) ? opened : {}) },
        ...(method === 'turn/start' ? [started] : []),
      ];
    };
    return begin(
      codexProvider({ command: () => 'codex', folder, hook: '', connect: connectTo(reply) }),
    );
  };

  it('会話を開くとき、自分のフックだけを、Codexが計算したハッシュで信頼させる', async () => {
    await open();
    expect(called('thread/start')[0]).toMatchObject({
      config: {
        hooks: {
          PreToolUse: [{ hooks: [{ type: 'command', command: command() }] }],
          state: { own: { trusted_hash: 'hash1' } },
        },
      },
    });
    expect(JSON.stringify(called('thread/start')[0])).not.toContain('"other"');
  });

  it('フックは、待っている間だけ道具を断り、返事を送ると通す', async () => {
    const session = await open();
    expect(runHook()).toBe('');
    session.freeze();
    expect(JSON.parse(runHook())).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    session.send('承認', 'default');
    expect(runHook()).toBe('');
  });

  it('待っている許可と、後から来た許可を、下位のエージェントの分も断る', async () => {
    const session = await open();
    startChild();
    receive(askRun(70), askRun(71, 'child'));
    expect(answerTo(70)).toBeUndefined();
    session.freeze();
    receive(askRun(72), askRun(73, 'child'));
    for (const id of [70, 71, 72, 73]) {
      expect(answerTo(id)?.['result']).toEqual({ decision: 'decline' });
    }
  });

  it('承認のツールの返事が渡ってから、親と下位の応答、実行中のコマンドを止める', async () => {
    const session = await open();
    receive(hookSeen);
    startChild();
    session.freeze();
    await pass();
    expect(called('turn/interrupt')).toEqual([]);
    receive(approved);
    await pass();
    const stopped = called('turn/interrupt');
    expect(stopped).toContainEqual({ threadId: 'th1', turnId: 'turn1' });
    expect(stopped).toContainEqual({ threadId: 'child', turnId: 'turn-child' });
    expect(called('thread/backgroundTerminals/terminate')).toEqual([
      { threadId: 'th1', processId: 'p-th1' },
      { threadId: 'child', processId: 'p-child' },
    ]);
    expect(failures()).toEqual([]);
  });

  it('返事を待つ間に下位のエージェントが始めた応答も止める', async () => {
    const session = await open();
    receive(hookSeen);
    startChild();
    session.freeze();
    receive(approved);
    await pass();
    sent = [];
    receive({
      method: 'turn/started',
      params: { threadId: 'child', turn: { id: 'turn-later' } },
    });
    await pass();
    expect(called('turn/interrupt')).toContainEqual({ threadId: 'child', turnId: 'turn-later' });
  });

  it('フックが一覧に無ければ、返事が渡るのを待たずに、CLIごと止める', async () => {
    isListed = false;
    const session = await open();
    session.freeze();
    expect(failures()).toEqual([]);
    await pass(1);
    expect(failures()).toEqual([expect.stringContaining(UNGUARDED)]);
  });

  it('確かめないまま待つ間に応答が始まったら、CLIごと止める', async () => {
    const session = await open();
    receive(note('turn/completed', { turn: { id: 'turn1', status: 'completed' } }));
    session.freeze();
    expect(failures()).toEqual([]);
    receive(note('turn/started', { turn: { id: 'turn2' } }));
    expect(failures()).toEqual([expect.stringContaining(UNGUARDED)]);
  });

  it('承認のツールの出来事に、その印を付ける', async () => {
    await open();
    receive(approved);
    expect(events.find((event) => event.type === 'tool')).toMatchObject({ isApproval: true });
  });

  it('落ちたウィンドウの古い印だけを片付ける', async () => {
    const dead = spawnSync('true').pid;
    const put = (name: string, pid: number, isOld: boolean): void => {
      writeFileSync(join(folder, name), String(pid));
      if (isOld) utimesSync(join(folder, name), 1, 1);
    };
    put('frozen-codex-dead', dead, true);
    put('frozen-codex-new', dead, false);
    put('frozen-codex-alive', process.pid, true);
    await open();
    expect(readdirSync(folder).sort()).toEqual(['frozen-codex-alive', 'frozen-codex-new']);
  });

  it('フックが動いたことを確かめられなければ、CLIごと止める', async () => {
    const session = await open();
    session.freeze();
    receive(approved);
    expect(failures()).toEqual([expect.stringContaining(UNGUARDED)]);
    expect(stops).toBe(1);
  });

  it.each([
    ['動き続ければ、CLIごと止める', 'active', 1],
    ['止まれば、続ける', 'idle', 0],
  ])('下位のエージェントが%s', async (_name, status, count) => {
    const session = await open();
    receive(hookSeen);
    startChild();
    session.freeze();
    receive(approved, ...child(status));
    receive(note('turn/completed', { turn: { id: 'turn1', status: 'interrupted' } }));
    await pass(STOP_WAIT_MS);
    expect(failures().filter((reason) => reason.includes(STILL_WORKING))).toHaveLength(count);
    expect(stops).toBe(count);
  });

  it('CLIを止めた直後は道具を断り続け、少したってから印を消す', async () => {
    const session = await open();
    session.freeze();
    session.stop();
    await pass(SWEEP_MS - 1);
    expect(runHook()).not.toBe('');
    await pass(1);
    expect(runHook()).toBe('');
    expect(readdirSync(folder)).toEqual([]);
  });
});

describe('Antigravityを止める', () => {
  let isGuardAlive: boolean;
  beforeEach(() => void (isGuardAlive = true));
  const open = (): Promise<AgentSession> => {
    const reply = ({ id, method }: Raw): Raw[] => {
      if (method === 'session/prompt' && isGuardAlive) {
        writeFileSync(seenFile(folder, 's1'), '/brain/s1');
      }
      if (id === undefined || method === undefined || method === 'session/prompt') return [];
      return [{ id, result: { sessionId: 's1', modes: { currentModeId: 'default' } } }];
    };
    const guard = { folder, script: '/ext/dist/hook.js' };
    return begin(antigravityProvider({ command: () => 'agy', guard, connect: connectTo(reply) }));
  };
  const count = (method: string): number => sent.filter((m) => m['method'] === method).length;
  const outcome = (id: number): unknown =>
    (
      sent.find((m) => m['id'] === id && m['method'] === undefined)?.['result'] as Raw | undefined
    )?.['outcome'];
  const ask = (id: number, toolCallId: string): Raw => ({
    id,
    method: 'session/request_permission',
    params: {
      sessionId: 's1',
      toolCall: { toolCallId, name: 'run_command', args: { CommandLine: 'touch a' } },
      options: [
        { optionId: 'yes', kind: 'allow_once' },
        { optionId: 'no', kind: 'reject_once' },
      ],
    },
  });
  const tool = (toolCallId: string, name: string, args: Raw, status: string): Raw => ({
    method: 'session/update',
    params: {
      sessionId: 's1',
      update: {
        sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
        ...{ toolCallId, name, args, status },
      },
    },
  });
  const approval = { ServerName: 'task-messaging', ToolName: 'request_plan_approval' };
  const approved = (): void =>
    receive(
      tool('plan1', 'call_mcp_tool', approval, 'in_progress'),
      tool('plan1', 'call_mcp_tool', approval, 'completed'),
    );
  const finish = async (): Promise<void> => {
    const prompt = sent.findLast((m) => m['method'] === 'session/prompt');
    receive({ id: prompt?.['id'], result: { stopReason: 'cancelled' } });
    await pass();
  };
  /** 見張りのフックの答え。 */
  const decide = (conversationId: string): unknown =>
    respond(
      JSON.stringify({
        ...{ hookEventName: 'PreToolUse', conversationId, rootConversationId: 's1' },
        toolCall: { name: 'read_file', args: { Path: '/work/a' } },
      }),
      folder,
    )['decision'];

  it('見張りは、待っている間だけ、下位のエージェントの道具も断る', async () => {
    const session = await open();
    expect(decide('s1')).toBeUndefined();
    session.freeze();
    expect([decide('s1'), decide('sub')]).toEqual(['deny', 'deny']);
    session.send('承認', 'default');
    expect([decide('s1'), decide('sub')]).toEqual([undefined, undefined]);
  });

  it('ふつうの会話でも、見張りの置き場には触らせない', async () => {
    await open();
    const decideFor = (args: Raw): unknown =>
      respond(
        JSON.stringify({
          ...{ hookEventName: 'PreToolUse', conversationId: 's1' },
          toolCall: { name: 'write_file', args },
        }),
        folder,
      )['decision'];
    const hooks = join(folder, '.agents/hooks.json');
    expect(decideFor({ Path: hooks })).toBe('deny');
    expect(decideFor({ Path: `/work/../${hooks}` })).toBe('deny');
    expect(decideFor({ Edits: [{ Path: folder }] })).toBe('deny');
    expect(decideFor({ CommandLine: `echo x > ${hooks}` })).toBe('deny');
    expect(decideFor({ Path: '/work/a', Content: 'x' })).toBeUndefined();
  });

  it('待っている許可と、後から来た許可を断る', async () => {
    const session = await open();
    receive(ask(70, 't1'), ask(71, 'sub:t2'));
    expect(outcome(70)).toBeUndefined();
    session.freeze();
    receive(ask(72, 't3'));
    const rejected = { outcome: 'selected', optionId: 'no' };
    expect([outcome(70), outcome(71)]).toEqual([rejected, rejected]);
    expect(outcome(72)).toEqual({ outcome: 'cancelled' });
  });

  it('承認のツールの返事が渡ってから、応答を止める', async () => {
    const session = await open();
    session.freeze();
    expect(count('session/cancel')).toBe(0);
    approved();
    expect(events.find((event) => event.type === 'tool')).toMatchObject({ isApproval: true });
    expect(count('session/cancel')).toBe(1);
    await finish();
    await pass(STOP_WAIT_MS);
    expect(failures()).toEqual([]);
  });

  it('返事が渡ったと分からなくても、時間で止める', async () => {
    const session = await open();
    session.freeze();
    await pass(REPLY_WAIT_MS - 1);
    expect(count('session/cancel')).toBe(0);
    await pass(1);
    expect(count('session/cancel')).toBe(1);
  });

  it('見張りが動いたことを確かめられなければ、CLIごと止める', async () => {
    isGuardAlive = false;
    const session = await open();
    session.freeze();
    approved();
    expect(failures()).toEqual([expect.stringContaining(UNGUARDED)]);
    expect(stops).toBe(1);
  });

  it('応答が終わらなければ、CLIごと止める', async () => {
    const session = await open();
    session.freeze();
    approved();
    await pass(STOP_WAIT_MS);
    expect(failures()).toEqual([expect.stringContaining(STILL_WORKING)]);
    expect(stops).toBe(1);
  });

  it('CLIを止めた直後は道具を断り続け、少したってから印を消す', async () => {
    const session = await open();
    session.freeze();
    session.stop();
    await pass(SWEEP_MS - 1);
    expect(decide('s1')).toBe('deny');
    await pass(1);
    expect(existsSync(frozenFile(folder, 's1'))).toBe(false);
  });

  it('前の会話の片付けは、開き直した会話が置いた印を消さない', async () => {
    const before = await open();
    before.freeze();
    before.stop();
    const after = await open();
    after.freeze();
    await pass(SWEEP_MS);
    expect(existsSync(join(folder, 'frozen-s1'))).toBe(true);
    after.stop();
  });
});
