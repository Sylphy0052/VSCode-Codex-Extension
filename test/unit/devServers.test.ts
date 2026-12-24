import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { buildSync } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDevCommand, readDevScripts } from '../../src/process/devServerCommand';
import { devServerEnv } from '../../src/process/devServerSpawn';
import { DevServers } from '../../src/process/devServers';
import { groupListensOn, listeningProcesses } from '../../src/process/portOwner';
import { probeLoopbackPort } from '../../src/view/missionControlPreviews';

const script = (command: string) => ({ name: 'dev', command, hooks: [] });

describe('起動コマンドの決定（Issue #2430）', () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), 'dev-scripts-'));
  });
  afterEach(() => rm(cwd, { recursive: true, force: true }));

  it('scriptsを読み、前後のスクリプトを添え、オプションに読める名前を外す', async () => {
    const scripts = { build: 'tsc', dev: 'vite', predev: 'gen', '--x': 'evil', bad: 1 };
    await writeFile(path.join(cwd, 'package.json'), JSON.stringify({ scripts }));
    await writeFile(path.join(cwd, 'pnpm-lock.yaml'), '');
    const found = await readDevScripts(cwd);
    expect(found.manager).toBe('pnpm');
    expect(found.scripts.map((s) => s.name)).toEqual(['dev', 'build', 'predev']);
    expect(found.scripts[0]).toMatchObject({ command: 'vite', hooks: ['predev: gen'] });
  });

  it('package.jsonが無い・壊れていれば理由を出す', async () => {
    await expect(readDevScripts(cwd)).rejects.toThrow('読めません');
    await writeFile(path.join(cwd, 'package.json'), '{');
    await expect(readDevScripts(cwd)).rejects.toThrow('JSON');
  });

  it('PORTを見ないツールだけに--portを付け、npmだけ--を挟む', () => {
    const args = (manager: 'npm' | 'pnpm', command: string) =>
      buildDevCommand(manager, script(command), 4000).args;
    expect(args('npm', 'vite')).toEqual(['run', 'dev', '--', '--port', '4000']);
    expect(args('pnpm', 'gen && vite --host')).toEqual(['run', 'dev', '--port', '4000']);
    for (const other of ['next dev', 'vite build', 'vite --port 3000', 'vite | tee log', 'node a'])
      expect(args('npm', other)).toEqual(['run', 'dev']);
  });

  it('拡張ホストの変数を外してPORTを渡す', () => {
    const base = { PATH: '/bin', VSCODE_PID: '1', ELECTRON_RUN_AS_NODE: '1', PORT: '1' };
    expect(devServerEnv(base, 4000)).toEqual({ PATH: '/bin', PORT: '4000' });
  });
});

