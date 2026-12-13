import { afterEach, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { trackWebviewInputFocus } from '../../src/view/chatInputFocus';
import { commands, window } from '../mocks/vscode';

function tab() {
  const panel = window.createWebviewPanel('chat', 'chat', 1);
  trackWebviewInputFocus(panel as unknown as vscode.WebviewPanel);
  const focus = (focused: boolean) =>
    panel.webview.simulateMessage({ type: 'chatInputFocus', focused });
  return { panel, focus };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('前のタブから遅れて届いた解除や破棄で入力中のタブの状態を消さない', () => {
  const execute = vi.spyOn(commands, 'executeCommand');
  const first = tab();
  const second = tab();
  first.focus(true);
  second.focus(true);
  first.focus(false);
  first.panel.dispose();
  expect(execute).toHaveBeenLastCalledWith('setContext', 'agent.chatInputFocus', true);
  second.panel.dispose();
  expect(execute).toHaveBeenLastCalledWith('setContext', 'agent.chatInputFocus', false);
});

it('非表示で解除し、再表示後は新たな入力フォーカスの通知を待つ', () => {
  const execute = vi.spyOn(commands, 'executeCommand');
  const { panel, focus } = tab();
  focus(true);
  panel.simulateVisibilityChange(false);
  panel.simulateVisibilityChange(true);
  panel.reveal();
  expect(execute.mock.calls).toEqual([
    ['setContext', 'agent.chatInputFocus', true],
    ['setContext', 'agent.chatInputFocus', false],
  ]);
  focus(true);
  expect(execute).toHaveBeenLastCalledWith('setContext', 'agent.chatInputFocus', true);
  panel.dispose();
});
