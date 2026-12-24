import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { folderElsewhere, isOtherWorkspace } from '../../src/process/portWorkspace';

let root: string;
const dir = async (...parts: string[]) => {
  const made = path.join(root, ...parts);
  await mkdir(made, { recursive: true });
  return made;
};

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'port-workspace-')));
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe('別の作業場所かの判定（Issue #2756）', () => {
  it('会話のフォルダーの中は同じ、名前の前半が同じだけの隣は別', async () => {
    const place = await dir('app');
    expect(await isOtherWorkspace(place, place)).toBe(false);
    expect(await isOtherWorkspace(place, await dir('app', 'web'))).toBe(false);
    expect(await isOtherWorkspace(place, await dir('app2'))).toBe(true);
  });

  it('Gitの外の上位で動くものは、どの作業場所のものか分からないので別としない', async () => {
    await dir('app', '.git');
    expect(await isOtherWorkspace(await dir('app'), root)).toBe(false);
  });

  it('同じGitの作業ツリーなら上や隣のフォルダーも同じ、入れ子の作業ツリーから元は別', async () => {
    await dir('repo', '.git');
    const place = await dir('repo', 'web');
    expect(await isOtherWorkspace(place, path.join(root, 'repo'))).toBe(false);
    expect(await isOtherWorkspace(place, await dir('repo', 'api'))).toBe(false);

    const tree = await dir('repo', 'trees', 'one');
    await writeFile(path.join(tree, '.git'), 'gitdir: elsewhere');
    expect(await isOtherWorkspace(tree, path.join(root, 'repo'))).toBe(true);
  });
});

describe('拡張が起動したサーバーの照合（Issue #2756）', () => {
  it('会話のフォルダーの中は同じ、上・隣・入れ子の作業ツリーは別', async () => {
    await dir('repo', '.git');
    const [repo, web, api] = [
      await dir('repo'),
      await dir('repo', 'web'),
      await dir('repo', 'api'),
    ];
    const tree = await dir('repo', 'trees', 'one');
    await writeFile(path.join(tree, '.git'), 'gitdir: elsewhere');
    expect(await folderElsewhere(1, repo, repo)).toBeUndefined();
    expect(await folderElsewhere(1, repo, web)).toBeUndefined();
    expect(await folderElsewhere(1, web, repo)).toBe(repo);
    expect(await folderElsewhere(1, web, api)).toBe(api);
    expect(await folderElsewhere(1, repo, tree)).toBe(tree);
  });
});

// 待ち受けているプロセスを`/proc`から調べるのでLinuxだけ
describe.runIf(process.platform === 'linux')('拡張の外のサーバーの照合（Issue #2756）', () => {
  const SERVER =
    "const s=require('net').createServer().listen(0,'127.0.0.1',()=>console.log(s.address().port))";
  let child: ChildProcess | undefined;
  const listenIn = (cwd: string) =>
    new Promise<number>((resolve, reject) => {
      child = spawn(process.execPath, ['-e', SERVER], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
      child.once('error', reject);
      child.stdout?.once('data', (data: Buffer) => resolve(Number(data.toString())));
    });
  afterEach(() => {
    child?.kill('SIGKILL');
    child = undefined;
  });

  it('待ち受けているプロセスの作業フォルダーで見分ける', async () => {
    const [mine, other] = [await dir('mine'), await dir('other')];
    const port = await listenIn(await dir('other', 'web'));
    expect(await folderElsewhere(port, mine, undefined)).toBe(path.join(other, 'web'));
    expect(await folderElsewhere(port, other, undefined)).toBeUndefined();
  });

  it('待ち受けが無い・`/`で動くプログラムは見分けられないものとする', async () => {
    const mine = await dir('mine');
    const port = await listenIn('/');
    expect(await folderElsewhere(port, mine, undefined)).toBeUndefined();
    child?.kill('SIGKILL');
    await new Promise((resolve) => child?.once('exit', resolve));
    expect(await folderElsewhere(port, mine, undefined)).toBeUndefined();
  });
});
