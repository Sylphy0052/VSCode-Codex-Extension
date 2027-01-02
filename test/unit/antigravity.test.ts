import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { antigravityProvider } from '../../src/core/adapters/antigravity';
import { UnreadableServers } from '../../src/core/adapters/antigravityServers';
import { compactAtOf } from '../../src/core/adapters/antigravityModels';
import { hasUserInput } from '../../src/core/adapters/antigravityHistory';
import {
  askFolder,
  guardCall,
  isFork,
  releasedFile,
  respond,
  seenFile,
} from '../../src/core/adapters/antigravityGuard';
import type { AgentEvent, AgentSession } from '../../src/core/agent';
import type { LineProcessOptions } from '../../src/core/lineProcess';
import type { Mode } from '../../src/shared/model';
import { FakeServers, FakeTools, onPlatform, temporaryDir } from './helpers';
import { picture } from './imageLab';

// やり取りの形は、Antigravity CLI 1.6.4の実際の応答から取った
type Raw = Record<string, unknown>;
interface Run {
  line: LineProcessOptions;
  sent: Raw[];
  isStopped: boolean;
}
let runs: Run[];
let events: AgentEvent[];
/** CLIが返した設定。やり取りの順とは別に見る。 */
let profiles: AgentEvent[];
let folder: string;
/** 見張りの入口。 */
let script: string;
let brain: string;
let currentMode: string;
/** 見張りが動いて、印を置くか。 */
let isGuardAlive: boolean;
/** 会話に渡す、会話間のツール。 */
let tools: FakeTools | undefined;
let servers: FakeServers | undefined;
/** 利用者がCLIに登録したMCPサーバーの名前。 */
let registered: (cwd: string) => ReadonlySet<string>;
/** 作り直すために止める、前のプロセス。 */
let left: { pid: number; isStopped: boolean }[];

beforeEach(() => {
  [runs, events, profiles, folder] = [[], [], [], join(temporaryDir(), "it's a guard")];
  script = '/ext/dist/hook.js';
  [tools, servers, left] = [undefined, undefined, []];
  registered = () => new Set();
  [currentMode, isGuardAlive, brain] = ['default', true, temporaryDir()];
  mkdirSync(join(brain, 's1'));
});
afterEach(() => void vi.useRealTimers());

const run = (): Run => {
  const last = runs.at(-1);
  if (last === undefined) throw new Error('起動していない');
  return last;
};
const settle = () => new Promise((done) => setTimeout(done, 0));
const calls = (method: string): Raw[] => run().sent.filter((m) => m['method'] === method);
const paramsOf = (message: Raw | undefined): Raw => (message?.['params'] ?? {}) as Raw;

function open(mode: Mode, resume?: string, willHandOff?: boolean): AgentSession {
  return antigravityProvider({
    command: () => 'agy',
    guard: { folder, script },
    brain,
    registered: (cwd) => registered(cwd),
    connect: (line) => {
      const it: Run = { line, sent: [], isStopped: false };
      runs.push(it);
      const send = (message: unknown): boolean => {
        const { id, method } = message as Raw;
        it.sent.push(message as Raw);
        if (method === 'session/prompt' && isGuardAlive && existsSync(folder)) {
          writeFileSync(seenFile(folder, 's1'), join(brain, 's1'));
        }
        // 発言への応えは、作業の終わりに届く
        if (id === undefined || method === undefined || method === 'session/prompt') return true;
        const result = { sessionId: 's1', modes: { currentModeId: currentMode } };
        queueMicrotask(() => line.onMessage({ id, result }));
        return true;
      };
      return { send, stop: () => void (it.isStopped = true), pid: 100 + runs.length };
    },
  }).start({
    cwd: '/work',
    mode,
    ...(tools === undefined ? {} : { tools }),
    ...(servers === undefined ? {} : { servers }),
    ...(resume === undefined ? {} : { resume }),
    ...(willHandOff === undefined ? {} : { willHandOff }),
    onSession: () => undefined,
    onLeave: (pid) => void left.push({ pid, isStopped: run().isStopped }),
    emit: (event) => void (event.type === 'profile' ? profiles : events).push(event),
  });
}
async function begin(mode: Mode): Promise<AgentSession> {
  const session = open(mode);
  session.send('直して', mode);
  await settle();
  return session;
}
const receive = (...messages: Raw[]): void => messages.forEach((m) => run().line.onMessage(m));
const update = (sessionUpdate: string, more: Raw): Raw => ({
  method: 'session/update',
  params: { sessionId: 's1', update: { sessionUpdate, ...more } },
});
const tool = (id: string, name: string, args: Raw, status = 'in_progress'): Raw =>
  update(status === 'in_progress' ? 'tool_call' : 'tool_call_update', {
    toolCallId: id,
    name,
    args,
    status,
  });
const say = (text: string): Raw =>
  update('agent_message_chunk', { messageId: 'step-1', content: { type: 'text', text } });
async function finish(stopReason = 'end_turn'): Promise<void> {
  receive({ id: calls('session/prompt').at(-1)?.['id'], result: { stopReason } });
  await settle();
}
const ask = (id: number | string, toolCallId: string, name: string, args: Raw): Raw => ({
  id,
  method: 'session/request_permission',
  params: {
    sessionId: 's1',
    toolCall: { toolCallId, name, args },
    options: [
      { optionId: 'yes', kind: 'allow_once' },
      { optionId: 'no', kind: 'reject_once' },
    ],
  },
});
const answerTo = (id: number | string): Raw | undefined =>
  run().sent.findLast((m) => m['id'] === id && m['method'] === undefined);
const asked = (): string => {
  const last = events.at(-1);
  return last !== undefined && 'requestId' in last ? last.requestId : '';
};
const types = (): string[] => events.map((e) => e.type);

/** 計画のファイルを書いて、発言を終える。 */
async function writePlan(markdown: string): Promise<void> {
  const path = join(brain, 's1', 'implementation_plan.md');
  writeFileSync(path, markdown);
  receive(tool('p', 'write_file', { Path: path, Content: markdown }, 'completed'));
  await finish();
}

/** 1.6.7の応えに付く、使った量。 */
const USAGE = {
  ...{ inputTokens: 10, cachedReadTokens: 20, cachedWriteTokens: 3 },
  ...{ outputTokens: 7, thoughtTokens: 5, totalTokens: 37 },
};
const SPENT = { model: '', input: 10, cacheRead: 20, cacheWrite: 3, output: 7 };

