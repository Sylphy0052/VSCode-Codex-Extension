import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeProfileStore, isValidProfileId } from '../../src/claude/profileStore';

describe('ClaudeProfileStore', () => {
  let home: string;
  let store: ClaudeProfileStore;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'profile-store-'));
    store = new ClaudeProfileStore(home);
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('索引が無ければ空', async () => {
    expect(await store.list()).toEqual([]);
  });

  it('追加すると設定ディレクトリを作り、索引に秘密値と設定ディレクトリを書かない', async () => {
    const result = await store.add('sub', 'p1');
    expect(result).toMatchObject({ ok: true, value: { id: 'p1', name: 'sub' } });
    expect((await stat(join(home, 'profiles', 'p1'))).isDirectory()).toBe(true);
    const index = JSON.parse(await readFile(join(home, 'profiles', 'index.json'), 'utf8'));
    expect(index).toEqual([{ id: 'p1', cli: 'claude', name: 'sub' }]);
    expect((await store.list())[0]?.configDir).toBe(join(home, 'profiles', 'p1'));
  });

  it('不正なID・名前・重複を拒否する', async () => {
    expect(isValidProfileId('../x')).toBe(false);
    expect((await store.add('a', '../x')).ok).toBe(false);
    expect((await store.add('', 'p1')).ok).toBe(false);
    expect((await store.add('a', 'p1')).ok).toBe(true);
    expect((await store.add('b', 'p1')).ok).toBe(false);
  });

  it('索引へ書かれた設定ディレクトリは信用せずIDから決める', async () => {
    await mkdir(join(home, 'profiles'), { recursive: true });
    await writeFile(
      join(home, 'profiles', 'index.json'),
      JSON.stringify([{ id: 'p1', cli: 'claude', name: 'x', configDir: '/etc' }]),
    );
    expect((await store.get('p1'))?.configDir).toBe(join(home, 'profiles', 'p1'));
  });

  it('bindProfile: 未ログインは再認証要、ログイン済みはメールを返す', async () => {
    const added = await store.add('sub', 'p1');
    if (!added.ok) throw new Error('add failed');
    const before = await store.bindProfile('p1');
    expect(before).toMatchObject({
      ok: true,
      value: { isolated: true, identity: undefined, reauthRequired: true },
    });
    const dir = added.value.configDir;
    await writeFile(join(dir, '.credentials.json'), '{}');
    await writeFile(
      join(dir, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'a@example.com' } }),
    );
    expect(await store.bindProfile('p1')).toMatchObject({
      ok: true,
      value: { identity: 'a@example.com', reauthRequired: false },
    });
    expect((await store.bindProfile('none')).ok).toBe(false);
  });

  it('削除すると索引と設定ディレクトリが消える', async () => {
    await store.add('a', 'p1');
    expect((await store.remove('p1')).ok).toBe(true);
    expect(await store.list()).toEqual([]);
    await expect(stat(join(home, 'profiles', 'p1'))).rejects.toThrow();
    expect((await store.remove('p1')).ok).toBe(false);
  });

  // 権限で消せなくするため、権限を無視するrootとchmodの効かないWindowsでは回さない
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '設定ディレクトリを消せなければ索引に残し、やり直せる',
    async () => {
      await store.add('a', 'p1');
      const locked = join(home, 'profiles', 'p1', 'locked');
      await mkdir(locked);
      await writeFile(join(locked, 'f'), 'x');
      await chmod(locked, 0o500);
      try {
        const removed = await store.remove('p1');
        expect(removed.ok).toBe(false);
        expect((await store.list()).map((p) => p.id)).toEqual(['p1']);
      } finally {
        await chmod(locked, 0o700);
      }
      expect((await store.remove('p1')).ok).toBe(true);
      expect(await store.list()).toEqual([]);
    },
  );

  it('壊れた索引は空として扱わず、理由付きで失敗する', async () => {
    await mkdir(join(home, 'profiles'), { recursive: true });
    await writeFile(join(home, 'profiles', 'index.json'), '{');
    await expect(store.list()).rejects.toThrow('壊れています');
    await expect(store.add('a', 'p1')).rejects.toThrow('壊れています');
    // 配列でないJSONも同じ（空として扱うと、次の追加で索引が上書きされる）
    await writeFile(join(home, 'profiles', 'index.json'), '{}');
    await expect(store.list()).rejects.toThrow('壊れています');
  });

  it('索引の表示名は読むときにも検査する', async () => {
    await mkdir(join(home, 'profiles'), { recursive: true });
    await writeFile(
      join(home, 'profiles', 'index.json'),
      JSON.stringify([
        { id: 'p1', name: ' ok ' },
        { id: 'p2', name: 'a\nb' },
      ]),
    );
    expect((await store.list()).map((p) => [p.id, p.name])).toEqual([['p1', 'ok']]);
  });

  it('続けて追加しても片方を失わない', async () => {
    await Promise.all([store.add('a', 'p1'), store.add('b', 'p2')]);
    expect((await store.list()).map((p) => p.id).sort()).toEqual(['p1', 'p2']);
  });

  it('macOSでは資格情報のファイルが無くてもアカウント情報があればログイン済み', async () => {
    const mac = new ClaudeProfileStore(home, undefined, 'darwin');
    await mac.add('a', 'p1');
    expect(await mac.bindProfile('p1')).toMatchObject({
      ok: true,
      value: { reauthRequired: true },
    });
    await writeFile(
      join(home, 'profiles', 'p1', '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'a@example.com' } }),
    );
    expect(await mac.bindProfile('p1')).toMatchObject({
      ok: true,
      value: { reauthRequired: false, identity: 'a@example.com' },
    });
  });

  it('同じアカウントを既定や別のプロファイルに入れていれば名前を返す', async () => {
    const defaultConfig = join(home, 'default.claude.json');
    const dup = new ClaudeProfileStore(home, defaultConfig);
    const a = await dup.add('A', 'pa');
    const b = await dup.add('B', 'pb');
    if (!a.ok || !b.ok) throw new Error('add failed');
    const login = (dir: string, uuid: string): Promise<void> =>
      writeFile(
        join(dir, '.claude.json'),
        JSON.stringify({ oauthAccount: { accountUuid: uuid, emailAddress: `${uuid}@e.com` } }),
      );
    await writeFile(defaultConfig, JSON.stringify({ oauthAccount: { accountUuid: 'u0' } }));
    await login(a.value.configDir, 'u1');
    expect(await dup.findDuplicateAccount('pa')).toBeUndefined();
    await login(b.value.configDir, 'u1');
    expect(await dup.findDuplicateAccount('pb')).toBe('A');
    await login(b.value.configDir, 'u0');
    expect(await dup.findDuplicateAccount('pb')).toBe('既定のアカウント');
  });
});
