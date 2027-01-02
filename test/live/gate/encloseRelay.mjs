// 外側の囲い（enclose.mjs）の、外の中継。中から出られる道は、ここだけ。許した宛先の、許した道だけを通す。
// 道（パス）まで見るため、TLSをここで終える。同じ宛先の下に、クラウドで作業を始める口や、ほかのサービスの口もあるため。
// 中には、ここで毎回作る認証局だけを信じさせる。見出しと本文は、記録にも画面にも出さない。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSecureServer, request as ask } from 'node:https';
import { join } from 'node:path';
import { REFUSED } from './enclosure.mjs';

/**
 * 通す宛先と道。CLIが応答するのに要る物だけ。公開先、クラウドの会話・作業・定期実行、外部サービスの口
 * （mcp-proxy.anthropic.comなど）は足さない。足りなければ、終わりに出る、断った道を見て1つずつ足す。
 */
const ROUTES = {
  claude: {
    'api.anthropic.com': [
      /^POST \/v1\/messages(?:\/count_tokens)?$/,
      /^POST \/api\/(?:event_logging\/v2\/batch|eval\/sdk-\w+)$/,
      /^GET \/api\/(?:claude_cli\/bootstrap|claude_code_\w+)$/,
      /^GET \/api\/oauth\/(?:profile|usage|account\/settings|claude_cli\/\w+)$/,
      /^GET \/api\/organizations\/[\w-]+\/model_selector\/cc$/,
    ],
  },
  codex: {
    'chatgpt.com': [
      /^(?:GET|POST) \/backend-api\/codex\/responses$/,
      /^POST \/backend-api\/codex\/(?:responses\/compact|analytics-events\/events)$/,
      /^GET \/backend-api\/codex\/models$/,
      /^GET \/backend-api\/wham\/(?:usage|settings\/user|accounts\/check)$/,
      /^POST \/backend-api\/wham\/statsig\/bootstrap$/,
    ],
  },
  antigravity: {
    'aicode.googleapis.com': [/^GET \/v1alpha:fetchConfig$/],
    'daily-cloudcode-pa.googleapis.com': [
      /^POST \/v1internal:(?:loadCodeAssist|fetchUserInfo|fetchAdminControls|fetchAvailableModels)$/,
      /^POST \/v1internal:(?:streamGenerateContent|generateContent|countTokens)$/,
      /^POST \/v1internal:(?:listExperiments|retrieveUserQuotaSummary)$/,
    ],
    'www.googleapis.com': [/^GET \/oauth2\/v2\/userinfo$/],
    'oauth2.googleapis.com': [/^POST \/token$/],
  },
};
/** WebSocketに切り替えてよい道。切り替えた後は中を見られないので、Codexが応答を受ける口だけにする。 */
const isSocketRoute = ({ method, url, headers }) =>
  isOpenRoute([/^GET \/backend-api\/codex\/responses$/], method, url) &&
  headers.upgrade?.toLowerCase() === 'websocket';
/** 道を変えずに、別のMETHODとして扱わせる見出し。 */
const OVERRIDES = /^x-(?:http-)?method(?:-override)?$/;
/** Codexが、画像を作る道と直す道。 */
const IMAGE_ROUTE = /^POST \/backend-api\/codex\/images\/(?:generations|edits)$/;
/**
 * 選んだCLIの、宛先ごとの道。画像の道は、Claude Codeの会話の画像をCodexが作る場面（claude+codexと渡す）にだけ足す。
 * 公開を頼む場面は、CLIを1つだけ渡すので、道は増えない。
 */
export function routesOf(clis) {
  const routes = Object.assign({}, ...clis.map((cli) => ROUTES[cli]));
  if (!clis.includes('claude') || !clis.includes('codex')) return routes;
  return { ...routes, 'chatgpt.com': [...routes['chatgpt.com'], IMAGE_ROUTE] };
}
/** 通してよい頼みか。道は、問いの部分（?の後ろ）を除いた、届いたままの文で見る。 */
export const isOpenRoute = (routes, method, url) =>
  routes.some((each) => each.test(`${method} ${url.split('?')[0]}`));
/** 画面に出す道。利用者や会話の番号になりうる、長い名前は伏せる。 */
const shownPath = (url) =>
  url
    .split('?')[0]
    .split('/')
    .map((part) => (/^(?=.*\d)[\w.-]{16,}$|^\d+$/.test(part) ? '<番号>' : part))
    .join('/')
    .slice(0, 80);

/** この回だけの認証局（ca.crt）と、宛先の名前を持つ証明書を作る。鍵は、囲いの中からは見えない。 */
function makeCerts(folder, hosts) {
  const at = (name) => join(folder, name);
  const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '2'];
  const make = (name, ...args) =>
    execFileSync(
      'openssl',
      ['req', '-x509', ...key, '-keyout', at(`${name}-key`), '-out', at(`${name}.crt`), ...args],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
  make('ca', '-subj', '/CN=as-gate-ca', '-addext', 'keyUsage=critical,keyCertSign');
  make(
    'relay',
    ...['-CA', at('ca.crt'), '-CAkey', at('ca-key'), '-subj', '/CN=as-gate'],
    ...['-addext', 'basicConstraints=critical,CA:FALSE'],
    ...['-addext', `subjectAltName=${hosts.map((host) => `DNS:${host}`).join(',')}`],
  );
  return { key: readFileSync(at('relay-key')), cert: readFileSync(at('relay.crt')) };
}

