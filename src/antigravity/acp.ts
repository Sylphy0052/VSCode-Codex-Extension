import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { resolveExecutable, nodeLocatorDeps } from '../codex/cliLocator';
import {
  FrameBuffer,
  encodeRequest,
  encodeResponse,
  encodeNotification,
  encodeErrorResponse,
  type JsonRpcMessage,
} from '../codex/jsonRpc';
import { killWithEscalation, MAX_LINE_BUFFER_BYTES } from '../process/childProcess';
import { guardStdinErrors, safeWriteStdin } from '../process/stdinSafety';
import { childIdOf } from './childId';
import { loginHint } from './protocol';

export const MAX_CONVERSATION_IMAGE_BYTES = 50 * 1024 * 1024;
// 画像のbase64化による増加と同じ通知のテキスト・JSONを見込む。
const MAX_FRAME = 4 * Math.ceil(MAX_CONVERSATION_IMAGE_BYTES / 3) + MAX_LINE_BUFFER_BYTES;

export type Fields = Record<string, unknown>;
export function record(v: unknown): Fields {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Fields) : {};
}
export function rows(v: unknown): Fields[] {
  return Array.isArray(v) ? v.map(record) : [];
}
export function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

// 進捗と最終回答を分ける。接続先からメッセージIDが来ない場合にも使う。
// 子の操作は親の発言の途中にも届くので、親の回答を区切らない（Issue #2713）。
export function shouldResetReportStart(update: Fields): boolean {
  return (
    (update.sessionUpdate === 'tool_call' && childIdOf(str(update.toolCallId)) === undefined) ||
    update.sessionUpdate === 'agent_thought_chunk' ||
    (update.sessionUpdate === 'plan' &&
      rows(update.entries).some((entry) => entry.status !== 'completed'))
  );
}

export { loginHint };

export function executable() {
  const found = resolveExecutable('', 'agy', nodeLocatorDeps);
  if (found.ok && isAbsolute(found.path)) return found.path;
  const local = join(homedir(), '.local', 'bin', 'agy');
  if (nodeLocatorDeps.isExecutable(local)) return local;
  throw new Error('Antigravity CLIを導入し、PATHにagyを追加してください。');
}

export async function cliModels(file: string, cwd: string, signal: AbortSignal) {
  const { stdout } = await promisify(execFile)(file, ['models'], {
    cwd,
    signal,
    timeout: 30000,
    windowsHide: true,
  });
  const models = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/u)) {
    const [id, name] = line.trim().split('\t');
    if (id && name && !id.startsWith('-')) models.set(id, name);
  }
  if (!models.size) throw new Error('agy modelsでモデル一覧を取得できません。');
  return models;
}

/** 組み替えた起動コマンド。`env`を指定したときは、それだけを渡す（Issue #2671）。 */
export interface AcpCommand {
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export type AcpWrap = (file: string, args: readonly string[]) => AcpCommand;

/**
 * 2つの組み替えを重ねる。ローカルの会話の起動（`inner`）と、読み取り専用のリポジトリの隔離
 * （`outer`）は、片方だけでは守りが欠ける（Issue #2768）。`outer`が環境変数を指定しなければ、
 * `inner`の指定を引き継ぐ。
 */
export function nestWraps(
  inner: AcpWrap | undefined,
  outer: AcpWrap | undefined,
): AcpWrap | undefined {
  if (inner === undefined || outer === undefined) return inner ?? outer;
  return (file, args) => {
    const command = inner(file, args);
    return { ...command, ...outer(command.file, command.args) };
  };
}

interface Events {
  update(params: Fields): void;
  question?(params: Fields): Promise<unknown>;
  duplicate?(requestId: string | number): void;
  permission(params: Fields, requestId: string | number): Promise<string | undefined>;
  closed(reason: string): void;
}

// タブごとにプロセスを分け、別の会話への許可や通知の混入を防ぐ。
export class Acp {
  private readonly proc: import('node:child_process').ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, (response: JsonRpcMessage) => void>();
  private sequence = 0;
  private closed = false;
  private readonly prompts = new Set<number>();
  private readonly received = new Set<number | string>();

  get running(): boolean {
    return (
      !this.closed &&
      this.proc.exitCode === null &&
      this.proc.signalCode === null &&
      !this.proc.killed
    );
  }

