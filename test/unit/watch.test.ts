import { describe, expect, it } from 'vitest';
import { describeWatch, readWatch, watchesIn, withoutWatches } from '../../src/core/handoff/watch';

const run = { kind: 'run', target: '123' };

describe('外のジョブの見張りを見分ける', () => {
  it.each([
    ['gh run watch 123', run],
    ['gh run watch 123 --exit-status --interval 30 --compact', run],
    ['gh run watch --interval=30 123 -R octo/demo', { ...run, repo: 'octo/demo' }],
    ['gh run watch 123 --repo=octo/demo.js', { ...run, repo: 'octo/demo.js' }],
    ['timeout 900 gh run watch 123 --exit-status > /dev/null 2>&1', run],
    ['sleep 5; gh run watch 123', run],
    ['gh run watch 123 >/dev/null 2>&1; echo "終了コード $?"', run],
    [
      `gh run watch 123; gh run view 123 --json conclusion,jobs --jq '.conclusion, (.jobs[]|"\\(.name) \\(.conclusion)")'`,
      run,
    ],
    ['gh pr checks 45 --watch --interval 30', { kind: 'checks', target: '45' }],
    ['gh pr checks 45 --watch --required', { kind: 'checks', target: '45', isRequired: true }],
    ['gh run watch 123; gh run list --workflow CI; gh pr checks 45', run],
    ['gh pr checks 45 --watch --fail-fast | tail -3', { kind: 'checks', target: '45' }],
    [
      'gh pr checks https://github.com/octo/demo/pull/45 --watch',
      { kind: 'checks', target: 'https://github.com/octo/demo/pull/45' },
    ],
  ])('%s', (command, watch) => {
    expect(readWatch(command)).toEqual(watch);
  });

  it.each([
    // 後ろか前に、止めると失う処理がある
    'gh run watch 123 && gh pr merge 45 --merge',
    'gh run watch 123; npm test',
    'npm run build && gh run watch 123',
    'gh run watch 123 > ci.txt',
    'gh run watch 123 | tee ci.txt',
    'gh run watch 123; gh run rerun 123',
    'gh run watch 123; echo "$(npm test)"',
    'gh run watch 123; gh run view 123 --jq "$(npm test)"',
    'gh run watch 123; gh run view 123 > ci.txt',
    'while ! gh run watch 123; do gh run rerun 123; done',
    // 何を見張るかが決まらない
    'gh run watch',
    'gh run watch "$id"',
    'gh run watch $(gh run list --limit 1 --json databaseId)',
    'gh run watch 123; gh run watch 456',
    'gh run watch 123 456',
    'gh run watch 123; gh pr checks --watch',
    'gh run watch 123; gh pr checks my-branch --watch=true',
    'gh run watch 123; gh pr checks $target',
    'gh run watch {123,456}',
    'gh pr checks --watch',
    'gh pr checks my-branch --watch',
    'gh run watch 123 -R "$repo"',
    'gh run watch 123 -R "a b/c`d`"',
    'gh run watch 123 -R -x/demo',
    'gh run watch 123 -R ../demo',
    'gh run watch 123 -R octo/..',
    // 別のホストと、GitHubには無い長さの名前
    'gh run watch 123 -R ghe.example.com/octo/demo',
    'gh pr checks https://github.com.example.com/octo/demo/pull/45 --watch',
    `gh run watch 123 -R ${'a'.repeat(40)}/demo`,
    `gh run watch 123 -R octo/${'a'.repeat(101)}`,
    // 読めない
    `gh run watch 123${' '.repeat(4_000)}`,
    'gh run watch 123 --unknown',
    'gh run watch 123 --interval x',
    'gh pr checks --watch --fail-fast=1',
    'gh pr checks --watch --required=1',
    'gh pr checks 45 --watch --required=false',
    'gh run watch 123 "',
    // 見張りではない
    'gh pr checks 45',
    'gh run view 123',
    'echo gh run watch 123',
    'bash -c "gh run watch 123"',
    'ssh host gh run watch 123',
    'npm test',
    '',
  ])('見張りとみなさない: %s', (command) => {
    expect(readWatch(command)).toBeUndefined();
  });
});

describe('残っている作業', () => {
  const task = (id: string, command?: string) => ({
    ...{ id, kind: 'local_bash', name: id },
    ...(command === undefined ? {} : { command }),
  });
  const watching = task('a', 'gh run watch 123');

  it('全部が見張りのときだけ、同じ物を1つにまとめて返す', () => {
    expect(watchesIn(0, [])).toEqual([]);
    expect(watchesIn(1, [watching])).toEqual([run]);
    expect(watchesIn(2, [watching, task('b', 'gh run watch 123 --exit-status')])).toEqual([run]);
    expect(watchesIn(2, [watching, task('b', 'npm test')])).toBeUndefined();
    // 文の分からない作業と、数だけが分かる作業
    expect(watchesIn(2, [watching, task('b')])).toBeUndefined();
    expect(watchesIn(2, [watching])).toBeUndefined();
    expect(watchesIn(1, [])).toBeUndefined();
  });

  it('番号だけのPRの見張りが2つあれば、同じPRか分からないので待つ', () => {
    const [one, two] = [task('a', 'gh pr checks 45 --watch'), task('b', 'gh pr checks 45 --watch')];
    expect(watchesIn(1, [one])).toHaveLength(1);
    expect(watchesIn(2, [one, two])).toBeUndefined();
    const placed = (id: string) => task(id, 'gh pr checks 45 --watch -R octo/demo');
    expect(watchesIn(2, [placed('a'), placed('b')])).toHaveLength(1);
  });

  it('待つ必要のある作業だけを残す', () => {
    const others = [task('b', 'npm test'), task('c')];
    expect(withoutWatches([watching, ...others])).toEqual(others);
  });
});

describe('引き継ぎ先への頼み', () => {
  it('状態の見方と見張り方を、書いてあったリポジトリと一緒に渡す', () => {
    const text = describeWatch({ kind: 'run', target: '123', repo: 'octo/demo' });
    expect(text).toContain('`gh run view 123 -R octo/demo --json');
    expect(text).toContain('`gh run watch 123 -R octo/demo --exit-status`');
    expect(text).not.toContain('リポジトリの指定は無かった');
  });

  it('必須のチェックだけを見ていたなら、状態も見張りも必須だけにする', () => {
    const text = describeWatch({ kind: 'checks', target: '45', isRequired: true });
    expect(text).toContain('`gh pr checks 45 --required`');
    expect(text).toContain('`gh pr checks 45 --required --watch`');
  });

  it('リポジトリが分からないときだけ、確かめるよう頼む', () => {
    expect(describeWatch({ kind: 'checks', target: '45' })).toContain('リポジトリの指定は無かった');
    const target = 'https://github.com/octo/demo/pull/45';
    expect(describeWatch({ kind: 'checks', target })).not.toContain('リポジトリの指定は無かった');
  });
});
