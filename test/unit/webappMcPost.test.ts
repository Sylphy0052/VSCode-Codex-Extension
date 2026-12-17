import { randomUUID } from 'node:crypto';
import { request, type IncomingMessage } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

// ブラウザー版MCの送信の操作IDとストリームの上限（Issue #2565）。webapp/server.js を実際に立てて確かめる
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

const key = 'd'.repeat(64);
const client = 'e'.repeat(32);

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

function open(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, resolve);
    req.on('error', reject);
    req.end(body);
  });
}

async function text(res: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

describe('/api/mc/post の操作IDと、ストリームの上限（Issue #2565）', () => {
  let stop: (() => void) | undefined;
  afterEach(() => {
    stop?.();
    stop = undefined;
  });

  async function start() {
    // 型なしのESMなので、名前を変数にして読み、型を付け直す（webappConnect.test.tsと同じ）
    const name = 'server';
    const { makeServer, createListener, webAddress, proof } = (await import(
      `../../webapp/${name}.js`
    )) as unknown as ServerModule;
    const port = await freePort();
    const received: unknown[] = [];
    let push: ((message: unknown) => boolean) | undefined;
    let markClosed: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => (markClosed = resolve));
    const missionControl = {
      open(send: (message: unknown) => boolean) {
        push = send;
        return { receive: (data: unknown) => received.push(data), close: () => markClosed() };
      },
    };
    const listener = createListener();
    makeServer({ port, key, missionControl }, listener);
    await new Promise<void>((resolve) => listener.listen(port, '127.0.0.1', resolve));
    stop = () => {
      listener.close();
      listener.closeAllConnections();
    };
    const { host, origin } = webAddress(port, key);
    const secret = proof(key, 'client:' + client);
    const health = await open(port, 'GET', '/health?nonce=' + 'f'.repeat(32), {
      Host: host,
      'X-Mission-Client': client,
    });
    const instance = String(health.headers['x-mission-instance']);
    await text(health);
    const sign = (method: string, path: string, body = '') => {
      const nonce = String(Date.now()) + '.' + randomUUID();
      return 'MC ' + nonce + '.' + proof(secret, [instance, nonce, method, path, body].join('\n'));
    };
    const base = { Host: host, 'X-Mission-Control': '1', 'X-Mission-Client': client };
    const stream = await open(port, 'GET', '/api/mc/stream', {
      ...base,
      Authorization: sign('GET', '/api/mc/stream'),
    });
    const post = async (message: unknown, op?: string) => {
      const body = JSON.stringify(message);
      const res = await open(
        port,
        'POST',
        '/api/mc/post',
        {
          ...base,
          Origin: origin,
          'Content-Type': 'application/json',
          Authorization: sign('POST', '/api/mc/post', body),
          ...(op === undefined ? {} : { 'X-Mission-Op': op }),
        },
        body,
      );
      return { status: res.statusCode, body: JSON.parse(await text(res)) as unknown };
    };
    return { stream, post, received, closed, push: (message: unknown) => push?.(message) };
  }

  it('同じ操作IDの2回目は実行せず、処理済みとして返す', async () => {
    const { post, received } = await start();
    const op = randomUUID();
    const message = { type: 'setPref', seq: 1 };

    expect(await post(message, op)).toEqual({ status: 200, body: { ok: true } });
    expect(await post(message, op)).toEqual({ status: 200, body: { ok: true, duplicate: true } });
    expect(received).toHaveLength(1);

    // 別の操作ID・操作IDなし・形式違いのIDは、それぞれ実行する
    await post(message, randomUUID());
    await post(message);
    await post(message, 'not-a-uuid');
    await post(message, 'not-a-uuid');
    expect(received).toHaveLength(5);
  });

  it('画面が読まずに溜まり続けたら、ストリームを切る', async () => {
    const { stream, push, closed } = await start();
    // 画面が読まない状態にする（受け取った分を読み進めない）
    stream.pause();
    let isClosed = false;
    void closed.then(() => (isClosed = true));
    const chunk = 'x'.repeat(1024 * 1024);
    let writes = 0;
    while (!isClosed && writes < 64) {
      push({ type: 'big', chunk });
      writes += 1;
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(isClosed).toBe(true);
    // 切れた後の送信は書かない
    expect(push({ type: 'big', chunk })).toBe(false);
    stream.destroy();
  });
});
