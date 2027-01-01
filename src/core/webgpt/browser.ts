/** 議論の間だけ動かすPlaywrightのMCPサーバー。起動中のChromeへつなぎ、決まった操作だけを頼む。 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRecord, list, record, text, type Raw } from '../adapters/raw';
import { toLabel } from '../label';
import { KILL_AFTER_MS, LineProcess } from '../lineProcess';

const PACKAGE = '@playwright/mcp@0.0.81';
const PROTOCOL = '2025-06-18';
const NO_METHOD = -32601;
/** 1つの頼みを待つ長さ。初めての起動では、npxが取り寄せる間も待つ。 */
const CALL_MS = 60_000;
const MAX_REASON = 300;

/** 頼める操作。スクリプトの実行、ファイルの添付、通信の閲覧は入れない。 */
export type BrowserTool =
  | 'browser_tabs'
  | 'browser_navigate'
  | 'browser_snapshot'
  | 'browser_click'
  | 'browser_type'
  | 'browser_press_key'
  | 'browser_wait_for';
export interface BrowserReply {
  text: string;
  isError: boolean;
}
export interface Browser {
  /** 返事が無いか、止まったら投げる。 */
  call(tool: BrowserTool, args: Raw): Promise<BrowserReply>;
  stop(): void;
}
/** つながるまで待つ。onExit: 自分で止めずに終わった。 */
export type OpenBrowser = (
  endpoint: string,
  signal: AbortSignal,
  onExit: (reason: string) => void,
) => Promise<Browser>;
export interface Launch {
  command: string;
  args: string[];
  shell?: boolean;
}

/** endpointは、形を確かめた物だけを渡す。 */
export const launchOf = (
  endpoint: string,
  platform: NodeJS.Platform = process.platform,
): Launch => ({
  command: platform === 'win32' ? 'npx.cmd' : 'npx',
  args: ['--yes', PACKAGE, '--cdp-endpoint', endpoint],
  // Windowsの`.cmd`は、シェルを通さないと起動できない
  shell: platform === 'win32',
});

export const openPlaywright: OpenBrowser = (endpoint, signal, onExit) =>
  connect(launchOf(endpoint), signal, onExit);

export async function connect(
  launch: Launch,
  signal: AbortSignal,
  onExit: (reason: string) => void,
): Promise<Browser> {
  signal.throwIfAborted();
  const browser = new PlaywrightServer(launch, onExit);
  const stop = (): void => browser.stop();
  signal.addEventListener('abort', stop, { once: true });
  try {
    await browser.greet();
    // 一覧を頼むと、初めてChromeへつなぎに行く。中身は利用者のタブなので、読まずに捨てる
    const { text: said, isError } = await browser.call('browser_tabs', { action: 'list' });
    if (isError) throw new Error(toLabel(problemIn(said), MAX_REASON));
    return browser;
  } catch (error) {
    browser.stop();
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** 返事の中の、見出しの付いた1区切り。 */
export function section(said: string, title: string): string | undefined {
  const lines = said.split('\n');
  const at = lines.indexOf(`### ${title}`);
  if (at < 0) return undefined;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((line) => line.startsWith('### '));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}
/** できなかった理由。ほかの区切りには、利用者のほかのタブの題とURLが載ることがある。 */
export const problemIn = (said: string): string =>
  section(said, 'Error') || 'Playwrightが理由を返さなかった';

interface Waiting {
  resolve(result: Raw): void;
  reject(error: Error): void;
}

class PlaywrightServer implements Browser {
  /** 画面の記録を書くことがある。会話の作業場所で動かすと、その中の設定でnpxの取り寄せ先も変わる。 */
  private readonly folder = mkdtempSync(join(tmpdir(), 'agent-sessions-webgpt-'));
  private readonly child: LineProcess;
  private readonly waiting = new Map<number, Waiting>();
  private count = 0;
  private isOver = false;

  constructor(launch: Launch, onExit: (reason: string) => void) {
    this.child = new LineProcess({
      ...launch,
      cwd: this.folder,
      onMessage: (message) => this.receive(message),
      onExit: ({ reason }) => {
        const short = toLabel(reason, MAX_REASON);
        this.end(short);
        onExit(short);
      },
    });
  }

  async greet(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'agent-sessions', version: '2' },
    });
    this.child.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async call(tool: BrowserTool, args: Raw): Promise<BrowserReply> {
    const result = await this.request('tools/call', { name: tool, arguments: args });
    const said = list(result['content']).map((part) => text(part['text']));
    return { text: said.join('\n'), isError: result['isError'] === true };
  }

  stop(): void {
    this.child.stop();
    this.end('止めた');
  }

  private end(reason: string): void {
    if (this.isOver) return;
    this.isOver = true;
    for (const { reject } of this.waiting.values()) reject(new Error(reason));
    this.waiting.clear();
    this.sweep();
    // 止まるまでの間に、書き足すことがある
    setTimeout(() => this.sweep(), KILL_AFTER_MS * 2).unref();
  }
  private sweep(): void {
    try {
      rmSync(this.folder, { recursive: true, force: true });
    } catch {
      // 書いている途中。一時フォルダーなので、残ってもOSが片付ける
    }
  }

  private async request(method: string, params: Raw): Promise<Raw> {
    this.count += 1;
    const id = this.count;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<Raw>((resolve, reject) => {
        this.waiting.set(id, { resolve, reject });
        timer = setTimeout(
          () => reject(new Error(`${CALL_MS / 1_000}秒待っても、Playwrightの返事が無い`)),
          CALL_MS,
        );
        if (!this.child.send({ jsonrpc: '2.0', id, method, params })) {
          reject(new Error('Playwrightが止まっている'));
        }
      });
    } finally {
      clearTimeout(timer);
      this.waiting.delete(id);
    }
  }

  private receive(message: unknown): void {
    if (!isRecord(message)) return;
    const { id, method } = message;
    if (method !== undefined) {
      // 応えないと、相手が待ち続ける。通知には要らない
      if (id === undefined) return;
      const answer =
        method === 'ping' ? { result: {} } : { error: { code: NO_METHOD, message: 'unsupported' } };
      this.child.send({ jsonrpc: '2.0', id, ...answer });
      return;
    }
    const waiting = typeof id === 'number' ? this.waiting.get(id) : undefined;
    const { error } = message;
    if (error === undefined) waiting?.resolve(record(message['result']));
    else waiting?.reject(new Error(toLabel(text(record(error)['message']), MAX_REASON)));
  }
}
