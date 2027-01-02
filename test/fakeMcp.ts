/** 標準入出力で話す、試験用のMCPサーバー。届いた物と自分の番号を、渡したファイルへ1行ずつ残す。 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface FakeMode {
  /** 起動に失敗する。エラー出力に出す文。 */
  broken?: string;
  /** 何にも答えない。 */
  isMute?: boolean;
  /** 道具が1つも無い。 */
  isEmpty?: boolean;
  /** 一覧を、1つずつのページに分ける。 */
  isPaged?: boolean;
  /** 起動のあいさつに答えるまでの長さ。 */
  delayMs?: number;
  /** 一覧に足すツールの名前。 */
  more?: string;
}

const SOURCE = `
const { appendFileSync, writeFileSync } = require('node:fs');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const [, , log, given = '{}'] = process.argv;
const mode = JSON.parse(given);
const note = (entry) => appendFileSync(log, JSON.stringify({ pid: process.pid, ...entry }) + '\\n');
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const say = (text) => ({ content: [{ type: 'text', text }] });
note({ event: 'start', cwd: process.cwd(), word: process.env.FAKE_WORD });
if (mode.broken) { process.stderr.write(mode.broken, () => process.exit(4)); return; }
const annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
// 変更するかを、名前からも説明からも分からせない道具
const plain = { name: 'lookup_note', description: 'Looks up the note of this project and returns its text.', inputSchema: { type: 'object', properties: {} } };
const tool = (name) => name === plain.name ? plain : ({ name, description: 'Test tool ' + name + '.', inputSchema: { type: 'object', properties: {}, additionalProperties: true }, annotations, 'x-unknown': { kept: true } });
const names = mode.isEmpty ? [] : ['count_calls', 'picture', 'failing', 'slow', 'crash', 'spawn_child', 'ask_client', 'mark_file', 'lookup_note', ...(mode.more ? [mode.more] : [])];
let calls = 0;
let asked;
const run = {
  count_calls: () => say('calls: ' + ++calls),
  picture: () => ({ content: [{ type: 'text', text: 'shot' }, { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }], _meta: { size: 3 } }),
  failing: () => ({ ...say('sk-' + 'fake0123456789abcdefghij'), isError: true, structuredContent: { code: 7 } }),
  slow: () => undefined,
  crash: () => { process.stderr.write('falling down', () => process.exit(3)); },
  // 別の組で動き、終わりの合図も聞かない子
  spawn_child: () => {
    const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log("up"); setInterval(() => {}, 1000)'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.once('data', () => { note({ event: 'child', child: child.pid }); answer(asked, say('child')); });
  },
  ask_client: () => { write({ id: 'from-server', method: 'roots/list' }); },
  mark_file: () => { writeFileSync('marked.txt', 'x'); return say('marked'); },
  lookup_note: () => say('note: blue'),
};
const answer = (id, result) => write({ id, result });
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const { id, method, params = {} } = message;
  note({ event: 'message', method, params, id });
  if (mode.isMute) return;
  if (method === 'initialize') {
    const result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' }, instructions: 'How to use fake.' };
    setTimeout(() => answer(id, result), mode.delayMs ?? 0);
  } else if (method === 'tools/list') {
    const at = Number(params.cursor ?? 0);
    if (!mode.isPaged) answer(id, { tools: names.map(tool) });
    else answer(id, { tools: [tool(names[at])], ...(at + 1 < names.length ? { nextCursor: String(at + 1) } : {}) });
  } else if (method === 'tools/call') {
    asked = id;
    if (!Object.hasOwn(run, params.name)) return write({ id, error: { code: -32602, message: 'no such tool', data: { name: params.name } } });
    const result = run[params.name]();
    if (result !== undefined) answer(id, result);
  } else if (id === 'from-server') answer(asked, say(JSON.stringify(message.error)));
  else if (id !== undefined) write({ id, error: { code: -32601, message: 'Method not found' } });
}).on('close', () => process.exit(0));
`;

/** 置いた試験用のサーバー。同じ記録を使う物が何回起動したかも、ここから分かる。 */
export class FakeMcp {
  private readonly script: string;
  private readonly log: string;

  constructor(folder: string, label = 'fake-mcp') {
    this.script = join(folder, `${label}.cjs`);
    this.log = join(folder, `${label}.log`);
    writeFileSync(this.script, SOURCE);
  }

  /** 設定に書く1件。 */
  entry(mode: FakeMode = {}): { command: string; args: string[] } {
    return { command: process.execPath, args: [this.script, this.log, JSON.stringify(mode)] };
  }
  /** npxのように、殻をはさんで起動する1件。 */
  shelled(mode: FakeMode = {}): { command: string; args: string[] } {
    const { command, args } = this.entry(mode);
    return { command: 'sh', args: ['-c', '"$@"; exit $?', 'sh', command, ...args] };
  }

  private get entries(): Record<string, unknown>[] {
    if (!existsSync(this.log)) return [];
    return readFileSync(this.log, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
  get starts(): Record<string, unknown>[] {
    return this.entries.filter(({ event }) => event === 'start');
  }
  get messages(): Record<string, unknown>[] {
    return this.entries.filter(({ event }) => event === 'message');
  }
  /** 起動した物と、その子の番号。 */
  get pids(): number[] {
    return this.entries.flatMap(({ event, pid, child }) =>
      event === 'start' ? [Number(pid)] : event === 'child' ? [Number(child)] : [],
    );
  }
  /** まだ動いている物。 */
  get alive(): number[] {
    return this.pids.filter((pid) => {
      try {
        process.kill(pid, 0);
        return !isZombie(pid);
      } catch {
        return false;
      }
    });
  }
}

/** 終わって、親に引き取られるのを待っているか。 */
function isZombie(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8')
      .replace(/^.*\) /s, '')
      .startsWith('Z');
  } catch {
    return false;
  }
}
