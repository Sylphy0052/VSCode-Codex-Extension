import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// ブラウザー版MCのHTML報告の本文（Issue #2519）。webapp/server.js を実際に立てて確かめる
interface ServerModule {
  makeServer(options: Record<string, unknown>, listener: unknown): unknown;
  createListener(): {
    listen(port: number, host: string, cb: () => void): void;
    close(): void;
    closeAllConnections(): void;
  };
  webAddress(port: number, key?: string): URL;
  proof(key: string, text: string): string;
  reportCsp(html: string): string;
}

const key = 'd'.repeat(64);
const client = 'e'.repeat(32);
const windowId = '11111111-1111-4111-8111-111111111111';
const script = "document.body.dataset.ready = '1';";
const reportHtml = `<!DOCTYPE html><html><body><script type="application/json" id="brief-record">{}</script><script>${script}</script></body></html>`;

function loadServer(): Promise<ServerModule> {
  // 型なしのESMなので、名前を変数にして読み、型を付け直す（webappConnect.test.tsと同じ）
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

function reportDir(storage: string, provider: string, threadId: string): string {
  const id = createHash('sha256')
    .update(JSON.stringify([provider, threadId]))
    .digest('hex');
  return join(storage, 'html-reports', id);
}

describe('HTML報告の本文（Issue #2519）', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  async function start() {
    const { makeServer, createListener, webAddress, proof } = await loadServer();
    const storage = mkdtempSync(join(tmpdir(), 'mc-report-'));
    cleanups.push(() => rmSync(storage, { recursive: true, force: true }));
    const sessionsDir = join(storage, 'session-hub', 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, windowId + '.json'),
      JSON.stringify({
        windowId,
        updatedAt: Date.now(),
        sessions: [
          { provider: 'codex', threadId: 't1', title: 'a', activity: 'idle' },
          { provider: 'codex', threadId: 't2', title: 'b', activity: 'idle' },
        ],
      }),
    );
    mkdirSync(reportDir(storage, 'codex', 't1'), { recursive: true });
    writeFileSync(join(reportDir(storage, 'codex', 't1'), 'report.html'), reportHtml);

    const port = await freePort();
    const missionControl = {
      styles: '',
      open: () => ({ receive: () => undefined, close: () => undefined }),
    };
    const listener = createListener();
    makeServer({ port, key, storage, missionControl }, listener);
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
    const signed = async (path: string) => {
      const nonce = String(Date.now()) + '.' + randomUUID();
      const authorization =
        'MC ' + nonce + '.' + proof(secret, [instance, nonce, 'GET', path, ''].join('\n'));
      const res = await open(port, path, {
        Host: host,
        'X-Mission-Control': '1',
        'X-Mission-Client': client,
        Authorization: authorization,
      });
      const body = await text(res);
      return {
        status: res.statusCode,
        body: body === '' ? undefined : (JSON.parse(body) as unknown),
      };
    };
    const askUrl = (threadId: string, provider = 'codex', window = windowId) =>
      signed(
        '/api/mc/report?' +
          new URLSearchParams({ windowId: window, provider, threadId }).toString(),
      );
    const plain = async (path: string) => {
      const res = await open(port, path, { Host: host });
      return { status: res.statusCode, headers: res.headers, body: await text(res) };
    };
    return { storage, askUrl, plain };
  }

  it('署名した要求で1回限りのURLを受け取り、報告をsandboxと報告のscriptだけを許すCSPで返す', async () => {
    const { askUrl, plain } = await start();
    const issued = await askUrl('t1');
    expect(issued.status).toBe(200);
    const url = (issued.body as { url: string }).url;
    // 報告の位置（キーやパス）は返さない
    expect(url).toMatch(/^\/mc\/report\/[a-f0-9]{64}$/);
    expect(JSON.stringify(issued.body)).not.toContain('html-reports');

    const first = await plain(url);
    expect(first.status).toBe(200);
    expect(first.body).toBe(reportHtml);
    const csp = String(first.headers['content-security-policy']);
    const hash = createHash('sha256').update(script).digest('base64');
    expect(csp).toContain(`script-src 'sha256-${hash}'`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).not.toContain('allow-same-origin');

    // 使ったURLは失効し、iframeの中に理由を出す
    const used = await plain(url);
    expect(used.status).toBe(404);
    expect(used.body).toContain('閉じて開き直してください');
    expect(String(used.headers['content-type'])).toContain('text/plain');
    const usedCsp = String(used.headers['content-security-policy']);
    expect(usedCsp).toContain('sandbox');
    expect(usedCsp).toContain("frame-ancestors 'self'");
    expect(usedCsp).not.toContain('allow-scripts');
  });

  it('URLは60秒で失効する', async () => {
    const { askUrl, plain } = await start();
    const url = ((await askUrl('t1')).body as { url: string }).url;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      expect((await plain(url)).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it('同時に持てるURLは32件までで、古いものから押し出す', async () => {
    const { askUrl, plain } = await start();
    const urls: string[] = [];
    for (let i = 0; i < 33; i += 1) {
      urls.push(((await askUrl('t1')).body as { url: string }).url);
    }
    expect((await plain(urls[0]!)).status).toBe(404);
    expect((await plain(urls[1]!)).status).toBe(200);
    expect((await plain(urls[32]!)).status).toBe(200);
  });

  it('引き継いだ会話は.linkが指す報告を開き、形の違う.linkは断る', async () => {
    const { storage, askUrl, plain } = await start();
    const target = reportDir(storage, 'codex', 't1');
    const link = reportDir(storage, 'codex', 't2') + '.link';
    writeFileSync(link, target.slice(-64));
    const issued = await askUrl('t2');
    expect(issued.status).toBe(200);
    expect((await plain((issued.body as { url: string }).url)).body).toBe(reportHtml);

    // 64桁のhexでない
    writeFileSync(link, '../'.repeat(21) + 'x');
    expect((await askUrl('t2')).status).toBe(404);
    // 大きさが違う
    writeFileSync(link, target.slice(-64) + '\n');
    expect((await askUrl('t2')).status).toBe(404);
    // 指す先が無い
    writeFileSync(link, 'b'.repeat(64));
    expect((await askUrl('t2')).status).toBe(404);
  });

  it('報告の無い会話・共有ファイルに無い会話・形の違う指定は404で、URLを出さない', async () => {
    const { askUrl } = await start();
    expect(await askUrl('t2')).toEqual({
      status: 404,
      body: { error: 'この会話のHTML報告はありません' },
    });
    // 報告はあっても、共有ファイルに今ない会話は開かせない
    expect((await askUrl('t1', 'claude')).status).toBe(404);
    expect((await askUrl('t1', 'codex', '22222222-2222-4222-8222-222222222222')).status).toBe(404);
    expect((await askUrl('t1', 'codex', '../x')).status).toBe(404);
  });

  it('署名の無い発行の要求と、知らないURLは断る', async () => {
    const { plain } = await start();
    expect(
      (await plain('/api/mc/report?windowId=' + windowId + '&provider=codex&threadId=t1')).status,
    ).toBe(401);
    expect((await plain('/mc/report/' + 'a'.repeat(64))).status).toBe(404);
  });

  it('報告のファイルがリンクならたどらない', async () => {
    const { storage, askUrl } = await start();
    const dir = reportDir(storage, 'codex', 't1');
    const outside = join(storage, 'outside.html');
    writeFileSync(outside, '<p>outside</p>');
    rmSync(join(dir, 'report.html'));
    symlinkSync(outside, join(dir, 'report.html'));
    expect((await askUrl('t1')).status).toBe(404);
  });

  it('MCの画面は同じオリジンの報告だけを埋め込める', async () => {
    const { plain } = await start();
    const page = await plain('/mc');
    expect(String(page.headers['content-security-policy'])).toContain("frame-src 'self'");
    expect(String(page.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
  });
});

describe('reportCsp（Issue #2519）', () => {
  it('src付きのscriptは許さず、scriptが無ければscriptを全部止める', async () => {
    const { reportCsp } = await loadServer();
    expect(reportCsp('<script src="https://x/a.js"></script><p>x</p>')).toContain(
      "script-src 'none'",
    );
    // データ用のscriptは実行されないので許さない
    expect(reportCsp('<script type="application/json" id="r">{}</script>')).toContain(
      "script-src 'none'",
    );
    const csp = reportCsp('<SCRIPT>a()</SCRIPT ><script>a()</script>');
    const hash = createHash('sha256').update('a()').digest('base64');
    // 同じ中身は1つにまとめる
    expect(csp).toContain(`script-src 'sha256-${hash}';`);
  });

  it('type無し・text/javascript・moduleは許し、text/plainは許さない', async () => {
    const { reportCsp } = await loadServer();
    const hash = (code: string) => createHash('sha256').update(code).digest('base64');
    const csp = reportCsp(
      '<script type="module">m()</script><script type=\'text/javascript\'>j()</script>' +
        '<script>n()</script><script type="text/plain">p()</script>',
    );
    expect(csp).toContain(`'sha256-${hash('m()')}'`);
    expect(csp).toContain(`'sha256-${hash('j()')}'`);
    expect(csp).toContain(`'sha256-${hash('n()')}'`);
    expect(csp).not.toContain(hash('p()'));
  });
});