// 実際のプロセスで確かめる。持ち主の確認が`/proc`に依るのでLinuxだけ
describe.runIf(process.platform === 'linux')('開発サーバーの管理（Issue #2430）', () => {
  // 先頭のプロセスが孫でサーバーを動かす形（npm → サーバー）をまねる
  const SERVER =
    "const s=require('net').createServer().listen(+process.env.PORT,'127.0.0.1',()=>console.log('Local: http://localhost:\\x1b[1m'+process.env.PORT+'\\x1b[22m/'))";
  const PARENT = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(SERVER)}],{stdio:'inherit'});setInterval(()=>{},1000)`;
  let servers: DevServers;
  const setup = (source = PARENT) =>
    new DevServers({
      spawn: (command) =>
        spawn(process.execPath, ['-e', source], {
          env: { PATH: process.env['PATH'], PORT: String(command.port) },
          stdio: 'pipe',
          detached: true,
        }),
      probe: probeLoopbackPort,
      owns: groupListensOn,
    });
  const until = (check: () => unknown) => vi.waitFor(check, { timeout: 10_000, interval: 50 });
  // OSが送信元に割り当てる範囲（32768〜）を避ける。隣の番号も、確認の接続の送信元に使われうる
  const freePort = async (): Promise<number> => {
    for (;;) {
      const port = 20_000 + Math.floor(Math.random() * 10_000);
      if (!(await probeLoopbackPort(port))) return port;
    }
  };
  const request = (cwd: string, port: number) => ({
    cwd,
    owner: { key: cwd, label: cwd },
    script: 'dev',
    command: buildDevCommand('npm', script('node a'), port),
  });
  const stateOf = (cwd: string, id: string | undefined) =>
    servers.list(cwd).find((s) => s.id === id)?.state;

  afterEach(() => servers.dispose());

  it('同じポートの2つ目は起動せず、別のポートで起動した方だけを止める', async () => {
    servers = setup();
    const running: number[] = [];
    servers.onRunning((p) => running.push(p));
    const port = await freePort();
    const first = await servers.start(request('/a', port));
    expect(stateOf('/a', first)).toBe('starting');
    expect(await servers.cwdOn(port)).toBeUndefined();
    expect(await servers.start(request('/b', port))).toBeUndefined();
    await until(() => expect(stateOf('/a', first)).toBe('running'));
    expect(servers.list('/a')[0]?.url).toBe(`http://localhost:${String(port)}/`);

    const { suggested } = (await servers.portConflict(port)) ?? {};
    if (suggested === undefined) throw new Error('提案が無い');
    const second = await servers.start(request('/b', suggested));
    await until(() => expect(stateOf('/b', second)).toBe('running'));
    expect(running).toEqual([port, suggested]);
    expect([await servers.cwdOn(port), await servers.cwdOn(suggested)]).toEqual(['/a', '/b']);
    expect(servers.stop(second ?? '')).toBe(true);
    await until(() => expect(stateOf('/b', second)).toBe('ended'));
    expect(await servers.cwdOn(suggested)).toBeUndefined();
    // 孫まで止まり、先に起動した方は動き続ける
    await until(async () => expect(await probeLoopbackPort(suggested)).toBe(false));
    expect(stateOf('/a', first)).toBe('running');
    expect(await probeLoopbackPort(port)).toBe(true);
  }, 30_000);

  it('親だけが残り、待ち受けが終わったサーバーはポートの持ち主としない（Issue #2756）', async () => {
    servers = setup();
    const port = await freePort();
    const id = await servers.start(request('/a', port));
    await until(() => expect(stateOf('/a', id)).toBe('running'));
    expect(await servers.cwdOn(port)).toBe('/a');
    for (const pid of await listeningProcesses(port)) process.kill(Number(pid), 'SIGKILL');
    await until(async () => expect(await probeLoopbackPort(port)).toBe(false));
    expect(stateOf('/a', id)).toBe('running');
    expect(await servers.cwdOn(port)).toBeUndefined();
  }, 30_000);

  it('起動し直した後の古い停止要求では、新しい起動を止めない', async () => {
    servers = setup();
    const port = await freePort();
    const old = await servers.start(request('/a', port));
    servers.stop(old ?? '');
    await until(() => expect(stateOf('/a', old)).toBe('ended'));
    const next = await servers.start(request('/a', port));
    expect(next).not.toBe(old);
    expect(servers.stop(old ?? '')).toBe(false);
    await until(() => expect(stateOf('/a', next)).toBe('running'));
  }, 30_000);

  it('出力に出た別のサーバーのURLでは稼働中にしない', async () => {
    const other = net.createServer();
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    const { port } = other.address() as net.AddressInfo;
    servers = setup(
      `console.log('API: http://localhost:${String(port)}/');setInterval(()=>{},1000)`,
    );
    const id = await servers.start(request('/a', await freePort()));
    await until(() => expect(servers.list('/a')[0]?.note).toContain(String(port)));
    expect(stateOf('/a', id)).toBe('starting');
    expect(servers.announced('/a', () => true)).toEqual([]);
    other.close();
  }, 30_000);

  it('SIGTERMを無視するサーバーも、猶予の後に止める', async () => {
    servers = setup(`process.on('SIGTERM',()=>console.log('無視'));${SERVER}`);
    const port = await freePort();
    const id = await servers.start(request('/a', port));
    await until(() => expect(stateOf('/a', id)).toBe('running'));
    servers.stop(id ?? '');
    await until(() => expect(servers.list('/a')[0]?.log).toContain('無視'));
    expect(stateOf('/a', id)).toBe('stopping');
    await until(() => expect(stateOf('/a', id)).toBe('ended'));
    expect(await probeLoopbackPort(port)).toBe(false);
  }, 30_000);

  it('拡張の終了時に孫まで止める', async () => {
    servers = setup();
    const port = await freePort();
    const id = await servers.start(request('/a', port));
    await until(() => expect(stateOf('/a', id)).toBe('running'));
    servers.dispose();
    await until(async () => expect(await probeLoopbackPort(port)).toBe(false));
  }, 30_000);

  it('起動できなければ理由を残して終わる', async () => {
    servers = new DevServers({
      spawn: () => spawn('/nonexistent/npm', [], { stdio: 'pipe', detached: true }),
      probe: probeLoopbackPort,
      owns: groupListensOn,
    });
    const id = await servers.start(request('/a', await freePort()));
    await until(() => expect(stateOf('/a', id)).toBe('ended'));
    expect(servers.list('/a')[0]?.note).toContain('起動できませんでした');
  }, 30_000);
});

