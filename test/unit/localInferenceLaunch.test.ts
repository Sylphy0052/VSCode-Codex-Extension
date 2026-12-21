import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClaudeStreamSession,
  type ClaudeSpawnPort,
  type LaunchInference,
} from '../../src/claude/streamSession';
import { emptyClaudeConfig, type ClaudeConfig } from '../../src/claude/types';
import {
  describeLocalLaunch,
  prepareLocalLaunch,
  type LocalLaunch,
} from '../../src/localInference/launch';
import { managedSettingsRefusal } from '../../src/localInference/managedSettings';
import type { LocalInferenceRuntime } from '../../src/localInference/runtime';
import type { Logger } from '../../src/log';
import { createFakeChildProcess } from '../helpers/fakeChildProcess';

const endpoint = { id: 'gpu', label: 'GPUサーバー', baseUrl: 'http://127.0.0.1:11434' };
const modelId = 'gpt-oss:20b';
const digest = 'sha-1';
const SOURCE = '11111111-1111-1111-1111-111111111111';
const BRANCH = '22222222-2222-2222-2222-222222222222';

/** 読み込み前は`listRunning`が空で、`loadModel`の後に文脈の上限が分かる接続先。 */
function runtimeOf(over: Partial<LocalInferenceRuntime> = {}): LocalInferenceRuntime {
  let loaded = false;
  return {
    status: () =>
      Promise.resolve({ status: 'ok', data: { version: '0.32.1', isCloudDisabled: true } }),
    listInstalled: () =>
      Promise.resolve({ status: 'ok', data: [{ id: modelId, digest, sizeBytes: 1 }] }),
    describeModel: () =>
      Promise.resolve({
        status: 'ok',
        data: { capabilities: ['completion', 'tools'], remoteHost: undefined },
      }),
    listRunning: () =>
      Promise.resolve({
        status: 'ok',
        data: loaded ? [{ id: modelId, vramBytes: 1, contextLength: 131_072 }] : [],
      }),
    loadModel: () => {
      loaded = true;
      return Promise.resolve({ status: 'ok', data: undefined });
    },
    ...over,
  } as LocalInferenceRuntime;
}

describe('ローカルの会話を始める前の照合（Issue #2422）', () => {
  const prepare = (runtime: LocalInferenceRuntime, endpointId = 'gpu') =>
    prepareLocalLaunch(
      { endpointId, modelId },
      { endpoints: [endpoint], createRuntime: () => runtime },
    );

  it('未読込のモデルは読み込んでから、文脈の上限を聞く', async () => {
    expect(await prepare(runtimeOf())).toEqual({
      ok: true,
      launch: {
        endpoint,
        modelId,
        contextTokens: 131_072,
        modelDigest: digest,
        acceptsImages: false,
        serverVersion: '0.32.1',
      },
    });
  });

  it('読み込めない・文脈の上限が分からない・登録が無いときは断る', async () => {
    const failed = { status: 'failed', message: 'メモリが足りません' } as const;
    expect(await prepare(runtimeOf({ loadModel: () => Promise.resolve(failed) }))).toMatchObject({
      ok: false,
      message: expect.stringContaining('メモリが足りません'),
    });
    expect(
      await prepare(runtimeOf({ listRunning: () => Promise.resolve({ status: 'ok', data: [] }) })),
    ).toMatchObject({ ok: false });
    expect(await prepare(runtimeOf(), 'gone')).toMatchObject({ ok: false });
  });

  it('届く先を示し、文脈が勧める下限を下回るときだけ注意を足す', () => {
    const launch = { endpoint, modelId, modelDigest: digest, contextTokens: 64_000 };
    const enough = describeLocalLaunch(launch);
    expect(enough).toContain(endpoint.baseUrl);
    expect(enough).toContain('未登録');
    expect(enough).not.toContain('OLLAMA_CONTEXT_LENGTH');
    expect(describeLocalLaunch({ ...launch, contextTokens: 63_999 })).toContain(
      'OLLAMA_CONTEXT_LENGTH',
    );
  });
});

