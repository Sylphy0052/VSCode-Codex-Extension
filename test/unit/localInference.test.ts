import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  claudeLocalEnv,
  claudeLocalSettings,
  codexLocalThreadParams,
  isCodexLocalThread,
  withLoopbackNoProxy,
} from '../../src/localInference/cliLaunch';
import {
  normalizeLoopbackUrl,
  parseLocalInferenceEndpoints,
} from '../../src/localInference/endpoint';
import { OllamaRuntime } from '../../src/localInference/ollama';
import { checkLocalModel } from '../../src/localInference/preflight';
import {
  LocalInferenceSessionStore,
  localInferenceSessionsFilePath,
  resolveLocalInference,
} from '../../src/localInference/sessionStore';

const ENDPOINT = { id: 'gpu', label: 'GPUサーバー', baseUrl: 'http://127.0.0.1:11434' };
const MODEL = 'gpt-oss:20b';
const TARGET = { endpoint: ENDPOINT, modelId: MODEL };

describe('接続先の登録', () => {
  it.each([
    ['http://127.0.0.1:11434', 'http://127.0.0.1:11434'],
    ['http://localhost:11434/', 'http://localhost:11434'],
    ['http://[::1]:11434', 'http://[::1]:11434'],
  ])('ループバックの%sを受ける', (input, expected) => {
    expect(normalizeLoopbackUrl(input)).toBe(expected);
  });

  it.each([
    'https://api.anthropic.com',
    'http://192.168.0.10:11434',
    'http://127.0.0.1.example.com',
    'http://127.0.0.1@example.com',
    'http://user:pass@127.0.0.1:11434',
    'http://127.0.0.1:11434/v1',
    'http://127.0.0.1:11434/?to=example.com',
    'http://0.0.0.0:11434',
    'file:///etc/passwd',
    '127.0.0.1:11434',
    '',
  ])('%sは受けない', (input) => {
    expect(normalizeLoopbackUrl(input)).toBeUndefined();
  });

  it('不正な要素と重複だけを捨て、何件目かを知らせる', () => {
    const parsed = parseLocalInferenceEndpoints([
      { id: 'gpu', baseUrl: 'http://127.0.0.1:11434', runsOn: ' 別のサーバー ' },
      { id: 'out', baseUrl: 'https://example.com' },
      { id: 'gpu', baseUrl: 'http://127.0.0.1:9999' },
      { id: 'Bad Id', baseUrl: 'http://127.0.0.1:9999' },
      null,
    ]);
    expect(parsed.endpoints).toEqual([
      { id: 'gpu', label: 'gpu', baseUrl: 'http://127.0.0.1:11434', runsOn: '別のサーバー' },
    ]);
    expect(parsed.warnings.map((warning) => /(\d)件目/.exec(warning)?.[1])).toEqual([
      '2',
      '3',
      '4',
      '5',
    ]);
  });

  it('配列でない設定は警告にし、未設定は何も言わない', () => {
    expect(parseLocalInferenceEndpoints({}).warnings).toHaveLength(1);
    expect(parseLocalInferenceEndpoints(undefined)).toEqual({ endpoints: [], warnings: [] });
  });
});

