import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyPatch,
  captureCandidate,
  checkPatch,
  readPatchPreview,
  withPatch,
} from '../../src/candidates/patch';
import { nodeGitCommandRunner as git } from '../../src/orchestrator/worktree';

let dir: string;
let main: string;
let first: string;
let second: string;
let base: string;

const run = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' });
const write = (root: string, file: string, content: string | Buffer): void =>
  fs.writeFileSync(path.join(root, file), content);
const read = (root: string, file: string): Buffer => fs.readFileSync(path.join(root, file));
const status = (cwd: string): string => run(cwd, 'status', '--porcelain');

/** 「あ改行い改行」のShift_JIS。UTF-8としては読めない。 */
const SJIS = Buffer.from([0x82, 0xa0, 0x0a, 0x82, 0xa2, 0x0a]);
const SJIS_CHANGED = Buffer.from([0x82, 0xa0, 0x0a, 0x82, 0xa4, 0x0a]);

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-test-')));
  main = path.join(dir, 'main');
  first = path.join(dir, 'first');
  second = path.join(dir, 'second');
  fs.mkdirSync(main);
  run(main, 'init', '-q');
  run(main, 'config', 'user.name', 't');
  run(main, 'config', 'user.email', 't@example.invalid');
  run(main, 'config', 'commit.gpgsign', 'false');
  run(main, 'config', 'core.autocrlf', 'false');
  // 差分と適用の形を変える利用者の設定があっても、同じ結果になること
  run(main, 'config', 'diff.noprefix', 'true');
  run(main, 'config', 'apply.whitespace', 'error');
  write(main, 'text.txt', 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n');
  write(main, 'sjis.txt', SJIS);
  write(main, 'bin.dat', Buffer.from([0, 1, 2]));
  write(main, 'gone.txt', 'gone\n');
  write(main, 'run.sh', 'echo run\n');
  write(main, 'forced.txt', 'tracked\n');
  write(main, '.gitignore', 'ignored.txt\nforced.txt\n');
  run(main, 'add', '.');
  run(main, 'add', '-f', 'forced.txt');
  run(main, 'commit', '-qm', 'base');
  base = run(main, 'rev-parse', 'HEAD').trim();
  run(main, 'worktree', 'add', '-q', '-b', 'first', first, base);
  run(main, 'worktree', 'add', '-q', '-b', 'second', second, base);
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('案の差分（Issue #2439）', () => {
  it('2つの案の変更が混ざらず、案のindexも変えない', async () => {
    write(first, 'text.txt', 'a\nfirst\nc\nd\ne\nf\ng\nh\ni\nj\n');
    write(second, 'new.txt', 'second\n');
    const before = [status(first), status(second)];
    const [one, two] = await Promise.all([
      captureCandidate(first, base, git),
      captureCandidate(second, base, git),
    ]);
    expect(one.files).toEqual([{ path: 'text.txt', added: 1, deleted: 1 }]);
    expect(two.files).toEqual([{ path: 'new.txt', added: 1, deleted: 0 }]);
    expect([status(first), status(second)]).toEqual(before);
    expect(status(main)).toBe('');
  });

  it('案がcommitした分と未コミットの分の両方を、基点からの差として読む', async () => {
    write(first, 'text.txt', 'a\ncommitted\nc\nd\ne\nf\ng\nh\ni\nj\n');
    run(first, 'commit', '-qam', 'work');
    write(first, '日本 語.txt', 'new\n');
    const snapshot = await captureCandidate(first, base, git);
    expect(snapshot.files.map((file) => file.path).sort()).toEqual(['text.txt', '日本 語.txt']);
  });

  it('無視の対象でも追跡中のファイルは読み、無視された新しいファイルは含めない', async () => {
    write(first, 'forced.txt', 'changed\n');
    write(first, 'ignored.txt', 'secret\n');
    const snapshot = await captureCandidate(first, base, git);
    expect(snapshot.files.map((file) => file.path)).toEqual(['forced.txt']);
  });

  it('入れ子のリポジトリは、中身を運べないものとして見分ける', async () => {
    fs.mkdirSync(path.join(first, 'nested'));
    run(path.join(first, 'nested'), 'init', '-q');
    run(
      path.join(first, 'nested'),
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'x',
    );
    expect((await captureCandidate(first, base, git)).hasSubmodule).toBe(true);
    expect((await captureCandidate(second, base, git)).hasSubmodule).toBe(false);
  });
});

describe('案の適用（Issue #2439）', () => {
  const adopt = async (cwd: string): Promise<string | undefined> => {
    const { tree } = await captureCandidate(cwd, base, git);
    return withPatch({ cwd, base, tree }, git, (file) => applyPatch(main, file, git));
  };

  it('文字コード・バイナリ・削除・実行ビット・末尾の空白をそのまま運ぶ', async () => {
    write(first, 'text.txt', 'a\nb  \nc\nd\ne\nf\ng\nh\ni\nj\n');
    write(first, 'sjis.txt', SJIS_CHANGED);
    write(first, 'bin.dat', Buffer.from([0, 255, 2]));
    fs.rmSync(path.join(first, 'gone.txt'));
    fs.chmodSync(path.join(first, 'run.sh'), 0o755);
    write(first, '日本 語.txt', 'new\n');
    expect(await adopt(first)).toBeUndefined();
    for (const file of ['text.txt', 'sjis.txt', 'bin.dat', '日本 語.txt']) {
      expect(read(main, file).equals(read(first, file)), file).toBe(true);
    }
    expect(fs.existsSync(path.join(main, 'gone.txt'))).toBe(false);
    expect(fs.statSync(path.join(main, 'run.sh')).mode & 0o111).not.toBe(0);
    // commitもブランチの移動もせず、未コミットの変更として入る
    expect(run(main, 'rev-parse', 'HEAD').trim()).toBe(base);
    expect(run(main, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('離れた行の未コミットの変更は残したまま当てる', async () => {
    write(main, 'text.txt', 'a\nb\nc\nd\ne\nf\ng\nh\ni\nmine\n');
    write(first, 'text.txt', 'first\nb\nc\nd\ne\nf\ng\nh\ni\nj\n');
    expect(await adopt(first)).toBeUndefined();
    expect(read(main, 'text.txt').toString()).toBe('first\nb\nc\nd\ne\nf\ng\nh\ni\nmine\n');
  });

  it('同じ行が編集されていたら、合うファイルも含めて何も書かない', async () => {
    write(main, 'text.txt', 'a\nmine\nc\nd\ne\nf\ng\nh\ni\nj\n');
    write(first, 'text.txt', 'a\nfirst\nc\nd\ne\nf\ng\nh\ni\nj\n');
    write(first, 'bin.dat', Buffer.from([9]));
    write(first, 'a-new.txt', 'new\n');
    const { tree } = await captureCandidate(first, base, git);
    await withPatch({ cwd: first, base, tree }, git, async (file) => {
      expect(await checkPatch(main, file, git)).toContain('text.txt');
      expect(await applyPatch(main, file, git)).toContain('text.txt');
    });
    expect(read(main, 'text.txt').toString()).toBe('a\nmine\nc\nd\ne\nf\ng\nh\ni\nj\n');
    expect(read(main, 'bin.dat').equals(Buffer.from([0, 1, 2]))).toBe(true);
    expect(fs.existsSync(path.join(main, 'a-new.txt'))).toBe(false);
    // 案の側は残る
    expect(read(first, 'a-new.txt').toString()).toBe('new\n');
  });

  it('画面へ出す差分だけを上限で切り、切ったことを返す', async () => {
    write(first, 'new.txt', 'あいう\n'.repeat(100));
    const { tree } = await captureCandidate(first, base, git);
    await withPatch({ cwd: first, base, tree }, git, async (file) => {
      const cut = await readPatchPreview(file, 400);
      expect(cut.truncated).toBe(true);
      expect(cut.diff.endsWith('\n')).toBe(true);
      expect(cut.diff).not.toContain('\ufffd');
      expect((await readPatchPreview(file)).truncated).toBe(false);
    });
  });
});
