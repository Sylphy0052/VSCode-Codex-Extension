/**
 * 会話・計画・決定を、作り直し版の専用フォルダーへ残す。
 *
 * conversations/<会話>/meta.json     今の状態。書き換える
 *                      items.jsonl   会話の中身。同じidは後の行が勝つ
 *                      plans/0001.json, 0001.html   計画の版。書いたら変えない
 *                      decisions/<要求>.json        決定。初めの1つだけが残る
 *                      decisions/<要求>.sending-1   送り始めた印（送り直すたびに番号を足す）
 *                      decisions/<要求>.sent        CLIが受け取った印
 *                      owner.json    会話を動かしているウィンドウ
 */
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Answer, CliId, Item, Mode, SavedStatus, WaitingRequest } from '../shared/model';

const ID = /^[A-Za-z0-9-]{1,64}$/;
/** 動かしているウィンドウは、これより短い間隔で印を更新する。 */
export const OWNER_STALE_MS = 20_000;
/** 印が古いことに気づいてから、引き取るまで待つ時間。生きている持ち主なら、この間に印を更新する。 */
export const OWNER_CONFIRM_MS = 5_000;

interface Owner {
  owner: string;
  isAlive: boolean;
  mtime: number;
  age: number;
}

export interface ConversationMeta {
  id: string;
  cli: CliId;
  cwd: string;
  title: string;
  mode: Mode;
  createdAt: string;
  /** CLIの側の会話の番号。 */
  sessionRef?: string;
  /** 作業の途中か。終わらずに閉じたかを、次に開いたとき見分ける。 */
  running: boolean;
  status: SavedStatus;
  /** 利用者かCLIが最後に動いた時刻。開いただけでは変わらない。 */
  lastActiveAt: string;
  waiting: WaitingRequest[];
  /** 利用者が閉じたか。ウィンドウごと閉じたときや、落ちたときは変わらない。 */
  closed: boolean;
}
export interface StoredPlan {
  version: number;
  itemId: string;
  requestId: string;
  createdAt: string;
  title: string;
  summary: string;
  changed: number;
  markdown: string;
}
export interface Decision {
  answer: Answer;
  decidedAt: string;
}
export type DeliveryMark = 'none' | 'decided' | 'sending' | 'sent';

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}
function isExisting(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'EEXIST';
}

export class ConversationStore {
  private readonly staleSince = new Map<string, { mtime: number; at: number }>();

  constructor(private readonly root: string) {}

  create(meta: ConversationMeta): void {
    mkdirSync(this.path(meta.id, 'plans'), { recursive: true, mode: 0o700 });
    mkdirSync(this.path(meta.id, 'decisions'), { recursive: true, mode: 0o700 });
    this.writeMeta(meta);
  }

  /** 残してある会話。新しく動いた順。 */
  list(): ConversationMeta[] {
    const dir = join(this.root, 'conversations');
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((id) => ID.test(id))
      .flatMap((id) => {
        const meta = this.readMeta(id);
        return meta === undefined ? [] : [meta];
      })
      .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
  }

  /** 会話が無ければundefined。壊れていて読めないときは投げる。 */
  readMeta(id: string): ConversationMeta | undefined {
    // 版2.0.10までの記録には、状態と時刻が無い
    type Later = 'status' | 'lastActiveAt' | 'waiting' | 'closed';
    type Saved = Omit<ConversationMeta, Later> & Partial<Pick<ConversationMeta, Later>>;
    const meta = this.readJson<Saved>(this.path(id, 'meta.json'));
    if (meta === undefined) return undefined;
    return { status: 'idle', lastActiveAt: meta.createdAt, waiting: [], closed: false, ...meta };
  }

  writeMeta(meta: ConversationMeta): void {
    this.replace(this.path(meta.id, 'meta.json'), JSON.stringify(meta));
  }

  appendItem(id: string, item: Item): void {
    // 改行を先に書く。前の行が書きかけで終わっていても、つながって両方が壊れることが無い
    appendFileSync(this.path(id, 'items.jsonl'), `\n${JSON.stringify(item)}`, { mode: 0o600 });
  }

