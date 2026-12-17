// 旧WebUI（app.js）とブラウザー版Mission Control（mc-shim.js）が共有する、初回接続の部品（Issue #2553）。
// 地球儀ボタンが開くURLの`#`に、1回限り・60秒の合言葉が付く。合言葉で`/api/connect`を呼び、
// 受け取った`{client, secret}`をタブごとの`sessionStorage`へ保存して、読み直しでも使い回す。
(() => {
  const STORE_KEY = 'mission-control-connection';
  const PASSPHRASE = /^[a-f0-9]{64}$/;

  // 合言葉が無い・期限切れ・使用済み、または保存済みの接続が拒否された。再試行しても直らない。
  class UnauthorizedError extends Error {}

  function stored() {
    try {
      const value = JSON.parse(sessionStorage.getItem(STORE_KEY));
      if (/^[a-f0-9]{32}$/.test(value?.client) && /^[a-f0-9]{64}$/.test(value?.secret))
        return value;
    } catch {
      // 壊れた保存値は無いものとして扱う
    }
    return undefined;
  }

  function forget() {
    try {
      sessionStorage.removeItem(STORE_KEY);
    } catch {
      // 消せなくても、次の接続で上書きする
    }
  }

  // `#`は読んだらすぐアドレス欄から消す（履歴・共有・画面の写りに残さない）
  function takePassphrase() {
    const value = location.hash.slice(1);
    if (value) history.replaceState(null, '', location.pathname + location.search);
    return PASSPHRASE.test(value) ? value : undefined;
  }

  async function connect() {
    // `#`は保存済みの接続があっても必ず消す。新しい合言葉があれば、それで接続し直す
    const passphrase = takePassphrase();
    if (!passphrase) {
      const saved = stored();
      if (saved) return saved;
      throw new UnauthorizedError('No passphrase');
    }
    const response = await fetch('/api/connect', {
      method: 'POST',
      headers: { 'X-Mission-Control': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase }),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 401) throw new UnauthorizedError('Passphrase rejected');
    if (!response.ok) throw new Error('Connection failed');
    const { client, secret } = await response.json();
    if (!/^[a-f0-9]{32}$/.test(client) || !/^[a-f0-9]{64}$/.test(secret))
      throw new Error('Invalid connection response');
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify({ client, secret }));
    } catch {
      // 保存できなくても、このページの間は使える。読み直すと合言葉が無いので案内に進む
    }
    return { client, secret };
  }

  window.missionConnect = { connect, forget, UnauthorizedError };
})();
