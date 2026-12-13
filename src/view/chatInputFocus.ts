import * as vscode from 'vscode';

// 遅れて届いた別パネルのblurで、現在の入力状態を解除しない。
let owner: vscode.WebviewPanel | undefined;

export function trackChatInputFocus(panel: vscode.WebviewPanel): void {
  let focused = false;
  function update() {
    if (focused && panel.active && panel.visible) {
      if (owner === panel) return;
      owner = panel;
    } else {
      if (owner !== panel) return;
      owner = undefined;
    }
    void vscode.commands.executeCommand('setContext', 'agent.chatInputFocus', owner !== undefined);
  }
  panel.webview.onDidReceiveMessage((message: unknown) => {
    if (!message || typeof message !== 'object' || !('type' in message)) return;
    if (
      message.type !== 'chatInputFocus' ||
      !('focused' in message) ||
      typeof message.focused !== 'boolean'
    )
      return;
    focused = message.focused;
    update();
  });
  panel.onDidChangeViewState(() => {
    if (!panel.visible) focused = false;
    update();
  });
  panel.onDidDispose(() => {
    focused = false;
    update();
  });
}
