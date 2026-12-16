import { randomBytes } from 'node:crypto';

// 配信担当が交代しても、共有鍵とタブのIDから同じ署名鍵を再現できる。
export function createPairing(sign) {
  function secretFor(client) {
    if (/^[a-f0-9]{32}$/.test(client)) return sign('client:' + client);
  }

  function issue() {
    const client = randomBytes(16).toString('hex');
    return { client, secret: secretFor(client) };
  }

  return { issue, secretFor };
}
