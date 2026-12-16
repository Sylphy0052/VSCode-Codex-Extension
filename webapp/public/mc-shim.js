// ブラウザー版Mission Control（Issue #2517）で、VS Codeのwebviewの`acquireVsCodeApi`の代わりを置く。
// 画面（dist/missionControl.js）はこのファイルの後に読み込まれ、VS Code版と同じ部品で描く。
// ホストへの送信は署名付きのPOST、ホストからの受信は同じ鍵で署名した`fetch`のストリーム。
(() => {
  const encode = (value) => new TextEncoder().encode(value);
  const STATE_KEY = 'mission-control-state';
  const RECONNECT_MS = 1000;
  let session;
  let instance;
  let streamOpen = false;
  const queue = [];

  async function connect() {
    const response = await fetch('/api/connect', {
      method: 'POST',
      headers: { 'X-Mission-Control': '1' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Connection failed');
    const { client, secret } = await response.json();
    if (!/^[a-f0-9]{32}$/.test(client) || !/^[a-f0-9]{64}$/.test(secret))
      throw new Error('Invalid connection response');
    const key = await crypto.subtle.importKey(
      'raw',
      encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    return { client, key };
  }

  async function sign(text) {
    const bytes = await crypto.subtle.sign('HMAC', session.key, encode(text));
    return Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, '0')).join('');
  }

  async function owner() {
    const nonce = crypto.randomUUID().replaceAll('-', '');
    const response = await fetch('/health?nonce=' + nonce, {
      redirect: 'error',
      headers: { 'X-Mission-Client': session.client },
      signal: AbortSignal.timeout(3000),
    });
    const id = response.headers.get('X-Mission-Instance');
    if (!response.ok || !/^[a-f0-9]{32}$/.test(id)) throw new Error('No owner');
    if ((await response.json()) !== (await sign('owner:' + id + ':' + nonce)))
      throw new Error('Owner mismatch');
    return id;
  }

  async function headers(method, path, body) {
    const nonce = Date.now() + '.' + crypto.randomUUID();
    const signature = await sign([instance, nonce, method, path, body ?? ''].join('\n'));
    const result = {
      'X-Mission-Control': '1',
      'X-Mission-Client': session.client,
      Authorization: 'MC ' + nonce + '.' + signature,
    };
    if (body !== undefined) result['Content-Type'] = 'application/json';
    return result;
  }

  async function send(message) {
    const body = JSON.stringify(message);
    const response = await fetch('/api/mc/post', {
      method: 'POST',
      headers: await headers('POST', '/api/mc/post', body),
      body,
      redirect: 'error',
    });
    if (!response.ok) throw new Error('Post failed: ' + response.status);
  }

  function flush() {
    // 順序を保つため、1件ずつ送る
    if (!streamOpen || queue.length === 0 || flush.running) return;
    flush.running = true;
    const message = queue.shift();
    send(message)
      .catch(() => reconnect())
      .finally(() => {
        flush.running = false;
        flush();
      });
  }

  function deliver(line) {
    if (!line) return;
    let data;
    try {
      data = JSON.parse(line);
    } catch {
      return;
    }
    window.dispatchEvent(new MessageEvent('message', { data }));
  }

  let reconnecting = false;
  function reconnect() {
    if (reconnecting) return;
    reconnecting = true;
    streamOpen = false;
    document.body?.setAttribute('data-mc-disconnected', '');
    // ホスト側の画面の状態は接続ごとに作り直すので、ページごと読み直して最初からそろえる。
    // 配信担当の交代中に読み直すとエラーページになり、そこから戻れない。応答を確かめてから読む
    const retry = () => {
      fetch(location.href, {
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      })
        .then((response) => (response.ok ? location.reload() : setTimeout(retry, RECONNECT_MS)))
        .catch(() => setTimeout(retry, RECONNECT_MS));
    };
    setTimeout(retry, RECONNECT_MS);
  }

  async function stream() {
    session = await connect();
    instance = await owner();
    const response = await fetch('/api/mc/stream', {
      headers: await headers('GET', '/api/mc/stream'),
      redirect: 'error',
    });
    if (response.status === 404) {
      // 配信担当のウィンドウがMCの画面を持たない（拡張なしの単独起動など）。読み直しても変わらない
      document.body.textContent = 'このWebUIではMission Controlの画面を使えません。';
      return;
    }
    if (!response.ok || !response.body) throw new Error('Stream failed: ' + response.status);
    streamOpen = true;
    flush();
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffered = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffered += value;
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) deliver(line);
    }
    throw new Error('Stream closed');
  }

  // 画面はこれを見て、VS Codeのダイアログに頼る操作をブラウザーの中で済ませる（browserBridge.ts）
  window.__missionControlBrowser = true;
  window.acquireVsCodeApi = () => ({
    postMessage(message) {
      queue.push(message);
      flush();
    },
    getState() {
      try {
        const value = sessionStorage.getItem(STATE_KEY);
        return value === null ? undefined : JSON.parse(value);
      } catch {
        return undefined;
      }
    },
    setState(state) {
      try {
        sessionStorage.setItem(STATE_KEY, JSON.stringify(state));
      } catch {
        // 保存できなくても画面は動く
      }
    },
  });

  stream().catch(() => reconnect());
})();
