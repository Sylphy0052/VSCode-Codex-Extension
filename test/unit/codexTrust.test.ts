import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { codexProvider } from '../../src/core/adapters/codex';
import { changesOf } from '../../src/core/adapters/codexActions';
import { ReviewDoor, readDoor } from '../../src/core/adapters/codexDoor';
import type { AgentEvent, AgentSession } from '../../src/core/agent';
import type { LineProcessOptions } from '../../src/core/lineProcess';
import { review } from '../../src/core/review/review';
import type { Mode } from '../../src/shared/model';
import { CHECKED, FakeCheck, FakeServers, FakeTools, temporaryDir } from './helpers';

// フックの中身と要求の形は、Codex 0.180.0の実際のやり取りから取った
type Raw = Record<string, unknown>;
let sent: Raw[];
let events: AgentEvent[];
let lines: LineProcessOptions[];
let stops: number;
let isAuto: boolean;
/** 事前に許した公開の確かめ。無ければ、確かめずに聞く。 */
let check: FakeCheck | undefined;
let hooks: Raw[];
/** Codexが、頼んだ権限の組を使うか。 */
let isBoxed: boolean;
/** 後から渡す文字を、Codexが聞かせるか。 */
let isTypingAsked: boolean;
/** Codexの一覧に、審査のフックが載るか。 */
let isListed: boolean;
let folder: string;
/** Codexが返す、設定の層。 */
let layers: unknown;
let session: AgentSession;
let script: string;

