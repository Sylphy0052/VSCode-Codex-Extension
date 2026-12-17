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
  // 送り終わっていない操作の控え（Issue #2565）。送信の失敗で読み直したとき、読み直した画面が
  // 送り直す。サーバは操作ID（`X-Mission-Op`）で、同じサーバで処理済みの操作を実行しない
  const PENDING_KEY = 'mission-control-pending';
  const PENDING_ITEM_LIMIT = 256 * 1024;
  const PENDING_TOTAL_LIMIT = 1024 * 1024;
  // サーバが操作IDを覚えている時間（server.jsのMC_OP_TTL_MS）。これより古い控えは送り直さない
  const PENDING_TTL_MS = 10 * 60 * 1000;
  // 送り直しが続けて失敗（例外・409で読み直し）したら諦める回数
  const RESEND_TRIES = 2;
  // 読み直した後に送り直しても意味が変わらない操作
  const RESEND_TYPES = new Set([
    'launch',
    'lifecycle',
    'runOp',
    'runParallel',
    'runStart',
    'runTaskOp',
    'issueStart',
    'roundtableStart',
    'roundtableCancel',
    'todoSave',
    'todoDone',
    'todoDelete',
    'templateSave',
    'templateDelete',
    'referenceSave',
    'referenceRevoke',
    'referenceDelete',
    'referenceCite',
    'referenceFromHandoff',
    'setPref',
    'saveFilter',
    'deleteFilter',
    'reviewAck',
    'resume',
    'resumeDismiss',
    'configSyncApply',
  ]);
  // `control`のうち送り直す操作。応答待ちのIDで照合されるもの（回答・承認）も含む
  const RESEND_CONTROL_ACTIONS = new Set([
    'send',
    'answerQuestion',
    'answerPrompt',
    'answerTaskRunQuestion',
    'approvalDecision',
    'rename',
    'pin',
    'unpin',
    'markRead',
    'changeSetting',
    'cancelQueued',
    'pauseLoop',
    'resumeLoop',
  ]);
  // 状態を変えるが送り直さない操作。画面で確かめた状態を前提にする・大きすぎて控えられない・
  // ダイアログを開く。会話の`seq`は新しい画面の番号と衝突する。消えたことを件数で知らせる
  const UNSENT_CONTROL_ACTIONS = new Set([
    'clear',
    'rewind',
    'fork',
    'handoff',
    'interrupt',
    'sideQuestion',
    'handoffDecision',
    'sendWithAttachments',
  ]);
  const RESEND_TEXT = (sent, unsent) =>
    '前の画面で送り終わらなかった操作のうち、' +
    (sent > 0 ? sent + '件を送り直しました。' : '') +
    (unsent > 0 ? unsent + '件（会話の送信・古い操作など）は送り直していません。' : '') +
    '状態を確かめてください。';
  let session;
  let instance;
  let streamOpen = false;
  const queue = [];
  const pending = loadPending();
  // 前の画面から引き継いだ控え（写し）。この画面の`ready`の直後に送り直す
  let restored = pending.map((entry) => ({ ...entry }));
  let resendSeq = 0;

  function resendable(message) {
    if (message?.type === 'control') return RESEND_CONTROL_ACTIONS.has(message.action);
    return RESEND_TYPES.has(message?.type);
  }

  function tracked(message) {
    if (resendable(message)) return true;
    if (message?.type === 'conversation') return message.action === 'execute';
    if (message?.type === 'control') return UNSENT_CONTROL_ACTIONS.has(message.action);
    return message?.type === 'runCommand' || message?.type === 'reloadWindow';
  }

  function loadPending() {
    try {
      const value = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? '[]');
      return Array.isArray(value) ? value.filter((entry) => typeof entry?.op === 'string') : [];
    } catch {
      return [];
    }
  }

  function storePending() {
    if (pending.length === 0) sessionStorage.removeItem(PENDING_KEY);
    else sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  }

  function savePending() {
    try {
      storePending();
      return;
    } catch {
      // 入り切らない。新しいものから本文を捨て、件数だけ残す（読み直した後に送り直さなかった
      // 件数として知らせる）
    }
    for (let i = pending.length - 1; i >= 0; i--) {
      if (!pending[i].message) continue;
      pending[i] = { ...pending[i], message: undefined };
      try {
        storePending();
        return;
      } catch {
        // まだ入らない
      }
    }
    // 件数も控えられない。読み直すと黙って消える
  }

  // 状態を変える操作を控える。送り直せる操作だけ本文を残す。1件と合計の大きさに上限を設ける
  function keep(item) {
    if (!tracked(item.message)) return;
    const entry = { op: item.op, at: Date.now() };
    if (resendable(item.message)) {
      try {
        const size = JSON.stringify(item.message).length;
        const total = JSON.stringify(pending).length;
        if (size <= PENDING_ITEM_LIMIT && total + size <= PENDING_TOTAL_LIMIT)
          entry.message = item.message;
      } catch {
        // 文字列にできない操作は控えない
      }
    }
    pending.push(entry);
    savePending();
  }

  function settle(item) {
    const index = pending.findIndex((entry) => entry.op === item.op);
    if (index < 0) return;
    pending.splice(index, 1);
    savePending();
  }

  // 送り直してよい控えか。サーバが操作IDを覚えている間（`MC_OP_TTL_MS`）で、送り直しが続けて
  // 失敗していないものに限る。古い操作を遅れて実行しない
  function fresh(entry) {
    return (
      entry.message !== undefined &&
      typeof entry.at === 'number' &&
      Date.now() - entry.at <= PENDING_TTL_MS &&
      (entry.tries ?? 0) < RESEND_TRIES
    );
  }

  // この画面の`ready`の後ろへ、前の画面の控えを並べる。応答待ちの番号（`seq`）は負に付け替える。
  // 新しい画面の番号は1から振り直すので、元の番号のままだと別の要求の応答と取り違える
  function resendRestored() {
    if (restored.length === 0) return;
    let sent = 0;
    let unsent = 0;
    for (const entry of restored) {
      if (!fresh(entry)) {
        unsent += 1;
        settle(entry);
        continue;
      }
      const index = pending.findIndex((kept) => kept.op === entry.op);
      if (index >= 0) pending[index] = { ...pending[index], tries: (entry.tries ?? 0) + 1 };
      const message =
        typeof entry.message.seq === 'number'
          ? { ...entry.message, seq: --resendSeq }
          : entry.message;
      queue.push({ op: entry.op, message });
      sent += 1;
    }
    savePending();
    restored = [];
    notify(RESEND_TEXT(sent, unsent));
  }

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

  // 操作ID（`op`）は署名に含める。経路の途中で別の処理済みIDへ差し替えられないようにする
  async function headers(method, path, body, op) {
    const nonce = Date.now() + '.' + crypto.randomUUID();
    const parts = [instance, nonce, method, path, body ?? ''];
    if (op !== undefined) parts.push(op);
    const signature = await sign(parts.join('\n'));
    const result = {
      'X-Mission-Control': '1',
      'X-Mission-Client': session.client,
      Authorization: 'MC ' + nonce + '.' + signature,
    };
    if (body !== undefined) result['Content-Type'] = 'application/json';
    return result;
  }

  async function send({ op, message }) {
    const body = JSON.stringify(message);
    const response = await fetch('/api/mc/post', {
      method: 'POST',
      headers: { ...(await headers('POST', '/api/mc/post', body, op)), 'X-Mission-Op': op },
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
    // 拒否は届いた結果なので、控えから外す（送り直さない）
    if (message?.type === 'conversation')
      throw Object.assign(new Error('Conversation rejected'), { settled: true });
    notify(error);
    reject(message, error);
  }

  // 応答を待っている画面へ、届かなかったことを返す（bridge.tsの`request`と`call`の待ち合わせ）
  function reject(message, error) {
    // 送り直した操作（負の番号）は待っている画面が無い。通知は出し済み
    if (typeof message?.seq !== 'number' || message.seq < 0) return;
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
    const item = queue.shift();
    // 送れた・この1件だけ拒否された操作は控えから外す。通信の例外・409・401では控えを残して
    // 読み直し、読み直した画面が送り直す
    send(item)
      .then(
        () => settle(item),
        (error) => {
          if (error?.settled) settle(item);
          return retryOrReject(error);
        },
      )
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
    // 送り直した操作の応答（負の番号）は、待っている画面が無い。失敗だけ知らせる
    if ((data?.type === 'reply' || data?.type === 'controlResult') && data.seq < 0) {
      if (data.ok === false)
        notify('送り直した操作が失敗しました' + (data.error ? '（' + data.error + '）' : ''));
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

  // HTML報告を開く1回限りのURLを、署名した要求で受け取る（Issue #2519、browserBridge.ts）。
  // 報告の位置は受け取らず、URLだけを返す
  async function reportUrl(target) {
    if (!session || !instance) return { ok: false, error: '接続し直してから開いてください' };
    const path =
      '/api/mc/report?' +
      ['windowId', 'provider', 'threadId']
        .map((name) => name + '=' + encodeURIComponent(String(target?.[name] ?? '')))
        .join('&');
    try {
      const response = await fetch(path, {
        headers: await headers('GET', path),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      const data = await response.json().catch(() => undefined);
      if (
        response.ok &&
        typeof data?.url === 'string' &&
        /^\/mc\/report\/[a-f0-9]{64}$/.test(data.url)
      )
        return { ok: true, url: data.url };
      return {
        ok: false,
        error: typeof data?.error === 'string' ? data.error : 'HTML報告を開けませんでした',
      };
    } catch {
      return { ok: false, error: 'HTML報告を開けませんでした' };
    }
  }

  // NoteDockの設定・一覧・本文を、署名した要求で受け取る（Issue #2519、browserBridge.ts）。
  // 経路はここで組み、画面からは種類と値だけを受け取る。応答の形は画面の側で確かめる
  async function noteDock(request) {
    if (!session || !instance) return { ok: false, error: '接続し直してから開いてください' };
    let path;
    if (request?.kind === 'config') path = '/api/notes/config';
    else if (request?.kind === 'item' && Number.isSafeInteger(request.id) && request.id > 0)
      path = '/api/notes/item?id=' + String(request.id);
    else if (request?.kind === 'list') {
      const params = [];
      if (request.project !== null && request.project !== undefined)
        params.push('project=' + encodeURIComponent(String(request.project)));
      if (typeof request.query === 'string' && request.query !== '')
        params.push('q=' + encodeURIComponent(request.query));
      path = '/api/notes' + (params.length ? '?' + params.join('&') : '');
    } else return { ok: false, error: 'NoteDockの要求を確認してください' };
    try {
      const response = await fetch(path, {
        headers: await headers('GET', path),
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      const data = await response.json().catch(() => undefined);
      if (!response.ok || data === undefined)
        return {
          ok: false,
          error: typeof data?.error === 'string' ? data.error : 'NoteDockを読み込めませんでした',
        };
      return { ok: true, data };
    } catch {
      return { ok: false, error: 'NoteDockを読み込めませんでした' };
    }
  }

  // 画面はこれを見て、VS Codeのダイアログに頼る操作をブラウザーの中で済ませる（browserBridge.ts）
  window.__missionControlBrowser = true;
  window.__missionControlReportUrl = reportUrl;
  window.__missionControlNoteDock = noteDock;
  window.acquireVsCodeApi = () => ({
    postMessage(message) {
      const item = { op: crypto.randomUUID(), message };
      keep(item);
      queue.push(item);
      if (message?.type === 'ready') resendRestored();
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
