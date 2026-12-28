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
  const buttons = (requestId: number) => [
    ...window.document.querySelectorAll<HTMLButtonElement>(
      `#approvals [data-request-id="${requestId}"] button`,
    ),
  ];
  return { window, show, buttons, leave, comeBack };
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

  it('別の場所で入力している間は奪わず、戻ってきたら同じボタンへ移す', () => {
    const view = boot();
    view.show([command(1), command(2)]);
    view.buttons(2)[1]!.focus();
    view.leave();
    view.show([command(1), command(2)]);
    view.show([command(1), command(2)]);
    expect(view.window.document.activeElement).toBe(view.window.document.body);
    view.comeBack();
    expect(view.window.document.activeElement).toBe(view.buttons(2)[1]);
    view.window.close();
  });

  it('離れている間に中身が変わった承認は、戻ってきてもボタンではなく承認欄へ移す', () => {
    const view = boot();
    view.show([command(1)]);
    view.buttons(1)[0]!.focus();
    view.leave();
    view.show([command(1)]);
    view.show([{ ...command(1), detail: 'rm -r build' }]);
    view.comeBack();
    expect(view.window.document.activeElement?.id).toBe('approvals');
    view.window.close();
  });

  it('戻ってきたときに他の場所を選んでいれば、承認のボタンへ移さない', () => {
    const view = boot();
    view.show([command(1)]);
    view.buttons(1)[0]!.focus();
    view.leave();
    view.show([command(1)]);
    const input = view.window.document.getElementById('input')!;
    input.focus();
    view.comeBack();
    expect(view.window.document.activeElement).toBe(input);
    view.window.close();
  });

  it('番号が同じでも中身が変わった承認のボタンへは戻さない', () => {
    const view = boot();
    view.show([command(1)]);
    view.buttons(1)[0]!.focus();
    view.show([{ ...command(1), detail: 'rm -r build' }]);
    expect(view.window.document.activeElement?.id).toBe('approvals');
    view.window.close();
  });

  it('描き直しても使い回す質問カードでは、同じ要素に残る', () => {
    const view = boot();
    const question = {
      requestId: 3,
      kind: 'askUserQuestion',
      questions: [
        {
          question: 'どちら',
          header: '選択',
          multiSelect: false,
          options: [{ label: 'A' }, { label: 'B' }],
        },
      ],
    };
    view.show([question]);
    const option = view.window.document.querySelector<HTMLElement>('#approvals input')!;
    option.focus();
    view.show([question]);
    expect(view.window.document.activeElement).toBe(option);
    view.window.close();
  });

  it('キーで答えると、ボタンが無効になる前に承認欄へ移る', () => {
    const view = boot();
    view.show([command(1), command(2)]);
    const button = view.buttons(1)[2]!;
    button.focus();
    // キーで押したclickはdetailが0になる
    button.click();
    expect(button.disabled).toBe(true);
    expect(view.window.document.activeElement?.id).toBe('approvals');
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
