import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseStartTime } from '../orchestrator/optimizeProcessRecord';
import { groupListensOn, hasLiveGroup, isZombieStat } from '../process/portOwner';
import { normalizeLoopbackUrl } from './endpoint';

/**
 * 拡張機能が起動した推論サーバーの記録（Issue #2435）。
 *
 * サーバーはウィンドウより長く生きるため、拡張機能の保存領域へ接続先ごとに1ファイルで残し、
 * 全ウィンドウで共有する。PIDの使い回しと、保存領域を共有する別のマシンの記録を取り違えないよう、
 * プロセスの開始時刻とOSの起動IDも照合する。
 */
export interface ServerRecord {
  baseUrl: string;
  /** 切り離して起動したので、プロセスグループIDと同じ。 */
  pid: number;
  startTime: string;
  bootId: string;
  /** 起動ごとの値。画面が見ていたサーバーと、今のサーバーが同じかを見分ける。 */
  generation: string;
  startedAt: number;
}

export interface ServerAddress {
  /** 同じサーバーを指すURLで同じ値になる。記録のファイル名にも使う。 */
  key: string;
  /** `OLLAMA_HOST`へ渡す`host:port`。 */
  host: string;
  port: number;
}

const HTTP_PORT = 80;

/** `localhost`は`127.0.0.1`と同じサーバーとして扱う。 */
export function serverAddress(baseUrl: string): ServerAddress {
  const url = new URL(baseUrl);
  // URLは既定のポートを省くため、補う
  const port = url.port === '' ? HTTP_PORT : Number(url.port);
  const isIpv6 = url.hostname === '[::1]';
  return {
    key: `${isIpv6 ? 'ipv6' : 'ipv4'}-${port}`,
    host: `${isIpv6 ? '[::1]' : '127.0.0.1'}:${port}`,
    port,
  };
}

export interface ServerProcessPorts {
  readStat(pid: number): Promise<string | undefined>;
  readBootId(): Promise<string | undefined>;
  /** プロセスグループが、そのポートで待ち受けているか。確かめられなければ`undefined`。 */
  listensOn(pgid: number, port: number): Promise<boolean | undefined>;
  /** プロセスグループに、動いているプロセスが残っているか。 */
  hasLiveGroup(pgid: number): Promise<boolean>;
  /** 既に終了していれば何もしない。 */
  signalGroup(pgid: number, signal: NodeJS.Signals): void;
}

const readOptional = (path: string): Promise<string | undefined> =>
  readFile(path, 'utf8').catch(() => undefined);

export const nodeServerProcessPorts: ServerProcessPorts = {
  readStat: (pid) => readOptional(`/proc/${pid}/stat`),
  readBootId: async () => (await readOptional('/proc/sys/kernel/random/boot_id'))?.trim(),
  listensOn: (pgid, port) => groupListensOn(pgid, port),
  hasLiveGroup,
  signalGroup: (pgid, signal) => {
    try {
      process.kill(-pgid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        throw error;
      }
    }
  },
};

/** プロセスを特定する値。終了しているか、確かめられなければ`undefined`。 */
export async function identifyProcess(
  pid: number,
  ports: ServerProcessPorts,
): Promise<Pick<ServerRecord, 'pid' | 'startTime' | 'bootId'> | undefined> {
  const [stat, bootId] = await Promise.all([ports.readStat(pid), ports.readBootId()]);
  if (stat === undefined || isZombieStat(stat) || bootId === undefined || bootId === '') {
    return undefined;
  }
  const startTime = parseStartTime(stat);
  return startTime === undefined ? undefined : { pid, startTime, bootId };
}

/**
 * 記録したサーバーが、今も動いているか。起動用のスクリプトが先に終わり、サーバー本体が残っている
 * 場合も含む。グループが残っている間、OSは同じ番号を別のプロセスへ割り当てない。
 */
export async function isRecordedProcessAlive(
  record: ServerRecord,
  ports: ServerProcessPorts,
): Promise<boolean> {
  const [stat, bootId] = await Promise.all([ports.readStat(record.pid), ports.readBootId()]);
  if (bootId !== record.bootId) {
    return false;
  }
  return stat === undefined || isZombieStat(stat)
    ? ports.hasLiveGroup(record.pid)
    : parseStartTime(stat) === record.startTime;
}

function parseRecord(text: string): ServerRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { baseUrl, pid, startTime, bootId, generation, startedAt } = value as Record<
    string,
    unknown
  >;
  const url = typeof baseUrl === 'string' ? normalizeLoopbackUrl(baseUrl) : undefined;
  return url !== undefined &&
    typeof pid === 'number' &&
    Number.isSafeInteger(pid) &&
    // 1と0は、シグナルの宛先が全プロセスや自分のグループになる
    pid > 1 &&
    typeof startTime === 'string' &&
    typeof bootId === 'string' &&
    typeof generation === 'string' &&
    typeof startedAt === 'number'
    ? { baseUrl: url, pid, startTime, bootId, generation, startedAt }
    : undefined;
}

const RECORD_FILE = /^ipv[46]-\d+\.json$/u;

/** 記録の読み書き。書込みと削除は、呼び出し側が{@link lockPath}のロックを取って行う。 */
export class ServerRecordStore {
  constructor(private readonly dir: string) {}

  lockPath(key: string): string {
    return join(this.dir, `${key}.lock`);
  }

  logPath(key: string): string {
    return join(this.dir, `${key}.log`);
  }

  async prepare(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
  }

  async read(key: string): Promise<ServerRecord | undefined> {
    const text = await readOptional(this.recordPath(key));
    const record = text === undefined ? undefined : parseRecord(text);
    // 別の接続先の記録が紛れ込んでも、そのサーバーのものとして扱わない
    return record !== undefined && serverAddress(record.baseUrl).key === key ? record : undefined;
  }

  async write(key: string, record: ServerRecord): Promise<void> {
    const path = this.recordPath(key);
    const tmp = `${path}.tmp-${record.generation}`;
    try {
      await writeFile(tmp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, path);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }

  /** `generation`の記録だけを消す。その間に起動し直されたサーバーの記録は残す。 */
  async remove(key: string, generation: string): Promise<void> {
    if ((await this.read(key))?.generation === generation) {
      await rm(this.recordPath(key), { force: true });
    }
  }

  async list(): Promise<ServerRecord[]> {
    const names = await readdir(this.dir).catch((): string[] => []);
    const records = await Promise.all(
      names
        .filter((name) => RECORD_FILE.test(name))
        .map((name) => this.read(name.slice(0, -'.json'.length))),
    );
    return records.filter((record) => record !== undefined);
  }

  private recordPath(key: string): string {
    return join(this.dir, `${key}.json`);
  }
}
