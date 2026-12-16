import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildSyncPaths, readSnapshot, type CodexReadApi } from '../../../src/configSync/reader';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cfgsync-reader-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const noCodex: CodexReadApi = {
  readUserMcpConfig: async () => ({ ok: false, error: 'unused' }),
  listUserSkillPaths: async () => ({ ok: false, error: 'unused' }),
};

function paths() {
  return buildSyncPaths({
    homedir: home,
    claudeHome: join(home, '.claude'),
    claudeConfigFile: join(home, '.claude.json'),
    codexHome: undefined,
  });
}

async function skill(root: string, name: string, body: string): Promise<void> {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, name, 'SKILL.md'), body);
}

describe('configSync/reader', () => {
  it('Claude CodeのmcpServersとスキルを読み、スキルの中身で版が変わる', async () => {
    await writeFile(
      join(home, '.claude.json'),
      JSON.stringify({ other: 1, mcpServers: { a: { type: 'stdio', command: 'node' } } }),
    );
    await skill(join(home, '.claude', 'skills'), 's1', 'v1');
    const first = await readSnapshot('claude', paths(), noCodex, home);
    if (!first.ok) throw new Error(first.error);
    expect(first.snapshot.mcp).toHaveLength(1);
    expect(first.snapshot.skills.map((s) => s.name)).toEqual(['s1']);
    await skill(join(home, '.claude', 'skills'), 's1', 'v2');
    const second = await readSnapshot('claude', paths(), noCodex, home);
    if (!second.ok) throw new Error(second.error);
    expect(second.snapshot.version).not.toBe(first.snapshot.version);
  });

  it('設定ファイルが無ければ空、シンボリックリンクと重複キーは拒否する', async () => {
    const empty = await readSnapshot('antigravity', paths(), noCodex, home);
    expect(empty.ok && empty.snapshot.mcp).toEqual([]);
    const target = join(home, 'real.json');
    await writeFile(target, '{}');
    await mkdir(join(home, '.gemini', 'config'), { recursive: true });
    await symlink(target, paths().antigravityMcpFile);
    expect((await readSnapshot('antigravity', paths(), noCodex, home)).ok).toBe(false);
  });

  it('重複キーのある設定は読まない', async () => {
    await writeFile(
      join(home, '.claude.json'),
      '{"mcpServers":{"a":{"command":"x"},"a":{"command":"y"}}}',
    );
    expect((await readSnapshot('claude', paths(), noCodex, home)).ok).toBe(false);
  });

  it('Antigravityは置き場の優先順で同名の先を採る', async () => {
    const p = paths();
    await skill(p.antigravitySkillsDir, 'dup', 'first');
    await skill(join(home, '.agents', 'skills'), 'dup', 'second');
    const result = await readSnapshot('antigravity', p, noCodex, home);
    if (!result.ok) throw new Error(result.error);
    expect(result.snapshot.skillDirs.get('dup')).toBe(
      join(home, '.gemini', 'config', 'skills', 'dup'),
    );
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '先の置き場で読めない同名は、後ろの置き場の同名を代わりに採らない',
    async () => {
      const p = paths();
      await skill(p.antigravitySkillsDir, 'dup', 'first');
      const locked = join(p.antigravitySkillsDir, 'dup', 'locked');
      await mkdir(locked);
      await chmod(locked, 0o000);
      await skill(join(home, '.agents', 'skills'), 'dup', 'second');
      try {
        const result = await readSnapshot('antigravity', p, noCodex, home);
        if (!result.ok) throw new Error(result.error);
        expect(result.snapshot.skills.map((s) => s.name)).toEqual([]);
        expect(result.snapshot.skillProblems.map((s) => s.name)).toEqual(['dup']);
      } finally {
        await chmod(locked, 0o700);
      }
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '読めない置き場があれば、空とみなさず読み取り全体を失敗にする',
    async () => {
      const p = paths();
      await mkdir(p.claudeSkillsDir, { recursive: true });
      await chmod(p.claudeSkillsDir, 0o000);
      try {
        const result = await readSnapshot('claude', p, noCodex, home);
        expect(result.ok).toBe(false);
        expect(!result.ok && result.error).toContain(p.claudeSkillsDir);
      } finally {
        await chmod(p.claudeSkillsDir, 0o700);
      }
    },
  );

  it('スキル内のシンボリックリンクのファイルは読まない', async () => {
    const root = join(home, '.claude', 'skills');
    await skill(root, 's1', 'v1');
    const before = await readSnapshot('claude', paths(), noCodex, home);
    if (!before.ok) throw new Error(before.error);
    await writeFile(join(home, 'outside.txt'), 'secret-ish');
    await symlink(join(home, 'outside.txt'), join(root, 's1', 'link.txt'));
    const after = await readSnapshot('claude', paths(), noCodex, home);
    if (!after.ok) throw new Error(after.error);
    expect(after.snapshot.skills[0]?.hash).toBe(before.snapshot.skills[0]?.hash);
  });

  it('Codexはapp-serverの応答を共通形式へ読む', async () => {
    const codexSkills = join(home, '.codex', 'skills');
    await skill(codexSkills, 'cx', 'body');
    const api: CodexReadApi = {
      readUserMcpConfig: async () => ({
        ok: true,
        mcpServers: { b: { url: 'https://e.com/mcp' } },
        version: 'sha256:abc',
        file: join(home, '.codex', 'config.toml'),
      }),
      listUserSkillPaths: async () => ({
        ok: true,
        skills: [{ name: 'cx', path: join(codexSkills, 'cx', 'SKILL.md') }],
      }),
    };
    const result = await readSnapshot('codex', paths(), api, home);
    if (!result.ok) throw new Error(result.error);
    expect(result.snapshot.mcpVersion).toBe('sha256:abc');
    expect(result.snapshot.skills.map((s) => s.name)).toEqual(['cx']);
    expect(result.snapshot.mcp[0]?.ok).toBe(true);
  });
});
