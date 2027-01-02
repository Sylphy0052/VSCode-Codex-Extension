/** 1行に1つのJSON-RPC。CodexとAntigravityが使う。 */
import { KILL_AFTER_MS, LineProcess, type LineProcessOptions } from '../lineProcess';
import { isGroupAlive } from '../processGroup';
import { findCommand } from './command';
import { isRecord, record, text, type Raw } from './raw';

/** CLIがいなくなったかを見る間隔。 */
const GONE_LOOK_MS = 20;

type Transport = Pick<LineProcess, 'send' | 'stop'> & Partial<Pick<LineProcess, 'pid'>>;
export type Connect = (options: LineProcessOptions) => Transport;
export type RequestId = string | number;

export interface RpcOptions extends Pick<
  LineProcessOptions,
  'command' | 'args' | 'cwd' | 'environment' | 'onExit'
> {
  connect?: Connect;
  onNotification(method: string, params: Raw): void;
  /** 相手からの要求。必ず`respond`か`refuse`で応える。応えないと相手が待ち続ける。 */
  onRequest(id: RequestId, method: string, params: Raw): void;
}

export class Rpc {
  private readonly process: Transport;
  private readonly calls = new Map<
    number,
    { resolve: (result: Raw) => void; reject: (error: Error) => void }
  >();
  private last = 0;

  constructor(private readonly options: RpcOptions) {
    const connect: Connect = options.connect ?? ((o) => new LineProcess(o));
    this.process = connect({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      ...(options.environment === undefined ? {} : { environment: options.environment }),
      onMessage: (message) => {
        if (isRecord(message)) this.receive(message);
      },
      onExit: (exit) => {
        this.calls.clear();
        options.onExit(exit);
      },
    });
  }

  get pid(): number | undefined {
    return this.process.pid;
  }

  call(method: string, params: Raw): Promise<Raw> {
    return new Promise((resolve, reject) => {
      this.last += 1;
      this.calls.set(this.last, { resolve, reject });
      this.process.send({ jsonrpc: '2.0', id: this.last, method, params });
    });
  }

  notify(method: string, params?: Raw): void {
    this.process.send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  respond(id: RequestId, result: Raw): boolean {
    return this.process.send({ jsonrpc: '2.0', id, result });
  }

  refuse(id: RequestId, message: string): void {
    this.process.send({ jsonrpc: '2.0', id, error: { code: -32601, message } });
  }

  /** この後は、待っている呼び出しの結果も届かない。 */
  stop(): void {
    this.calls.clear();
    this.process.stop();
  }

  private receive(message: Raw): void {
    const { id, method } = message;
    const hasId = typeof id === 'string' || typeof id === 'number';
    if (typeof method === 'string') {
      const params = record(message['params']);
      if (hasId) this.options.onRequest(id, method, params);
      else this.options.onNotification(method, params);
      return;
    }
    if (typeof id !== 'number') return;
    const call = this.calls.get(id);
    this.calls.delete(id);
    if (message['error'] === undefined) call?.resolve(record(message['result']));
    else call?.reject(new Error(text(record(message['error'])['message']) || '理由は不明'));
  }
}

/** 1回の用事に掛けてよい時間。 */
const ERRAND_MS = 30_000;

/** 1回の用事のためだけにCLIを動かし、済んだら止める。CLIが先に止まるか、時間が過ぎたら投げる。 */
export async function withRpc<T>(
  options: {
    command(): string;
    args: string[];
    cwd: string;
    connect?: Connect | undefined;
    onNotification?: RpcOptions['onNotification'];
    limitMs?: number;
    /** 時間が過ぎたときの理由。 */
    late?: string;
    /** 取りやめの知らせ。届いたらCLIを止め、その理由を投げる。 */
    signal?: AbortSignal;
    /** CLIがいなくなるのを待ってから返す。作業場所を、すぐ消すときに使う。 */
    waitsGone?: boolean;
  },
  run: (rpc: Rpc) => Promise<T>,
): Promise<T> {
  const { connect, args, cwd, onNotification, limitMs = ERRAND_MS, signal } = options;
  signal?.throwIfAborted();
  const command = options.command();
  let fail: (error: Error) => void = () => undefined;
  const failed = new Promise<never>((_, reject) => {
    fail = reject;
  });
  const timer = setTimeout(() => fail(new Error(options.late ?? 'CLIの返事が来ない')), limitMs);
  const onAbort = (): void => fail(signal?.reason as Error);
  signal?.addEventListener('abort', onAbort);
  let rpc: Rpc | undefined;
  try {
    rpc = new Rpc({
      command: findCommand(command) ?? command,
      args,
      cwd,
      ...(connect === undefined ? {} : { connect }),
      onNotification: onNotification ?? (() => undefined),
      onRequest: (id) => rpc?.refuse(id, 'not supported'),
      onExit: ({ reason }) => fail(new Error(reason)),
    });
    return await Promise.race([run(rpc), failed]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    rpc?.stop();
    // 閉じるときは、止めたCLIがいなくなるまで、閉じるのを待たせる
    if (options.waitsGone === true || signal?.aborted === true) await whenGone(rpc?.pid);
  }
}

/** 強く止めても残るなら、待つのをやめる。 */
async function whenGone(pid: number | undefined): Promise<void> {
  const until = Date.now() + KILL_AFTER_MS * 2;
  while (pid !== undefined && isGroupAlive(pid) && Date.now() < until) {
    await new Promise((done) => setTimeout(done, GONE_LOOK_MS));
  }
}
