/**
 * HTTPで話すCLIのための、ツールの受け口。このPCの中からだけ受け、会話ごとの秘密の文字列で見分ける。
 * ブラウザーで開いたページからの要求は、HostとOriginで断る。
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Raw } from '../adapters/raw';
import type { ServerLink } from '../agent';

const HOST = '127.0.0.1';
const PATH = '/mcp';
/** 会話間のツールの道と、その後ろに名前の付いた、都度起動のMCPサーバーの道。 */
const PATHS = /^\/mcp(?:\/([A-Za-z0-9_-]{1,64}))?$/;
const MAX_BODY = 1_000_000;
/** 都度起動のMCPサーバーへ渡す物の上限。CLIに直接つないだときは、上限が無い。 */
const MAX_NAMED_BODY = 64 * 1024 * 1024;

export type Handle = (message: unknown, signal: AbortSignal) => Promise<Raw | undefined>;
type Served = Pick<ServerLink, 'names' | 'handle'>;
export interface Endpoint {
  url: string;
  token: string;
}
export interface Door {
  /** 初めて要るときに開く。 */
  endpoint(): Promise<Endpoint>;
  /** 名前の付いた道に届いた物を、ほかのサーバーに答えさせる。 */
  serve(servers: Served): void;
  /** この会話の秘密の文字列を無効にする。 */
  close(): void;
}

/** 比べる時間から文字列を当てられないよう、そのままでは比べない。 */
const digest = (token: string): string => createHash('sha256').update(token).digest('hex');

export class ToolServer {
  private readonly handles = new Map<string, { own: Handle; servers?: Served }>();
  private server: Server | undefined;
  private opening: Promise<string> | undefined;
  private isDisposed = false;

  constructor(private readonly maxBody = MAX_BODY) {}

  open(own: Handle): Door {
    const token = randomBytes(32).toString('base64url');
    const key = digest(token);
    this.handles.set(key, { own });
    return {
      endpoint: async () => ({ url: await this.listen(), token }),
      serve: (servers) => {
        if (this.handles.has(key)) this.handles.set(key, { own, servers });
      },
      close: () => void this.handles.delete(key),
    };
  }

  dispose(): void {
    this.isDisposed = true;
    this.handles.clear();
    this.server?.close();
    this.server?.closeAllConnections();
  }

  private listen(): Promise<string> {
    this.opening ??= new Promise<string>((resolve, reject) => {
      if (this.isDisposed) {
        reject(new Error('ツールの受け口は、もう閉じている'));
        return;
      }
      const server = createServer((request, response) => {
        this.receive(request, response).catch(() => {
          // 途中で切れた相手には、返せる物が無い
          response.destroy();
        });
      });
      this.server = server;
      server.once('error', (error) => {
        this.opening = undefined;
        reject(new Error(`ツールの受け口を開けない: ${error.message}`));
      });
      server.listen(0, HOST, () => resolve(`http://${this.address(server)}${PATH}`));
      server.unref();
    });
    return this.opening;
  }

  private address(server: Server): string {
    return `${HOST}:${(server.address() as AddressInfo).port}`;
  }

  private async receive(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const end = (status: number, body?: Raw): void => {
      response.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const { host, origin, authorization = '' } = request.headers;
    const isLocal = this.server !== undefined && host === this.address(this.server);
    if (!isLocal || origin !== undefined) return end(403);
    const path = PATHS.exec(request.url ?? '');
    if (path === null) return end(404);
    const handles = this.handles.get(digest(/^Bearer (.+)$/.exec(authorization)?.[1] ?? ''));
    if (handles === undefined) return end(401);
    const { own, servers } = handles;
    const [, name] = path;
    if (name !== undefined && servers?.names.includes(name) !== true) return end(404);
    if (request.method !== 'POST') return end(405);
    const body = await readBody(request, name === undefined ? this.maxBody : MAX_NAMED_BODY);
    if (body === undefined) return end(413);
    let message: unknown;
    try {
      message = JSON.parse(body);
    } catch {
      return end(400);
    }
    const gone = new AbortController();
    response.once('close', () => gone.abort());
    const answer = await (name === undefined
      ? own(message, gone.signal)
      : servers?.handle(name, message, gone.signal));
    if (response.destroyed) return;
    if (answer === undefined) end(202);
    else end(200, answer);
  }
}

/** 長すぎればundefined。 */
async function readBody(request: IncomingMessage, limit: number): Promise<string | undefined> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > limit) return undefined;
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}