describe.skipIf(process.platform === 'win32')('開発サーバーの見張り（Issue #2694）', () => {
  const SPAWN_MODULE = path.resolve(__dirname, '../../src/process/devServerSpawn.ts');
  /** 拡張ホストの代わり。`spawnDevServer`でサーバーを起動し、サーバーの出力をそのまま流す。 */
  const startHost = (source: string): ChildProcess => {
    const command = { executable: process.execPath, args: ['-e', source], port: 0 };
    const { outputFiles } = buildSync({
      stdin: {
        contents: `import { spawnDevServer } from ${JSON.stringify(SPAWN_MODULE)};
          const child = spawnDevServer(${JSON.stringify(command)}, ${JSON.stringify(tmpdir())});
          child.stdout.pipe(process.stdout);`,
        resolveDir: __dirname,
      },
      bundle: true,
      platform: 'node',
      write: false,
    });
    return spawn(process.execPath, ['-e', outputFiles[0]?.text ?? ''], {
      stdio: ['ignore', 'pipe', 'inherit'],
      detached: true,
    });
  };
  const IGNORING_SERVER = `const s=require('node:net').createServer().listen(0,'127.0.0.1',()=>
    console.log(JSON.stringify({pid:process.pid,port:s.address().port})));
    process.on('SIGTERM',()=>console.log('無視'));`;

  it.each([
    { name: '強制終了すると、サーバーも止まる', terminated: false },
    { name: '全プロセスへのSIGTERMの後に強制終了しても、サーバーが止まる', terminated: true },
  ])(
    '拡張ホストを$name',
    async ({ terminated }) => {
      const host = startHost(IGNORING_SERVER);
      let output = '';
      let group: number | undefined;
      host.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
      try {
        await vi.waitFor(() => expect(output).toContain('\n'), { timeout: 10_000 });
        const { pid, port } = JSON.parse(output.split('\n')[0] ?? '') as {
          pid: number;
          port: number;
        };
        group = pid;
        if (terminated) {
          // サーバーと見張りの両方へ送る
          const children = execFileSync('pgrep', ['-P', String(host.pid)], { encoding: 'utf8' });
          for (const child of children.trim().split('\n')) process.kill(Number(child), 'SIGTERM');
          await vi.waitFor(() => expect(output).toContain('無視'), { timeout: 10_000 });
        }
        // 拡張ホストが動いている間は止めない
        expect(await probeLoopbackPort(port)).toBe(true);
        // 拡張ホストのグループごと止めても、見張りは残る
        process.kill(-(host.pid ?? NaN), 'SIGKILL');
        await vi.waitFor(async () => expect(await probeLoopbackPort(port)).toBe(false), {
          timeout: 10_000,
        });
      } finally {
        host.kill('SIGKILL');
        if (group !== undefined)
          try {
            process.kill(-group, 'SIGKILL');
          } catch {
            // 見張りが止めていれば、グループは残っていない
          }
      }
    },
    30_000,
  );

  it('サーバーが自分で終わったら、見張りも終わる', async () => {
    // 見張りが残っていれば、拡張ホストの代わりのプロセスも終わらない
    const host = startHost('process.exit(3)');
    try {
      await vi.waitFor(() => expect(host.exitCode).toBe(0), { timeout: 10_000 });
    } finally {
      host.kill('SIGKILL');
    }
  }, 30_000);
});
