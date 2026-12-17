import { describe, expect, it } from 'vitest';
import type { CliCommandResult } from '../../src/orchestrator/forge';
import {
  describeCliFailure,
  FORGE_LIST_LIMIT,
  ISSUE_BODY_MAX_LENGTH,
  listForge,
  parseForgeItems,
  readIssueBody,
} from '../../src/view/missionControlForge';

const ok = (stdout: string): CliCommandResult => ({ code: 0, stdout, stderr: '' });
const fail = (stderr: string): CliCommandResult => ({ code: 1, stdout: '', stderr });

function deps(
  remote: string | undefined,
  answer: (command: string, args: readonly string[]) => CliCommandResult,
) {
  const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
  return {
    calls,
    deps: {
      git: {
        run: (_args: readonly string[], _cwd: string) =>
          Promise.resolve(
            remote === undefined
              ? { code: 2, stdout: '', stderr: 'error: No such remote' }
              : { code: 0, stdout: remote + '\n', stderr: '' },
          ),
      },
      cli: {
        run: (command: string, args: readonly string[], cwd: string) => {
          calls.push({ command, args, cwd });
          return Promise.resolve(answer(command, args));
        },
      },
    },
  };
}

describe('parseForgeItems（Issue #2519）', () => {
  it('GitHubの語を開・閉・merge済に畳み、更新日時と下書きを読む', () => {
    const items = parseForgeItems(
      JSON.stringify([
        { number: 3, title: 'a', state: 'OPEN', updatedAt: '2026-12-17T01:00:00Z', isDraft: true },
        { number: 2, title: 'b', state: 'MERGED', updatedAt: 'x' },
        { number: 1, title: 'c', state: 'CLOSED' },
      ]),
      'github',
    );
    expect(items).toEqual([
      {
        number: 3,
        title: 'a',
        state: 'open',
        updatedAt: Date.parse('2026-12-17T01:00:00Z'),
        draft: true,
      },
      { number: 2, title: 'b', state: 'merged' },
      { number: 1, title: 'c', state: 'closed' },
    ]);
  });

  it('GitLabはiid・updated_at・draftを読み、openedとlockedも畳む', () => {
    const items = parseForgeItems(
      JSON.stringify([
        { iid: 5, title: 'mr', state: 'opened', updated_at: '2026-12-17T02:00:00Z', draft: true },
        { iid: 4, title: 'old', state: 'locked' },
      ]),
      'gitlab',
    );
    expect(items?.map((item) => [item.number, item.state, item.draft])).toEqual([
      [5, 'open', true],
      [4, 'closed', undefined],
    ]);
  });

  it('形の違う項目は飛ばし、件数を上限で切り、題名の改行は1行にする。JSONでなければundefined', () => {
    const many = Array.from({ length: FORGE_LIST_LIMIT + 5 }, (_, i) => ({
      number: i + 1,
      title: 't',
      state: 'OPEN',
    }));
    expect(parseForgeItems(JSON.stringify(many), 'github')).toHaveLength(FORGE_LIST_LIMIT);
    const mixed = parseForgeItems(
      JSON.stringify([
        { number: 0, title: 'x', state: 'OPEN' },
        { number: 1, title: 2, state: 'OPEN' },
        { number: 2, title: 'x', state: 'DRAFTED' },
        null,
        { number: 3, title: '一行目\n#9 偽の行', state: 'OPEN' },
      ]),
      'github',
    );
    expect(mixed).toHaveLength(1);
    expect(mixed?.[0]?.title).not.toContain('\n');
    expect(parseForgeItems('not json', 'github')).toBeUndefined();
    expect(parseForgeItems('{}', 'github')).toBeUndefined();
  });
});

describe('describeCliFailure（Issue #2519）', () => {
  it('CLIが無い・認証・通信・その他を分け、CLIの出力そのものは含めない', () => {
    expect(describeCliFailure('gh', fail('spawn gh ENOENT'))).toContain('ghが見つかりません');
    const auth = describeCliFailure(
      'glab',
      fail('401 Unauthorized: token glpat-SECRETVALUE is invalid'),
    );
    expect(auth).toContain('glab auth login');
    expect(auth).not.toContain('SECRETVALUE');
    expect(
      describeCliFailure('gh', fail('dial tcp: lookup api.github.com: i/o timeout')),
    ).toContain('通信に失敗');
    expect(describeCliFailure('gh', fail('something odd'))).toBe('ghでの取得に失敗しました');
  });
});

