import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { modelNameKey } from './ollamaRegistry';

/**
 * モデルの取得の記録（Issue #2434）。
 *
 * 取得は1つのウィンドウが行い、記録を全ウィンドウで共有する。ほかのウィンドウは進み具合を見せるだけで、
 * 同じ取得を始めない。中断した取得の記録は残し、続きから始められるようにする。
 */
export interface PullRecord {
  /** 同じ保存先で同じ値になる。保存先が分からなければ接続先で分ける。 */
  storageKey: string;
  modelId: string;
  /** 取得の前に確かめた版。 */
  digest: string;
  totalBytes: number;
  completedBytes: number;
  status: 'active' | 'interrupted';
  /** 導入済みの別の版を置き換える取得か。終わるときに、以前の版のファイルが消える。 */
  isReplacement: boolean;
  /** 取得ごとの値。 */
  token: string;
  updatedAt: number;
}

/** 取得中の記録を更新する間隔。 */
export const PULL_HEARTBEAT_MS = 2_000;
/** 更新がこれより長く途絶えた取得は、行っていたウィンドウが終わったとみなす。 */
export const PULL_STALE_MS = 20_000;

const RECORD_FILE = /^[a-f0-9]{64}\.json$/u;

export const isActivePull = (record: PullRecord, now: number): boolean =>
  record.status === 'active' && now - record.updatedAt < PULL_STALE_MS;

const hash = (...parts: string[]): string =>
  createHash('sha256').update(parts.join('\n')).digest('hex');

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

/** 壊れた記録は`undefined`。取得中のウィンドウは、次の更新で気付いて取得を止める。 */
function parseRecord(text: string): PullRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const r = value as Record<string, unknown>;
  return typeof r['storageKey'] === 'string' &&
    typeof r['modelId'] === 'string' &&
    typeof r['digest'] === 'string' &&
    typeof r['totalBytes'] === 'number' &&
    typeof r['completedBytes'] === 'number' &&
    (r['status'] === 'active' || r['status'] === 'interrupted') &&
    typeof r['isReplacement'] === 'boolean' &&
    typeof r['token'] === 'string' &&
    typeof r['updatedAt'] === 'number'
    ? {
        storageKey: r['storageKey'],
        modelId: r['modelId'],
        digest: r['digest'],
        totalBytes: r['totalBytes'],
        completedBytes: r['completedBytes'],
        status: r['status'],
        isReplacement: r['isReplacement'],
        token: r['token'],
        updatedAt: r['updatedAt'],
      }
    : undefined;
}

export class PullRecordStore {
  constructor(private readonly dir: string) {}

  async prepare(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
  }

  /**
   * 取得の開始と削除を、全ウィンドウで1つずつにする。保存先の分からない接続先は、ほかの接続先と
   * 保存先を共有しうるため、保存先ごとには分けない。
   */
  lockPath(): string {
    return join(this.dir, 'models.lock');
  }

  /** 全部の保存先の記録。読めなければ例外を投げ、取得が無いものとして扱わせない。 */
  async list(): Promise<PullRecord[]> {
    const names = await readdir(this.dir).catch((error: unknown): string[] => {
      if (isMissing(error)) {
        return [];
      }
      throw error;
    });
    const records = await Promise.all(
      names.filter((name) => RECORD_FILE.test(name)).map((name) => this.readFile(name)),
    );
    return records.filter((record) => record !== undefined);
  }

  async write(record: PullRecord): Promise<void> {
    const path = this.path(record.storageKey, record.modelId);
    const tmp = `${path}.tmp-${randomUUID()}`;
    try {
      await writeFile(tmp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, path);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }

  /**
   * 自分の取得の記録だけを更新する。途絶えたとみなされて別の取得が始まったか、記録が消えたか壊れて
   * いれば、書かずに`false`を返す。
   *
   * 読んでから書くまでの間に別の取得が始まると、その記録を上書きしうる。上書きされた側は次の更新で
   * `false`を受け取って止まるので、続く取得は1つになる。
   */
  async update(record: PullRecord): Promise<boolean> {
    const current = await this.read(record.storageKey, record.modelId);
    if (current?.token !== record.token) {
      return false;
    }
    await this.write(record);
    return true;
  }

  async remove(record: Pick<PullRecord, 'storageKey' | 'modelId' | 'token'>): Promise<void> {
    const current = await this.read(record.storageKey, record.modelId);
    if (current?.token === record.token) {
      await rm(this.path(record.storageKey, record.modelId), { force: true });
    }
  }

  private read(storageKey: string, modelId: string): Promise<PullRecord | undefined> {
    return this.readFile(this.fileName(storageKey, modelId));
  }

  private async readFile(name: string): Promise<PullRecord | undefined> {
    const text = await readFile(join(this.dir, name), 'utf8').catch((error: unknown) => {
      if (isMissing(error)) {
        return undefined;
      }
      throw error;
    });
    return text === undefined ? undefined : parseRecord(text);
  }

  private fileName(storageKey: string, modelId: string): string {
    return `${hash(storageKey, modelNameKey(modelId))}.json`;
  }

  private path(storageKey: string, modelId: string): string {
    return join(this.dir, this.fileName(storageKey, modelId));
  }
}
