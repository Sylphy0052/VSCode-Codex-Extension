import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { APPROVAL_LEVEL_CYCLE } from '../../src/provider/approvalLevel';
import { renderShell } from '../../src/view/chatShared';

/** 会話の項目を1件だけ、配布物と同じスクリプトで描く。 */
function renderItem(kind: string, text: string, detail: string): Element {
  const html = renderShell(
    { cspSource: 'https://webview.test' } as never,
    {
      agentLabel: 'Claude',
      provider: 'claude',
      approvalModes: ['default'],
      approvalCycle: APPROVAL_LEVEL_CYCLE,
      sandboxModes: [],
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
  const settings = { models: [], efforts: [], model: '', reasoningEffort: '', defaults: {} };
  const items = [{ id: 'x-1', kind, text, detail, diffs: [] }];
  const state = { items, approvals: [], prompts: [], settings };
  window.dispatchEvent(new window.MessageEvent('message', { data: { type: 'state', state } }));
  const row = [...window.document.querySelectorAll('.item')].at(-1);
  if (row === undefined) {
    throw new Error('項目が描かれていない');
  }
  return row;
}

describe('hookの差し戻しと別のセッションからの連絡の表示（Issue #2833）', () => {
  const TEXT = '**太字** <b>x</b>';

  it.each([
    ['hookFeedback', 'Stop', 'hookの差し戻し'],
    ['peerMessage', '調査用の会話', '別のセッションからの連絡'],
  ])('%sは専用の見出しで、本文を書式として解釈せずに出す', (kind, detail, label) => {
    const row = renderItem(kind, TEXT, detail);
    expect(row.textContent).toContain(label);
    expect(row.textContent).toContain(detail);
    expect(row.textContent).not.toContain('あなた');
    expect(row.querySelector('.body')?.textContent).toBe(TEXT);
    expect(row.querySelector('.body strong, .body b')).toBeNull();
  });

  it('利用者の発言は、今までどおり書式を解釈する', () => {
    const row = renderItem('userMessage', TEXT, '');
    expect(row.textContent).toContain('あなた');
    expect(row.querySelector('.body strong')?.textContent).toBe('太字');
  });
});
