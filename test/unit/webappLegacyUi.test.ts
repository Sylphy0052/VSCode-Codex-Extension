import { request } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// 旧画面（webapp/public/app.js）は単体起動専用。拡張から起動したときは配信しない（Issue #2520）
interface ServerModule {
  makeServer(options: Record<string, unknown>, listener: unknown): unknown;
  createListener(): {
    listen(port: number, host: string, cb: () => void): void;
    close(): void;
    closeAllConnections(): void;
  };
  webAddress(port: number, key?: string): URL;
}

const key = 'd'.repeat(64);

function loadServer(): Promise<ServerModule> {
  const name = 'server';
  return import(`../../webapp/${name}.js`) as Promise<ServerModule>;
}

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

function get(port: number, path: string, host: string) {
  return new Promise<{ status: number | undefined; location: string | undefined }>(
    (resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, method: 'GET', path, headers: { Host: host } },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location }));
        },
      );
      req.on('error', reject);
      req.end();
    },
  );
}

describe('旧画面の配信（Issue #2520）', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  async function start(extension: boolean) {
    const { makeServer, createListener, webAddress } = await loadServer();
    const storage = mkdtempSync(join(tmpdir(), 'mc-legacy-'));
    cleanups.push(() => rmSync(storage, { recursive: true, force: true }));
    const port = await freePort();
    const listener = createListener();
    const options = extension
      ? {
          port,
          key,
          storage,
          missionControl: {
            styles: '',
            open: () => ({ receive: () => undefined, close: () => undefined }),
          },
        }
      : { port, storage };
    makeServer(options, listener);
    await new Promise<void>((resolve) => listener.listen(port, '127.0.0.1', resolve));
    cleanups.push(() => {
      listener.close();
      listener.closeAllConnections();
    });
    return { port, host: webAddress(port, extension ? key : undefined).host };
  }

  it('拡張から起動したときは、入口を/mcへ転送し、旧画面のファイルを配信しない', async () => {
    const { port, host } = await start(true);
    expect(await get(port, '/', host)).toEqual({ status: 302, location: '/mc' });
    expect((await get(port, '/app.js', host)).status).toBe(404);
    expect((await get(port, '/style.css', host)).status).toBe(404);
  });

  it('単体起動のときは、旧画面を従来どおり配信する', async () => {
    const { port, host } = await start(false);
    expect((await get(port, '/', host)).status).toBe(200);
    expect((await get(port, '/app.js', host)).status).toBe(200);
    expect((await get(port, '/style.css', host)).status).toBe(200);
  });
});
