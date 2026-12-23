/** `O_NOFOLLOW`の無いOS（Windows）でも、リンクは読まない（Issue #2713）。 */
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { nodeFileSystem } from '../../src/session/nodeFileSystem';

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  const constants = { ...real.constants, O_NOFOLLOW: undefined, O_NONBLOCK: undefined };
  return { ...real, constants };
});

it('開く前に確かめて、リンクなら読まない', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'regular-file-win-'));
  try {
    const file = join(dir, 'a.json');
    await writeFile(file, '{}');
    await symlink(file, join(dir, 'link.json'));
    expect(await nodeFileSystem.readRegularFile?.(file, 10)).toBe('{}');
    expect(await nodeFileSystem.readRegularFile?.(join(dir, 'link.json'), 10)).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
