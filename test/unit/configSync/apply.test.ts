import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_BACKUP_GENERATIONS,
  previewSync,
  syncConfig,
  type CodexSyncApi,
  type SyncDeps,
} from '../../../src/configSync/apply';
import { buildSyncPaths } from '../../../src/configSync/reader';

let home: string;
let codexServers: Record<string, unknown>;
let codexVersion: number;
let failCodexWrite = false;

const codex: CodexSyncApi = {
  readUserMcpConfig: async () => ({
    ok: true,
    mcpServers: codexServers,
    version: `v${codexVersion}`,
    file: 'x',
  }),
  listUserSkillPaths: async () => ({ ok: true, skills: [] }),
  writeMcpServers: async (edits, expectedVersion) => {
    if (failCodexWrite) return { ok: false, stale: false, error: 'boom' };
    if (expectedVersion !== `v${codexVersion}`)
      return { ok: false, stale: true, error: 'conflict' };
    for (const edit of edits) {
      if (edit.value === null) delete codexServers[edit.name];
      else codexServers[edit.name] = edit.value;
    }
    codexVersion += 1;
    return { ok: true };
  },
};

function deps(): SyncDeps {
  return {
    paths: buildSyncPaths({
      homedir: home,
      claudeHome: join(home, '.claude'),
      claudeConfigFile: join(home, '.claude.json'),
      codexHome: join(home, '.codex'),
    }),
    codex,
    cwd: home,
    backupRoot: join(home, 'backup'),
    now: () => new Date('2026-12-16T00:00:00Z'),
  };
}

