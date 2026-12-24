import { describe, expect, it } from 'vitest';
import type { CliCommandResult, CliCommandRunner } from '../../src/orchestrator/forge';
import {
  fetchReviewDraftSnapshot,
  fetchReviewHead,
  parseGitlabDiffs,
  parseGitlabDiscussionComments,
  splitPullRequestUrl,
} from '../../src/forge/reviewDraftFetch';

const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);

type Responder = (command: string, args: readonly string[]) => CliCommandResult;

function fakeCli(respond: Responder): CliCommandRunner & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run(command, args) {
      calls.push(`${command} ${args.join(' ')}`);
      return Promise.resolve(respond(command, args));
    },
  };
}

const ok = (stdout: string): CliCommandResult => ({ code: 0, stdout, stderr: '' });

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,2 @@',
  ' a',
  '-b',
  '+c',
].join('\n');

const THREADS = JSON.stringify({
  data: {
    node: {
      reviewThreads: {
        nodes: [
          {
            isResolved: false,
            path: 'src/a.ts',
            line: 2,
            originalLine: 2,
            comments: {
              nodes: [
                {
                  databaseId: 7,
                  url: 'https://github.com/o/r/pull/12#discussion_r7',
                  body: '2行目を直す',
                  author: { login: 'alice' },
                },
              ],
            },
          },
        ],
      },
    },
  },
});

function githubResponder(heads: string[]): Responder {
  let headCalls = 0;
  return (_command, args) => {
    if (args[0] === 'pr' && args[1] === 'view') {
      const sha = heads[Math.min(headCalls, heads.length - 1)] as string;
      headCalls += 1;
      return ok(
        JSON.stringify({
          number: 12,
          headRefOid: sha,
          url: 'https://github.com/o/r/pull/12',
          id: 'PR_node',
        }),
      );
    }
    if (args[0] === 'pr' && args[1] === 'diff') return ok(DIFF);
    if (args[0] === 'api' && args[1] === 'graphql') return ok(THREADS);
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
}

describe('splitPullRequestUrl', () => {
  it('PRのURLからリポジトリのURLと番号を取り出す', () => {
    expect(splitPullRequestUrl('github', 'https://github.com/o/r/pull/12')).toEqual({
      repoId: 'https://github.com/o/r',
      number: 12,
    });
    expect(splitPullRequestUrl('gitlab', 'https://gl.example/g/sub/p/-/merge_requests/3')).toEqual({
      repoId: 'https://gl.example/g/sub/p',
      number: 3,
    });
    expect(splitPullRequestUrl('github', 'http://github.com/o/r/pull/12')).toBeUndefined();
  });
});

describe('fetchReviewHead', () => {
  it('ブランチ名ではなくPR番号で引き、別番号の応答は拒否する', async () => {
    const cli = fakeCli(() =>
      ok(JSON.stringify({ number: 13, headRefOid: HEAD, url: 'https://github.com/o/r/pull/13' })),
    );
    const result = await fetchReviewHead(cli, 'github', '/w', 12);
    expect(cli.calls[0]).toBe('gh pr view 12 --json=number,headRefOid,url,id');
    expect(result.ok).toBe(false);
  });

  it('取得に失敗したら再取得を促す', async () => {
    const cli = fakeCli(() => ({ code: 1, stdout: '', stderr: 'HTTP 404' }));
    const result = await fetchReviewHead(cli, 'github', '/w', 12);
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.message).toContain('もう一度開いて');
  });
});

