/** 止めたCLIが、起動した子も含めて、本当にいなくなったかを確かめる。 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { markedWith, markOf } from './cliMark';
import { KILL_AFTER_MS } from './lineProcess';

/** 止めるよう頼んでから、いなくなるのを待つ長さ。強く止めるまでの時間より長くする。 */
export const GONE_WITHIN_MS = KILL_AFTER_MS + 3_000;
const LOOK_MS = 100;
/** 強く止めてから、見届けるのをやめるまでの長さ。 */
const SWEEP_MS = 1_000;
/** `ps`の答えを待つ長さ。待つ間は、拡張機能の全部が止まる。 */
const PS_MS = 2_000;

interface Running {
  parent: number;
  /** 起動した時刻。番号は使い回されるので、同じ物かをこれで見分ける。 */
  started: string;
}
/** 今動いている物。鍵は番号。読めなければ投げる。 */
export type ListRunning = () => ReadonlyMap<number, Running>;

/**
 * 1つのCLIと、それが起動した物。CLIを止める直前に作る。
 *
 * どのCLIも、コマンドを別の組で動かす。CLIが強く止められると、コマンドは親を失って残り、CLIの組を見ても、後から
 * 木をたどっても見つからない。止める前に控え、いなくなるまで、生まれた物を足しながら見る。
 * 控える前にCLIが落ちていれば、起動した時に付けた印で探す。自分から親を離れた物（`nohup`など）も、このときは数える。
 */
export class Family {
  /** 控えた物の、番号と起動時刻。CLI自身も入る。 */
  private readonly members = new Map<number, string>();
  /** CLIが起動した物を、木をたどって控えられなかったか。 */
  private readonly isLate: boolean;
  private readonly mark: string | undefined;

  constructor(
    /** CLIの番号。自分の組を率いている。 */
    readonly pid: number,
    private readonly list: ListRunning = listRunning,
    /** 起動した物を後から探せない環境（macOS）では、pidの組にだけ残りが無ければ、いなくなったとみなすか。 */
    private readonly isGroupEnough = false,
  ) {
    this.mark = markOf(pid);
    // CLIを止めた後では、もう控えられない。1度の失敗であきらめず、読み直す
    const all = this.read() ?? this.read();
    const own = all?.get(pid);
    this.isLate = own === undefined;
    if (all === undefined || own === undefined) return;
    this.members.set(pid, own.started);
    this.grow(all);
  }

  /**
   * 自分で落ちた後の、MCPサーバーの本体。別の組へ移った子を探せない環境でも、いなくなったと言えるようにする。
   * 言えないままだと、会話の引き継ぎが、ずっと断られる。
   */
  static ofCrashed(pid: number, list?: ListRunning): Family {
    return new Family(pid, list, true);
  }

  /** まだ動いている物の番号。確かめられないときは、残っているとみなす。 */
  left(): number[] {
    const all = this.read();
    if (all === undefined) return [this.pid];
    if (this.isLate && !this.addMarked(all) && !this.isGroupEnough) return [this.pid];
    this.grow(all);
    const left = this.alive(all);
    return isGroupAlive(this.pid) && !left.includes(this.pid) ? [this.pid, ...left] : left;
  }

  /** 残っている物を、強く止める。起動した時刻まで同じ物だけを止めるので、番号を使い回した別の物には当たらない。 */
  kill(): void {
    const all = this.read();
    if (all === undefined) return;
    if (this.isLate) this.addMarked(all);
    this.grow(all);
    for (const pid of this.alive(all)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 読んだ後に終わった
      }
    }
  }

  private read(): ReturnType<ListRunning> | undefined {
    try {
      return this.list();
    } catch {
      return undefined;
    }
  }
  /** 印の付いた物を足す。印を読めない環境ならfalse。 */
  private addMarked(all: ReturnType<ListRunning>): boolean {
    if (process.platform === 'win32') return true;
    const marked = markedWith(this.mark, all.keys());
    for (const pid of marked ?? []) this.members.set(pid, all.get(pid)?.started ?? '');
    return marked !== undefined;
  }
  private alive(all: ReturnType<ListRunning>): number[] {
    return [...this.members].flatMap(([pid, started]) =>
      all.get(pid)?.started === started ? [pid] : [],
    );
  }
  /** 控えた物が起動した物を足す。 */
  private grow(all: ReturnType<ListRunning>): void {
    const parents = this.alive(all);
    for (let parent = parents.pop(); parent !== undefined; parent = parents.pop()) {
      for (const [pid, running] of all) {
        if (running.parent !== parent || this.members.get(pid) === running.started) continue;
        this.members.set(pid, running.started);
        parents.push(pid);
      }
    }
  }
}