describe('Antigravityの裏の作業', () => {
  it('拡張機能が引き継ぐ会話だけ、利用者のフックにそう知らせる', () => {
    vi.stubEnv('AGENT_EXTENSION_AUTO_HANDOFF', '1');
    onTestFinished(() => void vi.unstubAllEnvs());
    const told = (mode: Mode, willHandOff?: boolean): unknown => {
      open(mode, undefined, willHandOff).send('直して', mode);
      return run().line.environment?.['AGENT_EXTENSION_AUTO_HANDOFF'];
    };
    for (const mode of ['default', 'trust'] as const) {
      expect([told(mode, true), told(mode)]).toEqual(['1', undefined]);
    }
  });

  it('Windows以外で引き継げる。量は応答の途中に届く', () => {
    const make = () => antigravityProvider({ command: () => 'agy', guard: { folder, script } });
    expect(make()).toMatchObject({ hasUsageBeforeEnd: true, canHandOff: true });
    onPlatform('win32');
    expect(make().canHandOff).toBe(false);
  });

  it('応答が終わった後も終わっていない道具を数え、中断すると0に戻す', async () => {
    const session = await begin('default');
    receive(tool('t1', 'run_command', {}), tool('t1', 'run_command', {}, 'completed'));
    receive(tool('t2', 'run_command', {}));
    await finish();
    expect(session.backgroundCount()).toBe(1);
    receive(tool('t2', 'run_command', {}, 'completed'));
    expect(session.backgroundCount()).toBe(0);
    session.send('次', 'default');
    await settle();
    receive(tool('t3', 'run_command', {}));
    await finish('cancelled');
    expect(session.backgroundCount()).toBe(0);
  });

  it.each(['invoke_subagent', 'schedule_task'])(
    '%sの後は、終わりが届かないので、応答がふつうに終わるまで、分からないと答える',
    async (name) => {
      const session = await begin('default');
      const use = (): void => receive(tool('t1', name, {}), tool('t1', name, {}, 'completed'));
      use();
      expect(session.backgroundCount()).toBeUndefined();
      await finish();
      expect(session.backgroundCount()).toBe(0);
      session.send('次', 'default');
      await settle();
      use();
      await finish('cancelled');
      expect(session.backgroundCount()).toBeUndefined();
      session.send('次', 'default');
      await settle();
      await finish('max_tokens');
      expect(session.backgroundCount()).toBeUndefined();
      session.send('次', 'default');
      await settle();
      await finish();
      // 応答を閉じた後に遅れて届いても、分からないへは戻さない
      receive(tool('t1', name, {}, 'completed'));
      expect(session.backgroundCount()).toBe(0);
      // 開き直すと、前のCLIの作業は残っていない
      session.send('計画して', 'plan');
      expect(session.backgroundCount()).toBe(0);
    },
  );
});

describe('Antigravityの会話の引き継ぎに要る物', () => {
  it('応答の後に残った物の中身を返す', async () => {
    const session = await begin('default');
    receive(tool('t1', 'run_command', { CommandLine: 'npm run dev', IsDaemon: true }));
    receive(tool('t1', 'run_command', {}));
    receive(tool('t2', 'schedule', { CronExpression: '0 * * * *', Prompt: '確認' }));
    receive(tool('t3', 'watch_files', {}));
    await finish();
    expect(session.backgroundCount()).toBe(3);
    expect(session.background?.()).toEqual([
      { id: 't1', kind: 'run_command', name: 'npm run dev' },
      { id: 't2', kind: 'schedule', name: 'schedule: 確認' },
      { id: 't3', kind: 'watch_files', name: 'watch_files' },
    ]);
  });

  it('作り直すときだけ、止める前に、前のプロセスの番号を知らせる', async () => {
    const session = await begin('default');
    expect(session.pid).toBe(101);
    session.send('次', 'edit');
    expect(left).toEqual([]);
    session.send('計画して', 'plan');
    expect(left).toEqual([{ pid: 101, isStopped: false }]);
    expect(session.pid).toBe(102);
  });

  it.each([
    ['gemini-4-neon', 1_048_576, '', 512_000],
    ['claude-opus-5-5', 1_048_576, '', 838_860],
    ['claude-opus-5-5', undefined, '', 840_000],
    ['知らないモデル', 200_000, '', 160_000],
    ['gemini-4-neon', 1_048_576, '700000', 700_000],
    ['gemini-4-neon', 1_048_576, '0.5M', 500_000],
    ['gemini-4-neon', 1_048_576, '800k', 800_000],
    ['gemini-4-neon', 1_000_000, '80%', 800_000],
    ['gemini-4-neon', 200_000, '700000', 200_000],
    // 読めない値と、窓が分からない割合は、既定の量とみなす
    ['gemini-4-neon', 1_048_576, '0', 512_000],
    ['gemini-4-neon', 1_048_576, '多め', 512_000],
    ['gemini-4-neon', undefined, '80%', 512_000],
  ])('%sの窓が%s、環境変数が「%s」なら、要約の始まる量は%s', (model, max, written, expected) => {
    expect(compactAtOf(model, max, written)).toBe(expected);
  });
});

describe('Antigravityの見張り', () => {
  const artifacts = '/home/u/brain/s1';

  it.each([
    ['read_file', { Path: '/work/a' }, undefined],
    ['run_command', { CommandLine: 'ls -la', WaitMsBeforeAsync: 500 }, undefined],
    ['run_command', { CommandLine: 'touch a' }, 'force_ask'],
    ['run_command', { CommandLine: 'ls', Env: { X: '1' } }, 'force_ask'],
    ['write_file', { Path: `${artifacts}/implementation_plan.md` }, undefined],
    ['write_file', { Path: '/work/implementation_plan.md' }, 'deny'],
    ['write_file', { Path: `${artifacts}/../../x` }, 'deny'],
    ['write_file', {}, 'deny'],
    ['edit_file', { Path: `${artifacts}/a.md`, TargetFile: '/work/a' }, 'deny'],
    ['edit_file', { Path: `${artifacts}/a.md`, Target: 'x', Replacement: 'y' }, undefined],
    [
      'edit_file',
      { Path: `${artifacts}/a.md`, Edits: [{ Target: 'x', Replacement: '' }] },
      undefined,
    ],
    ['edit_file', { Path: `${artifacts}/a.md`, Edits: [{ Path: '/work/a' }] }, 'deny'],
    ['move_file', { Path: `${artifacts}/a.md`, NewName: '/work/a' }, 'deny'],
    ['move_file', { SourcePath: `${artifacts}/a`, Destination: '/work/a' }, 'deny'],
    ['edit_file', { TargetFile: '/work/a' }, 'deny'],
    ['invoke_subagent', { Prompt: 'x' }, 'deny'],
    ['call_mcp_tool', { ServerName: 'a', ToolName: 'read' }, 'force_ask'],
    ['new_tool', {}, 'force_ask'],
  ])('%s %j → %s', (name, args, expected) => {
    expect(guardCall(name, args, artifacts)).toBe(expected);
  });

  const input = (more: Raw): string =>
    JSON.stringify({ conversationId: 'sub', rootConversationId: 's1', ...more });
  const write = { hookEventName: 'PreToolUse', toolCall: { name: 'write_file', args: {} } };

  it('下位のエージェントも親の会話に従い、計画の制限を外した会話では何もしない', () => {
    const dir = temporaryDir();
    expect(respond(input(write), dir)).toMatchObject({ decision: 'deny' });
    writeFileSync(releasedFile(dir, 'other'), '');
    expect(respond(input(write), dir)).toMatchObject({ decision: 'deny' });
    writeFileSync(releasedFile(dir, 's1'), '');
    expect(respond(input(write), dir)).toEqual({});
  });

  it('モデルを呼ぶ前に、動いている印を置く', () => {
    const dir = temporaryDir();
    const start = { hookEventName: 'PreInvocation', artifactDirectoryPath: '/brain/s1' };
    expect(respond(input(start), dir)).toEqual({});
    expect(existsSync(seenFile(dir, 's1')), '下位のエージェントの置き場を使っている').toBe(false);
    expect(respond(input({ ...start, conversationId: 's1' }), dir)).toEqual({});
    expect(readFileSync(seenFile(dir, 's1'), 'utf8')).toBe('/brain/s1');
  });

  it('読めない入力を受けた入口は、通さずに断る', async () => {
    const { build } = await import('esbuild');
    const outfile = join(temporaryDir(), 'hook.cjs');
    await build({
      entryPoints: ['src/core/adapters/antigravityHook.ts'],
      outfile,
      bundle: true,
      platform: 'node',
      logLevel: 'error',
    });
    // CLIと同じく、設定に書いたコマンドをシェルから起動する
    script = outfile;
    await begin('plan');
    const { 'agent-sessions-plan': hooks } = JSON.parse(
      readFileSync(join(folder, '.agents', 'hooks.json'), 'utf8'),
    ) as Record<string, { PreToolUse: { hooks: { command: string }[] }[] }>;
    const command = hooks?.PreToolUse[0]?.hooks[0]?.command ?? '';
    const reply = (stdin: string): unknown =>
      JSON.parse(spawnSync('sh', ['-c', command], { input: stdin }).stdout.toString());
    expect(reply('壊れた入力')).toMatchObject({ decision: 'deny' });
    expect(reply(input(write))).toMatchObject({ decision: 'deny' });
    writeFileSync(releasedFile(folder, 's1'), '');
    expect(reply(input(write))).toEqual({});
  });
});