describe('fetchReviewDraftSnapshot', () => {
  it('GitHubの差分と行の指摘を、先端の版とともに返す', async () => {
    const cli = fakeCli(githubResponder([HEAD, HEAD]));
    const result = await fetchReviewDraftSnapshot(cli, 'github', '/w', 12);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot).toMatchObject({
      host: 'github',
      repoId: 'https://github.com/o/r',
      prNumber: 12,
      headSha: HEAD,
    });
    expect(result.snapshot.hunks.map((h) => h.id)).toEqual(['hunk:src/a.ts:0']);
    expect(result.snapshot.comments).toEqual([
      {
        id: 'comment:7',
        author: 'alice',
        body: '2行目を直す',
        path: 'src/a.ts',
        line: 2,
        url: 'https://github.com/o/r/pull/12#discussion_r7',
        resolved: false,
      },
    ]);
    expect(cli.calls).toContain('gh pr diff 12 --color=never');
  });

  it('取得中に先端が変わったら返さない', async () => {
    const cli = fakeCli(githubResponder([HEAD, NEXT]));
    const result = await fetchReviewDraftSnapshot(cli, 'github', '/w', 12);
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.message).toContain('取得中に');
  });

  it('GitLabは/diffsが無ければ/changesへ戻る', async () => {
    const cli = fakeCli((_command, args) => {
      const path = args[1] ?? '';
      if (path === 'projects/:id/merge_requests/3') {
        return ok(
          JSON.stringify({
            iid: 3,
            sha: HEAD,
            web_url: 'https://gl.example/g/p/-/merge_requests/3',
          }),
        );
      }
      if (path.includes('/diffs?')) return { code: 1, stdout: '', stderr: '404' };
      if (path.endsWith('/changes')) {
        return ok(
          JSON.stringify({
            changes: [{ new_path: 'x.ts', old_path: 'x.ts', diff: '@@ -1 +1 @@\n-a\n+b' }],
          }),
        );
      }
      if (path.includes('/discussions?')) return ok('[]');
      return { code: 1, stdout: '', stderr: 'unexpected' };
    });
    const result = await fetchReviewDraftSnapshot(cli, 'gitlab', '/w', 3);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.snapshot.repoId).toBe('https://gl.example/g/p');
      expect(result.snapshot.hunks.map((h) => h.id)).toEqual(['hunk:x.ts:0']);
    }
  });
});

const MR_HEAD = JSON.stringify({
  iid: 3,
  sha: HEAD,
  web_url: 'https://gl.example/g/p/-/merge_requests/3',
});

function threadsPage(
  ids: number[],
  next: string | undefined,
  hasMoreComments = false,
): CliCommandResult {
  return ok(
    JSON.stringify({
      data: {
        node: {
          reviewThreads: {
            pageInfo: { hasNextPage: next !== undefined, endCursor: next ?? null },
            nodes: ids.map((id) => ({
              isResolved: false,
              path: 'src/a.ts',
              line: 1,
              comments: {
                pageInfo: { hasNextPage: hasMoreComments },
                nodes: [
                  {
                    databaseId: id,
                    url: `https://github.com/o/r/pull/12#r${String(id)}`,
                    body: `指摘${String(id)}`,
                    author: { login: 'a' },
                  },
                ],
              },
            })),
          },
        },
      },
    }),
  );
}

function githubWith(
  override: (args: readonly string[]) => CliCommandResult | undefined,
): Responder {
  const base = githubResponder([HEAD]);
  return (command, args) => override(args) ?? base(command, args);
}

