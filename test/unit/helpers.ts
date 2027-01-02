import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import type { spawnCli } from '../../src/core/cliMark';
import type {
  AgentAnswer,
  AgentEvent,
  AgentProvider,
  AgentSession,
  AgentStart,
  BackgroundTask,
  FinishedTask,
  ServerLink,
  SpeechReview,
  ToolLink,
} from '../../src/core/agent';
import type { Action, Verdict } from '../../src/core/review/review';
import { newestItems, newestSessions, type PastItem, type PastSession } from '../../src/core/past';
import type { Catalog, Choice, CliId, Item, Usage, Mode } from '../../src/shared/model';

export function temporaryDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-sessions-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 自分の組を率いる物と、それが別の組で起動した子。コマンドを別の組で動かすCLIの形をまねる。 */
export async function withDetachedChild(
  start: typeof spawnCli = spawn,
): Promise<{ pid: number; child: number }> {
  const code = `const child = require('node:child_process').spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    console.log(child.pid); setInterval(() => {}, 1000);`;
  const cli = start(process.execPath, ['-e', code], { detached: true });
  const child = await new Promise<number>((done) => {
    cli.stdout.once('data', (data: Buffer) => done(Number(String(data))));
  });
  onTestFinished(() => {
    for (const pid of [cli.pid ?? 0, child]) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // もう止めた
      }
    }
  });
  return { pid: cli.pid ?? 0, child };
}

/** このテストの間だけ、別のOSで動いているように見せる。 */
export function onPlatform(platform: NodeJS.Platform): void {
  const real = process.platform;
  Object.defineProperty(process, 'platform', { value: platform });
  onTestFinished(() => void Object.defineProperty(process, 'platform', { value: real }));
}

export type Sent =
  | { type: 'send'; text: string; mode: Mode; choice?: Choice }
  | { type: 'tell'; id: string; text: string }
  | { type: 'answer'; requestId: string; answer: AgentAnswer };

/** CLIの代わり。出来事はテストが流し、届いた物を全部残す。 */
export class FakeProvider implements AgentProvider {
  readonly sent: Sent[] = [];
  readonly starts: AgentStart[] = [];
  delivery: 'delivered' | 'missing' | 'unknown' = 'unknown';
  /** 答えられる要求。空にすると、CLIが待つのをやめた状態になる。 */
  readonly open = new Set<string>();
  interrupts = 0;
  /** 計画への返事を待つために、止めるよう頼まれた回数。 */
  freezes = 0;
  /** 中断を頼まれた、その場で終わりを知らせるか。 */
  endsAtOnce = false;
  stops = 0;
  /** 応答の途中へ伝える物を受け取るか。 */
  canTell = true;
  /** sendで渡した発言を、まだ読んでいないか。 */
  hasUnread = false;
  /** 応答の外で動いている作業の数。 */
  background: number | undefined = 0;
  /** その中身。数とは別に決める。 */
  tasks: BackgroundTask[] = [];
  /** 応答の外で終わって、AIがまだ読んでいない作業。 */
  unread: FinishedTask[] = [];
  /** 裏の作業の結果を読む応答が、すぐ始まるかもしれないか。 */
  isSettling = false;
  /** 応答か、裏の作業が残っているか。 */
  isWorking = false;
  /** 止めるよう頼まれたときの動き。 */
  onFreeze = (): void => undefined;
  failToStart: Error | undefined;
  /** 起動しても、会話の番号をまだ知らせないか。 */
  hidesSession = false;
  canHandOff = true;
  hasUsageBeforeEnd = false;
  canMissFinish = false;
  /** 止める直前に、溜めていた物を知らせる。 */
  onBeforeStop = (): void => undefined;
  /** 止めるよう頼まれた時に、本物のプロセスも止める。 */
  onStop = (): void => undefined;
  /** 動かしているCLIのプロセスの番号。 */
  pid: number | undefined;
  /** 渡せない文と、その理由。 */
  refused: { text: string; reason: string } | undefined;
  whyNotSay(text: string): string | undefined {
    return this.refused?.text === text ? this.refused.reason : undefined;
  }
  /** 題を頼まれた依頼と、その返事。 */
  readonly titled: string[] = [];
  title: () => Promise<string | undefined> = () => Promise.resolve(undefined);

  constructor(readonly id: CliId = 'claude') {}

