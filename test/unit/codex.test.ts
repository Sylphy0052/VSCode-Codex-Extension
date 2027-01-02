import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { codexProvider } from '../../src/core/adapters/codex';
import { record } from '../../src/core/adapters/raw';
import type { AgentAnswer, AgentEvent, AgentSession } from '../../src/core/agent';
import type { LineProcessOptions } from '../../src/core/lineProcess';
import { createProviders } from '../../src/host/providers';
import type { Mode } from '../../src/shared/model';
import { FAKE_KEY, FakeServers, FakeTools, onPlatform, temporaryDir } from './helpers';
import { picture } from './imageLab';

// やり取りの形は、Codex 0.179.0の実際の応答から取った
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
/** 応答が始まった知らせと、それまでに届いた出来事の数。 */
let begins: number[];
let refs: string[];
/** 呼び出しへの応え。Errorなら失敗を返す。 */
let results: Record<string, Raw | Error>;
/** 会話に渡す、会話間のツール。 */
let tools: FakeTools | undefined;
let servers: FakeServers | undefined;

/** 作り直すために止める、前のプロセス。 */
let left: { pid: number; isStopped: boolean }[];

const PROFILE = 'agent-sessions-plan';
beforeEach(() => {
  left = [];
  begins = [];
  [tools, servers] = [undefined, undefined];
  [runs, events, profiles, refs] = [[], [], [], []];
  results = {
    'config/read': { config: { sandbox_mode: 'workspace-write', approval_policy: 'on-request' } },
    'hooks/list': { data: [{ hooks: [], errors: [] }] },
    'model/list': { data: [], nextCursor: null },
  };
});
afterEach(() => void vi.unstubAllEnvs());

const run = (): Run => {
  const last = runs.at(-1);
  if (last === undefined) throw new Error('起動していない');
  return last;
};
const receive = (...messages: Raw[]): void => messages.forEach((m) => run().line.onMessage(m));
const settle = () => new Promise((done) => setTimeout(done, 0));
const params = (method: string, of = run()): Raw =>
  (of.sent.find((m) => m['method'] === method)?.['params'] ?? {}) as Raw;

