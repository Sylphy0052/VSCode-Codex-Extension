import { describe, expect, it } from 'vitest';
import {
  findAllowed,
  isWorkBranch,
  readAllowed,
  repositoryAt,
  repositoryOf,
  whyNotAllowed,
  type Allowed,
} from '../../src/core/publish/allowed';

const APP: Allowed = {
  ...{ repository: 'github.com/me/app', allow: ['push', 'create', 'merge'] },
  ...{ mergeInto: ['main'], pushTo: ['preview'] },
};

describe('リポジトリの名前', () => {
  it.each([
    'github.com/me/app',
    'GitHub.com/Me/App',
    'https://github.com/me/app',
    'https://github.com/me/app.git',
    'https://github.com/me/app/',
    'https://someone@github.com:443/me/app.git',
    'git@github.com:me/app.git',
    'github.com:me/app.git',
    'ssh://git@github.com/me/app.git',
    'ssh://git@github.com:22/me/app',
  ])('書き方が違っても、同じ名前にそろえる: %s', (url) => {
    expect(repositoryOf(url)).toBe('github.com/me/app');
  });

  it('深い階層と、ふだんと違うポートは、名前に残す', () => {
    expect(repositoryOf('git@lab.example:team/sub/app.git')).toBe('lab.example/team/sub/app');
    expect(repositoryOf('ssh://git@lab.example:2222/me/app')).toBe('lab.example:2222/me/app');
    expect(repositoryOf('https://lab.example:22/me/app')).toBe('lab.example:22/me/app');
  });

  it.each([
    ...['', 'app', 'me/app', '/srv/me/app', '../me/app', 'file:///srv/me/app', 'C:/me/app'],
    ...['http://github.com/me/app', 'git://github.com/me/app', 'ext::sh -c me/app'],
    ...['https://github.com/me/../you/app', 'https://github.com/me/app?x=1', 'github.com/app'],
    ...['https://github.com@evil.example:x/me/app', 'git@lab.example:2222/me/app'],
    ...['https://github.com/me/app name', 'git@github.com:/me/app'],
  ])('どこへ届くかを言えない形は、名前にしない: %s', (url) => {
    expect(repositoryOf(url)).toBeUndefined();
  });

  it('紛れた利用者の名前で、別のホストを許したホストに見せられない', () => {
    expect(repositoryOf('https://github.com@evil.example/me/app')).toBe('evil.example/me/app');
    // gitは、`#`と`?`の前までをホストと読む
    for (const mark of ['#', '?', '\\']) {
      const url = `https://evil.example${mark}@github.com/me/app`;
      expect(repositoryOf(url)).toBeUndefined();
    }
    // sshでは、`%`を戻してからホストを切り出す
    expect(repositoryOf('ssh://a%40evil.example%2F@github.com/me/app')).toBeUndefined();
  });

  it('gitの送り先としては、手元のフォルダーになる形を受けない', () => {
    expect(repositoryOf('github.com/me/app')).toBe('github.com/me/app');
    expect(repositoryAt('github.com/me/app')).toBeUndefined();
    expect(repositoryAt('git@github.com:me/app.git')).toBe('github.com/me/app');
  });
});

describe('設定の読み取り', () => {
  const PUSHING = { repository: 'https://github.com/me/app.git', allow: ['push'] };

  it('名前をそろえて読み、書いていない分は空にする', () => {
    expect(readAllowed([PUSHING])).toEqual({
      allowed: [{ repository: 'github.com/me/app', allow: ['push'], mergeInto: [], pushTo: [] }],
      problems: [],
    });
    expect(readAllowed(undefined)).toEqual({ allowed: [], problems: [] });
  });

  it.each([
    ['形が違う', 'github.com/me/app', '項目の形'],
    ['知らない名前がある', { ...PUSHING, mergeinto: ['main'] }, 'mergeinto'],
    ['ホストが無い', { ...PUSHING, repository: 'me/app' }, '`repository`'],
    ['リポジトリが無い', { allow: ['push'] }, '`repository`'],
    ['操作が空', { ...PUSHING, allow: [] }, '`allow`'],
    ['操作が無い', { repository: 'github.com/me/app' }, '`allow`'],
    ['知らない操作がある', { ...PUSHING, allow: ['push', 'delete'] }, '`allow`'],
    ['操作が並びではない', { ...PUSHING, allow: 'push' }, '`allow`'],
    ['マージ先が無い', { ...PUSHING, allow: ['merge'] }, '`mergeInto`'],
    ['作る先が無い', { ...PUSHING, allow: ['create'] }, '`mergeInto`'],
    ['ブランチの名前に`*`がある', { ...PUSHING, pushTo: ['release/*'] }, '`pushTo`'],
    ['ブランチの名前が文字ではない', { ...PUSHING, mergeInto: [1] }, '`mergeInto`'],
  ])('%sなら、その項目では何も許さず、番号を付けて知らせる', (_, value, word) => {
    const { allowed, problems } = readAllowed([PUSHING, value]);
    expect(allowed).toHaveLength(1);
    expect(problems).toEqual([expect.stringMatching(/^2番目の項目/)]);
    expect(problems[0]).toContain(word);
  });

  it('並べた形でなければ、何も許さずに知らせる', () => {
    expect(readAllowed(PUSHING)).toMatchObject({ allowed: [], problems: [expect.any(String)] });
  });
});

describe('範囲に入るか', () => {
  it('ホストを省いた名前は、持ち主から後ろの全部が同じときだけ合う', () => {
    const deep = { ...APP, repository: 'lab.example/team/me/app' };
    expect(findAllowed([APP], 'push', 'Me/App')).toBe(APP.repository);
    expect(findAllowed([APP], 'push', 'app')).toBeUndefined();
    expect(findAllowed([deep], 'push', 'me/app')).toBeUndefined();
    expect(findAllowed([deep], 'push', 'team/me/app')).toBe(deep.repository);
    expect(findAllowed([APP], 'push', 'evil.example/me/app')).toBeUndefined();
    expect(findAllowed([{ ...APP, allow: ['push'] }], 'merge', 'me/app')).toBeUndefined();
  });

  it.each([
    ['push', 'feat/x', true],
    ['push', 'preview', true],
    ['push', 'main', false],
    ['create', 'main', true],
    ['merge', 'main', true],
    ['merge', 'preview', false],
    ['merge', 'feat/x', false],
  ] as const)('%sで%sへは、許すか: %s', (deed, branch, isIn) => {
    const why = whyNotAllowed([APP], { deed, repository: APP.repository, branches: [branch] });
    expect(why === undefined).toBe(isIn);
  });

  it('1つでも外のブランチがあれば外。操作ごとに、許した項目だけを見る', () => {
    const facts = {
      deed: 'push',
      repository: APP.repository,
      branches: ['feat/x', 'dev'],
    } as const;
    expect(whyNotAllowed([APP], facts)).toContain('dev');
    const split: Allowed[] = [
      { ...APP, allow: ['push'], pushTo: [] },
      { ...APP, allow: ['merge'], pushTo: ['dev'] },
    ];
    expect(whyNotAllowed(split, facts)).toContain('dev');
    expect(whyNotAllowed([], facts)).toContain('許していない');
  });

  it.each(['feat/x', 'fix/1/a', 'worktree-a', 'research/a'])('作業ブランチ: %s', (name) => {
    expect(isWorkBranch(name)).toBe(true);
  });
  it.each(['main', 'feat', 'feat/', 'release/1', 'my/feat/x', 'worktree-', 'hotfix/1'])(
    '作業ブランチではない: %s',
    (name) => {
      expect(isWorkBranch(name)).toBe(false);
    },
  );
});
