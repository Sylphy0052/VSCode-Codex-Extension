import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { antigravityProvider } from '../../src/core/adapters/antigravity';
import { releasedFile, respond, seenFile } from '../../src/core/adapters/antigravityGuard';
import { toAction } from '../../src/core/adapters/antigravityTrust';
import type { AgentEvent, AgentSession } from '../../src/core/agent';
import type { LineProcessOptions } from '../../src/core/lineProcess';
import { review } from '../../src/core/review/review';
import type { Mode } from '../../src/shared/model';
import { FakeTools, temporaryDir } from './helpers';

// やり取りの形は、Antigravity CLI 1.6.6の実際の応答から取った
type Raw = Record<string, unknown>;
let sent: Raw[];
let events: AgentEvent[];
let lines: LineProcessOptions[];
let isAuto: boolean;
/** 見張りが動いて、印を置くか。 */
let isGuardAlive: boolean;
let folder: string;
let session: AgentSession;

beforeEach(() => {
  [sent, events, lines, isAuto, isGuardAlive] = [[], [], [], false, true];
  folder = join(temporaryDir(), 'guard');
});
afterEach(() => {
  session.stop();
  vi.unstubAllEnvs();
});
const settle = () => new Promise((done) => setTimeout(done, 0));
const receive = (message: Raw): void => lines.at(-1)?.onMessage(message);

async function begin(mode: Mode, tools?: FakeTools): Promise<void> {
  session = antigravityProvider({
    ...{ command: () => 'agy', guard: { folder, script: '/ext/dist/hook.js' } },
    connect: (line) => {
      lines.push(line);
      const send = (message: unknown): boolean => {
        const { id, method } = message as Raw;
        sent.push(message as Raw);
        if (method === 'session/prompt' && isGuardAlive) {
          writeFileSync(seenFile(folder, 's1'), '/brain/s1');
        }
        if (id === undefined || method === undefined || method === 'session/prompt') return true;
        const result = { sessionId: 's1', modes: { currentModeId: 'default' } };
        queueMicrotask(() => line.onMessage({ id, result }));
        return true;
      };
      return { send, stop: () => undefined };
    },
  }).start({
    ...{ cwd: '/work', mode, onSession: () => undefined },
    ...(tools === undefined ? {} : { tools }),
    review: (action, doubt) => review(action, '/work', isAuto, doubt),
    emit: (event) => {
      if (event.type !== 'profile') events.push(event);
    },
  });
  session.send('頼む', mode);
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
async function finish(): Promise<void> {
  const { id } = sent.findLast((m) => m['method'] === 'session/prompt') ?? {};
  receive({ id, result: { stopReason: 'end_turn' } });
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
    await begin('trust');
    expect(lines[0]?.args).toContain('--sandbox');
    expect(lines[0]?.environment).toMatchObject({ GEMINI_API_KEY: 'x', PATH: process.env['PATH'] });
    expect(lines[0]?.environment).not.toHaveProperty('GH_TOKEN');
    expect(['run_command', 'read_file', 'write_file', '知らない道具'].map((n) => guard(n))).toEqual(
      Array(4).fill('force_ask'),
    );
    expect(guard('ask_question')).toBeUndefined();
  });

  it('ほかの権限との間で開き直し、見張りの制限を外す', async () => {
    await begin('trust');
    await finish();
    session.send('次', 'edit');
    await settle();
    expect(lines).toHaveLength(2);
    expect(lines[1]?.args).not.toContain('--sandbox');
    expect(lines[1]?.environment).toBeUndefined();
    expect(existsSync(releasedFile(folder, 's1'))).toBe(true);
    expect(guard('run_command')).toBeUndefined();
    await finish();
    session.send('戻す', 'trust');
    await settle();
    expect(guard('run_command')).toBe('force_ask');
  });

  it('決まりは、開いた会話の最初の発言にだけ添える', async () => {
    await begin('trust');
    await finish();
    session.send('次', 'trust');
    await settle();
    expect(prompts().map((parts) => parts.length)).toEqual([2, 1]);
    expect(prompts()[0]?.[0]).toContain('BypassSandbox');
  });

  it('手元の操作は聞かずに通し、聞くべき操作は利用者に聞く', async () => {
    await begin('trust');
    run(1, 'npm test');
    run(2, 'touch a', { BypassSandbox: true });
    ask(3, 'write_file', { Path: '/work/a.ts', Content: 'x' });
    expect([1, 2, 3].map(chosen)).toEqual(['yes', 'yes', 'yes']);
    expect(events).toEqual([]);
    run(4, 'git push origin main');
    ask(5, 'read_file', { Path: '/work/.env' });
    ask(6, 'write_file', { Path: '/work/.husky/pre-commit', Content: 'x' });
    ask(7, 'manage_task', { Action: 'send_input', Input: 'git push', TaskId: '1' });
    ask(8, 'run_workflow', { Script: 'x' });
    expect([4, 5, 6, 7, 8].map(chosen)).toEqual(Array(5).fill(undefined));
    expect(events.map((e) => e.type)).toEqual(Array(5).fill('permission'));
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
    expect(events.at(-1)).toMatchObject({ type: 'end' });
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
    done('t1', 'run_command', { CommandLine: 'ls' });
    expect(events.at(-1)).toMatchObject({ type: 'failure', fatal: true });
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
});

it('下位のエージェントとの間の文だけを、聞かずに通す物とみなす', () => {
  const to = (Recipient: string) => toAction('send_message', { Recipient }, new Set(['s1', 'c2']));
  expect(to('c2')).toMatchObject({ kind: 'tool', isReading: true });
  expect(to('他人')).toEqual({ kind: 'speak' });
});