describe('Antigravityの計画', () => {
  it('見張りを付け、計画のモードで始める', async () => {
    await begin('plan');
    expect(run().line.args).toEqual(['acp', '--add-dir', folder]);
    const hooks = readFileSync(join(folder, '.agents', 'hooks.json'), 'utf8');
    expect(hooks).toContain('/ext/dist/hook.js');
    expect(hooks).toContain('PreToolUse');
    expect(paramsOf(calls('session/set_mode')[0])).toMatchObject({ modeId: 'plan' });
    const { prompt } = paramsOf(calls('session/prompt')[0]) as { prompt: { text: string }[] };
    expect(prompt).toHaveLength(2);
    expect(prompt[0]?.text).toContain('implementation_plan.md');
    expect(prompt[1]?.text).toBe('直して');
  });

  it('書いた計画を、発言の終わりに1回だけ出す。途中の書き込みは経過に出さない', async () => {
    await begin('plan');
    await writePlan('# 直す');
    expect(events).toMatchObject([
      { type: 'plan', markdown: '# 直す' },
      { type: 'end', interrupted: false },
    ]);
  });

  it('承認すると、同じ会話を見張りの制限なしで開き直して続ける', async () => {
    const session = await begin('plan');
    await writePlan('# 直す');
    const [planning] = runs;
    const plan = events.find((e) => e.type === 'plan');
    const answer = {
      kind: 'plan',
      approve: true,
      comment: '',
      text: '進めて',
      mode: 'default',
    } as const;
    expect(session.answer(plan?.requestId ?? '', answer)).toBe(false);
    session.send('進めて', 'default');
    await settle();
    expect(planning?.isStopped).toBe(true);
    expect(run().line.args).toEqual(['acp', '--add-dir', folder]);
    expect(paramsOf(calls('session/load')[0])).toMatchObject({ sessionId: 's1' });
    // CLIは会話の作業場所を覚えているので、見張りはまだ呼ばれる
    expect(existsSync(releasedFile(folder, 's1'))).toBe(true);
    const { prompt } = paramsOf(calls('session/prompt')[0]) as { prompt: { text: string }[] };
    expect(prompt.map((p) => p.text)).toEqual(['進めて']);

    await finish();
    session.send('次を計画して', 'plan');
    await settle();
    expect(existsSync(releasedFile(folder, 's1'))).toBe(false);
  });

  it('見張りが動いていなければ、最初の道具で止める', async () => {
    isGuardAlive = false;
    await begin('plan');
    receive(tool('r', 'read_file', { Path: '/work/a' }));
    expect(run().isStopped).toBe(true);
    expect(events).toMatchObject([
      {
        type: 'failure',
        message: expect.stringMatching(/見張り.*ほかのCLIを選んで計画を出す/),
        fatal: true,
      },
    ]);
  });

  it('道具を使わなくても、見張りの印が無いまま時間が過ぎれば止める', async () => {
    isGuardAlive = false;
    const session = open('plan');
    vi.useFakeTimers();
    session.send('直して', 'plan');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(run().isStopped).toBe(true);
    expect(types()).toEqual(['failure']);
  });

  it('聞かれずに動いた変更があれば止める。許可した物は続ける', async () => {
    const session = await begin('plan');
    const command = { CommandLine: 'touch a' };
    receive(tool('c1', 'run_command', command), ask(1, 'c1', 'run_command', command));
    expect(events.at(-1)).toMatchObject({
      reason: '計画を承認する前の操作',
      reasonType: 'hook',
    });
    session.answer(asked(), { kind: 'permission', allow: true });
    receive(tool('c1', 'run_command', command, 'completed'));
    expect(types()).not.toContain('failure');
    receive(tool('c2', 'run_command', command, 'completed'));
    expect(run().isStopped).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'failure', fatal: true });
  });

  it('ファイルを変える道具は、変えるファイルと変更の中身を知らせる', async () => {
    await begin('default');
    const args = { Path: '/work/a', Content: 'x' };
    receive(tool('w', 'write_file', args));
    expect(events.at(-1)).toMatchObject({ type: 'tool', paths: ['/work/a'] });
    receive(ask(9, 'w', 'write_file', args));
    const edits = [{ path: '/work/a', change: { kind: 'write', content: 'x' } }];
    expect(events.at(-1)).toMatchObject({ type: 'permission', edits });
  });

  it('置き換えは、並べて届いても1か所だけ直に届いても読み、知らない形は変更なしに見せない', async () => {
    await begin('default');
    const changeOf = (args: object): unknown => {
      receive(ask(9, 'w', 'edit_file', { Path: '/work/a', ...args }));
      return (events.at(-1) as { edits: { change: unknown }[] }).edits[0]?.change;
    };
    const [one, two] = [
      { Target: 'hello', Replacement: 'five' },
      { Target: 'a', Replacement: '' },
    ];
    const parts = [
      { from: 'hello', to: 'five' },
      { from: 'a', to: '' },
    ];
    expect(changeOf(one)).toEqual({ kind: 'replace', parts: parts.slice(0, 1) });
    expect(changeOf({ Edits: [one, two] })).toEqual({ kind: 'replace', parts });
    expect(changeOf({ NewShape: 'x' })).toMatchObject({ kind: 'unknown' });
    expect(changeOf({ Edits: [one, { NewShape: 'x' }] })).toMatchObject({ kind: 'unknown' });
  });

  it('計画の置き場の外に書いた同じ名前のファイルは、計画として扱わない', async () => {
    const outside = join(temporaryDir(), 'implementation_plan.md');
    writeFileSync(outside, '# 古い計画');
    await begin('plan');
    receive(
      tool('w', 'write_file', { Path: outside }),
      tool('w', 'write_file', { Path: outside }, 'failed'),
    );
    await finish();
    expect(types()).not.toContain('plan');
    expect(calls('session/prompt')).toHaveLength(2);
    receive(tool('w2', 'write_file', { Path: outside }, 'completed'));
    expect(events.at(-1)).toMatchObject({ type: 'failure', fatal: true });
  });

  it('計画中の質問に答えた直後の、前の道具の知らせでは止めない', async () => {
    const session = await begin('plan');
    const args = { questions: [{ question: '色は?', options: ['赤'] }] };
    receive(tool('q', 'ask_question', args));
    await finish();
    isGuardAlive = false; // 印は、発言より遅れて置かれる
    session.answer(asked(), { kind: 'question', answers: { '0': ['赤'] } });
    receive(tool('q', 'ask_question', args, 'completed'));
    expect(types()).toEqual(['question']);
    expect(run().isStopped).toBe(false);
  });

  it('前の版の書き込みの知らせが遅れて届いても、同じ計画を新しい版にしない', async () => {
    const session = await begin('plan');
    await writePlan('# 直す');
    session.send('リスクも書いて', 'plan');
    await settle();
    const path = join(brain, 's1', 'implementation_plan.md');
    receive(tool('p', 'write_file', { Path: path }, 'completed'));
    await finish();
    expect(types()).toEqual(['plan', 'end', 'end']);
  });

  it('読み取りの失敗だけなら、計画を促さない', async () => {
    await begin('plan');
    receive(tool('r', 'read_file', { Path: '/work/none' }, 'failed'));
    await finish();
    expect(calls('session/prompt')).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: 'end', interrupted: false });
  });

  it('計画の後は、選んでいた権限に戻す', async () => {
    const session = await begin('plan');
    await finish();
    session.send('次', 'edit');
    await settle();
    expect(paramsOf(calls('session/set_mode')[0])).toMatchObject({ modeId: 'accept-edits' });
  });

  it('計画中でも、見張りが聞かせた物でなければ、理由を付けない', async () => {
    await begin('plan');
    const args = { Path: '/work/a' };
    receive(tool('r', 'read_file', args), ask(1, 'r', 'read_file', args));
    expect(events.at(-1)).toMatchObject({ type: 'permission', title: 'Read: a' });
    expect(events.at(-1)).not.toHaveProperty('reason');
  });

  it('断られて計画を出さずに終わったら、1回だけ促す', async () => {
    await begin('plan');
    receive(tool('w', 'write_file', { Path: '/work/a' }, 'failed'));
    await finish();
    expect(calls('session/prompt')).toHaveLength(2);
    expect(types()).not.toContain('end');
    receive(tool('w2', 'write_file', { Path: '/work/a' }, 'failed'));
    await finish();
    expect(calls('session/prompt')).toHaveLength(2);
    expect(events.at(-1)).toEqual({ type: 'end', interrupted: false });
  });
});

