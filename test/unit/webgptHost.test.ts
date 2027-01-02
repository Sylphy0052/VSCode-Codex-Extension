import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { OldRecords } from '../../src/core/lineage/old';
import { ConversationStore } from '../../src/core/store';
import { connect, launchOf } from '../../src/core/webgpt/browser';
import { WebGptDesk, type Proposal } from '../../src/core/webgpt/desk';
import { startApp } from '../../src/host/app';
import { ConversationHub } from '../../src/host/hub';
import { isWebGptConfirmOn, webGptEndpoint } from '../../src/host/settings';
import { CONFIRM_MS, webGptHost } from '../../src/host/webGptPrompts';
import type { CliId } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FakeProvider, temporaryDir } from './helpers';
import { FakeHost } from './webgptLab';

const proposal: Proposal = {
  ...{ from: '設計[する](command:x)', topic: 'キャッシュの方式' },
  ...{ urls: ['https://chatgpt.com/c/abc'], maxSends: 3 },
};
const never = new AbortController().signal;

beforeEach(() => {
  vi.clearAllMocks();
  mock.panels.length = 0;
  mock.settings.clear();
  onTestFinished(() => mock.settings.clear());
});
function useFakeTime(): void {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
}

/** 通知を出せるVS Code。返すのは、利用者の「キャンセル」。 */
function showsNotice(): { title: () => string; cancel: () => void } {
  let cancel = (): void => undefined;
  vi.mocked(vscode.window.withProgress).mockImplementationOnce(((
    _: unknown,
    run: (progress: unknown, token: unknown) => Promise<void>,
  ) =>
    run(
      { report: () => undefined },
      {
        isCancellationRequested: false,
        onCancellationRequested: (listener: () => void) => void (cancel = listener),
      },
    )) as never);
  return {
    title: () => String(vi.mocked(vscode.window.withProgress).mock.calls.at(-1)?.[0].title),
    cancel: () => cancel(),
  };
}
type Args = Record<string, unknown>;

describe('始める前の通知', () => {
  it('議題と送信先を取り消せる通知に10秒出し、取り消されなければ始める', async () => {
    useFakeTime();
    const notice = showsNotice();
    const settled = vi.fn();
    const asked = webGptHost.announce(proposal, never).then(settled);
    expect(vi.mocked(vscode.window.withProgress).mock.calls[0]?.[0]).toMatchObject({
      location: vscode.ProgressLocation.Notification,
      cancellable: true,
    });
    expect(notice.title()).toContain('キャッシュの方式');
    expect(notice.title()).toContain('https://chatgpt.com/c/abc');
    expect(notice.title()).toContain('3回');
    // 長い議題で、送信先が切れて見えなくならない
    expect(notice.title().indexOf('chatgpt.com')).toBeLessThan(
      notice.title().indexOf('キャッシュの方式'),
    );
    // AIの文から、押せるリンクを作らせない
    expect(notice.title()).not.toContain('[する]');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await asked;
    expect(settled).toHaveBeenCalledWith(true);
  });

  it('10秒の間に取り消すか、応答が中断されたら始めない', async () => {
    useFakeTime();
    const notice = showsNotice();
    const asked = webGptHost.announce(proposal, never);
    await vi.advanceTimersByTimeAsync(9_000);
    notice.cancel();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await asked).toBe(false);

    showsNotice();
    const gone = new AbortController();
    const stopped = webGptHost.announce(proposal, gone.signal);
    gone.abort();
    expect(await stopped).toBe(false);
  });

  it('通知が中身を動かさずに終わったら、出せなかったとみなす', async () => {
    vi.mocked(vscode.window.withProgress).mockResolvedValueOnce(undefined);
    await expect(webGptHost.announce(proposal, never)).rejects.toThrow('通知を出せなかった');
  });
});

