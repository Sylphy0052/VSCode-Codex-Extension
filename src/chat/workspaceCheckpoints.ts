import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChatItem } from '../appserver/chatState';
import type { CheckpointView, ExcludeReason, IncompleteReason } from './checkpointView';
import { isRunningStatus } from './toolTimeline';

export type { CheckpointView, ExcludeReason, IncompleteReason } from './checkpointView';

/**
 * ファイルを書き換える操作の前後に作る復元点（#2419 F127）。
 *
 * 保存範囲: 会話の作業ディレクトリ配下の、操作が対象にした通常ファイルだけ。範囲外・リンク・
 * `.git`配下・秘密情報の名前・大きなファイル・バイナリは本文を保存せず、除外の理由だけ残す。
 * 保持: 本文は端末内（拡張ホストのメモリ）に内容ハッシュごとに1つだけ持ち、参照数で共有する。
 * 期限・件数・合計の上限を超えた復元点は古い順に外し、参照の無くなった本文を消す。
 */

export type SnapshotPhase = 'before' | 'after';

export interface ExcludedPath {
  path: string;
  reason: ExcludeReason;
}

/** 保存したファイル。`hash`が`null`ならその時点で存在しなかった。 */
export interface SavedFile {
  path: string;
  hash: string | null;
}

export interface SnapshotResult {
  checkpointId: string;
  hashes: SavedFile[];
  excluded: ExcludedPath[];
  complete: boolean;
}

/** 1ファイルの上限。これより大きいものは生成物とみなして保存しない。 */
export const MAX_CHECKPOINT_FILE_BYTES = 1024 * 1024;
/** 端末内の本文の合計の上限。 */
export const MAX_CHECKPOINT_STORE_BYTES = 64 * 1024 * 1024;
/** 復元点の保持期限。 */
export const CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000;
/** 会話あたりに持つ操作の上限。 */
export const MAX_CHECKPOINT_OPERATIONS = 200;
/** 1操作あたりに記録するファイルの上限。超えた分は除外（unreadable）として扱う。 */
const MAX_FILES_PER_OPERATION = 100;

/** 名前で秘密情報とみなすファイル。本文を保存しない。 */
const SECRET_NAME_PATTERNS: readonly RegExp[] = [
  /^\.env$/i,
  /^\.env\..+$/i,
  /\.(pem|key|p12|pfx|keystore|jks|kdbx)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.(npmrc|netrc|pypirc|pgpass)$/i,
  /^credentials(\..+)?$/i,
  /^\.?secrets?(\..+)?$/i,
];
const SECRET_DIRS = new Set(['.ssh', '.gnupg', '.aws']);

function isSecretPath(parts: readonly string[]): boolean {
  const name = parts[parts.length - 1] ?? '';
  return (
    parts.some((p) => SECRET_DIRS.has(p.toLowerCase())) ||
    SECRET_NAME_PATTERNS.some((re) => re.test(name))
  );
}

type ReadResult =
  | { kind: 'file'; bytes: Buffer }
  | { kind: 'absent' }
  | { kind: 'excluded'; reason: ExcludeReason };

/** 作業ディレクトリからの相対表記。範囲外は渡された表記のまま返す。 */
export function displayPath(cwd: string, value: string): string {
  const relative = path.relative(path.resolve(cwd), path.resolve(cwd, value));
  return relative === '' || relative.startsWith('..') || path.isAbsolute(relative)
    ? value
    : relative;
}

/** 除外規則を先に当ててから読む。本文を読むのは規則を通った通常ファイルだけ。 */
export function readForCheckpoint(cwd: string, value: string): ReadResult {
  const base = path.resolve(cwd);
  const relative = path.relative(base, path.resolve(base, value));
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    return { kind: 'excluded', reason: 'outside' };
  }
  const parts = relative.split(path.sep);
  if (parts.some((p) => p.toLowerCase() === '.git')) return { kind: 'excluded', reason: 'managed' };
  if (isSecretPath(parts)) return { kind: 'excluded', reason: 'secret' };
  let current: string;
  try {
    current = fs.realpathSync(base);
  } catch {
    return { kind: 'excluded', reason: 'unreadable' };
  }
  try {
    for (const part of parts) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) return { kind: 'excluded', reason: 'link' };
      if (!stat.isFile() && !stat.isDirectory()) return { kind: 'excluded', reason: 'unreadable' };
    }
    const stat = fs.statSync(current);
    if (!stat.isFile()) return { kind: 'excluded', reason: 'unreadable' };
    // ハードリンクは範囲外の実体と本文を共有しうるため、リンクと同じく除く
    if (stat.nlink !== 1) return { kind: 'excluded', reason: 'link' };
    if (stat.size > MAX_CHECKPOINT_FILE_BYTES) return { kind: 'excluded', reason: 'large' };
    const bytes = fs.readFileSync(current);
    if (bytes.length > MAX_CHECKPOINT_FILE_BYTES) return { kind: 'excluded', reason: 'large' };
    if (bytes.includes(0)) return { kind: 'excluded', reason: 'binary' };
    return { kind: 'file', bytes };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'excluded', reason: 'unreadable' };
  }
}

