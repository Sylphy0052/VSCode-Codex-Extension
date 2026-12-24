import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect as connectSocket, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import vm from 'node:vm';

// webapp/*.js は型なしのESMなので、await import で読んで型を付け直す（integrationFixtureGuards.test.tsと同じ）
interface PassphraseModule {
  createPassphrases(now?: () => number): {
    register(hash: string): boolean;
    consume(value: unknown): boolean;
  };
  hashPassphrase(value: string): string;
  PASSPHRASE_TTL_MS: number;
}
interface ServerModule {
  makeServer(options: Record<string, unknown>, listener: unknown): unknown;
  createListener(): {
    listen(port: number, host: string, cb: () => void): void;
    close(): void;
    closeAllConnections(): void;
  };
  webAddress(port: number, key?: string): URL;
  proof(key: string, text: string): string;
}
interface HostModule {
  attach(options: Record<string, unknown>): {
    ready: Promise<unknown>;
    show(): Promise<unknown>;
    dispose(): void;
  };
}
const load = async <T>(name: string): Promise<T> =>
  (await import(`../../webapp/${name}.js`)) as unknown as T;

const key = 'd'.repeat(64);
const hex = (char: string, length: number) => char.repeat(length);

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

function listening(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connectSocket({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

function send(
  port: number,
  host: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, method, path, headers: { Host: host, ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('合言葉の登録簿（#2553）', () => {
  it('登録した合言葉は1回だけ使える', async () => {
    const { createPassphrases, hashPassphrase } = await load<PassphraseModule>('passphrase');
    const book = createPassphrases();
    const phrase = hex('a', 64);
    expect(book.register(hashPassphrase(phrase))).toBe(true);
    expect(book.consume(phrase)).toBe(true);
    expect(book.consume(phrase)).toBe(false);
  });

  it('未登録・形式違反・期限切れは使えない', async () => {
    const { createPassphrases, hashPassphrase, PASSPHRASE_TTL_MS } =
      await load<PassphraseModule>('passphrase');
    let now = 1000;
    const book = createPassphrases(() => now);
    const phrase = hex('b', 64);
    expect(book.consume(phrase)).toBe(false);
    expect(book.consume('short')).toBe(false);
    expect(book.consume(undefined)).toBe(false);
    book.register(hashPassphrase(phrase));
    now += PASSPHRASE_TTL_MS;
    expect(book.consume(phrase)).toBe(false);
  });

  it('同じハッシュの再登録で期限は延びない', async () => {
    const { createPassphrases, hashPassphrase, PASSPHRASE_TTL_MS } =
      await load<PassphraseModule>('passphrase');
    let now = 0;
    const book = createPassphrases(() => now);
    const phrase = hex('c', 64);
    book.register(hashPassphrase(phrase));
    now = PASSPHRASE_TTL_MS - 1;
    book.register(hashPassphrase(phrase));
    now = PASSPHRASE_TTL_MS;
    expect(book.consume(phrase)).toBe(false);
  });

  it('使い終わったハッシュは再登録できない', async () => {
    const { createPassphrases, hashPassphrase } = await load<PassphraseModule>('passphrase');
    const book = createPassphrases();
    const phrase = hex('d', 64);
    book.register(hashPassphrase(phrase));
    book.consume(phrase);
    expect(book.register(hashPassphrase(phrase))).toBe(false);
  });

  it('未使用の登録は16件まで', async () => {
    const { createPassphrases, hashPassphrase } = await load<PassphraseModule>('passphrase');
    const book = createPassphrases();
    for (let i = 0; i < 16; i++) expect(book.register(hashPassphrase(String(i)))).toBe(true);
    expect(book.register(hashPassphrase('extra'))).toBe(false);
  });
});

describe('/api/connectの合言葉（#2553）', () => {
  let stop: (() => void) | undefined;
  afterEach(() => {
    stop?.();
    stop = undefined;
  });

  async function start() {
    const { makeServer, createListener, webAddress, proof } = await load<ServerModule>('server');
    const port = await freePort();
    const listener = createListener();
    makeServer({ port, key }, listener);
    await new Promise<void>((resolve) => listener.listen(port, '127.0.0.1', resolve));
    stop = () => {
      listener.close();
      listener.closeAllConnections();
    };
    const { host, origin } = webAddress(port, key);
    const loopback = '127.0.0.1:' + port;
    const { hashPassphrase } = await load<PassphraseModule>('passphrase');
    const register = (phrase: string, signKey = key) => {
      const hash = hashPassphrase(phrase);
      const stamp = String(Date.now());
      return send(
        port,
        loopback,
        'POST',
        '/api/passphrase',
        {
          'Content-Type': 'application/json',
          Authorization:
            'MC-REGISTER ' + stamp + '.' + proof(signKey, 'passphrase:' + stamp + ':' + hash),
        },
        JSON.stringify({ hash }),
      );
    };
    const connect = (body?: unknown) =>
      send(
        port,
        host,
        'POST',
        '/api/connect',
        { 'X-Mission-Control': '1', Origin: origin, 'Content-Type': 'application/json' },
        body === undefined ? undefined : JSON.stringify(body),
      );
    return { register, connect, port };
  }

  it('合言葉なしは401で、鍵を出さない', async () => {
    const { connect } = await start();
    expect((await connect()).status).toBe(401);
    expect((await connect({ passphrase: hex('e', 64) })).status).toBe(401);
  });

  it('登録した合言葉で1回だけ鍵を受け取れる', async () => {
    const { register, connect } = await start();
    const phrase = hex('1', 64);
    expect((await register(phrase)).status).toBe(204);
    const first = await connect({ passphrase: phrase });
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body)).toMatchObject({
      client: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
    expect((await connect({ passphrase: phrase })).status).toBe(401);
  });

  it('鍵の証明が違う登録は401で、その合言葉は使えない', async () => {
    const { register, connect } = await start();
    const phrase = hex('2', 64);
    expect((await register(phrase, hex('f', 64))).status).toBe(401);
    expect((await connect({ passphrase: phrase })).status).toBe(401);
  });

  it('登録の経路はループバックのHostからだけ受ける', async () => {
    const { webAddress } = await load<ServerModule>('server');
    const { port } = await start();
    const response = await send(
      port,
      webAddress(port, key).host,
      'POST',
      '/api/passphrase',
      { 'Content-Type': 'application/json', 'X-Mission-Control': '1' },
      JSON.stringify({ hash: hex('3', 64) }),
    );
    expect(response.status).not.toBe(204);
  });

  it('使い終わった合言葉は、同じ署名の再送でも登録し直せない', async () => {
    const { register, connect } = await start();
    const phrase = hex('4', 64);
    expect((await register(phrase)).status).toBe(204);
    expect((await connect({ passphrase: phrase })).status).toBe(200);
    expect((await register(phrase)).status).toBe(429);
    expect((await connect({ passphrase: phrase })).status).toBe(401);
  });
});

describe('地球儀ボタンのURL（#2553）', () => {
  it('開くURLの#の合言葉で、1回だけ接続できる', async () => {
    const { attach } = await load<HostModule>('host');
    const { webAddress } = await load<ServerModule>('server');
    const port = await freePort();
    const storage = mkdtempSync(join(tmpdir(), 'mc-passphrase-'));
    const opened: string[] = [];
    const warn = vi.fn();
    const host = attach({
      port,
      storage,
      openBrowser: async (address: string) => {
        opened.push(address);
        return true;
      },
      warn,
      manual: true,
    });
    try {
      await host.ready;
      expect(warn).not.toHaveBeenCalled();
      expect(opened).toHaveLength(1);
      const url = new URL(opened[0] as string);
      expect(url.pathname).toBe('/');
      const phrase = url.hash.slice(1);
      expect(phrase).toMatch(/^[a-f0-9]{64}$/);
      const connect = () =>
        send(
          port,
          url.host,
          'POST',
          '/api/connect',
          {
            'X-Mission-Control': '1',
            Origin: url.origin,
            'Content-Type': 'application/json',
          },
          JSON.stringify({ passphrase: phrase }),
        );
      expect((await connect()).status).toBe(200);
      expect((await connect()).status).toBe(401);
      expect(webAddress(port).host).toBe('127.0.0.1:' + port);
    } finally {
      host.dispose();
      rmSync(storage, { recursive: true, force: true });
    }
  });
});

describe('配信担当の引き継ぎ（#2571）', () => {
  it('ブラウザーの起動が終わらなくても、待機側は配信担当の終了後に引き継ぐ', async () => {
    const { attach } = await load<HostModule>('host');
    const port = await freePort();
    const storage = mkdtempSync(join(tmpdir(), 'mc-takeover-'));
    const warn = vi.fn();
    const owner = attach({ port, storage, openBrowser: async () => true, warn });
    let standby: ReturnType<HostModule['attach']> | undefined;
    try {
      await owner.ready;
      // 地球儀ボタン相当。デスクトップ環境の無いLinuxでは、VS Codeのブラウザー起動が返らない。
      const opened = vi.fn(() => new Promise<boolean>(() => undefined));
      standby = attach({ port, storage, openBrowser: opened, warn, manual: true });
      await standby.ready;
      expect(opened).toHaveBeenCalledTimes(1);
      owner.dispose();
      await vi.waitFor(async () => expect(await listening(port)).toBe(true), {
        timeout: 10000,
        interval: 200,
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      owner.dispose();
      standby?.dispose();
      rmSync(storage, { recursive: true, force: true });
    }
  }, 15000);
});

// 別のウィンドウ（別の拡張ホスト）の代わりに、開く操作をした配信担当を動かすスクリプト。
// 引数は順に、host.jsのURL・ポート・保存先。
const OWNER_SCRIPT = `
  const [, url, port, storage] = process.argv;
  const { attach } = await import(url);
  const host = attach({
    port: Number(port),
    storage,
    openBrowser: async () => true,
    warn: (message) => console.error(message),
    manual: true,
    passive: true,
  });
  await host.ready;
  console.log('ready');
`;

describe.concurrent('開く操作まで起動しない（#2829）', () => {
  // 待機の確認の間隔（webapp/host.jsのRECHECK_MS、4秒）を1回またぐ長さ
  const PAST_RECHECK_MS = 4600;
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const ticketOf = (storage: string, port: number) => join(storage, `mission-web-${port}.key`);
  const members = (storage: string, port: number) =>
    readdirSync(storage).filter((name) => name.startsWith(`mission-web-${port}.member-`));

  // このdescribeのテストは同時に動き、開く操作まで待ち受けないものもある。
  // 空きを探すだけだと、まだ待ち受けていないテストと同じポートに当たりうるので、配った番号を控えて避ける。
  const handedOut = new Set<number>();
  async function nextPort(): Promise<number> {
    for (;;) {
      const port = await freePort();
      if (handedOut.has(port)) continue;
      handedOut.add(port);
      return port;
    }
  }

  // 開く操作をしていないウィンドウ（設定`webAutoStart`がオフ）を1つ用意する
  async function prepare() {
    const { attach } = await load<HostModule>('host');
    const port = await nextPort();
    const storage = mkdtempSync(join(tmpdir(), 'mc-on-demand-'));
    const openBrowser = vi.fn(async (_address: string) => true);
    const warn = vi.fn();
    const log = vi.fn((_message: string) => undefined);
    return {
      port,
      storage,
      openBrowser,
      warn,
      log,
      open: (target = storage) =>
        attach({ port, storage: target, openBrowser, warn, log, passive: true }),
    };
  }

  // 参加記録の生存判定はPIDで行うので、強制終了は別のプロセスでしか再現できない
  async function spawnOwner(port: number, storage: string): Promise<ChildProcess> {
    const url = pathToFileURL(join(__dirname, '../../webapp/host.js')).href;
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', OWNER_SCRIPT, url, String(port), storage],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise<void>((resolve, reject) => {
      child.stdout?.once('data', () => resolve());
      child.once('error', reject);
      child.once('exit', (code, signal) =>
        reject(new Error('配信担当のプロセスが準備の前に終了した: ' + String(code ?? signal))),
      );
    });
    return child;
  }

  async function kill(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }

  // 待機側と同じ照合（/health）で、ポートの配信担当が`ticket`の鍵を持つことを確かめ、その識別子を返す
  async function verifiedOwner(port: number, ticket: string): Promise<string> {
    const { proof, webAddress } = await load<ServerModule>('server');
    const nonce = randomBytes(16).toString('hex');
    const response = await fetch(webAddress(port).origin + '/health?nonce=' + nonce);
    const instance = response.headers.get('X-Mission-Instance') ?? '';
    expect(await response.json()).toBe(proof(ticket, 'owner:' + instance + ':' + nonce));
    return instance;
  }

  it('起動しただけでは、確認を重ねても待ち受けず、ブラウザーを開かず、保存先に何も作らない', async () => {
    const { port, storage, openBrowser, warn, log, open } = await prepare();
    const host = open();
    try {
      await host.ready;
      await sleep(PAST_RECHECK_MS);
      expect(await listening(port)).toBe(false);
      expect(openBrowser).not.toHaveBeenCalled();
      expect(readdirSync(storage)).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      host.dispose();
      rmSync(storage, { recursive: true, force: true });
    }
  }, 15000);

  it('ウィンドウがすべて無くなった後は、鍵と参加記録が残っていても、開く操作まで起動しない', async () => {
    const { port, storage, openBrowser, warn, log, open } = await prepare();
    let host: ReturnType<HostModule['attach']> | undefined;
    try {
      // 前の世代を別のプロセスで始めて強制終了する。鍵と、そのプロセスの参加記録が保存先に残る
      await kill(await spawnOwner(port, storage));
      const left = readdirSync(storage).sort();
      expect(left).toContain(`mission-web-${port}.key`);
      expect(members(storage, port)).toHaveLength(1);
      host = open();
      await host.ready;
      expect(await listening(port)).toBe(false);
      expect(openBrowser).not.toHaveBeenCalled();
      expect(readdirSync(storage).sort()).toEqual(left);
      await host.show();
      expect(await listening(port)).toBe(true);
      expect(openBrowser).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      host?.dispose();
      rmSync(storage, { recursive: true, force: true });
    }
  }, 15000);

  it('開く操作で初めて起動し、ブラウザーを1回開く。もう一度の開く操作は、同じ鍵のまま開き直す', async () => {
    const { port, storage, openBrowser, warn, open } = await prepare();
    const host = open();
    try {
      await host.ready;
      expect(await listening(port)).toBe(false);
      await host.show();
      expect(await listening(port)).toBe(true);
      expect(openBrowser).toHaveBeenCalledTimes(1);
      const ticket = readFileSync(ticketOf(storage, port), 'utf8');
      await host.show();
      expect(openBrowser).toHaveBeenCalledTimes(2);
      expect(readFileSync(ticketOf(storage, port), 'utf8')).toBe(ticket);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      host.dispose();
      rmSync(storage, { recursive: true, force: true });
    }
  });

  it('待機の確認の直後に開く操作をしても、取りこぼさずに起動する', async () => {
    const { port, storage, openBrowser, warn, open } = await prepare();
    const host = open();
    try {
      // `ready`を待たずに押す（拡張の読み込みの直後や、4秒ごとの確認の直後に当たる）。
      // 動いているWebUIが無いときの確認は同期で終わる。確認を進行中の処理として扱う作りにすると、
      // ここで開く操作が確認に合流し、起動しないまま終わる
      await host.show();
      expect(await listening(port)).toBe(true);
      expect(openBrowser).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      host.dispose();
      rmSync(storage, { recursive: true, force: true });
    }
  });

  it('別のウィンドウの配信に加わる途中で開く操作をしても、取りこぼさずにブラウザーを1回開く', async () => {
    const { webAddress } = await load<ServerModule>('server');
    const { port, storage, openBrowser, warn, open } = await prepare();
    let other: ChildProcess | undefined;
    let host: ReturnType<HostModule['attach']> | undefined;
    try {
      other = await spawnOwner(port, storage);
      const ticket = readFileSync(ticketOf(storage, port), 'utf8');
      const owner = await verifiedOwner(port, ticket);
      // 最初の確認で世代に加わり、配信担当の照合（非同期）が始まる。その結果を待たずに押す
      host = open();
      await host.show();
      expect(openBrowser).toHaveBeenCalledTimes(1);
      // 開くのは、別のウィンドウが配信しているWebUI。このウィンドウは配信を始めていない
      const opened = new URL(String(openBrowser.mock.calls[0]?.[0]));
      expect(opened.origin).toBe(webAddress(port, ticket).origin);
      expect(await verifiedOwner(port, ticket)).toBe(owner);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      host?.dispose();
      if (other) await kill(other);
      rmSync(storage, { recursive: true, force: true });
    }
  }, 15000);

  it('動いているWebUIが無いときに開く操作が失敗したら、警告を出し、ポートが空いても自分からは起動せず、参加記録を残さない', async () => {
    const { port, storage, openBrowser, warn, open } = await prepare();
    // 別のアプリがポートを使っている
    const occupant = createNetServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => occupant.listen(port, '127.0.0.1', resolve));
    const host = open();
    try {
      await host.show();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(readdirSync(storage)).toEqual([]);
      await new Promise<void>((resolve) => occupant.close(() => resolve()));
      await sleep(PAST_RECHECK_MS);
      expect(await listening(port)).toBe(false);
      expect(openBrowser).not.toHaveBeenCalled();
      expect(readdirSync(storage)).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      // 押し直せば起動する
      await host.show();
      expect(await listening(port)).toBe(true);
      expect(openBrowser).toHaveBeenCalledTimes(1);
    } finally {
      host.dispose();
      occupant.close();
      rmSync(storage, { recursive: true, force: true });
    }
  }, 20000);

  it('別のプロセスが始めた配信に、ブラウザーを開かずに待機で加わり、強制終了の後に同じ鍵で引き継ぐ', async () => {
    const { port, storage, openBrowser, warn, open } = await prepare();
    const host = open();
    let other: ChildProcess | undefined;
    try {
      await host.ready;
      other = await spawnOwner(port, storage);
      const ticket = readFileSync(ticketOf(storage, port), 'utf8');
      const first = await verifiedOwner(port, ticket);
      // 次の確認（4秒以内）で、このプロセスの参加記録ができる
      await vi.waitFor(
        () =>
          expect(
            members(storage, port).filter((name) => name.includes(`.${process.pid}.`)),
          ).toHaveLength(1),
        { timeout: 8000, interval: 200 },
      );
      expect(openBrowser).not.toHaveBeenCalled();
      // 強制終了では終了処理が走らず、配信担当の参加記録が残る。待機側はPIDの生存で見分ける
      await kill(other);
      await vi.waitFor(async () => expect(await verifiedOwner(port, ticket)).not.toBe(first), {
        timeout: 10000,
        interval: 200,
      });
      expect(readFileSync(ticketOf(storage, port), 'utf8')).toBe(ticket);
      expect(openBrowser).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      host.dispose();
      if (other) await kill(other);
      rmSync(storage, { recursive: true, force: true });
    }
  }, 30000);

  // 鍵と生きた参加者はあるが、ポートの相手が照合に応えない（配信担当が応答しない）状態を作る。
  // 参加記録の名前は`webapp/host.js`の書式に合わせる。合っていなければ待機に加われず、下のテストは通らない
  async function unresponsiveOwner(port: number, storage: string) {
    const { proof } = await load<ServerModule>('server');
    const ticket = hex('e', 64);
    const record = `mission-web-${port}.member-${proof(ticket, 'standby').slice(0, 32)}.${process.pid}.other-window`;
    writeFileSync(ticketOf(storage, port), ticket, { mode: 0o600 });
    writeFileSync(join(storage, record), '');
    const silent = createNetServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => silent.listen(port, '127.0.0.1', resolve));
    return {
      ticket,
      // 配信担当がポートを手放す。何度呼んでもよい
      release: () =>
        new Promise<void>((resolve) => {
          if (silent.listening) silent.close(() => resolve());
          else resolve();
        }),
    };
  }

  it('動いているWebUIがあるのに開く操作が失敗しても、待機から抜けず、ポートが空いたら同じ鍵で引き継ぐ', async () => {
    const { port, storage, openBrowser, warn, log, open } = await prepare();
    const { ticket, release } = await unresponsiveOwner(port, storage);
    const host = open();
    try {
      // 最初の確認で待機に加わる。引き継げないこと（ポートが使用中）は、今までの待機と同じく1回だけ警告する
      await host.ready;
      expect(members(storage, port)).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
      // 開く操作の失敗は、そのたびに警告する。待機からは抜けない
      await host.show();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(members(storage, port)).toHaveLength(2);
      expect(openBrowser).not.toHaveBeenCalled();
      // 配信担当がポートを手放したら、次の確認で引き継ぐ。押していないので、ブラウザーは開かない
      await release();
      await vi.waitFor(async () => expect(await listening(port)).toBe(true), {
        timeout: 8000,
        interval: 200,
      });
      await verifiedOwner(port, ticket);
      expect(readFileSync(ticketOf(storage, port), 'utf8')).toBe(ticket);
      expect(openBrowser).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(log).not.toHaveBeenCalled();
    } finally {
      host.dispose();
      await release();
      rmSync(storage, { recursive: true, force: true });
    }
  }, 20000);

  it('待機に加わる前の開く操作が失敗しても、動いているWebUIがあれば、次の確認を待たずに待機に加わる', async () => {
    const { port, storage, openBrowser, warn, open } = await prepare();
    const host = open();
    let release: (() => Promise<void>) | undefined;
    try {
      // 保存先が空の間は待機に加わらない。その後に別のウィンドウの配信が始まり、次の確認（4秒後）より前に押す
      await host.ready;
      ({ release } = await unresponsiveOwner(port, storage));
      await host.show();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(members(storage, port)).toHaveLength(2);
      expect(openBrowser).not.toHaveBeenCalled();
    } finally {
      host.dispose();
      await release?.();
      rmSync(storage, { recursive: true, force: true });
    }
  }, 15000);

  it('待機に加わる途中の開く操作が失敗したら、警告を1回出し、待機から抜けない', async () => {
    const { port, storage, openBrowser, warn, log, open } = await prepare();
    const { release } = await unresponsiveOwner(port, storage);
    const host = open();
    try {
      // 最初の確認で加わった直後、引き継ぎの試み（非同期）が終わる前に押す
      await host.show();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalled();
      expect(members(storage, port)).toHaveLength(2);
      expect(openBrowser).not.toHaveBeenCalled();
    } finally {
      host.dispose();
      await release();
      rmSync(storage, { recursive: true, force: true });
    }
  }, 15000);

  it('待機の確認で保存先を読めないときは、警告せずにログへ1回だけ書き、開く操作をしたときに警告する。直れば起動できる', async () => {
    const { port, storage, openBrowser, warn, log, open } = await prepare();
    // 保存先の場所に通常のファイルがあり、鍵を読めない
    const broken = join(storage, 'not-a-directory');
    writeFileSync(broken, '');
    const host = open(broken);
    try {
      await host.ready;
      await sleep(PAST_RECHECK_MS);
      // 確認を2回重ねても、同じ原因は1回だけ書く。原因のコード（ENOTDIRなど）を添える
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]?.[0]).toMatch(/（E[A-Z]+）$/);
      expect(warn).not.toHaveBeenCalled();
      await host.show();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledTimes(1);
      expect(openBrowser).not.toHaveBeenCalled();
      expect(await listening(port)).toBe(false);
      // 保存先が直れば、押し直して起動できる
      rmSync(broken);
      mkdirSync(broken);
      await host.show();
      expect(await listening(port)).toBe(true);
      expect(openBrowser).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      host.dispose();
      rmSync(storage, { recursive: true, force: true });
    }
  }, 15000);
});

describe('共通の接続部品mc-connect.js（#2553）', () => {
  const source = readFileSync(join(__dirname, '../../webapp/public/mc-connect.js'), 'utf8');

  function setup(hash: string, saved?: string, status = 200) {
    const store = new Map<string, string>(saved ? [['mission-control-connection', saved]] : []);
    const fetchMock = vi.fn(async () =>
      status === 200
        ? new Response(JSON.stringify({ client: hex('a', 32), secret: hex('b', 64) }))
        : new Response(null, { status }),
    );
    const replaceState = vi.fn();
    const win: Record<string, unknown> = {};
    vm.runInNewContext(source, {
      window: win,
      location: { hash, pathname: '/', search: '' },
      history: { replaceState },
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
      fetch: fetchMock,
      AbortSignal,
      JSON,
      Error,
    });
    const api = win.missionConnect as {
      connect(): Promise<{ client: string; secret: string }>;
      forget(): void;
      UnauthorizedError: new () => Error;
    };
    return { api, store, fetchMock, replaceState };
  }

  it('#の合言葉でつなぎ、アドレス欄から消し、接続を保存する', async () => {
    const { api, store, fetchMock, replaceState } = setup('#' + hex('c', 64));
    await expect(api.connect()).resolves.toEqual({ client: hex('a', 32), secret: hex('b', 64) });
    expect(replaceState).toHaveBeenCalledWith(null, '', '/');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.get('mission-control-connection')).toContain(hex('a', 32));
  });

  it('保存済みの接続があれば、合言葉も通信も要らない', async () => {
    const saved = JSON.stringify({ client: hex('a', 32), secret: hex('b', 64) });
    const { api, fetchMock } = setup('', saved);
    await expect(api.connect()).resolves.toMatchObject({ client: hex('a', 32) });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('保存済みの接続があっても、#は消し、新しい合言葉で接続し直す', async () => {
    const saved = JSON.stringify({ client: hex('1', 32), secret: hex('2', 64) });
    const { api, fetchMock, replaceState } = setup('#' + hex('c', 64), saved);
    await expect(api.connect()).resolves.toMatchObject({ client: hex('a', 32) });
    expect(replaceState).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('合言葉が無ければ通信せず、案内用のエラーにする', async () => {
    const { api, fetchMock } = setup('');
    await expect(api.connect()).rejects.toBeInstanceOf(api.UnauthorizedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('401は案内用のエラーにして、接続を保存しない', async () => {
    const { api, store } = setup('#' + hex('c', 64), undefined, 401);
    await expect(api.connect()).rejects.toBeInstanceOf(api.UnauthorizedError);
    expect(store.size).toBe(0);
  });

  it('forget で保存を消す', () => {
    const saved = JSON.stringify({ client: hex('a', 32), secret: hex('b', 64) });
    const { api, store } = setup('', saved);
    api.forget();
    expect(store.size).toBe(0);
  });
});
