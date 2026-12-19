import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InferenceServers,
  type InferenceServersDeps,
  type ServerSession,
  type SpawnServerOptions,
} from '../../src/localInference/server';
import { serverAddress, ServerRecordStore } from '../../src/localInference/serverRecord';

const URL_A = 'http://127.0.0.1:11434';
const KEY_A = 'ipv4-11434';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inference-server-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const session = (overrides: Partial<ServerSession> = {}): ServerSession => ({
  windowId: 'w1',
  provider: 'codex',
  threadId: 't1',
  title: '会話1',
  activity: 'idle',
  baseUrl: URL_A,
  ...overrides,
});

/** プロセス表・ポート・時計を持つ偽の環境。 */
class FakeHost {
  bootId = 'boot-1';
  clock = 1_000_000;
  sessions: ServerSession[] = [];
  readonly processes = new Map<number, { startTime: string; state: string }>();
  /** 応答するサーバーのプロセスグループ。拡張機能の外のものは0。 */
  listener: number | undefined;
  /** 先頭のプロセスが終わった後も、子が残っているグループ。 */
  orphanGroup: number | undefined;
  readonly signals: [number, string][] = [];
  readonly spawned: SpawnServerOptions[] = [];
  /** 起動したプロセスのふるまい。 */
  onSpawn: (pid: number) => void | Promise<void> = (pid) => {
    this.listener = pid;
  };
  onSignal: (pid: number) => void = (pid) => {
    this.exit(pid);
  };
  private nextPid = 100;

  exit(pid: number): void {
    this.processes.delete(pid);
    if (this.orphanGroup === pid) {
      this.orphanGroup = undefined;
    }
    if (this.listener === pid) {
      this.listener = undefined;
    }
  }

  servers(overrides: Partial<InferenceServersDeps> = {}): InferenceServers {
    return new InferenceServers({
      dir,
      locate: () => ({ ok: true, path: '/opt/ollama', source: 'path' }),
      contextLength: () => undefined,
      sessions: () => this.sessions,
      env: { PATH: '/bin' },
      platform: 'linux',
      ports: {
        readStat: (pid) => {
          const found = this.processes.get(pid);
          const fields = Array.from({ length: 18 }, () => '0').join(' ');
          return Promise.resolve(
            found && `${pid} (oll) ama) ${found.state} ${fields} ${found.startTime} 0`,
          );
        },
        readBootId: () => Promise.resolve(this.bootId),
        listensOn: (pgid) => Promise.resolve(this.listener === pgid),
        hasLiveGroup: (pgid) =>
          Promise.resolve(this.orphanGroup === pgid || this.processes.get(pgid)?.state === 'S'),
        signalGroup: (pgid, signal) => {
          this.signals.push([pgid, signal]);
          this.onSignal(pgid);
        },
      },
      probe: () => Promise.resolve(this.listener !== undefined),
      spawnServer: async (options) => {
        this.spawned.push(options);
        const pid = this.nextPid++;
        this.processes.set(pid, { startTime: String(5000 + pid), state: 'S' });
        await this.onSpawn(pid);
        return { pid };
      },
      delay: (ms) => {
        this.clock += ms;
        return Promise.resolve();
      },
      now: () => this.clock,
      ...overrides,
    });
  }
}

async function startedServer(host: FakeHost): Promise<{
  servers: InferenceServers;
  generation: string;
}> {
  const servers = host.servers();
  expect(await servers.start(URL_A)).toMatchObject({ ok: true });
  const { generation } = await servers.describe(URL_A);
  if (generation === undefined) {
    throw new Error('起動したサーバーの世代がありません');
  }
  return { servers, generation };
}

const yes = (): Promise<boolean> => Promise.resolve(true);

describe('serverAddress', () => {
  it.each([
    ['http://127.0.0.1:11434', 'ipv4-11434', '127.0.0.1:11434'],
    ['http://localhost:11434', 'ipv4-11434', '127.0.0.1:11434'],
    ['http://127.0.0.1', 'ipv4-80', '127.0.0.1:80'],
    ['http://[::1]:11434', 'ipv6-11434', '[::1]:11434'],
  ])('%sを接続先の鍵と待受アドレスに直す', (url, key, host) => {
    expect(serverAddress(url)).toMatchObject({ key, host });
  });
});

