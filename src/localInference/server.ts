import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { LocateResult } from '../codex/cliLocator';
import { withFileLock } from '../util/keyedStateFile';
import type { SessionActivityState } from '../view/sessionActivity';
import { OllamaRuntime } from './ollama';
import {
  identifyProcess,
  isRecordedProcessAlive,
  nodeServerProcessPorts,
  serverAddress,
  ServerRecordStore,
  type ServerAddress,
  type ServerProcessPorts,
  type ServerRecord,
} from './serverRecord';

/** 応答を待つ上限。過ぎても止めず、「応答待ち」として見せる。 */
const READY_TIMEOUT_MS = 30_000;
/** `SIGTERM`の後に終了を待つ上限。過ぎても強制終了はしない。 */
const STOP_TIMEOUT_MS = 10_000;
const CHECK_INTERVAL_MS = 250;
const PROBE_TIMEOUT_MS = 2_000;
const MAX_ERROR_CHARS = 300;

/** サーバーを使っている会話。全ウィンドウの、開いている会話から求める。 */
export interface ServerUser {
  windowId: string;
  provider: string;
  threadId: string;
  title: string;
  activity: SessionActivityState;
}

/** 開いている会話と、その接続先。ローカルの会話でなければ`baseUrl`は無い。 */
export interface ServerSession extends ServerUser {
  baseUrl: string | undefined;
  /** ローカルの会話だが、接続先を特定できない。 */
  isEndpointUnknown?: boolean;
  /** 会話が使うモデル。会話ごとの推論先の記録が無ければ、分からない。 */
  modelId?: string;
}

/**
 * - `starting` / `unresponsive` — 拡張機能が起動したプロセスは動いているが、応答が無い。
 *   起動からの時間で分ける
 */
export type ServerState = 'running' | 'starting' | 'unresponsive' | 'stopped';

export interface ServerView {
  state: ServerState;
  /** 停止中は無い。 */
  owner?: 'extension' | 'external';
  /** 拡張機能が起動したサーバーの世代。停止の要求に付けて返す。 */
  generation?: string;
  users: ServerUser[];
  /** この環境で起動と停止ができない理由。 */
  unsupported?: string;
}

export type ServerActionResult = { ok: true; message: string } | { ok: false; message: string };

export interface SpawnedServer {
  pid: number;
}

export interface SpawnServerOptions {
  executable: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  logPath: string;
}

export interface InferenceServersDeps {
  /** 記録・ロック・ログの置き場所。全ウィンドウで共有する。 */
  dir: string;
  locate: () => LocateResult;
  /** 文脈の上限（トークン）。無ければOllamaの既定に任せる。 */
  contextLength: () => number | undefined;
  sessions: () => readonly ServerSession[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  ports?: ServerProcessPorts;
  probe?: (baseUrl: string) => Promise<boolean>;
  spawnServer?: (options: SpawnServerOptions) => Promise<SpawnedServer>;
  delay?: (ms: number) => Promise<void>;
  now?: () => number;
}

const fail = (message: string): ServerActionResult => ({ ok: false, message });

async function probeServer(baseUrl: string): Promise<boolean> {
  const runtime = new OllamaRuntime({ baseUrl }, undefined, PROBE_TIMEOUT_MS);
  return (await runtime.status()).status === 'ok';
}

/**
 * ウィンドウから切り離して起動する。ウィンドウを閉じても、別のウィンドウの会話が使い続けられる。
 * 出力をパイプで受けると、ウィンドウの終了後に書込みが失敗するため、ファイルへ書かせる。
 */
async function spawnDetached(options: SpawnServerOptions): Promise<SpawnedServer> {
  const log = await open(options.logPath, 'w', 0o600);
  try {
    return await new Promise<SpawnedServer>((resolve, reject) => {
      const child = spawn(options.executable, ['serve'], {
        cwd: options.cwd,
        env: options.env,
        detached: true,
        stdio: ['ignore', log.fd, log.fd],
      });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        if (child.pid === undefined) {
          reject(new Error('プロセスIDを取得できません'));
        } else {
          resolve({ pid: child.pid });
        }
      });
    });
  } finally {
    await log.close();
  }
}