describe('Ollamaへの問い合わせと開始前の照合', () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = undefined;
  });

  type Reply = { status?: number; headers?: Record<string, string>; body?: unknown };
  const HEALTHY: Record<string, Reply> = {
    '/api/version': { body: { version: '0.40.24' } },
    '/api/status': { body: { cloud: { disabled: true, source: 'env' } } },
    '/api/tags': { body: { models: [{ name: MODEL, digest: 'abc', size: 13 }] } },
    '/api/show': { body: { capabilities: ['completion', 'tools'] } },
    '/api/ps': { body: { models: [{ name: MODEL, size_vram: 0 }] } },
  };

  async function runtimeWith(overrides: Record<string, Reply> = {}): Promise<OllamaRuntime> {
    const replies: Record<string, Reply> = { ...HEALTHY, ...overrides };
    const created = createServer((request, response) => {
      const reply = replies[request.url ?? ''] ?? { status: 404 };
      response.writeHead(reply.status ?? 200, reply.headers);
      response.end(JSON.stringify(reply.body ?? {}));
    });
    server = created;
    await new Promise<void>((resolve) => created.listen(0, '127.0.0.1', resolve));
    const { port } = created.address() as AddressInfo;
    return new OllamaRuntime({ baseUrl: `http://127.0.0.1:${port}` });
  }

  it('条件を満たすモデルは、版とdigestを添えて通す', async () => {
    expect(await checkLocalModel(await runtimeWith(), MODEL)).toEqual({
      ok: true,
      modelDigest: 'abc',
      version: '0.40.24',
    });
  });

  it.each<[string, Record<string, Reply>, string]>([
    [
      'クラウド機能が有効',
      { '/api/status': { body: { cloud: { disabled: false } } } },
      'cloud-not-disabled',
    ],
    ['状態を返さない古い版', { '/api/status': { status: 404 } }, 'cloud-not-disabled'],
    ['モデルが無い', { '/api/tags': { body: { models: [] } } }, 'model-missing'],
    [
      'クラウドのモデル',
      { '/api/show': { body: { capabilities: ['tools'], remote_host: 'https://ollama.com' } } },
      'model-remote',
    ],
    [
      '送り先を示さないクラウドのモデル',
      { '/api/show': { body: { capabilities: ['tools'], remote_model: 'gpt-oss:120b' } } },
      'model-remote',
    ],
    [
      '中身を表す値が無い',
      { '/api/tags': { body: { models: [{ name: MODEL }] } } },
      'model-unidentified',
    ],
    [
      'ツール非対応',
      { '/api/show': { body: { capabilities: ['completion'] } } },
      'tools-unsupported',
    ],
    ['能力が不明', { '/api/show': { body: {} } }, 'tools-unsupported'],
    ['一覧が壊れている', { '/api/tags': { body: { models: 'x' } } }, 'unreachable'],
  ])('%sなら開始しない', async (_name, overrides, reason) => {
    expect(await checkLocalModel(await runtimeWith(overrides), MODEL)).toMatchObject({
      ok: false,
      reason,
    });
  });

  it('保存したdigestと違うモデルでは再開しない', async () => {
    const runtime = await runtimeWith();
    expect(await checkLocalModel(runtime, MODEL, { expectedDigest: 'old' })).toMatchObject({
      ok: false,
      reason: 'model-changed',
    });
    expect(await checkLocalModel(runtime, MODEL, { expectedDigest: 'abc' })).toMatchObject({
      ok: true,
    });
  });

  it('別のサーバーへの転送には従わない', async () => {
    let redirectedRequests = 0;
    const other = createServer((_request, response) => {
      redirectedRequests++;
      response.end('{"version":"9"}');
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const { port } = other.address() as AddressInfo;
    try {
      const runtime = await runtimeWith({
        '/api/version': { status: 307, headers: { location: `http://127.0.0.1:${port}/` } },
      });
      expect((await runtime.status()).status).toBe('failed');
      expect(redirectedRequests).toBe(0);
    } finally {
      other.closeAllConnections();
      other.close();
    }
  });

  it('応答しない接続先は時間切れにする', async () => {
    const runtime = new OllamaRuntime(
      ENDPOINT,
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      10,
    );
    expect((await runtime.listInstalled()).status).toBe('failed');
  });

  it('値が0のVRAMと、取れない項目と、未対応の操作を区別する', async () => {
    const runtime = await runtimeWith();
    expect(await runtime.listRunning()).toEqual({
      status: 'ok',
      data: [
        {
          id: MODEL,
          digest: undefined,
          contextLength: undefined,
          vramBytes: 0,
          expiresAt: undefined,
        },
      ],
    });
    expect((await runtime.pullModel()).status).toBe('unsupported');
  });
});

