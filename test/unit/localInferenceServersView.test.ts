import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { InferenceServers, ServerUser, ServerView } from '../../src/localInference/server';
import {
  manageInferenceServers,
  parseLocalServerRequest,
  runLocalServerRequest,
  serverSessions,
} from '../../src/view/localInferenceServers';
import type { SharedSession } from '../../src/view/sessionHub';
import { __mock } from '../mocks/vscode';

const ENDPOINT = { id: 'gpu', label: 'GPU', baseUrl: 'http://127.0.0.1:11434' };
const USER: ServerUser = {
  windowId: 'w2',
  provider: 'codex',
  threadId: 't1',
  title: '別の窓の会話',
  activity: 'idle',
};
const STOPPED: ServerView = { state: 'stopped', users: [] };
const OWNED: ServerView = {
  state: 'running',
  owner: 'extension',
  generation: 'g1',
  users: [USER],
};

/** `stop`は、本物と同じく利用中の会話を渡して確かめる。 */
function fakeServers(view: ServerView, ownedUrls: string[] = []) {
  const stopped: string[] = [];
  const servers = {
    describe: vi.fn(() => Promise.resolve(view)),
    ownedUrls: () => Promise.resolve(ownedUrls),
    start: vi.fn(() => Promise.resolve({ ok: true, message: '起動しました' })),
    stop: vi.fn(
      async (
        baseUrl: string,
        _generation: string,
        confirm: (users: readonly ServerUser[]) => Promise<boolean>,
      ) => {
        if (await confirm(view.users)) {
          stopped.push(baseUrl);
        }
        return { ok: true, message: '終わりました' };
      },
    ),
  };
  return { servers: servers as unknown as InferenceServers, calls: servers, stopped };
}

beforeEach(() => {
  __mock.reset();
  vi.restoreAllMocks();
});

describe('serverSessions', () => {
  const shared = (threadId: string, over: Partial<SharedSession> = {}): SharedSession => ({
    threadId,
    title: threadId,
    cwd: undefined,
    provider: 'codex',
    activity: 'idle',
    ...over,
  });

  it('接続先を書かない古い版の会話は記録から補い、クラウドの会話には付けない', () => {
    const selection = { endpointId: 'gpu', modelId: 'm', modelDigest: 'd' };
    const store = {
      get: (provider: string, id: string) =>
        provider === 'codex' && id !== 'cloud'
          ? { ...selection, endpointId: id === 'gone' ? 'gone' : 'gpu' }
          : undefined,
    };
    const windows = [
      { windowId: 'w1', sessions: [shared('new', { localBaseUrl: 'http://127.0.0.1:9' })] },
      {
        windowId: 'w2',
        sessions: [shared('old'), shared('gone'), shared('cloud')],
      },
      { windowId: 'w3', sessions: [shared('old', { provider: 'claude' })] },
    ];
    expect(
      serverSessions(windows, store, [ENDPOINT]).map((s) => [s.windowId, s.threadId, s.baseUrl]),
    ).toEqual([
      ['w1', 'new', 'http://127.0.0.1:9'],
      ['w2', 'old', ENDPOINT.baseUrl],
      ['w2', 'gone', undefined],
      ['w2', 'cloud', undefined],
      ['w3', 'old', undefined],
    ]);
    const unknown = serverSessions(windows, store, [ENDPOINT]).filter((s) => s.isEndpointUnknown);
    expect(unknown.map((s) => s.threadId)).toEqual(['gone']);
    // 記録の無い会話のモデルは、分からないまま渡す（Issue #2434）
    expect(serverSessions(windows, store, [ENDPOINT]).map((s) => [s.threadId, s.modelId])).toEqual([
      ['new', 'm'],
      ['old', 'm'],
      ['gone', 'm'],
      ['cloud', undefined],
      ['old', undefined],
    ]);
  });

  it('Antigravityのローカルの会話も数え、接続先の無い会話は接続先を特定できない会話にする（Issue #2434）', () => {
    const store = { get: vi.fn(() => undefined) };
    const local = {
      provider: 'antigravity' as const,
      title: 'agy',
      activity: 'idle' as const,
    };
    const windows = [
      {
        windowId: 'w1',
        sessions: [],
        localSessions: [
          { ...local, threadId: 'a1', localBaseUrl: 'http://127.0.0.1:9', modelId: 'm1' },
          { ...local, threadId: 'a2' },
        ],
      },
    ];
    expect(serverSessions(windows, store, [ENDPOINT])).toEqual([
      {
        windowId: 'w1',
        provider: 'antigravity',
        threadId: 'a1',
        title: 'agy',
        activity: 'idle',
        baseUrl: 'http://127.0.0.1:9',
        modelId: 'm1',
      },
      {
        windowId: 'w1',
        provider: 'antigravity',
        threadId: 'a2',
        title: 'agy',
        activity: 'idle',
        baseUrl: undefined,
        isEndpointUnknown: true,
      },
    ]);
    // 推論先の記録はClaude Code・Codexの会話のIDで引くもので、タブのIDでは引かない
    expect(store.get).not.toHaveBeenCalled();
  });
});

