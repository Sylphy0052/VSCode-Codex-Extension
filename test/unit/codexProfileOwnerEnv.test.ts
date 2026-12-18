import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/log';

// Issue #2427: 会話の持ち主のホームで、状態を変える操作と単発の問い合わせを動かす
const spawnMock = vi.fn();
vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
  execFile: (...args: unknown[]) => spawnMock(...args),
}));

import { AppServerClient } from '../../src/codex/appServerClient';
import { readProfileHomeSettings } from '../../src/codex/profileSettings';
import { SessionActions, nodeCommandRunner } from '../../src/session/sessionActions';

const log: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};
const ID = '0199b6a4-0000-7000-8000-000000000000';
const BEFORE = '0199b6a4-0000-7000-8000-000000000001';

interface SpawnOptions {
  env?: NodeJS.ProcessEnv;
}

beforeEach(() => {
  spawnMock.mockReset();
  spawnMock.mockImplementation(() => {
    throw new Error('spawn stopped');
  });
});

describe('SessionActionsは持ち主のホームで動かす', () => {
  const runner = () => ({
    calls: [] as unknown[][],
    async run(...args: unknown[]) {
      this.calls.push(args);
      return { code: 0, stderr: '' };
    },
  });

  it.each(['archive', 'unarchive', 'delete'] as const)(
    '%sはプロファイルのCODEX_HOMEを渡し、認証の環境変数を外す',
    async (action) => {
      const r = runner();
      await new SessionActions(
        r,
        () => 'codex',
        () => ({ CODEX_HOME: '/default', OPENAI_API_KEY: 'x' }),
        async () => '/home/.codex/profiles/work',
      ).run(action, ID);
      const passed = r.calls[0]?.[3] as NodeJS.ProcessEnv;
      expect(passed['CODEX_HOME']).toBe('/home/.codex/profiles/work');
    },
  );

  it('既定の会話は従来の環境のまま', async () => {
    const r = runner();
    await new SessionActions(
      r,
      () => 'codex',
      () => ({ CODEX_HOME: '/default' }),
      async () => undefined,
    ).run('archive', ID);
    expect(r.calls[0]?.[3]).toEqual({ CODEX_HOME: '/default' });
  });

  it('持ち主を解決できなければ実行しない', async () => {
    const r = runner();
    const actions = new SessionActions(
      r,
      () => 'codex',
      () => undefined,
      async () => {
        throw new Error('探索に失敗');
      },
    );
    expect(await actions.run('delete', ID)).toEqual({ code: 1, stderr: '探索に失敗' });
    expect(r.calls).toEqual([]);
  });

  it('nodeCommandRunnerは環境をexecFileへ渡す', async () => {
    spawnMock.mockImplementation((...args: unknown[]) => {
      const cb = args[3] as (e: null, o: string, s: string) => void;
      cb(null, '', '');
    });
    await nodeCommandRunner.run('codex', ['archive', ID], undefined, { CODEX_HOME: '/p' });
    await nodeCommandRunner.run('codex', ['archive', ID]);
    const options = spawnMock.mock.calls.map((c) => c[2] as SpawnOptions);
    expect(options[0]?.['env']).toEqual({ CODEX_HOME: '/p' });
    expect('env' in (options[1] ?? {})).toBe(false);
  });
});

describe('AppServerClientの単発の問い合わせは持ち主のホームで起動する', () => {
  const passedEnv = (): NodeJS.ProcessEnv | undefined =>
    (spawnMock.mock.calls[0]?.[2] as SpawnOptions | undefined)?.['env'];
  const make = () =>
    new AppServerClient(
      () => 'codex',
      log,
      undefined,
      undefined,
      () => ({ CODEX_HOME: '/default' }),
    );

  it.each([
    ['hasPersistedThread', (c: AppServerClient) => c.hasPersistedThread(ID, '/p')],
    ['setThreadName', (c: AppServerClient) => c.setThreadName(ID, 'n', '/p')],
    ['forkThread', (c: AppServerClient) => c.forkThread(ID, BEFORE, '/p')],
  ])('%s', async (_name, run) => {
    await run(make()).catch(() => undefined);
    expect(passedEnv()?.['CODEX_HOME']).toBe('/p');
  });

  it('プロファイルを指定しなければ既定の環境', async () => {
    await make()
      .forkThread(ID, BEFORE)
      .catch(() => undefined);
    expect(passedEnv()).toEqual({ CODEX_HOME: '/default' });
  });
});

describe('readProfileHomeSettings', () => {
  const fsOf = (files: Record<string, string>) => ({
    readTextFile: async (p: string) => files[p],
  });

  it('プロファイルのconfig.tomlの既定とmodels_cache.jsonを読む', async () => {
    const result = await readProfileHomeSettings(
      fsOf({
        '/p/config.toml': 'model = "gpt-profile"\n',
        '/p/models_cache.json': JSON.stringify({
          models: [{ slug: 'gpt-profile', display_name: 'P', visibility: 'list' }],
        }),
      }),
      '/p',
    );
    expect(result.defaults.model).toBe('gpt-profile');
    expect(result.models?.map((m) => m.slug)).toEqual(['gpt-profile']);
  });

  it('ファイルが無ければ既定なし・一覧は未定', async () => {
    const result = await readProfileHomeSettings(fsOf({}), '/p');
    expect(result.defaults.model).toBeUndefined();
    expect(result.models).toBeUndefined();
  });
});
