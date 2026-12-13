import * as vscode from 'vscode';

type InputHost = vscode.WebviewPanel | vscode.WebviewView;

// 遅れて届いた別パネルのblurで、現在の入力状態を解除しない。
let owner: InputHost | undefined;

export function trackChatInputFocus(panel: InputHost): void {
  let focused = false;
  function update() {
    // サイドバーにはactiveがない。入力欄のフォーカスと表示状態で判定する。
    if (focused && panel.visible && (!('active' in panel) || panel.active)) {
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
    // サイドバーを隠した後に届いた古い通知を再表示時に使わない。
    focused = message.focused && ('active' in panel || panel.visible);
    update();
  });
  function onViewChange() {
    if (!panel.visible) focused = false;
    update();
  }
  if ('onDidChangeViewState' in panel) {
    panel.onDidChangeViewState(onViewChange);
  } else {
    panel.onDidChangeVisibility(onViewChange);
  }
  panel.onDidDispose(() => {
    focused = false;
    update();
  });
}
