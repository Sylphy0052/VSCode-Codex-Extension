import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { AppServerConnectionPort } from '../../src/appserver/connection';
import { noDefaults } from '../../src/codex/configToml';
import { emptyConfig } from '../../src/codex/types';
import type { JsonRpcMessage } from '../../src/codex/jsonRpc';
import { prepareLocalLaunch, type LocalLaunchResult } from '../../src/localInference/launch';
import { LocalInferenceSessionStore } from '../../src/localInference/sessionStore';
import { LOCAL_BLOCKED_MESSAGES } from '../../src/localInference/transferGuard';
import { FileMentionCatalog } from '../../src/provider/fileMentions';
import type { FileSystemPort } from '../../src/session/ports';
import { ChatViewManager } from '../../src/view/chatView';
import type { SettingsProvider } from '../../src/view/settingsProvider';
import { __mock } from '../mocks/vscode';

vi.mock('../../src/localInference/launch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/localInference/launch')>()),
  prepareLocalLaunch: vi.fn(),
}));

const ENDPOINT = { id: 'gpu', label: 'GPUサーバー', baseUrl: 'http://127.0.0.1:11434' };
const MODEL = 'gpt-oss:20b';
const CHOICE = { endpointId: 'gpu', modelId: MODEL };
const SELECTION = { ...CHOICE, modelDigest: 'abc' };
const PREPARED: LocalLaunchResult = {
  ok: true,
  launch: { endpoint: ENDPOINT, modelId: MODEL, modelDigest: 'abc', contextTokens: 100_000 },
};
const REFUSED: LocalLaunchResult = { ok: false, message: '接続できません' };
const LOCAL = { model: MODEL, modelProvider: 'agent_local_gpu' };
const CLOUD = { model: 'gpt-6.3-astra', modelProvider: 'openai' };
const CWD = '/workspace/root';

type Entry = {
  modelSettings: { model: string; effort: string };
  session: { getState: () => { items: unknown[] } };
};
type Internals = Record<string, (...args: unknown[]) => unknown> & { panels: Map<string, Entry> };

/** 会話の画面と、決めた応答をすぐ返すapp-serverの代わりを組む。 */
function setup(replies: Record<string, unknown> = {}) {
  const sent: [method: string, params: Record<string, unknown>][] = [];
  let started = 0;
  const reply = (method: string): unknown => {
    if (method in replies) return replies[method];
    if (method === 'turn/start') return { turn: { id: 'turn-1' } };
    if (method !== 'thread/start') return {};
    started += 1;
    return { thread: { id: `thread-${started}` }, ...LOCAL };
  };
  const connection: AppServerConnectionPort = {
    ensureStarted: () => Promise.resolve(),
    request: (method, params): Promise<JsonRpcMessage> => {
      sent.push([method, (params ?? {}) as Record<string, unknown>]);
      return Promise.resolve({ id: sent.length, result: reply(method) });
    },
    dispose: () => undefined,
  };
  const manager = new ChatViewManager(
    () => 'codex',
    {
      snapshot: () => ({
        models: [],
        efforts: [],
        model: '',
        reasoningEffort: '',
        approvalMode: '',
        sandbox: '',
        defaults: noDefaults,
        profile: '',
      }),
      update: () => Promise.resolve(true),
    } as unknown as SettingsProvider,
    '/fake/codex-home',
    {
      readTextFile: () => Promise.resolve(undefined),
      readFirstLine: () => Promise.resolve(undefined),
      readTail: () => Promise.resolve(undefined),
      mtimeMs: () => Promise.resolve(undefined),
      listRollouts: () => Promise.resolve([]),
      listJsonl: () => Promise.resolve([]),
      listMarkdown: () => Promise.resolve([]),
      readHead: () => Promise.resolve([]),
      readBase64File: () => Promise.resolve(undefined),
    } as FileSystemPort,
    new FileMentionCatalog({
      scan: () => Promise.resolve([]),
      readText: () => Promise.resolve(undefined),
    }),
    { info: () => undefined, warn: () => undefined, error: () => undefined, show: () => undefined },
    () => undefined,
    () => false,
    () => undefined,
    () => connection,
  );
  const store = new LocalInferenceSessionStore();
  manager.setLocalInferenceSessions(store);
  const internals = manager as unknown as Internals;
  return {
    manager,
    store,
    sent,
    replies,
    internals,
    entry: (id: string): Entry => {
      const found = internals.panels.get(id);
      if (found === undefined) throw new Error(`会話がありません: ${id}`);
      return found;
    },
    paramsOf: (method: string) => sent.filter(([m]) => m === method).map(([, params]) => params),
  };
}

