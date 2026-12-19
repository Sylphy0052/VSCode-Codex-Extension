import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nodeGitCommandRunner, type GitCommandRunner } from '../../src/orchestrator/worktree';
import { SAFE_GIT_CONFIG_ARGS, withSafeGitConfig } from '../../src/util/safeGit';
import { captureSourceIdentity } from '../../src/verification/sourceIdentity';
import { resolveHandoffGitFacts } from '../../src/view/handoffAcceptance';

describe('withSafeGitConfig', () => {
  it('全呼び出しの先頭へcore.fsmonitor=falseとcore.hooksPathの上書きを付ける', async () => {
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    const git: GitCommandRunner = { run };
    await withSafeGitConfig(git).run(['add', '--', 'a'], '/r', { timeoutMs: 5 });
    expect(run).toHaveBeenCalledWith([...SAFE_GIT_CONFIG_ARGS, 'add', '--', 'a'], '/r', {
      timeoutMs: 5,
    });
    expect(SAFE_GIT_CONFIG_ARGS.slice(0, 2)).toEqual(['-c', 'core.fsmonitor=false']);
    expect(SAFE_GIT_CONFIG_ARGS).toContain('core.hooksPath=/dev/null');
  });

  it.each(['config', 'ls-files', 'rev-parse'])(
    '設定の確認のうち%sが時間切れなどで失敗したら、状態を読むgitを動かさない',
    async (failing) => {
      const calls: string[] = [];
      const git: GitCommandRunner = {
        run: (args) => {
          const subcommand = args[SAFE_GIT_CONFIG_ARGS.length]!;
          calls.push(subcommand);
          // 時間切れや起動の失敗も、runnerは終了コード1にする
          if (subcommand === failing) {
            return Promise.resolve({ code: 1, stdout: '', stderr: '失敗の理由' });
          }
          const stdout = subcommand === 'ls-files' ? '160000 0 0\tm\0' : '';
          return Promise.resolve({ code: 0, stdout, stderr: '' });
        },
      };
      const result = await withSafeGitConfig(git).run(['status'], '/r');
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('失敗の理由');
      expect(calls).toContain(failing);
      expect(calls).not.toContain('status');
    },
  );

  it('サブコマンドを見分けられない引数では、gitを動かさない', async () => {
    const run = vi.fn();
    const result = await withSafeGitConfig({ run }).run(['--no-pager', 'status'], '/r');
    expect(result.code).not.toBe(0);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('実物のgitでの読み取り', () => {
  let base: string;
  let repo: string;
  const safe = withSafeGitConfig(nodeGitCommandRunner);

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' });
  const marker = (name: string): string => path.join(base, 'marks', name);
  /** 動いたら印を残す変換。 */
  const marking = (name: string): string => `touch '${marker(name)}'; cat`;
  const marked = (name: string): boolean => existsSync(marker(name));

  function createRepo(dir: string, attributes: string): void {
    mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(dir, '.gitattributes'), attributes);
    writeFileSync(path.join(dir, 'a.txt'), 'before\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');
  }

  beforeEach(() => {
    base = realpathSync(mkdtempSync(path.join(tmpdir(), 'safe-git-')));
    mkdirSync(path.join(base, 'marks'));
    const home = path.join(base, 'home');
    mkdirSync(home);
    writeFileSync(
      path.join(home, '.gitconfig'),
      '[user]\n\tname = t\n\temail = t@example.invalid\n',
    );
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(home, 'xdg'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    repo = path.join(base, 'repo');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  const reads: [string, string[]][] = [
    ['status', ['status', '--porcelain', '--ignore-submodules=none']],
    ['diff', ['diff', '--numstat', 'HEAD', '--']],
    ['-cの付いたdiff', ['-c', 'submodule.recurse=false', 'diff', 'HEAD', '--']],
  ];

  it.each(reads)('%sは、repoの設定の変換を動かさず、変更は読める', async (_name, args) => {
    // `-c`では指定できない、`=`を含む名前も使う
    createRepo(repo, '*.txt filter=x=y\n*.bin filter=p\n');
    writeFileSync(path.join(repo, 'b.bin'), 'before\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'bin');
    git(repo, 'config', 'filter.x=y.clean', marking('clean'));
    git(repo, 'config', 'filter.x=y.required', 'true');
    git(repo, 'config', 'filter.p.process', marking('process'));
    git(repo, 'config', 'filter.p.required', 'true');
    writeFileSync(path.join(repo, 'a.txt'), 'change\n');
    writeFileSync(path.join(repo, 'b.bin'), 'change\n');

    const result = await safe.run(args, repo);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('a.txt');
    expect(result.stdout).toContain('b.bin');
    expect(marked('clean')).toBe(false);
    expect(marked('process')).toBe(false);
    // 対策を通さなければ動く設定になっていること
    await nodeGitCommandRunner.run(args, repo);
    expect(marked('clean')).toBe(true);
  });

  it('worktreeごとの設定と、設定から読み込んだ別ファイルの変換も動かさない', async () => {
    createRepo(repo, 'a.txt filter=w\nb.txt filter=i\n');
    writeFileSync(path.join(repo, 'b.txt'), 'before\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'b');
    git(repo, 'config', 'extensions.worktreeConfig', 'true');
    git(repo, 'config', '--worktree', 'filter.w.clean', marking('worktree'));
    const included = path.join(repo, '.git', 'extra');
    git(repo, 'config', '--file', included, 'filter.i.clean', marking('included'));
    git(repo, 'config', 'include.path', included);
    writeFileSync(path.join(repo, 'a.txt'), 'change\n');
    writeFileSync(path.join(repo, 'b.txt'), 'change\n');

    expect((await safe.run(['status', '--porcelain'], repo)).code).toBe(0);
    expect(marked('worktree')).toBe(false);
    expect(marked('included')).toBe(false);
    await nodeGitCommandRunner.run(['status'], repo);
    expect(marked('worktree')).toBe(true);
    expect(marked('included')).toBe(true);
  });

  it.each(reads)('%sは、入れ子のサブモジュールの設定の変換も動かさない', async (_name, args) => {
    const inner = path.join(base, 'inner');
    const outer = path.join(base, 'outer');
    createRepo(inner, '*.txt filter=inner\n');
    createRepo(outer, '*.txt filter=outer\n');
    git(outer, 'submodule', '--quiet', 'add', inner, 'n');
    git(outer, 'commit', '-q', '-m', 'n');
    createRepo(repo, '');
    git(repo, 'submodule', '--quiet', 'add', outer, '日本 語');
    git(repo, 'commit', '-q', '-m', 'm');
    const sub = path.join(repo, '日本 語');
    git(sub, 'submodule', '--quiet', 'update', '--init');
    git(sub, 'config', 'filter.outer.clean', marking('outer'));
    git(path.join(sub, 'n'), 'config', 'filter.inner.clean', marking('inner'));
    writeFileSync(path.join(sub, 'a.txt'), 'change\n');
    writeFileSync(path.join(sub, 'n', 'a.txt'), 'change\n');

    // repoの下のフォルダーから読んでも、全体のサブモジュールを確かめる
    mkdirSync(path.join(repo, 'dir'));
    const result = await safe.run(args, path.join(repo, 'dir'), {
      env: { GIT_LITERAL_PATHSPECS: '1' },
    });

    expect(result.code).toBe(0);
    expect(result.stdout).not.toBe('');
    expect(marked('outer')).toBe(false);
    expect(marked('inner')).toBe(false);
    await nodeGitCommandRunner.run(args, repo);
    expect(marked('outer')).toBe(true);
    expect(marked('inner')).toBe(true);
  });

  it('利用者の全体設定の変換は使い、repoの設定が差し替えても全体設定の値へ戻す', async () => {
    createRepo(repo, '*.txt filter=lfs\n');
    git(
      repo,
      'config',
      '--global',
      'filter.lfs.clean',
      `touch '${marker('global')}'; cat >/dev/null; echo before`,
    );
    git(repo, 'config', '--global', 'filter.lfs.required', 'true');
    writeFileSync(path.join(repo, 'a.txt'), 'change\n');
    // 全体設定の変換を通すと、コミット済みの内容と同じになる
    expect((await safe.run(['diff', 'HEAD'], repo)).stdout).not.toMatch(/change/iu);
    expect(marked('global')).toBe(true);

    git(repo, 'config', 'filter.lfs.clean', marking('local'));
    writeFileSync(path.join(repo, 'a.txt'), 'CHANGE\n');
    const result = await safe.run(['diff', 'HEAD'], repo);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toMatch(/change/iu);
    expect(marked('local')).toBe(false);
  });

  it('差分の外部コマンドとテキスト変換を、サブモジュールの中でも動かさない', async () => {
    const sub = path.join(base, 'sub');
    createRepo(sub, '*.txt diff=d\n');
    createRepo(repo, '*.txt diff=d\n');
    git(repo, 'submodule', '--quiet', 'add', sub, 'm');
    git(repo, 'commit', '-q', '-m', 'm');
    git(repo, 'config', 'diff.submodule', 'diff');
    for (const [dir, name] of [
      [repo, 'top'],
      [path.join(repo, 'm'), 'sub'],
    ] as const) {
      git(dir, 'config', 'diff.external', `touch '${marker(name)}'; true`);
      git(dir, 'config', 'diff.d.textconv', `touch '${marker(name)}'; cat`);
      writeFileSync(path.join(dir, 'a.txt'), 'change\n');
    }
    const result = await safe.run(['diff', 'HEAD'], repo);
    expect(result.stdout).toContain('+change');
    expect(marked('top')).toBe(false);
    expect(marked('sub')).toBe(false);
    await nodeGitCommandRunner.run(['diff', 'HEAD'], repo);
    expect(marked('top')).toBe(true);
    // 親の外部コマンドがあると、サブモジュールの分もそちらが引き取る
    git(repo, 'config', '--unset', 'diff.external');
    await nodeGitCommandRunner.run(['diff', 'HEAD'], repo);
    expect(marked('sub')).toBe(true);
  });

  it('足りないオブジェクトがあっても、repoの設定の取得元へ取りに行かない', async () => {
    createRepo(repo, '');
    const blob = git(repo, 'rev-parse', 'HEAD:a.txt').trim();
    rmSync(path.join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    const script = path.join(base, 'fetch.sh');
    writeFileSync(script, `#!/bin/sh\ntouch '${marker('fetch')}'\n`, { mode: 0o755 });
    git(repo, 'config', 'extensions.partialClone', 'o');
    git(repo, 'config', 'remote.o.promisor', 'true');
    git(repo, 'config', 'protocol.ext.allow', 'always');
    git(repo, 'config', 'remote.o.url', `ext::${script}`);
    writeFileSync(path.join(repo, 'a.txt'), 'change\n');

    expect((await safe.run(['diff', 'HEAD'], repo)).code).not.toBe(0);
    expect((await safe.run(['rev-parse', '--verify', `${blob}^{blob}`], repo)).code).not.toBe(0);
    expect(marked('fetch')).toBe(false);
    await nodeGitCommandRunner.run(['diff', 'HEAD'], repo);
    expect(marked('fetch')).toBe(true);
  });

  it('リポジトリの中の未追跡ファイルを--no-indexで比べるときも、変換を動かさない', async () => {
    createRepo(repo, '*.txt filter=x\n');
    git(repo, 'config', 'filter.x.clean', marking('clean'));
    writeFileSync(path.join(repo, 'new.txt'), 'added\n');
    const args = ['diff', '--no-index', '--', '/dev/null', 'new.txt'];
    const result = await safe.run(args, repo);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('+added');
    expect(marked('clean')).toBe(false);
  });

  it('logは、repoの設定の署名の確認コマンドを動かさない', async () => {
    createRepo(repo, '');
    const program = path.join(base, 'gpg.sh');
    writeFileSync(program, "#!/bin/sh\ntouch '" + marker('gpg') + "'\n", { mode: 0o755 });
    const body = git(repo, 'cat-file', 'commit', 'HEAD');
    const signed = path.join(base, 'signed');
    const signature =
      'gpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n';
    writeFileSync(signed, body.replace('\n\n', '\n' + signature));
    const commit = git(repo, 'hash-object', '-t', 'commit', '-w', signed).trim();
    git(repo, 'config', 'log.showSignature', 'true');
    git(repo, 'config', 'gpg.program', program);
    expect((await safe.run(['log', '--format=%s', commit], repo)).stdout).toBe('init\n');
    expect(marked('gpg')).toBe(false);
    await nodeGitCommandRunner.run(['log', '--format=%s', commit], repo);
    expect(marked('gpg')).toBe(true);
  });

  it('repoの設定にGit LFSの拡張があれば、読まずに失敗する', async () => {
    createRepo(repo, '');
    git(repo, 'config', 'lfs.extension.x.clean', marking('lfs'));
    expect((await safe.run(['status'], repo)).code).not.toBe(0);
  });

  it('利用者が確認してから動かすaddでは、repoの設定の変換を通す', async () => {
    createRepo(repo, '*.txt filter=x\n');
    git(repo, 'config', 'filter.x.clean', 'echo converted');
    writeFileSync(path.join(repo, 'a.txt'), 'plain\n');
    expect((await safe.run(['add', '--', 'a.txt'], repo)).code).toBe(0);
    expect(git(repo, 'show', ':a.txt')).toBe('converted\n');
  });

  it('引き継ぎの記録と検証対象の識別も、repoの設定のコマンドを動かさない', async () => {
    createRepo(repo, '*.txt filter=x\n');
    git(repo, 'config', 'filter.x.clean', marking('clean'));
    git(repo, 'config', 'core.fsmonitor', `touch '${marker('fsmonitor')}'; false`);
    writeFileSync(path.join(repo, 'a.txt'), 'change\n');

    expect((await resolveHandoffGitFacts(repo, 'main')).diffHash).toMatch(/^[0-9a-f]{16}$/u);
    expect((await captureSourceIdentity(repo))?.dirtyStateId).toMatch(/^[0-9a-f]{64}$/u);
    expect(marked('clean')).toBe(false);
    expect(marked('fsmonitor')).toBe(false);
  });
});
