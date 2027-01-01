/** 権限・モデル・深さの切替。CLIごとに、送る物と、画面へ知らせる値を確かめる。 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentProvider, AgentSession } from '../../src/core/agent';
import { antigravityProvider } from '../../src/core/adapters/antigravity';
import { answeredModel } from '../../src/core/adapters/antigravityModels';
import { claudeProvider } from '../../src/core/adapters/claude';
import { codexProvider } from '../../src/core/adapters/codex';
import type { LineProcessOptions } from '../../src/core/lineProcess';
import type { Choice, Mode } from '../../src/shared/model';
import { temporaryDir } from './helpers';

/** Antigravityの記録を置くホーム。場所は読み込みのときに決まるので、先に替える。 */
const home = vi.hoisted(() => {
  const path = `${process.env['TMPDIR'] ?? '/tmp'}/agent-sessions-models-${process.pid}`;
  process.env['HOME'] = path;
  return path;
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

type Raw = Record<string, unknown>;
let sent: Raw[];
let stops: number;
let events: AgentEvent[];
let line: LineProcessOptions;
/** CLIの返事。無ければ返さない。 */
let reply: (message: Raw) => Raw | undefined;

beforeEach(() => {
  [sent, events, stops] = [[], [], 0];
});
const settle = () => new Promise((done) => setTimeout(done, 5));
const receive = (...messages: Raw[]): void => messages.forEach((m) => line.onMessage(m));
const connect = (options: LineProcessOptions) => {
  line = options;
  return {
    send: (message: unknown) => {
      sent.push(message as Raw);
      const answer = reply(message as Raw);
      if (answer !== undefined) queueMicrotask(() => options.onMessage(answer));
      return true;
    },
    stop: () => void (stops += 1),
  };
};
function start(provider: AgentProvider, mode: Mode, resume?: string): AgentSession {
  return provider.start({
    cwd: '/work',
    mode,
    ...(resume === undefined ? {} : { resume }),
    onSession: () => undefined,
    emit: (event) => void events.push(event),
  });
}
const profiles = () => events.filter((event) => event.type === 'profile');
const kinds = () => events.map(({ type }) => type).filter((type) => type !== 'profile');

describe('Claude Code', () => {
  const MODELS = [
    { value: 'default', resolvedModel: 'claude-sonnet-5-6', displayName: 'Default' },
    {
      value: 'opus',
      resolvedModel: 'claude-opus-5-6',
      displayName: 'Opus 5.6',
      description: '難しい仕事',
      supportsEffort: true,
      supportedEffortLevels: ['low', 'max'],
    },
    { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5' },
  ];
  const provider = claudeProvider({ command: () => 'claude', connect });
  let settings: Raw | undefined;
  /** 切替の指示に、すぐ成功を返すか。 */
  let isAccepted: boolean;
  /** CLIへ出した指示。起動の挨拶は除く。 */
  const requests = (): Raw[] =>
    sent
      .filter((m) => m['type'] !== 'control_response')
      .map((m) => (m['type'] === 'user' ? { user: true } : (m['request'] as Raw)))
      .filter((r) => r['subtype'] !== 'initialize');
  const numberOf = (subtype: string): unknown =>
    sent.find((m) => (m['request'] as Raw | undefined)?.['subtype'] === subtype)?.['request_id'];
  const respond = (subtype: string, response: Raw): void =>
    receive({
      type: 'control_response',
      response: { request_id: numberOf(subtype), ...response },
    });
  beforeEach(() => {
    settings = { applied: { model: 'claude-opus-5-6', effort: 'medium' }, effective: {} };
    isAccepted = true;
    reply = ({ request_id, request }) => {
      const subtype = (request as Raw | undefined)?.['subtype'];
      const response =
        subtype === 'initialize'
          ? { models: MODELS }
          : subtype === 'get_settings'
            ? settings
            : isAccepted && /^(set_|apply_)/.test(String(subtype))
              ? {}
              : undefined;
      if (response === undefined) return undefined;
      return { type: 'control_response', response: { subtype: 'success', request_id, response } };
    };
  });

  it('モデルと深さは、変えたときだけ、発言より先に頼む', async () => {
    const session = start(provider, 'default');
    await settle();
    sent = [];
    session.send('1', 'default', { model: 'haiku', effort: 'low' });
    await settle();
    session.send('2', 'default', { model: 'haiku', effort: 'low' });
    session.send('3', 'default', {});
    await settle();
    expect(requests()).toEqual([
      { subtype: 'set_model', model: 'haiku' },
      { subtype: 'apply_flag_settings', settings: { effortLevel: 'low' } },
      { subtype: 'get_settings' },
      { user: true },
      { user: true },
      // CLIの「default」は、利用者の設定のモデルではない
      { subtype: 'set_model', model: 'claude-opus-5-6' },
      { subtype: 'apply_flag_settings', settings: { effortLevel: null } },
      { subtype: 'get_settings' },
      { user: true },
    ]);
  });

  it('選んでいなければ、CLIが使っている物のまま送る', () => {
    start(provider, 'default', 's1').send('続き', 'default');
    expect(requests()).toEqual([{ subtype: 'get_settings' }, { user: true }]);
  });

  it('再開してCLIの設定に任せるときは、設定のモデルが分かってから送る', async () => {
    settings = { applied: { model: 'claude-haiku-5-5' }, effective: { model: 'opus' } };
    const session = start(provider, 'default', 's1');
    session.send('続き', 'default', {});
    expect(requests()).toEqual([{ subtype: 'get_settings' }]);
    expect(session.hasUnread?.()).toBe(true);
    await settle();
    expect(requests().slice(1)).toEqual([
      { subtype: 'set_model', model: 'opus' },
      { subtype: 'get_settings' },
      { user: true },
    ]);
  });

  it('設定を待つ間に中断したら、送らずに、読まれなかったと知らせる', () => {
    settings = undefined;
    const session = start(provider, 'default', 's1');
    session.send('続き', 'default', {});
    session.interrupt();
    expect(kinds()).toEqual(['unread', 'end']);
    respond('get_settings', { subtype: 'success', response: {} });
    expect(requests()).toEqual([{ subtype: 'get_settings' }]);
  });

  it('設定を読めなくても、止めない', () => {
    settings = undefined;
    start(provider, 'default');
    respond('get_settings', { subtype: 'error', error: '知らない' });
    expect([kinds(), stops]).toEqual([[], 0]);
  });

  it.each([
    ['set_permission_mode', 'edit', undefined],
    ['set_model', 'default', { model: 'haiku' }],
    ['apply_flag_settings', 'default', { effort: 'low' }],
  ] as const)('%sが通ってから、発言を渡す', (subtype, mode, choice) => {
    isAccepted = false;
    const session = start(provider, 'default');
    session.send('1', mode, choice);
    const users = () => requests().filter((r) => 'user' in r);
    expect([users(), session.hasUnread?.(), session.tell('t', '追加')]).toEqual([[], true, false]);
    respond(subtype, { subtype: 'success', response: {} });
    expect(users()).toHaveLength(1);
    expect(session.tell('t', '追加')).toBe(true);
  });

  it('権限の切替を断られたら、発言を渡さずに止める', () => {
    isAccepted = false;
    const session = start(provider, 'edit');
    session.send('1', 'default');
    respond('set_permission_mode', { subtype: 'error', error: '知らない' });
    expect(events.at(-1)).toMatchObject({ type: 'failure', fatal: true });
    expect(requests().filter((r) => 'user' in r)).toEqual([]);
    expect([session.hasUnread?.(), stops]).toEqual([true, 1]);
  });

  it('設定のモデルへ戻したいのに設定を読めなければ、渡さずに止める', () => {
    settings = undefined;
    const session = start(provider, 'default', 's1');
    session.send('続き', 'default', {});
    respond('get_settings', { subtype: 'error', error: '壊れている' });
    expect(events.at(-1)).toMatchObject({ message: expect.stringContaining('壊れている') });
    expect(requests()).toEqual([{ subtype: 'get_settings' }]);
    expect([session.hasUnread?.(), stops]).toEqual([true, 1]);
  });

  it('初めに設定を読めなければ、後で選んだモデルを、設定のモデルと取り違えない', async () => {
    const own = settings;
    settings = undefined;
    const session = start(provider, 'default');
    respond('get_settings', { subtype: 'error', error: '壊れている' });
    settings = { applied: { model: 'claude-haiku-5-5' }, effective: {} };
    session.send('1', 'default', { model: 'haiku' });
    await settle();
    settings = own;
    session.send('2', 'default', {});
    expect(events.at(-1)).toMatchObject({ message: expect.stringContaining('壊れている') });
    expect(requests().filter((r) => 'user' in r)).toHaveLength(1);
  });

  it('切替を待つ間に、CLIが自分から始めた応答も中断できる', () => {
    isAccepted = false;
    const session = start(provider, 'edit');
    session.send('1', 'default');
    receive({ type: 'system', subtype: 'init', permissionMode: 'acceptEdits' });
    session.interrupt();
    expect(requests().at(-1)).toEqual({ subtype: 'interrupt' });
    expect(kinds()).toContain('unread');
    // 応答の終わりは、CLIが知らせる
    expect(kinds()).not.toContain('end');
    respond('set_permission_mode', { subtype: 'success', response: {} });
    expect(requests().filter((r) => 'user' in r)).toEqual([]);
  });

  it('CLIが知らない権限へ移っていても、選んだ権限をはっきり指定し直す', () => {
    const session = start(provider, 'default');
    receive({ type: 'system', subtype: 'status', permissionMode: 'auto' });
    session.send('1', 'default');
    expect(requests()).toContainEqual({ subtype: 'set_permission_mode', mode: 'default' });
  });

  it('使えないモデルは、理由を出して止める', () => {
    isAccepted = false;
    const session = start(provider, 'default');
    session.send('1', 'default', { model: 'none' });
    respond('set_model', { subtype: 'error', error: "Model 'none' not found" });
    expect(events.at(-1)).toMatchObject({
      type: 'failure',
      fatal: true,
      message: expect.stringContaining('not found'),
    });
    expect(session.hasUnread?.()).toBe(true);
  });

  it('CLIが決めた深さと、実際に答えたモデルを知らせる', async () => {
    start(provider, 'default');
    await settle();
    const answer = (model: string): Raw => ({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { id: 'm', model, content: [] },
    });
    receive(
      { type: 'system', subtype: 'init', permissionMode: 'acceptEdits', model: 'claude-opus-5-6' },
      answer('claude-opus-5-6'),
      answer('<synthetic>'),
      answer('claude-sonnet-5-6'),
    );
    expect(profiles()).toEqual([
      { type: 'profile', effort: 'medium' },
      { type: 'profile', permission: 'acceptEdits' },
      { type: 'profile', model: 'claude-opus-5-6' },
      { type: 'profile', model: 'claude-sonnet-5-6' },
    ]);
  });

  it('編集を任せる権限を、起動の引数と、途中の切替で渡す', async () => {
    const session = start(provider, 'edit');
    expect(line.args).toEqual(expect.arrayContaining(['--permission-mode', 'acceptEdits']));
    receive({ type: 'system', subtype: 'init', permissionMode: 'acceptEdits' });
    sent = [];
    session.send('1', 'edit');
    session.send('2', 'default');
    await settle();
    session.send('3', 'edit');
    await settle();
    expect(requests()).toEqual([
      { user: true },
      { subtype: 'set_permission_mode', mode: 'default' },
      { user: true },
      { subtype: 'set_permission_mode', mode: 'acceptEdits' },
      { user: true },
    ]);
  });

  it('計画を承認すると、計画の前に選んでいた権限で進める', async () => {
    const session = start(provider, 'plan');
    receive({
      type: 'control_request',
      request_id: 'r',
      request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: {}, tool_use_id: 't' },
    });
    const answer = { kind: 'plan', approve: true, comment: '', text: '', mode: 'edit' } as const;
    session.answer('t', { ...answer, choice: { model: 'haiku' } });
    // 計画を読んでいる間に選んだモデルへ、作業の前に替える
    expect(requests().slice(-2)).toEqual([
      { subtype: 'set_model', model: 'haiku' },
      { subtype: 'get_settings' },
    ]);
    const { response } = sent.at(-1)?.['response'] as Raw;
    expect(response).toMatchObject({
      behavior: 'allow',
      updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
    });
    await settle();
    sent = [];
    session.send('次', 'edit', { model: 'haiku' });
    expect(requests()).toEqual([{ user: true }]);
  });

  it.each([
    ['plan', true],
    ['default', undefined],
  ] as const)('%sの間に聞かれた操作に、計画中の印を付けるか', (mode, isPlanning) => {
    start(provider, mode);
    receive({
      type: 'control_request',
      request_id: 'r',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } },
    });
    const asked = events.at(-1);
    expect(asked?.type).toBe('permission');
    expect(asked?.type === 'permission' ? asked.isPlanning : 'none').toBe(isPlanning);
  });

  it('選べるモデルを、フックを動かさずに読み、CLIを止める', async () => {
    expect(await provider.catalog('/work')).toEqual({
      models: [
        { id: 'opus', name: 'Opus 5.6', note: '難しい仕事', efforts: ['low', 'max'] },
        { id: 'haiku', name: 'Haiku 5.5', efforts: [] },
      ],
      unset: { name: 'Opus 5.6', efforts: ['low', 'max'] },
    });
    expect(line.args.join(' ')).toContain('"disableAllHooks":true');
    expect(line.args).toContain('--no-session-persistence');
    expect(stops).toBe(1);
  });

  it('候補を読む前にCLIが止まったら、理由を投げる', async () => {
    reply = () => undefined;
    const reading = provider.catalog('/work');
    line.onExit({ reason: 'ログインが切れた', code: 1 });
    await expect(reading).rejects.toThrow('ログインが切れた');
  });
});

