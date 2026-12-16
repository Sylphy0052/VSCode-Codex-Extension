import { randomBytes, randomUUID } from 'node:crypto';
import {
  lstatSync,
  lutimesSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { makeServer, proof, webAddress } from './server.js';

// OSの排他listenで所有者を決める。ポートの使用だけでは別サービスと区別できない。
export function attach({ port, storage, control, openBrowser, warn, manual = false }) {
  const origin = webAddress(port).origin;
  const ticket = join(storage, 'mission-web-' + port + '.key');
  const joinedAt = Date.now();
  let server;
  let key;
  let disposed = false;
  let timer;
  let inFlight;
  let warned = false;
  let showRequested = false;
  let membership;

  function prefix(value) {
    return 'mission-web-' + port + '.member-' + proof(value, 'standby').slice(0, 32) + '.';
  }

  function leave() {
    if (!membership) return;
    try {
      unlinkSync(membership);
    } catch (error) {
      if (error.code !== 'ENOENT') warn('WebUIの参加記録を解除できませんでした。');
    }
    membership = undefined;
  }

  // 配信担当も含め、同じ鍵を使うウィンドウごとに参加記録を1つ持つ。
  function registerMember(value) {
    if (disposed) return;
    if (key !== value) leave();
    if (membership) {
      const now = new Date();
      lutimesSync(membership, now, now);
    } else {
      const path = join(storage, prefix(value) + process.pid + '.' + randomUUID());
      writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
      membership = path;
    }
    key = value;
    return key;
  }

  function hasMember(value) {
    const start = prefix(value);
    const entries = readdirSync(storage, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(start)) continue;
      const pid = Number(entry.name.slice(start.length).split('.')[0]);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      try {
        // 強制終了で残った記録は、PIDの再利用に備えて更新時刻でも絞る。
        const stat = lstatSync(join(storage, entry.name));
        if (!stat.isFile() || Date.now() - stat.mtimeMs > 45000) continue;
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if (error.code === 'EPERM') return true;
        if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
      }
    }
    return false;
  }

  async function existing() {
    const candidate = await readFile(ticket, 'utf8');
    if (!/^[a-f0-9]{64}$/.test(candidate)) return;
    const nonce = randomBytes(16).toString('hex');
    const response = await fetch(origin + '/health?nonce=' + nonce, {
      redirect: 'error',
      signal: AbortSignal.timeout(1500),
    });
    const instance = response.headers.get('X-Mission-Instance');
    if (
      !response.ok ||
      !/^[a-f0-9]{32}$/.test(instance) ||
      response.headers.get('content-length') !== '66'
    ) {
      await response.body?.cancel();
      return;
    }
    if ((await response.json()) === proof(candidate, 'owner:' + instance + ':' + nonce))
      return { candidate, instance };
  }

  function stop() {
    if (!server) return;
    // 終了時に待ち受けを解放する前に、同時起動中のウィンドウへ交代時刻を残す。
    try {
      const now = new Date();
      lutimesSync(ticket, now, now);
    } catch {
      warn('WebUIの引き継ぎ時刻を記録できませんでした。');
    }
    server.close();
    server.closeAllConnections();
    server = undefined;
  }

  function handoverKey(contended) {
    // 同時起動中の交代か、同じ鍵で参加中のウィンドウがある場合だけ引き継ぐ。
    try {
      const stat = lstatSync(ticket);
      if (!stat.isFile() || stat.size !== 64) return;
      const value = readFileSync(ticket, 'utf8');
      if (!/^[a-f0-9]{64}$/.test(value)) return;
      if (contended && Math.round(stat.mtimeMs) >= joinedAt) return value;
      if (hasMember(value)) return value;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async function acquire(retry = true) {
    if (disposed) return;
    if (server) return registerMember(key);
    // 初回の非同期照合中に配信担当が終了しても、次に起動したウィンドウが参加を検出できる。
    if (!key) {
      const shared = handoverKey(!retry);
      if (shared) registerMember(shared);
    }
    if (key) {
      try {
        const verified = await existing();
        if (verified) return registerMember(verified.candidate);
      } catch {
        // 終了した所有者に代わり、このウィンドウも排他listenを試す。
      }
    }
    if (disposed) return;
    const candidate = key ?? randomBytes(32).toString('hex');
    const next = makeServer({ port, storage, key: candidate, control });
    try {
      await new Promise((resolve, reject) => {
        next.once('error', reject);
        next.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
      });
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      if (!retry) throw new Error('Port in use');
      // 同時起動した別ウィンドウが鍵の公開を終えるのを待つ。
      for (const delay of [100, 300, 800]) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (disposed) return;
        try {
          const verified = await existing();
          if (verified) return registerMember(verified.candidate);
        } catch {
          // 所有者の終了や起動途中なら、次の照合まで待つ。
        }
      }
      // 鍵だけでは相手を信用しない。署名を確認できなければ、自分でポートを確保する。
      return acquire(false);
    }
    next.on('error', () => {
      if (!disposed) warn('WebUIとの接続に失敗しました。');
    });
    if (disposed) {
      next.close();
      return;
    }
    // 公開が終わるまでdisposeから切り離し、後続の所有者と鍵の書き込みを競合させない。
    const first = !key;
    const temp = ticket + '.' + randomBytes(8).toString('hex');
    try {
      await mkdir(storage, { recursive: true, mode: 0o700 });
      await writeFile(temp, candidate, { flag: 'wx', mode: 0o600 });
      if (disposed) {
        await unlink(temp);
        next.close();
        next.closeAllConnections();
        return;
      }
      await rename(temp, ticket);
      if (!disposed) registerMember(candidate);
      server = next;
    } catch (error) {
      await unlink(temp).catch(() => {});
      next.close();
      next.closeAllConnections();
      throw error;
    }
    if (disposed) {
      stop();
      return;
    }
    if (first) showRequested = true;
    return key;
  }

  async function reveal(value) {
    if (
      !disposed &&
      !(await Promise.resolve()
        .then(() => openBrowser(webAddress(port, value).href))
        .catch(() => false))
    )
      warn('ブラウザーを開けませんでした。Mission Controlの地球儀ボタンから再試行してください。');
  }

  // 番号を入力したウィンドウが配信担当とは限らない。担当を照合してから署名して渡す。
  async function confirm(code) {
    if (disposed || !/^\d{8}$/.test(code)) return false;
    const owner = await existing();
    if (disposed || !owner || owner.candidate !== key) return false;
    const path = '/pair/confirm';
    const nonce = Date.now() + '.' + randomUUID();
    const content = [owner.instance, nonce, 'POST', path, code].join('\n');
    const response = await fetch(origin + path, {
      method: 'POST',
      headers: { Authorization: 'MC ' + nonce + '.' + proof(key, content) },
      body: code,
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    await response.body?.cancel();
    return response.status === 204;
  }

  function ensure(manual) {
    showRequested ||= manual;
    if (inFlight) return inFlight;
    clearTimeout(timer);
    inFlight = acquire()
      .then((value) => {
        if (value && showRequested) return reveal(value);
      })
      .catch(() => {
        if (!disposed && (!warned || showRequested))
          warn(
            'WebUIを起動できません。ポート' + port + 'の使用状況と拡張の保存先を確認してください。',
          );
        warned = true;
      })
      .finally(() => {
        showRequested = false;
        inFlight = undefined;
        if (!disposed) timer = setTimeout(() => ensure(false), 10000);
      });
    return inFlight;
  }

  return {
    ready: ensure(manual),
    confirm,
    show: () => ensure(true),
    dispose() {
      disposed = true;
      clearTimeout(timer);
      leave();
      stop();
    },
  };
}
