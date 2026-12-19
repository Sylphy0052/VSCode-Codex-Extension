import { mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Memento } from 'vscode';

const workspace = vi.hoisted(() => ({
  isTrusted: true,
  workspaceFolders: undefined as unknown,
}));
vi.mock('vscode', () => ({ workspace }));

import { check, recordWorktree, trusted, useWorktreeState } from '../../src/antigravity/workFolder';

describe('Antigravityの作業フォルダーの判定（Issue #2653）', () => {
  let root: string;
  let store: Map<string, unknown>;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'agy-folder-')));
    await mkdir(join(root, 'wt'));
    store = new Map();
    useWorktreeState({
      get: (key: string) => store.get(key),
      update: async (key: string, value: unknown) => void store.set(key, value),
    } as unknown as Memento);
    workspace.isTrusted = true;
    workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: join(root, 'repo') } }];
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('開いているフォルダーは許し、その中のフォルダーや記録の無いworktreeは許さない', () => {
    expect(trusted(join(root, 'repo'))).toBe(true);
    expect(trusted(join(root, 'repo', 'sub'))).toBe(false);
    expect(trusted(join(root, 'wt'))).toBe(false);
    expect(() => check(join(root, 'wt'))).toThrow('信頼済みの作業フォルダー');
  });

  it('記録したworktreeだけを許し、その中は許さない', async () => {
    await mkdir(join(root, 'wt', 'sub'));
    await expect(recordWorktree(join(root, 'wt'))).resolves.toBe(join(root, 'wt'));
    expect(trusted(join(root, 'wt'))).toBe(true);
    expect(trusted(join(root, 'wt', 'sub'))).toBe(false);
  });

  it('リンクを通して作ったworktreeは実パスで記録する', async () => {
    await symlink(root, join(root, 'link'));
    await expect(recordWorktree(join(root, 'link', 'wt'))).resolves.toBe(join(root, 'wt'));
    expect(trusted(join(root, 'wt'))).toBe(true);
    expect(trusted(join(root, 'link', 'wt'))).toBe(false);
  });

  it('記録した後に別の場所へのリンクへ差し替えたものは許さない', async () => {
    await recordWorktree(join(root, 'wt'));
    await rename(join(root, 'wt'), join(root, 'other'));
    expect(trusted(join(root, 'wt'))).toBe(false);
    await symlink(join(root, 'other'), join(root, 'wt'));
    expect(trusted(join(root, 'wt'))).toBe(false);
  });

  it('記録する前に別の場所へのリンクへ差し替わっていれば、リンク先も記録しない', async () => {
    await rename(join(root, 'wt'), join(root, 'other'));
    await symlink(join(root, 'other'), join(root, 'wt'));
    await expect(recordWorktree(join(root, 'wt'))).rejects.toThrow('リンク');
    expect(trusted(join(root, 'other'))).toBe(false);
    expect(store.size).toBe(0);
  });

  it('信頼していないワークスペースでは、記録があっても許さない', async () => {
    await recordWorktree(join(root, 'wt'));
    workspace.isTrusted = false;
    expect(trusted(join(root, 'wt'))).toBe(false);
    expect(trusted(join(root, 'repo'))).toBe(false);
  });

  it('消えたworktreeの記録は次の記録で落とし、残っているものは保つ', async () => {
    await mkdir(join(root, 'gone'));
    await mkdir(join(root, 'next'));
    await recordWorktree(join(root, 'gone'));
    await recordWorktree(join(root, 'wt'));
    await rm(join(root, 'gone'), { recursive: true });
    await recordWorktree(join(root, 'next'));
    expect([...store.values()]).toEqual([[join(root, 'wt'), join(root, 'next')]]);
  });

  it('壊れた記録は許可の根拠にしない', () => {
    store.set('antigravity.worktrees', { [join(root, 'wt')]: true });
    expect(trusted(join(root, 'wt'))).toBe(false);
  });
});
