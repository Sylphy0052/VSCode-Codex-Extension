import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { realpathSync } from 'node:fs';
import { attributeToRoot } from '../session/rootGrants';
import { redactCredentials } from '../secondOpinion/redact';

/**
 * 日報/週報システムへ渡す作業記録の1レコード。
 *
 * 形式は `~/.claude/scripts/daily/collect.py` の追記バッファ規約に合わせてある
 * （`ts` / `source` / `cwd` / `text` / `session_id` / `kind` を読む）。フィールド名を変えると
 * 日報側が黙って取りこぼすため、collect.py と対で変更すること。未知フィールドは
 * collect.py 側が無視できるため、フィールドの追加自体は安全。
 */
export type ActivitySource = 'codex' | 'claude-code';

/** `prompt` はユーザー発言、`result` はターン完了時のアシスタントの成果。 */
export type ActivityKind = 'prompt' | 'result';

export interface ActivityRecord {
  /** ISO8601（ローカルオフセット付き）。 */
  ts: string;
  source: ActivitySource;
  cwd: string;
  /**
   * 1行要約。本文の空白を畳んで先頭 {@link SUMMARY_MAX_LEN} 文字までを残し、資格情報らしき
   * 値は伏せてある（Issue #1169）。会話本文をこれ以上残さない。
   */
  text: string;
  /** 収集元の区別。この拡張機能から出たものは常に 'vscode'。 */
  ref: string;
  /** セッションを一意に識別するid（Codex: thread id、Claude: session id）。 */
  session_id: string;
  kind: ActivityKind;
}

export interface BuildActivityRecordInput {
  now: Date;
  /** `Date.prototype.getTimezoneOffset()` と同じ符号（JSTなら -540）。 */
  timeZoneOffsetMinutes: number;
  source: ActivitySource;
  cwd: string;
  sessionId: string;
  kind: ActivityKind;
  /**
   * `kind: 'prompt'` はユーザー発言そのもの。
   * `kind: 'result'` はアシスタントの最終応答テキスト（1行化・編集ファイル付記は本関数が行う）。
   */
  text: string;
  /** `kind: 'result'` のときだけ使う。そのターンで編集したファイルパス。 */
  editedFiles?: readonly string[];
  /**
   * 会話に追加したリポジトリのルート（Issue #2420）。編集ファイルがここにあるときは、同名ファイルを
   * 取り違えないよう`<リポジトリ名>:<相対パス>`で示す。
   */
  roots?: readonly string[];
}

/** collect.py の SUMMARY_MAX_LEN と揃える。 */
export const SUMMARY_MAX_LEN = 200;

/** 編集ファイルの列挙上限。超過分は件数だけ `+N` で示す。 */
export const MAX_EDITED_FILES = 5;

const REF = 'vscode';

/**
 * 記録できないものは undefined を返す（呼び出し側は何も書かない）。
 * cwd と sessionId が無いと日報・収集側の重複排除が成立しないため、本文と同じく必須にする。
 */
export function buildActivityRecord(input: BuildActivityRecordInput): ActivityRecord | undefined {
  const cwd = input.cwd.trim();
  const sessionId = input.sessionId.trim();
  if (cwd === '' || sessionId === '') {
    return undefined;
  }

  // 伏せるのは切り詰めの前。切り詰めてからでは、200文字の境界で途切れた値がどのルールにも
  // 当たらず原文の断片が残る。このバッファは通常の出力ログ（`maskForLog`）を通らず別の
  // ファイルへ残るため、外部送信経路と同じ `redactCredentials` をここで掛ける（Issue #1169）
  const redacted = redactCredentials(input.text).text;
  const text =
    input.kind === 'result'
      ? buildResultText(redacted, input.editedFiles ?? [], cwd, input.roots ?? [])
      : summarize(redacted);
  if (text === '') {
    return undefined;
  }

  return {
    ts: formatLocalIso(input.now, input.timeZoneOffsetMinutes),
    source: input.source,
    cwd,
    text,
    ref: REF,
    session_id: sessionId,
    kind: input.kind,
  };
}

export function serializeActivityRecord(record: ActivityRecord): string {
  return `${JSON.stringify(record)}\n`;
}

/** バッファは暦日ごとに1ファイル。深夜0時以降は翌日分として扱う（日報skillと同じ境界）。 */
export function bufferFileName(now: Date, timeZoneOffsetMinutes: number): string {
  const local = shift(now, timeZoneOffsetMinutes);
  return `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}.jsonl`;
}

