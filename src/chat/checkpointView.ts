/**
 * 復元点（#2419 F127）の画面向けの型と、届いた値の検査。webviewからも読むため、
 * node（fs・crypto）に依存するものはここへ置かない（`tsconfig.webview.json`は`types: []`）。
 */

/** 本文を保存しなかった理由。 */
export type ExcludeReason =
  'outside' | 'link' | 'managed' | 'secret' | 'large' | 'binary' | 'unreadable';

/** 不完全の理由。 */
export type IncompleteReason =
  /** 操作前を観測できなかった（初めて見たときに終わっていた・対象パスが後から判った）。 */
  | 'noBefore'
  /** 操作前として読んだ内容が操作後と同じ。読む前に書き換わっていた疑いがある。 */
  | 'beforeLate'
  /** 本文を保存しなかったファイルがある。 */
  | 'excluded'
  /** 保持期限・上限で本文を手放した。 */
  | 'expired'
  /** まだ操作が終わっていない。 */
  | 'running';

/** 画面へ送る1操作分の復元点。 */
export interface CheckpointView {
  /** 操作前を記録した時刻。無ければ観測できていない。 */
  beforeAt?: number | undefined;
  /** 操作後を記録した時刻。無ければ実行中。 */
  afterAt?: number | undefined;
  files: { path: string; reason?: ExcludeReason | undefined }[];
  complete: boolean;
  incomplete?: IncompleteReason | undefined;
}

const EXCLUDE_REASONS: readonly ExcludeReason[] = [
  'outside',
  'link',
  'managed',
  'secret',
  'large',
  'binary',
  'unreadable',
];
const INCOMPLETE_REASONS: readonly IncompleteReason[] = [
  'noBefore',
  'beforeLate',
  'excluded',
  'expired',
  'running',
];
const MAX_VIEW_FILES = 50;
const MAX_VIEW_PATH_CHARS = 512;

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** 別ウィンドウ・別の版から届いた値の形を確かめる。合わない値は落とす。 */
export function parseCheckpointView(raw: unknown): CheckpointView | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const v = raw as Record<string, unknown>;
  if (!Array.isArray(v.files)) return undefined;
  const files: CheckpointView['files'] = [];
  for (const f of v.files.slice(0, MAX_VIEW_FILES)) {
    if (typeof f !== 'object' || f === null) continue;
    const file = f as Record<string, unknown>;
    if (typeof file.path !== 'string') continue;
    const reason = EXCLUDE_REASONS.find((r) => r === file.reason);
    files.push({
      path: file.path.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').slice(0, MAX_VIEW_PATH_CHARS),
      ...(reason ? { reason } : {}),
    });
  }
  const incomplete = INCOMPLETE_REASONS.find((r) => r === v.incomplete);
  // 完全と言いながら理由・除外が付いている・ファイルが切れている値は、欠落を隠さないよう不完全に落とす
  const cut = v.files.length > MAX_VIEW_FILES;
  const hasExcluded = files.some((f) => f.reason !== undefined);
  const complete = v.complete === true && incomplete === undefined && !cut && !hasExcluded;
  return {
    ...(isTime(v.beforeAt) ? { beforeAt: v.beforeAt } : {}),
    ...(isTime(v.afterAt) ? { afterAt: v.afterAt } : {}),
    files,
    complete,
    ...(complete ? {} : { incomplete: incomplete ?? 'excluded' }),
  };
}
