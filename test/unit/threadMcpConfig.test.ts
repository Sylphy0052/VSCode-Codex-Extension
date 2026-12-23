import { describe, expect, it } from 'vitest';
import { ChatSession } from '../../src/appserver/chatSession';
import type { AppServerConnectionPort } from '../../src/appserver/connection';
import { splitMcpServerKeys } from '../../src/codex/threadMcpConfig';
import { emptyConfig } from '../../src/codex/types';
import type { LocalLaunch } from '../../src/localInference/launch';
import type { Logger } from '../../src/log';

const REMOTE = { url: 'http://127.0.0.1:1/mcp', tool_timeout_sec: 900 };

describe('splitMcpServerKeys', () => {
  it('サーバーごとのキーに分け、他の設定は残す', () => {
    const local = { command: 'node', args: ['a.mjs'] };
    expect(
      splitMcpServerKeys({
        web_search: 'cached',
        mcp_servers: { local, 'task-messaging': REMOTE, 'scope/a:b@1': { enabled: false } },
      }),
    ).toEqual({
      web_search: 'cached',
      'mcp_servers.local': local,
      'mcp_servers.task-messaging': REMOTE,
      'mcp_servers.scope/a:b@1': { enabled: false },
    });
  });

  it.each([{}, { mcp_servers: 'broken' }, { skills: { include_instructions: false } }])(
    'サーバーの一覧が無ければ変えない（%j）',
    (config) => {
      expect(splitMcpServerKeys(config)).toEqual(config);
    },
  );

  it('名前にドットを含むサーバーがあれば、全体を元の形で返す', () => {
    const config = { mcp_servers: { ok: { command: 'x' }, 'a.b': { command: 'y' } } };
    expect(splitMcpServerKeys(config)).toEqual(config);
  });
});

describe('ChatSessionが送るMCPサーバーの形', () => {
  const launch: LocalLaunch = {
    endpoint: { id: 'gpu', label: 'GPU', baseUrl: 'http://127.0.0.1:11434' },
    modelId: 'gpt-oss:20b',
    modelDigest: 'abc',
    contextTokens: 100_000,
  };
  const threadConfig = { mcp_servers: { 'task-messaging': REMOTE } };

  function setup() {
    const sent: { method: string; params: { config?: Record<string, unknown> } }[] = [];
    const connection: AppServerConnectionPort = {
      ensureStarted: () => Promise.resolve(),
      request: (method, params) => {
        sent.push({ method, params: params as { config?: Record<string, unknown> } });
        return Promise.resolve({
          result: { thread: { id: 't1' }, model: 'gpt-oss:20b', modelProvider: 'agent_local_gpu' },
        });
      },
      dispose: () => undefined,
    };
    const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
    const session = new ChatSession(connection, log, () => undefined);
    const configOf = (method: string) => sent.find((s) => s.method === method)?.params.config;
    return { session, configOf };
  }

  it.each([
    ['クラウド', undefined],
    ['ローカル', { launch, onStarted: () => Promise.resolve() }],
  ])('%sの会話の開始では、キーを分けて送る', async (_name, local) => {
    const { session, configOf } = setup();
    await session.start('/w', emptyConfig, threadConfig, local);
    expect(configOf('thread/start')?.['mcp_servers.task-messaging']).toEqual(REMOTE);
    expect(configOf('thread/start')).not.toHaveProperty(['mcp_servers']);
  });

  it.each([
    ['権限の設定なし', { threadConfig }],
    ['権限の設定あり', { config: emptyConfig, threadConfig }],
  ])('会話の再開（%s）でも、キーを分けて送る', async (_name, settings) => {
    const { session, configOf } = setup();
    await session.resume('t1', '/w', settings);
    expect(configOf('thread/resume')).toEqual({ 'mcp_servers.task-messaging': REMOTE });
  });
});
