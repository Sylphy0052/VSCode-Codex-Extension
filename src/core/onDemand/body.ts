/** 都度起動のMCPサーバーの本体。標準入出力で話し、止めるときは子孫のプロセスまで止める。 */
import { findCommand } from '../adapters/command';
import { isRecord, record, text, type Raw } from '../adapters/raw';
import { LineProcess } from '../lineProcess';
import { Family, sweep } from '../processGroup';
import { redact, REDACTED } from '../redact';
import { isTools, type Listing } from './ledger';
import type { OnDemandServer } from './servers';

const PROTOCOL = '2025-06-18';
const NO_METHOD = -32601;
/** 起動と一覧を、それぞれ待つ長さ。初めての起動では、npxが取り寄せる間も待つ。 */
export const STAGE_MS = 60_000;
const MAX_STDERR = 2_000;
/** これより短い環境変数の値は、ただの指定とみなす。伏せると、ふつうの文まで消える。 */
const MIN_HIDDEN = 4;
const LABEL = 'MCPの本体';

export interface BodyHost {
  /** 本体を動かす場所。 */
  readonly cwd: string;
  /** 本体を止め始めたか、本体が自分で落ちた。familyは、子孫も含めていなくなったかを見るための控え。 */
  onLeave(family: Family): void;
}

interface Waiting {
  /** 届いた1通の、`result`か`error`。 */
  resolve(answer: Raw): void;
  reject(error: Error): void;
}

const environmentOf = ({ env: own }: OnDemandServer): NodeJS.ProcessEnv => ({
  ...process.env,
  ...own,
});
/** PATHを書いていなければ、CLIと同じ場所も探す。 */
const commandOf = ({ command, env: own }: OnDemandServer): string =>
  (own['PATH'] === undefined ? findCommand(command) : undefined) ?? command;

export class Body {
  /** 起動し終えて、一覧を取れたか。できなければ、本体を止めて、理由を投げる。 */
  readonly ready: Promise<Listing>;
  private readonly child: LineProcess | undefined;
  private readonly waiting = new Map<number, Waiting>();
  private count = 0;
  /** 止まった理由。動いていれば無い。 */
  private over: string | undefined;

  constructor(
    private readonly server: OnDemandServer,
    private readonly host: BodyHost,
    private readonly stageMs = STAGE_MS,
  ) {
    try {
      this.child = new LineProcess({
        ...{ command: commandOf(server), args: [...server.args], cwd: host.cwd, label: LABEL },
        environment: environmentOf(server),
        onMessage: (message) => this.receive(message),
        onExit: ({ reason }) => this.onExit(reason),
      });
    } catch (error) {
      this.over = this.hide(`${LABEL}を起動できない: ${String(error)}`);
    }
    this.ready = this.open();
    // 待つ側がいなくなった後に失敗しても、拡張機能を落とさない
    this.ready.catch(() => undefined);
  }

  /** もう使えないか。 */
  get isOver(): boolean {
    return this.over !== undefined;
  }

