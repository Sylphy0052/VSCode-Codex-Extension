import {
  createServer,
  request,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startGeminiBridge, type GeminiBridge } from '../../src/localInference/geminiBridge';

const KEY = 'k'.repeat(32);
const STREAM = '/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse';
const BODY = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] };

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

let ollama: Server | undefined;
let bridge: GeminiBridge | undefined;

afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
  if (ollama !== undefined) {
    ollama.closeAllConnections();
    await new Promise<void>((resolve) => ollama?.close(() => resolve()));
    ollama = undefined;
  }
});

async function fakeOllama(handler: Handler): Promise<string> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => handler(req, res, body));
  });
  ollama = server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** 使われていないポート。接続を断られる推論先に使う。 */
async function closedPort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

function ndjson(res: ServerResponse, lines: unknown[]): void {
  res.writeHead(200, { 'content-type': 'application/x-ndjson' });
  res.end(lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
}

async function start(
  baseUrl: string,
  options: { firstResponseTimeoutMs?: number; idleTimeoutMs?: number } = {},
): Promise<{ failures: string[]; resumable: boolean[] }> {
  const failures: string[] = [];
  const resumable: boolean[] = [];
  bridge = await startGeminiBridge({
    baseUrl,
    target: { modelId: 'qwen3:8b', contextTokens: 16_384, acceptsImages: false },
    apiKey: KEY,
    onFailure: (message, canResume) => {
      failures.push(message);
      resumable.push(canResume);
    },
    newId: () => 'call-1',
    ...options,
  });
  return { failures, resumable };
}

function post(path: string, body: unknown, key = KEY): Promise<Response> {
  return fetch(`${bridge?.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
  });
}

/** SSEの`data:`の中身を順に取り出す。 */
function events(text: string): unknown[] {
  return text
    .split('\r\n\r\n')
    .filter((block) => block.startsWith('data: '))
    .map((block) => JSON.parse(block.slice('data: '.length)) as unknown);
}

describe('startGeminiBridge', () => {
  it('ループバックだけで待ち受ける', async () => {
    await start(await closedPort());
    expect(bridge?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('Ollamaの応答を、Gemini形式のSSEへ変えて返す', async () => {
    let sent: unknown;
    const base = await fakeOllama((req, res, body) => {
      sent = { path: req.url, body: JSON.parse(body) as unknown };
      ndjson(res, [
        { message: { role: 'assistant', content: 'Hel' }, done: false },
        { message: { role: 'assistant', content: 'lo' }, done: false },
        {
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 12,
          eval_count: 2,
        },
      ]);
    });
    const { failures } = await start(base);
    const response = await post(STREAM, BODY);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const chunks = events(await response.text());
    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toMatchObject({ candidates: [{ content: { parts: [{ text: 'Hel' }] } }] });
    expect(chunks[2]).toMatchObject({
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 2, totalTokenCount: 14 },
    });
    expect(sent).toMatchObject({
      path: '/api/chat',
      body: { model: 'qwen3:8b', options: { num_ctx: 16_384 }, truncate: false },
    });
    expect(failures).toEqual([]);
  });

  it('鍵が一致しない要求は403で断り、推論先へ送らず、会話も止めない', async () => {
    let calls = 0;
    const base = await fakeOllama((_req, res) => {
      calls += 1;
      ndjson(res, [{ done: true }]);
    });
    const { failures } = await start(base);
    expect((await post(STREAM, BODY, 'x'.repeat(32))).status).toBe(403);
    expect((await post(STREAM, BODY, '')).status).toBe(403);
    expect(calls).toBe(0);
    expect(failures).toEqual([]);
  });

  it('Hostが待ち受けの127.0.0.1と違う要求は、鍵が合っても403で断り、会話を止めない', async () => {
    const { failures } = await start(await closedPort());
    const port = new URL(bridge?.url ?? '').port;
    const reply = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: STREAM,
          headers: { host: `evil.example:${port}`, 'x-goog-api-key': KEY },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(BODY));
    });
    expect(reply).toBe(403);
    expect(failures).toEqual([]);
  });

  it('鍵の無い接続は、知らない入口でも403で断り、会話を止めない', async () => {
    const { failures } = await start(await closedPort());
    const response = await fetch(`${bridge?.url}/`);
    expect(response.status).toBe(403);
    expect(failures).toEqual([]);
  });

  it.each<[string, string, string]>([
    ['GET', '/v1beta/models', 'GET'],
    ['POST', '/v1beta/models/gemini:generateContent', ':generateContent'],
    ['POST', '/v1/chat/completions', '/v1/chat/completions'],
  ])('知らない入口（%s %s）は404で断り、会話へ知らせる', async (method, path, shown) => {
    const { failures } = await start(await closedPort());
    const response = await fetch(`${bridge?.url}${path}`, {
      method,
      headers: { 'x-goog-api-key': KEY },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
    expect(response.status).toBe(404);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(shown);
  });

  it('変換できない要求は断り、推論先へ送らず、理由を会話へ知らせる', async () => {
    let calls = 0;
    const base = await fakeOllama((_req, res) => {
      calls += 1;
      ndjson(res, [{ done: true }]);
    });
    const { failures, resumable } = await start(base);
    const response = await post(STREAM, { contents: [], tools: [{ googleSearch: {} }] });
    expect(response.status).toBe(400);
    expect(resumable).toEqual([false]);
    expect(calls).toBe(0);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('googleSearch');
  });

  it('推論先へつなげないときは、待たずに会話へ知らせる', async () => {
    const { failures, resumable } = await start(await closedPort());
    const started = Date.now();
    const response = await post(STREAM, BODY);
    expect(response.status).toBe(502);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('接続できません');
    expect(resumable).toEqual([true]);
  });

  it.each<[number, string, boolean]>([
    [400, 'error', false],
    [503, 'error', true],
    [500, 'request exceeds the available context size', false],
    [302, 'moved', false],
  ])(
    '推論先がHTTP %s（%s）を返したとき、開き直して続けられるかは%s',
    async (status, text, expected) => {
      const base = await fakeOllama((_req, res) => {
        res.writeHead(status, status === 302 ? { location: 'http://127.0.0.1:1/' } : {});
        res.end(text);
      });
      const { resumable } = await start(base);
      await post(STREAM, BODY);
      expect(resumable).toEqual([expected]);
    },
  );

  it('推論先がエラーの状態を返したら、その本文を添えて会話へ知らせる', async () => {
    const base = await fakeOllama((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ error: 'request (20000 tokens) exceeds the available context size' }),
      );
    });
    const { failures } = await start(base);
    expect((await post(STREAM, BODY)).status).toBe(502);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('exceeds the available context size');
  });

  it('応答の途中のエラーの行は、会話へ知らせて接続を切る', async () => {
    const base = await fakeOllama((_req, res) => {
      ndjson(res, [
        { message: { content: 'partial' }, done: false },
        { error: 'model runner has unexpectedly stopped' },
      ]);
    });
    const { failures } = await start(base);
    // 見出しを送る前に切れることもあるため、要求と本文の読み取りのどちらかが失敗すればよい
    await expect(post(STREAM, BODY).then((response) => response.text())).rejects.toThrow();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('unexpectedly stopped');
  });

  it('終わりの行の前に推論先が接続を切ったら、途中で切れたと会話へ知らせる', async () => {
    const base = await fakeOllama((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify({ message: { content: 'partial' }, done: false }) + '\n');
      setTimeout(() => res.destroy(), 20);
    });
    const { failures } = await start(base);
    const response = await post(STREAM, BODY);
    await response.text().catch(() => undefined);
    expect(failures).toHaveLength(1);
  });

  it('最初の応答が期限までに来なければ、会話へ知らせる', async () => {
    const base = await fakeOllama(() => {
      // 応答しない
    });
    const { failures } = await start(base, { firstResponseTimeoutMs: 100 });
    expect((await post(STREAM, BODY)).status).toBe(502);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('応答しません');
  });

  it('同時に来た要求は1つずつ推論先へ送り、前の要求を待つ間は最初の応答の期限を数えない', async () => {
    // Ollamaの既定のように、要求を1つずつ処理する推論先。後の要求は前の要求が終わるまで待たせる
    let inFlight = 0;
    let maxInFlight = 0;
    let queue: Promise<void> = Promise.resolve();
    const base = await fakeOllama((_req, res) => {
      queue = queue.then(
        () =>
          new Promise<void>((done) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            res.writeHead(200, { 'content-type': 'application/x-ndjson' });
            let sent = 0;
            const timer = setInterval(() => {
              sent += 1;
              const isLast = sent === 4;
              res.write(
                JSON.stringify({
                  message: { role: 'assistant', content: String(sent) },
                  done: isLast,
                  ...(isLast ? { done_reason: 'stop' } : {}),
                }) + '\n',
              );
              if (isLast) {
                clearInterval(timer);
                inFlight -= 1;
                res.end();
                done();
              }
            }, 100);
          }),
      );
    });
    // 1つ目の応答は約400msかかる。後の要求が推論先で待たされると、150msの期限を過ぎる
    const { failures } = await start(base, { firstResponseTimeoutMs: 150 });
    const [first, second] = await Promise.all([post(STREAM, BODY), post(STREAM, BODY)]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(events(await first.text())).toHaveLength(4);
    expect(events(await second.text())).toHaveLength(4);
    expect(maxInFlight).toBe(1);
    expect(failures).toEqual([]);
  });

  it('待ち行列の途中で切られた要求は推論先へ送らず、後の要求は前の要求の終わりを待つ', async () => {
    let calls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let reached = (): void => {};
    const firstReached = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const base = await fakeOllama((_req, res) => {
      calls += 1;
      reached();
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => {
        inFlight -= 1;
        ndjson(res, [{ message: { role: 'assistant', content: 'x' }, done: true }]);
      }, 300);
    });
    const { failures } = await start(base);
    const first = post(STREAM, BODY);
    // 1つ目が推論先へ届いてから送り、2つ目を確実に待ち行列へ入れる
    await firstReached;
    const cut = new AbortController();
    const second = fetch(`${bridge?.url}${STREAM}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': KEY },
      body: JSON.stringify(BODY),
      signal: cut.signal,
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    cut.abort();
    await second;
    const third = await post(STREAM, BODY);
    expect((await first).status).toBe(200);
    expect(third.status).toBe(200);
    expect(calls).toBe(2);
    expect(maxInFlight).toBe(1);
    expect(failures).toEqual([]);
  });

  it('応答の途中で期限まで何も来なければ、会話へ知らせて接続を切る', async () => {
    const base = await fakeOllama((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify({ message: { content: 'partial' }, done: false }) + '\n');
      // 以後、何も送らない
    });
    const { failures } = await start(base, { idleTimeoutMs: 100 });
    const response = await post(STREAM, BODY);
    await expect(response.text()).rejects.toThrow();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('途絶えました');
  });

  it('agyが接続を切ったら推論先への要求も止め、会話の失敗にはしない', async () => {
    let upstreamClosed: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => (upstreamClosed = resolve));
    const base = await fakeOllama((req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify({ message: { content: 'partial' }, done: false }) + '\n');
      req.socket.on('close', upstreamClosed);
    });
    const { failures } = await start(base);
    const controller = new AbortController();
    const response = await fetch(`${bridge?.url}${STREAM}`, {
      method: 'POST',
      headers: { 'x-goog-api-key': KEY },
      body: JSON.stringify(BODY),
      signal: controller.signal,
    });
    const reader = response.body?.getReader();
    await reader?.read();
    controller.abort();
    await closed;
    expect(failures).toEqual([]);
  });
});
