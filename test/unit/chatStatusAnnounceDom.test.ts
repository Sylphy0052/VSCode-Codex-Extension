import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { APPROVAL_LEVEL_CYCLE } from '../../src/provider/approvalLevel';
import { renderShell } from '../../src/view/chatShared';

/** 会話の状態の読み上げと、遅延復元のボタン（Issue #2338）。 */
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
  const show = (extra: object = {}): void => {
    const settings = { models: [], efforts: [], model: '', defaults: {}, profile: '' };
    const state = { items: [], approvals: [], prompts: [], settings, ...extra };
    window.dispatchEvent(new window.MessageEvent('message', { data: { type: 'state', state } }));
  };
  const byId = (id: string) => window.document.getElementById(id)!;
  return { window, show, byId, status: () => byId('chatStatus').textContent };
}

describe('会話の状態の読み上げ', () => {
  it('承認待ちと応答の終了を、変わったときだけ書く', () => {
    const view = boot();
    view.show();
    expect(view.status()).toBe('');
    view.show({ busy: true });
    view.show({ busy: true, approvals: [{ requestId: 1, kind: 'command', command: 'ls' }] });
    expect(view.status()).toBe('承認または回答の待ちが1件あります');
    view.byId('chatStatus').textContent = '書き換えない';
    view.show({ busy: true, approvals: [{ requestId: 1, kind: 'command', command: 'ls' }] });
    expect(view.status()).toBe('書き換えない');
    view.show({ busy: false });
    expect(view.status()).toBe('応答が終了しました');
    view.window.close();
  });

  it('読み込みの失敗は再試行と分かり、押したボタンへ戻る。成功は入力欄へ移る', () => {
    const view = boot();
    const button = view.byId('loadDeferredRestore') as HTMLButtonElement;
    view.show({ restore: { state: 'deferred' } });
    button.focus();
    view.show({ restore: { state: 'loading' } });
    button.blur();
    view.show({ restore: { state: 'failed', message: '接続できない' } });
    expect(button.textContent).toBe('会話を読み込む（再試行）');
    expect(view.status()).toBe('会話を読み込めませんでした: 接続できない');
    expect(view.window.document.activeElement).toBe(button);
    view.show({ restore: { state: 'loading' } });
    button.blur();
    view.show();
    expect(view.status()).toBe('会話を読み込みました');
    expect(view.window.document.activeElement?.id).toBe('input');
    view.window.close();
  });
});
