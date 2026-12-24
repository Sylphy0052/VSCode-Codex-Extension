import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { maskGitRemotes } from '../../src/antigravity/gitRemoteMask';
import { createRootJail, rootJailArgs } from '../../src/antigravity/rootJail';

let dir: string;
let masksDir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'agy-gitmask-')));
  masksDir = join(dir, 'home', 'git-mask');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const IDENTITY = ['-c', 'user.name=a', '-c', 'user.email=a@example.invalid'];
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...IDENTITY, ...args], { encoding: 'utf8' });

/** 最初のcommitのあるリポジトリを作る。`remotes`は名前とURLの組。 */
function repository(name: string, remotes: Record<string, string> = {}): string {
  const path = join(dir, name);
  mkdirSync(path);
  git(path, 'init', '-q', '-b', 'main');
  git(path, 'commit', '-q', '--allow-empty', '-m', 'x');
  for (const [remote, url] of Object.entries(remotes)) git(path, 'remote', 'add', remote, url);
  return path;
}

describe('Gitのリモートを隠す写し（Issue #2762）', () => {
  it('リモートの節だけを除き、ほかの設定と元のファイルは残す', async () => {
    const repo = repository('repo', {
      origin: 'https://git.invalid/a',
      'up.stream': 'https://git.invalid/b',
    });
    git(repo, 'config', 'core.autocrlf', 'input');
    const target = join(repo, '.git', 'config');
    const before = readFileSync(target, 'utf8');
    const { masks, problems } = await maskGitRemotes([repo], masksDir);
    expect(problems).toEqual([]);
    expect(masks).toEqual([{ source: join(masksDir, '1'), target }]);
    const masked = readFileSync(join(masksDir, '1'), 'utf8');
    expect(masked).not.toContain('git.invalid');
    expect(masked).not.toContain('[remote');
    expect(masked).toContain('autocrlf = input');
    expect(readFileSync(target, 'utf8')).toBe(before);
    // 設定には認証情報が入りうるので、写しは本人だけが読めるようにする
    expect(statSync(join(masksDir, '1')).mode & 0o777).toBe(0o600);
  });

  it('リモートの無いリポジトリとGitでないフォルダーは覆わない', async () => {
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    const result = await maskGitRemotes([repository('repo'), plain], masksDir);
    expect(result.masks).toEqual([]);
    expect(result.problems).toEqual([]);
  });

  it('worktreeとリポジトリの中のフォルダーでは、元のリポジトリの設定を1回だけ覆う', async () => {
    const repo = repository('repo', { origin: 'https://git.invalid/a' });
    const tree = join(dir, 'tree');
    git(repo, 'worktree', 'add', '-q', tree);
    mkdirSync(join(repo, 'sub'));
    const { masks } = await maskGitRemotes([tree, join(repo, 'sub')], masksDir);
    expect(masks.map((mask) => mask.target)).toEqual([join(repo, '.git', 'config')]);
  });

  it('サブモジュールでは、サブモジュールの設定を覆う', async () => {
    const library = repository('library');
    const repo = repository('repo');
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library, 'lib');
    const { masks } = await maskGitRemotes([join(repo, 'lib')], masksDir);
    expect(masks.map((mask) => mask.target)).toEqual([
      join(repo, '.git', 'modules', 'lib', 'config'),
    ]);
  });

  it('前に作った写しは残さない', async () => {
    mkdirSync(masksDir, { recursive: true });
    writeFileSync(join(masksDir, '9'), 'old');
    await maskGitRemotes([repository('repo')], masksDir);
    expect(existsSync(join(masksDir, '9'))).toBe(false);
  });

  it('設定を読めないリポジトリは理由を返し、ほかのリポジトリは覆う', async () => {
    const broken = repository('broken');
    writeFileSync(join(broken, '.git', 'config'), '[remote "origin\n');
    const repo = repository('repo', { origin: 'https://git.invalid/a' });
    const { masks, problems } = await maskGitRemotes([broken, repo], masksDir);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(broken);
    expect(masks.map((mask) => mask.target)).toEqual([join(repo, '.git', 'config')]);
  });
});

/** この環境で`bwrap`を動かせるか。動かせなければ実物での確認を飛ばす。 */
const canJail =
  process.platform === 'linux' &&
  spawnSync('bwrap', [...rootJailArgs([]), 'true'], { timeout: 5000 }).status === 0;

describe.runIf(canJail)('実物のbwrapで、Gitのリモートを隠す（Issue #2762）', () => {
  /** 隔離の中でシェルのコマンドを動かし、終了コードと出力を返す。 */
  async function runIn(repo: string, readOnly: readonly string[], script: string) {
    const { masks } = await maskGitRemotes([repo], masksDir);
    const { file, args } = createRootJail(readOnly, masks).wrap('sh', ['-c', script]);
    return spawnSync(file, args, { cwd: repo, encoding: 'utf8', timeout: 10_000 });
  }

  it('中からはリモートが見えず、commitはでき、外の設定は変わらない', async () => {
    const repo = repository('repo', { origin: 'https://git.invalid/a' });
    const identity = IDENTITY.join(' ');
    const result = await runIn(
      repo,
      [],
      `echo "[$(git remote)]"; touch f && git add f && git ${identity} commit -q -m in-jail`,
    );
    expect(result.stdout).toBe('[]\n');
    expect(result.status).toBe(0);
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('in-jail\n');
    expect(git(repo, 'remote')).toBe('origin\n');
  });

  it('読み取り専用のリポジトリでもリモートを隠し、書き込みは止めたままにする', async () => {
    const repo = repository('repo', { origin: 'https://git.invalid/a' });
    const result = await runIn(repo, [repo], 'echo "[$(git remote)]"; touch f');
    expect(result.stdout).toBe('[]\n');
    expect(result.status).not.toBe(0);
    expect(existsSync(join(repo, 'f'))).toBe(false);
  });
});
