import { connect } from 'node:net';
import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { startDenyProxy, type DenyProxy } from '../../src/localInference/denyProxy';

let proxy: DenyProxy | undefined;

afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
});

function portOf(url: string): number {
  return Number(new URL(url).port);
}

/** 生のソケットで送り、閉じられるまでの応答をすべて読む。 */
function rawExchange(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(text));
    let received = '';
    socket.on('data', (chunk) => (received += chunk.toString()));
    socket.on('close', () => resolve(received));
    socket.on('error', reject);
  });
}

describe('startDenyProxy', () => {
  it('ループバックだけで待ち受ける', async () => {
    proxy = await startDenyProxy(() => undefined);
    expect(proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('HTTPSのトンネル（CONNECT）を張らずに403で断り、接続先を知らせる', async () => {
    const attempts: string[] = [];
    proxy = await startDenyProxy((target) => attempts.push(target));
    const reply = await rawExchange(
      portOf(proxy.url),
      'CONNECT play.googleapis.com:443 HTTP/1.1\r\nHost: play.googleapis.com:443\r\n\r\n',
    );
    expect(reply).toMatch(/^HTTP\/1\.1 403/);
    expect(attempts).toEqual(['CONNECT play.googleapis.com:443']);
  });

  it('平文のHTTPの要求も403で断り、接続先を知らせる', async () => {
    const attempts: string[] = [];
    proxy = await startDenyProxy((target) => attempts.push(target));
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: portOf(proxy?.url ?? ''),
          method: 'GET',
          path: 'http://example.com/update',
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
    expect(attempts).toEqual(['GET http://example.com/update']);
  });

  it('知らせる接続先の表示は長さを絞る', async () => {
    const attempts: string[] = [];
    proxy = await startDenyProxy((target) => attempts.push(target));
    const host = `${'a'.repeat(300)}.example.com:443`;
    await rawExchange(portOf(proxy.url), `CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.length).toBeLessThanOrEqual(201);
    expect(attempts[0]?.startsWith('CONNECT aaa')).toBe(true);
  });

  it('知らせるのは最初の1回だけで、受け手がいない間の試みも後から確かめられる', async () => {
    const attempts: string[] = [];
    proxy = await startDenyProxy((target) => attempts.push(target));
    expect(proxy.attempted).toBeUndefined();
    const connect = (host: string): string => `CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`;
    await rawExchange(portOf(proxy.url), connect('a.example.com:443'));
    await rawExchange(portOf(proxy.url), connect('b.example.com:443'));
    expect(attempts).toEqual(['CONNECT a.example.com:443']);
    expect(proxy.attempted).toBe('CONNECT a.example.com:443');
  });

  it('プロキシとしての形式でない要求（ブラウザが直接開いたなど）は断るが、会話は止めない', async () => {
    const attempts: string[] = [];
    proxy = await startDenyProxy((target) => attempts.push(target));
    const response = await fetch(`${proxy.url}/`);
    expect(response.status).toBe(400);
    expect(attempts).toEqual([]);
    expect(proxy.attempted).toBeUndefined();
  });
});
