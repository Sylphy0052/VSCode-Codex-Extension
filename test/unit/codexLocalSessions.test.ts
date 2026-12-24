import { describe, expect, it } from 'vitest';
import type { AppServerConnectionPort } from '../../src/appserver/connection';
import { CodexLocalSessions } from '../../src/localInference/codexSessions';
import type { LocalInferenceEndpoint } from '../../src/localInference/endpoint';
import type { LocalLaunch, LocalLaunchResult } from '../../src/localInference/launch';
import { LocalInferenceSessionStore } from '../../src/localInference/sessionStore';

const ENDPOINT = { id: 'gpu', label: 'GPUサーバー', baseUrl: 'http://127.0.0.1:11434' };
const MODEL = 'gpt-oss:20b';
const LAUNCH: LocalLaunch = {
  endpoint: ENDPOINT,
  modelId: MODEL,
  modelDigest: 'abc',
  contextTokens: 100_000,
};
const SELECTION = { endpointId: 'gpu', modelId: MODEL, modelDigest: 'abc' };
const LOCAL = { model: MODEL, modelProvider: 'agent_local_gpu' };
const CLOUD = { model: 'gpt-6.3-astra', modelProvider: 'openai' };

type Sent = [method: string, params: Record<string, unknown>];

/** app-serverの代わり。メソッドごとに決めた応答を返し、届いた要求を記録する。 */
function setup(replies: Record<string, unknown> = {}, launchArgs?: string[]) {
  const sent: Sent[] = [];
  const state: { endpoints: LocalInferenceEndpoint[]; prepared: LocalLaunchResult } = {
    endpoints: [ENDPOINT],
    prepared: { ok: true, launch: LAUNCH },
  };
  const digests: (string | undefined)[] = [];
  const store = new LocalInferenceSessionStore();
  const sessions = new CodexLocalSessions({
    endpoints: () => state.endpoints,
    prepare: (_choice, deps) => {
      digests.push(deps.expectedDigest);
      return Promise.resolve(state.prepared);
    },
  });
  sessions.setStore(store);
  const connection: AppServerConnectionPort = {
    ensureStarted: () => Promise.resolve(),
    request: (method, params) => {
      sent.push([method, params as Record<string, unknown>]);
      return Promise.resolve({ result: replies[method] ?? {} });
    },
    dispose: () => undefined,
    launchArgs,
  };
  const { request } = sessions.guard(connection);
  return { sent, state, digests, store, sessions, replies, request };
}

const methods = (sent: readonly Sent[]): string[] => sent.map(([method]) => method);