interface StoredCheckpoint {
  createdAt: number;
  hashes: string[];
}

/**
 * 端末内の本文置き場。内容ハッシュ（sha256）ごとに1つ持ち、復元点からの参照数で共有する。
 * 本文は`Buffer`で持つ（文字列のsliceは親文字列を掴み、上限がメモリに効かないため）。
 */
export class CheckpointStore {
  private readonly blobs = new Map<string, { bytes: Buffer; refs: number }>();
  /** 挿入順＝作成順。古い順に外すために使う。 */
  private readonly checkpoints = new Map<string, StoredCheckpoint>();
  private totalBytes = 0;

  constructor(
    private readonly limits: { maxBytes: number; ttlMs: number } = {
      maxBytes: MAX_CHECKPOINT_STORE_BYTES,
      ttlMs: CHECKPOINT_TTL_MS,
    },
  ) {}

  /** 本文を預けて復元点として登録する。返すのは各本文のハッシュ（入力と同じ順）。 */
  save(checkpointId: string, files: readonly Buffer[], now: number): string[] {
    this.release(checkpointId);
    const hashes = files.map((bytes) => {
      const hash = createHash('sha256').update(bytes).digest('hex');
      const blob = this.blobs.get(hash);
      if (blob) {
        blob.refs += 1;
      } else {
        // 呼び出し側の`Buffer`が大きな領域の一部でも、ここで独立した領域へ写す
        this.blobs.set(hash, { bytes: Buffer.from(bytes), refs: 1 });
        this.totalBytes += bytes.length;
      }
      return hash;
    });
    this.checkpoints.set(checkpointId, { createdAt: now, hashes });
    this.prune(now);
    return hashes;
  }

  release(checkpointId: string): void {
    const checkpoint = this.checkpoints.get(checkpointId);
    if (!checkpoint) return;
    this.checkpoints.delete(checkpointId);
    for (const hash of checkpoint.hashes) {
      const blob = this.blobs.get(hash);
      if (!blob) continue;
      blob.refs -= 1;
      if (blob.refs <= 0) {
        this.blobs.delete(hash);
        this.totalBytes -= blob.bytes.length;
      }
    }
  }

  isRetained(checkpointId: string, now: number): boolean {
    this.prune(now);
    return this.checkpoints.has(checkpointId);
  }

  read(hash: string): Buffer | undefined {
    const blob = this.blobs.get(hash);
    return blob ? Buffer.from(blob.bytes) : undefined;
  }

  get usage(): { bytes: number; blobs: number; checkpoints: number } {
    return { bytes: this.totalBytes, blobs: this.blobs.size, checkpoints: this.checkpoints.size };
  }

  private prune(now: number): void {
    for (const [id, checkpoint] of this.checkpoints) {
      const expired = now - checkpoint.createdAt > this.limits.ttlMs;
      if (!expired && this.totalBytes <= this.limits.maxBytes) break;
      this.release(id);
    }
  }
}

/** 拡張ホスト全体で共有する本文置き場。 */
export const sharedCheckpointStore = new CheckpointStore();

interface PhaseRecord {
  checkpointId: string;
  at: number;
  /** 表示用パス → 本文のハッシュ（存在しなければ`null`）。除外したパスは入れない。 */
  saved: Map<string, string | null>;
}

