import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { ClaudeSessionStore } from '../../src/claude/sessionStore';
import { LocalInferenceSessionStore } from '../../src/localInference/sessionStore';
import {
  LOCAL_BLOCKED_MESSAGES,
  LOCAL_BLOCKED_TRANSFERS,
} from '../../src/localInference/transferGuard';
import { FileMentionCatalog } from '../../src/provider/fileMentions';
import type { FileSystemPort } from '../../src/session/ports';
import { ClaudeChatViewManager } from '../../src/view/claudeChatView';
import { parseSessionSettingsDetail } from '../../src/view/sessionHub';
import type { SettingsProvider } from '../../src/view/settingsProvider';

vi.mock('../../src/claude/usageProbe', () => ({
  ClaudeUsageProbe: class {
    read(): Promise<undefined> {
      return Promise.resolve(undefined);
    }
  },
}));

const LOCAL = 'local-session';
const CLOUD = 'cloud-session';

/** 会話の内容が外へ出る入口。ローカルの会話で1つでも呼ばれたら漏れている。 */
const HANDLERS = [
  'startSecondOpinionFor',
  'startReconsiderationFor',
  'startDebateFromButton',
  'secondOpinionPortFor',
] as const;

async function setup() {
  const manager = new ClaudeChatViewManager(
    () => 'claude',
    { readTextFile: async () => undefined } as unknown as FileSystemPort,
    new FileMentionCatalog({ scan: async () => [], readText: async () => undefined }),
    '/fake/claude-home',
    {} as unknown as ClaudeSessionStore,
    {} as unknown as SettingsProvider,
    { info: () => undefined, warn: () => undefined, error: () => undefined, show: () => undefined },
    () => undefined,
    () => undefined,
    () => false,
    undefined,
    undefined,
    mkdtempSync(join(tmpdir(), 'claude-local-inference-')),
  );
  const store = new LocalInferenceSessionStore();
  await store.set('claude', LOCAL, { endpointId: 'gpu', modelId: 'm', modelDigest: 'd' });
  manager.setLocalInferenceSessions(store);

  const entryOf = (id: string) => ({
    cwd: '/work',
    title: id,
    disposed: false,
    taskManaged: false,
    inputLock: false,
    displayOnly: false,
    modelSettings: { model: 'before', effort: '' },
    loop: { running: false },
    trace: { info: () => undefined, warn: () => undefined },
    session: {
      threadId: id,
      localLaunch: undefined,
      setModel: vi.fn(),
      setEffort: vi.fn(),
      setEffortBySlashCommand: vi.fn(),
      getState: () => ({
        items: [],
        approvals: [],
        prompts: [],
        queued: [],
        held: [],
        backgroundTerminals: [],
        busy: false,
      }),
    },
  });
  const internals = manager as unknown as Record<string, ReturnType<typeof vi.fn>> & {
    panels: Map<string, unknown>;
  };
  const local = entryOf(LOCAL);
  const cloud = entryOf(CLOUD);
  internals.panels.set(LOCAL, local);
  internals.panels.set(CLOUD, cloud);
  return { manager, internals, local, cloud };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ローカルの会話から内容を渡す操作', () => {
  it('断る操作の一覧', () => {
    // 減らすときは、その操作がローカルの会話の内容を外部へ送らなくなったことを確かめる
    expect(Object.keys(LOCAL_BLOCKED_TRANSFERS).sort()).toEqual([
      'debate',
      'orchestrator',
      'reconsider',
      'secondOpinion',
      'sideQuestion',
      'takeover',
      'webGpt',
    ]);
    expect([...LOCAL_BLOCKED_MESSAGES.keys()].sort()).toEqual([
      'askChatGptDiscuss',
      'debate',
      'reconsider',
      'secondOpinion',
      'secondOpinionApprove',
      'secondOpinionContinue',
      'secondOpinionDraft',
      'secondOpinionUpdateMaterial',
      'webGptDiscussion',
    ]);
  });

  it.each([...LOCAL_BLOCKED_MESSAGES.keys()])('%s はローカルの会話で断る', async (type) => {
    const { internals, local } = await setup();
    const info = vi.spyOn(vscode.window, 'showInformationMessage');
    for (const name of HANDLERS) {
      internals[name] = vi.fn();
    }

    (internals['dispatchMessage'] as unknown as (e: unknown, m: unknown) => void).call(
      internals,
      local,
      { type, text: '' },
    );

    for (const name of HANDLERS) {
      expect(internals[name]).not.toHaveBeenCalled();
    }
    expect(info).toHaveBeenCalledWith(expect.stringContaining('ローカルの会話'));
  });

  it('クラウドの会話では、これまでどおり始まる', async () => {
    const { internals, cloud } = await setup();
    internals['startSecondOpinionFor'] = vi.fn();

    (internals['dispatchMessage'] as unknown as (e: unknown, m: unknown) => void).call(
      internals,
      cloud,
      { type: 'secondOpinion' },
    );

    expect(internals['startSecondOpinionFor']).toHaveBeenCalledWith(cloud);
  });

  it('画面を通らない入口も断る', async () => {
    const { manager, internals, local, cloud } = await setup();
    const call = (name: string, ...args: unknown[]): unknown =>
      (internals[name] as unknown as (...a: unknown[]) => unknown).call(internals, ...args);

    expect(await call('startDebateFromTool', local, {})).toMatchObject({ accepted: false });
    expect(await call('startRoadmapOrchestratorFromTool', local, {})).toMatchObject({
      accepted: false,
      reason: expect.stringContaining('ローカルの会話'),
    });
    expect(manager.takeoverSource(LOCAL)?.blocked()).toContain('ローカルの会話');
    expect(manager.takeoverSource(CLOUD)?.blocked()).toBeUndefined();

    const ask = { kind: 'sideQuestion', text: '何をしていますか' } as const;
    internals['beginSideQuestionRun'] = vi.fn();
    expect(manager.controlSession(LOCAL, ask)).toMatchObject({
      ok: false,
      error: expect.stringContaining('ローカルの会話'),
    });
    expect(internals['beginSideQuestionRun']).not.toHaveBeenCalled();
    expect(cloud.session.threadId).toBe(CLOUD);
  });

  it('メッセージングにもAdvisorにも登録しない', async () => {
    const { manager, internals, local } = await setup();
    const register = vi.fn();
    manager.setSessionMessaging({ register } as never);

    (internals['registerSessionMessaging'] as unknown as (e: unknown, id: string) => void).call(
      internals,
      local,
      LOCAL,
    );
    (internals['registerAdvisor'] as unknown as (e: unknown, id: string) => void).call(
      internals,
      local,
      LOCAL,
    );

    expect(register).not.toHaveBeenCalled();
    expect(local).not.toHaveProperty('advisor');
  });
});