describe('Codex', () => {
  const levels = (...names: string[]) => names.map((reasoningEffort) => ({ reasoningEffort }));
  const ROWS: Raw[] = [
    {
      id: 'astra',
      displayName: 'Astra',
      description: '賢い',
      isDefault: true,
      supportedReasoningEfforts: levels('low', 'ultra'),
      defaultReasoningEffort: 'low',
    },
    {
      id: 'luna',
      displayName: 'Luna',
      supportedReasoningEfforts: levels('medium', 'high'),
      defaultReasoningEffort: 'medium',
    },
    { id: 'secret', hidden: true },
  ];
  const provider = codexProvider({
    command: () => 'codex',
    hook: '',
    connect,
    get folder() {
      return temporaryDir();
    },
  });
  let config: Raw;
  let opened: Raw;
  const paramsOf = (method: string): Raw[] =>
    sent.filter((m) => m['method'] === method).map((m) => m['params'] as Raw);
  const asked = (): unknown[] =>
    paramsOf('turn/start').map((p) => {
      const settings = (p['collaborationMode'] as Raw)['settings'] as Raw;
      return [settings['model'], settings['reasoning_effort']];
    });
  const note = (method: string, more: Raw): Raw => ({
    method,
    params: { threadId: 'th1', ...more },
  });
  const resultOf = (method: string, params: Raw): Raw => {
    if (method === 'config/read') return { config };
    // 2頁に分かれて届く
    if (method === 'model/list' && params['cursor'] === 'c') return { data: ROWS.slice(1) };
    if (method === 'model/list') return { data: ROWS.slice(0, 1), nextCursor: 'c' };
    if (method === 'skills/list') return { data: [{ cwd: '/work', skills: SKILLS }] };
    if (!method.startsWith('thread/')) return {};
    const type = params['sandbox'] === 'workspace-write' ? 'workspaceWrite' : 'readOnly';
    return {
      thread: { id: 'th1' },
      model: 'before',
      reasoningEffort: 'low',
      approvalPolicy: 'on-request',
      sandbox: { type },
      ...opened,
    };
  };
  beforeEach(() => {
    config = { model: 'luna', model_reasoning_effort: 'high' };
    opened = {};
    reply = ({ id, method, params }) =>
      id === undefined || typeof method !== 'string'
        ? undefined
        : { id, result: resultOf(method, params as Raw) };
  });

  it.each([
    ['default', undefined, 'thread/start', 'read-only'],
    ['edit', undefined, 'thread/start', 'workspace-write'],
    ['default', 'th1', 'thread/resume', 'read-only'],
    ['edit', 'th1', 'thread/resume', 'workspace-write'],
  ] as const)('権限%sを、続き%sの会話でもはっきり指定する', async (mode, ref, method, sandbox) => {
    config = { ...config, sandbox_mode: 'danger-full-access', approval_policy: 'never' };
    start(provider, mode, ref).send('1', mode);
    await settle();
    // Codexは、知らないモードの発言を断る
    expect(paramsOf('turn/start')[0]).toMatchObject({ collaborationMode: { mode: 'default' } });
    expect(paramsOf(method)[0]).toMatchObject({
      sandbox,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
    });
    expect(profiles()).toEqual([{ type: 'profile', permission: `${sandbox}・on-request` }]);
  });

  it.each<[Raw]>([
    [{ sandbox: { type: 'dangerFullAccess' } }],
    [{ approvalPolicy: 'never' }],
    [{ activePermissionProfile: { id: 'mine' } }],
  ])('選んだ権限にならなければ、送らずに止める: %o', async (changed) => {
    opened = changed;
    const session = start(provider, 'default');
    session.send('1', 'default');
    await settle();
    expect(events.at(-1)).toMatchObject({ type: 'failure', fatal: true });
    expect(paramsOf('turn/start')).toEqual([]);
    expect(session.hasUnread?.()).toBe(true);
  });

  it.each<[Choice | undefined, string, string]>([
    [undefined, 'before', 'low'],
    [{}, 'luna', 'high'],
    [{ model: 'astra' }, 'astra', 'low'],
    [{ model: 'astra', effort: 'ultra' }, 'astra', 'ultra'],
    [{ effort: 'medium' }, 'luna', 'medium'],
    // 対応しない深さは、Codexが黙って別の値にする
    [{ model: 'luna', effort: 'ultra' }, 'luna', 'high'],
  ])('選んだ%oを、対応する値に直して発言に付ける', async (choice, model, effort) => {
    start(provider, 'default', 'th1').send('1', 'default', choice);
    await settle();
    expect(asked()).toEqual([[model, effort]]);
  });

  it.each<[Raw, string, string]>([
    [{}, 'astra', 'low'],
    [{ model: 'local', model_reasoning_effort: 'high' }, 'local', 'high'],
  ])('設定が%oなら、その値か、Codexの既定を使う', async (own, model, effort) => {
    config = own;
    start(provider, 'default').send('1', 'default', {});
    await settle();
    expect(asked()).toEqual([[model, effort]]);
  });

  it('途中で変えると、次の発言から効く。会話は開き直さない', async () => {
    const session = start(provider, 'default');
    session.send('1', 'default', {});
    await settle();
    session.send('2', 'default', { model: 'astra' });
    await settle();
    expect(asked()).toEqual([
      ['luna', 'high'],
      ['astra', 'low'],
    ]);
    expect(paramsOf('thread/start')).toHaveLength(1);
  });

  it.each(['gone', 'secret'])('使えないモデル%sは、送る前に理由を出して止める', async (model) => {
    const session = start(provider, 'default');
    session.send('1', 'default', { model });
    await settle();
    expect(events.at(-1)).toMatchObject({
      type: 'failure',
      fatal: true,
      message: expect.stringContaining(model),
    });
    expect(asked()).toEqual([]);
    expect(session.hasUnread?.()).toBe(true);
  });

  it('モデルは、答え始めてから知らせる。答えずに失敗したら知らせない', async () => {
    const session = start(provider, 'default');
    session.send('1', 'default', {});
    await settle();
    receive(
      note('turn/started', { turn: { id: 't1' } }),
      note('thread/settings/updated', { threadSettings: { model: 'luna', effort: 'medium' } }),
      note('item/completed', { item: { type: 'userMessage', id: 'u' } }),
      note('turn/completed', { turn: { id: 't1', status: 'failed' } }),
    );
    expect(profiles()).toEqual([{ type: 'profile', permission: 'read-only・on-request' }]);
    session.send('2', 'default', {});
    await settle();
    receive(
      note('turn/started', { turn: { id: 't2' } }),
      note('item/started', { item: { type: 'agentMessage', id: 'a' } }),
      note('model/rerouted', { fromModel: 'luna', toModel: 'astra' }),
      note('item/completed', { item: { type: 'agentMessage', id: 'a', text: 'はい' } }),
    );
    expect(profiles().slice(1)).toEqual([
      { type: 'profile', model: 'luna', effort: 'high' },
      { type: 'profile', model: 'astra' },
    ]);
  });

  it('Codexが知らせた値があれば、頼んだ値より優先する', async () => {
    start(provider, 'default').send('1', 'default', {});
    await settle();
    receive(
      note('turn/started', { turn: { id: 't1' } }),
      note('thread/settings/updated', { threadSettings: { model: 'other', effort: null } }),
      note('item/started', { item: { type: 'reasoning', id: 'r' } }),
    );
    expect(profiles().at(-1)).toEqual({ type: 'profile', model: 'other', effort: undefined });
  });

  const SKILLS = [
    { name: 'deploy', description: '公開する', path: '/s/deploy/SKILL.md', enabled: true },
    { name: 'off', description: '切ってある', path: '/s/off/SKILL.md', enabled: false },
  ];

  it('skillの一覧だけを読めなければ、理由を付けて、モデルは返す', async () => {
    const before = reply;
    reply = (message) =>
      message['method'] === 'skills/list'
        ? { id: message['id'], error: { code: 1, message: 'broken skill' } }
        : before(message);
    const catalog = await provider.catalog('/work');
    expect(catalog.models).toHaveLength(2);
    expect(catalog.commands).toBeUndefined();
    expect(catalog.commandsProblem).toContain('broken skill');
  });

  it('選べるモデルと、使えるskillを読む。隠されたモデルと、切ってあるskillは出さない', async () => {
    expect(await provider.catalog('/work')).toEqual({
      models: [
        { id: 'astra', name: 'Astra', note: '賢い', efforts: ['low', 'ultra'] },
        { id: 'luna', name: 'Luna', efforts: ['medium', 'high'] },
      ],
      unset: { name: 'Luna', efforts: ['medium', 'high'] },
      commands: [
        { name: 'compact', note: 'ここまでの会話を要約して縮める' },
        { name: 'deploy', note: '公開する' },
      ],
    });
    expect(paramsOf('thread/start')).toEqual([]);
    expect(stops).toBe(1);
  });
});