interface OperationRecord {
  /** 表示用パス → 項目が渡した元の表記。挿入順が画面の並び。 */
  paths: Map<string, string>;
  excluded: Map<string, ExcludeReason>;
  before?: PhaseRecord;
  after?: PhaseRecord;
  /** 操作前を持たないパスがある（初めて見たときに終わっていた・後から判った）。 */
  noBefore: boolean;
  /** 操作が成功で終わったか。失敗・拒否では前後が同じでも疑わない。 */
  applied: boolean;
  /** 履歴の読み込みで既にあった項目。記録も表示もしない。 */
  ignored: boolean;
}

let conversationSeq = 0;

/** 項目が対象にしたパス。Codexは`fileChangePaths`、Claudeは`diffs`か`detail`（file_path）。 */
export function fileChangePathsOf(
  item: Pick<ChatItem, 'detail' | 'diffs' | 'fileChangePaths'>,
): string[] {
  if (item.fileChangePaths && item.fileChangePaths.length > 0) {
    return [...new Set(item.fileChangePaths)];
  }
  const fromDiffs = item.diffs.flatMap((d) => (d.movePath ? [d.path, d.movePath] : [d.path]));
  const detail = item.detail.trim();
  const paths = fromDiffs.length > 0 ? fromDiffs : detail !== '' ? [detail] : [];
  return [...new Set(paths.filter((p) => p.trim() !== ''))];
}

/** 会話1つ分の復元点の記録。ファイル編集の項目を見て、操作前と操作後を保存する。 */
export class WorkspaceCheckpoints {
  private readonly operations = new Map<string, OperationRecord>();
  private readonly prefix = `c${++conversationSeq}`;
  private lastItems: readonly ChatItem[] | undefined;
  private primed = false;

  constructor(
    private readonly store: CheckpointStore = sharedCheckpointStore,
    private readonly maxOperations = MAX_CHECKPOINT_OPERATIONS,
  ) {}

  /**
   * 状態の更新ごとに呼ぶ。初回の観測で既にある項目（履歴の読み込み）は記録しない。
   * 実行中の項目を初めて見たら操作前、終わったら操作後を保存する。
   */
  observe(cwd: string, items: readonly ChatItem[], now: number): void {
    if (items === this.lastItems) return;
    this.lastItems = items;
    for (const item of items) {
      if (item.kind !== 'fileChange' || item.id === '') continue;
      const record = this.operations.get(item.id);
      if (!this.primed) {
        if (!record) this.operations.set(item.id, { ...emptyRecord(), ignored: true });
        continue;
      }
      if (record?.ignored === true || record?.after !== undefined) continue;
      const paths = fileChangePathsOf(item);
      if (isRunningStatus(item.status)) {
        const missing = paths.filter((p) => !record?.paths.has(displayPath(cwd, p)));
        if (!record || missing.length > 0) {
          this.snapshotChange(cwd, item.id, missing, 'before', now);
        }
      } else {
        this.snapshotChange(cwd, item.id, paths, 'after', now, item.status === 'completed');
      }
    }
    this.primed = true;
  }

  /**
   * 操作IDに結び付けて対象パスの状態を保存する（計画の`snapshotChange`）。
   * `before`は対象を足しながら何度呼んでもよい。`after`は1回だけ記録する。
   */
  snapshotChange(
    cwd: string,
    operationId: string,
    paths: readonly string[],
    phase: SnapshotPhase,
    now: number,
    applied = true,
  ): SnapshotResult {
    let record = this.operations.get(operationId);
    if (!record) {
      record = { ...emptyRecord(), noBefore: phase === 'after' };
      this.operations.set(operationId, record);
      this.trim();
    }
    for (const p of paths) {
      const shown = displayPath(cwd, p);
      if (!record.paths.has(shown)) {
        // 操作前に知らなかったパスは前の状態を持っていない
        if (phase === 'after') record.noBefore = true;
        record.paths.set(shown, p);
      }
    }
    if (phase === 'after') record.applied = applied;
    const targets =
      phase === 'after'
        ? [...record.paths]
        : paths.map((p): [string, string] => [displayPath(cwd, p), p]);

    const checkpointId = `${this.prefix}:${operationId}:${phase}`;
    const previous = phase === 'before' ? record.before : record.after;
    const saved = new Map(previous?.saved ?? []);
    const fresh = new Map<string, Buffer>();
    const excluded: ExcludedPath[] = [];
    targets.forEach(([shown, raw], index) => {
      const result: ReadResult =
        index >= MAX_FILES_PER_OPERATION
          ? { kind: 'excluded', reason: 'unreadable' }
          : readForCheckpoint(cwd, raw);
      if (result.kind === 'excluded') {
        record.excluded.set(shown, result.reason);
        excluded.push({ path: shown, reason: result.reason });
        saved.delete(shown);
      } else if (result.kind === 'absent') {
        saved.set(shown, null);
      } else {
        fresh.set(shown, result.bytes);
      }
    });
    this.storePhase(checkpointId, saved, fresh, now);
    const phaseRecord: PhaseRecord = {
      checkpointId,
      at: previous?.at ?? now,
      saved,
    };
    if (phase === 'before') record.before = phaseRecord;
    else record.after = phaseRecord;
    return {
      checkpointId,
      hashes: [...saved].map(([p, hash]) => ({ path: p, hash })),
      excluded,
      complete: this.viewOf(record, now).complete,
    };
  }

