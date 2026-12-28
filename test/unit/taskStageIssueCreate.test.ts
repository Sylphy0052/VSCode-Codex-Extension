import { describe, expect, it, vi } from 'vitest';
import type { CliCommandResult } from '../../src/orchestrator/forge';
import {
  createIssueFilingPorts,
  disableAllMention,
  escapeQuickActions,
  findDraftCredentials,
} from '../../src/orchestrator/taskStageIssueCreate';

const SINCE = new Date('2026-12-28T00:00:00.000Z');
const CREATED = '2026-12-28T01:00:00Z';
const ok = (stdout: string): CliCommandResult => ({ code: 0, stdout, stderr: '' });
const fs = {
  writeTempFile: vi.fn(async (_content: string) => '/tmp/body.md'),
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
    const t = ports(
      'git@github.com:owner/repo.git',
      JSON.stringify([
        { number: 3, title: '題', body: null, created_at: CREATED },
        { number: 2, title: '前から在る', body: '', created_at: '2026-12-27T00:00:00Z' },
        { number: 1, title: 'PR', body: '', created_at: CREATED, pull_request: {} },
      ]),
    );
    const repository = await t.filing.resolveRepository('/w');
    expect(repository).toEqual({ forge: 'github', host: 'github.com', path: 'owner/repo' });
    expect(await t.filing.listIssuesSince('/w', repository!, SINCE)).toEqual([
      { number: 3, title: '題', body: '', createdAt: CREATED },
    ]);
    expect(t.cli.run.mock.calls[0]?.[1]).toEqual([
      'api',
      '--hostname',
      'github.com',
      'repos/owner/repo/issues?state=all&since=2026-12-28T00%3A00%3A00.000Z&sort=created&direction=desc&per_page=100&page=1',
    ]);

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
      JSON.stringify([{ iid: 4, title: '題', description: '本文', created_at: CREATED }]),
    );
    const repository = await t.filing.resolveRepository('/w');
    expect(repository).toEqual({ forge: 'gitlab', host: 'gitlab.example.com', path: 'group/repo' });
    expect(await t.filing.listIssuesSince('/w', repository!, SINCE)).toEqual([
      { number: 4, title: '題', body: '本文', createdAt: CREATED },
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

  it('次のページも読み、上限まで続くときは読めなかったものとして扱う', async () => {
    const page = JSON.stringify(
      Array.from({ length: 100 }, (_, i) => ({
        iid: i + 1,
        title: '題',
        description: '',
        created_at: CREATED,
      })),
    );
    const t = ports('git@gitlab.example.com:group/repo.git', page);
    const repository = await t.filing.resolveRepository('/w');
    t.cli.run.mockResolvedValueOnce(ok(page)).mockResolvedValueOnce(ok('[]'));
    expect(await t.filing.listIssuesSince('/w', repository!, SINCE)).toHaveLength(100);
    expect(t.cli.run).toHaveBeenCalledTimes(2);
    expect(await t.filing.listIssuesSince('/w', repository!, SINCE)).toBeUndefined();
    expect(t.cli.run).toHaveBeenCalledTimes(2 + 50);
  });

  it('PRが混ざって件数が減っても次のページを読み、起点より古い行まで来たら打ち切る', async () => {
    const pageOf = (lastCreatedAt: string): string =>
      JSON.stringify(
        Array.from({ length: 100 }, (_, i) => ({
          number: i + 1,
          title: '題',
          body: '',
          created_at: i === 99 ? lastCreatedAt : CREATED,
          ...(i < 40 ? { pull_request: {} } : {}),
        })),
      );
    const t = ports('git@github.com:owner/repo.git', '[]');
    const repository = await t.filing.resolveRepository('/w');
    t.cli.run
      .mockResolvedValueOnce(ok(pageOf(CREATED)))
      .mockResolvedValueOnce(ok(pageOf('2026-12-27T00:00:00Z')));
    expect(await t.filing.listIssuesSince('/w', repository!, SINCE)).toHaveLength(60 + 59);
    expect(t.cli.run).toHaveBeenCalledTimes(2);
  });

  it('操作の行のエスケープはGitLabの起票にだけ掛ける', async () => {
    for (const [remote, expected] of [
      ['git@gitlab.example.com:group/repo.git', '\\/close'],
      ['git@github.com:owner/repo.git', '/close'],
    ] as const) {
      const t = ports(remote, '{}');
      const repository = await t.filing.resolveRepository('/w');
      await t.filing.createIssue('/w', repository!, { title: '題', body: '/close' });
      expect(fs.writeTempFile).toHaveBeenLastCalledWith(expected);
    }
  });

  it('起票者とログイン中の利用者を、forgeごとの項目から読む', async () => {
    for (const [remote, command, host, row, user] of [
      [
        'git@github.com:owner/repo.git',
        'gh',
        'github.com',
        { number: 1, user: { login: 'Me' } },
        { login: 'Me' },
      ],
      [
        'git@gitlab.example.com:group/repo.git',
        'glab',
        'gitlab.example.com',
        { iid: 1, author: { username: 'Me' } },
        { username: 'Me' },
      ],
    ] as const) {
      const t = ports(remote, JSON.stringify([{ ...row, title: '題', created_at: CREATED }]));
      const repository = await t.filing.resolveRepository('/w');
      expect((await t.filing.listIssuesSince('/w', repository!, SINCE))?.[0]?.author).toBe('Me');
      t.cli.run.mockResolvedValueOnce(ok(JSON.stringify(user)));
      expect(await t.filing.currentUser('/w', repository!)).toBe('Me');
      expect(t.cli.run).toHaveBeenLastCalledWith(
        command,
        ['api', '--hostname', host, 'user'],
        '/w',
      );
      for (const broken of [ok('not json'), ok('{}'), { ...ok(JSON.stringify(user)), code: 1 }]) {
        t.cli.run.mockResolvedValueOnce(broken);
        expect(await t.filing.currentUser('/w', repository!)).toBeUndefined();
      }
    }
  });

  it('読めない一覧は0件にしない', async () => {
    const t = ports('git@github.com:owner/repo.git', 'not json');
    const repository = await t.filing.resolveRepository('/w');
    expect(await t.filing.listIssuesSince('/w', repository!, SINCE)).toBeUndefined();
  });
});

