import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nodeFileSystem } from '../../src/session/nodeFileSystem';

describe('nodeFileSystem.readFailure（Issue #2824）', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'read-failure-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('無いファイルだけをmissingとする', async () => {
    expect((await nodeFileSystem.readFailure?.(join(dir, 'none')))?.missing).toBe(true);
    // ディレクトリは開けても読めない。「無い」ではない
    expect(await nodeFileSystem.readFailure?.(dir)).toEqual({ missing: false, reason: 'EISDIR' });
  });

  it('読めるファイルは、空でもundefined', async () => {
    writeFileSync(join(dir, 'empty'), '');
    expect(await nodeFileSystem.readFailure?.(join(dir, 'empty'))).toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)('権限が無ければ、その理由を返す', async () => {
    const file = join(dir, 'locked');
    writeFileSync(file, 'x');
    chmodSync(file, 0o000);
    expect(await nodeFileSystem.readFailure?.(file)).toEqual({
      missing: false,
      reason: '閲覧の権限がありません',
    });
  });
});
