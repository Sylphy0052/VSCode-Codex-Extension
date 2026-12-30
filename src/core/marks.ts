/**
 * ウィンドウが生きている印。会話の持ち主と、開いているウィンドウの両方を、この判定だけで見分ける。
 * 印にはプロセスの番号を書き、生きている間はファイルの更新時刻を新しくし続ける。
 */
import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, statSync, utimesSync } from 'node:fs';
import { createOnce, isMissing, readJson, replace } from './files';

/** 動かしているウィンドウは、これより短い間隔で印を更新する。 */
export const OWNER_STALE_MS = 20_000;
/** 印が古いことに気づいてから、引き取るまで待つ時間。生きている持ち主なら、この間に印を更新する。 */
export const OWNER_CONFIRM_MS = 5_000;

interface Mark {
  owner: string;
  isAlive: boolean;
  mtime: number;
  age: number;
}

export class Marks {
  private readonly staleSince = new Map<string, { mtime: number; at: number }>();

  /** 印を持つウィンドウになる。ほかの生きているウィンドウの印があればfalse。 */
  claim(path: string, owner: string): boolean {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (createOnce(path, markOf(owner, {}))) return true;
      const current = this.read(path);
      if (current === undefined) continue;
      if (current.owner === owner) return true;
      if (!this.isGone(path, current)) return false;
      this.setAside(path, current.owner);
    }
    return false;
  }

  /** 自分だけが書く印を、中身を添えて置く。 */
  write(path: string, owner: string, extra: object): void {
    replace(path, markOf(owner, extra));
  }

  /** 印を新しくする。印が無いか、ほかのウィンドウが引き取っていればfalse。 */
  touch(path: string, owner: string): boolean {
    if (this.read(path)?.owner !== owner) return false;
    const now = new Date();
    utimesSync(path, now, now);
    return true;
  }

  release(path: string, owner: string): void {
    if (this.read(path)?.owner === owner) rmSync(path, { force: true });
  }

  /**
   * 印を持つ、生きているウィンドウ。無ければundefined。
   * 応答しないウィンドウは、間をあけて2回以上呼ぶと分かる。
   */
  holder(path: string): string | undefined {
    const current = this.read(path);
    return current === undefined || this.isGone(path, current) ? undefined : current.owner;
  }

  /** 印だけが残り、持ち主が居なければ、最後に生きていた時刻。 */
  abandonedAt(path: string): number | undefined {
    const current = this.read(path);
    return current !== undefined && this.isGone(path, current) ? current.mtime : undefined;
  }

  /**
   * 持ち主のプロセスが無ければ、すぐに居なくなったとみなす。
   * プロセスがあるときは、印が古いまま少し待っても変わらないことを確かめる。
   * PCがスリープから戻った直後は、生きている持ち主の印も古く見えるため。
   */
  private isGone(path: string, current: Mark): boolean {
    if (!current.isAlive) return true;
    const seen = this.staleSince.get(path);
    if (current.age <= OWNER_STALE_MS || seen?.mtime !== current.mtime) {
      this.staleSince.delete(path);
      if (current.age > OWNER_STALE_MS) {
        this.staleSince.set(path, { mtime: current.mtime, at: Date.now() });
      }
      return false;
    }
    return Date.now() - seen.at >= OWNER_CONFIRM_MS;
  }

  /** 古い印を退ける。見てから退けるまでに別の持ち主の印へ替わっていたら、元へ戻す。 */
  private setAside(path: string, owner: string): void {
    const aside = `${path}.${randomUUID()}.old`;
    try {
      renameSync(path, aside);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    const moved = readMark(aside);
    if (moved !== undefined && moved.owner !== owner) createOnce(path, JSON.stringify(moved));
    rmSync(aside, { force: true });
  }

  private read(path: string): Mark | undefined {
    const record = readMark(path);
    if (record === undefined) return undefined;
    let mtime: number;
    try {
      mtime = statSync(path).mtimeMs;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    return { owner: record.owner, isAlive: isRunning(record.pid), mtime, age: Date.now() - mtime };
  }
}

function markOf(owner: string, extra: object): string {
  return JSON.stringify({ ...extra, owner, pid: process.pid });
}

/** 中身が壊れた印は、番号の分からない持ち主とみなし、更新が止まったことだけで見分ける。 */
function readMark(path: string): { owner: string; pid?: number } | undefined {
  try {
    return readJson<{ owner: string; pid: number }>(path);
  } catch (error) {
    if (error instanceof SyntaxError) return { owner: '' };
    throw error;
  }
}

function isRunning(pid: number | undefined): boolean {
  if (pid === undefined) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
