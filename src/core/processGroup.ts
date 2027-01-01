/** 止めたCLIが、起動した子も含めて、本当にいなくなったかを確かめる。 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { KILL_AFTER_MS } from './lineProcess';

/** 止めるよう頼んでから、いなくなるのを待つ長さ。強く止めるまでの時間より長くする。 */
export const GONE_WITHIN_MS = KILL_AFTER_MS + 3_000;
const LOOK_MS = 50;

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
 * CodexとAntigravityは、コマンドを別の組で動かす。CLIが強く止められると、コマンドは親を失って残り、CLIの組を
 * 見ても、後から木をたどっても見つからない。止める前に控え、いなくなるまで、生まれた物を足しながら見る。
 */
export class Family {
  /** 控えた物の、番号と起動時刻。CLI自身も入る。 */
  private readonly members = new Map<number, string>();
  /** 起動した物を読めなかったか。 */
  private isUnsure = false;

  constructor(
    /** CLIの番号。自分の組を率いている。 */
    readonly pid: number,
    private readonly list: ListRunning = listRunning,
  ) {
    const all = this.read();
    const own = all?.get(pid);
    if (own !== undefined) this.members.set(pid, own.started);
    if (all !== undefined) this.grow(all);
  }

  /** まだ動いている物の番号。確かめられないときは、残っているとみなす。 */
  left(): number[] {
    const all = this.read();
    if (all === undefined || this.isUnsure) return [this.pid];
    this.grow(all);
    const left = this.alive(all);
    return isGroupAlive(this.pid) && !left.includes(this.pid) ? [this.pid, ...left] : left;
  }

  private read(): ReturnType<ListRunning> | undefined {
    try {
      return this.list();
    } catch {
      this.isUnsure = true;
      return undefined;
    }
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

/** 全部がいなくなったか。時間内に確かめられなければfalse。 */
export async function waitGone(families: readonly Family[]): Promise<boolean> {
  const until = Date.now() + GONE_WITHIN_MS;
  while (families.some((family) => family.left().length > 0)) {
    if (Date.now() >= until) return false;
    await new Promise((done) => setTimeout(done, LOOK_MS));
  }
  return true;
}

/** Windowsでは、起動した物を調べない。会話の引き継ぎを、Windowsでは断っている。 */
function listRunning(): ReturnType<ListRunning> {
  if (process.platform === 'win32') return new Map();
  return process.platform === 'linux' ? listByProc() : listByPs();
}

/** Linux。`ps`の入っていないコンテナーでも読める。 */
function listByProc(): ReturnType<ListRunning> {
  const found = new Map<number, Running>();
  for (const name of readdirSync('/proc')) {
    const running = /^\d+$/.test(name) ? readStat(name) : undefined;
    if (running !== undefined) found.set(Number(name), running);
  }
  return found;
}
/** もう終わっていればundefined。 */
function readStat(pid: string): Running | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(codeOf(error) ?? '')) return undefined;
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
  const options = { encoding: 'utf8', stdio: 'pipe', env } as const;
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
