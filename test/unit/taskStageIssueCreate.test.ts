import { describe, expect, it, vi } from 'vitest';
import type { CliCommandResult } from '../../src/orchestrator/forge';
import { createIssueFilingPorts } from '../../src/orchestrator/taskStageIssueCreate';

const ok = (stdout: string): CliCommandResult => ({ code: 0, stdout, stderr: '' });
const fs = {
  writeTempFile: vi.fn(async () => '/tmp/body.md'),
  removeTempFile: vi.fn(async () => undefined),
};

function ports(remote: string, stdout: string) {
  const cli = {
    run: vi.fn(async (_command: string, _args: readonly string[], _cwd: string) => ok(stdout)),
  };
  const git = { run: vi.fn(async () => ({ code: 0, stdout: `${remote}\n`, stderr: '' })) };
  return { cli, filing: createIssueFilingPorts({ git, cli }, fs) };
}

describe('createIssueFilingPorts（Issue #2339）', () => {
  it('GitHubは起票先を明示し、閉じたIssueも一覧する', async () => {
    const t = ports('git@github.com:owner/repo.git', '[{"number":3,"title":"題","body":null}]');
    const repository = await t.filing.resolveRepository('/w');
    expect(repository).toEqual({ forge: 'github', host: 'github.com', path: 'owner/repo' });
    expect(await t.filing.listRecentIssues('/w', repository!)).toEqual([
      { number: 3, title: '題', body: '' },
    ]);
    expect(t.cli.run.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(['--repo=github.com/owner/repo', '--state=all']),
    );

    t.cli.run.mockResolvedValueOnce(ok('https://github.com/owner/repo/issues/8\n'));
    expect(await t.filing.createIssue('/w', repository!, { title: '題', body: '本文' })).toEqual({
      ok: true,
      issueNumber: 8,
    });
    expect(t.cli.run.mock.calls[1]?.[1]).toContain('--repo=github.com/owner/repo');
  });

  it('GitLabはホストとprojectを明示する', async () => {
    const t = ports(
      'ssh://git@gitlab.example.com/group/repo.git',
      '[{"iid":4,"title":"題","description":"本文"}]',
    );
    const repository = await t.filing.resolveRepository('/w');
    expect(repository).toEqual({ forge: 'gitlab', host: 'gitlab.example.com', path: 'group/repo' });
    expect(await t.filing.listRecentIssues('/w', repository!)).toEqual([
      { number: 4, title: '題', body: '本文' },
    ]);
    t.cli.run.mockResolvedValueOnce(
      ok('{"web_url":"https://gitlab.example.com/group/repo/-/issues/9"}'),
    );
    expect(await t.filing.createIssue('/w', repository!, { title: '題', body: '本文' })).toEqual({
      ok: true,
      issueNumber: 9,
    });
    for (const call of t.cli.run.mock.calls) {
      expect(call[1].slice(0, 3)).toEqual(['api', '--hostname', 'gitlab.example.com']);
    }
    expect(t.cli.run.mock.calls[1]?.[1]).toContain('projects/group%2Frepo/issues');
  });

  it('読めない一覧は0件にしない', async () => {
    const t = ports('git@github.com:owner/repo.git', 'not json');
    const repository = await t.filing.resolveRepository('/w');
    expect(await t.filing.listRecentIssues('/w', repository!)).toBeUndefined();
  });
});
