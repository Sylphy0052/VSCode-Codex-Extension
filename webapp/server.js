import { createServer } from 'node:http';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open as openFile, readFile } from 'node:fs/promises';
import { createPairing } from './pairing.js';
import { createPassphrases } from './passphrase.js';
import { forgeLinks } from './forge.js';
import { sessionReport, sessions } from './sessions.js';
import { createNoteDock, defaultNoteDock } from './notedock.js';

const forge = forgeLinks();
// 拡張の設定を読めなかったときの窓口。URLとして不正なので、一覧は「接続設定を確認してください」を返す。
const unreadableNoteDock = createNoteDock({ NOTEDOCK_API_URL: 'unreadable' });
// 拡張から接続設定（SecretStorageを含む）を受け取るまでの上限
const NOTEDOCK_SETTINGS_MS = 2000;
const files = new Map();
// 旧画面（単体起動専用）の配信経路。拡張から起動したときは配信しない（Issue #2520）
const LEGACY_ROUTES = new Set(['/', '/app.js', '/style.css']);
for (const [route, name, type] of [
  ['/', 'index.html', 'text/html'],
  ['/app.js', 'app.js', 'text/javascript'],
  ['/style.css', 'style.css', 'text/css'],
  ['/mc/connect.js', 'mc-connect.js', 'text/javascript'],
  ['/mc/shim.js', 'mc-shim.js', 'text/javascript'],
  ['/mc/theme.css', 'mc-theme.css', 'text/css'],
]) {
  files.set(route, { type, url: new URL('./public/' + name, import.meta.url) });
}

// MCの画面からの送信のうち、画像付きの送信（control/sendWithAttachmentsと、添付のある
// antigravityControl/send）だけは、添付画像（1回の合計10MB、src/provider/attachments.ts）を
// base64で含むので14MBまで受ける。ほかは64KB。
const MC_POST_LIMIT = 14 * 1024 * 1024;
const MC_POST_SMALL_LIMIT = 65536;
// ブラウザーのタブ1つにつき拡張側でManagerを1つ作るので、同時に開ける数を絞る。
const MC_MAX_STREAMS = 8;
const withAttachments = (data) =>
  (data?.type === 'control' && data.action === 'sendWithAttachments') ||
  (data?.type === 'antigravityControl' &&
    data.action === 'send' &&
    Array.isArray(data.attachments) &&
    data.attachments.length > 0);