describe('組織の管理設定の確認（Issue #2422）', () => {
  let root: string;
  let options: {
    platform: 'linux';
    managedDir: string;
    configDir: string;
    wslHost: { managedDir: string; regPath: string };
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'managed-'));
    options = {
      platform: 'linux',
      managedDir: join(root, 'managed'),
      configDir: join(root, 'config'),
      wslHost: { managedDir: join(root, 'windows'), regPath: join(root, 'reg.exe') },
    };
    mkdirSync(join(options.managedDir, 'managed-settings.d'), { recursive: true });
    mkdirSync(options.configDir);
    mkdirSync(options.wslHost.managedDir);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('推論の送り先に触れない管理設定なら妨げない', async () => {
    expect(await managedSettingsRefusal(options)).toBeUndefined();
    writeFileSync(
      join(options.managedDir, 'managed-settings.json'),
      JSON.stringify({ permissions: { deny: ['WebFetch'] }, env: { EDITOR: 'vi' } }),
    );
    expect(await managedSettingsRefusal(options)).toBeUndefined();
  });

  it.each([
    ['本体の接続先', 'managed/managed-settings.json', '{"env":{"ANTHROPIC_BASE_URL":"x"}}'],
    ['断片のプロキシ', 'managed/managed-settings.d/10.json', '{"env":{"https_proxy":"x"}}'],
    ['配布された認証の補助', 'config/remote-settings.json', '{"apiKeyHelper":"/bin/x"}'],
    ['読めないJSON', 'managed/managed-settings.json', '{'],
    ['設定を作るコマンド', 'managed/managed-settings.json', '{"policyHelper":{"path":"/x"}}'],
    ['Windows側の接続先', 'windows/managed-settings.json', '{"env":{"ANTHROPIC_BASE_URL":"x"}}'],
  ])('%s があれば断る', async (_label, file, body) => {
    writeFileSync(join(root, file), body);
    expect(await managedSettingsRefusal(options)).toContain(join(root, file));
  });

  it('WSLでは、Windowsのレジストリに管理設定があるか確かめられなければ断る', async () => {
    const reg = options.wslHost.regPath;
    writeFileSync(reg, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(await managedSettingsRefusal(options)).toBeUndefined();
    writeFileSync(reg, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(await managedSettingsRefusal(options)).toContain('HKLM');
    writeFileSync(reg, '#!/bin/sh\nexit 5\n', { mode: 0o755 });
    expect(await managedSettingsRefusal(options)).toContain('HKLM');
  });
});

describe('Claude Codeの起動の関門（Issue #2422）', () => {
  const logger: Logger = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    show: () => undefined,
  };
  const local: LocalLaunch = { endpoint, modelId, contextTokens: 131_072, modelDigest: digest };
  const spawned = vi.fn<ClaudeSpawnPort>(() => createFakeChildProcess().proc);

  beforeEach(() => {
    spawned.mockClear();
    vi.stubEnv('ANTHROPIC_API_KEY', 'user-key');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://gateway.example');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function start(inference: LaunchInference, config: Partial<ClaudeConfig> = {}) {
    const session = new ClaudeStreamSession(
      () => 'claude',
      logger,
      () => undefined,
      () => undefined,
      () => undefined,
      undefined,
      spawned,
    );
    const resolver = vi.fn(() => inference);
    session.setLocalInferenceResolver(resolver);
    session.start({
      cwd: '/w',
      target: { kind: 'fork', sessionId: SOURCE },
      sessionId: BRANCH,
      config: { ...emptyClaudeConfig, model: 'opus', effort: 'high', ...config },
    });
    return { session, resolver };
  }

  function launched(): { args: readonly string[]; env: NodeJS.ProcessEnv } {
    const [, args = [], options] = spawned.mock.calls[0] ?? [];
    return { args, env: options?.env ?? {} };
  }

  it('選んだモデルだけを渡し、利用者の認証・接続先・effortは渡さない', () => {
    const { session, resolver } = start(local);
    expect(resolver).toHaveBeenCalledWith({
      kind: 'fork',
      sessionId: BRANCH,
      sourceId: SOURCE,
    });
    expect(session.localLaunch).toEqual(local);
    const { args, env } = launched();
    expect(args[args.indexOf('--model') + 1]).toBe(modelId);
    expect(args).not.toContain('--effort');
    expect(args).not.toContain('opus');
    expect(args[args.indexOf('--settings') + 1]).toContain(endpoint.baseUrl);
    expect(env['ANTHROPIC_BASE_URL']).toBe(endpoint.baseUrl);
    expect(Object.values(env)).not.toContain('user-key');
  });

  it('クラウドの会話は、これまでどおりの指定で起動する', () => {
    const { session } = start('cloud');
    expect(session.localLaunch).toBeUndefined();
    const { args, env } = launched();
    expect(args[args.indexOf('--model') + 1]).toBe('opus');
    expect(env['ANTHROPIC_API_KEY']).toBe('user-key');
  });

  it('断られたときと、送り先を変えうる起動引数があるときは、CLIを起動しない', () => {
    expect(() => start({ refusal: '照合できません' })).toThrow('照合できません');
    expect(() => start(local, { additionalArgs: ['--settings=/tmp/x.json'] })).toThrow(
      '--settings',
    );
    expect(() => start(local, { additionalArgs: ['--remote-control'] })).toThrow(
      '--remote-control',
    );
    expect(spawned).not.toHaveBeenCalled();
  });
});