const sameUser = (a: ServerUser, b: ServerUser): boolean =>
  a.windowId === b.windowId && a.provider === b.provider && a.threadId === b.threadId;

const titlesOf = (users: readonly ServerUser[]): string =>
  users.map((user) => `「${user.title}」`).join('、');

type StopCheck = { record: ServerRecord; users: ServerUser[] } | { refusal: string };

/** ローカルの推論サーバーの状態・起動・停止（Issue #2435）。 */
export class InferenceServers {
  private readonly store: ServerRecordStore;
  private readonly ports: ServerProcessPorts;
  private readonly probe: (baseUrl: string) => Promise<boolean>;
  private readonly delay: (ms: number) => Promise<void>;
  private readonly now: () => number;
  /** このウィンドウで起動中の要求。同じサーバーへの要求をまとめる。 */
  private readonly starting = new Map<string, Promise<ServerActionResult>>();
  private readonly stopping = new Set<string>();

  constructor(private readonly deps: InferenceServersDeps) {
    this.store = new ServerRecordStore(deps.dir);
    this.ports = deps.ports ?? nodeServerProcessPorts;
    this.probe = deps.probe ?? probeServer;
    this.delay = deps.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? Date.now;
  }

  async describe(baseUrl: string): Promise<ServerView> {
    const address = serverAddress(baseUrl);
    const [isReachable, record] = await Promise.all([
      this.probe(baseUrl),
      this.liveRecord(address),
    ]);
    const unsupported = this.unsupportedReason();
    const common = {
      users: this.usersOf(address),
      ...(unsupported === undefined ? {} : { unsupported }),
    };
    if (isReachable) {
      const isOwned = record !== undefined && (await this.isListening(record, address));
      return isOwned
        ? { ...common, state: 'running', owner: 'extension', generation: record.generation }
        : { ...common, state: 'running', owner: 'external' };
    }
    if (record === undefined) {
      return { ...common, state: 'stopped' };
    }
    const isStarting = this.now() - record.startedAt < READY_TIMEOUT_MS;
    return {
      ...common,
      state: isStarting ? 'starting' : 'unresponsive',
      owner: 'extension',
      generation: record.generation,
    };
  }

  /** 拡張機能が起動して、今も動いているサーバーのURL。接続先の登録を消したものも含む。 */
  async ownedUrls(): Promise<string[]> {
    const records = await this.store.list();
    const alive = await Promise.all(
      records.map((record) => isRecordedProcessAlive(record, this.ports)),
    );
    return records.filter((_, index) => alive[index]).map((record) => record.baseUrl);
  }

  start(baseUrl: string): Promise<ServerActionResult> {
    const address = serverAddress(baseUrl);
    const current = this.starting.get(address.key);
    if (current !== undefined) {
      return current;
    }
    const started = this.runStart(baseUrl, address)
      .catch((error: unknown) => fail(`推論サーバーを起動できません（${reasonOf(error)}）`))
      .finally(() => this.starting.delete(address.key));
    this.starting.set(address.key, started);
    return started;
  }

  /**
   * 拡張機能が起動したサーバーを止める。`generation`は利用者が見ていたサーバーの世代、
   * `confirm`は影響する会話を見せて確かめる処理。
   */
  async stop(
    baseUrl: string,
    generation: string,
    confirm: (users: readonly ServerUser[]) => Promise<boolean>,
  ): Promise<ServerActionResult> {
    const address = serverAddress(baseUrl);
    if (this.stopping.has(address.key)) {
      return fail('このサーバーの停止を処理しています');
    }
    this.stopping.add(address.key);
    try {
      return await this.runStop(baseUrl, address, generation, confirm);
    } catch (error) {
      return fail(`推論サーバーを止められません（${reasonOf(error)}）`);
    } finally {
      this.stopping.delete(address.key);
    }
  }