describe('確認の画面', () => {
  it('議題の全文を見せ、「始める」を選んだときだけ始める', async () => {
    const show = vi.mocked(vscode.window.showWarningMessage);
    const topic = 'あ'.repeat(500);
    show.mockResolvedValueOnce('始める' as never);
    expect(await webGptHost.confirm({ ...proposal, topic }, never)).toBe(true);
    expect(show.mock.calls[0]?.[1]).toMatchObject({
      modal: true,
      detail: expect.stringContaining(topic),
    });
    expect(await webGptHost.confirm(proposal, never)).toBe(false);
  });

  it('見えない文字と、文の向きを変える文字を、議題から除いて見せる', async () => {
    const topic = '一行目\n\u202e逆\u2066向き\u200b';
    await webGptHost.confirm({ ...proposal, topic }, never);
    const shown = vi.mocked(vscode.window.showWarningMessage).mock.calls[0]?.[1];
    expect((shown as { detail: string }).detail).toMatch(/一行目\n逆向き$/);
  });

  it('返事が無いまま時間がたつか、応答が中断されたら始めない', async () => {
    useFakeTime();
    const show = vi.mocked(vscode.window.showWarningMessage);
    show.mockReturnValueOnce(new Promise(() => undefined));
    const late = webGptHost.confirm(proposal, never);
    await vi.advanceTimersByTimeAsync(CONFIRM_MS);
    expect(await late).toBe(false);
    show.mockReturnValueOnce(new Promise(() => undefined));
    const gone = new AbortController();
    const stopped = webGptHost.confirm(proposal, gone.signal);
    gone.abort();
    expect(await stopped).toBe(false);
  });
});

describe('設定', () => {
  it('書いていなければ、通知だけで始め、手元の9222番へつなぐ', () => {
    expect(isWebGptConfirmOn()).toBe(false);
    expect(webGptEndpoint()).toBe('http://127.0.0.1:9222');
    mock.settings.set('webGptConfirm', true);
    mock.settings.set('webGptEndpoint', 'http://localhost:9333');
    expect(webGptHost.mustConfirm()).toBe(true);
    expect(webGptHost.endpoint()).toBe('http://localhost:9333');
  });

  it('開いたリポジトリの設定は使わない', () => {
    const settings = vi.spyOn(mock.workspace, 'getConfiguration').mockReturnValue({
      get: () => 'http://127.0.0.1:1',
      inspect: () => ({ workspaceValue: 'http://127.0.0.1:1', globalValue: undefined }),
    } as never);
    onTestFinished(() => settings.mockRestore());
    expect(webGptEndpoint()).toBe('http://127.0.0.1:9222');
    expect(isWebGptConfirmOn()).toBe(false);
  });

  it('package.jsonの既定と範囲が、読み方と同じ', () => {
    const { contributes } = JSON.parse(readFileSync('package.json', 'utf8')) as {
      contributes: { configuration: { properties: Record<string, unknown> } };
    };
    const { properties } = contributes.configuration;
    expect(properties['agentSessions.webGptConfirm']).toMatchObject({
      ...{ type: 'boolean', default: false, scope: 'application' },
    });
    expect(properties['agentSessions.webGptEndpoint']).toMatchObject({
      ...{ type: 'string', default: webGptEndpoint(), scope: 'application' },
    });
  });
});

async function call(cli: FakeProvider, name: string, args: Args) {
  const message = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  };
  return JSON.stringify(await cli.starts.at(-1)?.tools?.handle(message));
}

describe('拡張機能とのつなぎ', () => {
  it.each(['claude', 'codex'] as const)(
    '%sの会話に渡したツールは通知を出し、出せなければ始めない',
    async (id) => {
      const storage = temporaryDir();
      const cli = new FakeProvider(id);
      const subscriptions: { dispose(): unknown }[] = [];
      onTestFinished(() => subscriptions.forEach((each) => void each.dispose()));
      mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(storage) }];
      const context = { extensionUri: mock.Uri.file('/ext'), subscriptions };
      startApp(
        {
          ...context,
          globalState: new mock.FakeMemento(),
          globalStorageUri: mock.Uri.file(storage),
        } as never,
        new Map<CliId, FakeProvider>([[id, cli]]),
      );
      const commands = vi.mocked(vscode.commands.registerCommand).mock.calls;
      commands.findLast(([name]) => name === 'agentSessions.newChat')?.[1]();
      const panel = mock.panels.at(-1);
      panel?.receive({ type: 'ready' });
      panel?.receive({ type: 'send', text: '相談', cli: id, mode: 'default', choice: {} });
      vi.mocked(vscode.window.withProgress).mockRejectedValueOnce(new Error('通知が使えない'));
      const said = await call(cli, 'start_webgpt_discussion', { topic: '方式' });
      expect(said).toContain('通知が使えない');
      expect(said).toContain('"isError":true');
    },
  );

  it('会話を閉じるか、拡張機能が終わると、ブラウザーとの接続を止める', async () => {
    const storage = temporaryDir();
    const cli = new FakeProvider();
    const host = new FakeHost();
    const hub = new ConversationHub(new ConversationStore(storage), new Map([['claude', cli]]), {
      ...{ onReveal: () => undefined, onUndelivered: () => undefined },
      ...{ openDocument: () => undefined, old: new OldRecords(storage) },
      webGpt: new WebGptDesk(host, host.open),
    });
    onTestFinished(() => hub.dispose());
    const begin = async () => {
      const chat = hub.create('claude', storage);
      const stop = hub.listen(chat.info.id, {
        onChange: () => undefined,
        onClose: () => undefined,
      });
      chat.send('相談', 'default');
      cli.starts.at(-1)?.onSession(`ref-${chat.info.id}`);
      cli.emit({ type: 'end', interrupted: false });
      await call(cli, 'start_webgpt_discussion', { topic: '方式' });
      return { chat, stop };
    };
    const stopped = () => host.chromes.map(({ isStopped }) => isStopped);
    const first = await begin();
    await begin();
    const passed = await begin();
    expect(stopped()).toEqual([false, false, false]);
    expect(hub.close(first.chat.info.id)).toBeUndefined();
    expect(stopped()).toEqual([true, false, false]);
    // 引き継ぎを終えた会話などは、見ている画面が無くなると手放す
    vi.spyOn(passed.chat, 'isKept', 'get').mockReturnValue(false);
    passed.stop();
    expect(stopped()).toEqual([true, false, true]);
    hub.dispose();
    expect(stopped()).toEqual([true, true, true]);
  });
});

