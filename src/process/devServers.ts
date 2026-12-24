/**
 * 会話から起動した開発サーバーの管理（Issue #2430）。
 *
 * 起動ごとにIDを振り、停止はIDで指定する。ポート番号からプロセスを探して止めることはしない。
 * プロセスは独立したグループで起動し、止めるときはグループへシグナルを送る。
 */

import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { killProcessTree } from '../verification/commandRunner';
import { extractPreviewCandidates } from '../view/previewPorts';
import { KILL_ESCALATION_DELAY_MS } from './childProcess';
import type { DevCommand } from './devServerCommand';

export type DevServerState = 'starting' | 'running' | 'stopping' | 'ended';

export interface DevServerOwner {
  /** 会話を起動世代まで決めるキー。 */
  readonly key: string;
  readonly label: string;
}

export interface DevServerStart {
  readonly cwd: string;
  readonly owner: DevServerOwner;
  readonly script: string;
  readonly command: DevCommand;
}

export interface DevServer extends DevServerStart {
  readonly id: string;
  readonly state: DevServerState;
  /** 応答を確かめたURL。稼働するまで無い。 */
  readonly url?: string | undefined;
  /** 終了の理由や、稼働中にできない理由。 */
  readonly note?: string | undefined;
  readonly log: string;
}

export interface DevServerPorts {
  spawn(command: DevCommand, cwd: string): ChildProcess;
  /** ループバックのポートが応答するか。 */
  probe(port: number): Promise<boolean>;
  /** 待ち受けているのがグループのプロセスか。確かめられない環境では`undefined`。 */
  owns(group: number, port: number): Promise<boolean | undefined>;
  kill?: (child: ChildProcess, signal: NodeJS.Signals) => void;
}

interface Entry {
  readonly child: ChildProcess;
  server: DevServer;
  rawLog: string;
  /** 準備完了を確かめた回数。 */
  checks: number;
}

const READY_INTERVAL_MS = 500;
/** 応答が無いことを知らせるまでの確認の回数（約1分）。初回の準備が長いツールがあるので止めはしない。 */
const SLOW_CHECKS = 120;
const MAX_LOG_CHARS = 64 * 1024;
/** 作業フォルダーごとに残す、終わったサーバーの数。 */
const MAX_ENDED = 3;
const MAX_PORT = 65_535;
const PORT_SUGGESTION_TRIES = 20;

// 端末の色付けなどのエスケープシーケンス
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/gu;
// 改行とタブ以外の制御文字
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/gu;

function plain(raw: string): string {
  return raw.replace(ANSI, '').replace(/\r\n/gu, '\n').replace(CONTROL, '');
}

function portOf(url: string): number {
  return Number(new URL(url).port);
}

export class DevServers {
  private entries: readonly Entry[] = [];
  private readonly reserved = new Set<number>();
  /** 稼働したURLの記録。プレビューの候補に足すため、終了後も起動した順に残す。 */
  private announcements: readonly { cwd: string; owner: string; url: string }[] = [];

  private readonly runningListeners = new Set<(port: number) => void>();

  constructor(private readonly ports: DevServerPorts) {}

  /** サーバーが稼働したときに、使っているポートを知らせる。戻り値を呼ぶと知らせを止める。 */
  onRunning(listener: (port: number) => void): () => void {
    this.runningListeners.add(listener);
    return () => this.runningListeners.delete(listener);
  }

  /** ポートで動いている、自分が起動したサーバーの作業フォルダー。 */
  async cwdOn(port: number): Promise<string | undefined> {
    for (const { child, server } of this.entries) {
      if (server.state === 'ended' || server.url === undefined || portOf(server.url) !== port)
        continue;
      // 親のプロセスだけが残り、ポートは別のプログラムへ移っていることがある
      if (child.pid !== undefined && (await this.ports.owns(child.pid, port)) !== false)
        return server.cwd;
    }
    return undefined;
  }

  list(cwd: string): DevServer[] {
    return this.entries
      .filter((e) => e.server.cwd === cwd)
      .map((e) => ({ ...e.server, log: plain(e.rawLog) }));
  }

  /** 稼働したURL。`owned`が真を返す会話の分だけを、起動した順に返す。 */
  announced(cwd: string, owned: (owner: string) => boolean): string[] {
    return this.announcements.filter((a) => a.cwd === cwd && owned(a.owner)).map((a) => a.url);
  }

  /** 使われていなければ`undefined`。使用中なら、空いている番号の提案を返す。 */
  async portConflict(port: number): Promise<{ suggested?: number | undefined } | undefined> {
    if (!(await this.isTaken(port))) return undefined;
    const last = Math.min(port + PORT_SUGGESTION_TRIES, MAX_PORT);
    for (let next = port + 1; next <= last; next += 1)
      if (!(await this.isTaken(next))) return { suggested: next };
    return {};
  }

  private async isTaken(port: number): Promise<boolean> {
    return this.isManaged(port) || (await this.ports.probe(port));
  }

  /** 自分が起動した（起動中を含む）サーバーが使うポートか。 */
  private isManaged(port: number): boolean {
    return (
      this.reserved.has(port) ||
      this.entries.some(
        ({ server }) =>
          server.state !== 'ended' &&
          (server.command.port === port ||
            (server.url !== undefined && portOf(server.url) === port)),
      )
    );
  }

  /** 起動してIDを返す。ポートが使用中なら起動せず`undefined`を返す。 */
  async start(request: DevServerStart): Promise<string | undefined> {
    const { port } = request.command;
    if (this.isManaged(port)) return undefined;
    // 応答を待つ間に、別の会話が同じポートで起動するのを防ぐ
    this.reserved.add(port);
    try {
      if (await this.ports.probe(port)) return undefined;
      return this.launch(request);
    } finally {
      this.reserved.delete(port);
    }
  }

