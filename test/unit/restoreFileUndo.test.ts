import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileUndo, undoNote } from '../../src/restore/files';

/** 巻き戻しの控え（Issue #2849）。一時ファイルへの操作だけを失敗させる。 */

const fail = vi.hoisted(() => ({
  /** この回数目の、控えの書き込み・同期・名前の変更を失敗させる。 */
  write: 0,
  sync: 0,
  rename: 0,
}));

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const count = { write: 0, sync: 0, rename: 0 };
  const enospc = (kind: keyof typeof count) => {
    if (fail[kind] === 0) {
      count[kind] = 0;
      return;
    }
    count[kind] += 1;
    if (count[kind] === fail[kind]) {
      throw Object.assign(new Error(`ENOSPC: ${kind}`), { code: 'ENOSPC' });
    }
  };
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      // 控えはfdへ書く。途中まで書いた状態にしてから失敗させる
      if (typeof args[0] === 'number' && fail.write !== 0) {
        fs.writeSync(args[0], '途中');
        enospc('write');
      }
      fs.writeFileSync(...args);
    },
    fsyncSync: (fd: number) => {
      enospc('sync');
      fs.fsyncSync(fd);
    },
    renameSync: (from: string, to: string) => {
      enospc('rename');
      fs.renameSync(from, to);
    },
  };
});

const reset = () => Object.assign(fail, { write: 0, sync: 0, rename: 0 });

let cwd: string;
beforeEach(() => {
  reset();
  cwd = mkdtempSync(path.join(os.tmpdir(), 'file-undo-'));
  writeFileSync(path.join(cwd, 'a.txt'), 'aの前');
  writeFileSync(path.join(cwd, 'b.txt'), 'bの前');
});
afterEach(() => {
  reset();
  rmSync(cwd, { recursive: true, force: true });
});

const read = (name: string) => readFileSync(path.join(cwd, name), 'utf8');
const others = () => readdirSync(cwd).filter((f) => f !== 'a.txt' && f !== 'b.txt');
const capture = () => FileUndo.capture(cwd, ['a.txt', 'b.txt']);

describe('FileUndoの控え', () => {
  it.each(['write', 'sync'] as const)(
    '2件目の控えの%sで容量が尽きたら、書きかけも1件目の控えも消して投げる',
    (kind) => {
      const undo = capture();
      fail[kind] = 2;
      expect(() => undo.reserve()).toThrow('ENOSPC');
      expect(others()).toEqual([]);
      expect([read('a.txt'), read('b.txt')]).toEqual(['aの前', 'bの前']);
    },
  );

  it('元へ返せなかったファイルの控えは残し、場所を伝える', () => {
    const undo = capture();
    undo.reserve();
    writeFileSync(path.join(cwd, 'a.txt'), 'aの途');
    writeFileSync(path.join(cwd, 'b.txt'), 'bの途');
    undo.seal(new Set());
    // 逆順に返すので、1回目はb.txt
    fail.rename = 1;
    const result = undo.undo();
    expect(undo.release()).toEqual([]);
    expect(result.left).toEqual(['b.txt']);
    expect(read('a.txt')).toBe('aの前');
    expect(others()).toHaveLength(1);
    const spare = path.join(cwd, others()[0]!);
    expect(result.spares).toEqual([{ file: 'b.txt', spare }]);
    expect(readFileSync(spare, 'utf8')).toBe('bの前');
    expect(undoNote(result)).toContain(`戻す前の内容の控え: b.txt → ${spare}`);
  });

  it('CLIの書きかけを読めなくても、控えを残す', () => {
    const undo = capture();
    undo.reserve();
    // 復元点が扱えない大きさ（1MB超）で途切れた
    writeFileSync(path.join(cwd, 'a.txt'), 'x'.repeat(1024 * 1024 + 1));
    undo.seal(new Set());
    const result = undo.undo();
    undo.release();
    expect(result.left).toEqual(['a.txt']);
    expect(result.spares.map((s) => readFileSync(s.spare, 'utf8'))).toEqual(['aの前']);
  });

  it('人が保存したファイルは返さず、控えも残さない', () => {
    const undo = capture();
    undo.reserve();
    writeFileSync(path.join(cwd, 'a.txt'), '人の編集');
    undo.seal(new Set([path.join(cwd, 'a.txt')]));
    const result = undo.undo();
    undo.release();
    expect(result).toEqual({ left: ['a.txt'], missed: [], spares: [] });
    expect(read('a.txt')).toBe('人の編集');
    expect(others()).toEqual([]);
  });

  it('控えを取れないファイルは、内容を確かめるよう伝える', () => {
    writeFileSync(path.join(cwd, 'big.txt'), 'x'.repeat(1024 * 1024 + 1));
    const undo = FileUndo.capture(cwd, ['a.txt', 'big.txt']);
    undo.reserve();
    undo.seal(new Set());
    const note = undoNote(undo.undo());
    undo.release();
    expect(note).toContain('内容を確かめてください: big.txt');
    expect(note).not.toContain('別の変更が入った');
    expect(others()).toEqual(['big.txt']);
  });
});