describe('取得の続きと失敗', () => {
  it('GitHubの指摘は続きのページもたどって全部取る', async () => {
    const cli = fakeCli(
      githubWith((args) => {
        if (args[1] !== 'graphql') return undefined;
        return args.includes('after=CUR1') ? threadsPage([2], undefined) : threadsPage([1], 'CUR1');
      }),
    );
    const result = await fetchReviewDraftSnapshot(cli, 'github', '/w', 12);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.snapshot.comments.map((c) => c.id)).toEqual(['comment:1', 'comment:2']);
    }
  });

  it('GitHubへの問い合わせ文は、項目名がくっつかず括弧も対応している（Issue #2748）', async () => {
    const queries: string[] = [];
    const cli = fakeCli(
      githubWith((args) => {
        if (args[1] === 'graphql') {
          queries.push(args.find((arg) => arg.startsWith('query='))?.slice('query='.length) ?? '');
        }
        return undefined;
      }),
    );
    await fetchReviewDraftSnapshot(cli, 'github', '/w', 12);
    expect(queries).toHaveLength(1);
    const query = queries[0] ?? '';
    // 応答から読む項目が1語ずつ並ぶこと。知らない語が混じれば、隣の項目とつながっている
    const known = [
      ...['query', 'id', 'ID', 'after', 'String', 'node', 'on', 'PullRequest', 'reviewThreads'],
      ...['first', 'pageInfo', 'hasNextPage', 'endCursor', 'nodes', 'isResolved', 'path', 'line'],
      ...['originalLine', 'comments', 'databaseId', 'url', 'body', 'author', 'login'],
    ];
    const words = new Set(query.match(/[A-Za-z_]\w*/g) ?? []);
    expect([...words].sort()).toEqual([...known].sort());
    expect(query.split('{').length).toBe(query.split('}').length);
    expect(query.split('(').length).toBe(query.split(')').length);
  });

  it('1スレッドのコメントが取りきれなければ、欠けた下書きを作らず失敗にする', async () => {
    const cli = fakeCli(
      githubWith((args) => (args[1] === 'graphql' ? threadsPage([1], undefined, true) : undefined)),
    );
    const result = await fetchReviewDraftSnapshot(cli, 'github', '/w', 12);
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.message).toContain('多すぎて');
  });

  it('ページが上限を超えて続けば失敗にする', async () => {
    let n = 0;
    const cli = fakeCli(
      githubWith((args) => {
        if (args[1] !== 'graphql') return undefined;
        n += 1;
        return threadsPage([n], `CUR${String(n)}`);
      }),
    );
    expect(await fetchReviewDraftSnapshot(cli, 'github', '/w', 12)).toMatchObject({ ok: false });
    expect(n).toBe(20);
  });

  it('差分の取得失敗・指摘の応答の不正は理由付きの失敗にする', async () => {
    const diffFails = fakeCli(
      githubWith((args) =>
        args[1] === 'diff'
          ? { code: 1, stdout: '', stderr: 'HTTP 406: diff too large' }
          : undefined,
      ),
    );
    const failed = await fetchReviewDraftSnapshot(diffFails, 'github', '/w', 12);
    expect(failed).toMatchObject({ ok: false });
    if (!failed.ok) expect(failed.message).toContain('diff too large');

    const badJson = fakeCli(
      githubWith((args) => (args[1] === 'graphql' ? ok('not json') : undefined)),
    );
    const broken = await fetchReviewDraftSnapshot(badJson, 'github', '/w', 12);
    expect(broken).toMatchObject({ ok: false });
    if (!broken.ok) expect(broken.message).toContain('応答を読めませんでした');
  });

  it('GitLabは満杯のページの次も取り、/changesの切り詰めは失敗にする', async () => {
    const entry = (i: number) => ({
      new_path: `f${String(i)}.ts`,
      old_path: `f${String(i)}.ts`,
      diff: '@@ -1 +1 @@\n-a\n+b',
    });
    const paged = fakeCli((_command, args) => {
      const path = args[1] ?? '';
      if (path === 'projects/:id/merge_requests/3') return ok(MR_HEAD);
      if (path.includes('/diffs?') && path.endsWith('page=1')) {
        return ok(JSON.stringify(Array.from({ length: 100 }, (_, i) => entry(i))));
      }
      if (path.includes('/diffs?') && path.endsWith('page=2'))
        return ok(JSON.stringify([entry(100)]));
      if (path.includes('/diffs?') && path.endsWith('page=3')) return ok('[]');
      if (path.includes('/discussions?')) return ok('[]');
      return { code: 1, stdout: '', stderr: 'unexpected' };
    });
    const result = await fetchReviewDraftSnapshot(paged, 'gitlab', '/w', 3);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.snapshot.hunks).toHaveLength(101);

    const overflow = fakeCli((_command, args) => {
      const path = args[1] ?? '';
      if (path === 'projects/:id/merge_requests/3') return ok(MR_HEAD);
      if (path.includes('/diffs?')) return { code: 1, stdout: '', stderr: '404' };
      if (path.endsWith('/changes')) return ok(JSON.stringify({ overflow: true, changes: [] }));
      return ok('[]');
    });
    expect(await fetchReviewDraftSnapshot(overflow, 'gitlab', '/w', 3)).toMatchObject({
      ok: false,
    });
  });

  it('GitLabの指摘も続きのページをたどり、上限を超えて続けば失敗にする', async () => {
    const note = (id: number) => ({
      notes: [{ id, body: `指摘${String(id)}`, position: { new_path: 'a.ts', new_line: 1 } }],
    });
    const twoPages = fakeCli((_command, args) => {
      const path = args[1] ?? '';
      if (path === 'projects/:id/merge_requests/3') return ok(MR_HEAD);
      if (path.includes('/discussions?') && path.endsWith('page=1')) {
        return ok(JSON.stringify([note(1)]));
      }
      if (path.includes('/discussions?') && path.endsWith('page=2')) {
        return ok(JSON.stringify([note(2)]));
      }
      return ok('[]');
    });
    const result = await fetchReviewDraftSnapshot(twoPages, 'gitlab', '/w', 3);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.snapshot.comments.map((c) => c.id)).toEqual(['comment:1', 'comment:2']);
    }

    let discussionCalls = 0;
    const endless = fakeCli((_command, args) => {
      const path = args[1] ?? '';
      if (path === 'projects/:id/merge_requests/3') return ok(MR_HEAD);
      if (path.includes('/discussions?')) {
        discussionCalls += 1;
        return ok(JSON.stringify([note(discussionCalls)]));
      }
      return ok('[]');
    });
    const failed = await fetchReviewDraftSnapshot(endless, 'gitlab', '/w', 3);
    expect(failed).toMatchObject({ ok: false });
    if (!failed.ok) expect(failed.message).toContain('多すぎて');
    expect(discussionCalls).toBe(20);
  });

  it('GitLabで/diffsも/changesも失敗したら最初の理由を出す', async () => {
    const cli = fakeCli((_command, args) => {
      const path = args[1] ?? '';
      if (path === 'projects/:id/merge_requests/3') return ok(MR_HEAD);
      if (path.includes('/diffs?')) return { code: 1, stdout: '', stderr: '401 Unauthorized' };
      return { code: 1, stdout: '', stderr: '404 Not Found' };
    });
    const result = await fetchReviewDraftSnapshot(cli, 'gitlab', '/w', 3);
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.message).toContain('401 Unauthorized');
  });

  it('GitLabの指摘の取得に失敗したら理由付きの失敗にする', async () => {
    const cli = fakeCli((_command, args) => {
      const path = args[1] ?? '';
      if (path === 'projects/:id/merge_requests/3') return ok(MR_HEAD);
      if (path.includes('/diffs?')) return ok('[]');
      return { code: 1, stdout: '', stderr: '500 Internal' };
    });
    const result = await fetchReviewDraftSnapshot(cli, 'gitlab', '/w', 3);
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.message).toContain('500 Internal');
  });
});

