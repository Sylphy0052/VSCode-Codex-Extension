import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import {
  affectedBy,
  PROBE_MS,
  readCli,
  runCommand,
  type CommandResult,
} from '../../src/core/cliInfo';
import { Conversation } from '../../src/core/conversation';
import { KILL_AFTER_MS } from '../../src/core/lineProcess';
import { OldRecords } from '../../src/core/lineage/old';
import type { SeenConversation } from '../../src/core/overview';
import { ConversationStore } from '../../src/core/store';
import { activate } from '../../src/extension';
import { CliPanel, HALT_LIMIT_MS, type CliPanelOptions } from '../../src/host/cliPanel';
import { ConversationHub } from '../../src/host/hub';
import type { CliId, ToClis } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FAKE_KEY, FakeProvider, temporaryDir } from './helpers';

function script(body: string): string {
  const path = join(temporaryDir(), 'cli');
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe('CLIの版とログインを読む', () => {
  // 文は、Claude Code 2.1.358・Codex 0.179.0・Antigravity 1.6.6の実際の出力から取った
  const IN: Record<CliId, CommandResult> = {
    claude: {
      code: 0,
      output: '{"loggedIn":true,"authMethod":"claude.ai","email":"a@example.com"}',
    },
    codex: { code: 0, output: 'Logged in using ChatGPT' },
    antigravity: { code: 0, output: 'Signed in as a@example.com (Google OAuth).' },
  };
  const OUT: Record<CliId, CommandResult> = {
    claude: { code: 1, output: '{"loggedIn":false,"authMethod":"none"}' },
    codex: { code: 1, output: 'WARNING: proceeding, even though ...\nNot logged in' },
    antigravity: { code: 1, output: "Error: not signed in; run 'agy login' to sign in" },
  };
  const read = (cli: CliId, status: CommandResult, version = 'x 1.2.3 (y)') =>
    readCli(cli, script('exit 0'), (_path, args) =>
      Promise.resolve(args[0] === '--version' ? { code: 0, output: version } : status),
    );

  it.each([
    ['claude', 'claude.ai'],
    ['codex', 'ChatGPT'],
    ['antigravity', 'Google OAuth'],
  ] as const)('%s: ログイン済みと、その方法を読む。メールアドレスは出さない', async (cli, by) => {
    const info = await read(cli, IN[cli]);
    expect(info).toMatchObject({ version: '1.2.3', login: 'in', loginBy: by, problems: [] });
    expect(JSON.stringify(info)).not.toContain('example.com');
    expect(await read(cli, OUT[cli])).toMatchObject({ login: 'out', problems: [] });
  });

  it('APIキーでログインしていても、キーは出さない', async () => {
    const info = await read('codex', {
      code: 0,
      output: 'Logged in using an API key - sk-pr***abcd',
    });
    expect(info).toMatchObject({ login: 'in', loginBy: 'API key' });
    expect(JSON.stringify(info)).not.toContain('abcd');
  });

  it.each(['claude', 'codex', 'antigravity'] as const)(
    '%s: 知らない返事と時間切れは、ログインしていないとは言わず、理由を出す',
    async (cli) => {
      const odd = await read(cli, { code: 2, output: 'unexpected' });
      expect(odd.login).toBe('unknown');
      expect(odd.problems.join()).toContain('終了コード 2: unexpected');
      const late = await read(cli, { output: '時間内に返事が無い' });
      expect(late.login).toBe('unknown');
      expect(late.problems.join()).toContain('時間内に返事が無い');
    },
  );

  it('見つからないCLIでは、コマンドを動かさない', async () => {
    const run = vi.fn();
    const info = await readCli('claude', '/none/claude', run);
    expect(info.path).toBeUndefined();
    expect(info.login).toBeUndefined();
    expect(info.problems.join()).toContain('/none/claude が見つからない');
    expect(run).not.toHaveBeenCalled();
  });

  it('終わりのコードと、標準出力・エラー出力の両方を返す。入れ子の印は渡さない', async () => {
    vi.stubEnv('CLAUDECODE', '1');
    onTestFinished(() => void vi.unstubAllEnvs());
    const path = script('echo "out $1 [$CLAUDECODE]"; echo err >&2; exit 3');
    expect(await runCommand(path, ['a'])).toEqual({ code: 3, output: 'out a []\n\nerr\n' });
    expect(await runCommand('/none/cli', [])).toMatchObject({
      output: expect.stringContaining('ENOENT'),
    });
  });

  it('返事の無いCLIは、上限で止める', async () => {
    const path = script('exec sleep 30');
    expect(await runCommand(path, [], 100)).toEqual({ output: '時間内に返事が無い' });
    expect(PROBE_MS).toBeLessThanOrEqual(15_000);
  });

  it('止める合図に応じないCLIも、上限の少し後に止める', async () => {
    const path = script(`trap '' TERM; while :; do sleep 0.05; done`);
    expect(await runCommand(path, [], 100)).toEqual({ output: '時間内に返事が無い' });
  });

  it('起動がその場で投げても、返事として返す', async () => {
    // NULの入った引数は、起動する前に投げる
    expect(await runCommand('/bin/sh', ['\0'])).toMatchObject({
      output: expect.stringContaining('null bytes'),
    });
  });

  it('警告が付いても、ログインの状態を読む', async () => {
    const pretty = JSON.stringify(JSON.parse(IN.claude.output), null, 2);
    for (const json of [IN.claude.output, `${pretty}\n`]) {
      const output = `WARN {a}\n${json}\nWARNING: update {b}`;
      expect(await read('claude', { code: 0, output })).toMatchObject({
        ...{ login: 'in', problems: [] },
      });
    }
  });

  it('読めない返事の理由にも、ログインの方法にも、メールアドレスと一部を伏せたキーを出さない', async () => {
    const output = '{"user":"a@example.com"} key sk-pr***abcd';
    const { problems } = await read('claude', { code: 0, output });
    expect(problems.join()).toContain('[伏せたメールアドレス]');
    expect(problems.join()).not.toMatch(/example|abcd/);
    const named = await read('antigravity', { code: 0, output: 'Signed in as A (a@example.com).' });
    expect(named.login).toBe('in');
    expect(JSON.stringify(named)).not.toContain('example.com');
  });

  it('理由に混じった認証情報は、長さで切る前に伏せる', async () => {
    const output = `${'x'.repeat(290)} ${FAKE_KEY}`;
    const { problems } = await read('claude', { code: 2, output });
    expect(problems.join()).toContain('終了コード 2: xxx');
    expect(problems.join()).not.toContain(FAKE_KEY.slice(0, 8));
  });
});

describe('「CLIの管理」のタブ', () => {
  let hub: ConversationHub;
  let store: ConversationStore;
  let cli: FakeProvider;
  let codex: FakeProvider;
  let path: string;
  let status: CommandResult | Promise<CommandResult>;
  let clis: CliPanel;
  let shared: CliPanelOptions;
  let root: string;

  beforeEach(() => {
    mock.panels.length = 0;
    mock.terminals.length = 0;
    mock.terminalListeners.length = 0;
    vi.mocked(vscode.commands.executeCommand).mockClear();
    root = temporaryDir();
    store = new ConversationStore(root);
    [cli, codex] = [new FakeProvider('claude'), new FakeProvider('codex')];
    hub = new ConversationHub(
      store,
      new Map([
        ['claude', cli],
        ['codex', codex],
      ]),
      {
        onReveal: vi.fn(),
        onUndelivered: vi.fn(),
        openDocument: vi.fn(),
        old: new OldRecords(root),
      },
    );
    path = script('exit 0');
    status = { code: 0, output: '{"loggedIn":true,"authMethod":"claude.ai"}' };
    shared = {
      extensionUri: vscode.Uri.file('/ext'),
      hub,
      command: (each) => (each === 'claude' ? path : '/none/cli'),
      usage: () => Promise.resolve({ problem: 'このテストでは読まない' }),
      run: (_path, args) =>
        Promise.resolve(args[0] === '--version' ? { code: 0, output: '1.2.3' } : status),
      settleMs: 0,
    };
    clis = new CliPanel(shared);
  });
  afterEach(() => {
    clis.dispose();
    hub.dispose();
  });

  const panel = (): mock.FakePanel => {
    const last = mock.panels.at(-1);
    if (last === undefined) throw new Error('タブが無い');
    return last;
  };
  const last = <T extends ToClis['type']>(type: T): Extract<ToClis, { type: T }> | undefined =>
    (panel().posted as ToClis[]).findLast(
      (each): each is Extract<ToClis, { type: T }> => each.type === type,
    );
  const isRead = () =>
    vi.waitFor(() => expect(last('clis')?.clis.every((each) => !each.isReading)).toBe(true));
  async function open(): Promise<void> {
    clis.show();
    panel().receive({ type: 'ready' });
    await isRead();
  }
  const loggedOut = () =>
    vi.waitFor(() => expect(mock.terminals).toHaveLength(1), { timeout: 5_000 });
  function begin(provider: CliId, title: string): string {
    const chat = hub.create(provider, '/work/repo');
    // 見ている画面が無い会話は、応答が終わると手放される
    hub.listen(chat.info.id, { onChange: vi.fn(), onClose: vi.fn() });
    chat.send(title, 'default');
    return chat.info.id;
  }

  it('3つのCLIを出し、もう1度開くと同じタブを前に出す', async () => {
    await open();
    expect(last('clis')?.clis.map((each) => each.info)).toMatchObject([
      { cli: 'claude', path, version: '1.2.3', login: 'in' },
      { cli: 'codex', problems: [expect.stringContaining('見つからない')] },
      { cli: 'antigravity' },
    ]);
    clis.show();
    expect(mock.panels).toHaveLength(1);
    expect(panel().reveal).toHaveBeenCalled();
  });

  it('ログインはターミナルで動かし、閉じたら状態を読み直す', async () => {
    status = { code: 1, output: '{"loggedIn":false}' };
    await open();
    expect(last('clis')?.clis[0]?.info?.login).toBe('out');
    panel().receive({ type: 'login', cli: 'claude' });
    const [terminal] = mock.terminals;
    expect(terminal?.options).toMatchObject({
      name: 'Claude Codeのログイン',
      shellPath: path,
      shellArgs: ['auth', 'login'],
    });
    expect(terminal?.show).toHaveBeenCalled();
    status = { code: 0, output: '{"loggedIn":true}' };
    const count = panel().posted.length;
    mock.terminalListeners.forEach((listen) => listen({}));
    expect(panel().posted, 'ほかのターミナルで読み直した').toHaveLength(count);
    mock.terminalListeners.forEach((listen) => listen(terminal));
    await vi.waitFor(() => expect(last('clis')?.clis[0]?.info?.login).toBe('in'));
    // 見つからないCLIでは、何も動かさない
    panel().receive({ type: 'login', cli: 'codex' });
    expect(mock.terminals).toHaveLength(1);
  });

  it('読み直した後に、前に始めた読み込みが終わっても、新しい方を残す', async () => {
    let finish = (_result: CommandResult): void => undefined;
    status = new Promise((resolve) => (finish = resolve));
    clis.show();
    panel().receive({ type: 'ready' });
    status = { code: 0, output: '{"loggedIn":true}' };
    panel().receive({ type: 'refresh' });
    await isRead();
    finish({ code: 1, output: '{"loggedIn":false}' });
    await new Promise((done) => setTimeout(done, 20));
    expect(last('clis')?.clis[0]?.info?.login).toBe('in');
  });

  it('ログアウトの前に、そのCLIの動いている会話と返事待ちの会話だけを、全部見せる', async () => {
    const running = begin('claude', '動いている');
    cli.emit({ type: 'permission', requestId: 'r', title: 'Bash', detail: 'npm test' });
    const other = begin('claude', '別の作業');
    begin('codex', 'Codexの作業');
    const done = hub.create('claude', '/work/repo');
    await open();
    panel().receive({ type: 'askLogout', cli: 'claude' });
    const chats = last('confirm')?.chats ?? [];
    expect(chats.map(({ id }) => id).sort()).toEqual([running, other].sort());
    expect(chats).toContainEqual(
      expect.objectContaining({
        id: running,
        title: '動いている',
        state: 'waiting',
        folder: 'repo',
      }),
    );
    expect(chats.map(({ id }) => id)).not.toContain(done.info.id);
    expect(mock.terminals, '確かめる前に動かした').toHaveLength(0);
  });

  it('確かめたら、会話を止めてからログアウトする', async () => {
    const id = begin('claude', '作業');
    begin('codex', 'Codexの作業');
    await open();
    panel().receive({ type: 'logout', cli: 'claude', seen: [id], unreadable: 0 });
    await loggedOut();
    expect(cli.stops).toBe(1);
    expect(codex.stops).toBe(0);
    expect(mock.terminals.map(({ options }) => options['shellArgs'])).toEqual([['auth', 'logout']]);
    expect(hub.isOpen(id), '会話まで閉じた').toBe(true);
  });

  it('応答が終わった後の計画の返事待ちも止める。計画は残り、後から承認できる', async () => {
    const id = begin('claude', '計画');
    cli.emit(
      { type: 'plan', requestId: 'p', markdown: '# 題\n\n足す' },
      { type: 'end', interrupted: false },
    );
    await open();
    panel().receive({ type: 'askLogout', cli: 'claude' });
    expect(last('confirm')?.chats).toMatchObject([{ id, state: 'waiting' }]);
    panel().receive({ type: 'logout', cli: 'claude', seen: [id], unreadable: 0 });
    await loggedOut();
    expect(cli.stops).toBe(1);
    const plan = hub.open(id)?.allItems.find(({ kind }) => kind === 'plan');
    hub.open(id)?.answer(plan?.id ?? '', { kind: 'plan', approve: true, comment: '' });
    await vi.waitFor(() => expect(cli.starts).toHaveLength(2));
  });

  it.each([
    [2, 'background'],
    [undefined, 'unsure'],
  ] as const)('応答の後に残る裏の作業（%s件）も、並べて止める', async (count, state) => {
    const id = begin('claude', '裏で動かす');
    cli.emit({ type: 'end', interrupted: false });
    cli.background = count;
    hub.open(id)?.poll();
    await open();
    panel().receive({ type: 'askLogout', cli: 'claude' });
    expect(last('confirm')?.chats).toMatchObject([{ id, state }]);
    panel().receive({ type: 'logout', cli: 'claude', seen: [id], unreadable: 0 });
    await loggedOut();
    expect(cli.stops).toBe(1);
  });

  it('別のウィンドウの会話は、そのウィンドウが止めるまで待つ', async () => {
    const id = begin('claude', '向こうの作業');
    const here = new ConversationHub(new ConversationStore(root), new Map([['claude', cli]]), {
      ...{
        onReveal: vi.fn(),
        onUndelivered: vi.fn(),
        openDocument: vi.fn(),
        old: new OldRecords(root),
      },
    });
    onTestFinished(() => here.dispose());
    clis.dispose();
    clis = new CliPanel({ ...shared, hub: here });
    await open();
    let stopsAtLogout: number | undefined;
    vi.mocked(vscode.window.createTerminal).mockImplementationOnce((options) => {
      stopsAtLogout = cli.stops;
      const terminal = { options, show: vi.fn() };
      mock.terminals.push(terminal as never);
      return terminal as never;
    });
    panel().receive({ type: 'logout', cli: 'claude', seen: [id], unreadable: 0 });
    await loggedOut();
    expect(stopsAtLogout, '止まる前にログアウトした').toBe(1);
  });

  it('止めている間にもう1度押しても、ログアウトは1回だけ動かす', async () => {
    const id = begin('claude', '作業');
    await open();
    panel().receive({ type: 'logout', cli: 'claude', seen: [id], unreadable: 0 });
    panel().receive({ type: 'logout', cli: 'claude', seen: [id], unreadable: 0 });
    await loggedOut();
    await new Promise((done) => setTimeout(done, 20));
    expect(mock.terminals).toHaveLength(1);
  });

  it('止められない会話があれば、ログアウトせずに理由を出す', async () => {
    const id = begin('claude', '作業');
    await open();
    vi.spyOn(Conversation.prototype, 'halt').mockImplementationOnce((done) => done?.('応じない'));
    panel().receive({ type: 'logout', cli: 'claude', seen: [id], unreadable: 0 });
    await vi.waitFor(() => expect(last('failed')?.text).toBe('「作業」を止められない: 応じない'));
    expect(mock.terminals).toHaveLength(0);
  });

  it('止めている間に別の作業が始まったら、ログアウトせずに見せ直す', async () => {
    const id = begin('claude', '作業');
    await open();
    let later = '';
    vi.spyOn(Conversation.prototype, 'halt').mockImplementationOnce((done) => {
      hub.open(id)?.halt();
      later = begin('claude', '後から');
      done?.(undefined);
    });
    panel().receive({ type: 'logout', cli: 'claude', seen: [id], unreadable: 0 });
    await vi.waitFor(() => expect(last('confirm')?.chats.map((c) => c.id)).toEqual([later]));
    expect(last('confirm')).toMatchObject({ isChanged: true });
    expect(mock.terminals).toHaveLength(0);
  });

  it('止まったかの返事が来なければ、待ち続けずに理由を出す。次のログアウトは押せる', async () => {
    const id = begin('claude', '作業');
    await open();
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const halt = vi.spyOn(Conversation.prototype, 'halt').mockImplementation(() => undefined);
    onTestFinished(() => halt.mockRestore());
    const logout = { type: 'logout', cli: 'claude', seen: [id], unreadable: 0 };
    panel().receive(logout);
    await vi.advanceTimersByTimeAsync(HALT_LIMIT_MS);
    expect(last('failed')?.text).toBe('「作業」が止まったかを確かめられない');
    expect(mock.terminals).toHaveLength(0);
    panel().receive(logout);
    expect(halt).toHaveBeenCalledTimes(2);
  });

  it('止めたCLIが終わり切るまで待ってから、ログアウトする', async () => {
    const id = begin('claude', '作業');
    clis.dispose();
    delete shared.settleMs;
    clis = new CliPanel(shared);
    await open();
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    panel().receive({ type: 'logout', cli: 'claude', seen: [id], unreadable: 0 });
    await vi.advanceTimersByTimeAsync(KILL_AFTER_MS);
    expect(cli.stops).toBe(1);
    expect(mock.terminals).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mock.terminals).toHaveLength(1);
  });

  it('確かめた後に、読めない会話が増えたら、ログアウトせずに見せ直す', async () => {
    const id = begin('claude', '作業');
    await open();
    writeFileSync(join(root, 'conversations', id, 'meta.json'), '{');
    panel().receive({ type: 'logout', cli: 'claude', seen: [id], unreadable: 0 });
    expect(last('confirm')).toMatchObject({ isChanged: true, unreadable: 1 });
    expect(mock.terminals).toHaveLength(0);
    // 見せた後なら、ログアウトできる
    panel().receive({ type: 'logout', cli: 'claude', seen: [], unreadable: 1 });
    await loggedOut();
  });

  it('止めている間に読めない会話が増えても、ログアウトせずに見せ直す', async () => {
    const id = begin('claude', '作業');
    await open();
    vi.spyOn(Conversation.prototype, 'halt').mockImplementationOnce((done) => {
      writeFileSync(join(root, 'conversations', id, 'meta.json'), '{');
      done?.(undefined);
    });
    panel().receive({ type: 'logout', cli: 'claude', seen: [id], unreadable: 0 });
    await vi.waitFor(() => expect(last('confirm')).toMatchObject({ unreadable: 1 }));
    expect(mock.terminals).toHaveLength(0);
  });

  it('裏の作業が自然に終われば、止まる会話に数えない', async () => {
    const id = begin('claude', '裏で動かす');
    cli.emit({ type: 'end', interrupted: false });
    await open();
    for (const [count, expected] of [
      [1, [id]],
      [0, []],
    ] as const) {
      cli.background = count;
      hub.open(id)?.poll();
      panel().receive({ type: 'askLogout', cli: 'claude' });
      expect(last('confirm')?.chats.map((chat) => chat.id)).toEqual(expected);
    }
  });

  it('実行ファイルが無くなっていたら、会話を止めずに知らせる', async () => {
    begin('codex', '作業');
    await open();
    panel().receive({ type: 'logout', cli: 'codex', seen: [], unreadable: 0 });
    expect(last('failed')?.text).toContain('Codexの実行ファイルが見つからない');
    expect(codex.stops).toBe(0);
  });

  it('記録を読めない会話の数を、確認に添える', async () => {
    const id = begin('claude', '作業');
    await open();
    writeFileSync(join(root, 'conversations', id, 'meta.json'), '{');
    panel().receive({ type: 'askLogout', cli: 'claude' });
    expect(last('confirm')).toMatchObject({ chats: [], unreadable: 1 });
  });

  it('見せた後に止まる会話が増えたら、ログアウトせずに見せ直す', async () => {
    const id = begin('claude', '作業');
    await open();
    const later = begin('claude', '後から');
    panel().receive({ type: 'logout', cli: 'claude', seen: [id], unreadable: 0 });
    expect(mock.terminals).toHaveLength(0);
    expect(cli.interrupts).toBe(0);
    expect(last('confirm')).toMatchObject({ isChanged: true });
    expect(last('confirm')?.chats.map((each) => each.id)).toContain(later);
  });

  it('会話の一覧を読めなければ、ログアウトせずに知らせる', async () => {
    await open();
    vi.spyOn(store, 'list').mockImplementation(() => {
      throw new Error('読めない');
    });
    panel().receive({ type: 'askLogout', cli: 'claude' });
    panel().receive({ type: 'logout', cli: 'claude', seen: [], unreadable: 0 });
    expect(last('failed')?.text).toBe('止まる会話を確かめられない: 読めない');
    expect(panel().posted.filter((each) => (each as ToClis).type === 'failed')).toHaveLength(2);
    expect(mock.terminals).toHaveLength(0);
  });

  it('起動パスは、そのCLIの設定を開いて変える', async () => {
    await open();
    panel().receive({ type: 'openSetting', cli: 'antigravity' });
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.action.openSettings',
      'agentSessions.antigravity.path',
    );
  });

  it('閉じた会話は、作業中の印が残っていても、止まる会話に数えない', () => {
    const id = begin('claude', '作業');
    const read = (closed: boolean) => {
      let found: string[] = [];
      hub.readAll({
        onChange: (all) => {
          const conversations = all.conversations.map((each) => ({ ...each, closed }));
          found = affectedBy({ ...all, conversations }, 'claude', []).map((each) => each.id);
        },
        onError: (text) => expect.fail(text),
      });
      return found;
    };
    expect(read(false)).toEqual([id]);
    expect(read(true)).toEqual([]);
  });

  it('動かすウィンドウが無くなった会話は、裏の作業の印が残っていても数えない', () => {
    const id = begin('claude', '作業');
    hub.readAll({
      onChange: (all) => {
        const [seen] = all.conversations;
        if (seen === undefined) throw new Error('会話が無い');
        const { owner, ...lost } = { ...seen, status: 'idle', background: 'some' } as const;
        const count = (each: SeenConversation) =>
          affectedBy({ ...all, conversations: [each] }, 'claude', []).map((chat) => chat.id);
        expect(count({ ...lost, owner: owner ?? '' })).toEqual([id]);
        expect(count(lost)).toEqual([]);
      },
      onError: (text) => expect.fail(text),
    });
  });
});

