// ブラウザー版Mission Control（Issue #2517）で、VS Codeのwebviewの`acquireVsCodeApi`の代わりを置く。
// 画面（dist/missionControl.js）はこのファイルの後に読み込まれ、VS Code版と同じ部品で描く。
// ホストへの送信は署名付きのPOST、ホストからの受信は同じ鍵で署名した`fetch`のストリーム。
(() => {
  const encode = (value) => new TextEncoder().encode(value);
  const STATE_KEY = 'mission-control-state';
  const RECONNECT_MS = 1000;
  // ホストは25秒ごとに空行を送る（server.jsのMC_KEEPALIVE_MS）。2回分届かなければ切れたとみなす
  const SILENCE_MS = 60000;
  // 配信担当の交代中は、MCの画面を持たない応答（404）が一時的に返ることがある
  const UNAVAILABLE_KEY = 'mission-control-unavailable';
  const UNAVAILABLE_RETRIES = 5;
  const NOTICE_MS = 8000;
  // 接続数の上限（429）は、ほかのタブが閉じるまで解けない。読み直さず、同じタブIDで少数回だけ試す
  const FULL_RETRIES = 3;
  const REOPEN_TEXT = 'VS CodeのMission Controlで地球儀ボタンを押してWebUIを開き直してください。';
  const REJECTED_TEXT =
    REOPEN_TEXT + '接続の合言葉が無い、期限切れ、使用済み、または接続が拒否されました。';
  const FULL_TEXT =
    '開いているタブが上限の8に達しました。ほかのタブを閉じてから再試行してください。';
  let session;
  let instance;
  let streamOpen = false;
  const queue = [];

  async function connect() {
    const { client, secret } = await window.missionConnect.connect();
    const key = await crypto.subtle.importKey(
      'raw',
      encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    return { client, key };
  }

  // 保存済みの接続や合言葉が拒否された。読み直しても直らないので、消して開き直しを案内する（Issue #2553）
  const { UnauthorizedError } = window.missionConnect;
  function rejected() {
    window.missionConnect.forget();
    streamOpen = false;
    reconnecting = true;
    showGuide(REJECTED_TEXT);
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
    if (response.status === 401) throw new UnauthorizedError('Key rejected');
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
    if (response.ok) return;
    // 409は接続が閉じた。読み直して接続し直す。401は保存済みの鍵が拒否された（読み直しても直らない）。
    // ほかの拒否（形式・サイズ）は、この1件だけの問題として扱う
    if (response.status === 401) throw new UnauthorizedError('Key rejected');
    if (response.status === 409) throw new Error('Stream gone');
    let reason;
    try {
      reason = (await response.json())?.error;
    } catch {
      // 本文の無い拒否
    }
    const error =
      (typeof reason === 'string' ? reason : '操作を送れませんでした') +
      '（' +
      response.status +
      '）';
    // `conversation`は送った番号の更新が届くまで操作を止める（bridge.tsの`busy`）。失敗を
    // 返す形が無いので、読み直して状態をそろえる
    if (message?.type === 'conversation') throw new Error('Conversation rejected');
    notify(error);
    reject(message, error);
  }

  // 応答を待っている画面へ、届かなかったことを返す（bridge.tsの`request`と`call`の待ち合わせ）
  function reject(message, error) {
    if (typeof message?.seq !== 'number') return;
    if (message.type === 'control') {
      deliver(JSON.stringify({ type: 'controlResult', seq: message.seq, ok: false, error }));
    } else {
      deliver(JSON.stringify({ type: 'reply', seq: message.seq, ok: false, error }));
    }
  }

  let noticeTimer;
  function notify(text) {
    let notice = document.getElementById('mc-notice');
    if (!notice) {
      notice = document.createElement('div');
      notice.id = 'mc-notice';
      notice.setAttribute('role', 'alert');
      document.body.append(notice);
    }
    notice.textContent = text;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => notice.remove(), NOTICE_MS);
  }

  function flush() {
    // 順序を保つため、1件ずつ送る
    if (!streamOpen || queue.length === 0 || flush.running) return;
    flush.running = true;
    const message = queue.shift();
    send(message)
      .catch(retryOrReject)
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

  async function isReopen(response) {
    try {
      return (await response.json())?.reopen === true;
    } catch {
      return false;
    }
  }

  // 自動で消えない案内。再試行を止めた理由を画面に残す
  function showGuide(text, onRetry) {
    let guide = document.getElementById('mc-guide');
    if (!guide) {
      guide = document.createElement('div');
      guide.id = 'mc-guide';
      guide.setAttribute('role', 'alert');
      document.body.append(guide);
    }
    guide.textContent = text;
    if (onRetry) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '再試行';
      button.addEventListener('click', () => {
        guide.remove();
        onRetry();
      });
      guide.append(button);
    }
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
        .then(async (response) => {
          if (response.ok) return location.reload();
          // 古いアドレスのタブは、再試行しても直らない。案内を出して止める
          if (response.status === 403 && (await isReopen(response))) return showGuide(REOPEN_TEXT);
          setTimeout(retry, RECONNECT_MS);
        })
        .catch(() => setTimeout(retry, RECONNECT_MS));
    };
    setTimeout(retry, RECONNECT_MS);
  }

  async function stream() {
    session = await connect();
    instance = await owner();
    await open();
  }

  // 429のときだけ、同じ`session`（タブID）のまま取り直す。読み直すとIDが変わり、自分の接続が上限に数えられる
  function retryOrReject(error) {
    return error instanceof UnauthorizedError ? rejected() : reconnect();
  }

  async function open() {
    let response;
    for (let attempt = 0; ; attempt++) {
      response = await fetch('/api/mc/stream', {
        headers: await headers('GET', '/api/mc/stream'),
        redirect: 'error',
      });
      if (response.status !== 429) break;
      if (attempt >= FULL_RETRIES) {
        showGuide(FULL_TEXT, () => open().catch(retryOrReject));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS));
    }
    if (response.status === 401) throw new UnauthorizedError('Key rejected');
    if (response.status === 404) {
      // 配信担当のウィンドウがMCの画面を持たない（拡張なしの単独起動など）。交代中にも一時的に
      // 返るので、数回は読み直してから諦める
      const count = Number(sessionStorage.getItem(UNAVAILABLE_KEY) ?? 0) + 1;
      sessionStorage.setItem(UNAVAILABLE_KEY, String(count));
      if (count <= UNAVAILABLE_RETRIES) throw new Error('Stream unavailable');
      sessionStorage.removeItem(UNAVAILABLE_KEY);
      document.body.textContent = 'このWebUIではMission Controlの画面を使えません。';
      return;
    }
    if (!response.ok || !response.body) throw new Error('Stream failed: ' + response.status);
    sessionStorage.removeItem(UNAVAILABLE_KEY);
    streamOpen = true;
    flush();
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let silence;
    const watch = () => {
      clearTimeout(silence);
      silence = setTimeout(() => reader.cancel().catch(() => {}), SILENCE_MS);
    };
    let buffered = '';
    try {
      for (;;) {
        watch();
        const { value, done } = await reader.read();
        if (done) break;
        buffered += value;
        const lines = buffered.split('\n');
        buffered = lines.pop() ?? '';
        for (const line of lines) deliver(line);
      }
    } finally {
      clearTimeout(silence);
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

  stream().catch(retryOrReject);
})();
