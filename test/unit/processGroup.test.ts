import { spawn } from 'node:child_process';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { spawnCli } from '../../src/core/cliMark';
import { Family, listByPs, settle, waitGone, type ListRunning } from '../../src/core/processGroup';
import { withDetachedChild } from './helpers';

const kill = (pid: number): void => void process.kill(pid, 'SIGKILL');
/** 自分の組を率いて動き続ける物。 */
const alive = (command: string, args: string[]) => {
  const started = spawn(command, args, { detached: true, stdio: 'ignore' });
  onTestFinished(() => void started.kill('SIGKILL'));
  return started;
};

describe('手放した物の全部を待つ', () => {
  it('いなくなるまで待ち、いなくならなければ、決めた長さで戻る', async () => {
    const { pid, child } = await withDetachedChild();
    void waitGone([new Family(pid)]);
    const from = performance.now();
    await settle(300);
    expect(performance.now() - from).toBeGreaterThan(250);
    setTimeout(() => [-pid, child].forEach(kill), 200);
    await settle(10_000);
    expect(() => process.kill(child, 0)).toThrow();
    expect(performance.now() - from).toBeLessThan(5_000);
    await settle(10_000);
    expect(performance.now() - from).toBeLessThan(5_000);
  });
});

describe('CLIが起動した物も含めて、いなくなったことの確認', () => {
  it('CLIが強く止められて、別の組の子だけが残ったら、その番号を返す', async () => {
    const { pid, child } = await withDetachedChild();
    const family = new Family(pid);
    expect(family.left().sort()).toEqual([pid, child].sort());
    kill(-pid);
    await vi.waitFor(() => expect(family.left()).toEqual([child]));
    kill(child);
    expect(await waitGone([family])).toBe(true);
  });

  // macOSでは、ほかのプロセスの環境変数を読めない
  it.runIf(process.platform === 'linux')(
    'CLIが先に落ちていても、印を付けて起動したCLIなら、残った子を見つける',
    async () => {
      const { pid, child } = await withDetachedChild(spawnCli);
      const other = await withDetachedChild(spawnCli);
      kill(-pid);
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
      const family = new Family(pid);
      expect(family.left()).toEqual([child]);
      kill(child);
      expect(await waitGone([family])).toBe(true);
      expect(new Family(other.pid).left()).toHaveLength(2);
    },
  );

  it('印を読めないときは、CLIが落ちていれば残っているとみなし、MCPの本体なら自分の組だけで見分ける', async () => {
    // 印を付けずに起動した物は、macOSと同じく、後から探せない
    const body = alive('sh', ['-c', 'sleep 60 & sleep 60']);
    const { pid = 0 } = body;
    await vi.waitFor(() => expect(new Family(pid).left()).toHaveLength(3));
    kill(pid);
    await vi.waitFor(() => expect(body.signalCode).toBe('SIGKILL'));
    const crashed = Family.ofCrashed(pid);
    expect(crashed.left()).toEqual([pid]);
    kill(-pid);
    expect(await waitGone([crashed])).toBe(true);
    expect(new Family(pid).left()).toEqual([pid]);
  });

  it('控えた後に生まれた、別の組の子も見つける', async () => {
    const code = `process.on('SIGUSR2', () => {
      const child = require('node:child_process').spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
      console.log(child.pid);
    });
    console.log('ready'); setInterval(() => {}, 1000);`;
    const cli = spawn(process.execPath, ['-e', code], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const { pid = 0 } = cli;
    onTestFinished(() => void cli.kill('SIGKILL'));
    const heard = (): Promise<string> =>
      new Promise((done) => cli.stdout.once('data', (data: Buffer) => done(String(data))));
    await heard();
    const family = new Family(pid);
    expect(family.left()).toEqual([pid]);
    const born = heard();
    process.kill(pid, 'SIGUSR2');
    const child = Number(await born);
    onTestFinished(() => {
      try {
        kill(child);
      } catch {
        // もう止めた
      }
    });
    // 見回りが1回通ってから、CLIが強く止められる
    expect(family.left()).toContain(child);
    kill(-pid);
    await vi.waitFor(() => expect(family.left()).toEqual([child]));
  });

  /** 動いていない番号。組を確かめても見つからない。 */
  const NOBODY = 2 ** 22 + 1;
  const running = (rows: [number, number, string][]): ReturnType<ListRunning> =>
    new Map(rows.map(([pid, parent, started]) => [pid, { parent, started }]));

  it('孫まで控え、同じ番号を後から使う別の物は、残っているとみなさない', () => {
    const before = running([
      [NOBODY, 1, 'a'],
      [NOBODY + 1, NOBODY, 'b'],
      [NOBODY + 2, NOBODY + 1, 'c'],
      [NOBODY + 3, 1, 'd'],
    ]);
    let now = before;
    const family = new Family(NOBODY, () => now);
    expect(family.left()).toEqual([NOBODY, NOBODY + 1, NOBODY + 2]);
    now = running([
      [NOBODY + 1, 1, '別の時刻'],
      [NOBODY + 2, 1, 'c'],
      [NOBODY + 4, NOBODY + 1, 'e'],
    ]);
    expect(family.left()).toEqual([NOBODY + 2]);
  });

  it('控えた直後にCLIが消えても、控えた時にいた子を見つける', () => {
    let now = running([
      [NOBODY, 1, 'a'],
      [NOBODY + 1, NOBODY, 'b'],
    ]);
    const family = new Family(NOBODY, () => now);
    now = running([[NOBODY + 1, 1, 'b']]);
    expect(family.left()).toEqual([NOBODY + 1]);
  });

  it('待つ間に読めなければ残っているとみなし、また読めたら確かめ直す', () => {
    let isBroken = false;
    let now = running([[NOBODY, 1, 'a']]);
    const family = new Family(NOBODY, () => {
      if (isBroken) throw new Error('読めない');
      return now;
    });
    [isBroken, now] = [true, new Map()];
    expect(family.left()).toEqual([NOBODY]);
    isBroken = false;
    expect(family.left()).toEqual([]);
  });

  it('控える時に1度読めなくても、読み直して控える', () => {
    let count = 0;
    let now = running([
      [NOBODY, 1, 'a'],
      [NOBODY + 1, NOBODY, 'b'],
    ]);
    const family = new Family(NOBODY, () => {
      count += 1;
      if (count === 1) throw new Error('読めない');
      return now;
    });
    now = running([[NOBODY + 1, 1, 'b']]);
    expect(family.left()).toEqual([NOBODY + 1]);
    now = new Map();
    expect(family.left()).toEqual([]);
  });

  it('控えられず、印も付いていないCLIは、いなくなったとしない', () => {
    let isBroken = true;
    const family = new Family(NOBODY, () => {
      if (isBroken) throw new Error('読めない');
      return new Map();
    });
    expect(family.left()).toEqual([NOBODY]);
    isBroken = false;
    expect(family.left()).toEqual([NOBODY]);
  });

  it('控えに無い物がCLIの組に残っていれば、いなくなったとしない', () => {
    const { pid = 0 } = alive('sleep', ['60']);
    let now = running([[pid, 1, 'a']]);
    const family = new Family(pid, () => now);
    now = new Map();
    expect(family.left()).toEqual([pid]);
  });

  it('終わって、親に引き取られるのを待っている物は、残っているとみなさない', async () => {
    const { pid = 0 } = alive('sh', ['-c', 'sleep 60 & exec sleep 60']);
    await vi.waitFor(() => expect(new Family(pid).left()).toHaveLength(2));
    const family = new Family(pid);
    const child = family.left().find((each) => each !== pid) ?? 0;
    // 親はsleepに替わっているので、終わった子を引き取らない
    kill(child);
    await vi.waitFor(() => expect(family.left()).toEqual([pid]));
  });

  it('名前に括弧や空白のあるプロセスも、親を読み違えない', async () => {
    const code = `process.title = 'a) S 1 1'; console.log('ready'); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
    onTestFinished(() => void child.kill('SIGKILL'));
    await new Promise((done) => child.stdout.once('data', done));
    expect(new Family(process.pid).left()).toContain(child.pid);
  });

  it('macOSで使うpsの読み方で、番号・親・起動時刻を読む', () => {
    const own = listByPs().get(process.pid);
    expect(own?.parent).toBe(process.ppid);
    expect(own?.started).toMatch(/^\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}$/);
  });
});
