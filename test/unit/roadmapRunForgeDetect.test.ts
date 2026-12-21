import { describe, expect, it, vi } from 'vitest';
import { detectRoadmapForge, detectRoadmapForgeHost } from '../../src/orchestrator/roadmapRunForge';
import { createIssueReader } from '../../src/orchestrator/taskRunRoadmapForge';

/**
 * originのforgeの判別で、gitの非0終了（一時的でありうる）とforgeを判別できないURL（恒久的）を
 * 分ける（Issue #2233）。Issueの読み手は後者だけを試し直さない失敗として返す。
 */

type Res = { code: number; stdout: string; stderr: string };
const ok = (stdout: string): Res => ({ code: 0, stdout, stderr: '' });
const ng: Res = { code: 128, stdout: '', stderr: 'fatal: not a git repository' };

function ports(gitRes: Res, cliRes: Res = ng) {
  return {
    git: { run: () => Promise.resolve(gitRes) },
    cli: { run: vi.fn(() => Promise.resolve(cliRes)) },
  } as never as Parameters<typeof detectRoadmapForge>[0] & {
    cli: { run: ReturnType<typeof vi.fn> };
  };
}

describe('detectRoadmapForge（Issue #2233）', () => {
  it('gitの非0終了とforgeでないURLを分けて返す', async () => {
    expect(await detectRoadmapForge(ports(ng), '/r')).toEqual({ kind: 'gitFailed' });
    expect(await detectRoadmapForge(ports(ok('/srv/git/repo.git\n')), '/r')).toEqual({
      kind: 'notForge',
    });
    expect(await detectRoadmapForge(ports(ok('git@github.com:o/r.git\n')), '/r')).toEqual({
      kind: 'host',
      host: 'github',
    });
  });

  it('detectRoadmapForgeHostは今までどおりforgeを判別できなければundefinedを返す', async () => {
    expect(await detectRoadmapForgeHost(ports(ng), '/r')).toBeUndefined();
    expect(await detectRoadmapForgeHost(ports(ok('/srv/git/repo.git')), '/r')).toBeUndefined();
    expect(await detectRoadmapForgeHost(ports(ok('https://github.com/o/r.git')), '/r')).toBe(
      'github',
    );
  });
});

describe('createIssueReader（Issue #2233）', () => {
  it('forgeでないURLだけを試し直さない失敗にする', async () => {
    const notForge = await createIssueReader(ports(ok('/srv/git/repo.git')))('/r', 1);
    expect(notForge).toMatchObject({ kind: 'failed', permanent: true });

    const gitFailed = await createIssueReader(ports(ng))('/r', 1);
    expect(gitFailed.kind).toBe('failed');
    expect(gitFailed).not.toHaveProperty('permanent');

    // `gh`の失敗は一時的か区別できないので、試し直す対象に残す
    const p = ports(ok('git@github.com:o/r.git'));
    const ghFailed = await createIssueReader(p)('/r', 1);
    expect(p.cli.run).toHaveBeenCalled();
    expect(ghFailed.kind).toBe('failed');
    expect(ghFailed).not.toHaveProperty('permanent');
  });

  it('optionsのcommentsとsignalをghの呼び出しへ引き継ぐ（Issue #2673）', async () => {
    const { signal } = new AbortController();
    const p = ports(ok('git@github.com:o/r.git'));
    await createIssueReader(p)('/r', 1, { signal });
    await createIssueReader(p)('/r', 1, { comments: true });
    const calls = p.cli.run.mock.calls as unknown as [string, string[], string, AbortSignal?][];
    expect(calls[0]?.[1]).toContain('title,state,body');
    expect(calls[0]?.[3]).toBe(signal);
    expect(calls[1]?.[1]).toContain('title,state,body,comments');
  });
});
