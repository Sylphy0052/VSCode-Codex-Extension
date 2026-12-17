import { mkdtemp, mkdir, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureProfileLayout,
  profileIdFromTranscriptPath,
  projectSlug,
  shareProjectMemory,
} from '../../src/claude/profileLayout';

describe('profileLayout', () => {
  let root: string;
  let def: string;
  let prof: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'profile-layout-'));
    def = join(root, 'default');
    prof = join(root, 'profile');
    await mkdir(join(def, 'skills'), { recursive: true });
    await mkdir(join(def, 'hooks'), { recursive: true });
    await writeFile(join(def, 'CLAUDE.md'), 'x');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('既定側にあるものだけsymlinkにし、settings.jsonは共有しない', async () => {
    await writeFile(join(def, 'settings.json'), '{}');
    const r = await ensureProfileLayout(prof, def);
    expect(r.linked.sort()).toEqual(['CLAUDE.md', 'hooks', 'skills']);
    expect(r.skipped).toContain('agents');
    expect(r.conflicted).toEqual([]);
    expect(await readlink(join(prof, 'skills'))).toBe(join(def, 'skills'));
    await expect(readlink(join(prof, 'settings.json'))).rejects.toThrow();
  });

  it('2回呼んでも同じで、別の実体は上書きしない', async () => {
    await ensureProfileLayout(prof, def);
    expect((await ensureProfileLayout(prof, def)).linked).toHaveLength(3);
    await rm(join(prof, 'hooks'));
    await mkdir(join(prof, 'hooks'));
    const conflictedLayout = await ensureProfileLayout(prof, def);
    expect(conflictedLayout.skipped).toContain('hooks');
    expect(conflictedLayout.conflicted).toEqual(['hooks']);
  });

  it('同時に呼んでも（symlinkの作成で先を越されても）失敗せず同じ結果になる', async () => {
    await mkdir(join(def, 'projects', '-w', 'memory'), { recursive: true });
    const layouts = await Promise.all(
      Array.from({ length: 5 }, () => ensureProfileLayout(prof, def)),
    );
    for (const r of layouts) expect(r.linked.sort()).toEqual(['CLAUDE.md', 'hooks', 'skills']);
    const shared = await Promise.all(
      Array.from({ length: 5 }, () => shareProjectMemory(prof, def, '/w')),
    );
    expect(shared).toEqual([true, true, true, true, true]);
  });

  it('auto-memoryは既定側にあるときだけ共有する', async () => {
    const cwd = '/work/a_b';
    expect(projectSlug(cwd)).toBe('-work-a-b');
    expect(await shareProjectMemory(prof, def, cwd)).toBe(false);
    await mkdir(join(def, 'projects', '-work-a-b', 'memory'), { recursive: true });
    expect(await shareProjectMemory(prof, def, cwd)).toBe(true);
    expect(await readlink(join(prof, 'projects', '-work-a-b', 'memory'))).toBe(
      join(def, 'projects', '-work-a-b', 'memory'),
    );
  });

  it('transcriptのパスからプロファイルIDを引く', () => {
    expect(profileIdFromTranscriptPath('/h', '/h/profiles/p1/projects/-w/a.jsonl')).toBe('p1');
    expect(profileIdFromTranscriptPath('/h', '/h/projects/-w/a.jsonl')).toBeUndefined();
    expect(profileIdFromTranscriptPath('/h', '/h/profiles/p1/other/a.jsonl')).toBeUndefined();
    expect(profileIdFromTranscriptPath('/h', '/h/profiles/../projects/a.jsonl')).toBeUndefined();
  });

  it('Windowsの区切りが混ざっても引ける', () => {
    expect(profileIdFromTranscriptPath('C:\\h\\', 'C:\\h\\profiles\\p1/projects/-w/a.jsonl')).toBe(
      'p1',
    );
  });
});