function open(mode: Mode, resume?: string, willHandOff?: boolean): AgentSession {
  return codexProvider({
    command: () => 'codex',
    folder: temporaryDir(),
    hook: '/ext/codexHook.js',
    connect: (line) => {
      const it: Run = { line, sent: [], isStopped: false };
      runs.push(it);
      const send = (message: unknown): boolean => {
        const { id, method, params: given } = message as Raw;
        it.sent.push(message as Raw);
        if (id === undefined || typeof method !== 'string') return true;
        const usesProfile = (given as Raw)['permissions'] === PROFILE;
        const isWide = (given as Raw)['sandbox'] === 'workspace-write';
        const opened = {
          thread: { id: 'th1' },
          model: 'm',
          reasoningEffort: 'low',
          activePermissionProfile: usesProfile ? { id: PROFILE } : null,
          approvalPolicy: 'on-request',
          sandbox: { type: isWide ? 'workspaceWrite' : 'readOnly' },
        };
        const result = results[method] ?? (method.startsWith('thread/') ? opened : {});
        const reply =
          result instanceof Error ? { error: { code: 1, message: result.message } } : { result };
        queueMicrotask(() => {
          line.onMessage({ id, ...reply });
          if (method === 'turn/start' && !(result instanceof Error)) {
            line.onMessage(note('turn/started', { turn: { id: 'turn1' } }));
          }
        });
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
    onSession: (ref) => void refs.push(ref),
    onLeave: (pid) => void left.push({ pid, isStopped: run().isStopped }),
    emit: (event) => {
      if (event.type === 'begin') begins.push(events.length);
      else (event.type === 'profile' ? profiles : events).push(event);
    },
  });
}
/** 会話を開いて最初の発言を送り、作業が始まった所まで進める。 */
async function begin(mode: Mode): Promise<AgentSession> {
  const session = open(mode);
  session.send('直して', mode);
  await settle();
  return session;
}
const note = (method: string, more: Raw): Raw => ({ method, params: { threadId: 'th1', ...more } });
const item = (state: 'started' | 'completed', value: Raw): Raw =>
  note(`item/${state}`, { item: value });
const end = (status: string, error: unknown = null): Raw =>
  note('turn/completed', { turn: { id: 'turn1', status, error } });
const request = (id: string | number, method: string, more: Raw): Raw => ({
  id,
  ...note(method, more),
});
const answerTo = (id: string | number): unknown => run().sent.findLast((m) => m['id'] === id);
const asked = (): string => {
  const last = events.at(-1);
  return last !== undefined && 'requestId' in last ? last.requestId : '';
};

describe('Codexの裏の作業', () => {
  const command = (id: string): Raw => ({ type: 'commandExecution', id, command: 'sleep 20' });
  const child = (type: string): Raw =>
    note('thread/status/changed', { threadId: 'child', status: { type } });

  it('応答が終わった後も動いているコマンドと、下位のエージェントを数える', async () => {
    const session = await begin('default');
    receive(note('thread/status/changed', { status: { type: 'active' } }));
    receive(item('started', command('c1')), item('completed', command('c1')));
    receive(item('started', command('c2')), child('active'), end('completed'));
    expect(events.at(-1)).toEqual({ type: 'end', interrupted: false });
    expect(session.backgroundCount()).toBe(2);
    receive(item('completed', command('c2')));
    expect(session.backgroundCount()).toBe(1);
    receive(child('idle'));
    expect(session.backgroundCount()).toBe(0);
  });

  it('会話を開き直すと、前のCLIの作業を数えない', async () => {
    const session = await begin('default');
    receive(item('started', command('c1')), end('completed'));
    expect(session.backgroundCount()).toBe(1);
    session.send('計画して', 'plan');
    expect(session.backgroundCount()).toBe(0);
  });
});

describe('Codexの会話の引き継ぎに要る物', () => {
  it('拡張機能が引き継ぐ会話だけ、利用者のフックにそう知らせる', () => {
    vi.stubEnv('AGENT_EXTENSION_AUTO_HANDOFF', '1');
    onTestFinished(() => void vi.unstubAllEnvs());
    const told = (willHandOff?: boolean): unknown => {
      open('default', undefined, willHandOff).send('直して', 'default');
      return run().line.environment?.['AGENT_EXTENSION_AUTO_HANDOFF'];
    };
    expect([told(true), told()]).toEqual(['1', undefined]);
  });

  const command = (id: string, more: Raw = {}): Raw => ({
    ...{ type: 'commandExecution', id, command: `/bin/bash -lc 'npm test'` },
    ...more,
  });
  const ofChild = (method: string, more: Raw): Raw => ({
    method,
    params: { threadId: 'th2', ...more },
  });
  const started = (): Raw =>
    item('started', {
      ...{ type: 'subAgentActivity', kind: 'started' },
      ...{ agentThreadId: 'th2', agentPath: '/root/reader' },
    });

  it('裏に残った物の中身を返す。この会話のコマンドだけ、シェルの文を付ける', async () => {
    const session = await begin('default');
    receive(started(), ofChild('thread/status/changed', { status: { type: 'active' } }));
    receive(item('started', command('c1')));
    receive(ofChild('item/started', { item: command('c2') }), end('completed'));
    expect(session.background?.()).toEqual([
      { id: 'th2', kind: 'agent', name: 'reader' },
      { id: 'c1', kind: 'command', name: 'npm test', command: 'npm test' },
      { id: 'c2', kind: 'command', name: 'npm test' },
    ]);
  });

  it('Windows以外で引き継げる。量は応答の途中に届き、裏の作業の終わりはAIへ届かない', () => {
    const make = () => codexProvider({ command: () => 'codex', folder: '', hook: '' });
    expect(make()).toMatchObject({ hasUsageBeforeEnd: true, canMissFinish: true });
    expect(make().canHandOff).toBe(true);
    onPlatform('win32');
    expect(make().canHandOff).toBe(false);
  });

  it('応答の後に終わったコマンドの結果を、次の応答が始まっても、作り直しても残す', async () => {
    const session = await begin('default');
    receive(item('started', command('c0')), item('completed', command('c0', { exitCode: 0 })));
    receive(item('started', command('c1')), item('started', command('c2')), end('completed'));
    expect(session.finished?.()).toEqual([]);
    receive(item('completed', command('c1', { exitCode: 1, aggregatedOutput: '1件失敗' })));
    receive(ofChild('item/started', { item: command('c3') }));
    receive(ofChild('item/completed', { item: command('c3') }));
    const failed = { name: 'npm test', isFailed: true, output: '1件失敗' };
    expect(session.finished?.()).toEqual([failed]);
    session.send('続けて', 'default');
    await settle();
    // 前の応答で始めた物の終わりは、次の応答の途中でも、AIへ届かない
    receive(note('turn/started', { turn: { id: 'turn2' } }));
    receive(item('completed', command('c2', { exitCode: 0, aggregatedOutput: '通過' })));
    receive(item('started', command('c4')), item('completed', command('c4')));
    const passed = { name: 'npm test', isFailed: false, output: '通過' };
    expect(session.finished?.()).toEqual([failed, passed]);
    receive(end('completed'));
    session.send('計画して', 'plan');
    expect(session.finished?.()).toEqual([failed, passed]);
  });

  it('応答の後に終わった結果は、新しい物から20件まで残す', async () => {
    const session = await begin('default');
    const ids = Array.from({ length: 21 }, (_, n) => `c${n}`);
    receive(...ids.map((id) => item('started', command(id))), end('completed'));
    receive(...ids.map((id) => item('completed', command(id, { aggregatedOutput: id }))));
    expect(session.finished?.().map(({ output }) => output)).toEqual(ids.slice(1));
  });

  it('応答の後に終わった下位のエージェントの、最後の答えを残す', async () => {
    const session = await begin('default');
    const said = (text: string): Raw =>
      ofChild('item/completed', { item: { type: 'agentMessage', id: text, text } });
    const turn = (status: string): Raw => ofChild('turn/completed', { turn: { id: 'x', status } });
    receive(started(), said('途中'), turn('completed'), end('completed'));
    expect(session.finished?.()).toEqual([]);
    receive(said('見つけた'), turn('completed'));
    expect(session.finished?.()).toEqual([
      { name: '下位のエージェント「reader」', isFailed: false, output: '見つけた' },
    ]);
    // 次の回で何も言わずに失敗したら、前の回の答えを渡さない
    receive(ofChild('turn/started', { turn: { id: 'y' } }), turn('failed'));
    expect(session.finished?.().at(-1)).toMatchObject({ isFailed: true, output: '' });
  });

  it('さらに下位のエージェントの答えは、それを始めたエージェントが読むので残さない', async () => {
    const session = await begin('default');
    const nested = {
      ...{ type: 'subAgentActivity', kind: 'started' },
      ...{ agentThreadId: 'th2', agentPath: '/root/reader/inner' },
    };
    receive(item('started', nested), end('completed'));
    receive(ofChild('turn/completed', { turn: { id: 'x', status: 'completed' } }));
    expect(session.finished?.()).toEqual([]);
  });

  it('権限を変えて作り直すとき、止める前に、前のプロセスの番号を知らせる', async () => {
    const session = await begin('default');
    expect(session.pid).toBe(101);
    session.send('計画して', 'plan');
    expect(left).toEqual([{ pid: 101, isStopped: false }]);
    expect(session.pid).toBe(102);
  });

  it('利用者が要約の量を決めていなければ、Codexの既定の量を返す。決めた量が大きくても同じ', async () => {
    const tokenUsage = { last: { totalTokens: 40 }, modelContextWindow: 258_400 };
    for (const config of [{}, { model_auto_compact_token_limit: 270_000 }]) {
      results['config/read'] = { config };
      await begin('default');
      receive(note('thread/tokenUsage/updated', { tokenUsage }));
      // 窓272,000の90%（rust-v0.180.0のModelInfoの試験と同じ値）
      expect(events.at(-1)).toMatchObject({ compactAt: 244_800, max: 258_400 });
    }
  });

  it('要約の始まる量が0なら、量は分からないとする', async () => {
    results['config/read'] = { config: { model_auto_compact_token_limit: 0 } };
    await begin('default');
    const tokenUsage = { last: { totalTokens: 40 }, modelContextWindow: 0 };
    receive(note('thread/tokenUsage/updated', { tokenUsage }));
    expect(events.at(-1)).toMatchObject({ type: 'context', used: 40 });
    expect(events.at(-1)).not.toHaveProperty('compactAt');
  });
});

describe('Codexの計画中の制限', () => {
  it('読むだけの範囲で開き、利用者の設定で許したMCPの道具も聞かせる', async () => {
    results['config/read'] = {
      config: {
        approval_policy: 'never',
        sandbox_mode: 'danger-full-access',
        developer_instructions: '日本語で答える',
        mcp_servers: { docs: { command: 'x', tools: { write: { approval_mode: 'approve' } } } },
      },
    };
    const hook = (key: string, eventName: string): Raw => ({ key, eventName });
    results['hooks/list'] = {
      data: [{ hooks: [hook('a', 'permissionRequest'), hook('b', 'preToolUse')], errors: [] }],
    };
    await begin('plan');
    const start = params('thread/start');
    expect(start).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      permissions: PROFILE,
      developerInstructions: expect.stringMatching(/^日本語で答える\n\n計画モードでの決まり/),
      config: {
        mcp_servers: {
          docs: {
            default_tools_approval_mode: 'writes',
            tools: { write: { approval_mode: 'writes' } },
          },
        },
        features: { plugins: false, apps: false },
      },
    });
    expect(start).not.toHaveProperty('sandbox');
    // 許可を代わりに返すフックだけを止め、ほかのフックは残す
    expect((start['config'] as Raw)['hooks']).toEqual({ state: { a: { enabled: false } } });
    const { filesystem } = ((start['config'] as Raw)['permissions'] as Record<string, Raw>)[
      PROFILE
    ] as { filesystem: Raw };
    // 読めない場所が1つも無いと、利用者の許可ルールが範囲を抜ける
    expect(filesystem[':root']).toBe('read');
    expect(Object.values(filesystem)).toContain('deny');
    expect(params('turn/start')).toMatchObject({ collaborationMode: { mode: 'plan' } });
  });

  it('利用者の許可ルールが無ければ、読めない場所を作らず、許した操作が通信できるようにする', async () => {
    const home = temporaryDir();
    vi.stubEnv('CODEX_HOME', home);
    const opened = async (): Promise<[unknown, string]> => {
      await begin('plan');
      const { config, developerInstructions } = params('thread/start');
      const made = record(record(record(config)['permissions'])[PROFILE]);
      return [made['filesystem'], String(developerInstructions)];
    };
    results['config/read'] = { config: {}, layers: [] };
    const [plain, told] = await opened();
    expect(plain).toEqual({ ':root': 'read' });
    expect(told).not.toContain('利用者が許したコマンドも、通信ができず');
    mkdirSync(join(home, 'rules'));
    writeFileSync(join(home, 'rules/default.rules'), 'prefix_rule(pattern=["touch"])');
    const [ruled, warned] = await opened();
    expect(ruled).toEqual({ ':root': 'read', [join(home, 'auth.json')]: 'deny' });
    expect(warned).toContain('利用者が許したコマンドも、通信ができず');
  });

  it('制限が効かなければ、発言を送らずに止める', async () => {
    results['thread/start'] = { thread: { id: 'th1' }, model: 'm', activePermissionProfile: null };
    await begin('plan');
    expect(run().isStopped).toBe(true);
    expect(run().sent.some((m) => m['method'] === 'turn/start')).toBe(false);
    expect(events).toEqual([
      {
        type: 'failure',
        message: expect.stringMatching(/止める設定が効かなかった.*ほかのCLIを選んで計画を出す/),
        fatal: true,
      },
    ]);
  });

  it.each([
    ['範囲が広い', { sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request' }],
    ['聞かずに進む', { sandbox: { type: 'readOnly' }, approvalPolicy: 'never' }],
  ])('選んだ権限で開かなければ、発言を送らずに止める（%s）', async (_, opened) => {
    results['thread/start'] = { thread: { id: 'th1' }, model: 'm', ...opened };
    await begin('default');
    expect(run().isStopped).toBe(true);
    expect(run().sent.some((m) => m['method'] === 'turn/start')).toBe(false);
    expect(events).toMatchObject([{ type: 'failure', fatal: true }]);
  });

  const managed = { key: 'm', eventName: 'permissionRequest', isManaged: true };
  it.each([
    ['一覧に項目が無い', []],
    ['読めなかったフックがある', [{ hooks: [], errors: [{ message: '壊れている' }] }]],
    ['組織が決めたフックが許可を返す', [{ hooks: [managed], errors: [] }]],
  ])('フックを止めきれなければ、計画を始めない（%s）', async (_, data) => {
    results['hooks/list'] = { data };
    await begin('plan');
    expect(run().isStopped).toBe(true);
    expect(run().sent.some((m) => m['method'] === 'thread/start')).toBe(false);
    expect(events).toEqual([
      {
        type: 'failure',
        message: expect.stringMatching(/フック.*ほかのCLIを選んで計画を出す/),
        fatal: true,
      },
    ]);
  });

  it.each(['先', '後'])(
    '届かなかった質問への答えを、計画と一緒に知らせる（失敗が%s）',
    async (order) => {
      results['turn/steer'] = new Error('no active turn');
      const session = await begin('plan');
      const questions = [{ title: '色は?', options: ['赤'] }];
      receive(item('completed', { type: 'agentMessage', id: 'q', text: '', questions }));
      session.answer(asked(), { kind: 'question', answers: { '0': ['赤'] } });
      if (order === '先') await settle();
      receive(item('completed', { type: 'plan', id: 'p', text: '# 直す' }), end('completed'));
      await settle();
      const note = { type: 'text', text: expect.stringContaining('色は? → 赤') };
      const ended = [{ type: 'plan' }, { type: 'end', interrupted: false }];
      expect(events.slice(1)).toMatchObject(order === '先' ? [note, ...ended] : [...ended, note]);
    },
  );

  it('ファイルの変更と範囲の拡大は、聞かずに断る', async () => {
    await begin('plan');
    receive(
      request(0, 'item/fileChange/requestApproval', { itemId: 'f1' }),
      request(1, 'item/permissions/requestApproval', { permissions: { network: {} } }),
    );
    expect(events).toEqual([]);
    expect(answerTo(0)).toMatchObject({ result: { decision: 'decline' } });
    expect(answerTo(1)).toMatchObject({ result: { permissions: {} } });
  });

  it('承認すると、同じ会話を、選んだ権限で開き直してから続ける', async () => {
    const session = await begin('plan');
    const [planning] = runs;
    receive(item('completed', { type: 'plan', id: 'p', text: '# 直す' }), end('completed'));
    expect(events).toEqual([
      { type: 'plan', requestId: 'plan:turn1', markdown: '# 直す' },
      { type: 'end', interrupted: false },
    ]);
    const answer = {
      kind: 'plan',
      approve: true,
      comment: '',
      text: '進めて',
      mode: 'default',
    } as const;
    expect(session.answer('plan:turn1', answer)).toBe(false);
    session.send('進めて', 'default');
    await settle();
    expect(planning?.isStopped).toBe(true);
    expect(runs).toHaveLength(2);
    const resumed = params('thread/resume');
    expect(resumed).toMatchObject({
      threadId: 'th1',
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
    });
    expect(resumed).not.toHaveProperty('permissions');
    expect(resumed['config']).toEqual({ hooks: {} });
    expect(params('turn/start')).toMatchObject({
      input: [{ text: '進めて' }],
      collaborationMode: { mode: 'default' },
    });
    // 前のプロセスから遅れて届いた物は使わない
    const before = events.length;
    planning?.line.onMessage(item('completed', { type: 'agentMessage', id: 'x', text: '遅れ' }));
    planning?.line.onExit({ reason: '止まった', code: 0 });
    expect(events).toHaveLength(before);
  });
});

describe('Codexの応答', () => {
  it('途中の文と全文が、同じ番号の1つの項目になる。下位のエージェントの経過は出さない', async () => {
    await begin('default');
    const message = { type: 'agentMessage', id: 'm1' };
    receive(
      note('item/agentMessage/delta', { itemId: 'm1', delta: '調べ' }),
      {
        ...note('item/agentMessage/delta', { itemId: 'm2', delta: '下位' }),
        params: { threadId: 'th2' },
      },
      item('completed', { ...message, text: '調べます' }),
    );
    expect(refs).toEqual(['th1']);
    expect(events).toEqual([
      { type: 'text', id: 'm1', text: '調べ', part: 'delta' },
      { type: 'text', id: 'm1', text: '調べます', part: 'full' },
    ]);
  });

  it('コマンド・変更・MCPの始まりと結果を出し、失敗を見分ける', async () => {
    await begin('default');
    const command = { type: 'commandExecution', id: 'c', command: `/bin/bash -lc 'npm test'` };
    const patch = {
      type: 'fileChange',
      id: 'f',
      changes: [
        { path: '/work/src/a.ts', kind: { type: 'update', move_path: null }, diff: '-a\n+b' },
      ],
    };
    const tool = {
      type: 'mcpToolCall',
      id: 't',
      server: 'docs',
      tool: 'find',
      arguments: { q: 1 },
    };
    receive(
      item('started', { ...command, status: 'inProgress' }),
      item('completed', {
        ...command,
        status: 'completed',
        exitCode: 1,
        aggregatedOutput: '1件失敗',
      }),
      item('completed', { ...patch, status: 'declined' }),
      item('completed', { ...tool, status: 'completed', result: { content: [{ text: '結果' }] } }),
      item('completed', { type: 'reasoning', id: 'r' }),
    );
    expect(events).toMatchObject([
      { title: 'Bash: npm test', detail: 'npm test', status: 'running' },
      { title: 'Bash: npm test', output: '1件失敗', status: 'failed' },
      { title: '変更: src/a.ts', detail: '変更: src/a.ts\n-a\n+b', status: 'failed' },
      { title: 'docs: find', output: '結果', status: 'done' },
    ]);
  });

  it('終わり・中断・失敗を言い分ける', async () => {
    const session = await begin('default');
    receive(end('completed'));
    session.send('次', 'default');
    await settle();
    session.interrupt();
    expect(params('turn/interrupt')).toEqual({ threadId: 'th1', turnId: 'turn1' });
    receive(item('completed', { type: 'plan', id: 'p', text: '途中' }), end('interrupted'));
    session.send('次', 'default');
    await settle();
    receive(end('failed', { message: '上限に達した' }));
    expect(events).toEqual([
      { type: 'end', interrupted: false },
      { type: 'end', interrupted: true },
      { type: 'failure', message: 'Codex: 上限に達した', fatal: false },
    ]);
  });

  it('前の作業の終わりや、待機の知らせでは、今の作業を終わりにしない', async () => {
    const session = await begin('default');
    const before = note('turn/completed', { turn: { id: 'turn0', status: 'completed' } });
    receive(before, note('thread/status/changed', { status: { type: 'idle' } }));
    expect(events).toEqual([]);
    expect(session.tell?.('t', '追加')).toBe(true);
    receive(end('completed'));
    expect(events).toEqual([{ type: 'end', interrupted: false }]);
  });

  it('発言は、受け付けられるまで読まれていない扱いにし、断られたらそのままにする', async () => {
    const session = open('default');
    session.send('直して', 'default');
    expect(session.hasUnread?.()).toBe(true);
    await settle();
    expect(session.hasUnread?.()).toBe(false);
    results['turn/start'] = new Error('断られた');
    session.send('次', 'default');
    await settle();
    expect(events.at(-1)).toMatchObject({ type: 'failure', fatal: true });
    expect(session.hasUnread?.()).toBe(true);
  });

  it('作業が始まる前に中断しても、始まったらすぐ止める', async () => {
    const session = open('default');
    session.send('直して', 'default');
    session.interrupt();
    await settle();
    expect(params('turn/interrupt')).toEqual({ threadId: 'th1', turnId: 'turn1' });
  });

  it.each(['thread/start', 'turn/start'])(
    '%s の失敗を、続けられない失敗として知らせる',
    async (method) => {
      results[method] = new Error('ログインが要る');
      await begin('default');
      expect(events).toEqual([{ type: 'failure', message: 'Codex: ログインが要る', fatal: true }]);
      // 発言の無い会話は開き直せないので、番号を残さない
      expect(refs).toEqual([]);
      expect(run().isStopped).toBe(true);
    },
  );
});

describe('Codexへの返事', () => {
  const command = { command: 'rm a\nrm b', cwd: '/other', reason: '消す', itemId: 'c' };

  it.each([
    [true, 'accept'],
    [false, 'decline'],
  ])('許可=%s は1回だけ届く。番号が0の要求にも応える', async (allow, decision) => {
    const session = await begin('default');
    receive(request(0, 'item/commandExecution/requestApproval', command));
    expect(events.at(-1)).toMatchObject({
      type: 'permission',
      title: 'Bash: rm a',
      detail: 'rm a\nrm b\n場所: /other',
      reason: '消す',
    });
    const id = asked();
    expect(session.answer(id, { kind: 'permission', allow })).toBe(true);
    expect(answerTo(0)).toMatchObject({ result: { decision } });
    expect(session.answer(id, { kind: 'permission', allow })).toBe(false);
  });

  it('変更の許可では、変わる中身を見せる', async () => {
    await begin('default');
    const changes = [{ path: '/work/a', kind: { type: 'add' }, diff: '+x' }];
    receive(
      item('started', { type: 'fileChange', id: 'f', changes, status: 'inProgress' }),
      request('r', 'item/fileChange/requestApproval', { itemId: 'f', grantRoot: '/work' }),
    );
    expect(events.at(-1)).toMatchObject({
      title: '作成: a',
      detail: '作成: a\n+x\n書き込みを許す場所: /work',
    });
  });

  it('MCPの道具の許可を聞く。入力を求める物は断る', async () => {
    const session = await begin('plan');
    const meta = {
      codex_approval_kind: 'mcp_tool_call',
      tool_name: 'send',
      tool_params: { body: `改行\n${FAKE_KEY}` },
    };
    const more = { serverName: 'mail', message: '使う?' };
    receive(request(1, 'mcpServer/elicitation/request', { ...more, _meta: meta }));
    expect(events.at(-1)).toMatchObject({ title: 'mail: send' });
    expect(JSON.stringify(events)).not.toContain(FAKE_KEY);
    session.answer(asked(), { kind: 'permission', allow: true });
    expect(answerTo(1)).toMatchObject({ result: { action: 'accept' } });
    receive(request(2, 'mcpServer/elicitation/request', { ...more, _meta: null }));
    expect(answerTo(2)).toMatchObject({ error: { message: 'not supported' } });
  });

  it('質問の答えを番号ごとに返す。秘密の入力は受けない', async () => {
    const session = await begin('plan');
    const options = [{ label: '赤', description: '暖色' }];
    const question = { id: 'q', question: '色は?', isSecret: false, options };
    receive(request(1, 'item/tool/requestUserInput', { questions: [question] }));
    expect(events.at(-1)).toMatchObject({ questions: [{ id: 'q', text: '色は?', options }] });
    session.answer(asked(), { kind: 'question', answers: { q: ['赤'] } });
    expect(answerTo(1)).toMatchObject({ result: { answers: { q: { answers: ['赤'] } } } });
    const secret = { ...question, isSecret: true };
    receive(request(2, 'item/tool/requestUserInput', { questions: [secret] }));
    expect(answerTo(2)).toHaveProperty('error');
  });

  it('作業を続けたまま聞かれた質問には、作業の途中への発言で答える', async () => {
    const session = await begin('default');
    const questions = [{ title: '色は?', options: ['赤', '青'] }];
    const aside = { type: 'agentMessage', id: 'call_1', text: '色は?\n- 赤', questions };
    receive(item('started', aside), item('completed', aside));
    expect(events).toMatchObject([
      { type: 'question', questions: [{ options: [{ label: '赤' }, { label: '青' }] }] },
    ]);
    expect(session.answer(asked(), { kind: 'question', answers: { '0': ['青'] } })).toBe(true);
    expect(params('turn/steer')).toMatchObject({
      expectedTurnId: 'turn1',
      input: [{ text: '質問への答え:\n- 色は? → 青' }],
    });
  });

  describe('作業が終わった後の質問', () => {
    const questions = [{ title: '色は?', options: ['赤'] }];
    const aside = item('completed', { type: 'agentMessage', id: 'call_1', text: '', questions });
    const reply: AgentAnswer = { kind: 'question', answers: { '0': ['赤'] } };
    const starts = () => run().sent.filter((m) => m['method'] === 'turn/start');

    it('答えるまで終わりを知らせず、答えを次の発言として送る', async () => {
      const session = await begin('default');
      receive(aside, end('completed'));
      expect(events.map((e) => e.type)).toEqual(['question']);
      expect(session.answer(asked(), reply)).toBe(true);
      await settle();
      expect(starts()).toHaveLength(2);
      receive(end('completed'));
      expect(events.at(-1)).toEqual({ type: 'end', interrupted: false });
    });

    it('2つ聞かれたら、2つとも答えるまで終わりを知らせない', async () => {
      const session = await begin('default');
      receive(aside);
      const first = asked();
      receive(item('completed', { type: 'agentMessage', id: 'call_2', text: '', questions }));
      const second = asked();
      expect(second).not.toBe(first);
      session.answer(first, reply);
      await settle();
      receive(end('completed'));
      expect(events.some((e) => e.type === 'end')).toBe(false);
      session.answer(second, reply);
      await settle();
      expect(starts()).toHaveLength(2);
      receive(end('completed'));
      expect(events.filter((e) => e.type === 'end')).toHaveLength(1);
    });

    it('届かなかった答えが2つあれば、2つとも送り直す', async () => {
      results['turn/steer'] = new Error('no active turn');
      const session = await begin('default');
      receive(aside);
      session.answer(asked(), reply);
      const other = [{ title: '形は?', options: ['丸'] }];
      receive(item('completed', { type: 'agentMessage', id: 'c2', text: '', questions: other }));
      session.answer(asked(), { kind: 'question', answers: { '0': ['丸'] } });
      receive(end('completed'));
      await settle();
      expect(starts()).toHaveLength(2);
      const { input } = starts()[1]?.['params'] as { input: { text: string }[] };
      expect(input[0]?.text).toContain('色は? → 赤');
      expect(input[0]?.text).toContain('形は? → 丸');
    });

    it('答えを待つ間にCodexが自分から続けたら、その作業の途中へ答える', async () => {
      const session = await begin('default');
      receive(aside);
      const id = asked();
      receive(end('completed'), note('turn/started', { turn: { id: 'turn2' } }));
      expect(session.answer(id, reply)).toBe(true);
      await settle();
      expect(params('turn/steer')).toMatchObject({ expectedTurnId: 'turn2' });
      expect(starts()).toHaveLength(1);
      expect(events.some((e) => e.type === 'end')).toBe(false);
      receive(note('turn/completed', { turn: { id: 'turn2', status: 'completed', error: null } }));
      expect(events.at(-1)).toEqual({ type: 'end', interrupted: false });
    });

    it('届かなかったと分かる前に次の作業が始まっていたら、その終わりに送り直す', async () => {
      results['turn/steer'] = new Error('no active turn');
      const session = await begin('default');
      receive(aside);
      session.answer(asked(), reply);
      receive(end('completed'), note('turn/started', { turn: { id: 'turn2' } }));
      await settle();
      expect(starts()).toHaveLength(1);
      receive(note('turn/completed', { turn: { id: 'turn2', status: 'completed', error: null } }));
      await settle();
      expect(starts()).toHaveLength(2);
    });

    it('答えずに中断できる', async () => {
      const session = await begin('default');
      receive(aside, end('completed'));
      session.interrupt();
      expect(events.at(-1)).toEqual({ type: 'end', interrupted: true });
    });

    it.each(['先', '後'])(
      '途中へ送れなかった答えを、終わりの後に送り直す（失敗が%s）',
      async (order) => {
        results['turn/steer'] = new Error('no active turn');
        const session = await begin('default');
        receive(aside);
        session.answer(asked(), reply);
        if (order === '先') await settle();
        receive(end('completed'));
        await settle();
        expect(starts()).toHaveLength(2);
        expect(events.some((e) => e.type === 'end' || e.type === 'failure')).toBe(false);
      },
    );
  });

  it('下位のエージェントの変更も中身を見せ、親が終わったら断る', async () => {
    await begin('default');
    const changes = [{ path: '/work/a', kind: { type: 'add' }, diff: '+x' }];
    const sub = (message: Raw): Raw => ({
      ...message,
      params: { ...(message['params'] as Raw), threadId: 'th2' },
    });
    receive(
      sub(item('started', { type: 'fileChange', id: 'f', changes })),
      sub(request(7, 'item/fileChange/requestApproval', { itemId: 'f' })),
    );
    expect(events).toMatchObject([{ type: 'permission', detail: '作成: a\n+x' }]);
    receive(end('completed'));
    expect(answerTo(7)).toMatchObject({ result: { decision: 'decline' } });
  });

  it('終わりと重なって断られた中断は、失敗にしない', async () => {
    results['turn/interrupt'] = new Error('no active turn to interrupt');
    const session = await begin('default');
    session.interrupt();
    await settle();
    expect(events).toEqual([]);
    expect(run().isStopped).toBe(false);
  });

  it('通信先の許可や、広げる範囲を省かずに見せる', async () => {
    await begin('default');
    const method = 'item/commandExecution/requestApproval';
    receive(
      request(1, method, { command: null, networkApprovalContext: { host: 'example.com' } }),
      request(2, method, { command: 'ls', additionalPermissions: { network: { enabled: true } } }),
    );
    expect(events[0]).toMatchObject({ detail: expect.stringContaining('example.com') });
    expect(events[1]).toMatchObject({ detail: expect.stringMatching(/広げる範囲[^]*enabled/) });
  });

  it('Codexが取り下げた要求には答えられない。知らない要求にも応える', async () => {
    const session = await begin('default');
    receive(request(5, 'item/commandExecution/requestApproval', command));
    const id = asked();
    receive(note('serverRequest/resolved', { requestId: 5 }), request(6, 'new/thing', {}));
    expect(events.at(-1)).toEqual({ type: 'withdrawn', requestId: id });
    expect(session.answer(id, { kind: 'permission', allow: true })).toBe(false);
    expect(answerTo(6)).toHaveProperty('error');
  });
});

it('Codexの記録から、送った文が残っているかを確かめる', async () => {
  const home = temporaryDir();
  vi.stubEnv('CODEX_HOME', home);
  const folder = join(home, 'sessions/2026/12/30');
  mkdirSync(folder, { recursive: true });
  const line = (role: string, text: string) =>
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role, content: [{ text }] },
    });
  const log = [line('user', 'はい［印］'), line('assistant', '［別］'), '{"type":"resp［切］'];
  writeFileSync(join(folder, 'rollout-2026-12-30T00-00-00-th1.jsonl'), log.join('\n'));
  const provider = codexProvider({ command: () => 'codex', folder: '', hook: '' });
  const ask = (ref: string, marker: string) =>
    provider.wasDelivered({ cwd: '/work', ref, marker, requestId: 'x' });
  expect(await ask('th1', '［印］')).toBe('delivered');
  expect(await ask('th1', '［別］')).toBe('missing');
  expect(await ask('th1', '［切］')).toBe('missing');
  expect(await ask('th2', '［印］')).toBe('unknown');
});

