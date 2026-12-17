import * as vscode from 'vscode';

const LOGIN_TERMINAL_NAME = 'Agent Sessions: ログイン';

/**
 * ブラウザでの操作が必要なログインをターミナルへ委ねる（issue #29）。
 *
 * コマンドは入力するだけで**自動実行はしない**（`sendText` の第2引数を `false` にする）。
 * ユーザーがコマンドを目で確認し、自分でEnterを押して初めて実行される。
 */
export function typeLoginCommand(command: string): void {
  const existing = vscode.window.terminals.find((t) => t.name === LOGIN_TERMINAL_NAME);
  const terminal = existing ?? vscode.window.createTerminal(LOGIN_TERMINAL_NAME);
  terminal.show();
  terminal.sendText(command, false);
}
