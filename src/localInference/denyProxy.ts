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
  close(): Promise<void>;
}

/** 接続先の表示の長さの上限。agyが送った値をそのまま画面へ出すため絞る。 */
const MAX_TARGET_CHARS = 200;

function describeTarget(method: string | undefined, url: string | undefined): string {
  const target = `${method ?? ''} ${url ?? ''}`.trim();
  return target.length > MAX_TARGET_CHARS ? `${target.slice(0, MAX_TARGET_CHARS)}…` : target;
}

export async function startDenyProxy(onAttempt: (target: string) => void): Promise<DenyProxy> {
  const server = http.createServer((req, res) => {
    onAttempt(describeTarget(req.method, req.url));
    res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' });
    res.end('blocked by the local conversation of the extension');
  });
  // HTTPSの接続は`CONNECT host:443`で来る。トンネルを張らずに断る
  server.on('connect', (req: http.IncomingMessage, socket) => {
    onAttempt(describeTarget(req.method, req.url));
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
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
