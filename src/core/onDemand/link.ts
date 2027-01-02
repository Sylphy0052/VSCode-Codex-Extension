/** 1つの会話へ渡す、都度起動のMCPサーバーの受け口。呼ばれるまで本体を起動せず、CLIを止めたら本体も止める。 */
import { record, text, type Raw } from '../adapters/raw';
import type { ServerLink, ToolLink } from '../agent';
import { toLabel } from '../label';
import type { Family } from '../processGroup';
import { Body, type BodyHost } from './body';
import type { Listing } from './ledger';
import { unlessAborted, type Listings } from './listings';
import type { OnDemandServer } from './servers';

const LATEST = '2025-06-18';
const NO_METHOD = -32601;
const BAD_REQUEST = -32600;
const FAILED = -32000;
const MAX_REASON = 300;
const CLOSED = 'この会話のCLIは、もう止まっている';
/** 起動し直したことを、AIに知らせる文。 */
export const RELAUNCHED = '道具の本体を起動し直した。前の状態（開いたページなど）は残っていない。';

/** 受け口を使う会話の側。 */
export interface ServerPlace {
  readonly cwd: string;
  /** HTTPで話すCLIのための入口。会話間のツールと、同じ合言葉を使う。 */
  readonly door: Pick<ToolLink, 'endpoint' | 'serve'>;
  /** 本体を止め始めた。いなくなるまで、引き継ぎを待たせる。 */
  onLeave(family: Family): void;
  /** 利用者に知らせる。記録に残せなくても投げない。 */
  notice(text: string): void;
  /** この会話でまだ出していなければ、利用者に知らせる。CLIを動かし直しても、繰り返さない。 */
  tellOnce(text: string): void;
  /** この会話で、本体を起動したことのあるサーバーの名前。CLIを動かし直しても残る。 */
  launched(): readonly string[];
  onLaunch(name: string): void;
}

interface Call {
  readonly name: string;
  readonly id: string | number;
  readonly isListing: boolean;
  readonly stop: AbortController;
}
interface Request {
  readonly id: string | number;
  readonly method: string;
  readonly params: Raw;
}

const isId = (value: unknown): value is string | number =>
  typeof value === 'string' || typeof value === 'number';

/** 起動し直したことを、結果の頭に添える。中身の並びが無い形なら、添えられない。 */
function withNote(answer: Raw): Raw | undefined {
  const result = record(answer['result']);
  const { content } = result;
  if (!Array.isArray(content)) return undefined;
  const note = { type: 'text', text: RELAUNCHED };
  return { ...answer, result: { ...result, content: [note, ...(content as unknown[])] } };
}

export class OnDemandLink implements ServerLink {
  private readonly servers: ReadonlyMap<string, OnDemandServer>;
  private readonly bodies = new Map<string, Body>();
  /** 起動し直した後、まだAIに知らせていないサーバー。 */
  private readonly unsaid = new Set<string>();
  /** 一覧を取れないと、利用者に知らせたサーバー。CLIは何度も聞くことがある。 */
  private readonly told = new Set<string>();
  /** 動いている呼び出し。番号は、つなぎが違えば重なることがある。 */
  private readonly calls = new Set<Call>();
  private readonly host: BodyHost;
  private isClosed = false;

  constructor(
    servers: readonly OnDemandServer[],
    private readonly listings: Listings,
    private readonly place: ServerPlace,
  ) {
    this.servers = new Map(servers.map((server) => [server.name, server]));
    this.host = { cwd: place.cwd, onLeave: (family) => place.onLeave(family) };
    place.door.serve(this);
  }

  get names(): readonly string[] {
    return [...this.servers.keys()];
  }

  async endpoint(name: string): Promise<{ url: string; token: string }> {
    const { url, token } = await this.place.door.endpoint();
    return { url: `${url}/${name}`, token };
  }

  tellOnce(text: string): void {
    this.place.tellOnce(text);
  }

  /** 呼び出しだけをやめる。一覧をやめると、CLIは、このサーバーをこの後ずっと使えないとみなす。 */
  cancel(): void {
    for (const { isListing, stop } of this.calls) if (!isListing) stop.abort();
  }

  close(): void {
    this.isClosed = true;
    for (const { stop } of this.calls) stop.abort();
    for (const body of this.bodies.values()) body.stop();
    this.bodies.clear();
    this.listings.leave(this.host);
  }

