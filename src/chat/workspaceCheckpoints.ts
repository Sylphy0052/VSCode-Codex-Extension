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
/** 1操作の1時点で保存する本文の合計の上限。超えた分は大きなものとして保存しない。 */
export const MAX_CHECKPOINT_PHASE_BYTES = 8 * 1024 * 1024;
/** 端末内の本文の合計の上限。 */
export const MAX_CHECKPOINT_STORE_BYTES = 64 * 1024 * 1024;
/** 復元点の保持期限。 */
export const CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000;
/** 会話あたりに持つ操作の上限。 */
export const MAX_CHECKPOINT_OPERATIONS = 200;
/** 1操作あたりに記録するファイルの上限。超えた分は読めないものとして扱う。 */
export const MAX_FILES_PER_OPERATION = 100;
/** 記録しない操作ID（履歴・上限で外したもの）を覚えておく上限。 */
const MAX_SKIPPED_IDS = 10_000;

/** 名前で秘密情報とみなすファイル。本文を保存しない。 */
const SECRET_NAME_PATTERNS: readonly RegExp[] = [
  /^\.env$/i,
  /^\.env\..+$/i,
  /\.(pem|key|p12|pfx|keystore|jks|kdbx|tfstate|tfvars|secret|secrets)$/i,
  /\.tfstate\.backup$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.(npmrc|netrc|pypirc|pgpass|htpasswd|git-credentials)$/i,
  /^credentials(\..+)?$/i,
  /^\.?secrets?(\..+)?$/i,
  /^service[-_]?account.*\.json$/i,
];
const SECRET_DIRS = new Set(['.ssh', '.gnupg', '.aws', '.docker', '.kube', '.azure', 'gcloud']);

/**
 * 名前の判定用に1要素を正規化する。Windowsは末尾のドット・空白を無視して同じ実体へ解決するため
 * （`.env.`・`.git `）、落としてから比べる。
 */
function normalizePart(part: string): string {
  return part.replace(/[. ]+$/u, '').toLowerCase();
}

function classifyParts(parts: readonly string[]): ExcludeReason | undefined {
  // 代替データストリーム（`a::$DATA`）・ドライブ指定は名前の判定をすり抜けるため読まない
  if (parts.some((p) => p.includes(':'))) return 'unreadable';
  const normalized = parts.map(normalizePart);
  if (normalized.some((p) => p === '.git')) return 'managed';
  const name = normalized[normalized.length - 1] ?? '';
  if (
    normalized.some((p) => SECRET_DIRS.has(p)) ||
    SECRET_NAME_PATTERNS.some((re) => re.test(name))
  ) {
    return 'secret';
  }
  return undefined;
}

export type ReadResult =
  | { kind: 'file'; bytes: Buffer }
  | { kind: 'absent' }
  | { kind: 'excluded'; reason: ExcludeReason };

/** `relative`が親の外を指すか。`..foo`のような名前は外ではない。 */
function isOutside(relative: string): boolean {
  return (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  );
}

/** 作業ディレクトリからの相対表記。範囲外は渡された表記のまま返す。 */
export function displayPath(cwd: string, value: string): string {
  const relative = path.relative(path.resolve(cwd), path.resolve(cwd, value));
  return isOutside(relative) ? value : relative;
}

const OPEN_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

/**
 * 除外規則を先に当ててから読む。本文を読むのは規則を通った通常ファイルだけ。
 *
 * 検査と読み取りの間に末尾をリンクやFIFOへ差し替えられても範囲外を読まないよう、
 * `O_NOFOLLOW`で開いたfdを`fstat`で確かめてから読み、最後に実パスが範囲内かを確かめ直す
 * （Windowsでは`O_NOFOLLOW`が効かず、ジャンクションは`isSymbolicLink`で判らないため）。
 */