  private async runStart(baseUrl: string, address: ServerAddress): Promise<ServerActionResult> {
    const unsupported = this.unsupportedReason();
    if (unsupported !== undefined) {
      return fail(unsupported);
    }
    if (await this.probe(baseUrl)) {
      return { ok: true, message: '推論サーバーは既に動いています' };
    }
    await this.store.prepare();
    // 応答を待つ間はロックを持たない。待ちが長いと、別のウィンドウがロックを取れずに失敗する
    const record = await withFileLock(
      this.store.lockPath(address.key),
      async () => (await this.liveRecord(address)) ?? (await this.launch(baseUrl, address)),
    );
    return this.waitUntilReady(record, address);
  }

  private async launch(baseUrl: string, address: ServerAddress): Promise<ServerRecord> {
    const located = this.deps.locate();
    if (!located.ok) {
      throw new Error(
        `実行ファイル「${located.attempted}」が見つかりません。設定 agent.localInference.ollamaPath に場所を指定してください`,
      );
    }
    const contextLength = this.deps.contextLength();
    const { pid } = await (this.deps.spawnServer ?? spawnDetached)({
      executable: located.path,
      env: {
        ...(this.deps.env ?? process.env),
        OLLAMA_HOST: address.host,
        // クラウド機能が無効だと確かめられないと、会話を始める前の照合で断る
        OLLAMA_NO_CLOUD: '1',
        ...(contextLength === undefined ? {} : { OLLAMA_CONTEXT_LENGTH: String(contextLength) }),
      },
      cwd: dirname(this.store.logPath(address.key)),
      logPath: this.store.logPath(address.key),
    });
    const identity = await identifyProcess(pid, this.ports);
    if (identity === undefined) {
      // 記録できないまま残すと、後から止められない
      this.ports.signalGroup(pid, 'SIGTERM');
      throw new Error(await this.exitReason(address));
    }
    const record: ServerRecord = {
      ...identity,
      baseUrl,
      generation: randomUUID(),
      startedAt: this.now(),
    };
    try {
      await this.store.write(address.key, record);
    } catch (error) {
      // 記録が無いと、このサーバーを後から止められない
      this.ports.signalGroup(pid, 'SIGTERM');
      throw error;
    }
    return record;
  }

  private async waitUntilReady(
    record: ServerRecord,
    address: ServerAddress,
  ): Promise<ServerActionResult> {
    const deadline = this.now() + READY_TIMEOUT_MS;
    while (this.now() < deadline) {
      if (!(await isRecordedProcessAlive(record, this.ports))) {
        await this.forget(record, address);
        return fail(await this.exitReason(address));
      }
      // 応答だけでは、同じポートを先に取った別のサーバーと見分けられない
      if ((await this.probe(record.baseUrl)) && (await this.isListening(record, address))) {
        return { ok: true, message: '推論サーバーを起動しました' };
      }
      await this.delay(CHECK_INTERVAL_MS);
    }
    return fail(
      `推論サーバーを起動しましたが、まだ応答がありません。ログ: ${this.store.logPath(address.key)}`,
    );
  }

