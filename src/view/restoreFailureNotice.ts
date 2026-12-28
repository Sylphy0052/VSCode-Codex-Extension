import * as vscode from 'vscode';

/**
 * 復元の失敗を通知する（Issue #2338）。文にはファイル名やCLIのエラーが入る。通知は
 * `[文字](command:...)`をリンクにするので、その形を崩してから渡す。
 */
export function showRestoreFailure(message: string): void {
  void vscode.window.showErrorMessage(message.replaceAll('](', '] ('));
}
