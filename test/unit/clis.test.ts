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
import { ConversationStore } from '../../src/core/store';
import { activate } from '../../src/extension';
import { CliPanel } from '../../src/host/cliPanel';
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

  beforeEach(() => {
    mock.panels.length = 0;
    mock.terminals.length = 0;
    mock.terminalListeners.length = 0;
    vi.mocked(vscode.commands.executeCommand).mockClear();
    store = new ConversationStore(temporaryDir());
    [cli, codex] = [new FakeProvider('claude'), new FakeProvider('codex')];
    hub = new ConversationHub(
      store,
      new Map([
        ['claude', cli],
        ['codex', codex],
      ]),
      { onReveal: vi.fn(), onUndelivered: vi.fn(), openDocument: vi.fn() },
    );
    path = script('exit 0');
    status = { code: 0, output: '{"loggedIn":true,"authMethod":"claude.ai"}' };
    clis = new CliPanel({
      extensionUri: vscode.Uri.file('/ext'),
      hub,
      command: (each) => (each === 'claude' ? path : '/none/cli'),
      run: (_path, args) =>
        Promise.resolve(args[0] === '--version' ? { code: 0, output: '1.2.3' } : status),
    });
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
    panel().receive({ type: 'logout', cli: 'claude', seen: [id] });
    expect(cli.interrupts).toBe(1);
    expect(codex.interrupts).toBe(0);
    expect(mock.terminals.map(({ options }) => options['shellArgs'])).toEqual([['auth', 'logout']]);
  });

  it('見せた後に止まる会話が増えたら、ログアウトせずに見せ直す', async () => {
    const id = begin('claude', '作業');
    await open();
    const later = begin('claude', '後から');
    panel().receive({ type: 'logout', cli: 'claude', seen: [id] });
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
    panel().receive({ type: 'logout', cli: 'claude', seen: [] });
    expect(last('failed')?.text).toBe('読めない');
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
    const settings = vi.spyOn(mock.workspace, 'getConfiguration').mockReturnValue({ get } as never);
    const subscriptions: { dispose(): unknown }[] = [];
    onTestFinished(() => {
      subscriptions.forEach((each) => void each.dispose());
      settings.mockRestore();
    });
    activate({
      extensionUri: vscode.Uri.file('/ext'),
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
