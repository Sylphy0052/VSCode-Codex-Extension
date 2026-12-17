import { describe, expect, it, vi } from 'vitest';
import type { CliCommandResult } from '../../src/orchestrator/forge';
import {
  createForgeReader,
  describeCliFailure,
  FORGE_BUSY,
  FORGE_CACHE_TTL_MS,
  FORGE_LIST_LIMIT,
  FORGE_MAX_IN_FLIGHT,
  FORGE_MAX_STARTS_PER_MINUTE,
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

  it('項目があるのに1件も読めなければundefined（出力の形の変化を空の一覧と取り違えない）', () => {
    expect(parseForgeItems(JSON.stringify([{ id: 1, name: 'x' }]), 'github')).toBeUndefined();
    expect(parseForgeItems('[]', 'github')).toEqual([]);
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
  it('GitHubはgh issue list・gh pr listを全状態・更新の新しい順・20件で呼ぶ', async () => {
    const { deps: d, calls } = deps('git@github.com:o/r.git', () => ok('[]'));
    const listing = await listForge(d, '/w/r');
    expect(listing).toEqual({ folder: '/w/r', host: 'github', issues: [], pulls: [] });
    expect(calls.map((call) => [call.command, ...call.args.slice(0, 8)])).toEqual([
      ['gh', 'issue', 'list', '--state', 'all', '--search', 'sort:updated-desc', '--limit', '20'],
      ['gh', 'pr', 'list', '--state', 'all', '--search', 'sort:updated-desc', '--limit', '20'],
    ]);
    expect(calls.every((call) => call.cwd === '/w/r')).toBe(true);
  });

  it('GitLabはglab issue list・glab mr listを--all・更新の新しい順・JSON出力で呼ぶ', async () => {
    const { deps: d, calls } = deps('https://gitlab.com/o/r.git', () => ok('[]'));
    const listing = await listForge(d, '/w/r');
    expect(typeof listing === 'object' && listing.host).toBe('gitlab');
    expect(calls.map((call) => [call.command, ...call.args])).toEqual([
      [
        'glab',
        'issue',
        'list',
        '--all',
        '--order',
        'updated_at',
        '--sort',
        'desc',
        '--per-page',
        '20',
        '--output',
        'json',
      ],
      [
        'glab',
        'mr',
        'list',
        '--all',
        '--order',
        'updated_at',
        '--sort',
        'desc',
        '--per-page',
        '20',
        '--output',
        'json',
      ],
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

  it('CLIがJSONでない出力で成功したら、その一覧だけ理由を出す', async () => {
    const { deps: d } = deps('git@github.com:o/r.git', (_command, args) =>
      args[0] === 'pr' ? ok('<html>') : ok('[]'),
    );
    expect(await listForge(d, '/w/r')).toMatchObject({
      issues: [],
      pullsError: 'ghの出力を読めませんでした',
    });
  });

  it('gitやCLIの起動が例外で失敗しても、rejectせず理由の文を返す', async () => {
    const throwingGit = {
      git: { run: () => Promise.reject(new Error('spawn git EACCES')) },
      cli: { run: () => Promise.resolve(ok('[]')) },
    };
    expect(await listForge(throwingGit, '/w/r')).toBe(
      'Issue・PR/MRの取り寄せ中にエラーが起きました',
    );
    const { deps: d } = deps('git@github.com:o/r.git', () => {
      throw new Error('boom');
    });
    expect(await listForge(d, '/w/r')).toBe('Issue・PR/MRの取り寄せ中にエラーが起きました');
    expect(await readIssueBody(d, '/w/r', 1)).toBe('Issue・PR/MRの取り寄せ中にエラーが起きました');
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

  it('取れなければ、CLIが無い・認証・その他を分けた理由の文にする', async () => {
    const missing = deps('git@github.com:o/r.git', () => fail('spawn gh ENOENT'));
    expect(await readIssueBody(missing.deps, '/w/r', 3)).toBe(
      '#3の本文: ghが見つかりません。インストールしてから開き直してください',
    );
    const auth = deps('https://gitlab.com/o/r.git', () => fail('401 Unauthorized'));
    expect(await readIssueBody(auth.deps, '/w/r', 3)).toContain('#3の本文: glabの認証が必要です');
    const notFound = deps('git@github.com:o/r.git', () => fail('HTTP 404'));
    expect(await readIssueBody(notFound.deps, '/w/r', 3)).toBe(
      '#3の本文: ghでの取得に失敗しました',
    );
    const broken = deps('git@github.com:o/r.git', () => ok('not json'));
    expect(await readIssueBody(broken.deps, '/w/r', 3)).toBe(
      '#3の本文: ghの出力を読めませんでした',
    );
  });

  it('GitLabは説明が空(null)のIssueを空の本文として返す', async () => {
    const { deps: d, calls } = deps('https://gitlab.com/o/r.git', () =>
      ok(JSON.stringify({ description: null })),
    );
    expect(await readIssueBody(d, '/w/r', 5)).toEqual({ body: '' });
    expect(calls[0]?.args).toEqual(['api', 'projects/:id/issues/5']);
  });

  it('本文の制御文字と双方向制御文字を落とし、改行とタブは残す', async () => {
    const { deps: d } = deps('git@github.com:o/r.git', () =>
      ok(JSON.stringify({ body: 'a\tb\nc\u202Ed\u0007e' })),
    );
    const read = await readIssueBody(d, '/w/r', 1);
    expect(typeof read === 'object' && read.body).toBe('a\tb\ncd e');
  });
});

describe('createForgeReader（Issue #2519のレビュー）', () => {
  it('同じ要求は実行中に合流し、終わってから一定時間は結果を使い回す', async () => {
    let time = 1_000;
    const { deps: d, calls } = deps('git@github.com:o/r.git', (_command, args) =>
      args[0] === 'issue' && args[1] === 'view' ? ok(JSON.stringify({ body: 'b' })) : ok('[]'),
    );
    const reader = createForgeReader(d, () => time);
    const [a, b] = await Promise.all([reader.listForge('/w/r'), reader.listForge('/w/r')]);
    expect(a).toBe(b);
    // 一覧1回でIssueとPRの2回だけ
    expect(calls).toHaveLength(2);
    time += FORGE_CACHE_TTL_MS - 1;
    await reader.listForge('/w/r');
    expect(calls).toHaveLength(2);
    time += 1;
    await reader.listForge('/w/r');
    expect(calls).toHaveLength(4);
    // 別のフォルダー・別の番号は別の要求
    await reader.listForge('/w/other');
    expect(calls).toHaveLength(6);
    await reader.readIssueBody('/w/r', 1);
    await reader.readIssueBody('/w/r', 1);
    await reader.readIssueBody('/w/r', 2);
    expect(calls).toHaveLength(8);
  });

  it('番号を変えながらの連打は、同時実行数の上限で止めて理由の文を返す', async () => {
    const release: Array<() => void> = [];
    const calls: string[] = [];
    const d = {
      git: { run: () => Promise.resolve(ok('git@github.com:o/r.git')) },
      cli: {
        run: (_command: string, args: readonly string[]) => {
          calls.push(args[2] ?? '');
          return new Promise<CliCommandResult>((resolve) =>
            release.push(() => resolve(ok(JSON.stringify({ body: 'b' })))),
          );
        },
      },
    };
    const reader = createForgeReader(d, () => 0);
    const running = Array.from({ length: FORGE_MAX_IN_FLIGHT }, (_, i) =>
      reader.readIssueBody('/w/r', i + 1),
    );
    expect(await reader.readIssueBody('/w/r', 99)).toBe(FORGE_BUSY);
    await vi.waitFor(() => expect(release).toHaveLength(FORGE_MAX_IN_FLIGHT));
    for (const done of release) done();
    await Promise.all(running);
    expect(calls).not.toContain('99');
    // 終われば次を受ける
    const next = reader.readIssueBody('/w/r', 99);
    await vi.waitFor(() => expect(release).toHaveLength(FORGE_MAX_IN_FLIGHT + 1));
    release.at(-1)?.();
    expect(await next).toEqual({ body: 'b' });
  });

  it('1分あたりの開始数の上限を超えたら理由の文を返し、1分たてば受ける', async () => {
    let time = 0;
    const { deps: d, calls } = deps('git@github.com:o/r.git', () =>
      ok(JSON.stringify({ body: 'b' })),
    );
    const reader = createForgeReader(d, () => time);
    for (let i = 1; i <= FORGE_MAX_STARTS_PER_MINUTE; i += 1) {
      expect(await reader.readIssueBody('/w/r', i)).toEqual({ body: 'b' });
    }
    expect(await reader.readIssueBody('/w/r', 1_000)).toBe(FORGE_BUSY);
    expect(calls).toHaveLength(FORGE_MAX_STARTS_PER_MINUTE);
    time += 60_000;
    expect(await reader.readIssueBody('/w/r', 1_000)).toEqual({ body: 'b' });
  });

  it('失敗の理由の文は使い回さず、次の要求で取り直す', async () => {
    let failing = true;
    const { deps: d, calls } = deps('git@github.com:o/r.git', () =>
      failing ? fail('HTTP 401') : ok(JSON.stringify({ body: 'b' })),
    );
    const reader = createForgeReader(d, () => 0);
    expect(await reader.readIssueBody('/w/r', 1)).toContain('認証が必要');
    failing = false;
    expect(await reader.readIssueBody('/w/r', 1)).toEqual({ body: 'b' });
    expect(calls).toHaveLength(2);
  });
});
