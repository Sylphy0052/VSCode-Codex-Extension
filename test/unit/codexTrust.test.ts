import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { codexProvider } from '../../src/core/adapters/codex';
import { changesOf, opensPrompt } from '../../src/core/adapters/codexActions';
import { readDoor } from '../../src/core/adapters/codexDoor';
import type { AgentEvent, AgentSession } from '../../src/core/agent';
import type { LineProcessOptions } from '../../src/core/lineProcess';
import { review } from '../../src/core/review/review';
import type { Mode } from '../../src/shared/model';
import { FakeTools, temporaryDir } from './helpers';

// フックの中身と要求の形は、Codex 0.180.0の実際のやり取りから取った
type Raw = Record<string, unknown>;
let sent: Raw[];
let events: AgentEvent[];
let lines: LineProcessOptions[];
let stops: number;
let isAuto: boolean;
let hooks: Raw[];
/** Codexが、頼んだ権限の組を使うか。 */
let isBoxed: boolean;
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
});
afterEach(() => {
  session.stop();
  vi.restoreAllMocks();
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

async function begin(mode: Mode, tools?: FakeTools): Promise<void> {
  session = codexProvider({
    ...{ command: () => 'codex', folder: temporaryDir(), hook: script },
    connect: (options) => {
      lines.push(options);
      const send = (message: unknown): boolean => {
        const { id, method, params } = message as Raw;
        sent.push(message as Raw);
        if (id === undefined || typeof method !== 'string') return true;
        const wanted = (params as Raw)['permissions'];
        const isWide = (params as Raw)['sandbox'] === 'workspace-write';
        const own = commandsIn(options.args).map((command, i) => ({
          ...{ key: `own:${i}`, currentHash: `hash${i}`, command, eventName: 'preToolUse' },
        }));
        const results: Record<string, Raw> = {
          'config/read': { config: { shell_environment_policy: { exclude: ['MINE'] } } },
          'hooks/list': { data: [{ hooks: [...own, ...hooks], errors: [] }] },
          'model/list': { data: [], nextCursor: null },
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
    review: (action, doubt) => review(action, '/work', isAuto, doubt),
    emit: (event) => {
      if (event.type !== 'profile' && event.type !== 'begin') events.push(event);
    },
  });
  session.send('頼む', mode);
  await settle(30);
}
const note = (method: string, more: Raw): Raw => ({ method, params: { threadId: 'th1', ...more } });

/** Codexの代わりに、フックのコマンドを動かす。 */
function useTool(id: string, tool_name: string, tool_input: Raw, more: Raw = {}) {
  const child = spawn('sh', ['-c', reviewHook()]);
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
    expect(hidden.some(([path]) => path.endsWith(door))).toBe(true);
    const { exclude } = config['shell_environment_policy'] as { exclude: string[] };
    expect(exclude).toEqual(expect.arrayContaining(['MINE', 'GH_TOKEN', 'NPM_TOKEN']));
    expect((config['hooks'] as Raw)['state']).toEqual({
      ...{ 'own:0': { trusted_hash: 'hash0' }, 'own:1': { trusted_hash: 'hash1' } },
      'user:0': { enabled: false },
    });
  });

  it('囲いが効かないか、止められないフックがあれば、発言を送らずに止める', async () => {
    isBoxed = false;
    await begin('trust');
    expect(last()).toMatchObject({ type: 'failure', fatal: true });
    hooks = [{ key: 'org', eventName: 'permissionRequest', isManaged: true }];
    isBoxed = true;
    await begin('trust');
    expect(last()).toMatchObject({ message: expect.stringContaining('組織が決めた') as string });
    expect(sent.some((m) => m['method'] === 'turn/start')).toBe(false);
  });

  it('ほかの権限では審査のフックを入れず、切り替えると開き直す', async () => {
    await begin('edit');
    expect(reviewHook()).not.toContain('review-codex-');
    session.send('次', 'trust');
    await settle(30);
    expect(lines).toHaveLength(2);
    expect(reviewHook()).toContain('review-codex-');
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
    events = [];
    const calls: [string, Raw][] = [
      ['apply_patch', patch('.husky/pre-commit')],
      ['mcp__docs__delete_page', { id: 1 }],
      ['Bash', { command: 'cat .env' }],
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

  it('応答が終わるか、CLIを止めると、待っているフックは断る', async () => {
    const held = bash('a', 'git reset --hard');
    await waitFor('permission');
    receive(note('turn/completed', { turn: { id: 'turn1', status: 'interrupted' } }));
    expect((await held).decision).toBe('deny');
    const command = reviewHook();
    const again = bash('b', 'git reset --hard');
    await waitFor('permission');
    session.stop();
    const { code, decision } = await again;
    expect(code === 2 || decision === 'deny').toBe(true);
    // 受け口が無くなった後に動いたフックも、通さない
    expect(existsSync(/'([^']*review-codex-[^']*)'/.exec(command)?.[1] ?? '')).toBe(false);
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
  });

  it('外へ出ると危険になる物・開くだけのシェル・範囲の拡大は聞く', async () => {
    const code = `python3 -c "import os; os.system('git push origin main')"`;
    await bash('a', code);
    await bash('b', 'bash');
    events = [];
    outside(1, 'a', code);
    outside(2, 'b', '/bin/bash -lc bash');
    request(3, 'item/permissions/requestApproval', { itemId: 'c', permissions: { x: 1 } });
    request(4, 'item/commandExecution/requestApproval', { itemId: 'd', host: 'example.com' });
    request(5, 'item/fileChange/requestApproval', { itemId: '中身が届いていない' });
    expect(events.map((e) => e.type)).toEqual(Array(5).fill('permission'));
    expect([1, 2, 3, 4, 5].map(answerTo)).toEqual(Array(5).fill(undefined));
    answer(false);
    expect(answerTo(5)).toEqual({ decision: 'decline' });
  });

  it('作業場所の外への変更は通し、守りの設定なら聞く', () => {
    const change = (id: string, path: string): void => {
      const changes = [{ path, kind: { type: 'add' }, diff: 'x' }];
      void useTool(id, 'view_image', { path: '/work/x.png' });
      (session as unknown as { requests: { watch(item: Raw): void } }).requests.watch({
        ...{ type: 'fileChange', id, changes },
      });
    };
    change('a', '/elsewhere/a.ts');
    change('b', join(homedir(), '.bashrc'));
    request(1, 'item/fileChange/requestApproval', { itemId: 'a' });
    request(2, 'item/fileChange/requestApproval', { itemId: 'b' });
    expect(answerTo(1)).toEqual({ decision: 'accept' });
    expect(answerTo(2)).toBeUndefined();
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

it('後から命令を渡せる画面を開くコマンドを見分ける', () => {
  const opening =
    'bash|bash --login|env A=1 sh -i|sudo -i|python3|ssh -p 22 host|docker exec -it web bash|psql mydb|ls; zsh|su - admin';
  const plain =
    "bash -lc 'ls'|sh ./a.sh|python3 -c 'x'|python3 a.py|ssh host ls|ssh -N -L 1:a:1 host|docker exec web bash|which node|apt install node|bash < a.sh|psql -c 'select 1'|node --version";
  expect(opening.split('|').filter((command) => !opensPrompt(command))).toEqual([]);
  expect(plain.split('|').filter(opensPrompt)).toEqual([]);
  expect(opensPrompt('cat a.sh | bash')).toBe(false);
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
  const path = /'([^']*review-codex-[^']*)'/.exec(reviewHook())?.[1] ?? '';
  expect(readDoor(path).url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
  expect(line().args.join(' ')).not.toContain(readDoor(path).token);
});
