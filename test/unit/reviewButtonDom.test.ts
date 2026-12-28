import { JSDOM } from 'jsdom';
import { expect, it, vi } from 'vitest';
import { APPROVAL_LEVEL_CYCLE } from '../../src/provider/approvalLevel';
import { renderShell } from '../../src/view/chatShared';

it('レビューボタンの送信には、入力欄からの依頼と区別する印が付く（Issue #2340）', () => {
  const html = renderShell(
    { cspSource: 'https://webview.test' } as never,
    {
      agentLabel: 'Claude Code',
      provider: 'claude',
      approvalModes: ['default'],
      approvalCycle: APPROVAL_LEVEL_CYCLE,
      sandboxModes: [],
      showSettings: true,
      review: { mode: 'command', commandName: 'code-review' },
    } as never,
  );
  const { window } = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  try {
    const postMessage = vi.fn();
    Object.assign(window, {
      acquireVsCodeApi: () => ({
        postMessage,
        getState: () => undefined,
        setState: () => undefined,
      }),
    });
    window.eval(window.document.querySelector('script')?.textContent ?? '');
    window.document.getElementById('review')!.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'send',
      text: '/code-review',
      fromButton: true,
    });
  } finally {
    window.close();
  }
});