describe('Antigravityの応答', () => {
  it('文と道具の経過を出す。会話を開く間に流れる過去のやり取りは出さない', async () => {
    const session = open('default', 's1');
    receive(say('昔の文'));
    session.send('直して', 'default');
    await settle();
    receive(
      say('見'),
      say('ます'),
      tool('r', 'read_file', { Path: '/work/a.txt' }),
      tool('c', 'run_command', { CommandLine: 'npm test\n--x', Cwd: '/other' }),
      tool('r', 'read_file', { Path: '/work/a.txt' }, 'failed'),
    );
    await finish();
    expect(events).toMatchObject([
      { type: 'text', text: '見', part: 'delta' },
      { type: 'text', text: 'ます', part: 'delta' },
      { type: 'tool', title: 'Read: a.txt', status: 'running' },
      { type: 'tool', title: 'Bash: npm test', detail: expect.stringContaining('/other') },
      { type: 'tool', id: 'r', status: 'failed' },
      { type: 'end', interrupted: false },
    ]);
    expect(run().line.args).toEqual(['acp', '--add-dir', folder]);
    expect(calls('session/set_mode')).toHaveLength(0);
  });

  it.each([
    [true, 'yes'],
    [false, 'no'],
  ])('許可=%s は1回だけ届く。番号が0の要求にも応える', async (allow, optionId) => {
    const session = await begin('default');
    receive(ask(0, 'm', 'call_mcp_tool', { ServerName: 'mail', ToolName: 'send' }));
    expect(events.at(-1)).toMatchObject({ type: 'permission', title: 'mail: send' });
    expect(events.at(-1)).not.toHaveProperty('reason');
    const id = asked();
    expect(session.answer(id, { kind: 'permission', allow })).toBe(true);
    expect(answerTo(0)).toMatchObject({ result: { outcome: { outcome: 'selected', optionId } } });
    expect(session.answer(id, { kind: 'permission', allow })).toBe(false);
  });

  it('質問は発言の終わりに出し、答えを次の発言として送る。同じ質問を2回出さない', async () => {
    const session = await begin('default');
    const args = { questions: [{ question: '色は?', options: ['赤', '青'] }] };
    receive(tool('q', 'ask_question', args), say('色は? 赤か青'));
    await finish();
    expect(events).toMatchObject([
      { type: 'question', questions: [{ text: '色は?', options: [{ label: '赤' }, {}] }] },
    ]);
    expect(session.answer(asked(), { kind: 'question', answers: { '0': ['青'] } })).toBe(true);
    const { prompt } = paramsOf(calls('session/prompt').at(-1)) as { prompt: { text: string }[] };
    expect(prompt[0]?.text).toBe('質問への答え:\n- 色は? → 青');
    receive(tool('q', 'ask_question', args, 'completed'), say('青'));
    await finish();
    expect(types()).toEqual(['question', 'text', 'end']);
  });

  it('中断すると、待っている許可を取り消し、CLIへ中断を頼む', async () => {
    const session = await begin('default');
    receive(ask(3, 'c', 'run_command', { CommandLine: 'sleep 9' }));
    session.interrupt();
    expect(answerTo(3)).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } });
    expect(calls('session/cancel')).toHaveLength(1);
    await finish('cancelled');
    expect(events.at(-1)).toEqual({ type: 'end', interrupted: true });
  });

  it('質問の道具が届いた後、作業が終わる前の中断も、CLIへ頼む', async () => {
    const session = await begin('default');
    receive(tool('q', 'ask_question', { questions: [{ question: '色は?', options: [] }] }));
    session.interrupt();
    expect(calls('session/cancel')).toHaveLength(1);
    expect(events).toEqual([]);
    await finish('cancelled');
    expect(events).toEqual([{ type: 'end', interrupted: true }]);
  });

  it('質問の後に失敗したら、次の発言に前の質問を残さない', async () => {
    const session = await begin('default');
    receive(tool('q', 'ask_question', { questions: [{ question: '色は?', options: [] }] }));
    receive({ id: calls('session/prompt')[0]?.['id'], error: { code: 1, message: '枠が無い' } });
    await settle();
    session.send('続けて', 'default');
    await settle();
    receive(say('はい'));
    await finish();
    expect(types()).toEqual(['failure', 'text', 'end']);
  });

  it('質問の道具が失敗したら、質問を出さずに続きの文を出す', async () => {
    await begin('default');
    const args = { questions: [{ question: '色は?', options: [] }] };
    receive(
      tool('q', 'ask_question', args),
      tool('q', 'ask_question', args, 'failed'),
      say('はい'),
    );
    await finish();
    expect(types()).toEqual(['text', 'end']);
  });

  it('途中で終わった理由と、コマンドの失敗を見せる', async () => {
    await begin('default');
    const failed = tool('c', 'run_command', { CommandLine: 'npm test' }, 'completed');
    const { update: body } = paramsOf(failed) as { update: Raw };
    body['rawOutput'] = { output: '失敗', exit_code: 1 };
    receive(failed);
    expect(events.at(-1)).toMatchObject({ type: 'tool', status: 'failed' });
    await finish('max_tokens');
    expect(events.at(-1)).toMatchObject({
      type: 'failure',
      message: expect.stringContaining('上限'),
      fatal: false,
    });
  });

  it('質問の答えを待つ間と、会話を開いている間にも中断できる', async () => {
    const session = await begin('default');
    receive(tool('q', 'ask_question', { questions: [{ question: '色は?', options: [] }] }));
    await finish();
    session.interrupt();
    expect(events.at(-1)).toEqual({ type: 'end', interrupted: true });

    session.send('次', 'plan');
    expect(session.hasUnread?.()).toBe(true);
    session.interrupt();
    await settle();
    expect(session.hasUnread?.()).toBe(false);
    expect(calls('session/prompt')).toHaveLength(0);
    expect(events.slice(-2)).toEqual([{ type: 'unread' }, { type: 'end', interrupted: true }]);
  });

  it('発言を断られたら失敗と出し、CLIが止まったら続けられない失敗と出す', async () => {
    await begin('default');
    const id = calls('session/prompt')[0]?.['id'];
    receive({ id, error: { code: 1, message: '枠が無い' } });
    await settle();
    expect(events.at(-1)).toMatchObject({ message: 'Antigravity: 枠が無い', fatal: false });
    run().line.onExit({ reason: '止まった', code: 1 });
    expect(events.at(-1)).toEqual({ type: 'failure', message: '止まった', fatal: true });
  });
});