describe('ローカルの会話のモデル', () => {
  it.each(['model', 'reasoningEffort'])('画面から %s を変えられない', async (key) => {
    const { internals, local } = await setup();
    internals['refreshSettings'] = vi.fn();
    internals['persistModelSettings'] = vi.fn();

    await (
      internals['applyConfig'] as unknown as (e: unknown, k: string, v: string) => Promise<void>
    ).call(internals, local, key, 'opus');

    expect(local.modelSettings).toEqual({ model: 'before', effort: '' });
    expect(local.session.setModel).not.toHaveBeenCalled();
    expect(local.session.setEffort).not.toHaveBeenCalled();
    expect(internals['persistModelSettings']).not.toHaveBeenCalled();
    // 選び直した表示を元へ戻す
    expect(internals['refreshSettings']).toHaveBeenCalledWith(local);
  });

  it('エージェントのツールと統括ページからも変えられない', async () => {
    const { internals, local } = await setup();
    const call = (name: string, ...args: unknown[]): unknown =>
      (internals[name] as unknown as (...a: unknown[]) => unknown).call(internals, ...args);

    expect(await call('setSessionProfileFromTool', local, { model: 'opus' })).toMatchObject({
      applied: false,
    });
    expect(await call('applySessionSetting', local, { setting: 'model', value: 'opus' })).toContain(
      'ローカルの会話',
    );
    await call('switchModelInPlace', local, 'opus');
    expect(local.modelSettings.model).toBe('before');
    expect(local.session.setModel).not.toHaveBeenCalled();
  });

  it('クラウドの会話では変えられる', async () => {
    const { internals, cloud } = await setup();
    internals['refreshSettings'] = vi.fn();
    internals['persistModelSettings'] = vi.fn(() => Promise.resolve(true));
    internals['modelsFor'] = vi.fn(() => []);

    await (
      internals['applyConfig'] as unknown as (e: unknown, k: string, v: string) => Promise<void>
    ).call(internals, cloud, 'model', 'opus');

    expect(cloud.session.setModel).toHaveBeenCalledWith('opus');
  });
});

