/**
 * 許した範囲の公開かを確かめる間に、権限が変わるか止められたとき。
 *
 * 会話を通して試すと、CLIとの接続を作り直すときに待っている要求が先に消え、ここで見る守りまで届かない。
 * 部品を直接動かして、その守りだけを確かめる。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, AgentStart } from '../../src/core/agent';
import { AntigravityRequests } from '../../src/core/adapters/antigravityRequests';
import { CodexRequests } from '../../src/core/adapters/codexRequests';
import type { Raw } from '../../src/core/adapters/raw';
import { Rpc } from '../../src/core/adapters/rpc';
import type { Mode } from '../../src/shared/model';
import { CHECKED, FakeCheck } from './helpers';

const PUSH = 'git push origin main';
const REASON = 'リポジトリへ送る（git push）';

let mode: Mode;
let isStopped: boolean;
let checking: FakeCheck;
let events: AgentEvent[];
let sent: Raw[];
let start: AgentStart;
let rpc: Rpc;

beforeEach(() => {
  mode = 'trust';
  isStopped = false;
  checking = new FakeCheck();
  events = [];
  sent = [];
  start = {
    cwd: '/work',
    mode: 'trust',
    review: (action) => checking.offer(action, { how: 'ask', reason: REASON, publishing: 'only' }),
    onSession: () => undefined,
    emit: (event) => void events.push(event),
  };
  rpc = new Rpc({
    command: 'none',
    args: [],
    cwd: '/work',
    onExit: () => undefined,
    onNotification: () => undefined,
    onRequest: () => undefined,
    connect: () => ({
      send: (message: unknown) => {
        sent.push(message as Raw);
        return true;
      },
      stop: () => undefined,
    }),
  });
});

describe('Codexのフック', () => {
  let requests: CodexRequests;
  const hold = (): Promise<Raw> => {
    requests = new CodexRequests(start, {
      rpc: () => rpc,
      run: () => 1,
      mode: () => mode,
      hasRules: () => false,
      isFrozen: () => false,
      isInterrupting: () => isStopped,
      nameOf: () => undefined,
    });
    const hook = { tool_use_id: 'a', tool_name: 'Bash', tool_input: { command: PUSH } };
    return requests.onHook(hook, new AbortController().signal);
  };

  it('変わらなければ通す', async () => {
    const held = hold();
    await checking.settle(CHECKED);
    expect(await held).toEqual({});
    expect(events).toMatchObject([{ type: 'waived' }]);
  });

  it.each([
    ['権限を変えた', () => void (mode = 'default')],
    ['利用者が止めた', () => void (isStopped = true)],
  ])('%sら、確かめる前の理由で聞く', async (_, change) => {
    void hold();
    change();
    await checking.settle(CHECKED);
    expect(events).toMatchObject([{ type: 'permission', reason: REASON }]);
  });

  it('CLIを作り直すときは、確かめをやめ、後から出た答えを捨てる', async () => {
    void hold();
    requests.reset();
    expect(checking.stopped).toBe(1);
    await checking.settle(CHECKED);
    expect(events).toEqual([]);
  });
});

describe('Antigravityの要求', () => {
  let requests: AntigravityRequests;
  const ask = (): void => {
    requests = new AntigravityRequests(start, {
      rpc: () => rpc,
      run: () => 1,
      mode: () => mode,
      isRefusing: () => isStopped,
      artifacts: () => '/none',
      ref: () => 'c1',
      rewrite: () => undefined,
    });
    requests.onRequest(1, 'session/request_permission', {
      toolCall: { toolCallId: 't1', name: 'run_command', args: { CommandLine: PUSH } },
      options: [
        { optionId: 'yes', kind: 'allow_once' },
        { optionId: 'no', kind: 'reject_once' },
      ],
    });
  };

  it('変わらなければ通す', async () => {
    ask();
    await checking.settle(CHECKED);
    expect(sent).toMatchObject([{ id: 1, result: { outcome: { optionId: 'yes' } } }]);
    expect(events).toMatchObject([{ type: 'waived' }]);
  });

  it.each([
    ['権限を変えた', () => void (mode = 'default')],
    ['道具を使わせなくした', () => void (isStopped = true)],
  ])('%sら、確かめる前の理由で聞く', async (_, change) => {
    ask();
    change();
    await checking.settle(CHECKED);
    expect(sent).toEqual([]);
    expect(events).toMatchObject([{ type: 'permission', reason: REASON }]);
  });

  it('応答が終わったら、確かめをやめ、後から出た答えを捨てる', async () => {
    ask();
    requests.withdrawAll();
    expect(checking.stopped).toBe(1);
    await checking.settle(CHECKED);
    expect(sent).toEqual([]);
    expect(events).toMatchObject([{ type: 'withdrawn' }]);
  });
});
