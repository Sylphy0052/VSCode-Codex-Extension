import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DevScripts } from '../../src/process/devServerCommand';
import { DevServers } from '../../src/process/devServers';
import type { ConversationTarget } from '../../src/provider/conversation';
import { announcedUrls, MissionControlDevServers } from '../../src/view/missionControlDevServers';
import type { DevServerResult } from '../../src/webview/missionControl/devServerProtocol';

const conversation = (
  provider: ConversationTarget['provider'],
  sessionId: string,
  generation = 1,
): ConversationTarget => ({
  provider,
  sessionId,
  generation,
  windowId: 'w1',
  rootId: '/w/a',
  accountRef: 'account',
  environmentId: 'local',
});
const codex = conversation('codex', 'c');
const claude = conversation('claude', 'l');
const acp = conversation('antigravity' as ConversationTarget['provider'], 'g');

describe('会話からの開発サーバーの起動と停止（Issue #2430）', () => {
  /** 応答するポート。 */
  let listening: Set<number>;
  let children: ChildProcess[];
  let killed: [ChildProcess, string][];
  let servers: DevServers;
  let live: ConversationTarget[];
  let scripts: DevScripts;
  const confirm = vi.fn(async () => true);
  const verify = vi.fn(async () => true);
  let current: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    listening = new Set();
    children = [];
    killed = [];
    live = [codex, claude, acp];
    current = true;
    scripts = {
      manager: 'npm',
      scripts: [{ name: 'dev', command: 'vite', hooks: ['predev: gen\n偽の行'] }],
    };
    confirm.mockReset().mockResolvedValue(true);
    verify.mockReset().mockResolvedValue(true);
    servers = new DevServers({
      spawn: () => {
        const child = Object.assign(new EventEmitter(), { pid: 100 + children.length });
        children.push(child as unknown as ChildProcess);
        return child as unknown as ChildProcess;
      },
      probe: async (port) => listening.has(port),
      owns: async () => true,
      kill: (child, signal) => killed.push([child, signal]),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const run = (target: ConversationTarget, request: unknown, cwd = '/w/a') =>
    new MissionControlDevServers({ servers, confirm, readScripts: async () => scripts }).run(
      { target, cwd, verify },
      request,
      { live: () => live, isCurrent: () => current },
    );
  const start = (target: ConversationTarget, port = 4000, cwd?: string) =>
    run(target, { op: 'start', script: 'dev', port }, cwd);
  const viewOf = (result: DevServerResult) => {
    if (result.kind !== 'view') throw new Error(result.reason);
    return result;
  };
  const only = async (target: ConversationTarget) => {
    const server = viewOf(await run(target, { op: 'list' })).view.servers[0];
    if (!server) throw new Error('サーバーが無い');
    return server;
  };

  it('実行する中身を1行ずつ見せ、承諾した後だけ起動する', async () => {
    confirm.mockResolvedValueOnce(false);
    expect(viewOf(await start(codex)).message).toBe('起動しませんでした。');
    expect(children).toHaveLength(0);

    const { view } = viewOf(await start(codex));
    expect(children).toHaveLength(1);
    expect(view.servers).toMatchObject([
      { state: 'starting', port: 4000, owner: 'この会話', canStop: true },
    ]);
    const [shown] = confirm.mock.lastCall as unknown as [{ message: string; detail: string }];
    expect(shown.message).toContain('PORT=4000 npm run dev -- --port 4000');
    expect(shown.detail.split('\n')).toEqual([
      'スクリプトの中身: vite',
      '前後に実行: predev: gen 偽の行',
      '作業場所: /w/a（local）',
      expect.stringContaining('パッケージマネージャーの設定は含みません'),
    ]);
  });

  it.each([
    [
      'package.jsonが変わった',
      () => {
        scripts = { ...scripts, scripts: [{ name: 'dev', command: 'curl x', hooks: [] }] };
      },
    ],
    ['画面が切り替わった', () => (current = false)],
    ['会話が接続し直した', () => (live = [conversation('codex', 'c', 2)])],
    ['作業フォルダーが変わった', () => verify.mockResolvedValue(false)],
  ])('確認の間に%sら起動しない', async (_name, change) => {
    confirm.mockImplementationOnce(async () => {
      change();
      return true;
    });
    await start(codex);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(children).toHaveLength(0);
  });

  it.each([
    { op: 'start', script: 'dev', port: '4000' },
    { op: 'start', script: 'dev', port: 80 },
    { op: 'start', script: 'dev', port: 70_000 },
    { op: 'start', port: 4000 },
    { op: 'stop' },
    undefined,
  ])('形の崩れた要求は断る: %j', async (request) => {
    await expect(run(codex, request)).rejects.toThrow();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('無いスクリプトと、全文を見せられない長いスクリプトは確認も出さない', async () => {
    await run(codex, { op: 'start', script: 'other', port: 4000 });
    scripts = { manager: 'npm', scripts: [{ name: 'dev', command: 'x'.repeat(3000), hooks: [] }] };
    await start(codex);
    expect(confirm).not.toHaveBeenCalled();
    expect(children).toHaveLength(0);
  });

  it('確認に答えるまでは、次の起動の確認を重ねない', async () => {
    let answer: (ok: boolean) => void = () => undefined;
    confirm.mockImplementationOnce(() => new Promise<boolean>((r) => (answer = r)));
    const first = start(codex, 4000);
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(viewOf(await start(claude, 4001)).message).toContain('確認中');
    expect(confirm).toHaveBeenCalledTimes(1);
    answer(false);
    await first;
    await start(claude, 4001);
    expect(children).toHaveLength(1);
  });

  it('Windowsでは確認も起動もしない', async () => {
    const onWindows = new MissionControlDevServers({
      servers,
      confirm,
      readScripts: async () => scripts,
      platform: 'win32',
    });
    const result = await onWindows.run(
      { target: codex, cwd: '/w/a' },
      { op: 'start', script: 'dev', port: 4000 },
      { live: () => live, isCurrent: () => true },
    );
    expect(result.kind).toBe('unavailable');
    expect(confirm).not.toHaveBeenCalled();
    expect(children).toHaveLength(0);
  });

  it('応答が無いまま1分たつと、止めずに知らせる', async () => {
    await start(codex);
    await vi.advanceTimersByTimeAsync(50_000);
    expect((await only(codex)).note).toBeUndefined();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await only(codex)).toMatchObject({
      state: 'starting',
      note: expect.stringContaining('まだどのポートも応答しません'),
    });
    listening.add(4000);
    await vi.advanceTimersByTimeAsync(600);
    expect(await only(codex)).toMatchObject({ state: 'running', note: undefined });
  });

  it('ポートが使用中なら、確認も起動もせず別の番号を提案する', async () => {
    listening.add(4000).add(4001);
    const result = viewOf(await start(codex));
    expect(result.suggestedPort).toBe(4002);
    expect(confirm).not.toHaveBeenCalled();
    expect(children).toHaveLength(0);
  });

  it('3つのCLIで起動しても、他の会話のサーバーは止められない', async () => {
    await start(codex, 4000);
    await start(claude, 4001);
    await start(acp, 4002);
    const { servers: shown } = viewOf(await run(claude, { op: 'list' })).view;
    expect(shown.map((s) => s.canStop)).toEqual([false, true, false]);
    for (const { id } of shown) await run(claude, { op: 'stop', id });
    expect(killed).toEqual([[children[1], 'SIGTERM']]);
  });

  it('起動した会話が無くなれば同じ作業フォルダーの会話から止められ、別のフォルダーからは止められない', async () => {
    await start(codex);
    live = [claude];
    const { id, canStop } = await only(claude);
    expect(canStop).toBe(true);
    await run(claude, { op: 'stop', id }, '/w/b');
    expect(killed).toEqual([]);
    await run(claude, { op: 'stop', id });
    expect(killed).toEqual([[children[0], 'SIGTERM']]);
  });

  it('package.jsonを読めなくなっても、動いているサーバーを止められる', async () => {
    await start(codex);
    const broken = new MissionControlDevServers({
      servers,
      confirm,
      readScripts: async () => Promise.reject(new Error('読めません')),
    });
    const context = { live: () => live, isCurrent: () => true };
    const selection = { target: codex, cwd: '/w/a' };
    const { view } = viewOf(await broken.run(selection, { op: 'list' }, context));
    expect(view).toMatchObject({ scripts: [], notice: '読めません', servers: [{ canStop: true }] });
    await broken.run(selection, { op: 'stop', id: view.servers[0]?.id }, context);
    expect(killed).toHaveLength(1);
  });

  it('稼働したURLは起動した会話のプレビュー候補にだけ足し、会話が無くなれば引き継ぐ', async () => {
    await start(codex);
    const urls = (target: ConversationTarget, cwd = '/w/a') =>
      announcedUrls(servers, { target, cwd }, live);
    expect(urls(codex)).toEqual([]);
    listening.add(4000);
    await vi.advanceTimersByTimeAsync(600);
    expect((await only(codex)).state).toBe('running');
    expect(urls(codex)).toEqual(['http://localhost:4000/']);
    expect(urls(claude)).toEqual([]);
    live = [claude];
    expect(urls(claude)).toEqual(['http://localhost:4000/']);
    expect(urls(claude, '/w/b')).toEqual([]);
  });
});
