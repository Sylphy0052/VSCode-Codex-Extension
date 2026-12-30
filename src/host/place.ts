import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import * as vscode from 'vscode';
import type { WindowPlace } from '../core/windows';

/** 新しい会話の作業場。見ているファイルのフォルダーを優先する。 */
export function currentFolder(): string | undefined {
  const active = vscode.window.activeTextEditor?.document.uri;
  const folder =
    (active === undefined ? undefined : vscode.workspace.getWorkspaceFolder(active)) ??
    vscode.workspace.workspaceFolders?.[0];
  return folder?.uri.fsPath;
}

/** 今のタブを隠さずに会話を開く列。左の列を使い、左端なら右へ開く。 */
export function besideOf(panel: vscode.WebviewPanel): vscode.ViewColumn {
  const column = panel.viewColumn ?? vscode.ViewColumn.One;
  return column > 1 ? column - 1 : vscode.ViewColumn.Beside;
}

/** このウィンドウが開いているフォルダーと、前に出すときに開くURI。 */
export function windowPlace(): WindowPlace {
  const { workspaceFolders = [], workspaceFile } = vscode.workspace;
  // 保存していないワークスペースは、開き直せない
  const target = workspaceFile ?? workspaceFolders[0]?.uri;
  return {
    folders: workspaceFolders.map(({ uri }) => uri.fsPath),
    ...(target === undefined || target.scheme === 'untitled' ? {} : { target: target.toString() }),
  };
}

/** そのフォルダーを開いているウィンドウを前に出す。出せなければfalse。VS Codeは、同じフォルダーを2つのウィンドウで開かない。 */
export function focusWindow(target: string | undefined): boolean {
  if (target === undefined) return false;
  const uri = vscode.Uri.parse(target);
  // 行き先はファイルから読むので、このウィンドウと同じ機械の物だけを開く
  const own = vscode.workspace.workspaceFolders?.[0]?.uri;
  const isTrusted =
    own === undefined
      ? ['file', 'vscode-remote'].includes(uri.scheme)
      : uri.scheme === own.scheme && uri.authority === own.authority;
  if (!isTrusted) return false;
  void vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
  return true;
}

export function warnUnreadable(count: number): void {
  if (count === 0) return;
  void vscode.window.showWarningMessage(
    `記録が壊れていて読めない会話が${count}件ある。ほかの会話は使える`,
  );
}

export function folderName(path: string | undefined): string {
  return path === undefined ? 'フォルダーを開いていない' : basename(path);
}

/** 今のブランチ。Gitで管理していないか、ブランチの上にいなければundefined。 */
export function readBranch(cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', ['branch', '--show-current'], { cwd, timeout: 5_000 }, (error, stdout) => {
      resolve(error !== null || stdout.trim() === '' ? undefined : stdout.trim());
    });
  });
}