describe('CLIへ渡す指定', () => {
  it('Claude Codeのすべてのモデル指定を、選んだモデルへ向ける', () => {
    const env = claudeLocalEnv(TARGET, {});
    const models = Object.entries(env).filter(([name]) => name.includes('MODEL'));
    expect(models.length).toBeGreaterThanOrEqual(6);
    expect(new Set(models.map(([, value]) => value))).toEqual(new Set([MODEL]));
    expect(env).toMatchObject({
      ANTHROPIC_BASE_URL: ENDPOINT.baseUrl,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
    expect(claudeLocalSettings(TARGET, {}).env).toEqual(env);
  });

  it('別の提供元への切り替えを、利用者の設定より優先して打ち消す', () => {
    // 有効なままだと接続先の指定が無視され、会話がその提供元へ送られる（実測: claude 2.1.351）
    expect(claudeLocalSettings(TARGET, { CLAUDE_CODE_USE_BEDROCK: '1' }).env).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: '',
      CLAUDE_CODE_USE_VERTEX: '',
      CLAUDE_CODE_USE_FOUNDRY: '',
      CLAUDE_CODE_USE_MANTLE: '',
    });
  });

  it.each([
    [{}, '127.0.0.1,localhost,::1'],
    [{ NO_PROXY: '.corp.example, localhost' }, '.corp.example,localhost,127.0.0.1,::1'],
    [{ no_proxy: 'a.example' }, 'a.example,127.0.0.1,localhost,::1'],
    [{ NO_PROXY: '*' }, '*'],
  ])('除外指定%jを残して、推論先へはプロキシを通さない', (inherited, expected) => {
    const env = claudeLocalEnv(TARGET, inherited);
    expect([env['NO_PROXY'], env['no_proxy']]).toEqual([expected, expected]);
  });

  it('共有するapp-serverの環境は、他の変数を残してループバックだけプロキシから外す', () => {
    expect(
      withLoopbackNoProxy({ HTTPS_PROXY: 'http://proxy.example:8080', NO_PROXY: '.corp.example' }),
    ).toEqual({
      HTTPS_PROXY: 'http://proxy.example:8080',
      NO_PROXY: '.corp.example,127.0.0.1,localhost,::1',
      no_proxy: '.corp.example,127.0.0.1,localhost,::1',
    });
  });

  it('Codexのスレッド限定の設定を残したまま、提供元とモデルを渡す', () => {
    const params = codexLocalThreadParams(TARGET, {
      mcp_servers: { a: {} },
      model_providers: { mine: { name: 'x' } },
    });
    expect(params).toMatchObject({
      model: MODEL,
      modelProvider: 'agent_local_gpu',
      config: {
        mcp_servers: { a: {} },
        model_providers: {
          mine: { name: 'x' },
          agent_local_gpu: {
            base_url: 'http://127.0.0.1:11434/v1',
            wire_api: 'responses',
            requires_openai_auth: false,
          },
        },
      },
    });
  });

  it.each([
    [{ model: MODEL, modelProvider: 'agent_local_gpu' }, true],
    [{ model: 'gpt-6.3-astra', modelProvider: 'agent_local_gpu' }, false],
    [{ model: MODEL, modelProvider: 'openai' }, false],
    [{ model: MODEL }, false],
    [undefined, false],
  ])('応答%jの照合は%s', (response, expected) => {
    expect(isCodexLocalThread(response, TARGET)).toBe(expected);
  });
});

describe('会話ごとの推論先', () => {
  const selection = { endpointId: 'gpu', modelId: MODEL, modelDigest: 'abc' };

  it('CLIごとに分けて持ち、分岐先へ引き継ぐ', async () => {
    const store = new LocalInferenceSessionStore();
    await store.set('claude', 's1', selection);
    await store.copy('claude', 's1', 's2');
    await store.copy('claude', 'unknown', 's3');
    expect(store.get('claude', 's2')).toEqual(selection);
    expect(store.get('claude', 's3')).toBeUndefined();
    expect(store.get('codex', 's1')).toBeUndefined();
  });

  it('記録を読めない間はどの会話も外部へ送らせず、記録を作り直さない', async () => {
    const path = localInferenceSessionsFilePath(mkdtempSync(join(tmpdir(), 'local-inference-')));
    const saved = new LocalInferenceSessionStore(path);
    await saved.set('claude', 's1', selection);
    expect(saved.mustStayLocal('claude', 's1')).toBe(true);
    expect(saved.mustStayLocal('claude', 's2')).toBe(false);

    const broken = readFileSync(path, 'utf8').slice(0, -5);
    writeFileSync(path, broken, 'utf8');
    const reopened = new LocalInferenceSessionStore(path);
    expect(reopened.mustStayLocal('claude', 's1')).toBe(true);
    expect(reopened.mustStayLocal('claude', 's2')).toBe(true);
    await expect(reopened.set('claude', 's3', selection)).rejects.toThrow('読めない');
    await expect(reopened.copy('claude', 's1', 's3')).rejects.toThrow('読めない');
    await expect(reopened.delete('claude', 's1')).rejects.toThrow('読めない');
    expect(readFileSync(path, 'utf8')).toBe(broken);
  });

  it('記録がまだ無ければ、すべてクラウドの会話とみなす', () => {
    const path = localInferenceSessionsFilePath(mkdtempSync(join(tmpdir(), 'local-inference-')));
    expect(new LocalInferenceSessionStore(path).mustStayLocal('claude', 's1')).toBe(false);
  });

  it('登録が消えたローカルの会話を、クラウドの会話として扱わない', () => {
    expect(resolveLocalInference(selection, [])).toEqual({ kind: 'missing-endpoint', selection });
    expect(resolveLocalInference(selection, [ENDPOINT])).toEqual({
      kind: 'local',
      endpoint: ENDPOINT,
      selection,
    });
    expect(resolveLocalInference(undefined, [ENDPOINT])).toEqual({ kind: 'cloud' });
  });
});
