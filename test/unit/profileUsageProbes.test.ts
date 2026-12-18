import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProfileUsageProbes, type ProfileUsageStore } from '../../src/claude/profileUsageProbes';
import type { ProfileBinding, ProfileResult } from '../../src/claude/profileStore';
import type { Logger } from '../../src/log';

const log = {
  warn: () => undefined,
  info: () => undefined,
  error: () => undefined,
} as unknown as Logger;

const REPORT =
  'Current session: 16% used · resets Aug 10, 8:09pm (Asia/Tokyo)\n' +
  'Current week (all models): 23% used · resets Oct 16, 7am (Asia/Tokyo)\n';

describe('ProfileUsageProbes（Issue #2427）', () => {
  let dir: string;
  let counterFile: string;
  let claude: string;
  let registered: boolean;
  let reauthRequired: boolean;

  const store: ProfileUsageStore = {
    bindProfile: (id): Promise<ProfileResult<ProfileBinding>> =>
      Promise.resolve(
        registered
          ? {
              ok: true,
              value: {
                profile: { id, cli: 'claude', name: 'P', configDir: dir },
                isolated: true,
                identity: undefined,
                reauthRequired,
              },
            }
          : { ok: false, reason: '未登録' },
      ),
  };
  const launches = (): number => {
    try {
      return readFileSync(counterFile, 'utf8').split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  };
  const make = (dirExists = true): ProfileUsageProbes =>
    new ProfileUsageProbes(
      () => claude,
      log,
      store,
      path.join(dir, 'shared'),
      () => Promise.resolve(dirExists),
    );

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'profile-usage-'));
    counterFile = path.join(dir, 'count');
    claude = path.join(dir, 'claude.sh');
    writeFileSync(claude, `#!/bin/sh\necho x >> "${counterFile}"\nprintf '%s' '${REPORT}'\n`);
    chmodSync(claude, 0o755);
    registered = true;
    reauthRequired = false;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('5時間枠と週次を読み、間隔内の再呼び出しでは起動せず前回の値を返す', async () => {
    const probes = make();
    const now = 10_000_000;
    const first = await probes.read('p1', now);
    expect(first).toMatchObject({ status: 'ok', fiveHourPct: 16, weeklyPct: 23 });
    const second = await probes.read('p1', now + 1000);
    expect(second).toEqual(first);
    expect(launches()).toBe(1);
  });

  it('未ログインではCLIを起動しない', async () => {
    reauthRequired = true;
    const probes = make();
    expect(await probes.read('p1')).toEqual({ status: 'loginRequired' });
    expect(launches()).toBe(0);
  });

  it('削除済み（未登録・ディレクトリ無し）ではCLIを起動せず計測器を捨てる', async () => {
    const probes = make();
    await probes.read('p1', 10_000_000);
    registered = false;
    expect(await probes.read('p1', 20_000_000)).toEqual({ status: 'deleted' });
    expect(probes.peek('p1')).toEqual({ status: 'deleted' });

    registered = true;
    const noDir = make(false);
    expect(await noDir.read('p2')).toEqual({ status: 'deleted' });
    expect(launches()).toBe(1);
  });

  it('IDの形が不正なら計測しない', async () => {
    const probes = make();
    expect(await probes.read('../evil')).toEqual({ status: 'deleted' });
    expect(await probes.read('')).toEqual({ status: 'deleted' });
    expect(launches()).toBe(0);
  });

  it('disposeすると、未ログイン・削除済みの記録も消えてunavailableへ戻る', async () => {
    reauthRequired = true;
    const probes = make();
    await probes.read('p1');
    expect(probes.peek('p1')).toEqual({ status: 'loginRequired' });
    probes.dispose('p1');
    expect(probes.peek('p1')).toEqual({ status: 'unavailable' });
  });

  it('値を読めていないうちはunavailable', async () => {
    writeFileSync(claude, `#!/bin/sh\necho x >> "${counterFile}"\nprintf '%s' ''\n`);
    const probes = make();
    expect(await probes.read('p1', 10_000_000)).toEqual({ status: 'unavailable' });
  });
});
