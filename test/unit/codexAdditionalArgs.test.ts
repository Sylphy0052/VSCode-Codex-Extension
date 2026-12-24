import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/log';
import { createFakeChildProcess } from '../helpers/fakeChildProcess';

const spawnMock = vi.fn();
vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

import { AppServerConnection } from '../../src/appserver/connection';
import { AppServerClient } from '../../src/codex/appServerClient';

const log: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};

/** 起動してすぐ、引数を受け付けずに終了するCLI。 */
function exitsAtOnce(): unknown {
  const child = createFakeChildProcess();
  setTimeout(() => child.emitExit(2), 0);
  return child.proc;
}

const launchedArgs = (): unknown[] => spawnMock.mock.calls.map((call) => call[1] as unknown);

describe('codex.additionalArgs（Issue #2759）', () => {
  let args: string[];
  const connect = () =>
    new AppServerConnection(
      () => 'codex',
      log,
      () => undefined,
      () => Promise.resolve(undefined),
      undefined,
      undefined,
      undefined,
      () => args,
    );
  const client = () =>
    new AppServerClient(
      () => 'codex',
      log,
      undefined,
      undefined,
      undefined,
      () => args,
    );

  beforeEach(() => {
    spawnMock.mockReset();
    spawnMock.mockImplementation(exitsAtOnce);
    args = ['--log-dir', '/logs', ''];
  });

  it('会話用の接続は、起動のたびに設定を読んで後ろに足す', async () => {
    const connection = connect();
    await expect(connection.ensureStarted()).rejects.toThrow('codex.additionalArgs');
    expect(connection.launchArgs).toEqual(['app-server', '--log-dir', '/logs']);
    args = [];
    const failure = await connection.ensureStarted().catch((e: unknown) => String(e));
    expect(failure).not.toContain('codex.additionalArgs');
    expect(launchedArgs()).toEqual([['app-server', '--log-dir', '/logs'], ['app-server']]);
  });

  it('問い合わせ用も同じ引数で起動し、失敗したら設定の名前を伝える', async () => {
    const warn = vi.spyOn(log, 'warn');
    await client().listModels();
    expect(launchedArgs()).toEqual([['app-server', '--log-dir', '/logs']]);
    expect(warn.mock.calls.flat().join()).toContain('codex.additionalArgs');
  });
});