/** pidが率いる組に、動いている物が残っているか。確かめられないときは、残っているとみなす。 */
export function isGroupAlive(pid: number): boolean {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0);
    return true;
  } catch (error) {
    return codeOf(error) !== 'ESRCH';
  }
}

/** 閉じる前に終わるのを待つ処理。手放したCLIとMCPサーバーの本体がいなくなるのと、1回の用事の後始末が入る。 */
const pending = new Set<Promise<unknown>>();
export function track<T>(waiting: Promise<T>): Promise<T> {
  pending.add(waiting);
  const forget = (): void => void pending.delete(waiting);
  waiting.then(forget, forget);
  return waiting;
}
/** 手放した物の全部がいなくなるか、強く止め終わるまで待つ。長くてもwithinMsで戻る。 */
export async function settle(withinMs: number): Promise<void> {
  let isLate = false;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>((done) => {
    timer = setTimeout(() => {
      isLate = true;
      done();
    }, withinMs);
  });
  // 待つ間に手放した物も待つ
  while (pending.size > 0 && !isLate) await Promise.race([Promise.allSettled(pending), late]);
  clearTimeout(timer);
}

/** 全部がいなくなったか。時間内に確かめられなければfalse。 */
export const waitGone = (families: readonly Family[]): Promise<boolean> =>
  track(watchGone(families));
async function watchGone(families: readonly Family[]): Promise<boolean> {
  const until = Date.now() + GONE_WITHIN_MS;
  while (families.some((family) => family.left().length > 0)) {
    if (Date.now() >= until) return false;
    await new Promise((done) => setTimeout(done, LOOK_MS));
  }
  return true;
}

/**
 * 止めるよう頼んだ後も残っている物を、別の組で動く物（ブラウザーなど）も含めて、強く止める。
 * afterMs: 自分で終わるのを待つ長さ。
 */
export async function sweep(family: Family, afterMs = KILL_AFTER_MS): Promise<void> {
  // 時計が飛んでも、止め損なわない
  const from = performance.now() + afterMs;
  while (family.left().length > 0 && performance.now() < from + SWEEP_MS) {
    if (performance.now() >= from) family.kill();
    await new Promise((done) => setTimeout(done, LOOK_MS));
  }
}

/** Windowsでは、起動した物を調べない。会話の引き継ぎを、Windowsでは断っている。 */
function listRunning(): ReturnType<ListRunning> {
  if (process.platform === 'win32') return new Map();
  return process.platform === 'linux' ? listByProc() : listByPs();
}

/** 読む前に終わった物と、ほかの利用者の物（`/proc`を`hidepid`で隠す環境）。 */
const GONE_OR_OTHERS = new Set<string | undefined>(['ENOENT', 'ESRCH', 'EACCES', 'EPERM']);

/** Linux。`ps`の入っていないコンテナーでも読める。 */
function listByProc(): ReturnType<ListRunning> {
  const found = new Map<number, Running>();
  for (const name of readdirSync('/proc')) {
    const running = /^\d+$/.test(name) ? readStat(name) : undefined;
    if (running !== undefined) found.set(Number(name), running);
  }
  return found;
}
/** もう終わっているか、ほかの利用者の物ならundefined。 */
function readStat(pid: string): Running | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    if (GONE_OR_OTHERS.has(codeOf(error))) return undefined;
    throw error;
  }
  // 2つめの欄は名前で、空白や括弧が入りうる。その後ろは、状態、親の番号、…で、20番目が起動時刻
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const [state, parent, started] = [fields[0], fields[1], fields[19]];
  if (started === undefined) throw new Error(`プロセスの記録を読めない: ${pid}`);
  // 終わって、親に引き取られるのを待っている物
  return state === 'Z' || state === 'X' ? undefined : { parent: Number(parent), started };
}

/** macOS。Linuxの`ps`も、同じ形で答える。 */
export function listByPs(): ReturnType<ListRunning> {
  // 時刻は、起動するたびに同じ言語で書かせないと比べられない
  const env = { ...process.env, LC_ALL: 'C' };
  const options = { encoding: 'utf8', stdio: 'pipe', env, timeout: PS_MS } as const;
  const text = execFileSync('ps', ['-axo', 'pid=,ppid=,lstart='], options);
  const found = new Map<number, Running>();
  for (const line of text.split('\n')) {
    const [, pid, parent, started = ''] = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line) ?? [];
    if (pid !== undefined) found.set(Number(pid), { parent: Number(parent), started });
  }
  if (!found.has(process.pid)) throw new Error('動いているプロセスを読めない');
  return found;
}

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
