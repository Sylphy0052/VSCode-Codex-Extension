import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { activate } from '../../src/extension';

const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as {
  contributes: { commands: { command: string }[] };
};

function start(): Map<string, (...args: unknown[]) => unknown> {
  const context = { extensionUri: vscode.Uri.file('/ext'), subscriptions: [] };
  activate(context as unknown as vscode.ExtensionContext);
  return new Map(
    vi.mocked(vscode.commands.registerCommand).mock.calls.map(([name, run]) => [name, run]),
  );
}

describe('拡張機能の起動', () => {
  beforeEach(() => vi.clearAllMocks());

  it('package.jsonに載せたコマンドを全部登録する', () => {
    const registered = start();
    const declared = manifest.contributes.commands.map((c) => c.command);
    expect([...registered.keys()].sort()).toEqual([...declared].sort());
  });

  it('「新しい会話」は、呼ぶたびに会話のタブを1つ開く', () => {
    const run = start().get('agentSessions.newChat');
    run?.();
    run?.();
    const calls = vi.mocked(vscode.window.createWebviewPanel).mock.calls;
    expect(calls.map(([type, title]) => [type, title])).toEqual([
      ['agentSessions.chat', '新しい会話'],
      ['agentSessions.chat', '新しい会話'],
    ]);
  });

  it('画面から読めるファイルを、画面用の出力だけにする', () => {
    start().get('agentSessions.newChat')?.();
    const options = vi.mocked(vscode.window.createWebviewPanel).mock.calls[0]?.[3];
    expect(options?.localResourceRoots?.map((uri) => uri.fsPath)).toEqual(['/ext/dist/webview']);
  });

  it('画面は、印の付いた自前のスクリプト以外を動かさず、外と通信しない', () => {
    const panel = start().get('agentSessions.newChat')?.() as vscode.WebviewPanel;
    const csp = /Content-Security-Policy" content="([^"]+)"/.exec(panel.webview.html)?.[1] ?? '';
    const nonce = /script-src 'nonce-([^']+)'(;|$)/.exec(csp)?.[1];
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/connect-src|img-src|frame-src/);
    expect(nonce).toBeTruthy();
    expect(panel.webview.html.match(/<script[^>]*>/g)).toEqual([
      `<script nonce="${nonce}" src="https://webview.test/ext/dist/webview/chat.js">`,
    ]);
  });
});
