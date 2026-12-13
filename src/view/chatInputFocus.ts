import * as vscode from 'vscode';

type InputHost = vscode.WebviewPanel | vscode.WebviewView;

// 画面間で通知が前後しても、他の入力欄の状態を上書きしない。
const focusedHosts = new Set<InputHost>();

async function syncInputFocus(): Promise<void> {
  // 再試行時は画面の切り替えを反映した最新の状態を使う。
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const focused = focusedHosts.size > 0;
      await vscode.commands.executeCommand('setContext', 'agent.chatInputFocus', focused);
      return;
    } catch {
      if (attempt === 1) {
        void vscode.window.showWarningMessage(
          '未読通知のキー設定を更新できませんでした。入力欄を選び直し、直らない場合はウィンドウを再読み込みしてください。',
        );
      }
    }
  }
}

export function trackWebviewInputFocus(panel: InputHost): void {
  let focused = false;
  function update() {
    const wasFocused = focusedHosts.size > 0;
    // サイドバーにはactiveがない。入力欄のフォーカスと表示状態で判定する。
    if (focused && panel.visible && (!('active' in panel) || panel.active)) {
      focusedHosts.add(panel);
    } else {
      focusedHosts.delete(panel);
    }
    const isFocused = focusedHosts.size > 0;
    if (wasFocused !== isFocused) void syncInputFocus();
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