/** 制御文字と改行を畳んで1行にし、長すぎる本文を切り詰める。 */
function summarize(text: string): string {
  const collapsed = collapseWhitespace(text);
  if (collapsed.length <= SUMMARY_MAX_LEN) {
    return collapsed;
  }
  return `${collapsed.slice(0, SUMMARY_MAX_LEN)}…`;
}

/**
 * 成果行（`kind: 'result'`）の本文を組み立てる。
 *
 * 応答要約と編集ファイル一覧を合わせて200字に収める。編集ファイル一覧のほうが
 * 情報価値が高いため、超過分は応答要約側から先に削る。
 */
function buildResultText(
  responseText: string,
  editedFiles: readonly string[],
  cwd: string,
  roots: readonly string[],
): string {
  const suffix = formatEditedFilesSuffix(editedFiles, cwd, roots);
  const collapsed = collapseWhitespace(responseText);
  if (collapsed === '' && suffix === '') {
    return '';
  }

  const budget = Math.max(0, SUMMARY_MAX_LEN - suffix.length);
  const combined = `${truncateExact(collapsed, budget)}${suffix}`;
  // 編集ファイル一覧だけで上限を超える極端なケースの保険（通常は起きない）
  return combined.length <= SUMMARY_MAX_LEN ? combined : combined.slice(0, SUMMARY_MAX_LEN);
}

/** ` [edit: a.ts, b.ts +N]` の形にする。編集が無ければ空文字。 */
function formatEditedFilesSuffix(
  editedFiles: readonly string[],
  cwd: string,
  roots: readonly string[],
): string {
  if (editedFiles.length === 0) {
    return '';
  }
  const grants = roots.map((root) => ({ realPath: realOrSelf(root) }));
  const relativePaths = editedFiles.map((path) => toWorkspaceRelative(path, cwd, grants));
  const shown = relativePaths.slice(0, MAX_EDITED_FILES);
  const overflow = relativePaths.length - shown.length;
  const overflowSuffix = overflow > 0 ? ` +${overflow}` : '';
  return ` [edit: ${shown.join(', ')}${overflowSuffix}]`;
}

/**
 * 追加ルートの中なら`<リポジトリ名>:<ルートからの相対パス>`、cwd配下ならcwdからの相対パスにする。
 * どちらでもなければbasenameにする。`grants`は追加ルートの実パス（呼び出し側で1回だけ解決する）。
 */
function toWorkspaceRelative(
  filePath: string,
  cwd: string,
  grants: readonly { realPath: string }[],
): string {
  const trimmed = filePath.trim();
  if (trimmed === '' || !isAbsolute(trimmed)) {
    return trimmed;
  }
  // 追加したリポジトリの中なら、リポジトリ名を付けて帰属を示す。入れ子は最長一致
  const owner = attributeToRoot(trimmed, grants);
  if (owner !== undefined) {
    // 帰属と同じく実パスで相対化する（リンク経由の報告でも`..`を含む表記にしない）
    const real = join(realOrSelf(dirname(trimmed)), basename(trimmed));
    const inside = relative(owner.realPath, real);
    // ルート自身を指すときは`.`
    return `${basename(owner.realPath)}:${inside === '' ? '.' : inside}`;
  }
  const rel = relative(cwd, trimmed);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    return basename(trimmed);
  }
  return rel;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** `summarize` と違い、末尾の省略記号を含めて必ず `max` 文字以内に収める。 */
function truncateExact(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  if (max <= 0) {
    return '';
  }
  if (max === 1) {
    return '…';
  }
  return `${text.slice(0, max - 1)}…`;
}

function formatLocalIso(now: Date, timeZoneOffsetMinutes: number): string {
  const local = shift(now, timeZoneOffsetMinutes);
  const date = `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`;
  const time = `${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}`;
  return `${date}T${time}${formatOffset(timeZoneOffsetMinutes)}`;
}

/** getTimezoneOffset は「UTC - ローカル」の分数なので、引くとローカル時刻になる。 */
function shift(now: Date, timeZoneOffsetMinutes: number): Date {
  return new Date(now.getTime() - timeZoneOffsetMinutes * 60_000);
}

function formatOffset(timeZoneOffsetMinutes: number): string {
  const total = -timeZoneOffsetMinutes;
  const sign = total < 0 ? '-' : '+';
  const abs = Math.abs(total);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}
