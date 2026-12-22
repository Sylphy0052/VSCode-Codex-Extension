/**
 * 選んだ発言の直前へファイルを戻すときの影響を求める（Issue #2429）。
 *
 * 戻す内容は、その発言より後で最初にファイルを変えた操作の、操作前の状態（#2419の復元点）。
 * 1件でも戻せないファイルがあれば`blocked`に理由を入れる。一部だけ戻すと会話と時点がずれるため。
 */

import type { ChatItem } from '../appserver/chatState';
import type { OperationState } from '../chat/workspaceCheckpoints';
import type { RestoreFileView, RestorePoint } from '../webview/missionControl/restoreProtocol';
import { excludeReasonLabel } from '../webview/missionControl/checkpointFormat';
import { hashOf, type CurrentFile } from './files';

/** 戻す1ファイル。`null`は「存在しない」。 */
export interface RestoreTarget {
  path: string;
  /** 一覧を出した時点の内容のハッシュ。書く直前にもう一度比べる。 */
  expected: string | null;
  /** 戻した後の内容。 */
  content: Buffer | null;
}

export interface RestorePlan {
  targets: RestoreTarget[];
  files: RestoreFileView[];
  untracked: number;
  blocked: string[];
}

export interface RestorePlanDeps {
  stateOf(operationId: string): OperationState | undefined;
  bodyOf(hash: string): Buffer | undefined;
  read(path: string): CurrentFile;
}

type RestoreItem = Pick<ChatItem, 'id' | 'kind' | 'status' | 'detail' | 'text'>;

/** ファイルを変えうるが、対象のパスが分からず記録できない種類。 */
const UNTRACKED_KINDS: ReadonlySet<string> = new Set([
  'commandExecution',
  'mcpToolCall',
  'collabAgentToolCall',
]);

const POINT_TEXT_CHARS = 120;
/** 一覧に出す発言の上限（新しい順）。 */
export const MAX_RESTORE_POINTS = 50;

/** 失敗・拒否で終わった操作の状態。Codexは`declined`・`failed`、Claude Codeは`エラー`。 */
const REJECTED_STATUSES: ReadonlySet<string | undefined> = new Set([
  'declined',
  'failed',
  'エラー',
]);

function isRejected(item: Pick<ChatItem, 'status'>): boolean {
  return REJECTED_STATUSES.has(item.status);
}

/** 記録から、ファイルが変わったと分かる。 */
function hasChanged(state: OperationState | undefined): boolean {
  return (
    state !== undefined &&
    [...state.before].some(
      ([path, hash]) => state.after.has(path) && state.after.get(path) !== hash,
    )
  );
}

export function pointText(text: string): string {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line.length > POINT_TEXT_CHARS ? `${line.slice(0, POINT_TEXT_CHARS)}…` : line;
}

/** 戻す先に選べる発言を、新しい順に並べる。 */
export function restorePoints(
  items: readonly RestoreItem[],
  selectable: (messageId: string) => boolean,
): RestorePoint[] {
  const points: RestorePoint[] = [];
  let edits = 0;
  for (let i = items.length - 1; i >= 0 && points.length < MAX_RESTORE_POINTS; i--) {
    const item = items[i] as RestoreItem;
    if (item.kind === 'fileChange' && !isRejected(item)) edits += 1;
    if (item.kind === 'userMessage' && item.id !== '' && selectable(item.id)) {
      points.push({ messageId: item.id, text: pointText(item.text), edits });
    }
  }
  return points;
}

/** 操作が復元に使えない理由。使えるなら空。 */
function operationProblems(item: RestoreItem, state: OperationState | undefined): string[] {
  const name = item.detail.trim() || 'ファイルの変更';
  if (!state) return [`${name}: 変更前の内容が記録されていません`];
  if (state.view.complete) return [];
  switch (state.view.incomplete) {
    case 'excluded':
      return state.view.files
        .filter((file) => file.reason !== undefined)
        .map(
          (file) =>
            `${file.path}: 内容を保存しないファイルです（${excludeReasonLabel(file.reason ?? 'unreadable')}）`,
        );
    case 'expired':
      return [`${name}: 変更前の内容の保持期限か容量の上限を過ぎました`];
    case 'beforeLate':
      return [`${name}: 変更前の内容の記録が間に合わなかった疑いがあります`];
    case 'running':
      return [`${name}: 変更がまだ終わっていません`];
    default:
      return [`${name}: 変更前の内容を記録できませんでした`];
  }
}

export function buildRestorePlan(
  items: readonly RestoreItem[],
  messageId: string,
  deps: RestorePlanDeps,
): RestorePlan {
  const start = items.findIndex((item) => item.kind === 'userMessage' && item.id === messageId);
  if (start < 0) throw new Error('選んだ発言が会話に見つかりません。一覧を取り直してください。');
  const blocked: string[] = [];
  const first = new Map<string, string | null>();
  const last = new Map<string, string | null>();
  let untracked = 0;
  for (const item of items.slice(start)) {
    // 拒否した操作は実行されていない。失敗（`failed`・`エラー`）は途中までの変更がありうるので数える
    if (UNTRACKED_KINDS.has(item.kind) && item.status !== 'declined') untracked += 1;
    if (item.kind !== 'fileChange') continue;
    const state = deps.stateOf(item.id);
    const problems = operationProblems(item, state);
    if (problems.length > 0 || !state) {
      // 失敗・拒否された操作は、変えたと分かるとき以外はファイルを変えていないとみなす
      if (!isRejected(item) || hasChanged(state)) blocked.push(...problems);
      continue;
    }
    for (const [path, hash] of state.before) if (!first.has(path)) first.set(path, hash);
    for (const [path, hash] of state.after) last.set(path, hash);
  }

  const targets: RestoreTarget[] = [];
  const files: RestoreFileView[] = [];
  for (const [path, hash] of first) {
    const content = hash === null ? null : deps.bodyOf(hash);
    if (content === undefined) {
      blocked.push(`${path}: 変更前の内容の保持期限か容量の上限を過ぎました`);
      continue;
    }
    const current = deps.read(path);
    if (current.kind === 'unusable') {
      blocked.push(`${path}: ${current.reason}`);
      continue;
    }
    const expected = current.kind === 'absent' ? null : hashOf(current.bytes);
    const changedLater = last.has(path) && last.get(path) !== expected;
    files.push({ path, action: actionOf(hash, expected), changedLater });
    if (hash !== expected) targets.push({ path, expected, content });
  }
  return { targets, files, untracked, blocked: [...new Set(blocked)] };
}

function actionOf(target: string | null, current: string | null): RestoreFileView['action'] {
  if (target === current) return 'same';
  if (target === null) return 'delete';
  return current === null ? 'create' : 'write';
}