const prepare = vi.mocked(prepareLocalLaunch);

beforeEach(() => {
  __mock.reset();
  __mock.setWorkspaceFolder(CWD);
  __mock.setConfig('codex', { model: 'gpt-6.3-astra', reasoningEffort: 'high' });
  __mock.setConfig('agent', { 'localInference.endpoints': [ENDPOINT] });
  prepare.mockReset();
  prepare.mockResolvedValue(PREPARED);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Codexの会話をローカルの推論先で始める', () => {
  it('最初の指示より前に記録し、選んだモデルへ送る', async () => {
    const { manager, store, paramsOf, entry } = setup();

    const id = await manager.openNewWithPrompt(
      CWD,
      'こんにちは',
      undefined,
      undefined,
      undefined,
      undefined,
      CHOICE,
    );

    expect(id).toBe('thread-1');
    expect(paramsOf('thread/start')).toEqual([expect.objectContaining(LOCAL)]);
    const [turn] = paramsOf('turn/start');
    expect(turn).toMatchObject({ threadId: 'thread-1', model: MODEL });
    expect(turn).not.toHaveProperty('effort');
    expect(store.get('codex', 'thread-1')).toEqual(SELECTION);
    expect(manager.mustStayLocal('thread-1')).toBe(true);
    expect(JSON.stringify(entry('thread-1').session.getState().items)).toContain(ENDPOINT.baseUrl);
    // 会話の設定欄で、読み込みの状態を調べるモデル（Issue #2436）
    const settings = await manager.controlSessionAsync('thread-1', { kind: 'sessionSettings' });
    expect(settings.settings?.localModel).toEqual({ ...SELECTION, baseUrl: ENDPOINT.baseUrl });
    // 推論サーバーを使う会話として、ほかのウィンドウへ知らせる接続先（Issue #2435）
    expect(manager.managedSessions()[0]?.localModel?.baseUrl).toBe(ENDPOINT.baseUrl);
  });

  it('照合に通らなければ、外部のモデルでも始めない', async () => {
    const { manager, sent } = setup();
    prepare.mockResolvedValue(REFUSED);
    const error = vi.spyOn(vscode.window, 'showErrorMessage');

    expect(await manager.openNewLocal(CWD, CHOICE)).toBeUndefined();

    expect(sent.map(([method]) => method)).not.toContain('thread/start');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('接続できません'));
  });

  it('app-serverが別の提供元で始めたら、指示を送らない', async () => {
    const { manager, paramsOf } = setup({
      'thread/start': { thread: { id: 'thread-1' }, ...CLOUD },
    });

    const id = await manager.openNewWithPrompt(
      CWD,
      '秘密の話',
      undefined,
      undefined,
      undefined,
      undefined,
      CHOICE,
    );

    expect(id).toBeUndefined();
    expect(paramsOf('turn/start')).toEqual([]);
  });

  it('プロファイルとは併用させない', async () => {
    const { manager, sent } = setup();

    expect(
      await manager.openNewWithPrompt(
        CWD,
        'こんにちは',
        undefined,
        undefined,
        undefined,
        'p1',
        CHOICE,
      ),
    ).toBeUndefined();

    expect(sent).toEqual([]);
  });
});

