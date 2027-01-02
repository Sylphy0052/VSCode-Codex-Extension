import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { antigravityProvider } from '../../src/core/adapters/antigravity';
import {
  releasedFile,
  respond,
  seenFile,
  trustedFile,
} from '../../src/core/adapters/antigravityGuard';
import { toAsked } from '../../src/core/adapters/antigravityTrust';
import { reviewAll } from '../../src/core/adapters/trust';
import type { AgentEvent, AgentSession } from '../../src/core/agent';
import type { LineProcessOptions } from '../../src/core/lineProcess';
import { review } from '../../src/core/review/review';
import type { Mode } from '../../src/shared/model';
import { CHECKED, FakeCheck, FakeServers, FakeTools, temporaryDir } from './helpers';

// やり取りの形は、Antigravity CLI 1.6.6の実際の応答から取った
type Raw = Record<string, unknown>;
let sent: Raw[];
let events: AgentEvent[];
let lines: LineProcessOptions[];
let isAuto: boolean;
/** 事前に許した公開の確かめ。無ければ、確かめずに聞く。 */
let check: FakeCheck | undefined;
/** 見張りが動いて、印を置くか。 */
let isGuardAlive: boolean;
/** CLIが、会話を開いたときに選んでいる聞き方。 */
let cliMode: string;
let folder: string;
let session: AgentSession;

beforeEach(() => {
  [sent, events, lines, isAuto, isGuardAlive] = [[], [], [], false, true];
  [folder, cliMode, check] = [join(temporaryDir(), 'guard'), 'default', undefined];
});
afterEach(() => {
  session.stop();
  vi.unstubAllEnvs();
});
const settle = () => new Promise((done) => setTimeout(done, 0));
const receive = (message: Raw): void => lines.at(-1)?.onMessage(message);

async function begin(
  mode: Mode,
  tools?: FakeTools,
  message = '頼む',
  servers?: FakeServers,
): Promise<void> {
  session = antigravityProvider({
    ...{ command: () => 'agy', guard: { folder, script: '/ext/dist/hook.js' } },
    registered: () => new Set(),
    connect: (line) => {
      lines.push(line);
      const send = (message: unknown): boolean => {
        const { id, method } = message as Raw;
        sent.push(message as Raw);
        if (method === 'session/prompt' && isGuardAlive) {
          writeFileSync(seenFile(folder, 's1'), '/brain/s1');
        }
        if (id === undefined || method === undefined || method === 'session/prompt') return true;
        const result = { sessionId: 's1', modes: { currentModeId: cliMode } };
        queueMicrotask(() => line.onMessage({ id, result }));
        return true;
      };
      return { send, stop: () => undefined };
    },
  }).start({
    ...{ cwd: '/work', mode, onSession: () => undefined },
    ...(tools === undefined ? {} : { tools }),
    ...(servers === undefined ? {} : { servers }),
    review: (action, doubt) => {
      const verdict = review(action, '/work', isAuto, doubt);
      return check?.offer(action, verdict) ?? verdict;
    },
    emit: (event) => {
      if (event.type !== 'profile') events.push(event);
    },
  });
  session.send(message, mode);
  await settle();
}
const ask = (id: number, name: string, args: Raw, toolCallId = `t${id}`): void =>
  receive({
    ...{ id, method: 'session/request_permission' },
    params: {
      ...{ sessionId: 's1', toolCall: { toolCallId, name, args } },
      options: [
        { optionId: 'yes', kind: 'allow_once' },
        { optionId: 'no', kind: 'reject_once' },
      ],
    },
  });
const run = (id: number, CommandLine: string, more: Raw = {}): void =>
  ask(id, 'run_command', { CommandLine, ...more });
const chosen = (id: number): unknown => {
  const reply = sent.findLast((m) => m['id'] === id && m['method'] === undefined);
  return ((reply?.['result'] as Raw | undefined)?.['outcome'] as Raw | undefined)?.['optionId'];
};
const prompts = (): string[][] =>
  sent
    .filter((m) => m['method'] === 'session/prompt')
    .map((m) => ((m['params'] as Raw)['prompt'] as Raw[]).map((part) => String(part['text'])));
async function finish(stopReason = 'end_turn'): Promise<void> {
  const { id } = sent.findLast((m) => m['method'] === 'session/prompt') ?? {};
  receive({ id, result: { stopReason } });
  await settle();
}
const done = (toolCallId: string, name: string, args: Raw): void =>
  receive({
    method: 'session/update',
    params: {
      sessionId: 's1',
      update: { sessionUpdate: 'tool_call_update', toolCallId, name, args, status: 'completed' },
    },
  });
