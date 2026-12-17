import { createHash } from 'node:crypto';

const MAX_PENDING = 16;

export const PASSPHRASE_TTL_MS = 60000;

export const hashPassphrase = (value) => createHash('sha256').update(value).digest('hex');

// 初回接続の合言葉。平文は持たず、ハッシュと期限だけを配信担当のメモリに置く（Issue #2553）。
export function createPassphrases(now = Date.now) {
  const pending = new Map();

  function prune() {
    const time = now();
    for (const [hash, expiry] of pending) if (expiry <= time) pending.delete(hash);
  }

  return {
    // 発行側が計算したハッシュを登録する。同じハッシュの再登録で期限は延ばさない。
    register(hash) {
      if (!/^[a-f0-9]{64}$/.test(hash)) return false;
      prune();
      if (pending.has(hash)) return true;
      if (pending.size >= MAX_PENDING) return false;
      pending.set(hash, now() + PASSPHRASE_TTL_MS);
      return true;
    },
    // 有効で未使用なら1回だけtrue。期限切れ・使用済み・形式違反はfalse。
    consume(value) {
      if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) return false;
      prune();
      return pending.delete(hashPassphrase(value));
    },
  };
}