describe('状態', () => {
  it('何も動いていなければ停止中で、起動元は無い', async () => {
    const view = await new FakeHost().servers().describe(URL_A);
    expect(view).toEqual({ state: 'stopped', users: [] });
  });

  it('拡張機能の外で起動したサーバーは外部として扱う', async () => {
    const host = new FakeHost();
    host.listener = 0;
    const view = await host.servers().describe(URL_A);
    expect(view).toMatchObject({ state: 'running', owner: 'external' });
    expect(view.generation).toBeUndefined();
  });

  it('別のウィンドウからも、拡張機能が起動したサーバーだと分かる', async () => {
    const host = new FakeHost();
    const { generation } = await startedServer(host);
    expect(await host.servers().describe(URL_A)).toMatchObject({
      state: 'running',
      owner: 'extension',
      generation,
    });
  });

  it.each([
    [
      '同じPIDの別のプロセス',
      (host: FakeHost) => host.processes.set(100, { startTime: '9999', state: 'S' }),
    ],
    ['ゾンビ', (host: FakeHost) => host.processes.set(100, { startTime: '5100', state: 'Z' })],
    ['OSの再起動後', (host: FakeHost) => (host.bootId = 'boot-2')],
  ])('%sは、起動したサーバーとみなさない', async (_, change) => {
    const host = new FakeHost();
    const { servers } = await startedServer(host);
    change(host);
    expect(await servers.describe(URL_A)).toMatchObject({ owner: 'external' });
    host.listener = undefined;
    expect(await servers.describe(URL_A)).toMatchObject({ state: 'stopped' });
    expect(await servers.ownedUrls()).toEqual([]);
  });

  it('記録したプロセスが生きていても、別のサーバーが応答していれば外部とする', async () => {
    const host = new FakeHost();
    const { servers } = await startedServer(host);
    host.listener = 0;
    expect(await servers.describe(URL_A)).toMatchObject({ state: 'running', owner: 'external' });
  });

  it('応答が無い間は、30秒までを起動中、その後を応答なしとする', async () => {
    const host = new FakeHost();
    const { servers } = await startedServer(host);
    host.listener = undefined;
    host.clock = 1_000_000 + 29_999;
    expect(await servers.describe(URL_A)).toMatchObject({ state: 'starting' });
    host.clock = 1_000_000 + 30_000;
    expect(await servers.describe(URL_A)).toMatchObject({
      state: 'unresponsive',
      owner: 'extension',
    });
  });

  it('同じサーバーを指す別の書き方のURLで使う会話も数え、別のポートとクラウドの会話は数えない', async () => {
    const host = new FakeHost();
    host.sessions = [
      session(),
      session({ threadId: 't2', baseUrl: 'http://localhost:11434' }),
      session({ threadId: 't3', baseUrl: 'http://127.0.0.1:11435' }),
      session({ threadId: 't4', baseUrl: undefined }),
    ];
    const { users } = await host.servers().describe(URL_A);
    expect(users.map((user) => user.threadId)).toEqual(['t1', 't2']);
  });

  it('壊れた記録と、宛先が全プロセスになるPIDの記録を使わない', async () => {
    const host = new FakeHost();
    const { servers } = await startedServer(host);
    const path = join(dir, `${KEY_A}.json`);
    const valid = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    const store = new ServerRecordStore(dir);
    for (const broken of [
      '{',
      'null',
      JSON.stringify({ ...valid, pid: 1 }),
      JSON.stringify({ ...valid, pid: -100 }),
      JSON.stringify({ ...valid, baseUrl: 'http://example.com:11434' }),
      JSON.stringify({ ...valid, baseUrl: 'http://127.0.0.1:9999' }),
    ]) {
      await writeFile(path, broken);
      expect(await store.read(KEY_A)).toBeUndefined();
      expect(await servers.describe(URL_A)).toMatchObject({ owner: 'external' });
    }
  });
});