it('記録から、送った文が残っているかを確かめる', () => {
  const line = (type: string, content: string): string => JSON.stringify({ type, content });
  expect(hasUserInput(`${line('USER_INPUT', '承認 (印1)')}\n{"壊れ`, '(印1)')).toBe(true);
  expect(hasUserInput(line('PLANNER_RESPONSE', '(印1)'), '(印1)')).toBe(false);
});

describe('Antigravityが付けた題', () => {
  const named = (title: string): Raw => update('session_info_update', { title });

  it('応答の途中に届いた題を使い、別の会話を作らない', async () => {
    const session = await begin('default');
    receive(named('Create an index'));
    await finish();
    expect(await session.title?.('依頼')).toBe('Create an index');
    expect(calls('session/new')).toHaveLength(1);
    expect(calls('session/prompt')).toHaveLength(1);
  });

  it('応答の後に届く題を待つ', async () => {
    const session = await begin('default');
    await finish();
    const title = session.title?.('依頼');
    receive(named('Late title'));
    expect(await title).toBe('Late title');
  });

  it('届かなければ、待つのをやめる', async () => {
    const session = await begin('default');
    await finish();
    vi.useFakeTimers();
    const title = session.title?.('依頼');
    vi.advanceTimersByTime(15_000);
    expect(await title).toBeUndefined();
  });
});

it('Antigravityに指定し直した後の権限を知らせる', async () => {
  await begin('default');
  await begin('plan');
  expect(calls('session/set_mode')).toHaveLength(1);
  expect(profiles).toEqual([
    { type: 'profile', permission: 'default' },
    { type: 'profile', permission: 'plan' },
  ]);
});

describe('Antigravityの応答中の追加の指示', () => {
  const answerPrompt = async (at: number, more: Raw): Promise<void> => {
    receive({ id: calls('session/prompt').at(at)?.['id'], ...more });
    await settle();
  };
  const sayIn = (messageId: string, text: string): Raw =>
    update('agent_message_chunk', { messageId, content: { type: 'text', text } });
  const ended = { result: { stopReason: 'end_turn' } };

  it('前の発言が終わったと返っても続いていることにし、後の発言の終わりを終わりとする', async () => {
    const session = await begin('default');
    receive(sayIn('step-1', '始め'));
    expect(session.tell('t1', '急ぎ')).toBe(true);
    await answerPrompt(0, ended);
    receive(sayIn('step-1', '続き'));
    expect(types()).toEqual(['text', 'text']);
    receive(sayIn('step-3', '書き直し'));
    expect(events.at(-2)).toEqual({ type: 'told', id: 't1', isRead: true });
    await answerPrompt(1, ended);
    expect(events.at(-1)).toEqual({ type: 'end', interrupted: false });
    expect(types().filter((type) => type === 'end')).toHaveLength(1);
  });

  it('CLIが受け取らなければ読まれなかったと知らせ、前の発言の終わりを待つ', async () => {
    const session = await begin('default');
    session.tell('t1', '急ぎ');
    await answerPrompt(1, { error: { code: -32603, message: 'waiting for a permission' } });
    expect(events).toEqual([{ type: 'told', id: 't1', isRead: false }]);
    await answerPrompt(0, ended);
    expect(events.at(-1)).toEqual({ type: 'end', interrupted: false });
  });

  it('許可を待っている間と、応答が終わった後は受け取らない', async () => {
    const session = await begin('default');
    receive(ask(7, 'c', 'run_command', { CommandLine: 'ls' }));
    expect(session.tell('t1', '急ぎ')).toBe(false);
    session.answer(asked(), { kind: 'permission', allow: true });
    await finish();
    expect(session.tell('t2', '急ぎ')).toBe(false);
    expect(calls('session/prompt')).toHaveLength(1);
  });

  it('読んだと分からないまま中断したら、届いたとは知らせない', async () => {
    const session = await begin('default');
    session.tell('t1', '急ぎ');
    await answerPrompt(0, ended);
    session.interrupt();
    await answerPrompt(1, { result: { stopReason: 'cancelled' } });
    expect(events).toEqual([{ type: 'end', interrupted: true }]);
  });
});

describe('Antigravityの画像と`/`コマンド', () => {
  const image = (): { path: string; type: string } => {
    const path = join(temporaryDir(), 'a.png');
    writeFileSync(path, 'PNG');
    return { path, type: 'image/png' };
  };
  const part = {
    type: 'image',
    mimeType: 'image/png',
    data: Buffer.from('PNG').toString('base64'),
  };
  const prompt = (): unknown => paramsOf(calls('session/prompt').at(-1))['prompt'];
  const say = async (text: string, images: { path: string; type: string }[] = []) => {
    const session = open('default');
    session.send(text, 'default', undefined, images);
    await settle();
    return session;
  };

  it('始めの発言にも、応答の途中へ伝える物にも、画像を付ける', async () => {
    const session = await say('見て', [image()]);
    expect(prompt()).toEqual([part, { type: 'text', text: '見て' }]);
    session.tell('t1', 'これも', [image()]);
    expect(prompt()).toEqual([part, { type: 'text', text: 'これも' }]);
  });

  it('CLIが何も言わないので、`/compact`が終わったら、要約したと経過に出す', async () => {
    const session = await say('/compact');
    await finish();
    expect(events).toMatchObject([
      { type: 'tool', title: '会話を要約して縮めた', status: 'done' },
      { type: 'end', interrupted: false },
    ]);
    // 次の応答では出さない
    session.send('続けて', 'default');
    await settle();
    await finish();
    expect(types()).toEqual(['tool', 'end', 'end']);
  });

  it('要約を途中で止めたら、要約したとは出さない', async () => {
    const session = await say('/compact');
    session.interrupt();
    await finish('cancelled');
    expect(types()).toEqual(['end']);
  });
});