  async handle(name: string, message: unknown, signal?: AbortSignal): Promise<Raw | undefined> {
    const { id, method, params } = record(message);
    if (method === 'notifications/cancelled') {
      const { requestId } = record(params);
      for (const call of this.calls) {
        if (call.name === name && call.id === requestId) call.stop.abort();
      }
      return undefined;
    }
    if (typeof method !== 'string') {
      const error = { code: BAD_REQUEST, message: 'invalid request' };
      return { jsonrpc: '2.0', id: isId(id) ? id : null, error };
    }
    if (!isId(id)) return undefined;
    const server = this.servers.get(name);
    const answer =
      server === undefined
        ? { error: { code: NO_METHOD, message: 'unknown server' } }
        : await this.answer(server, { id, method, params: record(params) }, signal);
    return { jsonrpc: '2.0', id, ...answer };
  }

  private async answer(
    server: OnDemandServer,
    request: Request,
    signal: AbortSignal | undefined,
  ): Promise<Raw> {
    const { method, params } = request;
    switch (method) {
      case 'initialize': {
        const instructions = this.listings.known(server, this.place.cwd)?.instructions;
        return {
          result: {
            protocolVersion: text(params['protocolVersion']) || LATEST,
            capabilities: { tools: {} },
            serverInfo: { name: server.name, version: '2' },
            ...(instructions === undefined ? {} : { instructions }),
          },
        };
      }
      case 'ping':
        return { result: {} };
      case 'tools/list':
        return this.track(server, request, signal, (stop) => this.list(server, stop));
      case 'tools/call':
        return this.track(server, request, signal, (stop) => this.call(server, params, stop));
      default:
        return { error: { code: NO_METHOD, message: `unknown: ${method}` } };
    }
  }

  /** 終わるまで控えておき、取り消しと、つなぎの切断と、CLIの停止のどれでもやめさせる。 */
  private async track(
    { name }: OnDemandServer,
    { id, method }: Request,
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<Raw>,
  ): Promise<Raw> {
    if (this.isClosed) return { error: { code: FAILED, message: CLOSED } };
    const call = { name, id, isListing: method === 'tools/list', stop: new AbortController() };
    const all = [call.stop.signal, ...(signal === undefined ? [] : [signal])];
    this.calls.add(call);
    try {
      return await run(AbortSignal.any(all));
    } finally {
      this.calls.delete(call);
    }
  }

  private async list(server: OnDemandServer, signal: AbortSignal): Promise<Raw> {
    try {
      const { tools } = await this.listing(server, signal);
      return { result: { tools } };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!signal.aborted && !this.told.has(server.name)) {
        this.told.add(server.name);
        const reason = toLabel(message, MAX_REASON);
        this.place.notice(`MCP「${server.name}」のツールの一覧を取れず、使えない: ${reason}`);
      }
      return { error: { code: FAILED, message } };
    }
  }
  private async listing(server: OnDemandServer, signal: AbortSignal): Promise<Listing> {
    return (
      this.listings.known(server, this.place.cwd) ??
      (await this.listings.fetch(server, this.host, signal))
    );
  }

  /** 本体の返事を、画像やエラーも含めてそのまま返す。CLIに直接つないだときと同じにする。 */
  private async call(server: OnDemandServer, params: Raw, signal: AbortSignal): Promise<Raw> {
    try {
      const body = this.bodyOf(server);
      await unlessAborted(body.ready, signal);
      const answer = await body.call(params, signal);
      const noted = this.unsaid.has(server.name) ? withNote(answer) : undefined;
      if (noted !== undefined) this.unsaid.delete(server.name);
      return noted ?? answer;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (signal.aborted) return { error: { code: FAILED, message } };
      const said = `MCP「${server.name}」を呼べなかった: ${message}`;
      return { result: { content: [{ type: 'text', text: said }], isError: true } };
    }
  }

  /** 動いている本体。無いか、落ちていれば起動する。同時に呼ばれても、起動は1回にまとめる。 */
  private bodyOf(server: OnDemandServer): Body {
    const { name } = server;
    const running = this.bodies.get(name);
    if (running !== undefined && !running.isOver) return running;
    const body = new Body(server, this.host, this.listings.stageMs);
    this.bodies.set(name, body);
    const onReady = (listing: Listing): void => {
      this.listings.keep(server, this.place.cwd, listing);
      if (this.isClosed) return;
      if (this.place.launched().includes(name)) this.unsaid.add(name);
      else this.place.onLaunch(name);
    };
    // 起動できない理由は、待っている呼び出しへ返る。受け手のいない失敗を残すと、拡張機能の全部に響く
    body.ready
      .then(onReady, () => undefined)
      .catch((error: unknown) => {
        const reason = toLabel(error instanceof Error ? error.message : String(error), MAX_REASON);
        this.place.notice(
          `MCP「${name}」を起動したことを記録できない。次に起動し直しても、前の状態が無いことがAIに伝わらない: ${reason}`,
        );
      });
    return body;
  }
}