export function readForCheckpoint(cwd: string, value: string): ReadResult {
  const base = path.resolve(cwd);
  const relative = path.relative(base, path.resolve(base, value));
  if (isOutside(relative)) return { kind: 'excluded', reason: 'outside' };
  const parts = relative.split(path.sep);
  const named = classifyParts(parts);
  if (named) return { kind: 'excluded', reason: named };
  let root: string;
  try {
    root = fs.realpathSync.native(base);
  } catch {
    return { kind: 'excluded', reason: 'unreadable' };
  }
  let current = root;
  try {
    for (const part of parts) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) return { kind: 'excluded', reason: 'link' };
      if (!stat.isFile() && !stat.isDirectory()) return { kind: 'excluded', reason: 'unreadable' };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'excluded', reason: 'unreadable' };
  }
  let fd: number;
  try {
    fd = fs.openSync(current, OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'absent' };
    // O_NOFOLLOWで末尾がリンクに差し替わっていたときはELOOP
    return { kind: 'excluded', reason: code === 'ELOOP' ? 'link' : 'unreadable' };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { kind: 'excluded', reason: 'unreadable' };
    // ハードリンクは範囲外の実体と本文を共有しうるため、リンクと同じく除く
    if (stat.nlink !== 1) return { kind: 'excluded', reason: 'link' };
    if (stat.size > MAX_CHECKPOINT_FILE_BYTES) return { kind: 'excluded', reason: 'large' };
    const realRelative = path.relative(root, fs.realpathSync.native(current));
    if (isOutside(realRelative)) return { kind: 'excluded', reason: 'link' };
    const realNamed = classifyParts(realRelative.split(path.sep));
    if (realNamed) return { kind: 'excluded', reason: realNamed };
    const bytes = readUpTo(fd, MAX_CHECKPOINT_FILE_BYTES + 1);
    if (bytes.length > MAX_CHECKPOINT_FILE_BYTES) return { kind: 'excluded', reason: 'large' };
    if (bytes.includes(0)) return { kind: 'excluded', reason: 'binary' };
    return { kind: 'file', bytes };
  } catch {
    return { kind: 'excluded', reason: 'unreadable' };
  } finally {
    fs.closeSync(fd);
  }
}

