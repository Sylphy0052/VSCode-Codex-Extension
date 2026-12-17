import { request } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

function get(port: number, path: string, host: string, method = 'GET') {
  return new Promise<{ status: number | undefined; location: string | undefined }>(
    (resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, method, path, headers: { Host: host } },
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

  async function start(extension: boolean, withKey = true) {
    const { makeServer, createListener, webAddress } = await loadServer();
    const storage = mkdtempSync(join(tmpdir(), 'mc-legacy-'));
    cleanups.push(() => rmSync(storage, { recursive: true, force: true }));
    const port = await freePort();
    const listener = createListener();
    const options = extension
      ? {
          port,
          ...(withKey ? { key } : {}),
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
    return { port, host: webAddress(port, extension && withKey ? key : undefined).host };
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

  it('拡張から起動しても、Mission Controlの経路は従来どおり応答する', async () => {
    const { port, host } = await start(true);
    expect((await get(port, '/mc', host)).status).toBe(200);
    expect((await get(port, '/mc/theme.css', host)).status).toBe(200);
    expect((await get(port, '/mc/connect.js', host)).status).toBe(200);
  });

  it('Hostが合わない要求は、転送の前に403で断る', async () => {
    const { port } = await start(true);
    expect((await get(port, '/', 'evil.example:' + port)).status).toBe(403);
  });

  it('鍵が無い構成（missionControlだけ）では、旧画面を配信する', async () => {
    const { port, host } = await start(true, false);
    expect((await get(port, '/', host)).status).toBe(200);
  });

  it('入口へのGET以外は転送せず、認証のヘッダが無いので401にする', async () => {
    const { port, host } = await start(true);
    expect((await get(port, '/', host, 'POST')).status).toBe(401);
    expect((await get(port, '/', host, 'HEAD')).status).toBe(401);
  });

  it('狭い画面の縦積みは、後から読み込むMission Controlのstyleより詳細度を上げる', () => {
    // styles.tsの`.mc`・`.pane`は/mc/theme.cssの後の<style>で読まれる。同じ詳細度だと縦積みが効かない
    const css = readFileSync(join(__dirname, '../../webapp/public/mc-theme.css'), 'utf8');
    const narrow = css.slice(css.indexOf('@media (max-width: 700px)'));
    expect(narrow).toContain('body .mc {');
    expect(narrow).toContain('body .mc > .pane {');
  });

  it('旧画面の3ファイルは拡張へ同梱せず、Mission Controlの3ファイルは同梱する', () => {
    const lines = readFileSync(join(__dirname, '../../.vscodeignore'), 'utf8').split('\n');
    for (const legacy of ['app.js', 'index.html', 'style.css']) {
      expect(lines).not.toContain('!webapp/public/' + legacy);
    }
    for (const kept of ['mc-connect.js', 'mc-shim.js', 'mc-theme.css']) {
      expect(lines).toContain('!webapp/public/' + kept);
    }
  });
});
