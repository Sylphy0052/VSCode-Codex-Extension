/** 1行に1つのJSONをやり取りするCLIを動かす。 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { spawnCli } from './cliMark';
import { redact } from './redact';

const MAX_LINE = 64 * 1024 * 1024;
const MAX_STDERR = 8 * 1024;
const KEPT_STDERR = 64 * 1024;
export const KILL_AFTER_MS = 2_000;
/** 終了の後、孫プロセスが出力を開いたままでも、これ以上は待たない。 */
const CLOSE_AFTER_MS = 500;

export interface ProcessExit {
  /** 利用者に見せる理由。 */
  reason: string;
  code: number | null;
}

export interface LineProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  /** 渡さなければ、拡張機能と同じ環境変数で動かす。 */
  environment?: NodeJS.ProcessEnv;
  /** シェルに起動させる。Windowsの`.cmd`に要る。引数を引用符で囲まないので、決まった形の物だけを渡す。 */
  shell?: boolean;
  /** 利用者に見せる理由での呼び名。無ければ「CLI」。 */
  label?: string;
  onMessage(message: unknown): void;
  /** 自分で止めたとき以外の終了で、1回だけ呼ぶ。 */
  onExit(exit: ProcessExit): void;
}

export class LineProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly decoder = new StringDecoder('utf8');
  private parts: string[] = [];
  private length = 0;
  private stderr = '';
  private ended = false;

  constructor(private readonly options: LineProcessOptions) {
    this.child = spawnCli(options.command, options.args, {
      cwd: options.cwd,
      ...(options.environment === undefined ? {} : { env: options.environment }),
      stdio: 'pipe',
      shell: options.shell === true,
      // 止めるときに、CLIが起動した子もまとめて止める
      detached: process.platform !== 'win32',
    });
    this.child.stdout.on('data', (chunk: Buffer) => this.read(this.decoder.write(chunk)));
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-KEPT_STDERR);
    });
    // 相手が先に終わると書き込みが失敗する。受けないと拡張機能のプロセスごと落ちる
    this.child.stdin.on('error', () => undefined);
    this.child.on('error', (error: NodeJS.ErrnoException) => {
      const reason =
        error.code === 'ENOENT'
          ? `${options.command} が見つからない。${this.label}の導入と起動パスを確かめる`
          : `${options.command} を起動できない: ${error.message}`;
      this.end({ reason, code: null });
    });
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      // 改行を付けずに終わるCLIの、最後の1行
      const last = this.parts.join('');
      this.parts = [];
      if (last.trim() !== '') this.receive(last);
      const how = signal === null ? `終了コード${code}` : `シグナル${signal}`;
      const detail = this.lastErrors(MAX_STDERR);
      this.end({
        reason: `${this.label}が止まった（${how}）${detail === '' ? '' : `\n${detail}`}`,
        code,
      });
    };
    this.child.on('close', finish);
    this.child.on('exit', (code, signal) => {
      setTimeout(() => finish(code, signal), CLOSE_AFTER_MS).unref();
    });
  }

  /** 起動できなかったときはundefined。 */
  get pid(): number | undefined {
    return this.child.pid;
  }

  private get label(): string {
    return this.options.label ?? 'CLI';
  }

  /** エラー出力の終わり。伏せてから切る。貯める量を多めにして、頭で切れた認証情報が残る範囲へ入らないようにする。 */
  lastErrors(max: number, hide: (text: string) => string = redact): string {
    return hide(this.stderr.trim()).slice(-max);
  }

  /** 送れたらtrue。止まった後は何もせずfalse。 */
  send(message: unknown): boolean {
    if (this.ended || !this.child.stdin.writable) return false;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  /** 止める。この後は、遅れて届いた出力も終了も知らせない。 */
  stop(): void {
    if (this.ended) return;
    this.ended = true;
    this.child.stdin.end();
    this.kill('SIGTERM');
    const timer = setTimeout(() => this.kill('SIGKILL'), KILL_AFTER_MS);
    timer.unref();
    this.child.once('close', () => clearTimeout(timer));
  }

  private kill(signal: NodeJS.Signals): void {
    const { pid } = this.child;
    if (pid === undefined) return;
    try {
      if (process.platform === 'win32') this.killOnWindows(pid, signal);
      else process.kill(-pid, signal);
    } catch {
      // すでに終わっている
    }
  }

  /** シェルだけを止めると、その先の子が残り、後からは木をたどれない。子がいるうちに、まとめて止める。 */
  private killOnWindows(pid: number, signal: NodeJS.Signals): void {
    if (this.options.shell !== true) {
      this.child.kill(signal);
      return;
    }
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    killer.once('error', () => void this.child.kill(signal));
  }

  private read(text: string): void {
    let rest = text;
    for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
      this.parts.push(rest.slice(0, at));
      const line = this.parts.join('');
      this.parts = [];
      this.length = 0;
      rest = rest.slice(at + 1);
      if (line.trim() !== '') this.receive(line);
    }
    if (rest === '') return;
    this.parts.push(rest);
    this.length += rest.length;
    if (this.length > MAX_LINE) {
      this.end({ reason: `${this.label}の応答が長すぎるので止めた`, code: null });
      this.kill('SIGKILL');
    }
  }

  private receive(line: string): void {
    if (this.ended) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return; // CLIが混ぜる案内文。JSONでない行は応答ではない
    }
    this.options.onMessage(message);
  }

  private end(exit: ProcessExit): void {
    if (this.ended) return;
    this.ended = true;
    this.options.onExit(exit);
  }
}
