import { createServer } from 'node:http';
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { forgeLinks } from './forge.js';
import { sessions } from './sessions.js';
import { notes, projects } from './notedock.js';

const integrations = { notedock: Boolean(process.env.NOTEDOCK_API_URL), forge: forgeLinks() };
const files = new Map();
for (const [route, name, type] of [
  ['/', 'index.html', 'text/html'],
  ['/app.js', 'app.js', 'text/javascript'],
  ['/style.css', 'style.css', 'text/css'],
]) {
  files.set(route, { type, url: new URL('./public/' + name, import.meta.url) });
}

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw new Error('Request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function proof(key, nonce) {
  return createHmac('sha256', key).update(nonce).digest('hex');
}

// 交代時は鍵を引き継ぐので、全ウィンドウを閉じて起動し直したときだけ名前が変わる。
export function webAddress(port, key) {
  const name = key ? 'mc-' + proof(key, 'browser-origin').slice(0, 32) + '.localhost' : '127.0.0.1';
  return new URL('http://' + name + ':' + port);
}

export function makeServer({ port, storage, control, key }) {
  const instance = randomBytes(16).toString('hex');
  const used = new Map();
  // 確認番号はVS Codeへの入力用。引き換えには発行元のタブだけが持つ別の値を使う。
  const pending = new Map();
  function pair(req, json) {
    const now = Date.now();
    for (const [token, item] of pending) if (item.expires <= now) pending.delete(token);
    const token = req.headers['x-mission-pair'];
    if (token === undefined) {
      if (pending.size >= 16) return json(null, 429);
      const id = randomBytes(32).toString('hex');
      let code;
      do {
        code = String(randomInt(100000000)).padStart(8, '0');
      } while ([...pending.values()].some((item) => item.code === code));
      pending.set(id, { code, expires: now + 120000, approved: false });
      return json({ token: id, code });
    }
    const item = pending.get(token);
    if (!item) return json(null, 410);
    if (!item.approved) return json(null, 202);
    pending.delete(token);
    // 配信担当が交代しても同じ鍵から再計算できる。拡張ホスト用の鍵は渡さない。
    const client = randomBytes(16).toString('hex');
    return json({ client, secret: proof(key, 'client:' + client) });
  }

  function authenticated(req, content, secret) {
    if (!key) return true;
    if (!secret) return false;
    const match = /^MC (\d{13}\.[a-f0-9-]{36})\.([a-f0-9]{64})$/.exec(
      req.headers.authorization ?? '',
    );
    if (!match) return false;
    const [, nonce, signature] = match;
    const now = Date.now();
    const timestamp = Number(nonce.slice(0, 13));
    for (const [id, expiry] of used) if (expiry < now) used.delete(id);
    if (Math.abs(now - timestamp) > 30000 || used.has(nonce)) return false;
    const expected = proof(secret, [instance, nonce, req.method, req.url, content].join('\n'));
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return false;
    used.set(nonce, timestamp + 30000);
    return true;
  }
  const { host, origin } = webAddress(port, key);
  const loopback = webAddress(port).host;
  return createServer({ requestTimeout: 10000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (
      (req.headers.host !== host && req.headers.host !== loopback) ||
      !req.url.startsWith('/') ||
      (req.headers.origin && req.headers.origin !== origin) ||
      ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])
    ) {
      return res.writeHead(403).end();
    }
    const json = (data, status = 200) => {
      const value = JSON.stringify(data);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(value);
    };
    try {
      const url = new URL(origin + req.url);
      const internal = key && req.headers.host === loopback;
      const client = req.headers['x-mission-client'];
      const secret =
        key && /^[a-f0-9]{32}$/.test(client) ? proof(key, 'client:' + client) : undefined;
      // 固定IPでは拡張ホスト同士の照合と、署名した確認番号の受け付けだけを行う。
      if (key && req.method === 'GET' && url.pathname === '/health') {
        const nonce = url.searchParams.get('nonce');
        if (!/^[a-f0-9]{32}$/.test(nonce)) return res.writeHead(400).end();
        if (!internal && !secret) return res.writeHead(401).end();
        res.setHeader('Content-Length', '66');
        res.setHeader('X-Mission-Instance', instance);
        return json(proof(internal ? key : secret, 'owner:' + instance + ':' + nonce));
      }
      if (internal && req.method === 'POST' && url.pathname === '/pair/confirm') {
        const code = await body(req);
        if (!authenticated(req, code, key)) return res.writeHead(401).end();
        const item = [...pending.values()].find((entry) => entry.code === code);
        if (!item || item.approved || item.expires <= Date.now()) return res.writeHead(410).end();
        item.approved = true;
        // 期限直前に入力しても、ブラウザーに戻るまでに受け取り期限が切れないようにする。
        item.expires = Date.now() + 120000;
        return res.writeHead(204).end();
      }
      if (req.headers.host !== host) return res.writeHead(403).end();
      if (req.method === 'GET') {
        const file = files.get(url.pathname);
        if (file) {
          file.data ??= await readFile(file.url);
          return res
            .writeHead(200, { 'Content-Type': file.type + '; charset=utf-8' })
            .end(file.data);
        }
      }
      if (req.headers['x-mission-control'] !== '1') return res.writeHead(401).end();
      if (
        key &&
        req.method === 'POST' &&
        url.pathname === '/api/pair' &&
        req.headers.origin === origin
      ) {
        return pair(req, json);
      }
      if (
        req.method === 'POST' &&
        url.pathname === '/api/control' &&
        control &&
        key &&
        req.headers.origin === origin &&
        req.headers['content-type'] === 'application/json'
      ) {
        let data;
        try {
          const content = await body(req);
          if (!authenticated(req, content, secret)) return res.writeHead(401).end();
          data = JSON.parse(content);
        } catch {
          return json({ error: '操作の形式かサイズを確認してください' }, 400);
        }
        return json(await control(data));
      }
      if (req.method !== 'GET') return res.writeHead(405).end();
      if (!authenticated(req, '', secret)) return res.writeHead(401).end();
      if (url.pathname === '/api/sessions') {
        const state = await sessions(storage);
        const result = { ...state, projects, integrations, connected: Boolean(control && key) };
        const tag = createHash('sha256').update(JSON.stringify(result)).digest('hex');
        res.setHeader('ETag', '"' + tag + '"');
        if (req.headers['if-none-match'] === res.getHeader('ETag')) return res.writeHead(304).end();
        return json(result);
      }
      if (url.pathname === '/api/notes') return json(await notes(url.searchParams.get('project')));
      res.writeHead(404).end();
    } catch {
      json(
        {
          error:
            req.method === 'POST'
              ? '操作結果を確認できません。拡張で状態を確認してください'
              : '拡張の保存先とアクセス権を確認してください',
          projects,
          integrations,
        },
        503,
      );
    }
  });
}
