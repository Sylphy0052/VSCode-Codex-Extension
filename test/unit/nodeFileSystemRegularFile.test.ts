/** リンクをたどらず、開いた実体を確かめてから読む関数（Issue #2713）。 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nodeFileSystem } from '../../src/session/nodeFileSystem';

describe('readRegularFile', () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'regular-file-'));
    file = join(dir, 'a.json');
    await writeFile(file, 'あいう');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const read = (target: string, max = 9) => nodeFileSystem.readRegularFile?.(target, max);

  it('上限ちょうどのバイト数までは読み、超えたら読まない', async () => {
    expect(await read(file, 9)).toBe('あいう');
    expect(await read(file, 8)).toBeUndefined();
  });

  it('無いファイル・フォルダー・リンクは読まない', async () => {
    await mkdir(join(dir, 'folder'));
    await symlink(file, join(dir, 'link.json'));
    expect(await read(join(dir, 'none.json'))).toBeUndefined();
    expect(await read(join(dir, 'folder'), 1_000_000)).toBeUndefined();
    expect(await read(join(dir, 'link.json'))).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('名前付きパイプで待ち続けない', async () => {
    execFileSync('mkfifo', [join(dir, 'pipe.json')]);
    expect(await read(join(dir, 'pipe.json'))).toBeUndefined();
  });

  it.skipIf(process.platform !== 'linux')(
    '読んだ後も、断った後も、開いたままにしない',
    async () => {
      await read(file, 9);
      await read(file, 8);
      const opened = await Promise.all(
        (await readdir('/proc/self/fd')).map((fd) =>
          readlink(`/proc/self/fd/${fd}`).catch(() => ''),
        ),
      );
      expect(opened).not.toContain(file);
    },
  );
});