const guard = (name: string, args: Raw = {}): unknown =>
  respond(
    JSON.stringify({
      ...{ hookEventName: 'PreToolUse', conversationId: 'c2', rootConversationId: 's1' },
      toolCall: { name, args },
    }),
    folder,
  )['decision'];

describe('Antigravityの「確認を省く」', () => {
  it('囲いを付け、認証の環境変数を渡さずに始め、読むだけの道具も全部聞かせる', async () => {
    vi.stubEnv('GH_TOKEN', 'x');
    vi.stubEnv('GEMINI_API_KEY', 'x');
    cliMode = 'accept-edits';
    await begin('trust');
    expect(sent.find((m) => m['method'] === 'session/set_mode')?.['params']).toMatchObject({
      modeId: 'default',
    });
    expect(lines[0]?.args).toContain('--sandbox');
    expect(lines[0]?.environment).toMatchObject({ GEMINI_API_KEY: 'x', PATH: process.env['PATH'] });
    expect(lines[0]?.environment).not.toHaveProperty('GH_TOKEN');
    expect(['run_command', 'read_file', 'write_file', '知らない道具'].map((n) => guard(n))).toEqual(
      Array(4).fill('force_ask'),
    );
    expect(guard('ask_question')).toBeUndefined();
    expect(existsSync(releasedFile(folder, 's1'))).toBe(false);
  });

  it('ほかの権限との間で開き直し、見張りの制限を外す', async () => {
    vi.stubEnv('GH_TOKEN', 'x');
    await begin('trust');
    await finish();
    session.send('次', 'edit');
    await settle();
    expect(lines).toHaveLength(2);
    expect(lines[1]?.args).not.toContain('--sandbox');
    // 環境変数は、ほかの権限では隠さない
    expect(lines.map(({ environment = {} }) => 'GH_TOKEN' in environment)).toEqual([false, true]);
    expect(existsSync(releasedFile(folder, 's1'))).toBe(true);
    expect(guard('run_command')).toBeUndefined();
    await finish();
    session.send('戻す', 'trust');
    await settle();
    expect(guard('run_command')).toBe('force_ask');
    // 計画へ移ると、全部を聞かせる印は残さない
    await finish();
    session.send('計画', 'plan');
    await settle();
    expect([trustedFile, releasedFile].map((f) => existsSync(f(folder, 's1')))).toEqual([
      false,
      false,
    ]);
  });

  it('計画の制限を外した印が紛れても、全部を聞かせる', async () => {
    await begin('trust');
    writeFileSync(releasedFile(folder, 's1'), '');
    expect(guard('run_command')).toBe('force_ask');
  });

  it('決まりは、開いた会話の最初の発言にだけ添える', async () => {
    await begin('trust');
    await finish();
    session.send('次', 'trust');
    await settle();
    expect(prompts().map((parts) => parts.length)).toEqual([2, 1]);
    expect(prompts()[0]?.[0]).toContain('BypassSandbox');
    // 開き直すと、会話の中身は残っていても、決まりが要る権限に変わっている
    for (const mode of ['edit', 'trust'] as const) {
      await finish();
      session.send('次', mode);
      await settle();
    }
    expect(prompts().map((parts) => parts.length)).toEqual([2, 1, 1, 2]);
  });

  it('/コマンドには決まりを添えず、次の発言に添える', async () => {
    await begin('trust', undefined, '/compact');
    await finish();
    session.send('次', 'trust');
    await settle();
    expect(prompts().map((parts) => parts.length)).toEqual([1, 2]);
  });

  it('手元の操作は聞かずに通し、聞くべき操作は利用者に聞く', async () => {
    await begin('trust');
    run(1, 'npm test');
    run(2, 'touch a', { BypassSandbox: true });
    ask(3, 'write_file', { Path: '/work/a.ts', Content: 'x' });
    ask(20, 'manage_task', { Action: 'send_input', Input: 'y\n', TaskId: '1' });
    ask(21, 'grep_search', { SearchPath: '/work', Query: 'x' });
    ask(22, 'read_file', { Path: '/work/a.ts' });
    run(23, 'D=build; rm -rf "$D/x"', { Cwd: '/work' });
    expect([1, 2, 3, 20, 21, 22, 23].map(chosen)).toEqual(Array(7).fill('yes'));
    expect(events).toEqual([]);
    run(4, 'git push origin main');
    ask(5, 'read_file', { Path: '/work/.env' });
    ask(6, 'write_file', { Path: '/work/.husky/pre-commit', Content: 'x' });
    ask(7, 'manage_task', { Action: 'send_input', Input: 'git push', TaskId: '1' });
    ask(8, 'run_workflow', { Script: 'x' });
    run(9, 'echo x > pre-commit', { Cwd: '/work/.husky' });
    ask(10, 'grep_search', { SearchPath: homedir(), Query: 'x' });
    ask(11, 'call_mcp_tool', { ServerName: 'docs', ToolName: 'delete_page', Arguments: {} });
    ask(12, 'edit_file', { Path: '/work/a', Edits: [{ Path: '/work/.husky/a' }] });
    ask(13, 'manage_task', { Action: 'send_input', Input: 'import os', TaskId: '1' });
    const held = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
    expect(held.map(chosen)).toEqual(held.map(() => undefined));
    expect(events.map((e) => e.type)).toEqual(held.map(() => 'permission'));
    expect(events[0]).toMatchObject({ reason: 'リポジトリへ送る（git push）' });
    session.answer((events[0] as { requestId: string }).requestId, {
      ...{ kind: 'permission', allow: false },
    });
    expect(chosen(4)).toBe('no');
  });

  it('Autoモードでは通して残し、根元から消えうる物は断って、直し方を次に送る', async () => {
    await begin('trust');
    isAuto = true;
    run(1, 'git push origin main');
    expect(chosen(1)).toBe('yes');
    expect(events.at(-1)).toMatchObject({ type: 'waived', title: 'Bash: git push origin main' });
    for (let id = 2; id < 6; id += 1) {
      run(id, 'rm -rf "$NONE/x"');
      expect(chosen(id)).toBe('no');
      await finish();
    }
    // 直さずに繰り返しても、終わらなくならない
    expect(prompts()).toHaveLength(4);
    expect(prompts().at(-1)?.[0]).toContain(':?}');
    expect(events.at(-1)).toMatchObject({
      ...{ type: 'failure', fatal: false },
      message: expect.stringContaining('断った操作を直さずに') as string,
    });
    // 次の発言では、もう一度やり直せる。前の断りは持ち越さない
    session.send('次', 'trust');
    await settle();
    await finish();
    expect(prompts()).toHaveLength(5);
    session.send('次', 'trust');
    await settle();
    run(7, 'rm -rf "$NONE/x"');
    await finish();
    expect(prompts()).toHaveLength(7);
  });

  describe('事前に許した公開の確かめ', () => {
    let checking: FakeCheck;
    beforeEach(async () => {
      await begin('trust');
      check = checking = new FakeCheck();
    });

    it('通すと決まるまで待たせ、行き先を残す', async () => {
      run(1, 'git push origin main', { Cwd: '/work/sub' });
      expect(chosen(1)).toBeUndefined();
      expect(checking.asked).toMatchObject([{ at: '/work/sub' }]);
      await checking.settle(CHECKED);
      expect(chosen(1)).toBe('yes');
      expect(events).toMatchObject([{ type: 'waived', to: 'lab.example/me/appのmain' }]);
    });

    it('聞くと決まれば、その理由で聞く', async () => {
      run(1, 'git push origin main');
      await checking.settle({ how: 'ask', reason: '許した行き先ではない（main）' });
      expect(chosen(1)).toBeUndefined();
      expect(events).toMatchObject([
        { type: 'permission', reason: '許した行き先ではない（main）' },
      ]);
      const { requestId } = events.at(-1) as { requestId: string };
      session.answer(requestId, { kind: 'permission', allow: true });
      expect(chosen(1)).toBe('yes');
    });

    it('並んだ物を続けて断っても、直し方を全部、次に送る', async () => {
      run(1, 'git push origin main');
      run(2, 'gh pr merge 1');
      await checking.settle(
        { how: 'deny', reason: '分けて実行する' },
        { how: 'deny', reason: '指定を外す' },
      );
      expect([1, 2].map(chosen)).toEqual(['no', 'no']);
      await finish();
      expect(prompts().at(-1)?.[0]).toContain('分けて実行する');
      expect(prompts().at(-1)?.[0]).toContain('指定を外す');
    });

    it.each([
      ['計画の返事を待つために止めた', () => session.freeze()],
      ['利用者が止めた', () => session.interrupt()],
    ])('待つ間に%sら、後から出た答えでは通さない', async (_, stop) => {
      run(1, 'git push origin main');
      stop();
      const counts = [sent.length, events.length];
      expect(chosen(1)).not.toBe('yes');
      expect(checking.stopped).toBe(1);
      await checking.settle(CHECKED);
      // 止めた後に、通しも聞きもしない
      expect([sent.length, events.length]).toEqual(counts);
    });
  });

  it('計画の返事を待ち始めたら、書き直しを頼まない', async () => {
    await begin('trust');
    isAuto = true;
    run(1, 'rm -rf "$NONE/x"');
    session.freeze();
    await finish();
    expect(prompts()).toHaveLength(1);
  });

  it('断った後に中断すれば書き直しを頼まず、残った許可の画面は取り下げる', async () => {
    await begin('trust');
    run(1, 'git push origin main');
    const { requestId } = events.at(-1) as { requestId: string };
    isAuto = true;
    run(2, 'rm -rf "$NONE/x"');
    await finish('cancelled');
    expect(prompts()).toHaveLength(1);
    expect(events.slice(-2)).toEqual([
      { type: 'withdrawn', requestId },
      { type: 'end', interrupted: true },
    ]);
  });

  it('審査を通らずに動いた操作か、見張りが動かないときは止める', async () => {
    await begin('trust');
    run(1, 'ls');
    done('t1', 'run_command', { CommandLine: 'ls' });
    done('t8', 'update_steps', {});
    expect(events.some((e) => e.type === 'failure')).toBe(false);
    done('t9', 'run_command', { CommandLine: 'ls' });
    expect(events.at(-1)).toMatchObject({ type: 'failure', fatal: true });
    [events, isGuardAlive] = [[], false];
    await begin('trust');
    done('t1', 'update_steps', {});
    expect(events.at(-1)).toMatchObject({ type: 'failure', fatal: true });
  });

  it('道具を使わない応答でも、見張りが動かなければ止める', async () => {
    isGuardAlive = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const started = begin('trust');
      await vi.advanceTimersByTimeAsync(0);
      await started;
      await vi.advanceTimersByTimeAsync(120_000);
    } finally {
      vi.useRealTimers();
    }
    expect(events.at(-1)).toMatchObject({
      message: expect.stringContaining('見張りが動かなかった') as string,
    });
  });

  it('下位のエージェントへの文は通し、知らない会話への文は聞く', async () => {
    await begin('trust');
    run(1, 'ls');
    ask(2, 'read_file', { Path: '/work/a' }, 'c2:t1');
    ask(3, 'send_message', { Recipient: 'c2', Message: 'x' });
    ask(4, 'send_message', { Recipient: 'c9', Message: 'x' });
    expect([3, 4].map(chosen)).toEqual(['yes', undefined]);
  });

  it('別の会話への送信は聞き、Autoモードなら1回分を許して残す', async () => {
    const tools = new FakeTools();
    await begin('trust', tools);
    const args = { ServerName: tools.name, ToolName: 'send_message', Arguments: { body: 'x' } };
    ask(1, 'call_mcp_tool', args);
    expect(events.at(-1)).toMatchObject({ type: 'permission', isSpeaking: true });
    isAuto = true;
    ask(2, 'call_mcp_tool', args);
    expect(chosen(2)).toBe('yes');
    expect(events.at(-1)).toMatchObject({ type: 'waived' });
    expect(tools.permits).toEqual([{ body: 'x' }]);
  });

  it('都度起動のMCPサーバーの道具は、会話間のツールと違い、利用者の登録と同じに審査する', async () => {
    await begin('trust', new FakeTools(), '頼む', new FakeServers());
    const use = (id: number, ToolName: string): void =>
      ask(id, 'call_mcp_tool', { ServerName: 'browser', ToolName, Arguments: { body: 'x' } });
    use(1, 'send_message');
    expect(chosen(1)).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: 'permission', title: 'browser: send_message' });
    expect(events.at(-1)).not.toHaveProperty('isSpeaking');
    use(2, 'get_page');
    expect(chosen(2)).toBe('yes');
  });
});

it('審査する仕組みが渡されていなければ、聞く', () => {
  const asked = toAsked('read_file', { Path: '/work/a' }, new Set());
  expect(reviewAll({}, asked)).toEqual({ how: 'ask', reason: '' });
});

it('場所の分からない読み書きは、読み取れない道具として扱う', () => {
  for (const name of ['read_file', 'write_file']) {
    expect(toAsked(name, {}, new Set()).actions).toEqual([
      { kind: 'tool', name, isReading: false },
    ]);
  }
});