function readUpTo(fd: number, limit: number): Buffer {
  const buffer = Buffer.alloc(limit);
  let offset = 0;
  while (offset < limit) {
    const read = fs.readSync(fd, buffer, offset, limit - offset, offset);
    if (read === 0) break;
    offset += read;
  }
  return buffer.subarray(0, offset);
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

  /**
   * 本文を預けて復元点に足す。無ければ作る。返すのは各本文のハッシュ（入力と同じ順）。
   * 上限を超えたら古い復元点から外すが、いま足した復元点は外さない。
   */
  add(checkpointId: string, files: readonly Buffer[], now: number): string[] {
    const checkpoint = this.checkpoints.get(checkpointId) ?? { createdAt: now, hashes: [] };
    this.checkpoints.set(checkpointId, checkpoint);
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
      checkpoint.hashes.push(hash);
      return hash;
    });
    this.sweep(now, checkpointId);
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
    this.sweep(now);
    return this.checkpoints.has(checkpointId);
  }

  read(hash: string): Buffer | undefined {
    const blob = this.blobs.get(hash);
    return blob ? Buffer.from(blob.bytes) : undefined;
  }

  get usage(): { bytes: number; blobs: number; checkpoints: number } {
    return { bytes: this.totalBytes, blobs: this.blobs.size, checkpoints: this.checkpoints.size };
  }

  /** 期限切れと、合計の上限を超えた分を古い順に外す。`keep`は期限内なら外さない。 */
  sweep(now: number, keep?: string): void {
    for (const [id, checkpoint] of this.checkpoints) {
      const expired = now - checkpoint.createdAt > this.limits.ttlMs;
      if (!expired && this.totalBytes <= this.limits.maxBytes) break;
      if (id === keep && !expired) continue;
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
  /** この時点で保存した本文の合計。 */
  bytes: number;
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
  /** 本文を足す前に復元点が手放されていた。前回分の本文はもう無い。 */
  lost: boolean;
}

/** 記録器が見る会話の状態。 */
export interface CheckpointSource {
  readonly items: readonly ChatItem[];
  /** ターンが進行中か。進行中でないときに初めて見た終了済みの項目は履歴として記録しない。 */
  readonly busy: boolean;
}

/** 1操作の前後の状態。表示用パス → 本文のハッシュ（存在しなければ`null`）。 */
export interface OperationState {
  view: CheckpointView;
  before: ReadonlyMap<string, string | null>;
  after: ReadonlyMap<string, string | null>;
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
  /** 記録しない操作ID。履歴にあった項目と、上限・失敗で外した項目。 */
  private readonly skipped = new Set<string>();
  private readonly prefix = `c${++conversationSeq}`;
  private lastItems: readonly ChatItem[] | undefined;
  private lastCwd: string | undefined;
  /** 次の観測で走査を始める位置。未完了の操作のうち最も前の位置か、前回の末尾。 */
  private scanFrom = 0;
  private primed = false;
  private lastBusy = false;

  constructor(
    private readonly store: CheckpointStore = sharedCheckpointStore,
    private readonly maxOperations = MAX_CHECKPOINT_OPERATIONS,
  ) {}

  /**
   * 状態の更新ごとに呼ぶ。実行中の項目を初めて見たら操作前、終わったら操作後を保存する。
   * 初回の観測で既にある項目と、ターンの外で初めて見た終了済みの項目（履歴の読み込み）は記録しない。
   * 走査は未完了の操作と新しい項目に絞る。項目ごとの失敗は残りを止めず、文言にして返す。
   */
  observe(cwd: string, source: CheckpointSource, now: number): string[] {
    const { items } = source;
    if (cwd !== this.lastCwd) {
      // 作業ディレクトリが変わったら、別の場所の記録として作り直す
      if (this.lastCwd !== undefined) this.reset();
      this.lastCwd = cwd;
    }
    if (items === this.lastItems) return [];
    const previousFirstId = this.lastItems?.[0]?.id;
    if (previousFirstId !== undefined && items[0]?.id !== previousFirstId) {
      // 先頭が変わり、前の先頭も見当たらない: 別の会話へ差し替わった（同じ作業ディレクトリでのスレッド切替など）
      if (!items.some((i) => i.id === previousFirstId)) this.reset();
    }
    // 項目が減ったか先頭が変わったとき（消去・差し替え・前への追加）は位置が当てにならないので頭から見直す
    const moved =
      this.lastItems !== undefined &&
      (items.length < this.lastItems.length ||
        (previousFirstId !== undefined && items[0]?.id !== previousFirstId));
    this.lastItems = items;
    // 直前の観測まで応答中で、項目が末尾に増えただけなら、ターン終了と同じ更新で現れた編集も今回のターンのものとして扱う
    const busy = source.busy || (this.lastBusy && !moved);
    this.lastBusy = source.busy;
    this.store.sweep(now);
    const errors: string[] = [];
    let nextScan = items.length;
    const start = moved ? 0 : Math.min(this.scanFrom, items.length);
    for (let index = start; index < items.length; index++) {
      const item = items[index] as ChatItem;
      if (item.kind !== 'fileChange' || item.id === '' || this.skipped.has(item.id)) continue;
      const record = this.operations.get(item.id);
      if (record?.after !== undefined) continue;
      const running = isRunningStatus(item.status);
      if (!this.primed || (!record && !running && !busy)) {
        this.skip(item.id);
        continue;
      }
      try {
        this.observeItem(cwd, item, record, running, now);
      } catch (error) {
        this.discard(item.id);
        errors.push(`${item.id}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (this.operations.get(item.id)?.after === undefined) nextScan = Math.min(nextScan, index);
    }
    this.scanFrom = nextScan;
    this.primed = true;
    return errors;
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
      record = {
        paths: new Map(),
        excluded: new Map(),
        noBefore: phase === 'after',
        applied: false,
        lost: false,
      };
      this.operations.set(operationId, record);
      this.trim();
    }
    const added: [string, string][] = [];
    for (const p of paths) {
      const shown = displayPath(cwd, p);
      if (record.paths.has(shown)) continue;
      // 操作前に知らなかったパスは前の状態を持っていない
      if (phase === 'after') record.noBefore = true;
      record.paths.set(shown, p);
      added.push([shown, p]);
    }
    if (phase === 'after') record.applied = applied;
    const checkpointId = `${this.prefix}:${operationId}:${phase}`;
    const previous = phase === 'before' ? record.before : record.after;
    if (previous && previous.bytes > 0 && !this.store.isRetained(previous.checkpointId, now)) {
      record.lost = true;
    }
    const phaseRecord = previous ?? { checkpointId, at: now, saved: new Map(), bytes: 0 };
    const known = record.paths.size - added.length;
    // 操作前と2回目以降の操作後は足した分だけを読む。初回の操作後は全パスを読み直す
    const incremental = phase === 'before' || previous !== undefined;
    const targets = incremental ? added : [...record.paths];
    const excluded: ExcludedPath[] = [];
    const exclude = (shown: string, reason: ExcludeReason): void => {
      record.excluded.set(shown, reason);
      excluded.push({ path: shown, reason });
    };
    const bodies: Buffer[] = [];
    const bodyPaths: string[] = [];
    targets.forEach(([shown, raw], index) => {
      // 足した分だけを読むときは、既に知っているパスの数を足して上限と比べる
      if ((incremental ? known + index : index) >= MAX_FILES_PER_OPERATION) {
        exclude(shown, 'unreadable');
        return;
      }
      const result = readForCheckpoint(cwd, raw);
      if (result.kind === 'excluded') {
        exclude(shown, result.reason);
      } else if (result.kind === 'absent') {
        phaseRecord.saved.set(shown, null);
      } else if (phaseRecord.bytes + result.bytes.length > MAX_CHECKPOINT_PHASE_BYTES) {
        exclude(shown, 'large');
      } else {
        phaseRecord.bytes += result.bytes.length;
        bodies.push(result.bytes);
        bodyPaths.push(shown);
      }
    });
    // 前回分が手放されていたら、足しても復元点として揃わないので保存しない
    if (!record.lost && bodies.length > 0) {
      const hashes = this.store.add(checkpointId, bodies, now);
      bodyPaths.forEach((p, i) => phaseRecord.saved.set(p, hashes[i] ?? null));
    }
    if (phase === 'before') record.before = phaseRecord;
    else record.after = phaseRecord;
    return {
      checkpointId,
      hashes: [...phaseRecord.saved].map(([p, hash]) => ({ path: p, hash })),
      excluded,
      complete: this.viewOf(record, now).complete,
    };
  }

  /** 画面に出す1操作分の要約。記録の無い操作は`undefined`。 */
  viewFor(operationId: string, now: number): CheckpointView | undefined {
    const record = this.operations.get(operationId);
    return record ? this.viewOf(record, now) : undefined;
  }

  /** 復元に使う、操作前後のハッシュ（Issue #2429）。記録の無い操作は`undefined`。 */
  stateOf(operationId: string, now: number): OperationState | undefined {
    const record = this.operations.get(operationId);
    if (!record) return undefined;
    return {
      view: this.viewOf(record, now),
      before: record.before?.saved ?? new Map(),
      after: record.after?.saved ?? new Map(),
    };
  }

  /** 預けた本文。手放した後は`undefined`。 */
  bodyOf(hash: string): Buffer | undefined {
    return this.store.read(hash);
  }

  dispose(): void {
    for (const record of this.operations.values()) this.releaseRecord(record);
    this.operations.clear();
  }

  private observeItem(
    cwd: string,
    item: ChatItem,
    record: OperationRecord | undefined,
    running: boolean,
    now: number,
  ): void {
    const paths = fileChangePathsOf(item);
    if (running) {
      const missing = paths.filter((p) => !record?.paths.has(displayPath(cwd, p)));
      if (!record || missing.length > 0) this.snapshotChange(cwd, item.id, missing, 'before', now);
    } else {
      this.snapshotChange(cwd, item.id, paths, 'after', now, item.status === 'completed');
    }
  }

  private reset(): void {
    this.dispose();
    this.skipped.clear();
    this.lastItems = undefined;
    this.scanFrom = 0;
    this.primed = false;
    this.lastBusy = false;
  }

  private viewOf(record: OperationRecord, now: number): CheckpointView {
    const files = [...record.paths.keys()].map((p) => {
      const reason = record.excluded.get(p);
      return reason ? { path: p, reason } : { path: p };
    });
    const retained =
      !record.lost &&
      [record.before, record.after].every(
        (phase) =>
          phase === undefined ||
          phase.bytes === 0 ||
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

  private skip(id: string): void {
    this.skipped.add(id);
    if (this.skipped.size > MAX_SKIPPED_IDS) {
      const oldest = this.skipped.values().next();
      if (oldest.done !== true) this.skipped.delete(oldest.value);
    }
  }

  /** 記録を外し、以後その操作IDは記録しない（上限で外した項目を偽の復元点で作り直さないため）。 */
  private discard(id: string): void {
    const record = this.operations.get(id);
    if (record) this.releaseRecord(record);
    this.operations.delete(id);
    this.skip(id);
  }

  private releaseRecord(record: OperationRecord): void {
    if (record.before) this.store.release(record.before.checkpointId);
    if (record.after) this.store.release(record.after.checkpointId);
  }

  private trim(): void {
    while (this.operations.size > this.maxOperations) {
      const oldest = this.operations.keys().next();
      if (oldest.done === true) return;
      this.discard(oldest.value);
    }
  }
}

/** 全ファイルで操作前と操作後が同じなら、読む前に書き換わっていた疑いがある。 */
function isLateBefore(before: PhaseRecord, after: PhaseRecord): boolean {
  if (before.saved.size === 0) return false;
  for (const [p, hash] of before.saved) {
    if (after.saved.get(p) !== hash) return false;
  }
  return true;
}