it('使えるCLIの一覧に入っている', () => {
  expect([...createProviders(() => undefined, { folder: '', script: '' }).keys()]).toEqual(
    expect.arrayContaining(['claude', 'codex', 'antigravity']),
  );
});

describe('Codexの題', () => {
  const light = { data: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6-luna' }, { id: 'gpt-5.6-luna' }] };
  const side = (method: string, more: Raw): Raw => ({
    method,
    params: { threadId: 'side', ...more },
  });
  const answer = (text: string): void =>
    receive(
      side('thread/status/changed', { status: { type: 'active' } }),
      side('item/started', { item: { type: 'commandExecution', id: 'c' } }),
      side('item/completed', { item: { type: 'agentMessage', id: 'a', text } }),
      side('turn/completed', { turn: { id: 't', status: 'completed' } }),
    );
  async function ask(): Promise<{ session: AgentSession; title: Promise<string | undefined> }> {
    results['config/read'] = { config: { mcp_servers: { own: {} } } };
    results['model/list'] = light;
    const session = await begin('default');
    receive(end('completed'));
    results['thread/start'] = { thread: { id: 'side' } };
    const title = session.title?.('索引を作って') ?? Promise.resolve(undefined);
    await settle();
    return { session, title };
  }

  it('残らない会話で、道具を使えない形にして、軽いモデルに1回だけ頼む', async () => {
    const { session, title } = await ask();
    const start = run().sent.findLast((m) => m['method'] === 'thread/start')?.['params'] as Raw;
    expect(start).toMatchObject({
      ephemeral: true,
      model: 'gpt-6-luna',
      approvalPolicy: 'never',
      sandbox: 'read-only',
      config: {
        mcp_servers: { own: { enabled: false } },
        features: { shell_tool: false, hooks: false, plugins: false, apps: false },
      },
    });
    const turn = run().sent.findLast((m) => m['method'] === 'turn/start')?.['params'] as Raw;
    expect(turn['threadId']).toBe('side');
    expect(JSON.stringify(turn['input'])).toContain('索引を作って');
    const before = events.length;
    receive({
      id: 77,
      method: 'item/tool/requestUserInput',
      params: { threadId: 'side', questions: [] },
    });
    expect(answerTo(77)).toMatchObject({ error: {} });
    answer('{"title":"索引の作成"}');
    expect(await title).toBe('索引の作成');
    // 題のための会話は、応答にも裏の作業の数にも出さない
    expect(events).toHaveLength(before);
    expect(session.backgroundCount()).toBe(0);
  });

  it('決めた形で返らなければ、題を付けない', async () => {
    const { title } = await ask();
    answer('索引の');
    expect(await title).toBeUndefined();
  });

  it('軽いモデルが無ければ、重いモデルでは作らない', async () => {
    results['model/list'] = { data: [{ id: 'gpt-6.3-astra' }] };
    const session = await begin('default');
    const count = run().sent.filter((m) => m['method'] === 'thread/start').length;
    expect(await session.title?.('依頼')).toBeUndefined();
    expect(run().sent.filter((m) => m['method'] === 'thread/start')).toHaveLength(count);
  });
});

it('Codexが返したモデルと権限を知らせる', async () => {
  await begin('default');
  await begin('plan');
  expect(profiles).toEqual([
    { type: 'profile', permission: 'read-only・on-request' },
    { type: 'profile', permission: `${PROFILE}・on-request` },
  ]);
});

describe('Codexの応答中の追加の指示', () => {
  const heard = (clientId: string): Raw =>
    item('completed', { type: 'userMessage', id: 'u', clientId });

  it('動いている応答へ番号を付けて送り、Codexが読んだら届いたと知らせる', async () => {
    const session = await begin('default');
    expect(begins).toHaveLength(1);
    expect(session.tell('t1', '急ぎ')).toBe(true);
    expect(params('turn/steer')).toMatchObject({
      expectedTurnId: 'turn1',
      clientUserMessageId: 't1',
      input: [{ type: 'text', text: '急ぎ' }],
    });
    await settle();
    expect(events).toEqual([]);
    receive(heard('t1'), heard('t1'));
    expect(events).toEqual([{ type: 'told', id: 't1', isRead: true }]);
  });

  it('終わりと重なって断られたら、読まれなかったと知らせる', async () => {
    results['turn/steer'] = new Error('no active turn');
    const session = await begin('default');
    session.tell('t1', '急ぎ');
    await settle();
    expect(events).toEqual([{ type: 'told', id: 't1', isRead: false }]);
  });

  it('応答が終わった後は、受け取らない', async () => {
    const session = await begin('default');
    receive(end('completed'));
    expect(session.tell('t1', '急ぎ')).toBe(false);
    expect(params('turn/steer')).toEqual({});
  });
});

describe('Codexの画像と`/`コマンド', () => {
  const images = [{ path: '/images/a.png', type: 'image/png' }];
  const local = { type: 'localImage', path: '/images/a.png' };
  const skills = [
    { name: 'deploy', path: '/s/deploy/SKILL.md', enabled: true },
    { name: 'off', path: '/s/off/SKILL.md', enabled: false },
  ];
  beforeEach(() => void (results['skills/list'] = { data: [{ cwd: '/work', skills }] }));
  const say = async (text: string, withImages = false): Promise<AgentSession> => {
    const session = open('default');
    session.send(text, 'default', undefined, withImages ? images : []);
    await settle();
    return session;
  };
  const input = (): unknown => params('turn/start')['input'];

  it('画像は、始めの発言にも、応答の途中へ伝える物にも、場所を付ける', async () => {
    const session = await say('見て', true);
    expect(input()).toEqual([{ type: 'text', text: '見て', text_elements: [] }, local]);
    session.tell('t1', 'これも', images);
    expect(params('turn/steer')['input']).toEqual([
      { type: 'text', text: 'これも', text_elements: [] },
      local,
    ]);
  });

  it('`/名前`がskillなら、引数と画像ごとCodexの呼び方に直す', async () => {
    await say('/deploy 本番', true);
    expect(input()).toEqual([
      { type: 'text', text: '$deploy 本番', text_elements: [] },
      local,
      { type: 'skill', name: 'deploy', path: '/s/deploy/SKILL.md' },
    ]);
  });

  it.each(['/off 本番', '/nothing', '/home/me/a.ts を見て'])(
    '使えるskillでなければ、書いたとおりに渡す: %s',
    async (text) => {
      await say(text);
      expect(input()).toEqual([{ type: 'text', text, text_elements: [] }]);
    },
  );

  it('`/compact`は要約の操作にし、発言としては送らない', async () => {
    const session = await say('/compact');
    expect(params('thread/compact/start')).toEqual({ threadId: 'th1' });
    expect(input()).toBeUndefined();
    expect(session.hasUnread?.()).toBe(false);
    receive(
      note('turn/started', { turn: { id: 'turn1' } }),
      item('completed', { type: 'contextCompaction', id: 'c' }),
      end('completed'),
    );
    expect(events).toMatchObject([
      { type: 'tool', id: 'c', title: '会話を要約して縮めた', status: 'done' },
      { type: 'end', interrupted: false },
    ]);
  });

  it('`/compact`に付けた文と画像は消えるので、送る前に断る', () => {
    const { whyNotSay } = codexProvider({ command: () => 'codex', folder: '', hook: '' });
    expect(whyNotSay?.('/compact', 0)).toBeUndefined();
    expect(whyNotSay?.('/compact 要点', 0)).toContain('付けられない');
    expect(whyNotSay?.('/compact', 1)).toContain('付けられない');
    expect(whyNotSay?.('/deploy 本番', 1)).toBeUndefined();
  });

  it('skillの一覧を読めなければ、コマンドを文として送らず、失敗を知らせる', async () => {
    results['skills/list'] = new Error('broken');
    await say('/deploy 本番');
    expect(input()).toBeUndefined();
    expect(events).toMatchObject([{ type: 'failure', message: expect.stringContaining('broken') }]);
  });
});

describe('Codexの残量と下位のエージェント', () => {
  const activity = (kind: string, thread = 'th2', path = '/root/reader'): Raw =>
    item('started', { type: 'subAgentActivity', kind, agentThreadId: thread, agentPath: path });
  const childTurn = (status: string): Raw => ({
    method: 'turn/completed',
    params: { threadId: 'th2', turn: { id: 'c1', status } },
  });
  const states = () => events.flatMap((e) => (e.type === 'agent' ? [`${e.name}:${e.status}`] : []));

  it('最後の1回の量を残量にし、利用者が決めた要約の量を上限と分けて返す', async () => {
    results['config/read'] = { config: { model_auto_compact_token_limit: 90 } };
    await begin('default');
    const tokenUsage = {
      ...{ total: { totalTokens: 500 }, last: { totalTokens: 40 } },
      modelContextWindow: 100,
    };
    receive(note('thread/tokenUsage/updated', { tokenUsage }));
    expect(events.at(-1)).toEqual({ type: 'context', used: 40, compactAt: 90, max: 100 });
    const before = events.length;
    receive({ method: 'thread/tokenUsage/updated', params: { threadId: 'th2', tokenUsage } });
    expect(events).toHaveLength(before);
  });

  it('始まりと終わりを、同じ物は1回だけ知らせる', async () => {
    await begin('default');
    receive(activity('started'), activity('started'), activity('interacted'));
    receive(activity('completed'), childTurn('completed'));
    expect(states()).toEqual(['reader:running', 'reader:done']);
  });

  it.each([
    ['interrupted', 'stopped'],
    ['failed', 'failed'],
  ])('エージェントの会話が%sで終われば、%sと知らせる', async (status, expected) => {
    await begin('default');
    receive(activity('started'), childTurn(status));
    expect(states()).toEqual(['reader:running', `reader:${expected}`]);
  });

  it('知らない会話と、親の会話そのものは、エージェントにしない', async () => {
    await begin('default');
    receive(childTurn('completed'), activity('started', 'th1', '/root'));
    expect(states()).toEqual([]);
  });

  it('エージェントの会話に届いた許可の要求に、名前を添える', async () => {
    await begin('default');
    receive(activity('started'));
    const params = { threadId: 'th2', itemId: 'c', command: 'touch a', cwd: '/work' };
    receive({ id: 9, method: 'item/commandExecution/requestApproval', params });
    expect(events.at(-1)).toMatchObject({ type: 'permission', agent: 'reader' });
    const questions = [{ id: 'q', question: '色は?', isSecret: false, options: [] }];
    receive({
      ...{ id: 10, method: 'item/tool/requestUserInput' },
      params: { threadId: 'th2', questions },
    });
    expect(events.at(-1)).toMatchObject({ type: 'question', agent: 'reader' });
  });

  it('権限を変えてCLIを開き直すと、動いていたエージェントは止めたと知らせる', async () => {
    const session = await begin('default');
    receive(activity('started'));
    session.send('任せる', 'edit');
    expect(states()).toEqual(['reader:running', 'reader:stopped']);
  });
});

describe('会話間のツール', () => {
  const ARGS = { to: 'c2', body: '型を変えた', expectReply: false };
  const elicit = (tool_name: string, serverName = 'task-messaging'): Raw =>
    request(9, 'mcpServer/elicitation/request', {
      ...{ serverName, message: '使う？' },
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name, tool_params: ARGS },
    });

  it.each([
    ['default', undefined, 'thread/start'],
    ['default', 'th1', 'thread/resume'],
    ['plan', undefined, 'thread/start'],
  ] as const)('%sの会話を開くとき、送信だけを聞く設定で受け口を渡す', async (mode, ref, method) => {
    tools = new FakeTools();
    results['config/read'] = { config: { mcp_servers: { mine: { command: 'x' } } } };
    open(mode, ref);
    await settle();
    const config = params(method)['config'] as { mcp_servers: Raw };
    const { mcp_servers: servers } = config;
    expect(servers['task-messaging']).toEqual({
      url: 'http://127.0.0.1:1/mcp',
      http_headers: { Authorization: 'Bearer fake' },
      default_tools_approval_mode: 'approve',
      // 利用者の確認を待つ間に、CLIの側で打ち切らせない
      tool_timeout_sec: 300,
      tools: { send_message: { approval_mode: 'prompt' } },
    });
    // 計画中に利用者のMCPへ掛ける制限は、そのまま残る
    expect('mine' in servers).toBe(mode === 'plan');
    expect('permissions' in config).toBe(mode === 'plan');
  });

  const serversIn = (method = 'thread/start'): Record<string, Raw> =>
    (params(method)['config'] as { mcp_servers: Record<string, Raw> }).mcp_servers;
  const HTTP = {
    url: 'http://127.0.0.1:1/mcp/browser',
    http_headers: { Authorization: 'Bearer fake' },
    startup_timeout_sec: 130,
  };

  it.each([
    ['thread/start', undefined],
    ['thread/resume', 'th1'],
  ])('都度起動のMCPサーバーは、聞かずに通す指定を付けずに渡す（%s）', async (method, ref) => {
    [tools, servers] = [new FakeTools(), new FakeServers(['browser', 'graph'])];
    open('default', ref);
    await settle();
    expect(Object.keys(serversIn(method))).toEqual(['task-messaging', 'browser', 'graph']);
    expect(serversIn(method)['browser']).toEqual(HTTP);
    expect(serversIn(method)['graph']).toMatchObject({ url: 'http://127.0.0.1:1/mcp/graph' });
  });

  it.each([
    ['command', { command: 'npx', args: ['x'], env_vars: ['A'], url: null }, { command: 'npx' }],
    [
      'url',
      { url: 'https://x.test/mcp', bearer_token_env_var: 'T', http_headers: { A: 'b' } },
      { url: 'https://x.test/mcp' },
    ],
    ['切ってある', { command: 'npx', enabled: false }, { command: 'npx' }],
  ])(
    '利用者の登録（%s）に同じ名前があれば、登録を止め、許可と制限を写した別の名前で渡す',
    async (_, connection, kept) => {
      servers = new FakeServers(['browser', 'graph']);
      const limits = {
        default_tools_approval_mode: 'prompt',
        tools: { browser_click: { approval_mode: 'approve' } },
        enabled_tools: ['browser_click'],
        disabled_tools: ['browser_close'],
        tool_timeout_sec: 30,
        some_new_limit: true,
      };
      const registered = { cwd: '/x', ...connection, ...limits, startup_timeout_sec: 5 };
      results['config/read'] = { config: { mcp_servers: { browser: registered } } };
      await begin('default');
      // つなぎ方が片方だけなら、どの層の登録と混ざっても読める
      expect(serversIn()).toEqual({
        browser: { ...kept, enabled: false },
        browser_on_demand: { ...HTTP, ...limits },
        graph: { ...HTTP, url: 'http://127.0.0.1:1/mcp/graph' },
      });
      results['config/read'] = {
        config: { mcp_servers: { browser: { ...registered, startup_timeout_sec: 500 } } },
      };
      await begin('default');
      expect(serversIn()['browser_on_demand']).toMatchObject({ startup_timeout_sec: 500 });
    },
  );

  it.each([
    ['道具の名前', { matcher: '^mcp__browser__click$' }, true],
    ['サーバーの名前だけ', { matcher: '.*browser.*' }, true],
    ['MCPの道具の全部', { matcher: 'mcp__.*' }, true],
    ['登録の道具を動かすフック', { matcher: null, server: 'browser' }, true],
    ['切ってあるフック', { matcher: 'mcp__browser__.*', enabled: false }, false],
    ['ほかの道具', { matcher: 'Bash' }, false],
    ['条件なし', { matcher: null }, false],
  ])(
    '登録の名前に頼るフックがあれば、登録のほうを使わせて知らせる（%s）',
    async (_, hook, isKept) => {
      servers = new FakeServers(['browser', 'graph']);
      results['config/read'] = { config: { mcp_servers: { browser: { command: 'x' } } } };
      results['hooks/list'] = { data: [{ hooks: [{ key: 'k', enabled: true, ...hook }] }] };
      await begin('default');
      expect(Object.keys(serversIn())).toEqual(
        isKept ? ['graph'] : ['browser', 'browser_on_demand', 'graph'],
      );
      expect(servers.told).toEqual(isKept ? [expect.stringContaining('（browser）')] : []);
    },
  );

  it('登録が無ければ、フックの条件に名前があっても、同じ名前で渡す', async () => {
    servers = new FakeServers(['browser']);
    results['hooks/list'] = {
      data: [{ hooks: [{ key: 'k', enabled: true, matcher: 'mcp__browser__.*' }] }],
    };
    await begin('default');
    expect(Object.keys(serversIn())).toEqual(['browser']);
    expect(servers.told).toEqual([]);
  });

  it('受け口の別の名前は、登録とも、ほかの都度起動のサーバーとも重ねない', async () => {
    servers = new FakeServers(['browser', 'browser_on_demand_']);
    const own = { command: 'x' };
    const config = { mcp_servers: { browser: own, browser_on_demand: own } };
    results['config/read'] = { config };
    await begin('default');
    expect(serversIn()).toEqual({
      browser: { ...own, enabled: false },
      browser_on_demand__: HTTP,
      browser_on_demand_: { ...HTTP, url: 'http://127.0.0.1:1/mcp/browser_on_demand_' },
    });
  });

  it('計画中は、都度起動のMCPサーバーの道具も、許してある物を含めて聞かせる', async () => {
    [tools, servers] = [new FakeTools(), new FakeServers(['browser', 'graph'])];
    const registered = {
      ...{ command: 'x', default_tools_approval_mode: 'approve', enabled_tools: ['click'] },
      tools: { click: { approval_mode: 'approve' } },
    };
    results['config/read'] = { config: { mcp_servers: { browser: registered } } };
    await begin('plan');
    expect(serversIn()['browser']).toEqual({ command: 'x', enabled: false });
    expect(serversIn()['browser_on_demand']).toEqual({
      ...{ ...HTTP, default_tools_approval_mode: 'writes', enabled_tools: ['click'] },
      tools: { click: { approval_mode: 'writes' } },
    });
    expect(serversIn()['graph']).toMatchObject({ default_tools_approval_mode: 'writes' });
  });

  it('都度起動のMCPサーバーの道具は、会話間のツールと違い、利用者に聞く', async () => {
    [tools, servers] = [new FakeTools(), new FakeServers()];
    await begin('default');
    receive(elicit('list_sessions', 'browser'));
    expect(events.at(-1)).toMatchObject({ type: 'permission' });
    expect(answerTo(9)).toBeUndefined();
  });

  it('送信は利用者に聞き、許可したときだけ1回分を通す', async () => {
    tools = new FakeTools();
    const session = await begin('default');
    receive(elicit('send_message'));
    expect(events.at(-1)).toMatchObject({
      ...{ type: 'permission', detail: '型を変えた', isSpeaking: true },
    });
    session.answer(asked(), { kind: 'permission', allow: false });
    expect(answerTo(9)).toMatchObject({ result: { action: 'decline' } });
    expect(tools.permits).toEqual([]);
    receive(elicit('send_message'));
    session.answer(asked(), { kind: 'permission', allow: true });
    expect(answerTo(9)).toMatchObject({ result: { action: 'accept' } });
    expect(tools.permits).toEqual([ARGS]);
  });

  it('許してある送信は聞かずに通し、ほかのMCPは今までどおり聞く', async () => {
    tools = new FakeTools();
    tools.isAllowed = true;
    await begin('default');
    receive(elicit('send_message'));
    expect(answerTo(9)).toMatchObject({ result: { action: 'accept' } });
    expect(events).toEqual([]);
    receive(elicit('send_message', 'mine'));
    expect(events.at(-1)).toMatchObject({ type: 'permission', title: 'mine: send_message' });
    expect(events.at(-1)).not.toHaveProperty('isSpeaking');
  });

  it.each([
    [{ status: 'failed', error: { message: '枠が無い' } }, '途中まで', '枠が無い'],
    [{ status: 'interrupted' }, '途中まで', '答えを返さなかった'],
    [{ status: 'completed' }, '', '答えを返さなかった'],
  ])('質問の応答が終わりまで行かないか、空なら、答えにしない %j', async (turn, said, reason) => {
    results['thread/fork'] = { thread: { id: 'th9' } };
    const connect = (line: LineProcessOptions) => ({
      send: (message: unknown): boolean => {
        const { id, method } = message as { id?: number; method: string };
        if (id === undefined) return true;
        queueMicrotask(() => {
          line.onMessage({ id, result: results[method] ?? {} });
          if (method !== 'turn/start') return;
          const item = { type: 'agentMessage', text: said };
          const threadId = 'th9';
          line.onMessage({ method: 'item/completed', params: { threadId, item } });
          line.onMessage({ method: 'turn/completed', params: { threadId, turn } });
        });
        return true;
      },
      stop: () => undefined,
    });
    const provider = codexProvider({
      folder: temporaryDir(),
      hook: '',
      command: () => 'codex',
      connect,
    });
    const query = { cwd: '/work', ref: 'th1', question: '型は？' };
    await expect(provider.ask?.(query)).rejects.toThrow(reason);
  });

  it('質問は、道具を止めた、残らない複製にする', async () => {
    results['config/read'] = { config: { mcp_servers: { mine: { command: 'x' } } } };
    results['thread/fork'] = { thread: { id: 'th9' } };
    const connect = (line: LineProcessOptions) => {
      const it: Run = { line, sent: [], isStopped: false };
      runs.push(it);
      const send = (message: unknown): boolean => {
        const { id, method } = message as { id?: number; method: string };
        it.sent.push(message as Raw);
        if (id === undefined) return true;
        queueMicrotask(() => {
          line.onMessage({ id, result: results[method] ?? {} });
          if (method !== 'turn/start') return;
          const say = (threadId: string, text: string): void =>
            line.onMessage({
              method: 'item/completed',
              params: { threadId, item: { type: 'agentMessage', text } },
            });
          say('th9', 'Peer型');
          say('other', '別の会話の文');
          const turn = { status: 'completed' };
          line.onMessage({ method: 'turn/completed', params: { threadId: 'th9', turn } });
        });
        return true;
      };
      return { send, stop: () => void (it.isStopped = true) };
    };
    const provider = codexProvider({
      folder: temporaryDir(),
      hook: '',
      command: () => 'codex',
      connect,
    });
    expect(await provider.ask?.({ cwd: '/work', ref: 'th1', question: '型は？' })).toBe('Peer型');
    expect(params('thread/fork')).toMatchObject({
      ...{ threadId: 'th1', ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only' },
      config: { mcp_servers: { mine: { enabled: false } }, features: { shell_tool: false } },
    });
    expect(params('turn/start')['threadId']).toBe('th9');
    expect(run().isStopped).toBe(true);
  });
});

describe('Codexの画像の生成', () => {
  const made = (more: Raw = {}): Raw => ({
    ...{ type: 'imageGeneration', id: 'ig1', status: 'completed', revisedPrompt: '青い丸' },
    ...{ result: picture().toString('base64'), savedPath: '/gen/a.png', failure: null },
    ...more,
  });
  const began = made({ status: 'in_progress', revisedPrompt: null, result: '', savedPath: null });
  const tool = { type: 'tool', id: 'ig1', title: '画像の生成' };

  it('作っている間は道具として出し、できたら画像を出す。中身は道具に残さない', async () => {
    await begin('default');
    receive(item('started', began));
    expect(events).toEqual([{ ...tool, status: 'running' }]);
    receive(item('completed', made()));
    expect(events.slice(1)).toEqual([
      { ...tool, detail: '青い丸', status: 'done' },
      { type: 'image', id: 'ig1:image', source: { data: picture() }, title: '青い丸' },
    ]);
  });

  it('中身が届かなければ、Codexが置いたファイルを使う', async () => {
    await begin('default');
    receive(item('completed', made({ result: '' })));
    expect(events.at(-1)).toMatchObject({ type: 'image', source: { path: '/gen/a.png' } });
  });

  it.each([
    [
      '枠が無い',
      { status: 'failed', failure: { type: 'usageLimitExceeded', limitId: 'i', resetsAt: null } },
      'Codexの利用枠が残っていない',
    ],
    ['理由の無い失敗', { status: 'failed' }, '理由は不明'],
    ['画像の無い終わり', { savedPath: null }, '画像が無い'],
  ])('%sなら、道具の失敗として理由を出す', async (_, more, reason) => {
    await begin('default');
    receive(item('completed', made({ result: '', ...more })));
    expect(events).toEqual([
      { ...tool, detail: '青い丸', status: 'failed', output: expect.stringContaining(reason) },
    ]);
  });
});

describe('Codexの使った量', () => {
  /** [入力, うちキャッシュ読み, キャッシュ書き, 出力] */
  type Row = [number, number, number, number];
  const counts = ([inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens]: Row) => ({
    ...{ inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens },
  });
  const used = (total: Row, last: Row, turnId = 'turn1', threadId = 'th1'): Raw => ({
    method: 'thread/tokenUsage/updated',
    params: { threadId, turnId, tokenUsage: { total: counts(total), last: counts(last) } },
  });
  const spent = () => events.filter((each) => each.type === 'spent');
  const tokens = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
    ...{ input, cacheRead, cacheWrite, output },
  });
  const turn = (method: string, threadId: string, id: string): Raw => ({
    method,
    params: { threadId, turn: { id, status: 'completed' } },
  });

  it('応答中の知らせのたびに増えた分を数え、入力からキャッシュ読みを引く', async () => {
    await begin('default');
    receive(used([100, 60, 5, 10], [100, 60, 5, 10]), used([250, 180, 5, 30], [1, 1, 1, 1]));
    expect(spent()).toEqual([
      { type: 'spent', models: [{ model: '', ...tokens(40, 60, 5, 10) }] },
      { type: 'spent', models: [{ model: '', ...tokens(30, 120, 0, 20) }] },
    ]);
  });

  it('開き直したときに送り直す累計は数えず、次の差の元にする', async () => {
    const session = open('default', 'th1');
    await settle();
    receive(used([1000, 0, 0, 100], [50, 0, 0, 5], 'old'));
    session.send('続けて', 'default');
    await settle();
    // 応答が始まった後に届いても、前の応答の番号なら数えない
    receive(used([1000, 0, 0, 100], [50, 0, 0, 5], 'old'));
    expect(spent()).toEqual([]);
    receive(used([1010, 0, 0, 102], [3, 0, 0, 1]));
    expect(spent()).toMatchObject([{ models: [tokens(10, 0, 0, 2)] }]);
  });

  it('前の累計を知らないまま届いたか、累計が減ったら、最後の1回の分を数える', async () => {
    await begin('default');
    receive(used([1000, 0, 0, 100], [50, 0, 0, 5]), used([20, 0, 0, 200], [20, 0, 0, 2]));
    expect(spent()).toMatchObject([
      { models: [tokens(50, 0, 0, 5)] },
      { models: [tokens(20, 0, 0, 2)] },
    ]);
  });

  it('下位のエージェントの分も足す。モデルは、分かればその名前にする', async () => {
    await begin('default');
    const child = { type: 'subAgentActivity', kind: 'started', agentPath: '/root/a' };
    receive(
      item('started', { ...child, id: 'c', agentThreadId: 'th2', model: 'light' }),
      turn('turn/started', 'th2', 't2'),
      used([10, 0, 0, 1], [10, 0, 0, 1], 't2', 'th2'),
      turn('turn/started', 'th3', 't3'),
      used([7, 0, 0, 1], [7, 0, 0, 1], 't3', 'th3'),
      used([5, 0, 0, 1], [5, 0, 0, 1]),
    );
    expect(spent()).toMatchObject([
      { models: [{ model: 'light', input: 10 }] },
      { models: [{ model: '', input: 7 }] },
      { models: [{ model: '', input: 5 }] },
    ]);
    expect(spent().some((each) => 'purpose' in each)).toBe(false);
  });

  it('題の分は、目的と、頼んだモデルを付ける', async () => {
    results['model/list'] = { data: [{ id: 'gpt-6-luna' }] };
    const session = await begin('default');
    receive(end('completed'));
    results['thread/start'] = { thread: { id: 'side' } };
    void session.title?.('索引を作って');
    await settle();
    receive(
      turn('turn/started', 'side', 't9'),
      used([9, 4, 0, 1], [9, 4, 0, 1], 't9', 'side'),
      turn('turn/completed', 'side', 't9'),
    );
    expect(spent()).toEqual([
      { type: 'spent', purpose: 'title', models: [{ model: 'gpt-6-luna', ...tokens(5, 4, 0, 1) }] },
    ]);
  });

  it.each<[string, (session: AgentSession) => void]>([
    ['応答が終わった', () => receive(turn('turn/completed', 'side', 't9'))],
    ['止める', (session) => session.beforeStop?.()],
    ['権限を変えてCLIを作り直す', (session) => session.send('計画して', 'plan')],
  ])(
    '題の量が届かないまま%sとき、分からない1件を、目的を付けて1回だけ知らせる',
    async (_, finish) => {
      results['model/list'] = { data: [{ id: 'gpt-6-luna' }] };
      const session = await begin('default');
      receive(end('completed'));
      results['thread/start'] = { thread: { id: 'side' } };
      void session.title?.('索引を作って')?.catch(() => undefined);
      await settle();
      receive(turn('turn/started', 'side', 't9'));
      const unknown = { model: 'gpt-6-luna', isUnknown: true };
      finish(session);
      expect(spent()).toEqual([{ type: 'spent', purpose: 'title', models: [unknown] }]);
      session.beforeStop?.();
      expect(spent()).toHaveLength(1);
    },
  );

  it.each([
    ['複製への質問は、複製の応答の分だけを、答えられなくても数える', true],
    ['複製への質問の量が届かなければ、分からないと知らせる', false],
  ])('%s', async (_, isTold) => {
    results['thread/fork'] = { thread: { id: 'th9' }, model: 'm9' };
    const connect = (line: LineProcessOptions) => ({
      send: (message: unknown): boolean => {
        const { id, method } = message as { id?: number; method: string };
        if (id === undefined) return true;
        queueMicrotask(() => {
          line.onMessage({ id, result: results[method] ?? {} });
          if (method === 'thread/fork') {
            line.onMessage(used([500, 0, 0, 50], [500, 0, 0, 50], 'old', 'th9'));
          }
          if (method !== 'turn/start') return;
          line.onMessage(turn('turn/started', 'th9', 't1'));
          if (isTold) line.onMessage(used([520, 15, 0, 53], [1, 1, 1, 1], 't1', 'th9'));
          line.onMessage(turn('turn/completed', 'th9', 't1'));
        });
        return true;
      },
      stop: () => undefined,
    });
    const provider = codexProvider({
      ...{ folder: temporaryDir(), hook: '', command: () => 'codex', connect },
    });
    const onSpent = vi.fn();
    const query = { cwd: '/work', ref: 'th1', question: '型は？', onSpent };
    await expect(provider.ask?.(query)).rejects.toThrow('答えを返さなかった');
    const told = isTold ? tokens(5, 15, 0, 3) : { isUnknown: true };
    expect(onSpent.mock.calls).toEqual([[[{ model: 'm9', ...told }]]]);
  });
});
