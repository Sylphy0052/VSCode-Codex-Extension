import { randomUUID } from 'node:crypto';
import { request, type IncomingMessage } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
    const sign = (method: string, path: string, body = '', op?: string) => {
      const nonce = String(Date.now()) + '.' + randomUUID();
      const parts = [instance, nonce, method, path, body, ...(op === undefined ? [] : [op])];
      return 'MC ' + nonce + '.' + proof(secret, parts.join('\n'));
    };
    const base = { Host: host, 'X-Mission-Control': '1', 'X-Mission-Client': client };
    const stream = await open(port, 'GET', '/api/mc/stream', {
      ...base,
      Authorization: sign('GET', '/api/mc/stream'),
    });
    /** `signedOp`は署名に含める操作ID（既定は送る操作IDと同じ。nullで含めない）。`from`は送り手のclient。 */
    const post = async (
      message: unknown,
      op?: string,
      { signedOp = op, from = client }: { signedOp?: string | null; from?: string } = {},
    ) => {
      const body = JSON.stringify(message);
      const res = await open(
        port,
        'POST',
        '/api/mc/post',
        {
          ...base,
          'X-Mission-Client': from,
          Origin: origin,
          'Content-Type': 'application/json',
          Authorization: sign('POST', '/api/mc/post', body, signedOp ?? undefined),
          ...(op === undefined ? {} : { 'X-Mission-Op': op }),
        },
        body,
      );
      const raw = await text(res);
      return {
        status: res.statusCode,
        body: raw === '' ? undefined : (JSON.parse(raw) as unknown),
      };
    };
    return { stream, post, received, closed, push: (message: unknown) => push?.(message) };
  }

  const message = { type: 'setPref', seq: 1 };

  it('同じ操作IDの2回目は実行せず、処理済みとして返す', async () => {
    const { post, received } = await start();
    const op = randomUUID();

    expect(await post(message, op)).toEqual({ status: 200, body: { ok: true } });
    expect(await post(message, op)).toEqual({ status: 200, body: { ok: true, duplicate: true } });
    expect(received).toHaveLength(1);

    // 別の操作ID・操作IDなしは、それぞれ実行する
    await post(message, randomUUID());
    await post(message);
    await post(message);
    expect(received).toHaveLength(4);
  });

  it('64KBを超える操作は、画像を添えた送信だけ受ける（Issue #2717）', async () => {
    const { post, received } = await start();
    const attachments = [{ name: '図.png', dataUrl: 'x'.repeat(70_000) }];
    const send = { type: 'antigravityControl', seq: 1, action: 'send', text: '指示' };

    expect((await post({ ...send, attachments })).status).toBe(200);
    expect(
      (await post({ type: 'control', seq: 2, action: 'sendWithAttachments', attachments })).status,
    ).toBe(200);
    expect(received).toHaveLength(2);

    // 添付の無い長い本文と、送信以外の操作は、これまでどおり断る
    expect((await post({ ...send, text: 'x'.repeat(70_000) })).status).toBe(413);
    expect((await post({ ...send, text: 'x'.repeat(70_000), attachments: [] })).status).toBe(413);
    expect((await post({ ...send, action: 'reveal', attachments })).status).toBe(413);
    expect(received).toHaveLength(2);
  });

  it('形の違う操作IDは400で、実行しない', async () => {
    const { post, received } = await start();
    expect((await post(message, 'not-a-uuid')).status).toBe(400);
    expect(received).toHaveLength(0);
  });

  it('署名に含まない操作IDは401で、実行しない（別の処理済みIDへの差し替えを防ぐ）', async () => {
    const { post, received } = await start();
    const op = randomUUID();
    expect((await post(message, op, { signedOp: randomUUID() })).status).toBe(401);
    expect((await post(message, op, { signedOp: null })).status).toBe(401);
    expect(received).toHaveLength(0);
  });

  it('409で届かなかった操作は処理済みにしない', async () => {
    const { post, received } = await start();
    const op = randomUUID();
    expect((await post(message, op, { from: 'a'.repeat(32) })).status).toBe(409);
    expect(await post(message, op)).toEqual({ status: 200, body: { ok: true } });
    expect(received).toHaveLength(1);
  });

  it('操作IDは10分で忘れる', async () => {
    const { post, received } = await start();
    const op = randomUUID();
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now');
    try {
      spy.mockReturnValue(now);
      await post(message, op);
      spy.mockReturnValue(now + 10 * 60 * 1000 + 1);
      // 署名の時刻も進める（`sign`は`Date.now`を使う）
      expect(await post(message, op)).toEqual({ status: 200, body: { ok: true } });
    } finally {
      spy.mockRestore();
    }
    expect(received).toHaveLength(2);
  });

  it('覚える操作IDは1000件までで、古いものから忘れる', async () => {
    const { post, received } = await start();
    const first = randomUUID();
    await post(message, first);
    for (let i = 0; i < 1000; i++) await post(message, randomUUID());
    expect(await post(message, first)).toEqual({ status: 200, body: { ok: true } });
    expect(received).toHaveLength(1002);
  }, 30000);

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
