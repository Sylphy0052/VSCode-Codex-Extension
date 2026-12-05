import { describe, expect, it, vi } from 'vitest';
import {
  createStageObservationPorts,
  observeStageCompletion,
} from '../../src/orchestrator/taskStageObservation';
import { approveMergeRetention } from '../../src/orchestrator/taskMergeRetention';
import { FIXTURE_NOW, makeRun, makeTask } from '../helpers/taskRunFixture';

const repo = 'owner/repo';
const url = `https://github.com/${repo}/pull/7`;
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const merge = 'c'.repeat(40);
const baseTip = 'd'.repeat(40);
const branch = 'feature/8/t1';
const task = makeTask('T1', 'mergeCleanup', 'notStarted', {
  branch,
  issueNumber: 8,
  pullRequest: { number: 7, url },
});
const run = makeRun([task]);
const retainedTask =
  approveMergeRetention(run, 'T1', { number: 7, url }, FIXTURE_NOW).tasks.T1 ?? task;
const output = { stage: 'mergeCleanup' } as const;

function result(stdout = '', code = 0) {
  return { code, stdout, stderr: '' };
}

function setup(
  options: {
    facts?: Record<string, unknown>;
    origin?: string;
    parents?: string;
    issue?: string;
    ancestry?: number;
    remoteBranch?: ReturnType<typeof result>;
    throws?: boolean;
  } = {},
) {
  const git = {
    run: vi.fn(async (args: readonly string[]) => {
      switch (args[0]) {
        case 'remote':
          return result(options.origin ?? 'git@github.com:owner/repo.git');
        case 'ls-remote':
          return args.includes('--refs')
            ? result(`${baseTip}\trefs/heads/main\n`)
            : (options.remoteBranch ?? result(head));
        case 'rev-list':
          return result(options.parents ?? `${merge} ${base} ${head}\n`);
        case 'merge-base':
          return result('', options.ancestry);
        default:
          return result();
      }
    }),
  };
  const cli = {
    run: vi.fn(async (_command: string, args: readonly string[]) => {
      if (options.throws === true) {
        throw new Error('forge offline');
      }
      return result(
        JSON.stringify(
          args[0] === 'issue'
            ? { state: options.issue ?? 'CLOSED' }
            : {
                number: 7,
                url,
                state: 'MERGED',
                isCrossRepository: false,
                baseRefName: 'main',
                headRefName: branch,
                headRefOid: head,
                mergeCommit: { oid: merge },
                closingIssuesReferences: [
                  { number: 8, url: `https://github.com/${repo}/issues/8` },
                ],
                ...options.facts,
              },
        ),
      );
    }),
  };
  const ports = createStageObservationPorts({ git, cli });
  return {
    git,
    cli,
    observe: (observedTask = retainedTask) =>
      observeStageCompletion(ports, run.workspaceRoot, observedTask, output, run.runId),
  };
}

describe('保持付きmergeCleanupの観測', () => {
  it('対象リポジトリのPR、通常マージとIssueクローズを確認する', async () => {
    const h = setup();
    expect(await h.observe()).toEqual({ ok: true, output });
    const calls = h.git.run.mock.calls.map(([args]) => args);
    expect(calls).toContainEqual(['merge-base', '--is-ancestor', merge, baseTip]);
    expect(calls.some((args) => args.includes('--heads'))).toBe(false);
    expect(h.cli.run.mock.calls[1]?.[1]).toEqual([
      'issue',
      'view',
      '8',
      '--json',
      'title,state',
      '--repo',
      'github.com/owner/repo',
    ]);
  });

  it('GitLabでも同一プロジェクトのMRと関連Issueを確認する', async () => {
    const path = 'group/team/project';
    const hostname = 'gitlab.example.com';
    const mrUrl = `https://${hostname}/${path}/-/merge_requests/7`;
    const glRun = makeRun([{ ...task, pullRequest: { number: 7, url: mrUrl } }]);
    const glTask =
      approveMergeRetention(glRun, 'T1', { number: 7, url: mrUrl }, FIXTURE_NOW).tasks.T1 ?? task;
    const { git } = setup({ origin: `git@${hostname}:${path}.git` });
    const mrEndpoint = 'projects/group%2Fteam%2Fproject/merge_requests/7';
    const issueEndpoint = 'projects/group%2Fteam%2Fproject/issues/8';
    const gitlabResponses = new Map<string, unknown>([
      [
        mrEndpoint,
        {
          iid: 7,
          web_url: mrUrl,
          source_project_id: 123,
          target_project_id: 123,
          state: 'merged',
          source_branch: branch,
          target_branch: 'main',
          sha: head,
          merge_commit_sha: merge,
        },
      ],
      [
        `${mrEndpoint}/closes_issues`,
        [
          {
            iid: 8,
            project_id: 123,
            web_url: `https://${hostname}/${path}/-/issues/8`,
          },
        ],
      ],
      [issueEndpoint, { state: 'closed' }],
    ]);
    const cli = {
      run: vi.fn(async (_command: string, args: readonly string[]) => {
        const data = gitlabResponses.get(args[3] ?? '');
        return data === undefined ? result('', 1) : result(JSON.stringify(data));
      }),
    };
    const ports = createStageObservationPorts({ git, cli });

    expect(
      await observeStageCompletion(ports, glRun.workspaceRoot, glTask, output, glRun.runId),
    ).toEqual({ ok: true, output });
    expect(cli.run.mock.calls.map(([cmd, args]) => [cmd, ...args])).toEqual([
      ['glab', 'api', '--hostname', hostname, mrEndpoint],
      ['glab', 'api', '--hostname', hostname, `${mrEndpoint}/closes_issues`],
      ['glab', 'api', '--hostname', hostname, issueEndpoint],
    ]);
  });

  it.each([
    { facts: { state: 'OPEN' } },
    { facts: { state: 'CLOSED' } },
    { facts: { mergeCommit: null } },
    { facts: { headRefName: 'other' } },
    { facts: { isCrossRepository: true } },
    { facts: { closingIssuesReferences: [] } },
    {
      facts: {
        closingIssuesReferences: [{ number: 8, url: 'https://github.com/else/repo/issues/8' }],
      },
    },
    { parents: `${merge} ${base}` },
    { parents: `${merge} ${base} ${base}` },
    { ancestry: 1 },
    { issue: 'OPEN' },
    { issue: 'unknown' },
    { throws: true },
  ])('証拠が欠ける場合は完了扱いしない（%j）', async (options) => {
    expect(await setup(options).observe()).toMatchObject({ ok: false, reason: expect.any(String) });
  });

  it.each([
    [result(), true],
    [result(head), false],
    [result('', 1), false],
  ])('保持指定なしではリモートブランチの不在を要求する（%j）', async (remoteBranch, ok) => {
    const h = setup({ remoteBranch });
    expect(await h.observe(task)).toMatchObject({ ok });
    expect(h.cli.run).toHaveBeenCalledTimes(1);
  });
});