  readItems(id: string): Item[] {
    let text: string;
    try {
      text = readFileSync(this.path(id, 'items.jsonl'), 'utf8');
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const items = new Map<string, Item>();
    for (const line of text.split('\n')) {
      if (line === '') continue;
      try {
        const item = JSON.parse(line) as Item;
        items.set(item.id, item);
      } catch (error) {
        // 書いている途中で落ちた行。その1件だけを失い、残りの会話は開けるようにする
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    return [...items.values()];
  }

  /** 計画の新しい版を書く。版の番号は、今ある最後の次。 */
  savePlan(
    id: string,
    plan: Omit<StoredPlan, 'version'>,
    html: (version: number) => string,
  ): number {
    for (;;) {
      const version = (this.planVersions(id).at(-1) ?? 0) + 1;
      const base = this.path(id, 'plans', String(version).padStart(4, '0'));
      if (!this.createOnce(`${base}.json`, JSON.stringify({ ...plan, version }))) continue;
      this.createOnce(`${base}.html`, html(version));
      return version;
    }
  }

  planVersions(id: string): number[] {
    try {
      return readdirSync(this.path(id, 'plans'))
        .flatMap((name) => /^(\d+)\.json$/.exec(name)?.[1] ?? [])
        .map(Number)
        .sort((a, b) => a - b);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }

  readPlan(id: string, version: number): StoredPlan | undefined {
    return this.readJson<StoredPlan>(this.planPath(id, version, 'json'));
  }

  /** 保存したHTML。書き終える前に落ちて無いときはundefined。 */
  readPlanHtml(id: string, version: number): string | undefined {
    try {
      return readFileSync(this.planPath(id, version, 'html'), 'utf8');
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  /** 決定を残す。先に決まっていれば、それを返して何も変えない。 */
  decide(id: string, itemId: string, decision: Decision): { isFirst: boolean; decision: Decision } {
    const path = this.decisionPath(id, itemId, 'json');
    if (this.createOnce(path, JSON.stringify(decision))) return { isFirst: true, decision };
    const existing = this.readJson<Decision>(path);
    if (existing === undefined) throw new Error(`決定の記録が消えた: ${itemId}`);
    return { isFirst: false, decision: existing };
  }

  readDecision(id: string, itemId: string): Decision | undefined {
    return this.readJson<Decision>(this.decisionPath(id, itemId, 'json'));
  }

  deliveryMark(id: string, itemId: string): DeliveryMark {
    if (existsSync(this.decisionPath(id, itemId, 'sent'))) return 'sent';
    if (existsSync(this.decisionPath(id, itemId, 'sending-1'))) return 'sending';
    return existsSync(this.decisionPath(id, itemId, 'json')) ? 'decided' : 'none';
  }

  /** 送る前に呼ぶ。ほかが同じ回を送り始めていればfalseで、送ってはいけない。 */
  claimSending(id: string, itemId: string, attempt: number): boolean {
    return this.createOnce(this.decisionPath(id, itemId, `sending-${attempt}`), '');
  }

  sendingAttempts(id: string, itemId: string): number {
    let count = 0;
    while (existsSync(this.decisionPath(id, itemId, `sending-${count + 1}`))) count += 1;
    return count;
  }

  markSent(id: string, itemId: string): void {
    this.createOnce(this.decisionPath(id, itemId, 'sent'), '');
  }

  /** 会話を動かすウィンドウになる。ほかの生きているウィンドウが動かしていればfalse。 */
  claimOwner(id: string, owner: string): boolean {
    const path = this.path(id, 'owner.json');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.createOnce(path, JSON.stringify({ owner, pid: process.pid }))) return true;
      const current = this.readOwner(path);
      if (current === undefined) continue;
      if (current.owner === owner) return true;
      if (!this.canTakeOver(path, current)) return false;
      this.setAside(path, current.owner);
    }
    return false;
  }

  /** 動かしている印を新しくする。ほかのウィンドウが引き取っていればfalse。 */
  touchOwner(id: string, owner: string): boolean {
    const path = this.path(id, 'owner.json');
    if (this.readOwner(path)?.owner !== owner) return false;
    const now = new Date();
    utimesSync(path, now, now);
    return true;
  }

  releaseOwner(id: string, owner: string): void {
    const path = this.path(id, 'owner.json');
    if (this.readOwner(path)?.owner === owner) rmSync(path, { force: true });
  }

  /**
   * 持ち主のプロセスが無ければすぐ引き取る。
   * プロセスがあるときは、印が古いまま少し待っても変わらないことを確かめる。
   * PCがスリープから戻った直後は、生きている持ち主の印も古く見えるため。
   */
  private canTakeOver(path: string, current: Owner): boolean {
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
    const moved = this.readJson<{ owner: string }>(aside);
    if (moved !== undefined && moved.owner !== owner) this.createOnce(path, JSON.stringify(moved));
    rmSync(aside, { force: true });
  }

  private readOwner(path: string): Owner | undefined {
    const record = this.readJson<{ owner: string; pid: number }>(path);
    if (record === undefined) return undefined;
    let isAlive = true;
    try {
      process.kill(record.pid, 0);
    } catch (error) {
      isAlive = (error as NodeJS.ErrnoException).code === 'EPERM';
    }
    let mtime: number;
    try {
      mtime = statSync(path).mtimeMs;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    return { owner: record.owner, isAlive, mtime, age: Date.now() - mtime };
  }

  private path(id: string, ...parts: string[]): string {
    if (!ID.test(id)) throw new Error(`会話の番号の形が違う: ${id}`);
    return join(this.root, 'conversations', id, ...parts);
  }

  private planPath(id: string, version: number, type: 'json' | 'html'): string {
    return this.path(id, 'plans', `${String(version).padStart(4, '0')}.${type}`);
  }

  private decisionPath(id: string, itemId: string, suffix: string): string {
    if (!ID.test(itemId)) throw new Error(`要求の番号の形が違う: ${itemId}`);
    return this.path(id, 'decisions', `${itemId}.${suffix}`);
  }

  private readJson<T>(path: string): T | undefined {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as T;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  private replace(path: string, text: string): void {
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, path);
  }

  /** 無いときだけ、中身がそろった形で作る。すでにあればfalse。 */
  private createOnce(path: string, text: string): boolean {
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, text, { mode: 0o600 });
    try {
      linkSync(temporary, path);
      return true;
    } catch (error) {
      if (isExisting(error)) return false;
      throw error;
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
