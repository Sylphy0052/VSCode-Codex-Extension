import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { APPROVAL_LEVEL_CYCLE } from '../../src/provider/approvalLevel';
import { renderShell } from '../../src/view/chatShared';

/** Codexの会話タブの画面を、配布物と同じスクリプトで動かす。 */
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
  const posted: Array<Record<string, unknown>> = [];
  Object.assign(window, {
    acquireVsCodeApi: () => ({
      postMessage: (message: Record<string, unknown>) => posted.push(message),
      getState: () => undefined,
      setState: () => undefined,
    }),
  });
  window.eval(window.document.querySelector('script')?.textContent ?? '');
  const show = (approvalLocked: boolean, extra: Record<string, unknown> = {}): void => {
    const settings = {
      models: [],
      efforts: [],
      model: '',
      reasoningEffort: '',
      approvalMode: 'on-request',
      sandbox: 'workspace-write',
      approvalLevel: 'auto',
      defaults: {},
      profile: '',
      approvalLocked,
    };
    const state = { items: [], approvals: [], prompts: [], settings, ...extra };
    window.dispatchEvent(new window.MessageEvent('message', { data: { type: 'state', state } }));
  };
  const field = (id: string): HTMLSelectElement =>
    window.document.querySelector<HTMLSelectElement>(`#${id}`)!;
  const shiftTab = (): void => {
    window.document.querySelector('#input')!.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  };
  const levelChanges = () => posted.filter((message) => message['type'] === 'approvalLevel');
  return { window, show, field, shiftTab, levelChanges };
}

const FIELDS = ['approvalLevel', 'approvalMode', 'sandbox'];

describe('承認の設定が固定の会話の画面（Issue #2797）', () => {
  it('固定の会話は承認の3欄を選べず、Shift+Tabでも変わらない', () => {
    const view = boot();
    try {
      view.show(true);
      expect(FIELDS.map((id) => view.field(id).disabled)).toEqual([true, true, true]);
      for (const id of FIELDS) expect(view.field(id).title).toContain('固定されています');
      view.shiftTab();
      expect(view.levelChanges()).toEqual([]);
      expect(view.field('approvalLevel').value).toBe('auto');
    } finally {
      view.window.close();
    }
  });

  it('固定でない会話は承認の3欄を選べ、Shift+Tabで次のレベルへ変わる', () => {
    const view = boot();
    try {
      view.show(false);
      expect(FIELDS.map((id) => view.field(id).disabled)).toEqual([false, false, false]);
      for (const id of FIELDS) expect(view.field(id).title).not.toContain('固定されています');
      view.shiftTab();
      expect(view.levelChanges()).toEqual([{ type: 'approvalLevel', level: 'ask' }]);
    } finally {
      view.window.close();
    }
  });
});
