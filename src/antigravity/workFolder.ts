import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import * as vscode from 'vscode';

/**
 * Antigravityの会話を開いてよい作業フォルダーの判定（Issue #2653）。
 *
 * ワークスペースのフォルダーのほかに、この拡張機能が作って記録したworktreeだけを許す。
 * 一覧を作るたびに同期で呼ばれるため、gitは起動しない。
 */

/** 拡張機能が作ったworktreeの実パス（workspaceState）。 */
const WORKTREES_KEY = 'antigravity.worktrees';

type WorktreeState = Pick<vscode.Memento, 'get' | 'update'>;
let state: WorktreeState | undefined;

/** 記録の保存先を決める。起動時に1回呼ぶ。 */
export function useWorktreeState(next: WorktreeState): void {
  state = next;
}

function recorded(): string[] {
  const value = state?.get<unknown>(WORKTREES_KEY);
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** 記録した後にリンクへ差し替えられていれば、実パスが記録と変わる。 */
function isUnchanged(cwd: string): boolean {
  try {
    return realpathSync(cwd) === cwd;
  } catch {
    return false;
  }
}

export function trusted(cwd: string): boolean {
  if (!vscode.workspace.isTrusted) return false;
  const isOpen = vscode.workspace.workspaceFolders?.some(
    (f) => f.uri.scheme === 'file' && f.uri.fsPath === cwd,
  );
  return isOpen === true || (recorded().includes(cwd) && isUnchanged(cwd));
}

export function check(cwd: string): void {
  if (!trusted(cwd)) throw new Error('信頼済みの作業フォルダーを開いてください。');
}

/** 作ったばかりのworktreeを記録し、以後の作業フォルダーに使う実パスを返す。 */
export async function recordWorktree(cwd: string): Promise<string> {
  const real = realpathSync(cwd);
  // 親までのリンクは認め、worktree自体が別の場所へのリンクに差し替わっていれば記録しない
  if (real !== join(realpathSync(dirname(cwd)), basename(cwd)))
    throw new Error('作ったworktreeが別の場所へのリンクに変わっています。');
  // 消えたworktreeの記録はここで落とす
  const kept = recorded().filter((v) => v !== real && isUnchanged(v));
  await state?.update(WORKTREES_KEY, [...kept, real]);
  return real;
}