describe('Antigravityの残量と下位のエージェント', () => {
  it('残量を返す。会話を開いた直後に届く0は、使った量ではないので捨てる', async () => {
    await begin('default');
    receive(update('usage_update', { used: 0, size: 100 }));
    receive(update('usage_update', { used: 40, size: 100 }), update('usage_update', { used: 50 }));
    expect(events.filter((e) => e.type === 'context')).toEqual([
      { type: 'context', used: 40, compactAt: 80, max: 100 },
      { type: 'context', used: 50, compactAt: 512_000 },
    ]);
  });

  it('エージェントからの許可の要求は、親の会話からの物と分ける', async () => {
    await begin('default');
    receive(ask(7, 'child:t1', 'run_command', { CommandLine: 'ls' }));
    expect(events.at(-1)).toMatchObject({ type: 'permission', agent: '名前は不明' });
    receive(ask(8, 't2', 'run_command', { CommandLine: 'ls' }));
    expect(events.at(-1)).toMatchObject({ type: 'permission' });
    expect(events.at(-1)).not.toHaveProperty('agent');
  });

  it('始めた後は届かないので、不明と知らせる。始められなければ失敗とする', async () => {
    await begin('default');
    const args = { Role: 'Reader', Prompt: '読んで' };
    receive(tool('t1', 'invoke_subagent', args));
    receive(tool('t1', 'invoke_subagent', args, 'completed'));
    receive(tool('t2', 'invoke_subagent', args, 'failed'));
    const agent = { type: 'agent', name: 'Reader', task: '読んで' };
    expect(events.filter((e) => e.type === 'agent')).toEqual([
      { ...agent, id: 't1', status: 'running' },
      { ...agent, id: 't1', status: 'unknown' },
      { ...agent, id: 't2', status: 'failed' },
    ]);
  });
});

describe('会話間のツール', () => {
  const ARGS = { to: 'c2', body: '型を変えた', expectReply: false };
  const use = (ToolName: string, ServerName = 'task-messaging'): Raw =>
    ask(9, 'c1', 'call_mcp_tool', { Arguments: ARGS, ServerName, ToolName });

  it.each([
    ['session/new', undefined],
    ['session/load', 's1'],
  ])('会話を開くたびに（%s）、受け口を渡す', async (method, ref) => {
    tools = new FakeTools();
    open('default', ref);
    await settle();
    const headers = [{ name: 'Authorization', value: 'Bearer fake' }];
    expect(paramsOf(calls(method)[0])['mcpServers']).toEqual([
      { type: 'http', name: 'task-messaging', url: 'http://127.0.0.1:1/mcp', headers },
    ]);
  });

  it.each([
    ['session/new', undefined],
    ['session/load', 's1'],
  ])('会話を開くたびに（%s）、都度起動のMCPサーバーの受け口も渡す', async (method, ref) => {
    [tools, servers] = [new FakeTools(), new FakeServers(['browser', 'graph'])];
    open('default', ref);
    await settle();
    const headers = [{ name: 'Authorization', value: 'Bearer fake' }];
    const at = (name: string) => ({
      ...{ type: 'http', name, url: `http://127.0.0.1:1/mcp/${name}`, headers },
    });
    expect(paramsOf(calls(method)[0])['mcpServers']).toEqual([
      expect.objectContaining({ name: 'task-messaging' }),
      at('browser'),
      at('graph'),
    ]);
  });

  const namesGiven = (): unknown[] =>
    (paramsOf(calls('session/new')[0])['mcpServers'] as Raw[]).map(({ name }) => name);

  it('登録に同じ名前があるサーバーは渡さず、そう知らせる', async () => {
    servers = new FakeServers(['browser', 'graph']);
    registered = () => new Set(['graph', 'other']);
    open('default');
    await settle();
    expect(namesGiven()).toEqual(['browser']);
    expect(servers.told).toEqual([
      expect.stringMatching(/（graph）.*都度起動にしない.*登録を消す/),
    ]);
  });

  it('登録を確かめられなければ、都度起動のサーバーを1つも渡さず、そう知らせる', async () => {
    servers = new FakeServers(['browser', 'graph']);
    registered = () => {
      throw new UnreadableServers('/home/me/mcp_config.json');
    };
    open('default');
    await settle();
    expect(namesGiven()).toEqual([]);
    expect(servers.told).toEqual([
      expect.stringMatching(/\/home\/me\/mcp_config\.json.*渡していない/),
    ]);
  });

  it('計画中の都度起動のMCPサーバーの道具は、利用者の登録と同じに聞く', async () => {
    [tools, servers] = [new FakeTools(), new FakeServers()];
    await begin('plan');
    receive(use('browser_click', 'browser'));
    expect(events.at(-1)).toMatchObject({ type: 'permission', title: 'browser: browser_click' });
    expect(answerTo(9)).toBeUndefined();
  });

  it('送信は利用者に聞き、許可したときだけ1回分を通す', async () => {
    tools = new FakeTools();
    const session = await begin('default');
    receive(use('send_message'));
    expect(events.at(-1)).toMatchObject({
      ...{ type: 'permission', detail: '型を変えた', isSpeaking: true },
    });
    session.answer(asked(), { kind: 'permission', allow: false });
    expect(answerTo(9)).toMatchObject({ result: { outcome: { optionId: 'no' } } });
    expect(tools.permits).toEqual([]);
    receive(use('send_message'));
    session.answer(asked(), { kind: 'permission', allow: true });
    expect(answerTo(9)).toMatchObject({ result: { outcome: { optionId: 'yes' } } });
    expect(tools.permits).toEqual([ARGS]);
  });

  it('計画中でも、送信のほかのツールは聞かずに通し、見張りを抜けた操作とみなさない', async () => {
    tools = new FakeTools();
    await begin('plan');
    receive(use('list_sessions'));
    expect(answerTo(9)).toMatchObject({ result: { outcome: { optionId: 'yes' } } });
    const args = { ServerName: 'task-messaging', ToolName: 'list_sessions' };
    receive(tool('c1', 'call_mcp_tool', args), tool('c1', 'call_mcp_tool', args, 'completed'));
    expect(types()).not.toContain('failure');
    expect(types()).not.toContain('permission');
  });

  it('ほかのMCPは、今までどおり聞く', async () => {
    tools = new FakeTools();
    await begin('default');
    receive(use('send_message', 'mine'));
    expect(events.at(-1)).toMatchObject({ type: 'permission', title: 'mine: send_message' });
    expect(events.at(-1)).not.toHaveProperty('isSpeaking');
  });
});