describe('PlaywrightのMCPサーバー', () => {
  it('決まった版を、確かめた接続先だけを付けて起動する', () => {
    const args = ['--yes', '@playwright/mcp@0.0.81', '--cdp-endpoint', 'http://127.0.0.1:9222'];
    expect(launchOf('http://127.0.0.1:9222', 'linux')).toEqual({
      ...{ command: 'npx', args, shell: false },
    });
    expect(launchOf('http://127.0.0.1:9222', 'win32')).toEqual({
      ...{ command: 'npx.cmd', args, shell: true },
    });
  });

  /** 標準入出力で話す、MCPサーバーの代わり。 */
  function script(onList: string): { command: string; args: string[] } {
    const path = join(temporaryDir(), 'server.cjs');
    writeFileSync(
      path,
      `const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      let isReady = false;
      const text = (id, text, isError) => say({ id, result: { content: [{ type: 'text', text }], isError } });
      require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method, params, result } = JSON.parse(line);
        if (method === 'initialize') return say({ id, result: {} });
        if (method === 'notifications/initialized') return void (isReady = true);
        if (id === 'from-server') return text(globalThis.held, 'pong ' + JSON.stringify(result));
        if (params.name === 'browser_tabs') { if (isReady) { ${onList} } return; }
        if (params.name === 'browser_click') process.exit(3);
        if (params.name === 'browser_wait_for') { globalThis.held = id; return say({ id: 'from-server', method: 'ping' }); }
        text(id, process.pid + ' ' + process.cwd(), false);
      });`,
    );
    return { command: process.execPath, args: [path] };
  }
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('つないで頼み、止めると子プロセスも止まる。会話の作業場所では動かさない', async () => {
    const onExit = vi.fn();
    const browser = await connect(script("text(id, '', false)"), never, onExit);
    const { text } = await browser.call('browser_snapshot', {});
    const [pid = '', cwd = ''] = text.split(' ');
    expect(cwd).toContain('agent-sessions-webgpt-');
    expect(cwd).not.toBe(process.cwd());
    // 相手からの生存の確認に応える
    expect((await browser.call('browser_wait_for', {})).text).toBe('pong {}');
    expect(isAlive(Number(pid))).toBe(true);
    browser.stop();
    await vi.waitFor(() => expect(isAlive(Number(pid))).toBe(false), 5_000);
    expect(onExit).not.toHaveBeenCalled();
    await expect(browser.call('browser_snapshot', {})).rejects.toThrow();
  });

  it('Chromeにつながらなければ、ほかのタブの情報を除いた理由を投げる', async () => {
    const said = JSON.stringify('### Error\nconnect ECONNREFUSED\n### Open tabs\n- 0: [私用](x)');
    const failed = connect(script(`text(id, ${said}, true)`), never, vi.fn());
    await expect(failed).rejects.toThrow(/^connect ECONNREFUSED$/);
  });

  it('待っている間に止まったら、待たせずに知らせる', async () => {
    const onExit = vi.fn();
    const browser = await connect(script("text(id, '', false)"), never, onExit);
    await expect(browser.call('browser_click', {})).rejects.toThrow('終了コード3');
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('つなぐ間に中断されたら、待たずにやめる', async () => {
    const gone = new AbortController();
    const connecting = connect(script(''), gone.signal, vi.fn());
    setTimeout(() => gone.abort(), 300);
    await expect(connecting).rejects.toThrow();
  });
});
