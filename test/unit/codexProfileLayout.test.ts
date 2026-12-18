import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureCodexProfileLayout,
  pinCredentialsStoreToFile,
  profileIdFromRolloutPath,
} from '../../src/codex/profileLayout';

describe('ensureCodexProfileLayout', () => {
  let root: string;
  let defaultHome: string;
  let profileDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'codex-layout-'));
    defaultHome = join(root, 'default');
    profileDir = join(root, 'default', 'profiles', 'p1');
    await mkdir(defaultHome, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('既定側にあるものだけsymlinkにし、ホームは0700', async () => {
    await mkdir(join(defaultHome, 'skills'));
    await writeFile(join(defaultHome, 'AGENTS.md'), 'x');
    const result = await ensureCodexProfileLayout(profileDir, defaultHome);
    expect(result.linked.sort()).toEqual(['AGENTS.md', 'skills']);
    expect(result.skipped).toContain('rules');
    expect(await readlink(join(profileDir, 'skills'))).toBe(join(defaultHome, 'skills'));
    expect((await stat(profileDir)).mode & 0o777).toBe(0o700);
  });

  it('通常のディレクトリが既にあれば上書きせずconflictedで返す。共有しないものは作らない', async () => {
    await mkdir(join(defaultHome, 'skills'));
    await mkdir(join(profileDir, 'skills'), { recursive: true });
    const result = await ensureCodexProfileLayout(profileDir, defaultHome);
    expect(result.conflicted).toEqual(['skills']);
    expect((await lstat(join(profileDir, 'skills'))).isSymbolicLink()).toBe(false);
    for (const name of ['auth.json', 'sessions', 'session_index.jsonl']) {
      await expect(lstat(join(profileDir, name))).rejects.toThrow();
    }
  });

  it('向き先が違うsymlinkも上書きせずconflictedにする', async () => {
    await mkdir(join(defaultHome, 'rules'));
    await mkdir(profileDir, { recursive: true });
    await symlink('/nonexistent', join(profileDir, 'rules'));
    const result = await ensureCodexProfileLayout(profileDir, defaultHome);
    expect(result.conflicted).toEqual(['rules']);
    expect(await readlink(join(profileDir, 'rules'))).toBe('/nonexistent');
  });

  it('config.tomlは無いときだけ写し、0600でcredentials storeをfileにする', async () => {
    await writeFile(join(defaultHome, 'config.toml'), 'model = "x"\n');
    const first = await ensureCodexProfileLayout(profileDir, defaultHome);
    expect(first.configWritten).toBe(true);
    const path = join(profileDir, 'config.toml');
    expect(await readFile(path, 'utf8')).toBe('cli_auth_credentials_store = "file"\nmodel = "x"\n');
    expect((await stat(path)).mode & 0o777).toBe(0o600);

    // プロファイル側で変えた内容は、次の整備で消えない
    await writeFile(path, 'model = "mine"\n');
    const second = await ensureCodexProfileLayout(profileDir, defaultHome);
    expect(second.configWritten).toBe(false);
    expect(await readFile(path, 'utf8')).toBe('model = "mine"\n');
  });

  it('既定のsqlite_homeは写さない（状態DBを共有すると履歴が混ざる）', async () => {
    await writeFile(
      join(defaultHome, 'config.toml'),
      'sqlite_home = "/shared"\nmodel = "x"\n[tui]\nsqlite_home = "keep"\n',
    );
    await ensureCodexProfileLayout(profileDir, defaultHome);
    expect(await readFile(join(profileDir, 'config.toml'), 'utf8')).toBe(
      'cli_auth_credentials_store = "file"\nmodel = "x"\n[tui]\nsqlite_home = "keep"\n',
    );
  });

  it('既定のconfig.tomlが無ければ1行だけのファイルを作る', async () => {
    await ensureCodexProfileLayout(profileDir, defaultHome);
    expect(await readFile(join(profileDir, 'config.toml'), 'utf8')).toBe(
      'cli_auth_credentials_store = "file"\n',
    );
  });
});

describe('pinCredentialsStoreToFile', () => {
  const line = 'cli_auth_credentials_store = "file"';

  it('トップレベルの既存行を置き換える', () => {
    expect(
      pinCredentialsStoreToFile('a = 1\ncli_auth_credentials_store = "keyring"\nb = 2\n'),
    ).toBe(`a = 1\n${line}\nb = 2\n`);
  });

  it('最初のテーブル見出しより後の似た行は触らず、先頭へ足す', () => {
    const src = '[tui]\ncli_auth_credentials_store = "keyring"\n';
    expect(pinCredentialsStoreToFile(src)).toBe(`${line}\n${src}`);
  });

  it('複数行文字列の中の似た行・見出しに見える行は書き換えない', () => {
    const src = 'note = """\n[fake]\ncli_auth_credentials_store = "keyring"\n"""\nb = 1\n';
    expect(pinCredentialsStoreToFile(src)).toBe(`${line}\n${src}`);
    const literal = "note = '''\ncli_auth_credentials_store = \"auto\"\n'''\n";
    expect(pinCredentialsStoreToFile(literal)).toBe(`${line}\n${literal}`);
  });

  it('複数行の配列の中の[...]行を見出しと取り違えない', () => {
    const src = 'x = [\n  [1, 2],\n]\ncli_auth_credentials_store = "auto"\n[t]\n';
    expect(pinCredentialsStoreToFile(src)).toBe(`x = [\n  [1, 2],\n]\n${line}\n[t]\n`);
  });

  it('コメントの行と末尾に改行の無い最終行も扱う', () => {
    expect(pinCredentialsStoreToFile('# cli_auth_credentials_store = "auto"\n')).toBe(
      `${line}\n# cli_auth_credentials_store = "auto"\n`,
    );
    expect(pinCredentialsStoreToFile('cli_auth_credentials_store = "auto"')).toBe(`${line}\n`);
  });
});

describe('profileIdFromRolloutPath', () => {
  const home = '/h/.codex';
  it('sessionsとarchived_sessionsの下だけ認める', () => {
    expect(profileIdFromRolloutPath(home, '/h/.codex/profiles/p1/sessions/2026/a.jsonl')).toBe(
      'p1',
    );
    expect(profileIdFromRolloutPath(home, '/h/.codex/profiles/p1/archived_sessions/a.jsonl')).toBe(
      'p1',
    );
    expect(profileIdFromRolloutPath(home, '/h/.codex/profiles/p1/config.toml')).toBeUndefined();
    expect(profileIdFromRolloutPath(home, '/h/.codex/sessions/a.jsonl')).toBeUndefined();
  });

  it('..で抜けるパスや不正なIDは認めない', () => {
    expect(
      profileIdFromRolloutPath(home, '/h/.codex/profiles/p1/sessions/../../p2/x'),
    ).toBeUndefined();
    expect(
      profileIdFromRolloutPath(home, '/h/.codex/profiles/../sessions/a.jsonl'),
    ).toBeUndefined();
    expect(
      profileIdFromRolloutPath(home, '/h/.codex/profiles/a b/sessions/a.jsonl'),
    ).toBeUndefined();
  });

  it('Windows区切りも受ける', () => {
    expect(
      profileIdFromRolloutPath('C:\\h\\.codex', 'C:\\h\\.codex\\profiles\\p1\\sessions\\a.jsonl'),
    ).toBe('p1');
  });
});