  /** ツールを1回呼び、本体の返事をそのまま返す。時間の上限は付けない。取り消すと、本体へ知らせて投げる。 */
  async call(params: Raw, signal: AbortSignal): Promise<Raw> {
    signal.throwIfAborted();
    const { id, answer } = this.ask('tools/call', params);
    const cancel = (): void => {
      const waiting = this.take(id);
      if (waiting === undefined) return;
      this.child?.send({
        ...{ jsonrpc: '2.0', method: 'notifications/cancelled' },
        params: { requestId: id, reason: '利用者かCLIが取り消した' },
      });
      waiting.reject(new Error('取り消した'));
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await answer;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  /** 子孫も含めて止める。もう止まっていれば、何もしない。 */
  stop(): void {
    if (this.over !== undefined) return;
    const pid = this.child?.pid;
    // 止めた後では、本体が起動した物をたどれない
    const family = pid === undefined ? undefined : new Family(pid);
    this.child?.stop();
    this.end(`${LABEL}を止めた`);
    if (family === undefined) return;
    void sweep(family);
    this.host.onLeave(family);
  }

  private async open(): Promise<Listing> {
    try {
      const greeted = await this.within('起動', () =>
        this.request('initialize', {
          ...{ protocolVersion: PROTOCOL, capabilities: {} },
          clientInfo: { name: 'agent-sessions', version: '2' },
        }),
      );
      this.child?.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      const tools = await this.within('ツールの一覧', () => this.list());
      const instructions = text(greeted['instructions']);
      return { tools, ...(instructions === '' ? {} : { instructions }) };
    } catch (error) {
      const reason = this.withErrors(error instanceof Error ? error.message : String(error));
      this.stop();
      throw new Error(reason, { cause: error });
    }
  }

  /** 一覧を、最後のページまで読む。 */
  private async list(): Promise<Raw[]> {
    const tools: Raw[] = [];
    const seen = new Set<string>();
    let cursor = '';
    do {
      const page = await this.request('tools/list', cursor === '' ? {} : { cursor });
      if (!isTools(page['tools'])) throw new Error('ツールの一覧の形が違う');
      tools.push(...page['tools']);
      cursor = text(page['nextCursor']);
      if (seen.has(cursor)) throw new Error('ツールの一覧が、同じページへ戻って終わらない');
      if (cursor !== '') seen.add(cursor);
    } while (cursor !== '');
    return tools;
  }

  private async within<T>(stage: string, run: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      const reason = `${this.stageMs / 1_000}秒待っても、${LABEL}の${stage}が終わらない`;
      timer = setTimeout(() => reject(new Error(reason)), this.stageMs);
    });
    try {
      return await Promise.race([run(), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 成功の中身。断られたら投げる。 */
  private async request(method: string, params: Raw): Promise<Raw> {
    const { error, result } = await this.ask(method, params).answer;
    if (error === undefined) return record(result);
    throw new Error(`${LABEL}が${method}を断った: ${text(record(error)['message'])}`);
  }

  private ask(method: string, params: Raw): { id: number; answer: Promise<Raw> } {
    this.count += 1;
    const id = this.count;
    const answer = new Promise<Raw>((resolve, reject) => {
      if (this.over !== undefined) {
        reject(new Error(this.over));
        return;
      }
      this.waiting.set(id, { resolve, reject });
      // 書けないときは、すぐ後に止まった理由が届く
      this.child?.send({ jsonrpc: '2.0', id, method, params });
    });
    return { id, answer };
  }

  private take(id: number): Waiting | undefined {
    const waiting = this.waiting.get(id);
    this.waiting.delete(id);
    return waiting;
  }

  private receive(message: unknown): void {
    if (!isRecord(message)) return;
    const { id, method, result, error } = message;
    if (method === undefined) {
      if (typeof id === 'number') {
        this.take(id)?.resolve(error === undefined ? { result } : { error });
      }
      return;
    }
    // 知らせは捨てる。頼みには、応えないと相手が待ち続ける
    if (id === undefined) return;
    const answer =
      method === 'ping' ? { result: {} } : { error: { code: NO_METHOD, message: 'unsupported' } };
    this.child?.send({ jsonrpc: '2.0', id, ...answer });
  }

  /** 自分で止めずに終わった。親を失って残った物も止め、いなくなるまで引き継ぎを待たせる。 */
  private onExit(reason: string): void {
    this.end(this.withErrors(reason.split('\n')[0] ?? ''));
    const pid = this.child?.pid;
    if (pid === undefined) return;
    const family = Family.ofCrashed(pid);
    void sweep(family, 0);
    this.host.onLeave(family);
  }

  private end(reason: string): void {
    this.over ??= reason;
    const all = [...this.waiting.values()];
    this.waiting.clear();
    for (const { reject } of all) reject(new Error(this.over));
  }

  /** 理由に、エラー出力の終わりを添える。 */
  private withErrors(reason: string): string {
    const first = this.hide(reason);
    const errors = this.child?.lastErrors(MAX_STDERR, (said) => this.hide(said)) ?? '';
    return errors === '' || first.includes(errors) ? first : `${first}\n${errors}`;
  }
  /** 設定に書いた環境変数の値と、認証情報を消す。順を逆にすると、一部だけ伏せた値の残りが出る。 */
  private hide(said: string): string {
    const without = Object.values(this.server.env)
      .filter((value) => value.length >= MIN_HIDDEN)
      .sort((a, b) => b.length - a.length)
      .reduce((out, value) => out.replaceAll(value, REDACTED), said);
    return redact(without);
  }
}
