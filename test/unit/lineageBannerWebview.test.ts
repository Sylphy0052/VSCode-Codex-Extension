import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { renderShell } from '../../src/view/chatShared';

// 会話の上部の帯（Issue #2742）。会話画面のスクリプトをJSDOMで動かす
function boot(provider: 'codex' | 'claude') {
  const html = renderShell({ cspSource: 'https://webview.test' } as never, {
    agentLabel: provider,
    provider,
    approvalModes: [],
    showSettings: false,
    review: { mode: 'quickPick' },
  });
  const { window } = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const posted: unknown[] = [];
  Object.assign(window, {
    acquireVsCodeApi: () => ({
      postMessage: (message: unknown) => posted.push(message),
      getState: () => undefined,
      setState: () => undefined,
    }),
  });
  window.eval(window.document.querySelector('script')?.textContent ?? '');
  const byId = (id: string): HTMLElement => {
    const found = window.document.getElementById(id);
    if (found === null) throw new Error(`#${id}が無い`);
    return found;
  };
  return {
    window,
    posted,
    byId,
    origin: (origin: unknown): void => {
      window.dispatchEvent(
        new window.MessageEvent('message', { data: { type: 'lineageOrigin', origin } }),
      );
    },
  };
}

describe.each(['codex', 'claude'] as const)('%sの会話の上部の帯（Issue #2742）', (provider) => {
  it('前のセッションがあるときだけ出し、世代番号は届いたときだけ出す', () => {
    const view = boot(provider);
    const banner = view.byId('lineageBanner');
    const label = (): string | null => view.byId('lineageGeneration').textContent;
    expect(banner.hidden).toBe(true);
    view.origin({ kind: 'handoff', generation: 3 });
    expect(banner.hidden).toBe(false);
    expect(label()).toBe('3世代目（引き継いだ会話）');
    view.origin({ kind: 'fork' });
    expect(label()).toBe('分岐した会話');
    view.origin(null);
    expect(banner.hidden).toBe(true);
    view.window.close();
  });

  it('前の会話の題名は届いたときだけ、HTMLとして解釈せずに出す（Issue #2810）', () => {
    const view = boot(provider);
    const title = view.byId('lineageParentTitle');
    view.origin({ kind: 'handoff', parentTitle: '<b>#2736</b> 実機確認' });
    expect(title.hidden).toBe(false);
    expect(title.textContent).toBe('前の会話: <b>#2736</b> 実機確認');
    expect(title.title).toBe('<b>#2736</b> 実機確認');
    view.origin({ kind: 'handoff' });
    expect(title.hidden).toBe(true);
    expect(title.textContent).toBe('');
    view.window.close();
  });

  it('2つの入口が、前のセッションと系列全体の行き先を送る', () => {
    const view = boot(provider);
    view.origin({ kind: 'handoff', generation: 2 });
    view.byId('lineageParent').click();
    view.byId('lineageAll').click();
    expect(view.posted.slice(-2)).toEqual([
      { type: 'openLineage', focus: 'parent' },
      { type: 'openLineage', focus: 'current' },
    ]);
    view.window.close();
  });
});
