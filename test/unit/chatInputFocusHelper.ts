import { JSDOM } from 'jsdom';
import { expect, vi } from 'vitest';
import { commands, type FakeWebviewPanel } from '../mocks/vscode';

export function checkChatInputFocus(panel: FakeWebviewPanel, selector: string): void {
  const { window } = new JSDOM(panel.webview.html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const execute = vi.spyOn(commands, 'executeCommand');
  const postMessage = vi.fn((message: unknown) => panel.webview.simulateMessage(message));
  try {
    Object.assign(window, {
      acquireVsCodeApi: () => ({ postMessage }),
      ResizeObserver: class {
        observe() {}
      },
    });
    window.eval(window.document.querySelector('script')!.textContent!);
    const input = window.document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    input.closest<HTMLElement>('[hidden]')?.removeAttribute('hidden');
    input.value = '書きかけの指示';
    postMessage.mockClear();
    input.focus();
    expect(execute).toHaveBeenLastCalledWith('setContext', 'agent.chatInputFocus', true);
    input.blur();
    expect(execute).toHaveBeenLastCalledWith('setContext', 'agent.chatInputFocus', false);
    expect(postMessage.mock.calls).toEqual([
      [{ type: 'chatInputFocus', focused: true }],
      [{ type: 'chatInputFocus', focused: false }],
    ]);
    expect(input.value).toBe('書きかけの指示');
  } finally {
    execute.mockRestore();
    window.close();
  }
}