describe('Antigravityへの、流れに残さない質問', () => {
  /** updates: 質問の後に届く物。hasGuard: 見張りが動いて、印を置くか。 */
  const askWith = (
    updates: Raw[],
    hasGuard = true,
    refusals: string[] = [],
    onSpent: (models: unknown) => void = () => undefined,
    usage: Raw | null = USAGE,
    signal?: AbortSignal,
  ): Promise<string> | undefined =>
    antigravityProvider({
      command: () => 'agy',
      guard: { folder, script },
      connect: (line) => {
        const it: Run = { line, sent: [], isStopped: false };
        runs.push(it);
        const send = (message: unknown): boolean => {
          const { id, method } = message as Raw;
          it.sent.push(message as Raw);
          queueMicrotask(() => {
            const refusal = method === 'session/fork' ? refusals.shift() : undefined;
            if (refusal !== undefined) {
              line.onMessage({ id, error: { code: -32_603, message: refusal } });
              return;
            }
            if (method === 'session/fork') line.onMessage(say('前のやり取り'));
            if (method === 'session/prompt') {
              if (hasGuard) writeFileSync(seenFile(askFolder(folder), 'fork1'), '');
              updates.forEach((each) => line.onMessage(each));
            }
            if (method === 'session/prompt' && signal !== undefined) return;
            const result = { sessionId: 'fork1', stopReason: 'end_turn', usage };
            line.onMessage({ id, result });
          });
          return true;
        };
        return { send, stop: () => void (it.isStopped = true) };
      },
    }).ask?.({ cwd: '/work', ref: 's1', question: '型は？', onSpent, ...(signal && { signal }) });

  it('使った量は、答えを使わないときも1回だけ知らせる', async () => {
    const onSpent = vi.fn();
    await expect(askWith([], true, [], onSpent)).rejects.toThrow('答えを返さなかった');
    expect(onSpent.mock.calls).toEqual([[[SPENT]]]);
  });

  it('質問を渡した後に量が届かなければ、分からないと知らせる。渡す前の失敗は数えない', async () => {
    const onSpent = vi.fn();
    expect(await askWith([say('型')], true, [], onSpent, null)).toBe('型');
    expect(onSpent.mock.calls).toEqual([[[{ model: '', isUnknown: true }]]]);
    await expect(askWith([], true, ['断る'], onSpent)).rejects.toThrow('断る');
    expect(onSpent).toHaveBeenCalledTimes(1);
  });

  it('答えを待つ間に取りやめたら、CLIを止め、量が分からないと知らせる', async () => {
    const onSpent = vi.fn();
    const closing = new AbortController();
    const answer = askWith([say('型')], true, [], onSpent, USAGE, closing.signal);
    await vi.waitFor(() => expect(calls('session/prompt')).toHaveLength(1));
    closing.abort(new Error('閉じた'));
    await expect(answer).rejects.toThrow('閉じた');
    expect(run().isStopped).toBe(true);
    expect(onSpent.mock.calls).toEqual([[[{ model: '', isUnknown: true }]]]);
  });

  it('全部の道具を断る見張りを付けた複製に聞き、複製の番号を残す', async () => {
    expect(await askWith([say('Peer'), say('型')])).toBe('Peer型');
    expect(paramsOf(calls('session/fork')[0])).toMatchObject({ sessionId: 's1', mcpServers: [] });
    expect(paramsOf(calls('session/prompt')[0])['sessionId']).toBe('fork1');
    expect(run().line.args).toEqual(['acp', '--add-dir', askFolder(folder)]);
    expect(isFork(folder, 'fork1')).toBe(true);
    expect(isFork(folder, 's1')).toBe(false);
    const hooks = readFileSync(join(askFolder(folder), '.agents', 'hooks.json'), 'utf8');
    expect(hooks).toContain("'deny'");
  });

  it('見張りが動かなかったときと、道具が動いたときは、答えを使わない', async () => {
    await expect(askWith([say('Peer型')], false)).rejects.toThrow('見張りが動かなかった');
    const ran = tool('c1', 'write_file', {}, 'completed');
    await expect(askWith([ran, say('書いた')])).rejects.toThrow('write_file');
  });

  const BUSY = 'Failed to fork session s1: failed to fork conversation s1';
  it('元のCLIが会話の記録へ書いていて複製できなければ、空くまでやり直し、質問は1回だけ送る', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    const answer = askWith([say('型')], true, [BUSY, BUSY]);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await answer).toBe('型');
    expect(calls('session/fork')).toHaveLength(3);
    expect(calls('session/prompt')).toHaveLength(1);
  });

  it('空かないままか、ほかの理由で複製できなければ、あきらめて理由を返す', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    const busy = expect(askWith([], true, Array<string>(9).fill(BUSY))).rejects.toThrow(BUSY);
    await vi.advanceTimersByTimeAsync(10_000);
    await busy;
    expect(calls('session/fork')).toHaveLength(6);
    await expect(askWith([], true, ['session not found'])).rejects.toThrow('not found');
    expect(calls('session/fork')).toHaveLength(1);
  });

  it('質問の見張りは、読むだけの道具も断る', () => {
    const input = JSON.stringify({
      ...{ hookEventName: 'PreToolUse', conversationId: 'fork1' },
      toolCall: { name: 'read_file', args: {} },
    });
    expect(respond(input, folder, true)).toMatchObject({ decision: 'deny' });
    expect(respond(input, folder)).toEqual({});
  });
});