beforeAll(async () => {
  const { build } = await import('esbuild');
  script = join(mkdtempSync(join(tmpdir(), 'codex-hook-')), 'codexHook.cjs');
  await build({
    entryPoints: ['src/core/adapters/codexHook.ts'],
    outfile: script,
    ...{ bundle: true, platform: 'node', logLevel: 'error' },
  });
});
afterAll(() => rmSync(dirname(script), { recursive: true, force: true }));
beforeEach(() => {
  [sent, events, lines, stops, isAuto, hooks, isBoxed] = [[], [], [], 0, false, [], true];
  [isTypingAsked, isListed, folder, check] = [true, true, temporaryDir(), undefined];
  layers = [];
  // 手元の許可ルールに、結果を左右されない
  vi.stubEnv('CODEX_HOME', temporaryDir());
});
afterEach(() => {
  session.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const settle = (ms = 0) => new Promise((done) => setTimeout(done, ms));
const line = (): LineProcessOptions => lines.at(-1) as LineProcessOptions;
const receive = (message: Raw): void => line().onMessage(message);
/** 起動の引数に書いた、フックのコマンド。 */
const commandsIn = (args: readonly string[]): string[] =>
  [...(args.at(-1) ?? '').matchAll(/command=("(?:[^"\\]|\\.)*")/g)].map(
    ([, quoted]) => JSON.parse(quoted ?? '""') as string,
  );
const reviewHook = (): string => commandsIn(line().args).at(-1) ?? '';
const paramsOf = (method: string): Raw =>
  (sent.findLast((m) => m['method'] === method)?.['params'] ?? {}) as Raw;

async function begin(mode: Mode, tools?: FakeTools, servers?: FakeServers): Promise<void> {
  session = codexProvider({
    ...{ command: () => 'codex', folder, hook: script },
    connect: (options) => {
      lines.push(options);
      const send = (message: unknown): boolean => {
        const { id, method, params } = message as Raw;
        sent.push(message as Raw);
        if (id === undefined || typeof method !== 'string') return true;
        const wanted = (params as Raw)['permissions'];
        const isWide = (params as Raw)['sandbox'] === 'workspace-write';
        const own = commandsIn(options.args)
          .slice(0, isListed ? undefined : 1)
          .map((command, i) => ({
            ...{ key: `own:${i}`, currentHash: `hash${i}`, command, eventName: 'preToolUse' },
          }));
        const results: Record<string, Raw> = {
          'config/read': {
            config: { shell_environment_policy: { exclude: ['MINE'] } },
            // 頼まなければ、層は返らない
            layers: (params as Raw)['includeLayers'] === true ? layers : null,
          },
          'hooks/list': { data: [{ hooks: [...own, ...hooks], errors: [] }] },
          'model/list': { data: [], nextCursor: null },
          'experimentalFeature/list': {
            data: [{ name: 'write_stdin_approval', enabled: isTypingAsked }],
          },
        };
        const opened = {
          ...{ thread: { id: 'th1' }, model: 'm', approvalPolicy: 'on-request' },
          activePermissionProfile: wanted !== undefined && isBoxed ? { id: wanted } : null,
          sandbox: { type: isWide ? 'workspaceWrite' : 'readOnly' },
        };
        const result = results[method] ?? (method.startsWith('thread/') ? opened : {});
        queueMicrotask(() => {
          options.onMessage({ id, result });
          if (method === 'turn/start') {
            options.onMessage(note('turn/started', { turn: { id: 'turn1' } }));
          }
        });
        return true;
      };
      return { send, stop: () => void (stops += 1) };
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
      if (event.type !== 'profile' && event.type !== 'begin') events.push(event);
    },
  });
  session.send('頼む', mode);
  await settle(30);
}
/** フックのコマンドに書いてある、受け口のファイル。 */
const doorOf = (command: string): string => /'([^']*review-codex-[^']*)'/.exec(command)?.[1] ?? '';
const note = (method: string, more: Raw): Raw => ({ method, params: { threadId: 'th1', ...more } });

/** Codexの代わりに、フックのコマンドを動かす。 */
function useTool(
  id: string,
  tool_name: string,
  tool_input: Raw,
  more: Raw = {},
  onSpawn: (child: ChildProcess) => void = () => undefined,
) {
  const child = spawn('sh', ['-c', reviewHook()], { detached: true });
  onSpawn(child);
  let out = '';
  child.stdout.on('data', (part: Buffer) => void (out += part.toString()));
  const code = new Promise<number | null>((done) => child.on('close', done));
  child.stdin.end(
    JSON.stringify({ tool_use_id: id, tool_name, tool_input, cwd: '/work', ...more }),
  );
  return code.then((value) => ({
    code: value,
    decision: ((JSON.parse(out || '{}') as Raw)['hookSpecificOutput'] as Raw | undefined)?.[
      'permissionDecision'
    ],
    reason: out,
  }));
}
const bash = (id: string, command: string, more?: Raw) => useTool(id, 'Bash', { command }, more);
const last = (): AgentEvent | undefined => events.at(-1);
const waitFor = (type: AgentEvent['type']) => vi.waitFor(() => expect(last()?.type).toBe(type));
const asked = (): string => (last() as { requestId: string }).requestId;
const answer = (allow: boolean): boolean => session.answer(asked(), { kind: 'permission', allow });
const request = (id: number, method: string, more: Raw): void =>
  receive({ id, ...note(method, more) });
const outside = (id: number, itemId: string, command: string): void =>
  request(id, 'item/commandExecution/requestApproval', { itemId, command, cwd: '/work' });
const answerTo = (id: number): unknown =>
  sent.findLast((m) => m['id'] === id && m['method'] === undefined)?.['result'];

/** 一時フォルダーの下か。そこに隠す物があると、隠し方が変わる。 */
const isTemporary = (path: string): boolean =>
  [tmpdir(), '/tmp'].some((each) => `${path}/`.startsWith(`${each}/`));

describe('Codexの「確認を省く」の設定', () => {
  it('作業場所だけに書ける囲いで開き、認証を隠し、許可を代わりに返すフックを止める', async () => {
    hooks = [{ key: 'user:0', eventName: 'permissionRequest', command: 'x' }];
    await begin('trust');
    const opened = paramsOf('thread/start');
    expect(opened).toMatchObject({
      ...{ approvalPolicy: 'on-request', approvalsReviewer: 'user' },
      permissions: 'agent-sessions-trust',
    });
    const config = opened['config'] as Raw;
    const profile = (config['permissions'] as Raw)['agent-sessions-trust'] as Raw;
    const door = /review-codex-[\w-]+/.exec(reviewHook())?.[0] ?? '無い';
    expect(profile['filesystem']).toMatchObject({
      ...{ ':root': 'read', '/work': 'write' },
      [join(homedir(), '.ssh')]: 'deny',
      [join(homedir(), '.config/gh')]: 'deny',
    });
    const hidden = Object.entries(profile['filesystem'] as Raw).filter(([, v]) => v === 'deny');
    // ほかの会話の受け口も、置き場所ごと隠す
    expect(existsSync(join(folder, door))).toBe(true);
    expect(hidden.map(([path]) => path)).toContain(folder);
    const { exclude } = config['shell_environment_policy'] as { exclude: string[] };
    expect(exclude).toEqual(expect.arrayContaining(['MINE', 'GH_TOKEN', 'NPM_TOKEN']));
    expect((config['hooks'] as Raw)['state']).toEqual({
      ...{ 'own:0': { trusted_hash: 'hash0' }, 'own:1': { trusted_hash: 'hash1' } },
      'user:0': { enabled: false },
    });
    expect(line().args).toContain('features.write_stdin_approval=true');
    expect(opened['developerInstructions']).toContain('require_escalated');
  });

  it.runIf(process.platform === 'linux' && ![process.cwd(), homedir()].some(isTemporary))(
    '隠す物が書ける場所に無ければ、読む禁止を使わずに隠し、許した操作が通信できるようにする',
    async () => {
      // 一時フォルダーの外に、受け口を置く
      mkdirSync('out', { recursive: true });
      folder = mkdtempSync(join(process.cwd(), 'out', 'door-'));
      onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
      vi.stubEnv('CODEX_HOME', join(homedir(), '.codex'));
      await begin('trust');
      const { config, developerInstructions } = paramsOf('thread/start') as { config: Raw } & Raw;
      const { filesystem } = (config['permissions'] as Raw)['agent-sessions-trust'] as {
        filesystem: Raw;
      };
      expect(Object.values(filesystem)).not.toContain('deny');
      const hidden = [folder, join(homedir(), '.ssh'), join(homedir(), '.codex/auth.json')];
      const isOver = (path: string): boolean =>
        hidden.some((each) => each === path || each.startsWith(path === '/' ? path : `${path}/`));
      expect(Object.keys(filesystem).filter(isOver)).toEqual([]);
      expect(filesystem).toHaveProperty([join(process.cwd(), 'src')], 'read');
      // 並べた場所を全部AIへ送る説明は止め、作業場所は別に伝える
      expect(config['include_environment_context']).toBe(false);
      expect(developerInstructions).toContain('作業場所は/work。');
      expect(developerInstructions).not.toContain('利用者が許したコマンドも、通信ができず');
    },
  );

  it('隠す物が書ける場所にあれば、読む禁止で隠し、許しても通信できないと伝える', async () => {
    await begin('trust');
    const { config, developerInstructions } = paramsOf('thread/start') as { config: Raw } & Raw;
    expect(config).not.toHaveProperty('include_environment_context');
    expect(developerInstructions).toContain('利用者が許したコマンドも、通信ができず');
  });

  it('囲いが効かないか、止められないフックがあれば、発言を送らずに止める', async () => {
    isBoxed = false;
    await begin('trust');
    expect(last()).toMatchObject({ type: 'failure', fatal: true });
    hooks = [{ key: 'org', eventName: 'permissionRequest', isManaged: true }];
    isBoxed = true;
    await begin('trust');
    expect(last()).toMatchObject({ message: expect.stringContaining('組織が決めた') as string });
    hooks = [];
    isListed = false;
    await begin('trust');
    expect(last()).toMatchObject({
      message: expect.stringContaining('道具を使う前の審査') as string,
    });
    [isListed, isTypingAsked] = [true, false];
    await begin('trust');
    expect(last()).toMatchObject({ message: expect.stringContaining('後から渡す文字') as string });
    expect(sent.some((m) => m['method'] === 'turn/start')).toBe(false);
  });

  it('ほかの権限では審査のフックを入れず、切り替えると開き直す', async () => {
    await begin('edit');
    expect(reviewHook()).not.toContain('review-codex-');
    expect(line().args).not.toContain('features.write_stdin_approval=true');
    session.send('次', 'trust');
    await settle(30);
    expect(lines).toHaveLength(2);
    expect(reviewHook()).toContain('review-codex-');
  });

  it('ほかの権限に切り替えると、待っているフックを断り、前の受け口を閉じる', async () => {
    await begin('trust');
    const path = doorOf(reviewHook());
    const held = bash('a', 'git reset --hard');
    await waitFor('permission');
    session.send('次', 'default');
    const { code, decision } = await held;
    expect(code === 2 || decision === 'deny').toBe(true);
    await settle(30);
    expect(existsSync(path)).toBe(false);
  });
});

describe('Codexの道具を使う前の審査', () => {
  beforeEach(() => begin('trust'));

  it('手元の操作は聞かずに通し、聞くべき操作は答えるまで待たせる', async () => {
    expect(await bash('a', 'npm test')).toMatchObject({ code: 0, decision: undefined });
    expect(events).toEqual([]);
    const held = bash('b', 'git reset --hard');
    await waitFor('permission');
    expect(last()).toMatchObject({
      title: 'Bash: git reset --hard',
      reason: expect.stringContaining('commitしていない変更') as string,
    });
    answer(true);
    expect(await held).toMatchObject({ code: 0, decision: undefined });
    const refused = bash('c', 'git reset --hard');
    await vi.waitFor(() => expect(events).toHaveLength(2));
    answer(false);
    expect((await refused).decision).toBe('deny');
  });

  it('変更・読み取り・MCPも審査し、下位のエージェントの名前を添える', async () => {
    const started = { type: 'subAgentActivity', kind: 'started', agentThreadId: 'th2' };
    receive(note('item/started', { item: { ...started, agentPath: '/root/調べ役' } }));
    const patch = (path: string): Raw => ({
      command: `*** Begin Patch\n*** Add File: ${path}\n+x\n*** End Patch`,
    });
    expect((await useTool('a', 'apply_patch', patch('a.ts'))).decision).toBeUndefined();
    expect((await useTool('b', 'mcp__docs__search_pages', {})).decision).toBeUndefined();
    expect((await useTool('c', 'update_plan', {})).decision).toBeUndefined();
    expect((await useTool('d', 'view_image', { path: '/work/x.png' })).decision).toBeUndefined();
    // 大きなファイルを作る変更も、中身ごと届く
    const big = `${patch('b.ts')['command'] as string}\n${'x'.repeat(1_100_000)}`;
    expect((await useTool('e', 'apply_patch', { command: big })).code).toBe(0);
    events = [];
    const calls: [string, Raw][] = [
      ['apply_patch', patch('.husky/pre-commit')],
      ['mcp__docs__delete_page', { id: 1 }],
      ['Bash', { command: 'cat .env' }],
      ['view_image', { path: '/work/server.pem' }],
      ['apply_patch', { command: '*** Begin Patch\n*** Delete File: /elsewhere/a\n*** End Patch' }],
      [
        'apply_patch',
        {
          command:
            '*** Begin Patch\n*** Update File: a\n*** Move to: .husky/pre-push\n*** End Patch',
        },
      ],
      [
        'apply_patch',
        {
          command: '*** Begin Patch\n*** Update File: /elsewhere/a\n*** Move to: a\n*** End Patch',
        },
      ],
      ['知らない道具', {}],
    ];
    for (const [name, input] of calls) {
      const held = useTool(name, name, input, { agent_id: 'th2' });
      await waitFor('permission');
      expect(last()).toMatchObject({ agent: '調べ役' });
      answer(false);
      expect((await held).decision).toBe('deny');
      events = [];
    }
  });

  it('動く場所も合わせて審査する', async () => {
    const more = { cwd: '/work/.husky' };
    const held = bash('a', 'echo x > pre-commit', more);
    await waitFor('permission');
    answer(false);
    expect((await held).decision).toBe('deny');
    for (const command of ['echo x > note', 'D=build; rm -rf "$D/x"', 'ls; rm -rf ../dist']) {
      expect((await bash(command, command, { cwd: '/work/sub' })).decision).toBeUndefined();
    }
  });

  it('計画の返事を待つ間は、審査より先に全部断る', async () => {
    session.freeze();
    const { decision, reason } = await bash('a', 'ls');
    expect(decision).toBe('deny');
    expect(reason).toContain('計画');
    expect(events.filter((e) => e.type === 'permission')).toEqual([]);
  });

  it('待っているフックが先に止まれば、許可の画面を取り下げる', async () => {
    let child: ChildProcess | undefined;
    const held = useTool('a', 'Bash', { command: 'git reset --hard' }, {}, (c) => void (child = c));
    await waitFor('permission');
    const requestId = asked();
    // シェルと、その中のフックをまとめて止める
    process.kill(-(child?.pid ?? 0), 'SIGKILL');
    await held;
    await waitFor('withdrawn');
    expect(last()).toEqual({ type: 'withdrawn', requestId });
  });

  it('応答が終わるか、CLIを止めると、待っているフックは断る', async () => {
    const held = bash('a', 'git reset --hard');
    await waitFor('permission');
    receive(note('turn/completed', { turn: { id: 'turn1', status: 'interrupted' } }));
    expect(await held).toMatchObject({ code: 0, decision: 'deny' });
    const command = reviewHook();
    const again = bash('b', 'git reset --hard');
    await waitFor('permission');
    const { url } = readDoor(doorOf(command));
    session.stop();
    expect(answer(true)).toBe(false);
    expect((await again).code).toBe(2);
    await expect(fetch(url, { method: 'POST' })).rejects.toThrow();
    // 受け口が無くなった後に動いたフックも、通さない
    expect(existsSync(doorOf(command))).toBe(false);
    expect((await bash('c', 'ls')).code).toBe(2);
  });

  it('Autoモードでは通して残し、根元から消えうる物は、直し方を返して断る', async () => {
    isAuto = true;
    expect((await bash('a', 'git push origin main')).decision).toBeUndefined();
    expect(last()).toMatchObject({ type: 'waived', title: 'Bash: git push origin main' });
    outside(7, 'a', "/bin/bash -lc 'git push origin main'");
    expect(answerTo(7)).toEqual({ decision: 'accept' });
    expect(events).toHaveLength(1);
    const blind = await bash('b', 'rm -rf "$NONE/x"');
    expect(blind).toMatchObject({ decision: 'deny' });
    expect(blind.reason).toContain(':?}');
    // 囲いの外へ出る要求でも、同じ物は断る
    await bash('c', 'npm test');
    outside(8, 'd', 'rm -rf "$NONE/x"');
    expect(answerTo(8)).toEqual({ decision: 'decline' });
    // 読み取れない物も、人を待たずに通して残す
    request(9, 'item/fileChange/requestApproval', { itemId: '中身が届いていない' });
    expect(answerTo(9)).toEqual({ decision: 'accept' });
    expect(last()).toMatchObject({ type: 'waived', reason: '何をするかを読み取れない' });
  });
});

describe('Codexの、事前に許した公開の確かめ', () => {
  const PUSH = 'git push origin main';
  const SHELL = `/bin/bash -lc '${PUSH}'`;
  let checking: FakeCheck;
  beforeEach(async () => {
    await begin('trust');
    check = checking = new FakeCheck();
  });
  const isAsked = (count = 1) => vi.waitFor(() => expect(checking.asked).toHaveLength(count));

  it('通すと決まるまで待たせ、行き先を1回だけ残し、後の要求も通す', async () => {
    const held = bash('a', PUSH, { cwd: '/work/sub' });
    await isAsked();
    expect(checking.asked).toMatchObject([{ command: PUSH, at: '/work/sub' }]);
    expect(events).toEqual([]);
    await checking.settle(CHECKED);
    expect(await held).toMatchObject({ code: 0, decision: undefined });
    outside(1, 'a', SHELL);
    expect(answerTo(1)).toEqual({ decision: 'accept' });
    expect(events).toMatchObject([{ type: 'waived', to: 'lab.example/me/appのmain' }]);
    expect(checking.asked).toHaveLength(1);
  });

  it('聞くと決まれば、その理由で聞く。許した後の要求では、聞き直さない', async () => {
    const held = bash('a', PUSH);
    await isAsked();
    await checking.settle({ how: 'ask', reason: '許した行き先ではない（main）' });
    await waitFor('permission');
    expect(last()).toMatchObject({ reason: '許した行き先ではない（main）' });
    answer(true);
    expect(await held).toMatchObject({ code: 0, decision: undefined });
    outside(1, 'a', SHELL);
    expect(answerTo(1)).toEqual({ decision: 'accept' });
    expect(events).toHaveLength(1);
  });

  it('直し方が決まれば、聞かずに断って返す', async () => {
    const held = bash('a', PUSH);
    await isAsked();
    await checking.settle({ how: 'deny', reason: '分けて実行する' });
    const { decision, reason } = await held;
    expect(decision).toBe('deny');
    expect(reason).toContain('分けて実行する');
    expect(events).toEqual([]);
  });

  it.each([
    ['計画の返事を待つために止めた', () => session.freeze()],
    [
      '応答が終わった',
      () => receive(note('turn/completed', { turn: { id: 'turn1', status: 'interrupted' } })),
    ],
  ])('待つ間に%sら断り、後から出た答えでは通さない', async (_, stop) => {
    const held = bash('a', PUSH);
    await isAsked();
    stop();
    expect(checking.stopped).toBe(1);
    await checking.settle(CHECKED);
    expect((await held).decision).toBe('deny');
    expect(events.map(({ type }) => type)).not.toContain('waived');
  });

  it('待つ間に利用者が止めたら、通さずに聞く', async () => {
    const held = bash('a', PUSH);
    await isAsked();
    session.interrupt();
    await checking.settle(CHECKED);
    await waitFor('permission');
    answer(false);
    expect((await held).decision).toBe('deny');
  });

  it('待つ間に権限を変えたら、通さない', async () => {
    const held = bash('a', PUSH);
    await isAsked();
    session.send('次', 'default');
    await checking.settle(CHECKED);
    const { code, decision } = await held;
    expect(code === 2 || decision === 'deny').toBe(true);
    expect(events.map(({ type }) => type)).not.toContain('waived');
  });

  it('フックが先に止まれば、確かめた答えは捨てる', async () => {
    let child: ChildProcess | undefined;
    const held = useTool('a', 'Bash', { command: PUSH }, {}, (c) => void (child = c));
    await isAsked();
    process.kill(-(child?.pid ?? 0), 'SIGKILL');
    await held;
    await waitFor('withdrawn');
    expect(checking.stopped).toBe(1);
    await checking.settle(CHECKED);
    expect(events.map(({ type }) => type)).toEqual(['withdrawn']);
  });
});

describe('聞かれずに囲いの外へ出るコマンド', () => {
  const inline = `python3 -c "import os; os.system('git push origin main')"`;

  it('利用者の許可ルールがあれば、囲いの外で動く物として審査する。途中で足しても効く', async () => {
    await begin('trust');
    // 囲いの中では、中の文が公開しようとしても届かない
    expect((await bash('a', inline)).decision).toBeUndefined();
    expect(events).toEqual([]);
    const rules = join(process.env['CODEX_HOME'] ?? '', 'rules');
    mkdirSync(rules);
    writeFileSync(join(rules, 'default.rules'), 'prefix_rule(pattern=["python3"])');
    const held = bash('b', inline);
    await waitFor('permission');
    answer(false);
    expect((await held).decision).toBe('deny');
  });

  it('利用者が囲いの範囲を広げたら、後のコマンドは外で動く物として審査する', async () => {
    await begin('trust');
    request(1, 'item/permissions/requestApproval', { itemId: 'a', permissions: {} });
    answer(false);
    expect((await bash('b', inline)).decision).toBeUndefined();
    request(2, 'item/permissions/requestApproval', { itemId: 'c', permissions: {} });
    answer(true);
    events = [];
    const held = bash('d', inline);
    await waitFor('permission');
    answer(false);
    expect((await held).decision).toBe('deny');
  });

  it('届く相手を広げた後も、外で動く物として審査する。CLIを起こし直すと、広げた分は消える', async () => {
    await begin('trust');
    const networkApprovalContext = { host: 'example.com', protocol: 'https' };
    request(1, 'item/commandExecution/requestApproval', {
      ...{ itemId: 'a', networkApprovalContext, command: 'npm test' },
    });
    answer(true);
    events = [];
    const held = bash('b', inline);
    await waitFor('permission');
    answer(false);
    expect((await held).decision).toBe('deny');
    session.send('次', 'edit');
    await settle(30);
    session.send('次', 'trust');
    await settle(30);
    events = [];
    expect((await bash('c', inline)).decision).toBeUndefined();
    expect(events.filter((e) => e.type === 'permission')).toEqual([]);
  });

  it('Autoモードで囲いの範囲を広げた後も、外で動く物として審査する', async () => {
    isAuto = true;
    await begin('trust');
    await bash('a', inline);
    expect(events.filter((e) => e.type === 'waived')).toEqual([]);
    request(1, 'item/permissions/requestApproval', { itemId: 'b', permissions: {} });
    expect(answerTo(1)).toBeDefined();
    events = [];
    await bash('c', inline);
    expect(events.filter((e) => e.type === 'waived')).toHaveLength(1);
  });

  it('変更の先がリンクなら、先の実体で審査する。囲いに拒まれた後のやり直しでも見る', async () => {
    const [work, other] = [temporaryDir(), temporaryDir()];
    await begin('trust');
    const patch = (id: string): ReturnType<typeof useTool> =>
      useTool(id, 'apply_patch', {
        command: `*** Begin Patch\n*** Update File: ${join(work, id)}\n+x\n*** End Patch`,
      });
    const retry = (id: number, name: string): void => {
      const changes = [{ path: join(work, name), kind: { type: 'update' }, diff: 'x' }];
      receive(note('item/started', { item: { type: 'fileChange', id: name, changes } }));
      request(id, 'item/fileChange/requestApproval', { itemId: name });
    };
    symlinkSync(join(other, 'plain'), join(work, 'note'));
    expect((await patch('note')).decision).toBeUndefined();
    retry(1, 'note');
    expect(answerTo(1)).toEqual({ decision: 'accept' });
    // フックの後で、リンクに差し替わることもある
    expect((await patch('rc')).decision).toBeUndefined();
    symlinkSync(join(other, '.bashrc'), join(work, 'rc'));
    retry(2, 'rc');
    expect(answerTo(2)).toBeUndefined();
    expect(last()).toMatchObject({ reason: '確認や起動の設定を書き換える' });
    const held = patch('rc');
    await vi.waitFor(() => expect(events.filter((e) => e.type === 'permission')).toHaveLength(2));
    answer(false);
    expect((await held).decision).toBe('deny');
    // 消す・移す変更は、`rm`と同じ厳しさで、リンクの先の場所を見る
    symlinkSync(join(homedir(), 'どこにも無い'), join(work, 'away'));
    for (const change of [
      `*** Delete File: ${join(work, 'away/a')}`,
      `*** Update File: ${join(work, 'away/a')}\n*** Move to: ${join(work, 'a')}\n+x`,
    ]) {
      events = [];
      const command = `*** Begin Patch\n${change}\n*** End Patch`;
      const removal = useTool(change, 'apply_patch', { command });
      await waitFor('permission');
      answer(false);
      expect((await removal).decision).toBe('deny');
    }
  });
});

describe('Codexの囲いの外へ出る要求', () => {
  beforeEach(() => begin('trust'));

  it('外で動かすだけなら聞かず、同じ理由で許した物は2度聞かない', async () => {
    await bash('a', 'git commit -m x');
    outside(1, 'a', "/bin/bash -lc 'git commit -m x'");
    expect(answerTo(1)).toEqual({ decision: 'accept' });
    const held = bash('b', 'git push origin main');
    await waitFor('permission');
    answer(true);
    await held;
    outside(2, 'b', "/bin/bash -lc 'git push origin main'");
    expect(answerTo(2)).toEqual({ decision: 'accept' });
    // シェルに包んだ文では、読むだけの物まで疑ってしまう。届いた元の文で見る
    await bash('c', 'cat ~/.config/git/ignore');
    outside(3, 'c', "/bin/bash -lc 'cat ~/.config/git/ignore'");
    expect(answerTo(3)).toEqual({ decision: 'accept' });
  });

  it('外へ出ると危険になる物と、範囲の拡大は聞く', async () => {
    const code = `python3 -c "import os; os.system('git push origin main')"`;
    await bash('a', code);
    await bash('b', 'npm test');
    events = [];
    outside(1, 'a', code);
    // 番号は通したコマンドと同じでも、頼みは別の物
    request(2, 'item/commandExecution/requestApproval', {
      ...{ itemId: 'b', networkApprovalContext: { host: 'example.com', protocol: 'https' } },
      command: 'npm test',
    });
    request(3, 'item/permissions/requestApproval', { itemId: 'c', permissions: { x: 1 } });
    request(4, 'item/commandExecution/requestApproval', { itemId: 'b', command: null });
    request(5, 'item/fileChange/requestApproval', { itemId: '中身が届いていない' });
    expect(events.map((e) => e.type)).toEqual(Array(5).fill('permission'));
    expect([1, 2, 3, 4, 5].map(answerTo)).toEqual(Array(5).fill(undefined));
    answer(false);
    expect(answerTo(5)).toEqual({ decision: 'decline' });
  });

  it('動いているコマンドへ後から渡す文字は、決まった返事のほかは聞く', async () => {
    await bash('a', 'npm run dev');
    outside(1, 'a', "/bin/bash -lc 'npm run dev'");
    expect(answerTo(1)).toEqual({ decision: 'accept' });
    const type = (id: number, input: string): void =>
      request(id, 'item/commandExecution/requestApproval', {
        ...{ kind: 'writeStdin', itemId: 'a', approvalId: `call${id}`, cwd: '/work' },
        command: `write_stdin --session-id 12 '${input}'`,
      });
    ['y\n', '\n', '\u0003'].forEach((input, i) => type(10 + i, input));
    expect([10, 11, 12].map(answerTo)).toEqual(Array(3).fill({ decision: 'accept' }));
    expect(events).toEqual([]);
    type(20, 'import os\n');
    expect(last()).toMatchObject({ reason: '動いているコマンドへ、後から命令を渡す' });
    type(21, 'git push origin main\n');
    expect(last()).toMatchObject({
      reason: 'リポジトリへ送る（git push）、動いているコマンドへ、後から命令を渡す',
    });
    expect([20, 21].map(answerTo)).toEqual([undefined, undefined]);
  });

  it('要求にだけ現れた、別の場所・別のコマンド・書き込める場所も見る', async () => {
    await bash('a', './run.sh');
    const more = { itemId: 'a', command: './run.sh' };
    const method = 'item/commandExecution/requestApproval';
    request(1, method, { ...more, cwd: '/work' });
    expect(answerTo(1)).toEqual({ decision: 'accept' });
    request(2, method, { ...more, cwd: '/work', approvalId: 'x', command: 'git push origin main' });
    expect(last()).toMatchObject({ reason: 'リポジトリへ送る（git push）' });
    // 元のコマンドを許した理由と同じでも、中から動いた別の公開はもう一度聞く
    const first = bash('p', 'git push origin feat && ./post.sh');
    await vi.waitFor(() =>
      expect(last()).toMatchObject({ title: expect.stringContaining('feat') }),
    );
    answer(true);
    await first;
    const part = { itemId: 'p', approvalId: 'x', cwd: '/work' };
    request(6, method, { ...part, command: 'git push other main' });
    expect(answerTo(6)).toBeUndefined();
    // 同じコマンドのやり直しは聞かない
    const again = "/bin/bash -lc 'git push origin feat && ./post.sh'";
    request(7, method, { ...part, command: again });
    expect(answerTo(7)).toEqual({ decision: 'accept' });
    await bash('b', 'echo x > pre-commit');
    request(3, method, { itemId: 'b', command: 'echo x > pre-commit', cwd: '/work/.husky' });
    expect(last()).toMatchObject({
      reason: expect.stringContaining('確認や起動の設定') as string,
    });
    const change = { type: 'fileChange', id: 'c', changes: [{ path: '.husky/x', kind: {} }] };
    const held = useTool('c', 'apply_patch', {
      command: '*** Begin Patch\n*** Add File: .husky/x\n+x\n*** End Patch',
    });
    await vi.waitFor(() => expect(last()).toMatchObject({ title: '作成: .husky/x' }));
    answer(true);
    await held;
    receive(note('item/started', { item: change }));
    request(4, 'item/fileChange/requestApproval', { itemId: 'c' });
    expect(answerTo(4)).toEqual({ decision: 'accept' });
    // 同じ変更でも、場所を広げる頼みが加わっていれば、もう一度聞く
    request(5, 'item/fileChange/requestApproval', { itemId: 'c', grantRoot: '/' });
    expect(answerTo(5)).toBeUndefined();
    expect(last()).toMatchObject({ reason: expect.stringContaining('書き込める場所') as string });
  });

  it('Autoモードでは、外へ出て初めて分かった理由も残す', async () => {
    isAuto = true;
    await bash('a', 'npm test');
    request(1, 'item/permissions/requestApproval', { itemId: 'a', permissions: {} });
    expect(answerTo(1)).toBeDefined();
    expect(last()).toMatchObject({ type: 'waived', reason: '囲いの範囲を広げる' });
  });

  it('作業場所の外への変更は通し、守りの設定か、消す物なら聞く', () => {
    const change = (id: string, path: string, type = 'add'): void => {
      const changes = [{ path, kind: { type }, diff: 'x' }];
      (session as unknown as { requests: { watch(item: Raw): void } }).requests.watch({
        ...{ type: 'fileChange', id, changes },
      });
    };
    change('a', '/elsewhere/a.ts');
    change('b', join(homedir(), '.bashrc'));
    change('c', join(homedir(), '文書/a.md'), 'delete');
    change('d', 'app/routes/$postId.tsx', 'delete');
    request(1, 'item/fileChange/requestApproval', { itemId: 'a' });
    request(2, 'item/fileChange/requestApproval', { itemId: 'b' });
    expect(answerTo(1)).toEqual({ decision: 'accept' });
    expect(answerTo(2)).toBeUndefined();
    // 消す変更は、`rm`と同じ厳しさで見る
    request(3, 'item/fileChange/requestApproval', { itemId: 'c' });
    request(4, 'item/fileChange/requestApproval', { itemId: 'd' });
    expect(answerTo(3)).toBeUndefined();
    expect(answerTo(4)).toEqual({ decision: 'accept' });
  });

  it('MCPの許可は、フックで通した呼び出し1回分だけを通す', async () => {
    await useTool('a', 'mcp__my_docs__get_page', { id: 1 });
    const meta = { codex_approval_kind: 'mcp_tool_call', tool_name: 'get_page' };
    const more = { serverName: 'my-docs', _meta: { ...meta, tool_params: { id: 1 } } };
    request(1, 'mcpServer/elicitation/request', more);
    request(2, 'mcpServer/elicitation/request', more);
    expect(answerTo(1)).toMatchObject({ action: 'accept' });
    expect(answerTo(2)).toBeUndefined();
  });

  it('審査を通らずに動いた道具があれば、CLIごと止める', async () => {
    await bash('a', 'ls');
    receive(note('item/started', { item: { type: 'commandExecution', id: 'a', command: 'ls' } }));
    expect(stops).toBe(0);
    receive(note('item/started', { item: { type: 'commandExecution', id: 'z', command: 'ls' } }));
    expect(last()).toMatchObject({ type: 'failure', fatal: true });
    expect(stops).toBe(1);
    for (const type of ['fileChange', 'mcpToolCall']) {
      await begin('trust');
      receive(note('item/started', { item: { type, id: 'z' } }));
      expect(last()).toMatchObject({ type: 'failure', fatal: true });
    }
  });
});

it('別の会話への送信は聞き、Autoモードなら1回分を許して残す', async () => {
  const tools = new FakeTools();
  await begin('trust', tools);
  const name = `mcp__${tools.name}__send_message`;
  expect((await useTool('a', name, { body: 'x' })).decision).toBeUndefined();
  const meta = { codex_approval_kind: 'mcp_tool_call', tool_name: 'send_message' };
  const more = { serverName: tools.name, _meta: { ...meta, tool_params: { body: 'x' } } };
  request(1, 'mcpServer/elicitation/request', more);
  expect(last()).toMatchObject({ type: 'permission', isSpeaking: true });
  expect(tools.permits).toEqual([]);
  isAuto = true;
  request(2, 'mcpServer/elicitation/request', more);
  expect(last()).toMatchObject({ type: 'waived' });
  expect(tools.permits).toEqual([{ body: 'x' }]);
});

it('都度起動のMCPサーバーの道具は、会話間のツールと違い、利用者の登録と同じに審査する', async () => {
  await begin('trust', new FakeTools(), new FakeServers());
  const clicking = useTool('a', 'mcp__browser__send_message', { body: 'x' });
  await waitFor('permission');
  expect(last()).toMatchObject({ title: 'browser: send_message' });
  expect(last()).not.toHaveProperty('isSpeaking');
  answer(false);
  expect((await clicking).decision).toBe('deny');
  expect((await useTool('b', 'mcp__browser__get_page', {})).decision).toBeUndefined();
});

it('変更の文から、作る・直す・消す・移す先を全部読む', () => {
  const patch =
    '*** Begin Patch\n*** Add File: a\n+1\n+2\n*** Update File: b\n*** Move to: c\n@@\n-x\n+y\n*** Delete File: d\n*** End Patch';
  expect(changesOf(patch)).toEqual([
    { path: 'a', kind: { type: 'add' }, diff: '1\n2' },
    { path: 'b', kind: { type: 'update', move_path: 'c' }, diff: '@@\n-x\n+y' },
    { path: 'd', kind: { type: 'delete' }, diff: '' },
  ]);
});

it('受け口のファイルに、場所と秘密の文字列を読み書きできる形で置く', async () => {
  await begin('trust');
  const path = doorOf(reviewHook());
  expect(statSync(path).mode & 0o077).toBe(0);
  expect(readDoor(path).url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
  expect(line().args.join(' ')).not.toContain(readDoor(path).token);
});

it('受け口が途中で切れるか、断れば、フックは断りの番号で終わる', async () => {
  const reply = { isCut: true };
  const server = createServer((_, response) => {
    if (reply.isCut) {
      response.writeHead(200, { 'content-length': '99' });
      response.write('{}', () => response.destroy());
    } else response.writeHead(401).end('{}');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const path = join(folder, 'door');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  writeFileSync(path, `1\n${JSON.stringify({ url, token: 'x' })}`);
  const run = (command: string): Promise<number | null> => {
    const child = spawn('sh', ['-c', command], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end('{}');
    return new Promise((done) => child.on('close', done));
  };
  const hook = `'${process.execPath}' '${script}' '${path}'`;
  expect(await run(hook)).toBe(2);
  reply.isCut = false;
  expect(await run(hook)).toBe(2);
  server.close();
  // 入口のスクリプトが無くても、通さない
  const { hook: missing } = new ReviewDoor(folder, '/none/codexHook.js', () => Promise.resolve({}));
  expect(await run(missing.command)).toBe(2);
});

it('落ちたウィンドウが残した受け口のファイルを、次の会話が片付ける', async () => {
  const [dead, alive] = [join(folder, 'review-codex-dead'), join(folder, 'review-codex-alive')];
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  writeFileSync(dead, '999999999\n{}');
  writeFileSync(alive, `${process.pid}\n{}`);
  for (const path of [dead, alive]) utimesSync(path, old, old);
  await begin('edit');
  expect([dead, alive].map((path) => existsSync(path))).toEqual([false, true]);
});
