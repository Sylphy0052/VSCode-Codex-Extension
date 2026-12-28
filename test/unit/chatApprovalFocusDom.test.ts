import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { APPROVAL_LEVEL_CYCLE } from '../../src/provider/approvalLevel';
import { renderShell } from '../../src/view/chatShared';

/** 承認欄を描き直してもキーボードの現在位置を保つ（Issue #2338）。 */
function boot() {
  const html = renderShell(
    { cspSource: 'https://webview.test' } as never,
    {
      agentLabel: 'Codex',
      provider: 'codex',
      approvalModes: ['untrusted', 'on-request', 'never'],
      approvalCycle: APPROVAL_LEVEL_CYCLE,
      sandboxModes: ['read-only', 'workspace-write', 'danger-full-access'],
      showSettings: true,
      review: { mode: 'quickPick' },
    } as never,
  );
  const { window } = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  Object.assign(window, {
    acquireVsCodeApi: () => ({
      postMessage: () => undefined,
      getState: () => undefined,
      setState: () => undefined,
    }),
  });
  window.eval(window.document.querySelector('script')?.textContent ?? '');
  const show = (approvals: object[]): void => {
    const settings = { models: [], efforts: [], model: '', defaults: {}, profile: '' };
    const state = { items: [], approvals, prompts: [], settings };
    window.dispatchEvent(new window.MessageEvent('message', { data: { type: 'state', state } }));
  };
  const buttons = (requestId: number) => [
    ...window.document.querySelectorAll<HTMLButtonElement>(
      `#approvals [data-request-id="${requestId}"] button`,
    ),
  ];
  return { window, show, buttons };
}

const command = (requestId: number) => ({
  requestId,
  kind: 'command',
  command: 'ls',
  cwd: '/w',
});

describe('承認欄のフォーカス', () => {
  it('描き直しても、同じ承認の同じボタンに残る', () => {
    const view = boot();
    view.show([command(1), command(2)]);
    const before = view.buttons(2)[1]!;
    before.focus();
    view.show([command(1), command(2)]);
    const active = view.window.document.activeElement;
    expect(active).toBe(view.buttons(2)[1]);
    expect(active).not.toBe(before);
    view.window.close();
  });

  it('操作中の承認が消えたら、別の承認のボタンではなく承認欄へ移す', () => {
    const view = boot();
    view.show([command(1), command(2)]);
    view.buttons(1)[0]!.focus();
    view.show([command(2)]);
    expect(view.window.document.activeElement?.id).toBe('approvals');
    view.window.close();
  });
});