describe('Antigravityが作った画像', () => {
  const put = (name: string): string => {
    const path = join(brain, 's1', name);
    writeFileSync(path, picture('jpg'));
    return path;
  };
  const shown = () => events.flatMap((event) => (event.type === 'image' ? [event.source] : []));

  it('応答の終わりに、文にある場所の画像を1回だけ出す', async () => {
    const session = await begin('default');
    const path = put('cat_1.jpg');
    // 場所の途中で分かれて届く
    receive(say(`できました。${path.slice(0, -6)}`), say(path.slice(-6)));
    expect(shown()).toEqual([]);
    await finish();
    expect(shown()).toEqual([{ path }]);
    expect(types().slice(-2)).toEqual(['image', 'end']);
    session.send('ありがとう', 'default');
    await settle();
    receive(say('どういたしまして'));
    await finish();
    expect(shown()).toHaveLength(1);
  });

  it('前の文の終わりと、次の文の始めをつなげて読まない', async () => {
    await begin('default');
    const path = put('cat_1.jpg');
    const next = { messageId: 'step-2', content: { type: 'text', text: path } };
    receive(say('作業を始めます'), say('/tmp'), update('agent_message_chunk', next));
    await finish();
    expect(shown()).toEqual([{ path }]);
  });

  /** 下位のエージェントを始めた記録。1.6.7のCLIが残す形。toolsは、1回に呼んだ道具。 */
  const spawn = (parent: string, children: string[], tools = ['invoke_subagent']): void => {
    const folder = join(brain, parent, '.system_generated', 'logs');
    mkdirSync(folder, { recursive: true });
    const times = 'Created At: 2027-01-02T09:55:33+09:00\nCompleted At: 2027-01-02T09:55:34+09:00';
    const calls = tools.map((name) => ({ name }));
    const steps = [
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: calls },
      ...children.map((child, at) => ({
        ...{ step_index: 2 + at, source: 'MODEL', type: 'GENERIC' },
        content: `${times}\nCreated the following subagent:\n{\n  "conversationId":  "${child}"\n}`,
      })),
    ];
    const lines = steps.map((step) => JSON.stringify(step));
    writeFileSync(join(folder, 'transcript_full.jsonl'), `${lines.join('\n')}\n{"壊れ`);
  };
  const idOf = (letter: string): string =>
    [8, 4, 4, 4, 12].map((count) => letter.repeat(count)).join('-');
  const putIn = (id: string): string => {
    mkdirSync(join(brain, id), { recursive: true });
    const path = join(brain, id, 'a.jpg');
    writeFileSync(path, picture('jpg'));
    return path;
  };

  it('下位のエージェントと、そのまた下の画像は出し、ほかの会話の画像は出さない', async () => {
    await begin('default');
    const [child, grandchild, other, forged] = ['a', 'b', 'c', 'd'].map(idOf) as [
      ...[string, string, string, string],
    ];
    // 同時に呼んだほかの道具が、同じ形の文を返しても信じない
    spawn('s1', [forged, child], ['call_mcp_tool', 'invoke_subagent']);
    spawn(child, [grandchild]);
    spawn(grandchild, [forged], ['call_mcp_tool']);
    const paths = [child, grandchild, other, forged].map(putIn);
    receive(say(paths.join('\n')));
    await finish();
    expect(shown()).toEqual(paths.slice(0, 2).map((path) => ({ path })));
  });

  /** ファイルの時刻を、今からのミリ秒でそろえる。 */
  const age = (path: string, ms: number): void => utimesSync(path, 1, (Date.now() + ms) / 1_000);

  it('文に場所が無くても、前に探した後に増えた画像を、作った順に出す', async () => {
    age(put('old.jpg'), -1_000);
    const session = await begin('default');
    const [child, other] = [idOf('a'), idOf('b')];
    spawn('s1', [child]);
    receive(tool('t1', 'invoke_subagent', { Role: '絵' }, 'completed'));
    const [second, first] = [put('cat_1.jpg'), putIn(child)];
    age(first, -10);
    putIn(other);
    writeFileSync(join(brain, 's1', 'plan.md'), '計画');
    symlinkSync(join(brain, other, 'a.jpg'), join(brain, 's1', 'link.jpg'));
    await new Promise((done) => setTimeout(done, 100));
    receive(say('できた'));
    await finish();
    expect(shown()).toEqual([{ path: first }, { path: second }]);

    // 前に出した物は出さず、下位のエージェントが次の応答の間に作り終えた物は出す
    session.send('ありがとう', 'default');
    await settle();
    const late = join(brain, child, 'late.jpg');
    writeFileSync(late, picture('jpg'));
    receive(say('どういたしまして'));
    await finish();
    expect(shown().slice(2)).toEqual([{ path: late }]);
  });

  it('1度に増えた画像が多ければ、残りの場所を知らせる', async () => {
    await begin('default');
    for (let at = 0; at < 12; at += 1) put(`cat_${at}.jpg`);
    receive(say('できた'));
    await finish();
    expect(shown()).toHaveLength(10);
    const lost = events.find(({ type }) => type === 'imageLost');
    const reason = expect.stringContaining(`残りの2枚は${join(brain, 's1')}にある`);
    expect(lost).toEqual({ type: 'imageLost', reason });
  });

  it('増えた画像を探せなければ知らせる', async () => {
    await begin('default');
    chmodSync(join(brain, 's1'), 0);
    receive(say('できた'));
    await finish();
    chmodSync(join(brain, 's1'), 0o700);
    const lost = events.find(({ type }) => type === 'imageLost');
    expect(lost).toEqual({ type: 'imageLost', reason: expect.stringContaining('EACCES') });
  });

  it('下位のエージェントの記録を読めなければ知らせ、この会話の画像は出す', async () => {
    await begin('default');
    mkdirSync(join(brain, 's1', '.system_generated', 'logs', 'transcript_full.jsonl'), {
      recursive: true,
    });
    const path = put('cat_1.jpg');
    receive(say(`${path}\n${putIn(idOf('a'))}`));
    await finish();
    expect(shown()).toEqual([{ path }]);
    const lost = events.find(({ type }) => type === 'imageLost');
    expect(lost).toEqual({ type: 'imageLost', reason: expect.stringContaining('EISDIR') });
  });

  it('画像の場所を確かめられなければ知らせる', async () => {
    await begin('default');
    const path = put('cat_1.jpg');
    chmodSync(dirname(path), 0);
    receive(say(path));
    await finish();
    chmodSync(dirname(path), 0o700);
    const lost = events.find(({ type }) => type === 'imageLost');
    expect(lost).toEqual({ type: 'imageLost', reason: expect.stringContaining('EACCES') });
  });

  const cuts: [string, (session: AgentSession) => Promise<void> | void][] = [
    ['中断した', () => finish('cancelled')],
    ['CLIが止まった', () => run().line.onExit({ reason: '止まった', code: 1 })],
    [
      '見張りを通らない操作があって止めた',
      () => receive(tool('x', 'run_command', { CommandLine: 'rm a' }, 'completed')),
    ],
    ['手放す', (session) => session.beforeStop?.()],
    [
      '発言が失敗した',
      async () => {
        receive({ id: calls('session/prompt').at(-1)?.['id'], error: { code: 1, message: 'x' } });
        await settle();
      },
    ],
  ];
  it.each(cuts)('応答の途中で%sときも、そこまでの文の画像を出す', async (_, cut) => {
    const session = await begin('plan');
    const path = put('cat_1.jpg');
    receive(say(path));
    await cut(session);
    expect(shown()).toEqual([{ path }]);
  });

  it('CLIの保存場所の外の画像は出さない', async () => {
    await begin('default');
    const outside = join(temporaryDir(), 'a.png');
    writeFileSync(outside, picture());
    receive(say(`できました: ${outside}`));
    await finish();
    expect(shown()).toEqual([]);
  });
});

describe('Antigravityの使った量', () => {
  const answer = async (at: number, result: Raw): Promise<void> => {
    receive({ id: calls('session/prompt').at(at)?.['id'], result });
    await settle();
  };
  const spent = () => events.filter((each) => each.type === 'spent');

  it('応答ごとの分をそのまま、終わりより先に知らせる', async () => {
    await begin('default');
    await answer(0, { stopReason: 'end_turn', usage: USAGE });
    expect(events).toEqual([
      { type: 'spent', models: [SPENT] },
      { type: 'end', interrupted: false },
    ]);
  });

  it('途中へ伝えて分かれた応答は、それぞれの分を1回ずつ数える', async () => {
    const session = await begin('default');
    session.tell('t1', '急ぎ');
    await answer(0, { stopReason: 'end_turn', usage: USAGE });
    await answer(1, { stopReason: 'end_turn', usage: { ...USAGE, outputTokens: 9 } });
    expect(spent()).toEqual([
      { type: 'spent', models: [SPENT] },
      { type: 'spent', models: [{ ...SPENT, output: 9 }] },
    ]);
  });

  it('中断して量が付いていなければ、数えない', async () => {
    const session = await begin('default');
    session.interrupt();
    await answer(0, { stopReason: 'cancelled' });
    expect(events).toEqual([{ type: 'end', interrupted: true }]);
  });
});