describe('起動', () => {
  it('接続先のアドレスと、クラウド機能の無効化を渡す', async () => {
    const host = new FakeHost();
    await startedServer(host);
    expect(host.spawned).toHaveLength(1);
    expect(host.spawned[0]?.executable).toBe('/opt/ollama');
    expect(host.spawned[0]?.env).toEqual({
      PATH: '/bin',
      OLLAMA_HOST: '127.0.0.1:11434',
      OLLAMA_NO_CLOUD: '1',
    });
  });

  it('文脈の上限は、設定があるときだけ渡す', async () => {
    const host = new FakeHost();
    await host.servers({ contextLength: () => 65536 }).start(URL_A);
    expect(host.spawned[0]?.env['OLLAMA_CONTEXT_LENGTH']).toBe('65536');
  });

  it('既に応答があれば起動せず、外部のサーバーのまま使う', async () => {
    const host = new FakeHost();
    host.listener = 0;
    const servers = host.servers();
    expect(await servers.start(URL_A)).toMatchObject({ ok: true });
    expect(host.spawned).toEqual([]);
    expect(await servers.describe(URL_A)).toMatchObject({ owner: 'external' });
  });

  it('同じウィンドウと別のウィンドウから同時に求めても、1つだけ起動する', async () => {
    const host = new FakeHost();
    const first = host.servers();
    const results = await Promise.all([
      first.start(URL_A),
      first.start('http://localhost:11434'),
      host.servers().start(URL_A),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(host.spawned).toHaveLength(1);
  });

  it('実行ファイルが無ければ、設定の名前を添えて失敗を返す', async () => {
    const host = new FakeHost();
    const servers = host.servers({
      locate: () => ({ ok: false, reason: 'not-found', attempted: 'ollama' }),
    });
    const result = await servers.start(URL_A);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('agent.localInference.ollamaPath');
    expect(host.spawned).toEqual([]);
  });

  it('応答の前に終了したら、エラーの行だけを見せ、記録を残さない', async () => {
    const host = new FakeHost();
    host.onSpawn = async (pid) => {
      await writeFile(
        join(dir, `${KEY_A}.log`),
        'msg="server config" env="HTTPS_PROXY:http://user:pw@proxy"\nError: listen tcp: address already in use\n',
      );
      setTimeout(() => host.exit(pid), 0);
    };
    const servers = host.servers({ delay: () => new Promise((r) => setTimeout(r, 5)) });
    const result = await servers.start(URL_A);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('Error: listen tcp: address already in use');
    expect(result.message).not.toContain('user:pw');
    expect((await readdir(dir)).filter((name) => name.endsWith('.json'))).toEqual([]);
  });

  it('起動したプロセスを特定できなければ、記録できないまま残さずに終了を求める', async () => {
    const host = new FakeHost();
    host.bootId = '';
    expect(await host.servers().start(URL_A)).toMatchObject({ ok: false });
    expect(host.signals).toEqual([[100, 'SIGTERM']]);
    expect(await readdir(dir)).not.toContain(`${KEY_A}.json`);
  });

  it('応答が無いまま時間が過ぎても止めず、次の要求で2つ目を起動しない', async () => {
    const host = new FakeHost();
    host.onSpawn = () => undefined;
    const servers = host.servers();
    expect(await servers.start(URL_A)).toMatchObject({ ok: false });
    expect(host.signals).toEqual([]);
    expect(await servers.describe(URL_A)).toMatchObject({ state: 'unresponsive' });
    await servers.start(URL_A);
    expect(host.spawned).toHaveLength(1);
  });

  it('Linux以外では起動も停止もせず、理由を返す', async () => {
    const host = new FakeHost();
    const servers = host.servers({ platform: 'darwin' });
    expect((await servers.describe(URL_A)).unsupported).toBeDefined();
    expect(await servers.start(URL_A)).toMatchObject({ ok: false });
    expect(await servers.stop(URL_A, 'g', yes)).toMatchObject({ ok: false });
    expect(host.spawned).toEqual([]);
  });
});

describe('停止', () => {
  it('使っている会話を見せて確かめてから、プロセスグループへSIGTERMを送り、記録を消す', async () => {
    const host = new FakeHost();
    const { servers, generation } = await startedServer(host);
    host.sessions = [session()];
    const confirm = vi.fn(yes);
    expect(await servers.stop(URL_A, generation, confirm)).toMatchObject({ ok: true });
    expect(confirm).toHaveBeenCalledWith([expect.objectContaining({ title: '会話1' })]);
    expect(host.signals).toEqual([[100, 'SIGTERM']]);
    expect(await servers.describe(URL_A)).toMatchObject({ state: 'stopped' });
    expect(await new ServerRecordStore(dir).list()).toEqual([]);
  });

  it('外部のサーバーは、確認も出さずに断る', async () => {
    const host = new FakeHost();
    host.listener = 0;
    const confirm = vi.fn(yes);
    expect(await host.servers().stop(URL_A, 'g', confirm)).toMatchObject({ ok: false });
    expect(confirm).not.toHaveBeenCalled();
    expect(host.signals).toEqual([]);
  });

  it('確認で取りやめたら止めない', async () => {
    const host = new FakeHost();
    const { servers, generation } = await startedServer(host);
    const result = await servers.stop(URL_A, generation, () => Promise.resolve(false));
    expect(result.message).toContain('取りやめました');
    expect(host.signals).toEqual([]);
  });

  it.each(['running', 'approvalPending', 'handoffPending', 'backgroundRunning'] as const)(
    '別のウィンドウに%sの会話があれば断り、会話名を返す',
    async (activity) => {
      const host = new FakeHost();
      const { servers, generation } = await startedServer(host);
      host.sessions = [session({ windowId: 'w2', title: '別の窓', activity })];
      const result = await servers.stop(URL_A, generation, yes);
      expect(result.ok).toBe(false);
      expect(result.message).toContain('別の窓');
      expect(host.signals).toEqual([]);
    },
  );

  it.each([
    ['会話が増えた', [session(), session({ threadId: 't2', title: '増えた会話' })], '増えた会話'],
    ['会話が動き始めた', [session({ activity: 'running' })], '会話1'],
  ])('確認の間に%sら止めない', async (_, sessions, title) => {
    const host = new FakeHost();
    const { servers, generation } = await startedServer(host);
    host.sessions = [session()];
    const result = await servers.stop(URL_A, generation, () => {
      host.sessions = sessions;
      return Promise.resolve(true);
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain(title);
    expect(host.signals).toEqual([]);
  });

  it('見ていたサーバーが起動し直されていたら止めない', async () => {
    const host = new FakeHost();
    const { servers, generation } = await startedServer(host);
    host.exit(100);
    await servers.start(URL_A);
    expect(await servers.stop(URL_A, generation, yes)).toMatchObject({ ok: false });
    expect(host.signals).toEqual([]);
  });

  it('終わらなければ強制終了せず、起動元の記録を残す', async () => {
    const host = new FakeHost();
    const { servers, generation } = await startedServer(host);
    host.onSignal = () => undefined;
    expect(await servers.stop(URL_A, generation, yes)).toMatchObject({ ok: false });
    expect(host.signals).toEqual([[100, 'SIGTERM']]);
    expect(await servers.describe(URL_A)).toMatchObject({ owner: 'extension', generation });
  });

  it.each(['終了した', 'ゾンビになった'])(
    '起動用のスクリプトだけが先に%s後も、残ったサーバーを止められる',
    async (label) => {
      const host = new FakeHost();
      const { servers, generation } = await startedServer(host);
      if (label === '終了した') {
        host.processes.delete(100);
      } else {
        host.processes.set(100, { startTime: '5100', state: 'Z' });
      }
      host.orphanGroup = 100;
      expect(await servers.describe(URL_A)).toMatchObject({ owner: 'extension', generation });
      expect(await servers.stop(URL_A, generation, yes)).toMatchObject({ ok: true });
      expect(host.signals).toEqual([[100, 'SIGTERM']]);
      expect(await servers.describe(URL_A)).toMatchObject({ state: 'stopped' });
    },
  );

  it('同じPIDが別のプロセスに使われていたら、自分のサーバーとみなさない', async () => {
    const host = new FakeHost();
    const { servers, generation } = await startedServer(host);
    host.processes.set(100, { startTime: '9999', state: 'S' });
    expect(await servers.describe(URL_A)).toMatchObject({ owner: 'external' });
    expect(await servers.stop(URL_A, generation, yes)).toMatchObject({ ok: false });
    expect(host.signals).toEqual([]);
  });

  it('接続先を特定できない会話は、動いている間だけ停止を断る理由にする', async () => {
    const host = new FakeHost();
    const { servers, generation } = await startedServer(host);
    const unknown = { baseUrl: undefined, isEndpointUnknown: true, title: '接続先不明' };
    host.sessions = [session({ ...unknown, activity: 'running' })];
    const refused = await servers.stop(URL_A, generation, yes);
    expect(refused).toMatchObject({ ok: false });
    expect(refused.message).toContain('接続先不明');
    host.sessions = [session(unknown)];
    expect(await servers.stop(URL_A, generation, yes)).toMatchObject({ ok: true });
  });

  it('確認を出している間の2つ目の停止を断る', async () => {
    const host = new FakeHost();
    const { servers, generation } = await startedServer(host);
    let second: Promise<{ ok: boolean }> | undefined;
    const first = await servers.stop(URL_A, generation, async () => {
      second = servers.stop(URL_A, generation, yes);
      await second;
      return true;
    });
    expect(first.ok).toBe(true);
    expect(await second).toMatchObject({ ok: false });
    expect(host.signals).toHaveLength(1);
  });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === 'string') {
    throw new Error('空きポートを取得できません');
  }
  return address.port;
}

describe.runIf(process.platform === 'linux')('本物のプロセス', () => {
  it.each([
    // execしないので、サーバー本体はラッパーの子になる
    ['子として動かす', (command: string) => `${command}\n`],
    ['後ろで動かして先に終わる', (command: string) => `${command} &\nsleep 1\n`],
  ])(
    'サーバーを%sスクリプトで起動しても、起動元と見分けて止める',
    async (_, script) => {
      const server = join(dir, 'fake.cjs');
      const executable = join(dir, 'ollama');
      await writeFile(
        server,
        `const [host, port] = process.env.OLLAMA_HOST.split(':');
require('node:http').createServer((_, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ version: '0.0.0' }));
}).listen(Number(port), host);`,
      );
      await writeFile(executable, `#!/bin/sh\n${script(`"${process.execPath}" "${server}" "$@"`)}`);
      await chmod(executable, 0o755);
      const baseUrl = `http://127.0.0.1:${await freePort()}`;
      const recordDir = join(dir, 'records');
      const servers = new InferenceServers({
        dir: recordDir,
        locate: () => ({ ok: true, path: executable, source: 'setting' }),
        contextLength: () => undefined,
        sessions: () => [],
      });
      expect(await servers.start(baseUrl)).toMatchObject({ ok: true });
      // 先に終わるスクリプトが終わるまで待つ
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const view = await servers.describe(baseUrl);
      expect(view).toMatchObject({ state: 'running', owner: 'extension' });
      expect((await stat(recordDir)).mode & 0o777).toBe(0o700);
      const log = join(recordDir, `${serverAddress(baseUrl).key}.log`);
      expect((await stat(log)).mode & 0o777).toBe(0o600);

      expect(await servers.stop(baseUrl, view.generation ?? '', yes)).toMatchObject({ ok: true });
      expect(await servers.describe(baseUrl)).toMatchObject({ state: 'stopped' });
    },
    30_000,
  );
});
