import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * 外向きの接続をすべて断る、ループバックだけで待ち受けるプロキシ（Issue #2671）。
 *
 * ローカルの会話のagyへ`HTTPS_PROXY`・`HTTP_PROXY`として渡す。agyはプロキシの環境変数に従い、
 * ループバックの接続先へはプロキシを通らず直接つなぐ（判断の記録 F24）。ここへ接続が来たら、
 * agyが推論先以外へ通信しようとしたことを表すため、`onAttempt`で会話の側へ知らせて止める。
 * 断るだけでは、agyが黙って別の経路を試したり、失敗を会話に出さなかったりしうる。
 */

export interface DenyProxy {
  /** `HTTPS_PROXY`・`HTTP_PROXY`へ渡す値。 */
  readonly url: string;
  /** 最初に試みられた接続先。`onAttempt`の受け手がまだいない間の試みも、起動の側で確かめられるよう残す。 */
  readonly attempted: string | undefined;
  close(): Promise<void>;
}

/** 接続先の表示の長さの上限。agyが送った値をそのまま画面へ出すため絞る。 */
const MAX_TARGET_CHARS = 200;

function describeTarget(method: string | undefined, url: string | undefined): string {
  const target = `${method ?? ''} ${url ?? ''}`.trim();
  return target.length > MAX_TARGET_CHARS ? `${target.slice(0, MAX_TARGET_CHARS)}…` : target;
}

/** プロキシへの平文のHTTPの要求は、接続先を絶対形式（`http://host/...`）で書く。 */
const ABSOLUTE_FORM = /^https?:\/\//i;

export async function startDenyProxy(onAttempt: (target: string) => void): Promise<DenyProxy> {
  let attempted: string | undefined;
  // 知らせるのは最初の1回だけにする。会話は1回目で止まる
  const attempt = (target: string): void => {
    if (attempted !== undefined) return;
    attempted = target;
    onAttempt(target);
  };
  const server = http.createServer((req, res) => {
    if (!ABSOLUTE_FORM.test(req.url ?? '')) {
      // プロキシとしての要求ではない（ブラウザなど別のプロセスが直接開いた）。会話は止めない
      res.writeHead(400, { 'content-type': 'text/plain', connection: 'close' });
      res.end('not a proxy request');
      return;
    }
    attempt(describeTarget(req.method, req.url));
    res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' });
    res.end('blocked by the local conversation of the extension');
  });
  // HTTPSの接続は`CONNECT host:443`で来る。トンネルを張らずに断る
  server.on('connect', (req: http.IncomingMessage, socket) => {
    attempt(describeTarget(req.method, req.url));
    socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n');
  });
  server.on('clientError', (_error, socket) => {
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    get attempted() {
      return attempted;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