describe('「CLIの管理」の入口', () => {
  const clisTabs = () => mock.panels.filter((each) => each.viewType === 'agentSessions.clis');
  /** 拡張機能を起動する。3つとも、設定に書いた場所の偽のCLIを使う。 */
  function start(): Record<CliId, string> {
    vi.clearAllMocks();
    mock.panels.length = 0;
    mock.viewProviders.clear();
    const paths = {
      claude: script(
        `case "$1" in --version) echo '7.0.1 (fake)';; *) echo '{"loggedIn":true}';; esac`,
      ),
      codex: script(
        `case "$1" in --version) echo 'fake 7.0.2';; *) echo 'Not logged in' >&2; exit 1;; esac`,
      ),
      antigravity: script(
        `case "$1" in --version) echo '7.0.3';; *) echo 'Signed in as a@example.com (fake).';; esac`,
      ),
    };
    const get = (key: string) => paths[key.replace('.path', '') as CliId];
    const settings = vi
      .spyOn(mock.workspace, 'getConfiguration')
      .mockReturnValue({ get, inspect: () => undefined } as never);
    const subscriptions: { dispose(): unknown }[] = [];
    onTestFinished(() => {
      subscriptions.forEach((each) => void each.dispose());
      settings.mockRestore();
    });
    activate({
      extensionUri: vscode.Uri.file('/ext'),
      globalState: new mock.FakeMemento(),
      globalStorageUri: vscode.Uri.file(temporaryDir()),
      subscriptions,
    } as unknown as vscode.ExtensionContext);
    return paths;
  }
  /** 開いたタブに、設定に書いた場所のCLIの版とログインが出る。 */
  async function expectRead(paths: Record<CliId, string>): Promise<void> {
    const [tab] = clisTabs();
    if (tab === undefined) throw new Error('タブが無い');
    tab.receive({ type: 'ready' });
    await vi.waitFor(() =>
      expect((tab.posted as ToClis[]).at(-1)).toMatchObject({
        type: 'clis',
        clis: [
          { isReading: false, info: { path: paths.claude, version: '7.0.1', login: 'in' } },
          { isReading: false, info: { path: paths.codex, version: '7.0.2', login: 'out' } },
          { isReading: false, info: { path: paths.antigravity, version: '7.0.3', login: 'in' } },
        ],
      }),
    );
  }

  it('コマンドから開く', async () => {
    const paths = start();
    const calls = vi.mocked(vscode.commands.registerCommand).mock.calls;
    calls.findLast(([name]) => name === 'agentSessions.openClis')?.[1]();
    await expectRead(paths);
  });

  it('サイドバーのボタンから開く', async () => {
    const paths = start();
    const view = new mock.FakeView();
    mock.viewProviders.get('agentSessions.sidebar')?.resolveWebviewView(view);
    view.panel.receive({ type: 'ready' });
    expect(clisTabs()).toHaveLength(0);
    view.panel.receive({ type: 'openClis' });
    await expectRead(paths);
  });

  it('VS Codeを開き直すと、残っていたタブに出す。2枚目は閉じる', async () => {
    const paths = start();
    const reopen = (): mock.FakePanel => {
      const tab = vscode.window.createWebviewPanel('agentSessions.clis', '', 1);
      void mock.serializers.get('agentSessions.clis')?.deserializeWebviewPanel(tab as never, {});
      return tab as unknown as mock.FakePanel;
    };
    const first = reopen();
    const second = reopen();
    expect([first.isDisposed, second.isDisposed]).toEqual([false, true]);
    await expectRead(paths);
  });
});
