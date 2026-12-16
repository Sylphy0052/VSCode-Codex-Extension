import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const lifetime = 120000;
const limit = 16;

export function createPairing(storage, port, sign) {
  const file = join(storage, 'mission-web-' + port + '.grants');
  const pending = new Map();
  let approved;

  // 待ち受けを獲得した後に読む。承認済みの引換情報だけを配信担当間で引き継ぐ。
  function expire(now) {
    if (!approved) {
      try {
        const { entries, signature } = JSON.parse(readFileSync(file, 'utf8'));
        approved = new Map(signature === sign('grants:' + JSON.stringify(entries)) ? entries : []);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        approved = new Map();
      }
    }
    for (const [id, item] of pending) if (item.expires <= now) pending.delete(id);
    for (const [id, expires] of approved) if (expires <= now) approved.delete(id);
  }

  // 最大16件。確認・引き換えの途中で担当交代や別のリクエストを挟まない。
  function save(next) {
    const entries = [...next];
    const signature = sign('grants:' + JSON.stringify(entries));
    const temp = file + '.' + randomBytes(8).toString('hex');
    writeFileSync(temp, JSON.stringify({ entries, signature }), { flag: 'wx', mode: 0o600 });
    try {
      renameSync(temp, file);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    }
    approved = next;
  }

  function confirm(code) {
    const now = Date.now();
    expire(now);
    for (const [id, item] of pending) {
      if (item.code !== code) continue;
      save(new Map(approved).set(id, now + lifetime));
      pending.delete(id);
      return true;
    }
    return false;
  }

  function poll(token, json) {
    const now = Date.now();
    expire(now);
    if (token === undefined) {
      if (pending.size + approved.size >= limit) return json(null, 429);
      const value = randomBytes(32).toString('hex');
      let code;
      do {
        code = String(randomInt(100000000)).padStart(8, '0');
      } while ([...pending.values()].some((item) => item.code === code));
      pending.set(sign('pair:' + value), { code, expires: now + lifetime });
      return json({ token: value, code });
    }
    const id = sign('pair:' + token);
    if (pending.has(id)) return json(null, 202);
    if (!approved.has(id)) return json(null, 410);
    const next = new Map(approved);
    next.delete(id);
    save(next);
    const client = randomBytes(16).toString('hex');
    return json({ client, secret: sign('client:' + client) });
  }

  return { confirm, poll };
}
