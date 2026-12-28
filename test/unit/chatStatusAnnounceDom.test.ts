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
  let isActive = true;
  window.document.hasFocus = () => isActive;
  /** エディタなど別の場所へ移る。戻ると`focus`が届く。 */
  const leave = (): void => {
    isActive = false;
  };
  const comeBack = (): void => {
    isActive = true;
    window.dispatchEvent(new window.Event('focus'));
  };
  const byId = (id: string) => window.document.getElementById(id)!;
  // VS Codeの画面では、ボタンを無効にした瞬間にフォーカスが外れる。JSDOMでは残るので合わせる
  const loadButton = byId('loadDeferredRestore') as HTMLButtonElement;
  Object.defineProperty(loadButton, 'disabled', {
    get: () => loadButton.hasAttribute('disabled'),
    set: (disabled: boolean) => {
      if (disabled) loadButton.blur();
      loadButton.toggleAttribute('disabled', disabled);
    },
  });
  return { window, show, byId, leave, comeBack, status: () => byId('chatStatus').textContent };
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

  it('質問の待ちも数え、減ったら残りを伝え、無くなったら消す', () => {
    const view = boot();
    const approvals = [{ requestId: 1, kind: 'command', command: 'ls' }];
    const prompts = [{ requestId: 1, kind: 'userInput', questions: [] }];
    view.show({ busy: true, prompts });
    expect(view.status()).toBe('承認または回答の待ちが1件あります');
    view.show({ busy: true, prompts, approvals });
    expect(view.status()).toBe('承認または回答の待ちが2件あります');
    view.show({ busy: true, approvals });
    expect(view.status()).toBe('承認または回答の待ちは残り1件です');
    view.show({ busy: true });
    expect(view.status()).toBe('');
    view.window.close();
  });

  it('待ちが同じ件数で入れ替わったら、違う文にして伝える', () => {
    const view = boot();
    const waiting = (requestId: number) =>
      view.show({ approvals: [{ requestId, kind: 'command', command: 'ls' }] });
    const seen = [1, 2, 3].map((id) => {
      waiting(id);
      return view.status();
    });
    expect(seen.map((text) => text?.trim())).toEqual(
      Array.from({ length: 3 }, () => '承認または回答の待ちが1件あります'),
    );
    expect(seen[1]).not.toBe(seen[0]);
    expect(seen[2]).not.toBe(seen[1]);
    view.window.close();
  });

  it('読み込む間に別の場所で入力していれば奪わず、戻ってきたら入力欄へ移す', () => {
    const view = boot();
    const button = view.byId('loadDeferredRestore');
    view.show({ restore: { state: 'deferred' } });
    button.focus();
    view.show({ restore: { state: 'loading' } });
    view.leave();
    view.show();
    expect(view.window.document.activeElement?.id).not.toBe('input');
    view.comeBack();
    expect(view.window.document.activeElement?.id).toBe('input');
    view.window.close();
  });

  it('読み込み中に他へ移ったら奪わず、下書きか添付があれば入力欄へは移さない', () => {
    const view = boot();
    const button = view.byId('loadDeferredRestore');
    const input = view.byId('input') as HTMLTextAreaElement;
    const active = () => view.window.document.activeElement?.id;
    const load = () => {
      view.show({ restore: { state: 'deferred' } });
      button.focus();
      view.show({ restore: { state: 'loading' } });
    };
    load();
    view.byId('approvalLevel').focus();
    view.show();
    expect(active()).toBe('approvalLevel');
    input.value = '下書き';
    load();
    view.show();
    expect(active()).toBe('log');
    input.value = '';
    load();
    view.show({ attachments: [{ id: 'a1', name: '図.png' }] });
    expect(active()).toBe('log');
    view.window.close();
  });

  it('読み込みの失敗は再試行と分かり、押したボタンへ戻る。成功は入力欄へ移る', () => {
    const view = boot();
    const button = view.byId('loadDeferredRestore') as HTMLButtonElement;
    view.show({ restore: { state: 'deferred' } });
    button.focus();
    view.show({ restore: { state: 'loading' } });
    view.show({ restore: { state: 'failed', message: '接続できない' } });
    expect(button.textContent).toBe('会話を読み込む（再試行）');
    expect(view.status()).toBe('会話を読み込めませんでした: 接続できない');
    expect(view.window.document.activeElement).toBe(button);
    view.show({ restore: { state: 'loading' } });
    view.show();
    expect(view.status()).toBe('会話を読み込みました');
    expect(view.window.document.activeElement?.id).toBe('input');
    view.window.close();
  });
});
