import { readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  link,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/**
 * `globalState`の代わりに`globalStorageUri`配下のファイルへ持つ、キー付きの小さな状態（Issue #2006）。
 *
 * `globalState`は拡張機能1つ分を1つのJSONとして保存し、どのキーを更新しても全体を書き出して
 * 全ウィンドウへ配信する。セッション数に比例して増える値（セッション名・モデル設定）は
 * ここへ逃がす。
 *
 * - 読むのはメモリ上のスナップショット。他ウィンドウの書込みは、前回確認から
 *   `RELOAD_CHECK_INTERVAL_MS`以上経った`get`で、ファイルのmtimeを見て取り込む
 * - 書くときはlockfileで他ウィンドウと排他し、ディスク上の最新を読み直して自分の変更だけを
 *   重ね、tmp経由で置き換える（他ウィンドウの変更を巻き戻さない）
 * - 読めないファイル・自分より新しい版のファイルには書かない（全件を消さないため）。
 *   壊れたJSONは`.corrupt-<時刻>`へ退避してから作り直す
 * - 件数が`maxEntries`を超えたら、最後に使った時刻（`at`）が古いものから捨てる。`at`は書込みのほか、
 *   最後の更新から`TOUCH_AFTER_MS`以上経った値を読んだときにも進める（書込みは
 *   `TOUCH_FLUSH_DELAY_MS`ごとにまとめる）。使っている値を、書いていないだけで捨てないため
 */
const SCHEMA_VERSION = 1;
const RELOAD_CHECK_INTERVAL_MS = 1_000;
/**
 * lockを待つ上限と間隔。書込み1回は数msなので、待ち切れないのはlockが残ったときだけ。
 * 上限は`LOCK_STALE_MS`より長くし、落ちたウィンドウの残骸を回収できるまで待つ。
 */
const LOCK_WAIT_MS = 15_000;
const LOCK_RETRY_MS = 20;
/** この時間より古いlockfileは、書込み中に落ちたウィンドウの残骸とみなして消す。 */
const LOCK_STALE_MS = 10_000;
/** 読んだ値の時刻を進めるのは、最後に書いてからこれ以上経ったものだけ（1件あたり1日1回まで）。 */
const TOUCH_AFTER_MS = 24 * 60 * 60 * 1_000;
/** 読んだ値の時刻の更新は、この間隔でまとめて書く。 */
const TOUCH_FLUSH_DELAY_MS = 60_000;

interface StoredEntry<T> {
  v: T;
  /** 最後に使った時刻（epoch ms）。書込みと、1日以上ぶりの読込みで進む。旧globalStateから移したものは0。 */
  at: number;
}

interface PersistedFile<T> {
  version: number;
  entries: Record<string, StoredEntry<T>>;
  /** 旧globalStateからの移行を済ませたか。済んでいれば、他ウィンドウに残る旧キーを取り込み直さない。 */
  migrated?: boolean;
}

/** 書込み時にディスクから読み直した内容。`mutate`はこれを書き換える。 */
interface DiskState<T> {
  entries: Map<string, StoredEntry<T>>;
  migrated: boolean;
}

type ParseValue<T> = (value: unknown) => T | undefined;

type ParsedFile<T> = ({ kind: 'ok' } & DiskState<T>) | { kind: 'corrupt' } | { kind: 'newer' };

function parseFile<T>(raw: string, parseValue: ParseValue<T>): ParsedFile<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'corrupt' };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { kind: 'corrupt' };
  }
  const file = parsed as Partial<PersistedFile<unknown>>;
  if (typeof file.version === 'number' && file.version > SCHEMA_VERSION) {
    return { kind: 'newer' };
  }
  if (
    file.version !== SCHEMA_VERSION ||
    typeof file.entries !== 'object' ||
    file.entries === null
  ) {
    return { kind: 'corrupt' };
  }
  const entries = new Map<string, StoredEntry<T>>();
  for (const [key, entry] of Object.entries(file.entries)) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const record = entry as unknown as Record<string, unknown>;
    const value = parseValue(record['v']);
    const at = record['at'];
    if (value !== undefined) {
      entries.set(key, { v: value, at: typeof at === 'number' && Number.isFinite(at) ? at : 0 });
    }
  }
  return { kind: 'ok', entries, migrated: file.migrated === true };
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function trimOldest<T>(entries: Map<string, StoredEntry<T>>, maxEntries: number): void {
  const excess = entries.size - maxEntries;
  if (excess <= 0) {
    return;
  }
  // 同時刻は挿入順を保つ（安定ソート）。先頭から捨てる
  const oldest = [...entries.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, excess);
  for (const [key] of oldest) {
    entries.delete(key);
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** lockの持ち主のプロセスが既に無いか。同じマシンのウィンドウ同士なのでpidで確かめられる。 */
function isDeadOwner(token: string): boolean {
  const pid = Number.parseInt(token.split('-')[0] ?? '', 10);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === 'ESRCH';
  }
}

/**
 * 残骸のlockを回収する。
 *
 * 消す前にrenameで自分だけの名前へ退避する（renameは原子的なので、同時に回収しに来た
 * 相手とは片方しか成功しない）。退避した中身が残骸のトークンでなければ、確かめた後に
 * 他者が取り直した有効なlockを退避したことになるので、`link`で元へ戻す（`link`は
 * 既にあれば失敗するので、さらに別の者が取ったlockを上書きしない）。
 */
async function reclaimLock(lockPath: string, staleToken: string): Promise<void> {
  const aside = `${lockPath}.reclaim-${process.pid}-${randomUUID()}`;
  try {
    await rename(lockPath, aside);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return; // 相手が先に回収した
    }
    throw error;
  }
  try {
    if ((await readFile(aside, 'utf8')) !== staleToken) {
      try {
        await link(aside, lockPath);
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') {
          throw error;
        }
      }
    }
  } finally {
    await rm(aside, { force: true });
  }
}