  start(options: AgentStart): AgentSession {
    if (this.failToStart !== undefined) throw this.failToStart;
    this.starts.push(options);
    if (!this.hidesSession) options.onSession(`session-${this.starts.length}`);
    return {
      send: (text, mode, choice, images = []) =>
        void this.sent.push({
          ...{ type: 'send', text, mode },
          ...(choice === undefined ? {} : { choice }),
          ...(images.length === 0 ? {} : { images }),
        }),
      tell: (id, text, images = []) => {
        const extra = images.length === 0 ? {} : { images };
        if (this.canTell) this.sent.push({ type: 'tell', id, text, ...extra });
        return this.canTell;
      },
      answer: (requestId, answer) => {
        if (!this.open.delete(requestId)) return false;
        this.sent.push({ type: 'answer', requestId, answer });
        return true;
      },
      interrupt: () => {
        this.interrupts += 1;
        if (this.endsAtOnce) this.emit({ type: 'end', interrupted: true });
      },
      freeze: () => {
        this.freezes += 1;
        this.onFreeze();
      },
      beforeStop: () => this.onBeforeStop(),
      stop: () => {
        this.stops += 1;
        this.onStop();
        this.isWorking = false;
        this.open.clear();
      },
      ...(this.pid === undefined ? {} : { pid: this.pid }),
      hasUnread: () => this.hasUnread,
      backgroundCount: () => this.background,
      background: () => this.tasks,
      finished: () => this.unread,
      isSettling: () => this.isSettling,
      isWorking: () => this.isWorking,
      title: (request) => {
        this.titled.push(request);
        return this.title();
      },
    };
  }

  /** 選べるモデルと、読まれた回数。 */
  models: Catalog = { models: [] };
  catalogError: Error | undefined;
  readonly cataloged: string[] = [];
  catalog(cwd: string): Promise<Catalog> {
    this.cataloged.push(cwd);
    return this.catalogError === undefined
      ? Promise.resolve(this.models)
      : Promise.reject(this.catalogError);
  }

  /** 利用枠と、読まれた回数。 */
  limits: Usage = { windows: [], readAt: '2026-01-01T00:00:00.000Z', missing: '無い' };
  usageError: Error | undefined;
  usageReads = 0;
  usage(): Promise<Usage> {
    this.usageReads += 1;
    return this.usageError === undefined
      ? Promise.resolve(this.limits)
      : Promise.reject(this.usageError);
  }

  /** いちばん新しいCLIから届いたことにする。 */
  emit(...events: AgentEvent[]): void {
    this.emitFrom(this.starts.length - 1, ...events);
  }
  emitFrom(run: number, ...events: AgentEvent[]): void {
    for (const event of events) {
      if ('requestId' in event) this.open.add(event.requestId);
      this.starts[run]?.emit(event);
    }
  }

  /** CLIの側に残っている前の会話と、そのやり取り。 */
  past: PastSession[] = [];
  talk: PastItem[] = [];
  pastError: Error | undefined;
  readonly listed: string[][] = [];
  listPast(folders: string[]) {
    this.listed.push(folders);
    return this.answerPast(() => newestSessions(this.past));
  }
  readPast() {
    return this.answerPast(() => newestItems(this.talk));
  }
  private answerPast<T>(make: () => T): Promise<T> {
    return this.pastError === undefined ? Promise.resolve(make()) : Promise.reject(this.pastError);
  }

  /** 会話を開かずにされた質問と、その答え。 */
  readonly asked: { cwd: string; ref: string; question: string }[] = [];
  answerAside: () => Promise<string> = () => Promise.resolve('答え');
  ask = (query: { cwd: string; ref: string; question: string }): Promise<string> => {
    this.asked.push(query);
    return this.answerAside();
  };

  wasDelivered(): Promise<'delivered' | 'missing' | 'unknown'> {
    return Promise.resolve(this.delivery);
  }
}

/** 会話間のツールの代わり。許可された送信と、届いた要求を残す。 */
export class FakeTools implements ToolLink {
  readonly name = 'task-messaging';
  readonly permits: Record<string, unknown>[] = [];
  readonly handled: unknown[] = [];
  /** 聞かずに送ってよいか。 */
  isAllowed = false;
  handle(message: unknown): Promise<Record<string, unknown> | undefined> {
    this.handled.push(message);
    const { id } = message as { id?: number };
    return Promise.resolve(id === undefined ? undefined : { jsonrpc: '2.0', id, result: {} });
  }
  endpoint(): Promise<{ url: string; token: string }> {
    return Promise.resolve({ url: 'http://127.0.0.1:1/mcp', token: 'fake' });
  }
  served: Parameters<ToolLink['serve']>[0] | undefined;
  serve(servers: Parameters<ToolLink['serve']>[0]): void {
    this.served = servers;
  }
  review(args: Record<string, unknown>): SpeechReview | undefined {
    return this.isAllowed
      ? undefined
      : { title: '別の会話へ送る: 相手', detail: String(args['body']) };
  }
  permit(args: Record<string, unknown>): void {
    this.permits.push(args);
  }
  canSpeak(): boolean {
    return this.isAllowed;
  }
  cancel(): void {
    // 待っている物が無い
  }
  close(): void {
    // 残す物が無い
  }
}