  get activeRequests(): string {
    return [...this.prompts].join(',');
  }
  private cancelTimer: NodeJS.Timeout | undefined;
  /** プロセスが終わったら解決する。起動に失敗したときは解決しないことがある。 */
  readonly exited: Promise<void>;
  constructor(
    file: string,
    cwd: string,
    private readonly events: Events,
    /** 隔離の中で動かすときの、起動コマンドの組み替え。 */
    wrap?: AcpWrap,
  ) {
    const command: AcpCommand = wrap?.(file, ['acp']) ?? { file, args: ['acp'] };
    // 環境変数を指定しない組み替えでは、VS Codeの環境変数をそのまま渡す
    const proc = (this.proc = spawn(command.file, command.args, {
      cwd,
      windowsHide: true,
      ...(command.env === undefined ? {} : { env: command.env }),
    }));
    this.exited = new Promise((resolve) => proc.once('close', () => resolve()));
    const frames = new FrameBuffer(MAX_FRAME);
    // 診断には末尾だけを使い、認証情報を含み得る生の標準エラーは転送しない。
    let diagnostic = '';
    proc.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      diagnostic = (diagnostic + chunk).slice(-4096);
    });
    const failed = (e: Error) => this.close(e.message);
    proc.once('error', failed);
    proc.stdout.on('error', failed);
    proc.stderr.on('error', failed);
    guardStdinErrors(proc, failed);
    proc.once('close', (code, signal) => {
      const hint =
        /not logged in|login required|authentication required|unauthenticated|sign in/i.test(
          diagnostic,
        )
          ? loginHint
          : /unknown (command|flag)|unrecognized|unsupported/i.test(diagnostic)
            ? 'agy acpに対応するCLIに更新してください。'
            : 'ターミナルでagy acpの起動と設定を確認してください。';
      this.close('agy acpが終了しました（' + String(signal ?? code) + '）。' + hint);
    });
    proc.stdout.on('data', (data: Buffer) => {
      const { overflow, messages } = frames.push(data);
      if (overflow) {
        this.close('ACPの応答が上限を超えました。');
        return;
      }
      for (const msg of messages) if (!this.closed) this.receive(msg);
    });
  }
  private receive(msg: JsonRpcMessage) {
    const { id, method, params } = msg;
    if (method === undefined) {
      if (typeof id === 'number') this.pending.get(id)?.(msg);
    } else if (id === undefined) {
      if (method === 'session/update') this.events.update(record(params));
    } else if (this.received.has(id)) {
      this.events.duplicate?.(id);
      return;
    } else if (method === 'elicitation/create' && this.events.question) {
      this.received.add(id);
      void this.events.question(record(params)).then(
        (result) => {
          // 他の画面が解決済みの操作には二重に応答しない。
          if (result !== undefined) this.write(encodeResponse(id, result));
        },
        () => this.write(encodeErrorResponse(id, 'Unable to answer question')),
      );
    } else if (method === 'session/request_permission') {
      if (this.events.question) this.received.add(id);
      const answer = (optionId?: string) =>
        this.write(
          encodeResponse(id, {
            outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
          }),
        );
      void this.events.permission(record(params), id).then(answer, () => answer());
    } else this.write(encodeErrorResponse(id, 'Unsupported ACP request'));
  }
  private write(data: string) {
    if (!this.closed && !safeWriteStdin(this.proc, data))
      this.close('agy acpへの送信に失敗しました。');
  }
  request(method: string, params: Fields): Promise<Fields> {
    if (this.closed) return Promise.reject(new Error('Antigravityに再接続してください。'));
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      if (method === 'session/prompt') this.prompts.add(id);
      const timer =
        method === 'session/prompt'
          ? undefined
          : setTimeout(() => this.close(method + 'がタイムアウトしました。'), 60000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        if (this.prompts.delete(id) && !this.prompts.size) clearTimeout(this.cancelTimer);
        this.pending.delete(id);
        if (msg.error) reject(new Error(msg.error.code === -32000 ? loginHint : msg.error.message));
        else resolve(record(msg.result));
      });
      this.write(encodeRequest(id, method, params));
    });
  }
  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: this.events.question ? { elicitation: { form: {} } } : {},
      clientInfo: { name: 'agent-sessions', version: '1' },
    });
    if (result.protocolVersion !== 1) throw new Error('対応していないACPバージョンです。');
    return record(result.agentCapabilities);
  }
  cancel(sessionId: string) {
    this.write(encodeNotification('session/cancel', { sessionId }));
    clearTimeout(this.cancelTimer);
    this.cancelTimer = setTimeout(
      () => this.close('停止の応答がないため接続を終了しました。'),
      10000,
    );
  }
  private close(reason: string) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.cancelTimer);
    for (const finish of this.pending.values()) finish({ error: { code: -1, message: reason } });
    if (this.proc.pid && this.proc.exitCode === null && this.proc.signalCode === null)
      killWithEscalation(this.proc);
    this.events.closed(reason);
  }
  /** 接続を閉じる。`reason`は会話の画面に出す理由。 */
  dispose(reason = '接続を閉じました。') {
    this.close(reason);
  }
}
