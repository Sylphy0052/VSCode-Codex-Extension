// 通常タブには関数のソースを埋め込むため、外部の値に依存させない。
interface FocusEvents {
  addEventListener(type: string, listener: () => void): void;
}

export function observeChatInputFocus(
  doc: FocusEvents & {
    hasFocus(): boolean;
    activeElement: { matches(selector: string): boolean } | null;
  },
  win: FocusEvents,
  api: { postMessage(message: unknown): void },
): void {
  let focused = false;
  function update() {
    const next =
      doc.hasFocus() &&
      doc.activeElement?.matches(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
      ) === true;
    if (focused === next) return;
    focused = next;
    api.postMessage({ type: 'chatInputFocus', focused });
  }
  doc.addEventListener('focusin', update);
  doc.addEventListener('focusout', update);
  win.addEventListener('focus', update);
  win.addEventListener('blur', update);
}

// インラインスクリプトには取得済みのVS Code APIを渡す。
export const CHAT_INPUT_FOCUS_SOURCE = `(${observeChatInputFocus.toString()})(document, window, vscode);`;