describe('Antigravity', () => {
  const guard = { folder: join(home, 'guard'), script: '/ext/hook.js' };
  const provider = antigravityProvider({ command: () => 'agy', connect, guard });
  const EFFORTS: Record<string, string[]> = { neon: ['low', 'high'], opus: ['low', 'medium'] };
  const PAIRS = ['neon-low', 'neon-high', 'neon-pro', 'opus-low', 'opus-medium'];
  const COMMANDS = {
    method: 'session/update',
    params: {
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'plan', description: '計画する' },
          { name: 'learn', description: '覚える', input: { hint: '<覚えること>' } },
        ],
      },
    },
  };
  let now: { model: string; effort: string };
  /** 利用者の設定の深さ。 */
  let ownEffort: string;
  const toOptions = (values: string[]): Raw[] => values.map((value) => ({ value, name: value }));
  const optionsNow = (): Raw[] => {
    const options = toOptions(['neon', 'neon-pro', 'opus']);
    const model = { id: 'model', currentValue: now.model, options };
    const efforts = EFFORTS[now.model];
    if (efforts === undefined) return [model];
    return [model, { id: 'thought_level', currentValue: now.effort, options: toOptions(efforts) }];
  };
  const resultOf = (method: unknown, params: Raw): Raw => {
    if (method === 'session/set_config_option') {
      const value = String(params['value']);
      // モデルを変えても、そのモデルで選べる限り、前の深さを使い続ける（1.6.5で確かめた）
      if (params['configId'] === 'model') {
        const canKeep = EFFORTS[value]?.includes(now.effort) !== false;
        now = { model: value, effort: canKeep ? now.effort : 'medium' };
      } else now = { ...now, effort: value };
      return { configOptions: optionsNow() };
    }
    if (method !== 'session/new' && method !== 'session/load') return {};
    // 会話を開いた返事の後に届く
    if (method === 'session/new') setTimeout(() => receive(COMMANDS), 1);
    // 会話を開くたびに、利用者の設定の値へ戻る
    now = { model: 'neon', effort: ownEffort };
    return {
      sessionId: 's1',
      configOptions: optionsNow(),
      models: { availableModels: PAIRS.map((modelId) => ({ modelId })) },
      modes: { currentModeId: 'default' },
    };
  };
  /** 送った指示を、短く並べる。 */
  const asked = (): string[] =>
    sent.flatMap(({ method, params }) => {
      const p = params as Raw;
      if (method === 'session/set_mode') return [`mode=${String(p['modeId'])}`];
      if (method === 'session/set_config_option') {
        return [`${String(p['configId'])}=${String(p['value'])}`];
      }
      return method === 'session/prompt' ? ['prompt'] : [];
    });
  /** 今の発言の応答を終わらせる。 */
  const finish = async (): Promise<void> => {
    const { id } = sent.findLast((m) => m['method'] === 'session/prompt') ?? {};
    receive({ id, result: { stopReason: 'end_turn' } });
    await settle();
  };
  /** 発言を送り、終わりまで進める。 */
  const talk = async (session: AgentSession, mode: Mode, choice: Choice): Promise<void> => {
    session.send('次', mode, choice);
    await settle();
    await finish();
  };
  beforeEach(() => {
    ownEffort = 'high';
    now = { model: 'neon', effort: ownEffort };
    reply = ({ id, method, params }) =>
      id === undefined || method === 'session/prompt'
        ? undefined
        : { id, result: resultOf(method, params as Raw) };
  });

  it.each([undefined, 's1'])('続き%sの会話でも、選んだ権限とモデルを指定して送る', async (ref) => {
    start(provider, 'edit', ref).send('1', 'edit', { model: 'opus', effort: 'low' });
    await settle();
    expect(asked()).toEqual(['mode=accept-edits', 'model=opus', 'thought_level=low', 'prompt']);
    expect(profiles().at(-1)).toEqual({
      type: 'profile',
      permission: 'accept-edits',
      model: 'opus',
      isModelAsked: true,
      effort: 'low',
    });
  });

  it('途中で変えると、開き直さずに切り替える。同じなら何も頼まない', async () => {
    const session = start(provider, 'default');
    await talk(session, 'default', {});
    await talk(session, 'edit', { model: 'opus' });
    await talk(session, 'edit', { model: 'opus' });
    await talk(session, 'default', {});
    expect(asked()).toEqual([
      'prompt',
      'mode=accept-edits',
      'model=opus',
      'prompt',
      'prompt',
      // 設定の値に戻す
      'mode=default',
      'model=neon',
      'thought_level=high',
      'prompt',
    ]);
    expect(stops).toBe(0);
  });

  it('深さを選ぶのをやめたら、設定の深さへ戻す', async () => {
    const session = start(provider, 'default');
    await talk(session, 'default', { model: 'neon', effort: 'low' });
    await talk(session, 'default', { model: 'neon' });
    expect(asked()).toEqual(['thought_level=low', 'prompt', 'thought_level=high', 'prompt']);
  });

  it('設定の深さを使えないモデルで選ぶのをやめたら、CLIが決めた深さへ戻す', async () => {
    const session = start(provider, 'default');
    await talk(session, 'default', { model: 'opus', effort: 'low' });
    await talk(session, 'default', { model: 'opus' });
    expect(asked().slice(-2)).toEqual(['thought_level=medium', 'prompt']);
  });

  it('ほかのモデルのまま深さを選ぶのをやめても、前の深さを残さない', async () => {
    now = { model: 'neon', effort: 'medium' };
    ownEffort = 'medium';
    const session = start(provider, 'default');
    await talk(session, 'default', { model: 'opus', effort: 'low' });
    await talk(session, 'default', { model: 'opus' });
    expect(asked().slice(-2)).toEqual(['thought_level=medium', 'prompt']);
  });

  it.each<[Choice, string[]]>([
    [{ model: 'opus', effort: 'high' }, ['model=opus', 'prompt']],
    [{ model: 'neon-pro', effort: 'low' }, ['model=neon-pro', 'prompt']],
  ])('そのモデルで選べない深さは頼まない: %o', async (choice, expected) => {
    start(provider, 'default').send('1', 'default', choice);
    await settle();
    expect(asked()).toEqual(expected);
    expect(kinds()).toEqual([]);
  });

  it('使えないモデルは、送る前に理由を出して止める', async () => {
    const session = start(provider, 'default');
    await talk(session, 'default', {});
    session.send('2', 'default', { model: 'gone' });
    await settle();
    expect(events.at(-1)).toMatchObject({
      type: 'failure',
      fatal: true,
      message: expect.stringContaining('gone'),
    });
    expect(asked()).toEqual(['prompt']);
    expect(session.hasUnread?.()).toBe(true);
  });

  it('実際に答えたモデルを、CLIの記録から読んで知らせる', async () => {
    const brain = join(home, '.gemini', 'antigravity-cli', 'brain', 's1');
    const log = join(brain, '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(dirname(log), { recursive: true });
    const lines = [{ type: 'USER_INPUT' }, { type: 'PLANNER_RESPONSE', model: 'neon-high' }];
    writeFileSync(log, lines.map((l) => JSON.stringify(l)).join('\n'));
    await talk(start(provider, 'default'), 'default', {});
    // 記録はファイルから読むので、終わりの知らせより遅れて届く
    await vi.waitFor(() =>
      expect(profiles().at(-1)).toEqual({ type: 'profile', model: 'neon-high' }),
    );
  });

  it('記録の中の、最後の発言に答えたモデルだけを使う', () => {
    const user = JSON.stringify({ type: 'USER_INPUT' });
    const model = (name: string) => JSON.stringify({ type: 'PLANNER_RESPONSE', model: name });
    const log = [user, model('a'), user, model('b'), JSON.stringify({ type: 'TOOL' }), '{"type'];
    expect(answeredModel(log.join('\n'))).toBe('b');
    expect(answeredModel([user, model('a'), user].join('\n'))).toBeUndefined();
    expect(answeredModel('')).toBeUndefined();
  });

  it('選べるモデルと、モデルごとの深さと、使えるコマンドを読む', async () => {
    expect(await provider.catalog('/work')).toEqual({
      models: [
        { id: 'neon', name: 'neon', efforts: ['low', 'high'] },
        // 「neon-pro」は別のモデルで、「pro」という深さではない
        { id: 'neon-pro', name: 'neon-pro', efforts: [] },
        { id: 'opus', name: 'opus', efforts: ['low', 'medium'] },
      ],
      unset: { name: 'neon', efforts: ['low', 'high'] },
      // 計画は、この拡張機能の権限の欄で選ぶ
      commands: [{ name: 'learn', note: '覚える', hint: '<覚えること>' }],
    });
    expect(asked()).toEqual([]);
    expect(stops).toBe(1);
  });
});
