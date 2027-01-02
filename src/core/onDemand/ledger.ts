/** MCPサーバーのツールの一覧の控え。本体を起動せずに、CLIへ一覧を答えるのに使う。 */
import { mkdirSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, type Raw } from '../adapters/raw';
import { readJson, replace } from '../files';
import { keyOf, type OnDemandServer } from './servers';

/** 本体が答えた一覧。ツールの定義は、知らない欄も含めてそのまま持つ。 */
export interface Listing {
  tools: readonly Raw[];
  instructions?: string;
}

export const isTools = (value: unknown): value is Raw[] =>
  Array.isArray(value) && value.every((each) => isRecord(each) && typeof each['name'] === 'string');

/** 控えのファイルの名前（keyOf）。 */
const SAVED = /^[0-9a-f]{64}\.json$/;
/** これより長く使っていない控えは消す。作業場所ごとに増え、worktreeのように無くなる場所もある。 */
const UNUSED_MS = 30 * 24 * 60 * 60_000;

export class Ledger {
  constructor(private readonly folder: string) {}

  /**
   * 無いか、壊れていればundefined。取り直せば元に戻る。
   * 道具が0個の物も、無いとみなす。起動したばかりで道具がそろっていなかっただけでも、ずっと使えなくなるため。
   */
  read(server: OnDemandServer, cwd: string): Listing | undefined {
    const path = this.path(server, cwd);
    let saved: unknown;
    try {
      saved = readJson(path);
    } catch {
      return undefined;
    }
    if (!isRecord(saved) || !isTools(saved['tools']) || saved['tools'].length === 0) {
      return undefined;
    }
    touch(path);
    const { tools, instructions } = saved;
    return { tools, ...(typeof instructions === 'string' ? { instructions } : {}) };
  }

  /** 残す。道具が0個なら、前の控えも消す。無くなった道具を見せ続けるため。ついでに、使っていない控えを消す。 */
  write(server: OnDemandServer, cwd: string, listing: Listing): void {
    const path = this.path(server, cwd);
    if (listing.tools.length === 0) {
      rmSync(path, { force: true });
      return;
    }
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    replace(path, JSON.stringify({ ...listing, takenAt: new Date().toISOString() }));
    this.sweep();
  }

  private sweep(): void {
    const before = Date.now() - UNUSED_MS;
    for (const name of readdirSync(this.folder).filter((each) => SAVED.test(each))) {
      const path = join(this.folder, name);
      const used = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
      if (used !== undefined && used < before) rmSync(path, { force: true });
    }
  }

  private path(server: OnDemandServer, cwd: string): string {
    return join(this.folder, `${keyOf(server, cwd)}.json`);
  }
}

/** 使った時刻を、ファイルの時刻に残す。 */
function touch(path: string): void {
  const now = new Date();
  try {
    utimesSync(path, now, now);
  } catch {
    // 残せなければ、早めに消えるだけ。次に取り直せる
  }
}