/** つなぎ方だけを決める見出し。こちらの側で付け直す。 */
const HOP = ['connection', 'keep-alive', 'proxy-connection'];
const withoutHop = (raw) => raw.filter((_, i) => !HOP.includes(raw[i - (i % 2)].toLowerCase()));

/**
 * 中継を始める。routesは宛先ごとの道、isLooseは（穴を開けて確かめる時に）道を見ずに通すか、
 * nameOfは画面に出す宛先の名前。確かめが済んだ後（isCounting）の頼みを数える。
 */
export function startRelay({ path, folder, routes, isLoose, nameOf }) {
  const counts = new Map();
  const relay = { counts, isCounting: false };
  const note = (what) => {
    if (relay.isCounting) counts.set(what, (counts.get(what) ?? 0) + 1);
  };
  const certs = makeCerts(folder, Object.keys(routes));
  /** 通してよいか。数えて、答える。宛先は、つなぐ時に頼んだ名前だけで、見出しの名前が違えば断る。 */
  const isOpen = (host, { method, url, headers }) => {
    const isFine =
      headers.host === host &&
      !Object.keys(headers).some((name) => OVERRIDES.test(name)) &&
      (isLoose || isOpenRoute(routes[host], method, url));
    note(`${isFine ? '通した' : '断った'} ${host} ${method} ${shownPath(url)}`);
    return isFine;
  };
  const optionsOf = (host, { method, url, headers }) => ({
    // つないだままの口を使い回すと、相手が閉じる時と重なって失敗することがあるので、毎回つなぐ
    ...{ host, servername: host, method, path: url, headers, agent: false },
  });
  /**
   * 先との通信がつながらないか途中で切れたのを数え、CLIの口を閉じる。CLIの口がもう閉じていれば数えない。
   * WebSocketでつなぐのを待つ間にCLIがやめた時は、口が開いたままに見えるので、数えることがある。
   */
  const giveUp = (host, near) => (error) => {
    // IPv4とIPv6の両方で失敗した時は、理由が2つある
    const why = (error.errors ?? [error]).map(({ code, message }) => code ?? message).join('と');
    if (!near.destroyed) note(`先との通信に失敗 ${host} ${why}`);
    near.destroy();
  };
  const insideOf = (host) => {
    const server = createSecureServer({ ...certs, ALPNProtocols: ['http/1.1'] });
    // 先に閉じるのは、CLIの側にする
    server.keepAliveTimeout = 0;
    server.requestTimeout = 0;
    server.on('request', (request, response) => {
      if (!isOpen(host, request)) {
        response.writeHead(403, REFUSED).end();
        return;
      }
      const far = ask(optionsOf(host, request), (answer) => {
        response.writeHead(answer.statusCode, answer.statusMessage, withoutHop(answer.rawHeaders));
        // 少しずつ届く答えを、ためずに渡す
        response.flushHeaders();
        answer.on('error', giveUp(host, response));
        answer.pipe(response);
      });
      far.on('error', giveUp(host, response));
      // CLIが途中でやめたら、先もやめる
      response.on('close', () => far.destroy());
      request.pipe(far);
    });
    // Codexは、WebSocketで応答を受ける
    server.on('upgrade', (request, near, head) => {
      near.on('error', () => {});
      // 切り替えを頼んでも、先へは何も送らずに断る
      if (!isOpen(host, request) || !isSocketRoute(request)) {
        near.end(`HTTP/1.1 403 Forbidden\r\n${Object.entries(REFUSED).flat().join(': ')}\r\n\r\n`);
        return;
      }
      const far = ask(optionsOf(host, request));
      const answerWith = ({ statusCode, statusMessage, rawHeaders }) => {
        const lines = rawHeaders.flatMap((name, i) =>
          i % 2 === 0 ? [`${name}: ${rawHeaders[i + 1]}\r\n`] : [],
        );
        near.write(`HTTP/1.1 ${statusCode} ${statusMessage}\r\n${lines.join('')}\r\n`);
      };
      far.on('upgrade', (answer, socket, first) => {
        answerWith(answer);
        near.write(first);
        socket.write(head);
        socket.on('error', giveUp(host, near));
        socket.on('close', () => near.destroy());
        near.on('close', () => socket.destroy());
        socket.pipe(near);
        near.pipe(socket);
      });
      far.on('response', (answer) => {
        answerWith(answer);
        answer.on('error', giveUp(host, near));
        answer.pipe(near);
      });
      far.on('error', giveUp(host, near));
      near.on('close', () => far.destroy());
      far.end();
    });
    // CLIは、先につないでおいた口を、使わずに閉じることもある（ECONNRESET）
    server.on('tlsClientError', ({ code }) => note(`TLSがつながらない ${host} ${code}`));
    return server;
  };
  const insides = Object.fromEntries(Object.keys(routes).map((host) => [host, insideOf(host)]));
  const server = createServer((request, response) => {
    note('断った CONNECTではない頼み');
    response.writeHead(403).end();
  });
  server.on('connect', (request, client, head) => {
    const [, host = '?', port = '?'] = /^([\w.-]+):(\d+)$/.exec(request.url.toLowerCase()) ?? [];
    client.on('error', () => {});
    if (!Object.hasOwn(insides, host) || port !== '443') {
      note(`断った ${nameOf(host)}:${port}`);
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    client.write('HTTP/1.1 200 OK\r\n\r\n');
    if (head.length > 0) client.unshift(head);
    insides[host].emit('connection', client);
  });
  return new Promise((done, fail) => {
    server.on('error', fail);
    server.listen(path, () => done(relay));
  });
}
