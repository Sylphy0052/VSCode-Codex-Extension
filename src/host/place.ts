import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import * as vscode from 'vscode';

/** 新しい会話の作業場。見ているファイルのフォルダーを優先する。 */
export function currentFolder(): string | undefined {
  const active = vscode.window.activeTextEditor?.document.uri;
  const folder =
    (active === undefined ? undefined : vscode.workspace.getWorkspaceFolder(active)) ??
    vscode.workspace.workspaceFolders?.[0];
  return folder?.uri.fsPath;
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