describe('再開と引き継ぎ', () => {
  type Call = (...args: unknown[]) => Promise<unknown>;
  const launch = {
    endpoint: { id: 'gpu', label: 'GPU', baseUrl: 'http://127.0.0.1:11434' },
    modelId: 'm',
    modelDigest: 'd',
    contextTokens: 131_072,
  };

  async function setupResume(id: string) {
    const context = await setup();
    const entry = id === LOCAL ? context.local : context.cloud;
    const session = Object.assign(entry.session, {
      showReadOnly: vi.fn(),
      noteLocalEvent: vi.fn(),
      start: vi.fn(),
    });
    const { internals } = context;
    internals['configFor'] = vi.fn(() => ({ ...entry.modelSettings }));
    const sessions = internals['local'] as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const resume = () =>
      (internals['startExisting'] as unknown as Call)(
        entry,
        id,
        { cwd: '/work', target: { kind: 'resume', sessionId: id } },
        { hasCloud: id === CLOUD },
      );
    return {
      ...context,
      entry: entry as typeof entry & { localHold?: string },
      session,
      sessions,
      resume,
    };
  }

  it('照合に通ったら、記録したモデルで再開する', async () => {
    const { entry, session, sessions, resume } = await setupResume(LOCAL);
    sessions['prepareExisting'] = vi.fn(() => {
      // 照合を待つ間は、送信を止めたまま履歴だけを出す
      expect(entry.localHold).toBeDefined();
      expect(session.start).not.toHaveBeenCalled();
      return Promise.resolve({ ok: true, launch });
    });
    await resume();
    expect(session.start).toHaveBeenCalledWith(
      expect.objectContaining({ config: expect.objectContaining({ model: 'm', effort: '' }) }),
    );
    expect(entry.localHold).toBeUndefined();
  });

  it('照合に失敗したら起動せず、選び直すまで送信を止める', async () => {
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(undefined);
    const { entry, session, sessions, resume } = await setupResume(LOCAL);
    sessions['prepareExisting'] = vi.fn(() =>
      Promise.resolve({ ok: false, message: 'モデルが替わっています', suspected: false }),
    );
    await resume();
    expect(session.start).not.toHaveBeenCalled();
    expect(session.showReadOnly).toHaveBeenCalled();
    expect(entry.localHold).toBe('モデルが替わっています');
  });

  it('クラウドの会話は、照合の表示を出さずに再開する', async () => {
    const { entry, session, resume } = await setupResume(CLOUD);
    await resume();
    expect(session.start).toHaveBeenCalledOnce();
    expect(session.showReadOnly).not.toHaveBeenCalled();
    expect(entry.localHold).toBeUndefined();
  });

  it('引き継ぎ先も同じ中身のモデルに限り、照合できなければ新しい会話を開かせない', async () => {
    const { internals, sessions, local, cloud } = await setupResume(LOCAL);
    const prepare = vi.fn(() => Promise.resolve({ ok: true, launch } as object));
    sessions['prepare'] = prepare;
    expect(await (internals['successorInference'] as unknown as Call)(local, false)).toEqual({
      ok: true,
      launch,
    });
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ endpointId: 'gpu', modelId: 'm' }),
      'd',
    );
    prepare.mockResolvedValue({ ok: false, message: '止まっています' });
    expect(await (internals['successorInference'] as unknown as Call)(local, false)).toEqual({
      ok: false,
    });
    expect(await (internals['successorInference'] as unknown as Call)(cloud, false)).toEqual({
      ok: true,
    });
  });
});

it('会話の設定の表示に、別ウィンドウの会話の推論先も出せる', () => {
  const settings = { model: 'm', effort: '', localInference: 'GPU / m' };
  expect(parseSessionSettingsDetail(settings)?.localInference).toBe('GPU / m');
  expect(parseSessionSettingsDetail({ ...settings, localInference: 1 })?.localInference).toBe(
    undefined,
  );
});