  private async runStop(
    baseUrl: string,
    address: ServerAddress,
    generation: string,
    confirm: (users: readonly ServerUser[]) => Promise<boolean>,
  ): Promise<ServerActionResult> {
    const shown = await this.checkStop(baseUrl, address, generation);
    if ('refusal' in shown) {
      return fail(shown.refusal);
    }
    if (!(await confirm(shown.users))) {
      return { ok: true, message: '停止を取りやめました。推論サーバーは動いたままです' };
    }
    // 確認を出している間に、起動し直されたり、会話が増えたり動き出したりしていれば止めない
    const current = await this.checkStop(baseUrl, address, generation);
    if ('refusal' in current) {
      return fail(current.refusal);
    }
    const added = current.users.filter((user) => !shown.users.some((seen) => sameUser(seen, user)));
    if (added.length > 0) {
      return fail(`確認の間に、このサーバーを使う会話が増えました: ${titlesOf(added)}`);
    }
    const { record } = current;
    this.ports.signalGroup(record.pid, 'SIGTERM');
    const deadline = this.now() + STOP_TIMEOUT_MS;
    while (this.now() < deadline) {
      if (!(await isRecordedProcessAlive(record, this.ports))) {
        await this.forget(record, address);
        return { ok: true, message: '推論サーバーを止めました' };
      }
      await this.delay(CHECK_INTERVAL_MS);
    }
    return fail(
      `推論サーバー（PID ${record.pid}）に終了を求めましたが、まだ終わっていません。強制終了はしていません`,
    );
  }

  private async checkStop(
    baseUrl: string,
    address: ServerAddress,
    generation: string,
  ): Promise<StopCheck> {
    const unsupported = this.unsupportedReason();
    if (unsupported !== undefined) {
      return { refusal: unsupported };
    }
    const [record, isReachable] = await Promise.all([
      this.liveRecord(address),
      this.probe(baseUrl),
    ]);
    if (record === undefined || (isReachable && !(await this.isListening(record, address)))) {
      return { refusal: 'この拡張機能が起動したサーバーではないため、止められません' };
    }
    if (record.generation !== generation) {
      return {
        refusal: '推論サーバーが起動し直されています。状態を確かめてからやり直してください',
      };
    }
    const users = this.usersOf(address);
    const busy = users.filter((user) => user.activity !== 'idle');
    return busy.length > 0
      ? { refusal: `使用中の会話があるため止めません: ${titlesOf(busy)}` }
      : { record, users };
  }

  private usersOf(address: ServerAddress): ServerUser[] {
    return this.deps.sessions().flatMap((session) => {
      const { baseUrl, isEndpointUnknown, windowId, provider, threadId, title, activity } = session;
      const isUser =
        baseUrl === undefined
          ? // このサーバーの応答を受けている途中かもしれないので、待機中になるまで止めさせない
            isEndpointUnknown === true && activity !== 'idle'
          : serverAddress(baseUrl).key === address.key;
      return isUser ? [{ windowId, provider, threadId, title, activity }] : [];
    });
  }

  private async liveRecord(address: ServerAddress): Promise<ServerRecord | undefined> {
    const record = await this.store.read(address.key);
    return record !== undefined && (await isRecordedProcessAlive(record, this.ports))
      ? record
      : undefined;
  }

  private async isListening(record: ServerRecord, address: ServerAddress): Promise<boolean> {
    return (await this.ports.listensOn(record.pid, address.port)) === true;
  }

  private async forget(record: ServerRecord, address: ServerAddress): Promise<void> {
    await withFileLock(this.store.lockPath(address.key), () =>
      this.store.remove(address.key, record.generation),
    );
  }

  /** ログには環境変数の値も出るため、Ollamaが最後に出すエラーの行だけを見せる。 */
  private async exitReason(address: ServerAddress): Promise<string> {
    const path = this.store.logPath(address.key);
    const text = await readFile(path, 'utf8').catch(() => '');
    const line = text
      .split('\n')
      .filter((candidate) => candidate.startsWith('Error:'))
      .at(-1);
    const reason = line === undefined ? '' : `${line.trim().slice(0, MAX_ERROR_CHARS)} `;
    return `推論サーバーがすぐに終了しました。${reason}ログ: ${path}`;
  }

  private unsupportedReason(): string | undefined {
    return (this.deps.platform ?? process.platform) === 'linux'
      ? undefined
      : 'この環境では、推論サーバーの起動と停止に対応していません。Ollamaを直接起動してください';
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