describe('listForge（Issue #2519）', () => {
  it('GitHubはgh issue list・gh pr listを全状態・20件で呼ぶ', async () => {
    const { deps: d, calls } = deps('git@github.com:o/r.git', () => ok('[]'));
    const listing = await listForge(d, '/w/r');
    expect(listing).toEqual({ folder: '/w/r', host: 'github', issues: [], pulls: [] });
    expect(calls.map((call) => [call.command, ...call.args.slice(0, 6)])).toEqual([
      ['gh', 'issue', 'list', '--state', 'all', '--limit', '20'],
      ['gh', 'pr', 'list', '--state', 'all', '--limit', '20'],
    ]);
    expect(calls.every((call) => call.cwd === '/w/r')).toBe(true);
  });

  it('GitLabはglab issue list・glab mr listを--allとJSON出力で呼ぶ', async () => {
    const { deps: d, calls } = deps('https://gitlab.com/o/r.git', () => ok('[]'));
    const listing = await listForge(d, '/w/r');
    expect(typeof listing === 'object' && listing.host).toBe('gitlab');
    expect(calls.map((call) => [call.command, ...call.args])).toEqual([
      ['glab', 'issue', 'list', '--all', '--per-page', '20', '--output', 'json'],
      ['glab', 'mr', 'list', '--all', '--per-page', '20', '--output', 'json'],
    ]);
  });

  it('originが無い・判定できないときは理由の文で、CLIを呼ばない', async () => {
    const none = deps(undefined, () => ok('[]'));
    expect(await listForge(none.deps, '/w/r')).toContain('originが無いか');
    const unknown = deps('https://example.com/o/r.git', () => ok('[]'));
    expect(await listForge(unknown.deps, '/w/r')).toContain('判定できません');
    expect([...none.calls, ...unknown.calls]).toEqual([]);
  });

  it('片方だけ失敗したら取れた方を出し、両方同じ理由なら1つの文にする', async () => {
    const partial = deps('git@github.com:o/r.git', (_command, args) =>
      args[0] === 'pr'
        ? fail('HTTP 403: forbidden')
        : ok(JSON.stringify([{ number: 1, title: 'a', state: 'OPEN' }])),
    );
    const listing = await listForge(partial.deps, '/w/r');
    expect(listing).toMatchObject({
      issues: [{ number: 1 }],
      pulls: [],
      pullsError: expect.stringContaining('認証が必要') as unknown,
    });
    const both = deps('git@github.com:o/r.git', () => fail('spawn gh ENOENT'));
    expect(await listForge(both.deps, '/w/r')).toBe(
      'ghが見つかりません。インストールしてから開き直してください',
    );
  });
});

describe('readIssueBody（Issue #2519）', () => {
  it('番号を確かめ、本文を返し、長すぎれば切る', async () => {
    const { deps: d, calls } = deps('git@github.com:o/r.git', () =>
      ok(JSON.stringify({ body: 'x'.repeat(ISSUE_BODY_MAX_LENGTH + 10) })),
    );
    expect(await readIssueBody(d, '/w/r', 0)).toBe('Issueの番号が正しくありません');
    expect(await readIssueBody(d, '/w/r', Number.NaN)).toBe('Issueの番号が正しくありません');
    expect(calls).toEqual([]);
    const read = await readIssueBody(d, '/w/r', 1457);
    expect(typeof read === 'object' && read.body.length).toBeLessThan(ISSUE_BODY_MAX_LENGTH + 30);
    expect(typeof read === 'object' && read.body).toContain('（長いため、ここで切りました）');
    expect(calls[0]?.args).toEqual(['issue', 'view', '1457', '--json', 'body']);
  });

  it('取れなければ理由の文', async () => {
    const { deps: d } = deps('git@github.com:o/r.git', () => fail('HTTP 404'));
    expect(await readIssueBody(d, '/w/r', 3)).toContain('#3の本文を取得できませんでした');
  });
});
