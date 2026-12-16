import { execFileSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listSkillDirs, readJsoncFile, readSkillDir } from '../../../src/configSync/files';

/** root実行とWindowsでは権限で読めなくできない。 */
const canDenyRead = process.platform !== 'win32' && process.getuid?.() !== 0;

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cfgsync-files-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function skillDir(name = 's1'): Promise<string> {
  const dir = join(home, 'skills', name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), 'body');
  return dir;
}

describe.skipIf(process.platform === 'win32')('configSync/files readSkillDir', () => {
  it('中のシンボリックリンク・ハードリンク・FIFOは読まずに数え、止まらない', async () => {
    const dir = await skillDir();
    await writeFile(join(home, 'outside.txt'), 'outside');
    await symlink(join(home, 'outside.txt'), join(dir, 'link.txt'));
    await link(join(home, 'outside.txt'), join(dir, 'hard.txt'));
    await symlink(home, join(dir, 'linkdir'));
    execFileSync('mkfifo', [join(dir, 'pipe')]);
    const read = await readSkillDir(dir);
    if (!read.ok) throw new Error(read.error);
    expect(read.files.map((f) => f.path)).toEqual(['SKILL.md']);
    expect(read.skipped).toBe(4);
  });

  it('ディレクトリそのものがシンボリックリンクなら読まない', async () => {
    const dir = await skillDir();
    const linked = join(home, 'linked');
    await symlink(dir, linked);
    const read = await readSkillDir(linked);
    expect(read.ok).toBe(false);
  });

  it('合計サイズとファイル数の上限を超えたら読まない', async () => {
    const big = await skillDir('big');
    await writeFile(join(big, 'huge.bin'), '');
    await truncate(join(big, 'huge.bin'), 17 * 1024 * 1024);
    expect((await readSkillDir(big)).ok).toBe(false);
    const many = await skillDir('many');
    for (let i = 0; i < 500; i += 1) await writeFile(join(many, `f${String(i)}.txt`), 'x');
    expect((await readSkillDir(many)).ok).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('configSync/files readJsoncFile', () => {
  it('ハードリンク・FIFO・大きすぎるファイルは例外にせず理由を返す', async () => {
    const file = join(home, 'config.json');
    await writeFile(file, '{}');
    await link(file, join(home, 'other.json'));
    expect(await readJsoncFile(file)).toMatchObject({ ok: false });
    const pipe = join(home, 'pipe.json');
    execFileSync('mkfifo', [pipe]);
    expect(await readJsoncFile(pipe)).toMatchObject({ ok: false });
    const big = join(home, 'big.json');
    await writeFile(big, '{}');
    await truncate(big, 2048);
    expect(await readJsoncFile(big, 1024)).toMatchObject({ ok: false });
  });

  it.skipIf(!canDenyRead)('読めない権限のファイルは例外にせず理由を返す', async () => {
    const file = join(home, 'config.json');
    await writeFile(file, '{}');
    await chmod(file, 0o000);
    try {
      expect(await readJsoncFile(file)).toMatchObject({ ok: false });
    } finally {
      await chmod(file, 0o600);
    }
  });
});

describe.skipIf(!canDenyRead)('configSync/files listSkillDirs', () => {
  it('無い置き場は空、読めない置き場はunreadableRootsに載せる', async () => {
    const locked = join(home, 'locked');
    await mkdir(locked);
    await chmod(locked, 0o000);
    try {
      const listing = await listSkillDirs([join(home, 'missing'), locked]);
      expect(listing.unreadableRoots).toEqual([locked]);
    } finally {
      await chmod(locked, 0o700);
    }
  });
});