/** 他者がlockを持ったまま、待つ上限を過ぎた。 */
export class LockTimeoutError extends Error {
  constructor(lockPath: string) {
    super(`lockを取れなかった: ${lockPath}`);
    this.name = 'LockTimeoutError';
  }
}

/**
 * 他ウィンドウ（別プロセス）と排他するlockfile。`wx`で作れた側だけが書く。
 *
 * lockには所有者のトークン（pid付き）を書き、外すときは自分のトークンのときだけ消す
 * （書込みが`LOCK_STALE_MS`を超えて止まり、他者に回収・取り直された後で、相手のlockを
 * 消さない）。持ち主のプロセスが無いか、`LOCK_STALE_MS`より古いlockは残骸として回収する。
 *
 * 残る競合: 回収で退避したのが他者の有効なlockで、`link`で戻す前にさらに別の者が
 * lockを取った場合だけ、2者が同時に書きうる。lockを持ったままウィンドウが落ち、
 * かつ3つ以上のウィンドウが同時に回収しに来たときに限られる。OSのファイルlockを
 * 使わない限り、これ以上は詰められない。
 */
export async function withFileLock<R>(
  lockPath: string,
  body: () => Promise<R>,
  options: { keepLiveOwner?: boolean } = {},
): Promise<R> {
  const token = `${process.pid}-${randomUUID()}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(token, 'utf8');
      } catch (error) {
        // 空のlockを残すと、全ウィンドウが残骸とみなすまで書けなくなる
        await handle.close();
        await rm(lockPath, { force: true });
        throw error;
      }
      await handle.close();
      break;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        throw error;
      }
    }
    let staleToken: string | undefined;
    try {
      const seen = await stat(lockPath);
      const owner = await readFile(lockPath, 'utf8');
      // 図を含む報告の生成中は経過時間だけで他の窓のロックを回収しない。
      // トークンを書き込む前に落ちた場合は従来どおり経過時間で回収する。
      const expires = !options.keepLiveOwner || !/^\d+-[a-f0-9-]{36}$/u.test(owner);
      if ((expires && Date.now() - seen.mtimeMs > LOCK_STALE_MS) || isDeadOwner(owner)) {
        staleToken = owner;
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        throw error;
      }
      continue; // 確かめる間に相手が外した。すぐ取り直す
    }
    if (staleToken !== undefined) {
      await reclaimLock(lockPath, staleToken);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new LockTimeoutError(lockPath);
    }
    await delay(LOCK_RETRY_MS);
  }
  try {
    return await body();
  } finally {
    try {
      if ((await readFile(lockPath, 'utf8')) === token) {
        await rm(lockPath, { force: true });
      }
    } catch {
      // 既に回収されていれば何もしない
    }
  }
}

/** 落ちたウィンドウが残したtmpと、古い退避ファイルを片付ける。最新の退避1つは調査用に残す。 */
async function removeLeftovers(filePath: string): Promise<void> {
  const dir = dirname(filePath);
  const base = basename(filePath);
  const names = await readdir(dir);
  const corrupt = names.filter((name) => name.startsWith(`${base}.corrupt-`)).sort();
  for (const name of corrupt.slice(0, -1)) {
    await rm(join(dir, name), { force: true });
  }
  for (const name of names.filter((n) => n.startsWith(`${base}.tmp-`))) {
    const path = join(dir, name);
    try {
      if (Date.now() - (await stat(path)).mtimeMs > LOCK_STALE_MS) {
        await rm(path, { force: true });
      }
    } catch {
      // 一覧を取った後に他ウィンドウがrenameした。次のファイルへ進む
    }
  }
}

let tmpCounter = 0;

export class KeyedStateFile<T> {
  private entries = new Map<string, StoredEntry<T>>();
  /**
   * まだファイルへ書き終えていない自分の変更。`entry`が`null`なら削除。再読込で巻き戻さないために
   * 重ねる。`base`は最後に保存できた値で、書込みに失敗したときはここへ戻す。
   */
  private readonly pending = new Map<
    string,
    { entry: StoredEntry<T> | null; base: StoredEntry<T> | undefined }
  >();
  private leftoversRemoved = false;
  /** ファイルに移行済みの印があるか（スナップショット時点）。 */
  private migrated = false;
  /** 時刻を進めたが、まだ書いていないキー。 */
  private readonly touched = new Set<string>();
  private touchTimer: ReturnType<typeof setTimeout> | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private mtimeMs = -1;
  private checkedAt = 0;
  private hasUnreadableFile = false;

  constructor(
    private readonly filePath: string | undefined,
    private readonly parseValue: ParseValue<T>,
    private readonly maxEntries: number,
  ) {
    this.reload();
  }

  get(key: string): T | undefined {
    this.refreshIfChanged();
    const entry = this.entries.get(key);
    if (entry !== undefined) {
      this.touch(key, entry);
    }
    return entry?.v;
  }

  /**
   * ファイルはあるのに内容を取り込めていないか（壊れている・新しい版・読取り失敗）。
   * このとき`get`の`undefined`は「保存していない」を意味しない。ファイルが無い場合は`false`。
   */
  isUnreadable(): boolean {
    this.refreshIfChanged();
    return this.hasUnreadableFile;
  }

  /** 旧globalStateからの移行が（どのウィンドウでも）済んでいるか。 */
  isMigrated(): boolean {
    this.refreshIfChanged();
    return this.migrated;
  }

  has(key: string): boolean {
    this.refreshIfChanged();
    return this.entries.has(key);
  }

  async set(key: string, value: T): Promise<void> {
    const stored: StoredEntry<T> = { v: value, at: Date.now() };
    const marker = { entry: stored, base: this.baseOf(key) };
    this.pending.set(key, marker);
    this.entries.set(key, stored);
    await this.runPending(key, marker, (disk) => {
      disk.entries.set(key, stored);
    });
  }

  async delete(key: string): Promise<void> {
    const marker = { entry: null, base: this.baseOf(key) };
    this.pending.set(key, marker);
    this.entries.delete(key);
    await this.runPending(key, marker, (disk) => {
      disk.entries.delete(key);
    });
  }

  /**
   * ファイルに無いキーだけ足し、移行済みの印を付ける（旧globalStateからの移行用）。
   *
   * ファイルに移行済みの印があれば何もしない（他ウィンドウに同期前の旧キーが残っていても、
   * 消されたセッションを復活させない）。`collect`はlockを取ってから呼ぶ。この書込みでは
   * 上限で切らない（移行で旧データを失わない）。上限を超えた分は、以後の書込みで
   * 使っていないものから捨てる。
   */
  async importMissing(collect: () => Iterable<readonly [string, T]>): Promise<void> {
    await this.enqueue((disk) => {
      if (disk.migrated) {
        return;
      }
      for (const [key, value] of collect()) {
        if (!disk.entries.has(key)) {
          disk.entries.set(key, { v: value, at: 0 });
        }
      }
      disk.migrated = true;
    }, false);
  }

  private touch(key: string, entry: StoredEntry<T>): void {
    const now = Date.now();
    if (this.filePath === undefined || now - entry.at < TOUCH_AFTER_MS) {
      return;
    }
    this.entries.set(key, { v: entry.v, at: now });
    this.touched.add(key);
    if (this.touchTimer === undefined) {
      this.touchTimer = setTimeout(() => {
        this.touchTimer = undefined;
        void this.flushTouches().catch(() => undefined);
      }, TOUCH_FLUSH_DELAY_MS);
      // 時刻の更新待ちだけで拡張ホストの終了を止めない
      this.touchTimer.unref?.();
    }
  }

  /** 時刻の更新だけを書く。中身は`enqueue`が書込みのたびに載せる`applyTouches`。 */
  private flushTouches(): Promise<void> {
    return this.touched.size === 0 ? Promise.resolve() : this.enqueue(() => undefined);
  }

  /**
   * まだ書いていない時刻の更新をディスクの内容へ重ねる。どの書込みでも上限で切る前に呼ぶ
   * （読んだだけの値を、時刻を書き戻す前の別の書込みで捨てないため）。
   */
  private applyTouches(disk: DiskState<T>): void {
    const now = Date.now();
    for (const key of this.touched) {
      const entry = disk.entries.get(key);
      if (entry !== undefined && entry.at < now) {
        disk.entries.set(key, { v: entry.v, at: now });
      }
    }
    this.touched.clear();
  }

  /** 最後に保存できた値。未保存の変更が積まれていれば、その一番前の時点の値。 */
  private baseOf(key: string): StoredEntry<T> | undefined {
    const queued = this.pending.get(key);
    return queued === undefined ? this.entries.get(key) : queued.base;
  }

  private async runPending(
    key: string,
    marker: { entry: StoredEntry<T> | null; base: StoredEntry<T> | undefined },
    mutate: (disk: DiskState<T>) => void,
  ): Promise<void> {
    try {
      await this.enqueue(mutate);
    } catch (error) {
      // 失敗した変更を保存済みのように見せない。後から同じキーへ別の変更が
      // 積まれていなければ、最後に保存できた値へ戻してからディスクの内容を取り込む
      if (this.pending.get(key) === marker) {
        this.pending.delete(key);
        if (marker.base === undefined) {
          this.entries.delete(key);
        } else {
          this.entries.set(key, marker.base);
        }
      }
      this.reload();
      throw error;
    }
    if (this.pending.get(key) === marker) {
      this.pending.delete(key);
    }
  }

  private reload(): void {
    this.checkedAt = Date.now();
    if (this.filePath !== undefined) {
      try {
        // 読めた・読めないに関わらずmtimeを覚え、壊れたファイルを毎秒読み直さない
        this.mtimeMs = statSync(this.filePath).mtimeMs;
        const parsed = parseFile(readFileSync(this.filePath, 'utf8'), this.parseValue);
        this.hasUnreadableFile = parsed.kind !== 'ok';
        if (parsed.kind === 'ok') {
          this.entries = parsed.entries;
          this.migrated = parsed.migrated;
        }
      } catch (error) {
        if (errorCode(error) === 'ENOENT') {
          this.entries = new Map();
          this.migrated = false;
          this.mtimeMs = -1;
          this.hasUnreadableFile = false;
        } else {
          // 一時的な読取り失敗では、手元のスナップショットを捨てない。mtimeが同じでも次の確認で読み直す
          this.mtimeMs = Number.NaN;
          this.hasUnreadableFile = true;
        }
      }
    }
    this.applyPending(this.entries);
  }

  private refreshIfChanged(): void {
    if (this.filePath === undefined) {
      return;
    }
    const now = Date.now();
    if (now - this.checkedAt < RELOAD_CHECK_INTERVAL_MS) {
      return;
    }
    this.checkedAt = now;
    let mtimeMs = -1;
    try {
      mtimeMs = statSync(this.filePath).mtimeMs;
    } catch {
      // 無いファイルは-1のまま
    }
    if (mtimeMs !== this.mtimeMs) {
      this.reload();
    }
  }

  private applyPending(target: Map<string, StoredEntry<T>>): void {
    for (const [key, { entry }] of this.pending) {
      if (entry === null) {
        target.delete(key);
      } else {
        target.set(key, entry);
      }
    }
  }

  /** ディスクの最新を読む。無ければ空。読めない・版が新しいときは書かせないよう投げる。 */
  private async readDisk(filePath: string): Promise<DiskState<T>> {
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return { entries: new Map(), migrated: false };
      }
      throw error;
    }
    const parsed = parseFile(raw, this.parseValue);
    if (parsed.kind === 'newer') {
      throw new Error(`新しい版の拡張機能が書いたファイルなので書かない: ${filePath}`);
    }
    if (parsed.kind === 'corrupt') {
      await rename(filePath, `${filePath}.corrupt-${Date.now()}`);
      return { entries: new Map(), migrated: false };
    }
    return { entries: parsed.entries, migrated: parsed.migrated };
  }

  private enqueue(mutate: (disk: DiskState<T>) => void, trim = true): Promise<void> {
    const filePath = this.filePath;
    if (filePath === undefined) {
      return Promise.resolve();
    }
    const run = this.writeChain
      // 1回の保存失敗で、その後の変更まで永久に止めない
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(filePath), { recursive: true });
        await withFileLock(`${filePath}.lock`, async () => {
          if (!this.leftoversRemoved) {
            this.leftoversRemoved = true;
            await removeLeftovers(filePath).catch(() => undefined);
          }
          const disk = await this.readDisk(filePath);
          mutate(disk);
          this.applyTouches(disk);
          if (trim) {
            trimOldest(disk.entries, this.maxEntries);
          }
          const payload: PersistedFile<T> = {
            version: SCHEMA_VERSION,
            entries: Object.fromEntries(disk.entries),
            ...(disk.migrated ? { migrated: true } : {}),
          };
          tmpCounter += 1;
          const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${tmpCounter}`;
          try {
            await writeFile(tmp, JSON.stringify(payload), { encoding: 'utf8', flag: 'wx' });
            await rename(tmp, filePath);
          } catch (error) {
            await rm(tmp, { force: true });
            throw error;
          }
          // lockを持っている間に取るので、他ウィンドウの書込みとmtimeを取り違えない
          this.mtimeMs = (await stat(filePath)).mtimeMs;
          this.entries = disk.entries;
          this.migrated = disk.migrated;
        });
        this.applyPending(this.entries);
        this.checkedAt = Date.now();
      });
    this.writeChain = run;
    return run;
  }
}