describe('escapeQuickActions', () => {
  it('行頭の操作はコードブロックの中でもエスケープし、パスと文中の/は触らない', () => {
    const body = ['/close', '  /assign @a', '```', '/move g/p', '/usr/bin/x', '```', 'a /b'];
    expect(escapeQuickActions(body.join('\n')).split('\n')).toEqual([
      '\\/close',
      '  \\/assign @a',
      '```',
      '\\/move g/p',
      '/usr/bin/x',
      '```',
      'a /b',
    ]);
  });
});

describe('disableAllMention', () => {
  it('全員への通知だけを無効にし、別の名前とメールアドレスは触らない', () => {
    for (const text of ['@all', '全員@all へ', '(@ALL)', '@all.', '@all-', '@all/ と', '`@all`']) {
      expect(disableAllMention(text)).toBe(text.replace('@', '＠'));
    }
    for (const text of ['@alice', '@all-hands', '@all/x', '@all.b', '@all_x', 'a@all', '@bob']) {
      expect(disableAllMention(text)).toBe(text);
    }
    expect(disableAllMention('@all @all')).toBe('＠all ＠all');
  });
});

describe('findDraftCredentials', () => {
  it('不可視文字で分断した値も、起票する形に整えてから見つける', () => {
    const token = `ghp_${'a1B2'.repeat(3)}\u200b${'c3D4'.repeat(6)}`;
    expect(findDraftCredentials({ title: '題', body: token })).toBeDefined();
    expect(findDraftCredentials({ title: '題', body: '-----BEGIN PRI\u200bVATE KEY' })).toBe(
      '秘密鍵',
    );
    expect(findDraftCredentials({ title: '題', body: '## 受入基準\n- 動くこと' })).toBeUndefined();
  });
});
