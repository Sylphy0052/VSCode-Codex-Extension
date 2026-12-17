import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { __mock } from '../mocks/vscode';
import {
  NOTEDOCK_TOKEN_SECRET,
  noteDockEnv,
  promptNoteDockToken,
  type NoteDockEnv,
} from '../../src/view/missionControlWeb';

// 拡張の設定からNoteDockの接続先とトークンをWebUIへ渡す（Issue #2519）。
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
const stamp = '2026-12-17T00:00:00Z';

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

function open(port: number, path: string, headers: Record<string, string>) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'GET', path, headers }, resolve);
    req.on('error', reject);
    req.end();
  });
}

async function text(res: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

describe('WebUIのNoteDockの接続設定を拡張から渡す（Issue #2519）', () => {
  const authorizations: (string | undefined)[] = [];
  let notedockServer: Server;
  let notedockUrl = '';
  let settings: NoteDockEnv | Error | 'pending' = {};
  const cleanups: (() => void)[] = [];

  beforeAll(async () => {
    notedockServer = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      authorizations.push(req.headers.authorization);
      res.setHeader('Content-Type', 'application/json');
      if (url.pathname === '/api/auth/me') return res.end('{"id":1}');
      if (url.pathname === '/api/notes') {
        const items = [7, 8].map((project) => ({
          id: project,
          title: 'note ' + project,
          project_id: project,
          project_name: 'p' + project,
          updated_at: stamp,
        }));
        return res.end(JSON.stringify({ items }));
      }
      res.writeHead(404).end('{}');
    });
    await new Promise<void>((resolve) => notedockServer.listen(0, '127.0.0.1', resolve));
    notedockUrl = 'http://127.0.0.1:' + (notedockServer.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => notedockServer.close(resolve));
  });

  beforeEach(() => {
    authorizations.length = 0;
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  async function start() {
    const name = 'server';
    const { makeServer, createListener, webAddress, proof } = (await import(
      `../../webapp/${name}.js`
    )) as ServerModule;
    const storage = mkdtempSync(join(tmpdir(), 'mc-notedock-'));
    cleanups.push(() => rmSync(storage, { recursive: true, force: true }));
    mkdirSync(join(storage, 'session-hub', 'sessions'), { recursive: true });
    const port = await freePort();
    const listener = createListener();
    const notedock = () =>
      settings === 'pending'
        ? new Promise<never>(() => undefined)
        : settings instanceof Error
          ? Promise.reject(settings)
          : Promise.resolve(settings);
    makeServer({ port, key, storage, notedock }, listener);
    await new Promise<void>((resolve) => listener.listen(port, '127.0.0.1', resolve));
    cleanups.push(() => {
      listener.close();
      listener.closeAllConnections();
    });
    const { host } = webAddress(port, key);
    const secret = proof(key, 'client:' + client);
    const health = await open(port, '/health?nonce=' + 'f'.repeat(32), {
      Host: host,
      'X-Mission-Client': client,
    });
    const instance = String(health.headers['x-mission-instance']);
    await text(health);
    return async (path: string) => {
      const nonce = String(Date.now()) + '.' + randomUUID();
      const authorization =
        'MC ' + nonce + '.' + proof(secret, [instance, nonce, 'GET', path, ''].join('\n'));
      const res = await open(port, path, {
        Host: host,
        'X-Mission-Control': '1',
        'X-Mission-Client': client,
        Authorization: authorization,
      });
      return JSON.parse(await text(res)) as Record<string, unknown>;
    };
  }

  it('渡された設定で一覧を取り、設定の変更は次のリクエストから効く', async () => {
    settings = {
      NOTEDOCK_API_URL: notedockUrl,
      NOTEDOCK_TOKEN: 'from-settings',
      NOTEDOCK_PROJECTS: '{"A":7}',
    };
    const get = await start();
    const first = await get('/api/sessions');
    expect(first.projects).toEqual({ A: 7 });
    expect(first.integrations).toMatchObject({ notedock: true });
    // ブラウザー版MCの欄は、使えるかとプロジェクトだけを受け取る（トークンは返さない）
    expect(await get('/api/notes/config')).toEqual({ enabled: true, projects: { A: 7 } });
    // mc-shim.jsと同じ組み方（encodeURIComponent）の経路でも署名が通る
    const searched = (await get('/api/notes?project=7&q=' + encodeURIComponent('設計 a&b'))) as {
      items?: unknown[];
    };
    expect(Array.isArray(searched.items)).toBe(true);
    const listed = (await get('/api/notes')) as { items: { id: number }[]; guest: boolean };
    expect(listed.items.map((note) => note.id)).toEqual([7]);
    expect(listed.guest).toBe(false);
    expect(authorizations).toContain('Bearer from-settings');

    settings = { NOTEDOCK_API_URL: notedockUrl, NOTEDOCK_PROJECTS: '{"B":8}' };
    authorizations.length = 0;
    const changed = (await get('/api/notes')) as { items: { id: number }[]; guest: boolean };
    expect(changed.items.map((note) => note.id)).toEqual([8]);
    expect(changed.guest).toBe(true);
    expect(authorizations.every((value) => value === undefined)).toBe(true);
  });

  it('APIの接続先が無ければノート欄を出さない', async () => {
    settings = {};
    const get = await start();
    const state = await get('/api/sessions');
    expect(state.integrations).toMatchObject({ notedock: false });
    expect(state.projects).toEqual({});
    expect(await get('/api/notes')).toEqual({ error: '未設定' });
    expect(await get('/api/notes/config')).toEqual({ enabled: false, projects: {} });
  });

  it('プロジェクトの対応表が不正なら、NoteDockへ接続せずに設定の確認を促す', async () => {
    const get = await start();
    for (const projects of ['[7]', '{"A":0}', '{"A":1.5}', '{"A":"7"}']) {
      settings = { NOTEDOCK_API_URL: notedockUrl, NOTEDOCK_PROJECTS: projects };
      expect(await get('/api/notes')).toEqual({ error: '接続設定を確認してください' });
    }
    expect(authorizations).toEqual([]);
  });

  it('設定を読めなければ、欄は出したまま設定の確認を促し、NoteDockへは接続しない', async () => {
    settings = new Error('secret storage unavailable');
    const get = await start();
    const state = await get('/api/sessions');
    expect(state.integrations).toMatchObject({ notedock: true });
    expect(await get('/api/notes')).toEqual({ error: '接続設定を確認してください' });
    expect(authorizations).toEqual([]);
  });

  it('設定の読み出しが返らなくても、会話一覧は2秒で返す', async () => {
    settings = 'pending';
    const get = await start();
    const started = Date.now();
    const state = await get('/api/sessions');
    expect(Date.now() - started).toBeLessThan(4000);
    expect(state.integrations).toMatchObject({ notedock: true });
    expect(state.projects).toEqual({});
  }, 8000);
});

describe('noteDockEnv（拡張の設定とSecretStorage）', () => {
  const env = {
    NOTEDOCK_API_URL: 'https://env.example',
    NOTEDOCK_WEB_URL: 'https://env-web.example',
    NOTEDOCK_TOKEN: 'env-token',
    NOTEDOCK_PROJECTS: '{"E":1}',
    OTHER: 'x',
  };
  const config = (values: Record<string, unknown>) => ({
    get: <T>(name: string, fallback?: T) => (name in values ? values[name] : fallback) as T,
  });
  const secrets = (token: string | undefined) => ({ get: () => Promise.resolve(token) });

  it('APIの接続先が空なら、環境変数のNoteDockの4項目だけを使う', async () => {
    await expect(
      noteDockEnv(config({ noteDockApiUrl: '  ' }), secrets('stored'), env),
    ).resolves.toEqual({
      NOTEDOCK_API_URL: 'https://env.example',
      NOTEDOCK_WEB_URL: 'https://env-web.example',
      NOTEDOCK_TOKEN: 'env-token',
      NOTEDOCK_PROJECTS: '{"E":1}',
    });
  });

  it('APIの接続先があれば、環境変数を混ぜずに設定とSecretStorageから組み立てる', async () => {
    await expect(
      noteDockEnv(
        config({ noteDockApiUrl: ' https://set.example ', noteDockProjects: { A: 3 } }),
        secrets('stored'),
        env,
      ),
    ).resolves.toEqual({
      NOTEDOCK_API_URL: 'https://set.example',
      NOTEDOCK_WEB_URL: undefined,
      NOTEDOCK_TOKEN: 'stored',
      NOTEDOCK_PROJECTS: '{"A":3}',
    });
    await expect(
      noteDockEnv(config({ noteDockApiUrl: 'https://set.example' }), secrets(undefined), env),
    ).resolves.toMatchObject({ NOTEDOCK_TOKEN: undefined, NOTEDOCK_PROJECTS: '{}' });
  });
});

describe('promptNoteDockToken（トークンの保存）', () => {
  const calls: string[] = [];
  const secrets = {
    store: (name: string, value: string) => {
      calls.push('store ' + name + ' ' + value);
      return Promise.resolve();
    },
    delete: (name: string) => {
      calls.push('delete ' + name);
      return Promise.resolve();
    },
  };

  beforeEach(() => {
    __mock.reset();
    calls.length = 0;
  });

  it('入力した値を前後の空白を除いて保存し、空なら消し、取り消しなら何もしない', async () => {
    __mock.showInputBoxAnswer = ' abc ';
    await promptNoteDockToken(secrets);
    __mock.showInputBoxAnswer = ' ';
    await promptNoteDockToken(secrets);
    __mock.showInputBoxAnswer = undefined;
    await promptNoteDockToken(secrets);
    expect(calls).toEqual([
      'store ' + NOTEDOCK_TOKEN_SECRET + ' abc',
      'delete ' + NOTEDOCK_TOKEN_SECRET,
    ]);
  });
});