describe('画面からの要求', () => {
  it('形の合わない要求は受けない', () => {
    expect(parseLocalServerRequest({ endpointId: 'gpu', action: 'start' })).toEqual({
      endpointId: 'gpu',
      action: 'start',
    });
    expect(parseLocalServerRequest({ action: 'start' })).toBeUndefined();
    expect(parseLocalServerRequest({ endpointId: 'gpu', action: 'kill' })).toBeUndefined();
    // 世代の無い停止は、どのサーバーを見て求めたのか分からない
    expect(parseLocalServerRequest({ endpointId: 'gpu', action: 'stop' })).toBeUndefined();
  });

  it('登録に無い接続先では何も起動しない', async () => {
    const { servers, calls } = fakeServers(STOPPED);
    const { result } = await runLocalServerRequest(servers, [ENDPOINT], {
      endpointId: 'other',
      action: 'start',
    });
    expect(result.ok).toBe(false);
    expect(calls.start).not.toHaveBeenCalled();
  });

  it('停止の確認に影響する会話を出し、応じたときだけ止める。会話のIDは画面へ返さない', async () => {
    const { servers, stopped } = fakeServers(OWNED);
    const warn = vi.spyOn(vscode.window, 'showWarningMessage');
    const request = { endpointId: 'gpu', action: 'stop', generation: 'g1' } as const;

    __mock.showWarningMessageAnswer = undefined;
    await runLocalServerRequest(servers, [ENDPOINT], request);
    expect(stopped).toEqual([]);
    const [, options] = warn.mock.calls[0] as unknown as [string, vscode.MessageOptions];
    expect(options).toMatchObject({ modal: true });
    expect(options.detail).toContain(USER.title);

    __mock.showWarningMessageAnswer = '停止する';
    const { server } = await runLocalServerRequest(servers, [ENDPOINT], request);
    expect(stopped).toEqual([ENDPOINT.baseUrl]);
    expect(server).toMatchObject({ generation: 'g1', users: [USER.title] });
  });
});

describe('コマンド', () => {
  it('停止中の接続先を選ぶと起動する', async () => {
    const { servers, calls } = fakeServers(STOPPED);
    __mock.showQuickPickAnswer = (items) => items[0];
    await manageInferenceServers(servers, [ENDPOINT]);
    expect(calls.start).toHaveBeenCalledWith(ENDPOINT.baseUrl);
    expect(__mock.messages.infos).toContain('起動しました');
  });

  it('登録を消した接続先に残ったサーバーも止められる。同じサーバーは重ねて出さない', async () => {
    const left = 'http://127.0.0.1:9';
    const { servers, stopped } = fakeServers(OWNED, ['http://localhost:11434', left]);
    let count = 0;
    __mock.showQuickPickAnswer = (items) => {
      count = items.length;
      return items.at(-1);
    };
    await manageInferenceServers(servers, [ENDPOINT]);
    expect(count).toBe(2);
    expect(stopped).toEqual([left]);
  });

  it('外部で起動したサーバーを選んでも、起動も停止もしない', async () => {
    const { servers, calls } = fakeServers({ state: 'running', owner: 'external', users: [] });
    __mock.showQuickPickAnswer = (items) => items[0];
    await manageInferenceServers(servers, [ENDPOINT]);
    expect(calls.start).not.toHaveBeenCalled();
    expect(calls.stop).not.toHaveBeenCalled();
  });

  it('登録が無ければ、設定を案内する', async () => {
    const { servers } = fakeServers(STOPPED);
    await manageInferenceServers(servers, []);
    expect(__mock.messages.infos[0]).toContain('agent.localInference.endpoints');
    expect(__mock.executedCommands).toContain('workbench.action.openSettings');
  });
});