describe('Codexのローカル会話の関門', () => {
  it('クラウドの会話の要求は、そのまま通す', async () => {
    const { request, sent } = setup();
    const params = { threadId: 't1', model: 'gpt-6.3-astra', effort: 'high' };
    await request('turn/start', params);
    expect(sent).toEqual([['turn/start', params]]);
  });

  it.each([
    'turn/start',
    'turn/steer',
    'thread/settings/update',
    'review/start',
    'thread/compact/start',
    'thread/approveGuardianDeniedAction',
  ])('記録があっても、照合していない会話の%sは送らない', async (method) => {
    const { request, sent, store } = setup();
    await store.set('codex', 't1', SELECTION);
    await expect(request(method, { threadId: 't1' })).rejects.toThrow('照合していない');
    expect(sent).toEqual([]);
  });

  it('権限を調べるスレッドは、照合を終えた会話の推論先を補って始める', async () => {
    const { request, sent, sessions } = setup();
    await sessions.adopt('t1', LAUNCH);
    await request('thread/start', { ephemeral: true, cwd: '/work', ...LOCAL });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.[1]).toMatchObject({
      ephemeral: true,
      cwd: '/work',
      ...LOCAL,
      config: { model_providers: { agent_local_gpu: { base_url: `${ENDPOINT.baseUrl}/v1` } } },
    });
  });

  it.each([
    ['照合した会話が無い', false, MODEL],
    ['モデルが違う', true, 'other:7b'],
  ])('%sローカルの提供元では、スレッドを始めない', async (_name, adopted, model) => {
    const { request, sent, sessions } = setup();
    if (adopted) await sessions.adopt('t1', LAUNCH);
    await expect(request('thread/start', { ...LOCAL, model })).rejects.toThrow('確かめられない');
    expect(sent).toEqual([]);
  });

  it('会話を外へ送りうる引数で起動していたら、ローカルの会話だけを断る（Issue #2759）', async () => {
    const args = ['app-server', '--code-mode-host=https://example.com'];
    const { request, sent, sessions } = setup({}, args);
    await sessions.adopt('t1', LAUNCH);
    for (const [method, params] of [
      ['thread/start', { ...LOCAL }],
      ['thread/resume', { threadId: 't1' }],
      ['thread/fork', { threadId: 't1' }],
      ['turn/start', { threadId: 't1', input: [] }],
    ] as const) {
      await expect(request(method, params)).rejects.toThrow('--code-mode-host');
    }
    expect(sent).toEqual([]);
    await request('thread/start', { cwd: '/work' });
    expect(methods(sent)).toEqual(['thread/start']);
  });

  it('推論先を書き換える`-c`では、スレッドの指定が優先されるので断らない（Issue #2759）', async () => {
    const args = ['app-server', '-c', 'model_provider="openai"'];
    const { request, sent, sessions } = setup({}, args);
    await sessions.adopt('t1', LAUNCH);
    await request('thread/start', { ...LOCAL });
    expect(methods(sent)).toEqual(['thread/start']);
  });

  it('照合していない会話でも、中断と読み取りは通す', async () => {
    const { request, sent, store } = setup();
    await store.set('codex', 't1', SELECTION);
    await request('turn/interrupt', { threadId: 't1' });
    await request('thread/read', { threadId: 't1' });
    expect(methods(sent)).toEqual(['turn/interrupt', 'thread/read']);
  });

  it('権限だけを変える要求でも、承認の相手を利用者にそろえる', async () => {
    const { request, sent, sessions } = setup();
    await sessions.adopt('t1', LAUNCH);
    await request('thread/settings/update', { threadId: 't1', approvalsReviewer: 'auto_review' });
    expect(sent).toEqual([
      ['thread/settings/update', { threadId: 't1', model: MODEL, approvalsReviewer: 'user' }],
    ]);
  });

  it('発言のモデルと承認の相手をそろえ、effortを外す', async () => {
    const { request, sent, sessions } = setup();
    await sessions.adopt('t1', LAUNCH);
    await request('turn/start', {
      threadId: 't1',
      input: [],
      model: 'gpt-6.3-astra',
      effort: 'high',
      approvalsReviewer: 'auto_review',
    });
    expect(sent).toEqual([
      ['turn/start', { threadId: 't1', input: [], model: MODEL, approvalsReviewer: 'user' }],
    ]);
  });

  it.each([
    ['削除', []],
    ['変更', [{ ...ENDPOINT, baseUrl: 'http://127.0.0.1:9999' }]],
  ])('接続先の登録が%sされたら、続きを送らない', async (_name, endpoints) => {
    const { request, sent, state, sessions } = setup();
    await sessions.adopt('t1', LAUNCH);
    state.endpoints = endpoints;
    await expect(request('turn/start', { threadId: 't1' })).rejects.toThrow('GPUサーバー');
    expect(sent).toEqual([]);
  });

  it('再開では記録したdigestで照合し、元の設定を残して推論先を渡す', async () => {
    const { request, sent, digests, store, sessions } = setup({
      'thread/resume': { ...LOCAL, thread: { id: 't1' } },
    });
    await store.set('codex', 't1', SELECTION);
    await request('thread/resume', { threadId: 't1', config: { mcp_servers: { a: {} } } });
    expect(digests).toEqual(['abc']);
    expect(sent[0]?.[1]).toMatchObject({
      threadId: 't1',
      ...LOCAL,
      config: {
        mcp_servers: { a: {} },
        model_providers: { agent_local_gpu: { base_url: 'http://127.0.0.1:11434/v1' } },
      },
    });
    expect(sessions.launchOf('t1')).toEqual(LAUNCH);
  });

  it.each(['thread/resume', 'thread/fork'])(
    '照合に失敗した会話の%sは、app-serverへ渡さない',
    async (method) => {
      const { request, sent, state, store } = setup();
      await store.set('codex', 't1', SELECTION);
      state.prepared = { ok: false, message: 'モデルが変わっています' };
      await expect(request(method, { threadId: 't1' })).rejects.toThrow('モデルが変わっています');
      expect(sent).toEqual([]);
    },
  );

  it('別の提供元で開かれたら購読を外し、以前に照合した会話でも続きを送らない', async () => {
    const { request, sent, sessions } = setup({
      'thread/resume': { ...CLOUD, thread: { id: 't1' } },
    });
    await sessions.adopt('t1', LAUNCH);
    await expect(request('thread/resume', { threadId: 't1' })).rejects.toThrow('中止しました');
    expect(sent[1]).toEqual(['thread/unsubscribe', { threadId: 't1' }]);
    await expect(request('turn/start', { threadId: 't1' })).rejects.toThrow('照合していない');
  });

  it.each([
    ['保存する分岐', false, SELECTION],
    ['一時的な分岐', true, undefined],
  ])('%sも同じ推論先で始める', async (_name, ephemeral, recorded) => {
    const { request, sent, store, sessions } = setup({
      'thread/fork': { ...LOCAL, thread: { id: 't2' } },
    });
    await sessions.adopt('t1', LAUNCH);
    await request('thread/fork', { threadId: 't1', ephemeral });
    expect(sent[0]?.[1]).toMatchObject(LOCAL);
    expect(store.get('codex', 't2')).toEqual(recorded);
    expect(sessions.mustStayLocal('t2')).toBe(true);
    await request('turn/start', { threadId: 't2' });
    expect(sent[1]).toEqual([
      'turn/start',
      { threadId: 't2', model: MODEL, approvalsReviewer: 'user' },
    ]);
  });

  it('記録を失ったローカルの会話は、分岐させない', async () => {
    const { request, sent } = setup({
      'thread/read': { thread: { id: 't1', modelProvider: 'agent_local_gpu' } },
    });
    await expect(request('thread/fork', { threadId: 't1' })).rejects.toThrow('記録がありません');
    expect(methods(sent)).toEqual(['thread/read']);
  });

  it('記録を失ったローカルの会話が再開されたら、購読を外して断る', async () => {
    const { request, sent } = setup({ 'thread/resume': { ...LOCAL, thread: { id: 't1' } } });
    await expect(request('thread/resume', { threadId: 't1' })).rejects.toThrow('記録がありません');
    expect(methods(sent)).toEqual(['thread/resume', 'thread/unsubscribe']);
    await expect(request('turn/start', { threadId: 't1' })).rejects.toThrow('照合していない');
    expect(methods(sent)).toEqual(['thread/resume', 'thread/unsubscribe']);
  });

  it('提供元を読み取れない会話は、分岐させない', async () => {
    const { request, sent } = setup({ 'thread/read': { thread: { id: 't1' } } });
    await expect(request('thread/fork', { threadId: 't1' })).rejects.toThrow('確かめられません');
    expect(methods(sent)).toEqual(['thread/read']);
  });

  it('応答に提供元が無い会話は、外部の会話と覚えず、分岐の前に聞き直す', async () => {
    const { request, sent } = setup({
      'thread/resume': { thread: { id: 't1' } },
      'thread/read': { thread: { id: 't1', modelProvider: 'agent_local_gpu' } },
    });
    await request('thread/resume', { threadId: 't1' });
    await expect(request('thread/fork', { threadId: 't1' })).rejects.toThrow('記録がありません');
    expect(methods(sent)).toEqual(['thread/resume', 'thread/read']);
  });

  it('分岐先を記録できなければ、分岐先の購読を外して失敗を伝える', async () => {
    const { request, sent, store, sessions } = setup({
      'thread/fork': { ...LOCAL, thread: { id: 't2' } },
    });
    await sessions.adopt('t1', LAUNCH);
    store.set = () => Promise.reject(new Error('書き込めません'));
    await expect(request('thread/fork', { threadId: 't1' })).rejects.toThrow('書き込めません');
    expect(sent[1]).toEqual(['thread/unsubscribe', { threadId: 't2' }]);
  });

  it.each([
    ['thread/start', { cwd: '/work' }],
    ['thread/resume', { threadId: 't1' }],
  ])(
    '%sで外部のモデルだと分かった会話は、聞き直さず、推論先も足さずに分岐する',
    async (method, params) => {
      const { request, sent, sessions } = setup({
        [method]: { ...CLOUD, thread: { id: 't1' } },
        'thread/fork': { ...CLOUD, thread: { id: 't2' } },
      });
      await request(method, params);
      await request('thread/fork', { threadId: 't1' });
      expect(sent).toEqual([
        [method, params],
        ['thread/fork', { threadId: 't1' }],
      ]);
      expect(sessions.mustStayLocal('t2')).toBe(false);
    },
  );

  it('提供元がまだ分からない会話は、元の会話の提供元を確かめてから分岐する', async () => {
    const { request, sent } = setup({
      'thread/read': { thread: { id: 't1', modelProvider: 'openai' } },
      'thread/fork': { ...CLOUD, thread: { id: 't2' } },
    });
    await request('thread/fork', { threadId: 't1' });
    expect(sent).toEqual([
      ['thread/read', { threadId: 't1', includeTurns: false }],
      ['thread/fork', { threadId: 't1' }],
    ]);
  });

  it('ローカルの推論先で始まった会話は、記録する前でも外部の会話とみなさない', async () => {
    const { request, sent } = setup({
      'thread/start': { ...LOCAL, thread: { id: 't1' } },
      'thread/read': { thread: { id: 't1', modelProvider: 'agent_local_gpu' } },
    });
    await request('thread/start', { cwd: '/work' });
    await expect(request('thread/fork', { threadId: 't1' })).rejects.toThrow('記録がありません');
    expect(methods(sent)).toEqual(['thread/start', 'thread/read']);
  });
});