  private launch(request: DevServerStart): string {
    const child = this.ports.spawn(request.command, request.cwd);
    const server: DevServer = { ...request, id: randomUUID(), state: 'starting', log: '' };
    const entry: Entry = { child, server, rawLog: '', checks: 0 };
    this.entries = [...this.entries, entry];
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding('utf8');
      stream?.on('data', (chunk: string) => {
        entry.rawLog = (entry.rawLog + chunk).slice(-MAX_LOG_CHARS);
      });
    }
    child.stdin?.on('error', () => undefined);
    child.on('error', (error) => {
      // 起動後の送信失敗などでも届く。プロセスがあるなら終了の通知を待つ
      if (child.pid === undefined) this.end(entry, `起動できませんでした: ${error.message}`);
    });
    child.once('exit', (code, signal) => {
      // 先頭が終わっても、残りがポートを持ち続けることがある。番号が別のグループに使い回される前に止める
      this.kill(entry, 'SIGKILL');
      this.end(
        entry,
        signal ? `${signal}で終了しました` : `終了コード${String(code)}で終了しました`,
      );
    });
    this.watchReady(entry);
    return server.id;
  }

  private update(entry: Entry, change: Partial<DevServer>): void {
    entry.server = { ...entry.server, ...change };
  }

  private end(entry: Entry, note: string): void {
    if (entry.server.state === 'ended') return;
    this.update(entry, { state: 'ended', note, url: undefined });
    const ended = this.entries.filter(
      (e) => e.server.state === 'ended' && e.server.cwd === entry.server.cwd,
    );
    const dropped = new Set(ended.slice(0, Math.max(0, ended.length - MAX_ENDED)));
    this.entries = this.entries.filter((e) => !dropped.has(e));
  }

  private watchReady(entry: Entry): void {
    const timer = setTimeout(() => {
      void this.checkReady(entry)
        .catch((error: unknown) => {
          const reason = error instanceof Error ? error.message : String(error);
          if (entry.server.state === 'starting')
            this.update(entry, { note: `準備完了を確かめられません: ${reason}` });
        })
        .then(() => {
          if (entry.server.state === 'starting') this.watchReady(entry);
        });
    }, READY_INTERVAL_MS);
    timer.unref();
  }

  /** 出力に出たURL。無ければ指定したポートを見る。書きかけの行のURLは読まない。 */
  private readyCandidates(entry: Entry): { port: number; uri: string }[] {
    const { port } = entry.server.command;
    const log = plain(entry.rawLog);
    const found = extractPreviewCandidates(log.slice(0, log.lastIndexOf('\n') + 1));
    const requested = found.find((c) => c.port === port) ?? {
      port,
      uri: `http://localhost:${String(port)}/`,
    };
    return [requested, ...found.filter((c) => c.port !== port)];
  }

  private async checkReady(entry: Entry): Promise<void> {
    const { pid } = entry.child;
    if (pid === undefined || entry.server.state !== 'starting') return;
    entry.checks += 1;
    let unowned: number | undefined;
    for (const { port, uri } of this.readyCandidates(entry)) {
      if (!(await this.ports.probe(port))) continue;
      const owned = await this.ports.owns(pid, port);
      // 確かめられない環境では、起動前に空いていた指定のポートだけを自分のものとみなす
      if (owned ?? port === entry.server.command.port) {
        this.ready(entry, uri);
        return;
      }
      unowned ??= port;
    }
    if (entry.server.state === 'starting')
      this.update(entry, {
        note:
          unowned === undefined
            ? entry.checks < SLOW_CHECKS
              ? undefined
              : 'まだどのポートも応答しません。ログを確かめるか、停止してください'
            : `ポート${String(unowned)}は応答しますが、このサーバーのものか確かめられません`,
      });
  }

  private ready(entry: Entry, url: string): void {
    // 確かめる間に停止・終了していることがある
    if (entry.server.state !== 'starting') return;
    const { cwd, owner, command } = entry.server;
    const actual = portOf(url);
    this.update(entry, {
      state: 'running',
      url,
      note:
        actual === command.port
          ? undefined
          : `指定したポート${String(command.port)}ではなく${String(actual)}で動いています`,
    });
    this.announcements = [...this.announcements, { cwd, owner: owner.key, url }];
    for (const listener of this.runningListeners) listener(actual);
  }

  /** 起動ごとのIDで止める。既に終わった・止めている起動なら何もせず偽を返す。 */
  stop(id: string): boolean {
    const entry = this.entries.find((e) => e.server.id === id);
    if (!entry || (entry.server.state !== 'starting' && entry.server.state !== 'running'))
      return false;
    this.update(entry, { state: 'stopping', note: undefined });
    this.kill(entry, 'SIGTERM');
    const timer = setTimeout(() => {
      if (entry.server.state === 'stopping') this.kill(entry, 'SIGKILL');
    }, KILL_ESCALATION_DELAY_MS);
    timer.unref();
    return true;
  }

  private kill(entry: Entry, signal: NodeJS.Signals): void {
    (this.ports.kill ?? killProcessTree)(entry.child, signal);
  }

  /** 拡張の終了時に呼ぶ。ホストは猶予を待たずに終わりうるので、すぐに止める。 */
  dispose(): void {
    for (const entry of this.entries)
      if (entry.server.state !== 'ended') this.kill(entry, 'SIGKILL');
  }
}
