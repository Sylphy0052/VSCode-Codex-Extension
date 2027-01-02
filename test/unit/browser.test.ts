import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { env as hostEnv } from 'node:process';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { findForBrowser } from '../../src/core/viewer/browse';
import { browse, canBrowse, copyPlace } from '../../src/host/browser';
import * as mock from '../mocks/vscode';
import { onPlatform, temporaryDir } from './helpers';

// 普段は本物を使う。Windowsの場所のファイルはこの機械に作れないので、そのテストだけ答えを差し替える
vi.mock('../../src/core/viewer/browse', { spy: true });

/** Windowsのコマンドの代わり。受け取った物をファイルに残す。 */
let tools: string;
let work: string;
const SHELL = 'powershell.exe';
function install(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}
/** 起動の道具が受け取ったURLと、コマンドの文。起動していなければundefined。 */
const launched = () =>
  existsSync(join(tools, 'url'))
    ? {
        url: readFileSync(join(tools, 'url'), 'utf8'),
        args: readFileSync(join(tools, 'args'), 'utf8'),
        shared: readFileSync(join(tools, 'shared'), 'utf8'),
      }
    : undefined;
const RECORD = (folder: string) =>
  [
    `printf '%s' "$AGENT_SESSIONS_HTML_URL" > '${folder}/url'`,
    `printf '%s' "$WSLENV" > '${folder}/shared'`,
    `printf '%s\\n' "$@" > '${folder}/args'`,
  ].join('\n');
function onRemote(name: string | undefined): void {
  mock.env.remoteName = name;
  onTestFinished(() => void (mock.env.remoteName = undefined));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  tools = temporaryDir();
  work = temporaryDir();
  vi.stubEnv('PATH', `${tools}${delimiter}${hostEnv['PATH'] ?? ''}`);
  vi.stubEnv('WSLENV', 'KEPT/p');
  install(join(tools, SHELL), RECORD(tools));
  // 本物と同じ形で返す
  install(
    join(tools, 'wslpath'),
    `[ "$1" = -m ] && echo "//wsl.localhost/Ubuntu$2" || echo "W:$2"`,
  );
  writeFileSync(join(work, 'a.html'), 'x');
});