describe('Codexのローカルの会話から内容を渡す操作', () => {
  /** 会話の内容が外へ出る入口。 */
  const HANDLERS = [
    'startSecondOpinionFor',
    'startReconsiderationFor',
    'startDebateFromButton',
    'startDocReviewFromButton',
    'secondOpinionPortFor',
    'discussWithWebGptIn',
  ] as const;

  async function openLocal() {
    const context = setup();
    await context.manager.openNewLocal(CWD, CHOICE);
    return { ...context, local: context.entry('thread-1') };
  }

  it.each([...LOCAL_BLOCKED_MESSAGES.keys()])('%s は断る', async (type) => {
    const { internals, local } = await openLocal();
    const info = vi.spyOn(vscode.window, 'showInformationMessage');
    const handlers = HANDLERS.map((name) => (internals[name] = vi.fn()));

    await internals['handleMessage']?.(local, { type, text: '' });

    for (const handler of handlers) {
      expect(handler).not.toHaveBeenCalled();
    }
    expect(info).toHaveBeenCalledWith(expect.stringContaining('ローカルの会話'));
  });

  it('画面を通らない入口も断る', async () => {
    const { manager, internals, local } = await openLocal();

    expect(await internals['startDebateFromTool']?.(local, {})).toMatchObject({ accepted: false });
    expect(await internals['startRoadmapOrchestratorFromTool']?.(local, {})).toMatchObject({
      accepted: false,
      reason: expect.stringContaining('ローカルの会話'),
    });
    expect(manager.takeoverSource('thread-1')?.blocked()).toContain('ローカルの会話');
    expect(
      manager.controlSession('thread-1', { kind: 'sideQuestion', text: '何をしていますか' }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('ローカルの会話') });
  });

  it('他の会話と話すツールを渡さない', async () => {
    const context = setup();
    const register = vi.fn();
    context.manager.setSessionMessaging({ register } as never);

    await context.manager.openNewLocal(CWD, CHOICE);

    expect(register).not.toHaveBeenCalled();
  });

  it('先頭から書き直した会話へ、会話ごとの承認設定を引き継ぐ（Issue #2797）', async () => {
    const { manager, internals, entry } = setup();
    const permissions = { approvalMode: 'untrusted', sandbox: 'read-only' };
    await manager.openNewLocal(CWD, CHOICE, { ...emptyConfig, ...permissions });

    await internals['handleMessage']?.(entry('thread-1'), { type: 'editResend', text: '直す' });

    expect(entry('thread-2')).toMatchObject({ taskConfig: permissions });
  });

  it('途中でモデルとeffortを変えさせない', async () => {
    const { internals, local } = await openLocal();

    await internals['handleMessage']?.(local, {
      type: 'config',
      key: 'model',
      value: 'gpt-6.3-astra',
    });
    expect(
      await internals['applySessionSetting']?.(local, { setting: 'effort', value: 'high' }),
    ).toContain('ローカルの会話');
    await internals['switchModelInPlace']?.(local, 'gpt-6.3-astra');

    expect(local.modelSettings).toEqual({ model: MODEL, effort: '' });
  });

  it('クリアした後の会話も、同じ推論先で始める。照合できなければ消さない', async () => {
    const { internals, local, paramsOf, store } = await openLocal();

    prepare.mockResolvedValue(REFUSED);
    await internals['clearFromHub']?.(local);
    expect(internals.panels.get('thread-1')).toBe(local);
    expect(paramsOf('thread/start')).toHaveLength(1);

    prepare.mockResolvedValue(PREPARED);
    await internals['clearFromHub']?.(local);
    expect(paramsOf('thread/start')[1]).toMatchObject(LOCAL);
    expect(store.get('codex', 'thread-2')).toEqual(SELECTION);
  });

  it('続けて2回クリアしても、新しい会話は1つだけ開く', async () => {
    const { internals, local, paramsOf } = await openLocal();

    await Promise.all([internals['clearFromHub']?.(local), internals['clearFromHub']?.(local)]);

    expect(paramsOf('thread/start')).toHaveLength(2);
  });

  it('スレッドidが決まる前の会話も、同じ推論先で引き継ぐ', async () => {
    const { internals, local } = await openLocal();
    const starting = {
      localLaunch: (local as unknown as { localLaunch: unknown }).localLaunch,
      session: { threadId: undefined },
    };

    expect(await internals['successorInference']?.(starting)).toMatchObject({
      ok: true,
      launch: { modelId: MODEL },
    });
    prepare.mockResolvedValue(REFUSED);
    expect(await internals['successorInference']?.(starting)).toEqual({ ok: false });
  });
});

describe('Codexのローカルの会話を開き直す', () => {
  const ID = '11111111-1111-4111-8111-111111111111';

  it('記録した推論先を渡して再開する', async () => {
    const { manager, store, paramsOf, entry } = setup({
      'thread/resume': { thread: { id: ID }, ...LOCAL },
    });
    await store.set('codex', ID, SELECTION);

    await manager.openThread(ID, '会話', CWD);
    await vi.waitFor(() => expect(paramsOf('thread/resume')).toHaveLength(1));

    expect(paramsOf('thread/resume')[0]).toMatchObject({ threadId: ID, ...LOCAL });
    await vi.waitFor(() => expect(entry(ID).modelSettings).toEqual({ model: MODEL, effort: '' }));
  });

  it('照合に通らなければ、外部のモデルで再開しない', async () => {
    const { manager, store, paramsOf } = setup();
    await store.set('codex', ID, SELECTION);
    prepare.mockResolvedValue(REFUSED);

    await manager.openThread(ID, '会話', CWD);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());

    expect(paramsOf('thread/resume')).toEqual([]);
  });

  it('記録を失った会話は、外部のモデルへ送らずに断る', async () => {
    const { manager, paramsOf } = setup({
      'thread/resume': { thread: { id: ID }, ...LOCAL },
    });

    await manager.openThread(ID, '会話', CWD);
    await vi.waitFor(() => expect(manager.mustStayLocal(ID)).toBe(true));

    expect(paramsOf('turn/start')).toEqual([]);
  });
});
