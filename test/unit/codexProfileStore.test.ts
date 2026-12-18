import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodexProfileStore } from '../../src/codex/profileStore';

describe('CodexProfileStore（Issue #2427）', () => {
  let home: string;
  let store: CodexProfileStore;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'codex-profile-store-'));
    store = new CodexProfileStore(home);
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('追加するとホームを作り、索引にはID・cli・名前だけを書く', async () => {
    const result = await store.add('sub', 'p1');
    expect(result).toMatchObject({
      ok: true,
      value: { id: 'p1', cli: 'codex', name: 'sub', homeDir: join(home, 'profiles', 'p1') },
    });
    expect((await stat(join(home, 'profiles', 'p1'))).isDirectory()).toBe(true);
    const index = JSON.parse(await readFile(join(home, 'profiles', 'index.json'), 'utf8'));
    expect(index).toEqual([{ id: 'p1', cli: 'codex', name: 'sub' }]);
    expect(await store.get('p1')).toMatchObject({ homeDir: store.dirFor('p1') });
  });

  it('不正なID・名前・重複を拒否する', async () => {
    expect((await store.add('a', '../x')).ok).toBe(false);
    expect((await store.add('', 'p1')).ok).toBe(false);
    expect((await store.add('a', 'p1')).ok).toBe(true);
    expect((await store.add('b', 'p1')).ok).toBe(false);
  });

  it('索引のホームは信用せずIDから決め、不正なIDの行は捨てる', async () => {
    await mkdir(join(home, 'profiles'), { recursive: true });
    await writeFile(
      join(home, 'profiles', 'index.json'),
      JSON.stringify([
        { id: 'p1', cli: 'codex', name: 'x', homeDir: '/etc' },
        { id: '../evil', cli: 'codex', name: 'y' },
      ]),
    );
    expect(await store.list()).toEqual([
      { id: 'p1', cli: 'codex', name: 'x', homeDir: join(home, 'profiles', 'p1') },
    ]);
  });

  it('壊れた索引は空扱いにせず止める', async () => {
    await mkdir(join(home, 'profiles'), { recursive: true });
    await writeFile(join(home, 'profiles', 'index.json'), '{broken');
    await expect(store.list()).rejects.toThrow('壊れています');
  });

  it('削除は実体を消してから索引から外す。未登録は拒否', async () => {
    await store.add('a', 'p1');
    await store.add('b', 'p2');
    expect((await store.remove('p1')).ok).toBe(true);
    await expect(stat(join(home, 'profiles', 'p1'))).rejects.toThrow();
    expect((await store.list()).map((p) => p.id)).toEqual(['p2']);
    expect((await store.remove('p1')).ok).toBe(false);
  });

  it('続けて追加しても片方を失わない', async () => {
    await Promise.all([store.add('a', 'p1'), store.add('b', 'p2')]);
    expect((await store.list()).map((p) => p.id).sort()).toEqual(['p1', 'p2']);
  });
});

describe('CodexProfileStore.remove とsymlink（Issue #2427）', () => {
  it('共有symlinkは外すだけで、リンク先（既定のホーム側）の中身は消さない', async () => {
    const { symlink } = await import('node:fs/promises');
    const home = await mkdtemp(join(tmpdir(), 'codex-profile-rm-'));
    try {
      const store = new CodexProfileStore(home);
      await mkdir(join(home, 'skills'), { recursive: true });
      await writeFile(join(home, 'skills', 'keep.md'), 'x');
      const added = await store.add('sub', 'p1');
      expect(added.ok).toBe(true);
      await symlink(join(home, 'skills'), join(store.dirFor('p1'), 'skills'));
      expect((await store.remove('p1')).ok).toBe(true);
      expect(await readFile(join(home, 'skills', 'keep.md'), 'utf8')).toBe('x');
      await expect(stat(store.dirFor('p1'))).rejects.toThrow();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
