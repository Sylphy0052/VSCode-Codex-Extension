import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/log';

/** 子プロセスの環境を起動のたびに渡す口（Issue #2427）。`spawn`は投げさせ、引数だけを見る。 */
const spawnMock = vi.fn();
vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

import { AppServerConnection } from '../../src/appserver/connection';
import { AppServerClient } from '../../src/codex/appServerClient';
import { CodexAccountActions } from '../../src/codex/accountActions';
import { SessionActions } from '../../src/session/sessionActions';

const log: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};

beforeEach(() => {
  spawnMock.mockReset();
  spawnMock.mockImplementation(() => {
    throw new Error('spawn stopped');
  });
});

describe('子プロセスの環境を渡す口', () => {
  it('AppServerConnectionは起動のたびに評価して渡す', async () => {
    let home = '/a';
    const conn = new AppServerConnection(
      () => 'codex',
      log,
      () => undefined,
      async () => undefined,
      () => undefined,
      undefined,
      () => ({ CODEX_HOME: home }),
    );
    await expect(conn.ensureStarted()).rejects.toThrow();
    home = '/b';
    await expect(conn.ensureStarted()).rejects.toThrow();
    const passed = spawnMock.mock.calls.map((c) => (c[2] as { env?: unknown }).env);
    expect(passed).toEqual([{ CODEX_HOME: '/a' }, { CODEX_HOME: '/b' }]);
  });

  it('undefinedなら従来どおり環境のキーを付けない', async () => {
    const conn = new AppServerConnection(
      () => 'codex',
      log,
      () => undefined,
      async () => undefined,
    );
    await expect(conn.ensureStarted()).rejects.toThrow();
    expect('env' in (spawnMock.mock.calls[0]?.[2] as object)).toBe(false);
  });

  it('AppServerClientも渡す', async () => {
    const client = new AppServerClient(
      () => 'codex',
      log,
      undefined,
      undefined,
      () => ({ CODEX_HOME: '/c' }),
    );
    await client.listModels().catch(() => undefined);
    const options = spawnMock.mock.calls[0]?.[2] as { env?: unknown } | undefined;
    expect(options?.env).toEqual({ CODEX_HOME: '/c' });
  });

  it('CodexAccountActionsとSessionActionsはrunnerへ渡す', async () => {
    const runner = {
      calls: [] as unknown[][],
      async run(...args: unknown[]) {
        this.calls.push(args);
        return { code: 0, stderr: '' };
      },
    };
    const spawnEnv = () => ({ CODEX_HOME: '/d' });
    await new CodexAccountActions(runner, () => 'codex', spawnEnv).logout();
    await new CodexAccountActions(runner, () => 'codex', spawnEnv).loginWithApiKey('k');
    await new SessionActions(runner, () => 'codex', spawnEnv).run(
      'archive',
      '0199b6a4-0000-7000-8000-000000000000',
    );
    expect(runner.calls.map((c) => c[3])).toEqual([
      { CODEX_HOME: '/d' },
      { CODEX_HOME: '/d' },
      { CODEX_HOME: '/d' },
    ]);
  });
});
