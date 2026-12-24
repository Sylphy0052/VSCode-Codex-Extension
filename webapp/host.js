import { randomBytes, randomUUID } from 'node:crypto';
import {
  lstatSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createListener, makeServer, proof, webAddress } from './server.js';
import { hashPassphrase } from './passphrase.js';

// 配信担当と待機中のウィンドウが状態を確かめ直す間隔。配信担当のウィンドウが閉じたとき、
// ブラウザーが10秒以内に同じアドレスで戻れるよう、待機側の引き継ぎをこの間隔で行う（Issue #2517）。
const RECHECK_MS = 4000;

// OSの排他listenで所有者を決める。ポートの使用だけでは別サービスと区別できない。
export function attach({
  port,
  storage,
  control,
  missionControl,
  notedock,
  openBrowser,
  warn,
  // 画面に出さない記録の口。渡されなければ`warn`へ出す。
  log = warn,
  manual = false,
  // trueなら、開く操作（`show()`か`manual`）まで自分からは配信を始めない（Issue #2829）。
  passive = false,
}) {
  const origin = webAddress(port).origin;
  const ticket = join(storage, 'mission-web-' + port + '.key');
  const memberPrefix = 'mission-web-' + port + '.member-';
  let server;
  let key;
  let disposed = false;
  let timer;
  let inFlight;
  let warned = false;
  // 待機の確認の失敗のうち、ログへ書いた原因（`error.code`）
  const noted = new Set();
  let showRequested = false;
  let membership;

  function generation(value) {
    return value ? proof(value, 'standby').slice(0, 32) : 'none';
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

  // 鍵の公開前から参加を記録する。待機中は起動時に見えていた旧世代を記録する。
  function registerMember(value, previous) {
    if (disposed) return;
    if (membership && key === value) {
      const now = new Date();
      lutimesSync(membership, now, now);
    } else {
      const state = value ? generation(value) : 'waiting-' + generation(previous);
      const name = memberPrefix + state + '.' + process.pid + '.' + randomUUID();
      const path = join(storage, name);
      writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
      leave();
      membership = path;
    }
    key = value;
    return key;
  }

  function hasMember(value) {
    const current = generation(value);
    const entries = readdirSync(storage, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(memberPrefix)) continue;
      const [state, processId] = entry.name.slice(memberPrefix.length).split('.');
      // 公開前から待つ参加者は新しい世代に属する。全終了後に残った鍵では再開しない。
      const waiting = /^waiting-(none|[a-f0-9]{32})$/.test(state) && state !== 'waiting-' + current;
      if (state !== current && !waiting) continue;
      const pid = Number(processId);
      if (!Number.isInteger(pid) || pid <= 0 || pid > 2147483647) continue;
      try {
        // 自分の待機記録は起動中に更新できない。他の記録はPIDの再利用に備えて期限を設ける。
        const path = join(storage, entry.name);
        const stat = lstatSync(path);
        if (!stat.isFile() || (path !== membership && Date.now() - stat.mtimeMs > 45000)) continue;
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
      return candidate;
  }

  function stop() {
    if (!server) return;
    server.close();
    server.closeAllConnections();
    server = undefined;
  }

  // 公開済みの鍵を読む。無いとき・形が違うときはundefined。
  function published() {
    try {
      const stat = lstatSync(ticket);
      if (stat.isFile() && stat.size === 64) {
        const value = readFileSync(ticket, 'utf8');
        if (/^[a-f0-9]{64}$/.test(value)) return value;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return undefined;
  }

  function joinGeneration() {
    mkdirSync(storage, { recursive: true, mode: 0o700 });
    const previous = published();
    if (previous && hasMember(previous)) registerMember(previous);
    else registerMember(undefined, previous);
  }

  // 開く操作をしていないウィンドウ（`passive`）は、自分からは配信を始めない（Issue #2829）。
  // 別のウィンドウが始めた世代が生きている間だけ参加者になり、以後は今までの待機と同じ経路で引き継ぐ。
  // trueを返す間は、鍵も参加記録も作らず、ポートも確保しない。
  function standingBy() {
    if (!passive || showRequested || key) return false;
    const current = published();
    if (!current || !hasMember(current)) return true;
    // ここで鍵を決める。`acquire`が新しい世代を作る経路（ブラウザーを開く経路）へ入らない。
    registerMember(current);
    return false;
  }

  async function acquire(retry = true) {
    if (disposed) return;
    if (server) return registerMember(key);
    // 初回の非同期照合中に配信担当が終了しても、次に起動したウィンドウが参加を検出できる。
    if (!key) joinGeneration();
    if (key) {
      try {
        const verified = await existing();
        if (verified) return registerMember(verified);
      } catch {
        // 終了した所有者に代わり、このウィンドウも排他listenを試す。
      }
    }
    if (disposed) return;
    const next = createListener();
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
          if (verified) return registerMember(verified);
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
    // 待ち受けを確保する間に別の配信元が起動・終了していても、公開済みの鍵を引き継ぐ。
    try {
      if (!key) joinGeneration();
      const first = !key;
      const candidate = key ?? randomBytes(32).toString('hex');
      makeServer({ port, storage, key: candidate, control, missionControl, notedock }, next);
      if (first) publish(candidate);
      server = next;
      if (first) return reveal(key);
      return key;
    } catch (error) {
      next.close();
      next.closeAllConnections();
      throw error;
    }
  }

  // 64文字の鍵の公開から起動要求までの間に、終了処理を挟まない。
  function publish(candidate) {
    const temp = ticket + '.' + randomBytes(8).toString('hex');
    writeFileSync(temp, candidate, { flag: 'wx', mode: 0o600 });
    try {
      registerMember(candidate);
      renameSync(temp, ticket);
    } catch (error) {
      leave();
      key = undefined;
      unlinkSync(temp);
      throw error;
    }
  }

  // 開く操作（ステータスバーの「WebUI」や地球儀ボタン）のたびに、1回限り・60秒の合言葉を配信担当へ登録し、URLの`#`へ付ける（Issue #2553）。
  // 配信担当が自分でも別ウィンドウでも、同じ内部経路（ループバック）で登録する。平文は渡さない。
  async function issuePassphrase(value) {
    const phrase = randomBytes(32).toString('hex');
    const hash = hashPassphrase(phrase);
    const stamp = String(Date.now());
    const response = await fetch(origin + '/api/passphrase', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization:
          'MC-REGISTER ' + stamp + '.' + proof(value, 'passphrase:' + stamp + ':' + hash),
      },
      body: JSON.stringify({ hash }),
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    await response.body?.cancel();
    if (response.status !== 204) throw new Error('合言葉を登録できませんでした。');
    return phrase;
  }

  async function reveal(value) {
    if (disposed) return;
    let address;
    try {
      address = webAddress(port, value);
      address.hash = await issuePassphrase(value);
    } catch {
      // 登録の失敗（開いているタブの上限、配信担当の交代など）は、ブラウザーの問題と分けて案内する。
      if (!disposed)
        warn(
          'WebUIの接続用の合言葉を登録できませんでした。しばらくしてから、ステータスバーの「WebUI」を押して再試行してください。',
        );
      return;
    }
    // ブラウザーの起動は待たない。VS Codeの`openExternal`は、デスクトップ環境の無いLinuxなどで
    // 開いたブラウザーが終わるまで返らないことがある。待つと`ensure`の`inFlight`が解けず、
    // 配信担当が閉じても待機側が引き継がなくなる（Issue #2571）。
    void (async () => {
      try {
        if (await openBrowser(address.href)) return;
      } catch {
        // 起動関数の例外も、VS Codeが開けなかった場合と同じ手順で案内する。
      }
      if (!disposed)
        warn('ブラウザーを開けませんでした。ステータスバーの「WebUI」を押して再試行してください。');
    })();
  }

  function recheckLater() {
    if (!disposed) timer = setTimeout(() => ensure(false), RECHECK_MS);
  }

  function ensure(manual) {
    showRequested ||= manual;
    if (inFlight) return inFlight;
    clearTimeout(timer);
    // 待機だけの確認は同期で済ませ、`inFlight`に載せない。確認の直後に届いた開く操作を取りこぼさないため。
    try {
      if (standingBy()) {
        recheckLater();
        return Promise.resolve();
      }
    } catch (error) {
      // 開く操作をしていないウィンドウの確認の失敗は、頼まれていない警告にしない。
      // 原因（`code`）ごとに1回だけ書く。確認のたびに書くと、直らない間は4秒ごとにログが増える。
      const code = String(error?.code ?? '不明');
      if (!disposed && !noted.has(code))
        log('WebUIの待機の状態を確認できません。拡張の保存先を確認してください。（' + code + '）');
      noted.add(code);
      recheckLater();
      return Promise.resolve();
    }
    // この`acquire`を始める前から、世代に加わっているか。失敗したときに、今回の開く操作が作った参加と区別する。
    const joined = Boolean(key);
    let left = false;
    inFlight = acquire()
      .then((value) => {
        if (value && showRequested) return reveal(value);
      })
      .catch(() => {
        // 開く操作に失敗した`passive`のウィンドウは、その操作で作った参加記録と鍵を捨て、待機の確認へ戻る。
        // 残した記録や鍵を足がかりに、あとから自分だけで配信を始めないようにする。
        // 前から世代に加わっていたウィンドウは抜けない。抜けると、次の確認までに配信担当が
        // 閉じたとき、引き継ぐウィンドウがいなくなる。そのウィンドウは、開く操作をする前と同じく、
        // 配信担当がいなくなった後も引き継ぎを試み続ける。
        if (passive && showRequested && !server && !joined) {
          leave();
          key = undefined;
          left = true;
        }
        // 待機に加わった後の失敗（引き継げないなど）は、押していないウィンドウでも1回だけ警告する。
        // WebUIを使っている間の異常で、ポートを別のプロセスに取られた場合も含むため、ログだけにしない。
        if (!disposed && (!warned || showRequested))
          warn(
            'WebUIを起動できません。ポート' + port + 'の使用状況と拡張の保存先を確認してください。',
          );
        warned = true;
      })
      .finally(() => {
        showRequested = false;
        inFlight = undefined;
        // 抜けた直後は、4秒待たずに待機の確認をやり直す。動いているWebUIがあれば、すぐ待機に加わり直す。
        if (left && !disposed) ensure(false);
        else recheckLater();
      });
    return inFlight;
  }

  return {
    ready: ensure(manual),
    show: () => ensure(true),
    dispose() {
      disposed = true;
      clearTimeout(timer);
      leave();
      stop();
    },
  };
}