// 受信のストリームが黙って切れたことに気付くため、間隔を空けて空行を送る。
const MC_KEEPALIVE_MS = 25000;
// 画面が読まずに溜まった送信の上限。超えたら接続を切り、画面に読み直させて状態をそろえる（Issue #2565）
const MC_STREAM_BUFFER_LIMIT = 8 * 1024 * 1024;
// 処理済みの操作ID（画面が読み直した後に送り直す。Issue #2565）を覚えておく時間と件数
const MC_OP_TTL_MS = 10 * 60 * 1000;
const MC_OP_LIMIT = 1000;
const MC_OP_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MC_CSP = [
  "default-src 'self'",
  // 画面のスタイルはページへ埋め込む（VS Code版のwebviewと同じ）
  "style-src 'self' 'unsafe-inline'",
  // 指示欄に添えた画像のサムネイル（データURL）
  "img-src 'self' data:",
  // HTML報告の本文（Issue #2519）。同じオリジンの報告専用の経路だけを埋め込む
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

// HTML報告（Issue #2519）を開く1回限りのURLの有効期間と、同時に持てる数・報告の大きさの上限
const MC_REPORT_TTL_MS = 60 * 1000;
const MC_REPORT_URL_LIMIT = 32;
const MC_REPORT_MAX_BYTES = 32 * 1024 * 1024;
const MC_REPORT_PATH = /^\/mc\/report\/([a-f0-9]{64})$/;
/** URLの期限切れ・使用済み、報告の消失・大きすぎのとき、iframeの中に出す文言 */
const MC_REPORT_MISSING =
  'HTML報告を読み込めませんでした。URLの期限が切れたか、報告が消えた可能性があります。閉じて開き直してください。';
const MC_REPORT_MISSING_CSP = "default-src 'none'; frame-ancestors 'self'; sandbox";
const REPORT_SCRIPT_TYPES = new Set(['', 'text/javascript', 'application/javascript', 'module']);

/**
 * 報告に埋め込まれたscript（src無し）の中身のsha256を、CSPの`script-src`の値にする。報告は
 * 信頼できない入力として扱い、sandbox（不透明なオリジン）と外部通信の禁止の中でだけ動かす。
 */
export function reportCsp(html) {
  const hashes = [];
  for (const [, attributes, content] of html.matchAll(
    /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/giu,
  )) {
    if (/\bsrc\s*=/iu.test(attributes)) continue;
    // データ用（`application/json`など）は実行されないので許さない
    const type = /\btype\s*=\s*["']?([^"'\s>]*)/iu.exec(attributes)?.[1].toLowerCase();
    if (type !== undefined && !REPORT_SCRIPT_TYPES.has(type)) continue;
    hashes.push("'sha256-" + createHash('sha256').update(content, 'utf8').digest('base64') + "'");
  }
  return [
    "default-src 'none'",
    'script-src ' + (hashes.length === 0 ? "'none'" : [...new Set(hashes)].join(' ')),
    "style-src 'unsafe-inline'",
    'img-src data:',
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
    'sandbox allow-scripts',
  ].join('; ');
}

/** 報告のファイルを、リンクをたどらず、大きさの上限付きで読む。 */
async function readReport(path) {
  const file = await openFile(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MC_REPORT_MAX_BYTES) return undefined;
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

function missionControlPage(styles) {
  return (
    '<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
    '<title>Mission Control</title><link rel="stylesheet" href="/mc/theme.css">' +
    '<style>' +
    styles.replaceAll('</', '<\\/') +
    '</style></head><body><div id="root"></div>' +
    '<script src="/mc/connect.js"></script><script src="/mc/shim.js"></script><script src="/mc/missionControl.js"></script>' +
    '</body></html>'
  );
}

async function body(req, limit = 65536) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('Request too large');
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

export function createListener() {
  return createServer({ requestTimeout: 10000 });
}

export function makeServer(
  { port, storage, control, key, missionControl, notedock },
  listener = createListener(),
) {
  const instance = randomBytes(16).toString('hex');
  /**
   * NoteDockの窓口（Issue #2519）。`notedock`は拡張が渡す、接続設定を返す非同期関数。
   * 設定を変えてもReloadせずに効くよう、リクエストごとに求める。無ければ環境変数の既定を使う。
   */
  async function noteDock() {
    if (!notedock) return defaultNoteDock;
    let timer;
    // 設定の読み出しが詰まっても、会話一覧の取得まで止めない
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('NoteDock settings timeout')),
        NOTEDOCK_SETTINGS_MS,
      );
    });
    try {
      return createNoteDock(await Promise.race([notedock(), timeout]));
    } catch {
      return unreadableNoteDock;
    } finally {
      clearTimeout(timer);
    }
  }
  const used = new Map();
  /** HTML報告を開く1回限りのURL（Issue #2519）。トークン → { file, expiry }。使うと消す */
  const reportUrls = new Map();
  function issueReportUrl(file) {
    const now = Date.now();
    for (const [token, entry] of reportUrls) if (entry.expiry < now) reportUrls.delete(token);
    // 古いものから押し出す。押し出されたURLは開けなくなるが、開き直せば足りる
    while (reportUrls.size >= MC_REPORT_URL_LIMIT)
      reportUrls.delete(reportUrls.keys().next().value);
    const token = randomBytes(32).toString('hex');
    reportUrls.set(token, { file, expiry: now + MC_REPORT_TTL_MS });
    return '/mc/report/' + token;
  }
  /**
   * 処理済みの操作ID → 忘れる時刻。同じサーバの間だけ二重実行を防ぐ（交代すると消える）。
   * 接続（client）では分けない。合言葉を入れ直すとclientが変わるが、同じ操作は同じIDで届く。
   */
  const ops = new Map();
  /** 処理済みなら真を返す。まだなら処理済みとして覚える。 */
  function handled(op) {
    const now = Date.now();
    for (const [id, expiry] of ops) if (expiry < now) ops.delete(id);
    if (ops.has(op)) return true;
    // Mapは入れた順に並ぶので、上限を超えたら古いものから忘れる
    if (ops.size >= MC_OP_LIMIT) ops.delete(ops.keys().next().value);
    ops.set(op, now + MC_OP_TTL_MS);
    return false;
  }
  /** 受信のストリーム。タブごとの接続（client）につき1本。 */
  const streams = new Map();
  let script;
  const pairing = key && createPairing((text) => proof(key, text));
  const passphrases = createPassphrases();

  // 発行側（拡張ホスト）から合言葉のハッシュを登録する経路。鍵を持つ側だけが署名できる。
  function registrationAuthorized(req, hash) {
    const match = /^MC-REGISTER (\d{13})\.([a-f0-9]{64})$/.exec(req.headers.authorization ?? '');
    if (!match || Math.abs(Date.now() - Number(match[1])) > 30000) return false;
    const expected = proof(key, 'passphrase:' + match[1] + ':' + hash);
    return timingSafeEqual(Buffer.from(expected), Buffer.from(match[2]));
  }

  /** `op`は操作ID（Issue #2565）。あれば署名の対象に含める。 */
  function authenticated(req, content, secret, op) {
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
    const parts = [instance, nonce, req.method, req.url, content];
    if (op !== undefined) parts.push(op);
    const expected = proof(secret, parts.join('\n'));
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return false;
    used.set(nonce, timestamp + 30000);
    return true;
  }
  function openStream(req, res, client) {
    if (!streams.has(client) && streams.size >= MC_MAX_STREAMS) return res.writeHead(429).end();
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    const write = (line) => {
      if (res.destroyed) return false;
      const flushed = res.write(line + '\n');
      // 画面が読めずに溜まり続けたら切る。切れた画面は読み直して最初からそろえる。
      // 書いた後で測り、上限を跨ぐ大きな1件も溜めたままにしない
      if (res.writableLength > MC_STREAM_BUFFER_LIMIT) {
        res.destroy();
        return false;
      }
      return flushed;
    };
    // 画面を開けなかった接続は登録しない。登録した後で失敗すると、viewの無い接続へ送信が届いて落ちる
    let view;
    try {
      view = missionControl.open((message) => write(JSON.stringify(message)));
    } catch {
      return res.headersSent ? res.destroy() : res.writeHead(500).end();
    }
    res.flushHeaders();
    // 同じタブの古い接続は、新しい画面を開けてから切る
    streams.get(client)?.res.destroy();
    const entry = { res, view };
    streams.set(client, entry);
    const keepAlive = setInterval(() => write(''), MC_KEEPALIVE_MS);
    res.on('close', () => {
      clearInterval(keepAlive);
      if (streams.get(client) === entry) streams.delete(client);
      entry.view.close();
    });
  }
  const { host, origin } = webAddress(port, key);
  const loopback = webAddress(port).host;
  return listener.on('request', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const json = (data, status = 200) => {
      const value = JSON.stringify(data);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(value);
    };
    if (
      (req.headers.host !== host && req.headers.host !== loopback) ||
      !req.url.startsWith('/') ||
      (req.headers.origin && req.headers.origin !== origin) ||
      ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])
    ) {
      // 旧版のタブも一覧取得のエラー本文を表示できる。新しい接続先は返さない。
      if (
        key &&
        req.headers.host !== host &&
        /^mc-[a-f0-9]{32}\.localhost(:\d+)?$/.test(req.headers.host)
      ) {
        const error = 'VS CodeのMission Controlで地球儀ボタンを押してWebUIを開き直してください。';
        if (req.url === '/') {
          return res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error);
        }
        return json({ error, reopen: true }, 403);
      }
      return res.writeHead(403).end();
    }
    try {
      const url = new URL(origin + req.url);
      const internal = key && req.headers.host === loopback;
      const secret = pairing?.secretFor(req.headers['x-mission-client']);
      // 固定IPでは拡張ホスト同士の照合だけを行う。
      if (key && req.method === 'GET' && url.pathname === '/health') {
        const nonce = url.searchParams.get('nonce');
        if (!/^[a-f0-9]{32}$/.test(nonce)) return res.writeHead(400).end();
        if (!internal && !secret) return res.writeHead(401).end();
        res.setHeader('Content-Length', '66');
        res.setHeader('X-Mission-Instance', instance);
        return json(proof(internal ? key : secret, 'owner:' + instance + ':' + nonce));
      }
      if (key && internal && req.method === 'POST' && url.pathname === '/api/passphrase') {
        let hash;
        try {
          hash = JSON.parse(await body(req, 1024))?.hash;
        } catch {
          return res.writeHead(400).end();
        }
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))
          return res.writeHead(400).end();
        if (!registrationAuthorized(req, hash)) return res.writeHead(401).end();
        return passphrases.register(hash) ? res.writeHead(204).end() : res.writeHead(429).end();
      }
      if (req.headers.host !== host) return res.writeHead(403).end();
      if (req.method === 'GET' && missionControl && key && url.pathname === '/mc') {
        res.setHeader('Content-Security-Policy', MC_CSP);
        return res
          .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          .end(missionControlPage(missionControl.styles));
      }
      if (
        req.method === 'GET' &&
        missionControl &&
        key &&
        url.pathname === '/mc/missionControl.js'
      ) {
        script ??= await readFile(missionControl.script);
        return res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(script);
      }
      // HTML報告の本文（Issue #2519）。iframeの読み込みには署名のヘッダを付けられないので、
      // 署名した要求で発行した1回限り・60秒のURLで読む
      const reportPath =
        req.method === 'GET' && missionControl && key && MC_REPORT_PATH.exec(url.pathname);
      if (reportPath) {
        const entry = reportUrls.get(reportPath[1]);
        reportUrls.delete(reportPath[1]);
        const html =
          entry && entry.expiry >= Date.now()
            ? await readReport(entry.file).catch(() => undefined)
            : undefined;
        if (html === undefined) {
          // iframeの中に理由を出す。空の404だと枠が白いまま残り、何が起きたか分からない
          res.setHeader('Content-Security-Policy', MC_REPORT_MISSING_CSP);
          return res
            .writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
            .end(MC_REPORT_MISSING);
        }
        res.setHeader('Content-Security-Policy', reportCsp(html));
        return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      }
      // 拡張から起動したときの配信はMission Control（React版）だけにする（Issue #2520）。
      // 旧画面は単体起動（standalone.js）専用で、入口の`/`は`/mc`へ回す。`#`の合言葉は転送先へ引き継がれる。
      const extensionServed = Boolean(missionControl && key);
      if (extensionServed && req.method === 'GET' && url.pathname === '/') {
        return res.writeHead(302, { Location: '/mc', 'Cache-Control': 'no-store' }).end();
      }
      if (extensionServed && req.method === 'GET' && LEGACY_ROUTES.has(url.pathname)) {
        return res.writeHead(404).end();
      }
      if (req.method === 'GET') {
        const file = files.get(url.pathname);
        if (file) {
          try {
            file.data ??= await readFile(file.url);
          } catch (error) {
            // 拡張の同梱には旧画面が入らない（Issue #2520）。同梱物から単体起動したときの案内
            if (error?.code !== 'ENOENT') throw error;
            return res
              .writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
              .end('この画面のファイルがありません。単体起動はリポジトリから行ってください。');
          }
          return res
            .writeHead(200, { 'Content-Type': file.type + '; charset=utf-8' })
            .end(file.data);
        }
      }
      if (req.headers['x-mission-control'] !== '1') return res.writeHead(401).end();
      if (
        key &&
        req.method === 'POST' &&
        url.pathname === '/api/connect' &&
        req.headers.origin === origin
      ) {
        // 1回限りの合言葉を持つタブにだけ鍵を渡す。合言葉は初回の接続でしか使えない（Issue #2553）
        let phrase;
        try {
          phrase = JSON.parse(await body(req, 1024))?.passphrase;
        } catch {
          return res.writeHead(401).end();
        }
        if (!passphrases.consume(phrase)) return res.writeHead(401).end();
        return json(pairing.issue());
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
      if (
        req.method === 'POST' &&
        url.pathname === '/api/mc/post' &&
        missionControl &&
        key &&
        req.headers.origin === origin &&
        req.headers['content-type'] === 'application/json'
      ) {
        // 大きい本文を読み込む前に、接続中の画面と署名の形を確かめる。署名は本文を含むので、
        // 照合そのものは読み込んだ後に行う
        const stream = streams.get(req.headers['x-mission-client']);
        if (!stream) return json({ error: '画面を読み直してください' }, 409);
        if (!/^MC \d{13}\.[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(req.headers.authorization ?? ''))
          return res.writeHead(401).end();
        // 操作ID（Issue #2565）は署名に含めるので、形の違うものは受けない
        const op = req.headers['x-mission-op'];
        if (op !== undefined && (typeof op !== 'string' || !MC_OP_PATTERN.test(op)))
          return json({ error: '操作の形式かサイズを確認してください' }, 400);
        let data;
        let size;
        try {
          const content = await body(req, MC_POST_LIMIT);
          if (!authenticated(req, content, secret, op)) return res.writeHead(401).end();
          size = Buffer.byteLength(content);
          data = JSON.parse(content);
        } catch {
          return json({ error: '操作の形式かサイズを確認してください' }, 400);
        }
        if (size > MC_POST_SMALL_LIMIT && !withAttachments(data)) {
          return json({ error: '操作の形式かサイズを確認してください' }, 413);
        }
        // 読み込みの間に接続が閉じていれば送らない
        if (streams.get(req.headers['x-mission-client']) !== stream)
          return json({ error: '画面を読み直してください' }, 409);
        // 読み直した画面が送り直した操作は、このサーバで処理済みなら実行しない。届かなかった
        // 操作を処理済みとしないよう、409の判定より後で覚える
        if (op !== undefined && handled(op)) return json({ ok: true, duplicate: true });
        stream.view.receive(data);
        return json({ ok: true });
      }
      if (req.method !== 'GET') return res.writeHead(405).end();
      if (!authenticated(req, '', secret)) return res.writeHead(401).end();
      if (url.pathname === '/api/mc/stream') {
        if (!missionControl || !key) return res.writeHead(404).end();
        return openStream(req, res, req.headers['x-mission-client']);
      }
      if (url.pathname === '/api/sessions') {
        const state = await sessions(storage);
        const dock = await noteDock();
        const result = {
          ...state,
          projects: dock.projects,
          integrations: { notedock: dock.enabled, forge },
          connected: Boolean(control && key),
        };
        const tag = createHash('sha256').update(JSON.stringify(result)).digest('hex');
        res.setHeader('ETag', '"' + tag + '"');
        if (req.headers['if-none-match'] === res.getHeader('ETag')) return res.writeHead(304).end();
        return json(result);
      }
      if (url.pathname === '/api/mc/report') {
        if (!missionControl || !key) return res.writeHead(404).end();
        const file = await sessionReport(
          {
            windowId: url.searchParams.get('windowId'),
            provider: url.searchParams.get('provider'),
            threadId: url.searchParams.get('threadId'),
          },
          storage,
        );
        if (!file) return json({ error: 'この会話のHTML報告はありません' }, 404);
        return json({ url: issueReportUrl(file) });
      }
      if (url.pathname === '/api/notes') {
        const dock = await noteDock();
        return json(await dock.notes(url.searchParams.get('project'), url.searchParams.get('q')));
      }
      if (url.pathname === '/api/notes/item') {
        const dock = await noteDock();
        return json(await dock.note(url.searchParams.get('id')));
      }
      // ブラウザー版MCのNoteDock欄が、使えるかと選べるプロジェクトだけを受け取る（Issue #2519）
      if (url.pathname === '/api/notes/config') {
        const dock = await noteDock();
        return json({ enabled: dock.enabled, projects: dock.projects });
      }
      res.writeHead(404).end();
    } catch {
      const dock = await noteDock();
      json(
        {
          error:
            req.method === 'POST'
              ? '操作結果を確認できません。拡張で状態を確認してください'
              : '拡張の保存先とアクセス権を確認してください',
          projects: dock.projects,
          integrations: { notedock: dock.enabled, forge },
        },
        503,
      );
    }
  });
}
