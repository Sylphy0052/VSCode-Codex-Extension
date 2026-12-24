import { describe, expect, it, vi } from 'vitest';
import {
  buildLaunchRepos,
  createSessionWorktree,
  launchMissionControlSession,
  parseLaunchRequest,
  pushRecentRepo,
  readRecentRepos,
  removeUnusedSessionWorktree,
  type McLaunchDeps,
} from '../../src/view/missionControlLaunch';
import type { McRepoResolver } from '../../src/view/missionControlModel';

const resolve: McRepoResolver = (cwd) => {
  const root = (cwd ?? '').startsWith('/w/app') ? '/w/app' : (cwd ?? '');
  return { key: root, label: root.split('/').pop() ?? root, full: root };
};

describe('parseLaunchRequest（Issue #2137）', () => {
  const ok = { cwd: '/w/app', provider: 'codex', prompt: 'hi', worktree: false };

  it('絶対パス・provider・指示・worktreeの形を確かめる', () => {
    expect(parseLaunchRequest(ok)).toEqual(ok);
    expect(parseLaunchRequest({ ...ok, cwd: 'rel/path' })).toBe(
      '作業ディレクトリは絶対パスで指定してください',
    );
    expect(parseLaunchRequest({ ...ok, cwd: '/w/a\nb' })).toBe('作業ディレクトリが不正です');
    expect(parseLaunchRequest({ ...ok, provider: 'gemini' })).toBe(
      'Codex・Claude・Antigravityのどれかを選んでください',
    );
    expect(parseLaunchRequest({ ...ok, worktree: 'yes' })).toBe('worktreeの指定が不正です');
    expect(parseLaunchRequest({ ...ok, prompt: 'x'.repeat(100_001) })).toBe(
      '最初の指示が長すぎます',
    );
  });
});

function deps(overrides: Partial<McLaunchDeps>): McLaunchDeps {
  return {
    git: { run: vi.fn() },
    worktreeFs: {
      realpath: async (p) => p,
      readTextFile: async () => undefined,
      isSymbolicLink: async () => false,
      pathExists: async () => true,
    },
    worktrees: { create: vi.fn() } as never,
    isDirectory: async () => true,
    appendExclude: vi.fn(),
    open: vi.fn(async () => 'thread-1'),
    ...overrides,
  };
}

describe('launchMissionControlSession（Issue #2137）', () => {
  it('実在しないディレクトリでは起動しない', async () => {
    const d = deps({ isDirectory: async () => false });
    expect(
      await launchMissionControlSession(
        { cwd: '/nope', provider: 'claude', prompt: '', worktree: false },
        d,
      ),
    ).toEqual({ ok: false, error: '作業ディレクトリが見つかりません' });
    expect(d.open).not.toHaveBeenCalled();
  });

  it('worktreeがOFFなら選んだディレクトリで既存のopenを呼ぶ', async () => {
    const d = deps({});
    const result = await launchMissionControlSession(
      { cwd: '/w/app', provider: 'claude', prompt: 'go', worktree: false },
      d,
    );
    expect(result).toEqual({ ok: true, cwd: '/w/app', threadId: 'thread-1' });
    expect(d.open).toHaveBeenCalledWith('claude', '/w/app', 'go', undefined);
  });

  it('worktreeがONなら本体の.claude/worktrees/配下に作り、そこで起動する', async () => {
    const run = vi.fn(async (args: readonly string[]) => {
      if (args[1] === '--git-common-dir') return { code: 0, stdout: '/w/app/.git\n', stderr: '' };
      if (args[1] === 'HEAD') return { code: 0, stdout: 'abcdef1\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });
    const create = vi.fn(async () => ({
      ok: true as const,
      cwd: '/w/app/.claude/worktrees/mc-1',
      branch: 'b',
    }));
    const d = deps({ git: { run }, worktrees: { create } as never });
    const result = await launchMissionControlSession(
      { cwd: '/w/app/src', provider: 'codex', prompt: '', worktree: true },
      d,
    );
    expect(result).toMatchObject({ ok: true, cwd: '/w/app/.claude/worktrees/mc-1' });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ repoRoot: '/w/app', headCommit: 'abcdef1', location: 'claude' }),
      expect.anything(),
      expect.anything(),
    );
    expect(d.open).toHaveBeenCalledWith('codex', '/w/app/.claude/worktrees/mc-1', '', undefined);
  });
});