describe('GitLabの応答の解釈', () => {
  it('positionを持つnoteだけを指摘にし、system noteは除く', () => {
    const comments = parseGitlabDiscussionComments(
      JSON.stringify([
        {
          notes: [
            {
              id: 5,
              body: '直して',
              author: { username: 'bob' },
              position: { new_path: 'x.ts', new_line: 4 },
              resolved: true,
            },
            {
              id: 6,
              body: 'changed the description',
              system: true,
              position: { new_path: 'x.ts' },
            },
          ],
        },
        { notes: [{ id: 8, body: '全体へのコメント', author: { username: 'c' } }] },
      ]),
      'https://gl.example/g/p/-/merge_requests/3',
    );
    expect(comments).toEqual([
      {
        id: 'comment:5',
        author: 'bob',
        body: '直して',
        path: 'x.ts',
        line: 4,
        url: 'https://gl.example/g/p/-/merge_requests/3#note_5',
        resolved: true,
      },
    ]);
  });

  it('削除されたファイルは元のパスで扱う', () => {
    const hunks = parseGitlabDiffs(
      JSON.stringify([
        { old_path: 'gone.ts', new_path: 'gone.ts', deleted_file: true, diff: '@@ -1 +0,0 @@\n-a' },
      ]),
    );
    expect(hunks?.map((h) => h.path)).toEqual(['gone.ts']);
    expect(parseGitlabDiffs('not json')).toBeUndefined();
  });
});
