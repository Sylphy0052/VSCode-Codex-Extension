import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pinVerifiedAgy, prepareAgyHome } from '../../src/antigravity/localRuntime';

// ファイル操作を差し替えないと起こせない失敗経路を確かめる（Issue #2671）。
const failures = vi.hoisted(() => ({
  writeFile: undefined as ((path: string) => boolean) | undefined,
  copyFile: undefined as ((src: string, dest: string) => string | undefined) | undefined,
  rename: undefined as ((from: string) => boolean) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const [path] = args;
      if (typeof path === 'string' && failures.writeFile?.(path) === true) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return actual.writeFile(...args);
    },
    rename: async (from: string, to: string) => {
      if (failures.rename?.(from) === true) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return actual.rename(from, to);
    },
    copyFile: async (src: string, dest: string) => {
      const replaced = failures.copyFile?.(src, dest);
      if (replaced !== undefined) {
        // 照合の後、写す前に利用者のagyが替わった状況
        await actual.writeFile(dest, replaced);
        return;
      }
      return actual.copyFile(src, dest);
    },
  };
});

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'agy-local-fs-'));
}

afterEach(() => {
  failures.writeFile = undefined;
  failures.copyFile = undefined;
  failures.rename = undefined;
});

describe('隔離HOMEへの書き込みが失敗したとき', () => {
  it('新しい隔離HOMEは残さず、失敗を伝える', async () => {
    const homesDir = join(scratch(), 'homes');
    failures.writeFile = (path) => path.endsWith('settings.json');
    await expect(prepareAgyHome(homesDir)).rejects.toThrow('ENOSPC');
    expect(readdirSync(homesDir)).toEqual([]);
  });

  it('再開で渡した隔離HOMEは、書き込みに失敗しても消さない', async () => {
    const homesDir = join(scratch(), 'homes');
    const home = await prepareAgyHome(homesDir);
    writeFileSync(join(home, 'history'), 'kept');
    failures.writeFile = (path) => path.endsWith('settings.json');
    // 既に正しい設定があれば書かないので、設定を崩してから再開する
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{}');
    await expect(prepareAgyHome(homesDir, home)).rejects.toThrow('ENOSPC');
    expect(existsSync(join(home, 'history'))).toBe(true);
  });
});

describe('写した直後のsha256が確かめたファイルと合わないとき', () => {
  it('写しを置かず、途中物も残さずに断る', async () => {
    const dir = scratch();
    const binDir = join(dir, 'bin');
    const user = join(dir, 'agy-user');
    writeFileSync(user, 'v1');
    const verified = {
      version: '1.6.1',
      platform: 'linux-x64',
      size: 2,
      sha256: createHash('sha256').update('v1').digest('hex'),
    };
    failures.copyFile = () => 'v9';
    const result = await pinVerifiedAgy(user, binDir, {
      verified: [verified],
      platform: 'linux-x64',
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toContain('替わりました');
    expect(existsSync(join(binDir, '1.6.1'))).toBe(false);
    expect(readdirSync(binDir)).toEqual([]);

    // 利用者のagyが元に戻れば、次は写せる
    failures.copyFile = undefined;
    const retried = await pinVerifiedAgy(user, binDir, {
      verified: [verified],
      platform: 'linux-x64',
    });
    expect(retried).toEqual({ ok: true, file: join(binDir, '1.6.1', 'agy'), version: '1.6.1' });
  });
});

describe('新しい確かめた版を写せないとき', () => {
  const entry = (version: string, content: string) => ({
    version,
    platform: 'linux-x64',
    size: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
  });
  const verified = [entry('1.6.1', 'v1'), entry('1.6.2', 'v2')];

  it('先に写した確かめた版があれば、それで動く', async () => {
    const dir = scratch();
    const binDir = join(dir, 'bin');
    const user = join(dir, 'agy-user');
    writeFileSync(user, 'v1');
    await pinVerifiedAgy(user, binDir, { verified, platform: 'linux-x64' });

    writeFileSync(user, 'v2');
    failures.writeFile = (path) => path.endsWith('record.json');
    const result = await pinVerifiedAgy(user, binDir, { verified, platform: 'linux-x64' });
    expect(result).toEqual({
      ok: true,
      file: join(binDir, '1.6.1', 'agy'),
      version: '1.6.1',
      warning: expect.stringMatching(/ENOSPC.*先に写した1\.6\.1で動かします$/) as string,
    });
    expect(readdirSync(binDir)).toEqual(['1.6.1']);
  });

  it('使える写しが無ければ、写せなかった理由を伝えて断る', async () => {
    const dir = scratch();
    const user = join(dir, 'agy-user');
    writeFileSync(user, 'v2');
    failures.writeFile = (path) => path.endsWith('record.json');
    const result = await pinVerifiedAgy(user, join(dir, 'bin'), {
      verified,
      platform: 'linux-x64',
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toContain('ENOSPC');
  });
});

describe('古い写しを消せないとき', () => {
  it('会話は始められ、消せなかった理由を警告に残す', async () => {
    const dir = scratch();
    const binDir = join(dir, 'bin');
    const user = join(dir, 'agy-user');
    const bodies = { '1.6.1': 'v1', '1.6.2': 'v2', '1.6.3': 'v3' };
    const verified = Object.entries(bodies).map(([version, body]) => ({
      version,
      platform: 'linux-x64',
      size: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
    }));
    const deps = { verified, platform: 'linux-x64', runningFiles: () => Promise.resolve([]) };
    failures.rename = (from) => from === join(binDir, '1.6.1');
    for (const body of ['v1', 'v2']) {
      writeFileSync(user, body);
      expect(await pinVerifiedAgy(user, binDir, deps)).not.toHaveProperty('warning');
    }
    writeFileSync(user, 'v3');
    const result = await pinVerifiedAgy(user, binDir, deps);
    expect(result).toEqual({
      ok: true,
      file: join(binDir, '1.6.3', 'agy'),
      version: '1.6.3',
      warning: expect.stringMatching(/消せませんでした.*1\.6\.1.*EACCES/) as string,
    });
    expect(readdirSync(binDir).sort()).toEqual(['1.6.1', '1.6.2', '1.6.3']);

    // 消せるようになれば、次の起動で消す
    failures.rename = undefined;
    expect(await pinVerifiedAgy(user, binDir, deps)).not.toHaveProperty('warning');
    expect(readdirSync(binDir).sort()).toEqual(['1.6.2', '1.6.3']);
  });
});