describe('createSessionWorktree（Issue #2439）', () => {
  it('基点のcommitを渡すと、本体のHEADを見ずにそこから作る', async () => {
    const run = vi.fn(async (args: readonly string[]) => {
      if (args[1] === '--git-common-dir') return { code: 0, stdout: '/w/app/.git\n', stderr: '' };
      if (args[1] === 'HEAD') return { code: 0, stdout: 'abcdef1\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });
    const create = vi.fn(async () => ({
      ok: true as const,
      cwd: '/w/app/.claude/worktrees/mc-1',
      branch: 'b',
    }));
    const d = deps({ git: { run }, worktrees: { create } as never });
    expect(await createSessionWorktree('/w/app', d, 'fedcba9')).toEqual({
      ok: true,
      cwd: '/w/app/.claude/worktrees/mc-1',
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ repoRoot: '/w/app', headCommit: 'fedcba9' }),
      expect.anything(),
      expect.anything(),
    );
    expect(d.open).not.toHaveBeenCalled();
  });
});

describe('removeUnusedSessionWorktree（Issue #2653）', () => {
  const cwd = '/w/app/.claude/worktrees/mc-1';
  const enqueue = (task: () => Promise<unknown>) => task();
  const remove = async (code: number, branchCode = 0, gitDir = '/w/app/.git\n') => {
    const run = vi.fn(async (args: readonly string[], _cwd: string) => {
      if (args[0] === 'rev-parse')
        return { code: gitDir === '' ? 128 : 0, stdout: gitDir, stderr: '' };
      return { code: args[0] === 'worktree' ? code : branchCode, stdout: '', stderr: '' };
    });
    const left = await removeUnusedSessionWorktree(
      cwd,
      deps({ git: { run }, worktrees: { enqueue } as never }),
    );
    const changes = run.mock.calls.filter(([args]) => args[0] !== 'rev-parse');
    return { left, changes };
  };

  it('本体のrepoから、変更を捨てずにworktreeとブランチを消す', async () => {
    expect(await remove(0)).toEqual({
      left: undefined,
      changes: [
        [['worktree', 'remove', cwd], '/w/app'],
        [['branch', '-d', 'mc/mc-1'], '/w/app'],
      ],
    });
  });

  it('ブランチだけ消せなければ、残ったブランチの名前を返す', async () => {
    expect((await remove(0, 1)).left).toContain('mc/mc-1');
  });

  it('本体のrepoが分からなければ、何も消さない', async () => {
    expect(await remove(0, 0, '')).toEqual({ left: expect.stringContaining(cwd), changes: [] });
  });

  it('変更があってgitが断ったら、ブランチも残す', async () => {
    expect(await remove(128)).toEqual({
      left: expect.stringContaining(cwd),
      changes: [[['worktree', 'remove', cwd], '/w/app']],
    });
  });
});

describe('起動先の候補（Issue #2137）', () => {
  it('同じrepoはまとめ、最近使った → セッション → 履歴の順。消えたものは出さない', async () => {
    const repos = await buildLaunchRepos(
      {
        openFolders: [],
        recent: ['/w/app/sub'],
        sessionCwds: ['/w/app', '/w/other'],
        historyCwds: ['/w/gone', 'relative'],
      },
      resolve,
      async (p) => p !== '/w/gone',
    );
    expect(repos.map((r) => [r.path, r.source])).toEqual([
      ['/w/app', 'recent'],
      ['/w/other', 'session'],
    ]);
  });

  it('開いているフォルダーを並び順のまま先頭に出し、最近使ったものと重なれば1つにする（Issue #2750）', async () => {
    const repos = await buildLaunchRepos(
      {
        openFolders: ['/w/other', '/w/app/sub'],
        recent: ['/w/third', '/w/app'],
        sessionCwds: ['/w/other'],
        historyCwds: [],
      },
      resolve,
      async () => true,
    );
    expect(repos.map((r) => [r.path, r.source])).toEqual([
      ['/w/other', 'workspace'],
      ['/w/app', 'workspace'],
      ['/w/third', 'recent'],
    ]);
  });

  it('最近使ったrepoは先頭に足して重複を除き、壊れた値は捨てる', () => {
    expect(pushRecentRepo(['/a', '/b'], '/b')).toEqual(['/b', '/a']);
    expect(readRecentRepos(['/a', 3, 'rel'])).toEqual(['/a']);
    expect(readRecentRepos('x')).toEqual([]);
  });
});