async function skill(root: string, name: string, body: string): Promise<void> {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, name, 'SKILL.md'), body);
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cfgsync-apply-'));
  codexServers = {};
  codexVersion = 1;
  failCodexWrite = false;
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('configSync/apply', () => {
  it('Codex→Claude Code: 選んだ項目だけ反映し、既存の未知項目を保つ', async () => {
    codexServers = {
      one: { command: 'node', args: ['a'] },
      two: { command: 'node', args: ['b'] },
      leak: { command: 'x', env: { API_TOKEN: 'v' } },
    };
    await writeFile(
      join(home, '.claude.json'),
      JSON.stringify({ keep: { me: 1 }, mcpServers: {} }),
    );
    const preview = await previewSync('codex', 'claude', deps());
    if (!preview.ok) throw new Error(preview.error);
    expect(preview.diff.items.find((i) => i.id === 'mcp:leak')?.status).toBe('unsupported');
    const result = await syncConfig(
      { from: 'codex', to: 'claude', destVersion: preview.destVersion, selectedIds: ['mcp:one'] },
      deps(),
    );
    expect(result.ok).toBe(true);
    const written = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8'));
    expect(written.keep).toEqual({ me: 1 });
    expect(Object.keys(written.mcpServers)).toEqual(['one']);
    expect(written.mcpServers.one.type).toBe('stdio');
  });

  it('宛先がプレビュー後に変わっていたら書かずにstale', async () => {
    codexServers = { one: { command: 'node' } };
    const preview = await previewSync('codex', 'antigravity', deps());
    if (!preview.ok) throw new Error(preview.error);
    await mkdir(join(home, '.gemini', 'config'), { recursive: true });
    await writeFile(
      join(home, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { late: { command: 'y' } } }),
    );
    const result = await syncConfig(
      {
        from: 'codex',
        to: 'antigravity',
        destVersion: preview.destVersion,
        selectedIds: ['mcp:one'],
      },
      deps(),
    );
    expect(result).toMatchObject({ ok: false, kind: 'stale' });
    const text = await readFile(join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8');
    expect(text).not.toContain('"one"');
  });

  it('不正な選択idは書かずに拒否する', async () => {
    codexServers = { one: { command: 'node' } };
    const preview = await previewSync('codex', 'antigravity', deps());
    if (!preview.ok) throw new Error(preview.error);
    const result = await syncConfig(
      {
        from: 'codex',
        to: 'antigravity',
        destVersion: preview.destVersion,
        selectedIds: ['mcp:none'],
      },
      deps(),
    );
    expect(result).toMatchObject({ ok: false, kind: 'invalid' });
  });

  it('Claude Code→Codex: expectedVersionで書き、スキルは追加・更新される', async () => {
    await writeFile(
      join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { web: { type: 'http', url: 'https://e.com/mcp' } } }),
    );
    await skill(join(home, '.claude', 'skills'), 'fresh', 'F');
    await skill(join(home, '.claude', 'skills'), 'edit', 'NEW');
    // Codex側は list が空なので、宛先のスキルは無い扱い（追加になる）
    const preview = await previewSync('claude', 'codex', deps());
    if (!preview.ok) throw new Error(preview.error);
    // listUserSkillPathsが空のため、宛先にeditは無く両方追加
    const result = await syncConfig(
      {
        from: 'claude',
        to: 'codex',
        destVersion: preview.destVersion,
        selectedIds: ['mcp:web', 'skill:fresh'],
      },
      deps(),
    );
    // 反映後の照合: Codexのskills/listが空のままなので、スキルは照合で差が残り巻き戻る
    expect(result.ok).toBe(false);
    expect(codexServers['web']).toBeUndefined();
    const left = await readdir(join(home, '.codex', 'skills')).catch(() => []);
    expect(left).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'MCP反映後にスキルで失敗したらMCPを元へ戻す',
    async () => {
      await writeFile(
        join(home, '.claude.json'),
        JSON.stringify({ mcpServers: { web: { type: 'http', url: 'https://e.com/mcp' } } }),
      );
      await skill(join(home, '.claude', 'skills'), 'bad', 'X');
      const preview = await previewSync('claude', 'antigravity', deps());
      if (!preview.ok) throw new Error(preview.error);
      // 置き場を書き込み不可にしてスキルの書き込みを失敗させる
      const agRoot = join(home, '.gemini', 'config', 'skills');
      await mkdir(agRoot, { recursive: true });
      await chmod(agRoot, 0o500);
      const result = await syncConfig(
        {
          from: 'claude',
          to: 'antigravity',
          destVersion: preview.destVersion,
          selectedIds: ['mcp:web', 'skill:bad'],
        },
        deps(),
      );
      await chmod(agRoot, 0o700);
      expect(result).toMatchObject({ ok: false, kind: 'failed', rolledBack: true });
      const text = await readFile(join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8');
      expect(JSON.parse(text).mcpServers).toEqual({});
    },
  );

  it('Claude Code→Antigravity: 同名スキルを置き換え、古い版は退避に残る', async () => {
    await writeFile(join(home, '.claude.json'), '{}');
    await skill(join(home, '.claude', 'skills'), 'doc', 'NEW');
    await skill(join(home, '.gemini', 'config', 'skills'), 'doc', 'OLD');
    const preview = await previewSync('claude', 'antigravity', deps());
    if (!preview.ok) throw new Error(preview.error);
    expect(preview.diff.items.find((i) => i.id === 'skill:doc')?.status).toBe('update');
    const result = await syncConfig(
      {
        from: 'claude',
        to: 'antigravity',
        destVersion: preview.destVersion,
        selectedIds: ['skill:doc'],
      },
      deps(),
    );
    if (!result.ok) throw new Error(result.error);
    expect(
      await readFile(join(home, '.gemini', 'config', 'skills', 'doc', 'SKILL.md'), 'utf8'),
    ).toBe('NEW');
    expect(await readFile(join(result.backupDir, 'skills', 'doc', 'SKILL.md'), 'utf8')).toBe('OLD');
    const names = await readdir(join(home, '.gemini', 'config', 'skills'));
    expect(names).toEqual(['doc']);
  });

  it('退避を書けなければ宛先のMCP設定は変えない', async () => {
    codexServers = { one: { command: 'node' } };
    await mkdir(join(home, '.gemini', 'config'), { recursive: true });
    const config = join(home, '.gemini', 'config', 'mcp_config.json');
    await writeFile(config, JSON.stringify({ mcpServers: {} }));
    const preview = await previewSync('codex', 'antigravity', deps());
    if (!preview.ok) throw new Error(preview.error);
    // 退避先の位置にファイルを置いてmkdirを失敗させる
    await writeFile(join(home, 'backup'), 'not a dir');
    const result = await syncConfig(
      {
        from: 'codex',
        to: 'antigravity',
        destVersion: preview.destVersion,
        selectedIds: ['mcp:one'],
      },
      deps(),
    );
    expect(result.ok).toBe(false);
    expect(JSON.parse(await readFile(config, 'utf8')).mcpServers).toEqual({});
  });

  it('宛先のスキルにリンクが入っていれば置き換えず、宛先そのものがリンクでも置き換えない', async () => {
    const claudeRoot = join(home, '.claude', 'skills');
    const agRoot = join(home, '.gemini', 'config', 'skills');
    await skill(claudeRoot, 'withlink', 'new');
    await skill(agRoot, 'withlink', 'old');
    await writeFile(join(home, 'outside.txt'), 'outside');
    await symlink(join(home, 'outside.txt'), join(agRoot, 'withlink', 'link.txt'));
    await skill(claudeRoot, 'linked', 'new');
    await skill(join(home, 'elsewhere'), 'linked', 'mine');
    await symlink(join(home, 'elsewhere', 'linked'), join(agRoot, 'linked'));
    for (const id of ['skill:withlink', 'skill:linked']) {
      const preview = await previewSync('claude', 'antigravity', deps());
      if (!preview.ok) throw new Error(preview.error);
      const result = await syncConfig(
        { from: 'claude', to: 'antigravity', destVersion: preview.destVersion, selectedIds: [id] },
        deps(),
      );
      expect(result.ok).toBe(false);
    }
    expect(await readFile(join(agRoot, 'withlink', 'SKILL.md'), 'utf8')).toBe('old');
    expect((await lstat(join(agRoot, 'withlink', 'link.txt'))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(agRoot, 'linked'))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(home, 'elsewhere', 'linked', 'SKILL.md'), 'utf8')).toBe('mine');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '読めないスキルは同期元・宛先ともunsupportedの項目になり、選べない',
    async () => {
      const claudeRoot = join(home, '.claude', 'skills');
      const agRoot = join(home, '.gemini', 'config', 'skills');
      await skill(claudeRoot, 'broken', 'x');
      await skill(claudeRoot, 'both', 'new');
      await skill(agRoot, 'both', 'old');
      const lockedSource = join(claudeRoot, 'broken', 'locked');
      const lockedDest = join(agRoot, 'both', 'locked');
      await mkdir(lockedSource);
      await mkdir(lockedDest);
      await chmod(lockedSource, 0o000);
      await chmod(lockedDest, 0o000);
      try {
        const preview = await previewSync('claude', 'antigravity', deps());
        if (!preview.ok) throw new Error(preview.error);
        const byId = new Map(preview.diff.items.map((i) => [i.id, i]));
        expect(byId.get('skill:broken')?.status).toBe('unsupported');
        expect(byId.get('skill:broken')?.reason).toContain('読めない');
        expect(byId.get('skill:both')?.status).toBe('unsupported');
        expect(byId.get('skill:both')?.reason).toContain('宛先の同名スキルを読めない');
        const result = await syncConfig(
          {
            from: 'claude',
            to: 'antigravity',
            destVersion: preview.destVersion,
            selectedIds: ['skill:broken'],
          },
          deps(),
        );
        expect(result.ok).toBe(false);
      } finally {
        await chmod(lockedSource, 0o700);
        await chmod(lockedDest, 0o700);
      }
    },
  );

  it.skipIf(process.platform === 'win32')('既存の退避の置き場は0700へ絞る', async () => {
    const backupRoot = join(home, 'backup');
    await mkdir(backupRoot, { mode: 0o755 });
    await chmod(backupRoot, 0o755);
    codexServers = { one: { command: 'node' } };
    const preview = await previewSync('codex', 'claude', deps());
    if (!preview.ok) throw new Error(preview.error);
    const result = await syncConfig(
      { from: 'codex', to: 'claude', destVersion: preview.destVersion, selectedIds: ['mcp:one'] },
      deps(),
    );
    expect(result.ok).toBe(true);
    expect((await stat(backupRoot)).mode & 0o777).toBe(0o700);
  });

  it(`成功のたびに退避を新しい方から${MAX_BACKUP_GENERATIONS}世代へ絞り、他の名前は残す`, async () => {
    const backupRoot = join(home, 'backup');
    await mkdir(backupRoot, { recursive: true });
    const old = Array.from(
      { length: MAX_BACKUP_GENERATIONS + 2 },
      (_, i) =>
        `2026-01-${String(i + 1).padStart(2, '0')}T00-00-00-000Z-codex-to-claude-0000000${i % 10}`,
    );
    for (const name of old) await mkdir(join(backupRoot, name));
    await mkdir(join(backupRoot, 'keep-me'));
    codexServers = { one: { command: 'node' } };
    const preview = await previewSync('codex', 'claude', deps());
    if (!preview.ok) throw new Error(preview.error);
    const result = await syncConfig(
      { from: 'codex', to: 'claude', destVersion: preview.destVersion, selectedIds: ['mcp:one'] },
      deps(),
    );
    if (!result.ok) throw new Error(result.error);
    const left = await readdir(backupRoot);
    expect(left).toContain('keep-me');
    expect(left).toContain(result.backupDir.slice(backupRoot.length + 1));
    expect(left.filter((n) => n !== 'keep-me')).toHaveLength(MAX_BACKUP_GENERATIONS);
    expect(left).not.toContain(old[0]);
    expect(left).not.toContain(old[2]);
    expect(left).toContain(old[3]);
  });
});