describe('WSLからブラウザーを起動する', () => {
  beforeEach(() => onRemote('wsl'));

  it('記号や日本語を含む場所を1つのURLにして、コマンドの文に入れずに渡す', async () => {
    const name = `報告 #1 100% "x' $(id);&.html`;
    writeFileSync(join(work, name), 'x');
    expect(await browse(name, work)).toBeUndefined();
    const { url, args, shared } = launched() ?? { url: '', args: '', shared: '' };
    expect(url).toMatch(/^file:\/\/wsl\.localhost\/Ubuntu\/[^\s"#]*\.html$/);
    expect(decodeURIComponent(url)).toBe(`file://wsl.localhost/Ubuntu${join(work, name)}`);
    expect(args).toContain('$env:AGENT_SESSIONS_HTML_URL');
    expect(args).not.toContain('.html');
    expect(shared).toBe('KEPT/p:AGENT_SESSIONS_HTML_URL/w');
  });

  it('Windowsのドライブの場所は、ドライブの名前を残したURLにする', async () => {
    install(join(tools, 'wslpath'), 'echo "C:/out/a b.html"');
    expect(await browse('a.html', work)).toBeUndefined();
    expect(launched()?.url).toBe('file:///C:/out/a%20b.html');
  });

  it('断る資料では、起動の道具を動かさない', async () => {
    expect(await browse('none.html', work)).toContain('ファイルが無い');
    expect(await browse('//srv/share/a.html', work)).toContain('ほかの機械');
    expect(launched()).toBeUndefined();
  });

  it.each([
    ['exit 3', '既定のブラウザーが見つからない'],
    ['exit 1', '番号1'],
  ])('起動の道具が「%s」で終わると、理由を返す', async (body, reason) => {
    install(join(tools, SHELL), body);
    expect(await browse('a.html', work)).toContain(reason);
  });

  it('時間切れは、失敗とは分けて伝え、パスのコピーを勧める', async () => {
    install(join(tools, SHELL), 'exec sleep 20');
    const problem = await browse('a.html', work, 300);
    expect(problem).toContain('確かめられなかった');
    expect(problem).toContain('パスをコピー');
  });
});

describe('ほかの環境のブラウザー', () => {
  it('Windowsでは、Windowsに付いている道具を直に動かす', async () => {
    onPlatform('win32');
    vi.stubEnv('SystemRoot', tools);
    const folder = join(tools, 'System32/WindowsPowerShell/v1.0');
    mkdirSync(folder, { recursive: true });
    install(join(folder, SHELL), RECORD(tools));
    install(join(tools, SHELL), 'exit 9');
    vi.mocked(findForBrowser).mockReturnValueOnce({ path: 'C:\\out\\a b.html' });
    expect(await browse('a b.html', 'C:\\out')).toBeUndefined();
    expect(launched()?.url).toBe('file:///C:/out/a%20b.html');
    vi.mocked(findForBrowser).mockReturnValueOnce({ path: '\\\\srv\\share\\a.html' });
    expect(await browse('a.html', '\\\\srv\\share')).toBeUndefined();
    expect(launched()?.url).toBe('file://srv/share/a.html');
    expect(launched()?.shared).toBe('KEPT/p');
  });

  it('macOSとLinuxでは、VS Codeに開かせ、開けなければ伝える', async () => {
    vi.stubEnv('WSL_DISTRO_NAME', '');
    expect(await browse('a.html', work)).toBeUndefined();
    expect(vscode.env.openExternal).toHaveBeenCalledWith(vscode.Uri.file(join(work, 'a.html')));
    mock.openExternal.mockResolvedValueOnce(false);
    expect(await browse('a.html', work)).toContain('起動できなかった');
    expect(launched()).toBeUndefined();
  });

  it('VS Codeの返事が無ければ、10秒で待つのをやめる', async () => {
    vi.stubEnv('WSL_DISTRO_NAME', '');
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    mock.openExternal.mockReturnValueOnce(new Promise(() => undefined));
    const opening = browse('a.html', work);
    const ended = vi.fn();
    void opening.then(ended);
    await vi.advanceTimersByTimeAsync(9_900);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(await opening).toContain('確かめられなかった');
  });

  it('WSLの中で直に動かすVS Codeでも、Windowsのブラウザーを起動する', async () => {
    vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
    expect(await browse('a.html', work)).toBeUndefined();
    expect(launched()).toBeDefined();
    expect(vscode.env.openExternal).not.toHaveBeenCalled();
  });

  it.each(['ssh-remote', 'dev-container', 'attached-container'])(
    '%sでは、開かない。環境変数にWSLの名前があっても同じ',
    async (name) => {
      vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
      onRemote(name);
      expect(canBrowse()).toBe(false);
      expect(await browse('a.html', work)).toContain('この環境');
      expect(launched()).toBeUndefined();
      expect(await copyPlace('a.html', work)).toBeUndefined();
      expect(vscode.env.clipboard.writeText).toHaveBeenCalledWith(join(work, 'a.html'));
    },
  );
});

describe('資料の場所を写す', () => {
  beforeEach(() => onRemote('wsl'));
  const copied = () => vi.mocked(vscode.env.clipboard.writeText).mock.calls.at(-1)?.[0];

  it('WSLでは、無いファイルもWindowsの形で写す', async () => {
    expect(await copyPlace('a.html#risk', work)).toBeUndefined();
    expect(copied()).toBe(`W:${join(work, 'a.html')}`);
    expect(await copyPlace('none.html', work)).toBeUndefined();
    expect(copied()).toBe(`W:${join(work, 'none.html')}`);
  });

  it('ほかの機械の場所は、書いてある文のまま写す', async () => {
    expect(await copyPlace('\\\\srv\\share\\a.html', work)).toBeUndefined();
    expect(copied()).toBe('\\\\srv\\share\\a.html');
  });

  it('改行を含む場所は写さず、理由を返す', async () => {
    expect(await copyPlace('a%0Aecho%20x.html', work)).toContain('見えない文字');
    expect(vscode.env.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('Windowsの形に直せなければ、写さずに理由を返す', async () => {
    install(join(tools, 'wslpath'), 'exit 1');
    expect(await copyPlace('a.html', work)).toBe(
      'パスをコピーできなかった: 場所をWindowsの書き方に直せなかった',
    );
    expect(vscode.env.clipboard.writeText).not.toHaveBeenCalled();
  });
});