  /** 画面に出す1操作分の要約。記録の無い操作は`undefined`。 */
  viewFor(operationId: string, now: number): CheckpointView | undefined {
    const record = this.operations.get(operationId);
    if (!record || record.ignored) return undefined;
    return this.viewOf(record, now);
  }

  dispose(): void {
    for (const record of this.operations.values()) this.releaseRecord(record);
    this.operations.clear();
  }

  /**
   * 同じ復元点へ足すときは、前回分の本文も載せ直す（`save`は同じIDの古い参照を外してから数える）。
   * 前回分が既に手放されていれば載せ直せないので、その復元点は期限切れとして残す。
   */
  private storePhase(
    checkpointId: string,
    saved: Map<string, string | null>,
    fresh: Map<string, Buffer>,
    now: number,
  ): void {
    const bodies = new Map(fresh);
    for (const [p, hash] of saved) {
      if (hash === null || bodies.has(p)) continue;
      const body = this.store.read(hash);
      if (body === undefined) {
        this.store.release(checkpointId);
        return;
      }
      bodies.set(p, body);
    }
    const order = [...bodies.keys()];
    const hashes = this.store.save(checkpointId, [...bodies.values()], now);
    order.forEach((p, i) => saved.set(p, hashes[i] ?? null));
  }

  private viewOf(record: OperationRecord, now: number): CheckpointView {
    const files = [...record.paths.keys()].map((p) => {
      const reason = record.excluded.get(p);
      return reason ? { path: p, reason } : { path: p };
    });
    const retained = [record.before, record.after].every(
      (phase) =>
        phase === undefined ||
        [...phase.saved.values()].every((h) => h === null) ||
        this.store.isRetained(phase.checkpointId, now),
    );
    let incomplete: IncompleteReason | undefined;
    if (record.noBefore || !record.before) incomplete = 'noBefore';
    else if (!record.after) incomplete = 'running';
    else if (record.excluded.size > 0) incomplete = 'excluded';
    else if (!retained) incomplete = 'expired';
    else if (record.applied && isLateBefore(record.before, record.after)) incomplete = 'beforeLate';
    return {
      ...(record.before && !record.noBefore ? { beforeAt: record.before.at } : {}),
      ...(record.after ? { afterAt: record.after.at } : {}),
      files,
      complete: incomplete === undefined,
      ...(incomplete ? { incomplete } : {}),
    };
  }

  private releaseRecord(record: OperationRecord): void {
    if (record.before) this.store.release(record.before.checkpointId);
    if (record.after) this.store.release(record.after.checkpointId);
  }

  private trim(): void {
    while (this.operations.size > this.maxOperations) {
      const oldest = this.operations.keys().next();
      if (oldest.done === true) return;
      const record = this.operations.get(oldest.value);
      if (record) this.releaseRecord(record);
      this.operations.delete(oldest.value);
    }
  }
}

function emptyRecord(): OperationRecord {
  return {
    paths: new Map(),
    excluded: new Map(),
    noBefore: false,
    applied: false,
    ignored: false,
  };
}

/** 全ファイルで操作前と操作後が同じなら、読む前に書き換わっていた疑いがある。 */
function isLateBefore(before: PhaseRecord, after: PhaseRecord): boolean {
  if (before.saved.size === 0) return false;
  for (const [p, hash] of before.saved) {
    if (after.saved.get(p) !== hash) return false;
  }
  return true;
}
