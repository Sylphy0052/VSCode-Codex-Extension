import * as vscode from 'vscode';

const LOGIN_TERMINAL_NAME = 'Agent Sessions: ログイン';

/**
 * ブラウザでの操作が必要なログインをターミナルへ委ねる（issue #29）。
 *
 * コマンドは入力するだけで**自動実行はしない**（`sendText` の第2引数を `false` にする）。
 * ユーザーがコマンドを目で確認し、自分でEnterを押して初めて実行される。
 * 前のターミナルを使い回すと、入力途中の文字列や実行中のログインの後ろへ連結されて
 * 別のコマンドになりうるため、毎回新しいターミナルを開く（Issue #2427）。
 */
export function typeLoginCommand(command: string): void {
  const terminal = vscode.window.createTerminal(LOGIN_TERMINAL_NAME);
  terminal.show();
  terminal.sendText(command, false);
}