/** 都度起動のMCPサーバーの代わり。届いた要求を残す。 */
export class FakeServers implements ServerLink {
  readonly handled: { name: string; message: unknown }[] = [];
  /** 利用者に知らせた文。 */
  readonly told: string[] = [];
  constructor(readonly names: readonly string[] = ['browser']) {}
  handle(name: string, message: unknown): Promise<Record<string, unknown> | undefined> {
    this.handled.push({ name, message });
    const { id } = message as { id?: number };
    return Promise.resolve(id === undefined ? undefined : { jsonrpc: '2.0', id, result: { name } });
  }
  endpoint(name: string): Promise<{ url: string; token: string }> {
    return Promise.resolve({ url: `http://127.0.0.1:1/mcp/${name}`, token: 'fake' });
  }
  tellOnce(text: string): void {
    this.told.push(text);
  }
  cancel(): void {
    // 待っている物が無い
  }
  close(): void {
    // 残す物が無い
  }
}

export function itemsOf<K extends Item['kind']>(
  items: Item[],
  kind: K,
): Extract<Item, { kind: K }>[] {
  return items.filter((item): item is Extract<Item, { kind: K }> => item.kind === kind);
}

/** 公開の確かめの代わり。答えは、テストの側が決めて渡す。 */
export class FakeCheck {
  /** 確かめに回した操作。 */
  readonly asked: Action[] = [];
  /** やめるよう言われた数。 */
  stopped = 0;
  private readonly waiting: ((verdict: Verdict) => void)[] = [];

  offer(action: Action, verdict: Verdict): Verdict {
    if (verdict.how !== 'ask' || verdict.publishing !== 'only') return verdict;
    const confirm = (signal: AbortSignal): Promise<Verdict> => {
      this.asked.push(action);
      signal.addEventListener('abort', () => (this.stopped += 1));
      return new Promise((done) => this.waiting.push(done));
    };
    return { ...verdict, confirm };
  }
  /** 待っている物へ、古い順に答える。 */
  async settle(...verdicts: Verdict[]): Promise<void> {
    for (const verdict of verdicts) this.waiting.shift()?.(verdict);
    await new Promise((done) => setTimeout(done, 0));
  }
}
export const CHECKED: Verdict = {
  ...{ how: 'allow', publishing: 'only', waived: 'リポジトリへ送る（git push）' },
  ...{ to: 'lab.example/me/appのmain', canLeave: true },
};

/** 本物ではない認証情報。検査に引っ掛からないよう、つないで作る。 */
export const FAKE_KEY = ['sk', 'ant', 'fake0123456789abcdefghij'].join('-');

const GROWTH_ROUNDS = { min: 3, max: 15 };
const GROWTH_BUDGET_MS = 1_000;

/**
 * 文の長さを8倍にしたとき、時間が何倍になるか。長さの2乗で延びると64倍になる。
 *
 * 短い文と長い文を交互に測り、それぞれの最短を比べる。別々にまとめて測ると、
 * 片方の間だけ機械が混んだときに、長さに比例する処理でも比が何倍にも膨らむ。
 * 遅い処理は混雑の影響が相対的に小さいので、少ない往復で打ち切る。
 */
export function growth(unit: string, run: (text: string) => unknown): number {
  const time = (text: string): number => {
    const started = performance.now();
    run(text);
    return performance.now() - started;
  };
  const short = unit.repeat(5_000);
  const long = unit.repeat(40_000);
  const startedAt = performance.now();
  let best = { short: Infinity, long: Infinity };
  for (let round = 1; round <= GROWTH_ROUNDS.max; round += 1) {
    best = {
      short: Math.min(best.short, time(short)),
      long: Math.min(best.long, time(long)),
    };
    const isOverBudget = performance.now() - startedAt > GROWTH_BUDGET_MS;
    if (isOverBudget && round >= GROWTH_ROUNDS.min) break;
  }
  return best.long / best.short;
}
