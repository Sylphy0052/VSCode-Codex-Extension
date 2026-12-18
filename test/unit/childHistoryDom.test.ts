import { buildSync } from 'esbuild';
import { JSDOM, type DOMWindow } from 'jsdom';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ChildHistoryMessage, ChildHistoryResult } from '../../src/provider/childHistoryTypes';

/**
 * 「子の作業」から全文を開く読み取り専用の画面（Issue #2438）を、配布物と同じ手順でbundleして
 * JSDOMの上で動かす。開く → 古い発言を足す → 拒否で本文が消える、までを確かめる。
 */
const srcDir = path.resolve(__dirname, '../../src/webview/missionControl');
const bundle = buildSync({
  stdin: {
    contents: `
      import { render, h } from 'preact';
      import { ChildActivitySummary } from './childActivityView';
      const w = window;
      render(
        h(ChildActivitySummary, {
          provider: 'claude',
          conversationKey: 'k1',
          turns: [
            { role: 'tool', text: '', truncated: false, title: 'ツール: Agent: 調査',
              children: [{ id: 'child_A', eventId: 'child_A', root: true, status: 'completed' }] },
          ],
          start: 0,
          onJump: () => undefined,
          bridge: w.__bridge,
          target: { windowId: 'w1', provider: 'claude', threadId: 't1' },
        }),
        document.getElementById('root'),
      );
    `,
    resolveDir: srcDir,
    loader: 'tsx',
  },
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
}).outputFiles[0]?.text;

const msg = (id: string, inParent: boolean): ChildHistoryMessage => ({
  id,
  role: 'agent',
  text: `本文${id}`,
  truncated: false,
  inParent,
});

const latest: ChildHistoryResult = {
  ok: true,
  page: {
    messages: [msg('m2', true), msg('m3', false)],
    nextCursor: 'm2',
    coverage: { start: 2, end: 4, total: 4, omittedReasoning: 1, requestMissing: false },
  },
};
const older: ChildHistoryResult = {
  ok: true,
  page: {
    messages: [msg('m0', false), msg('m1', false)],
    coverage: { start: 0, end: 2, total: 4, omittedReasoning: 1, requestMissing: false },
  },
};

const wait = (ms = 80): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function boot(replies: ChildHistoryResult[]) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    url: 'https://mc.test/',
    pretendToBeVisual: true,
  });
  const window: DOMWindow = dom.window;
  const requests: Array<Record<string, unknown>> = [];
  const queue = [...replies];
  (window as unknown as Record<string, unknown>)['__bridge'] = {
    request: async (_target: unknown, action: Record<string, unknown>) => {
      requests.push(action);
      return { ok: true, childHistory: queue.shift() };
    },
  };
  window.eval(bundle ?? '');
  return { window, requests };
}

function click(window: DOMWindow, selector: string, text?: string): void {
  const nodes = [...window.document.querySelectorAll<HTMLElement>(selector)];
  const target = text === undefined ? nodes[0] : nodes.find((n) => n.textContent?.includes(text));
  if (target === undefined) {
    throw new Error(`見つからない: ${selector} ${text ?? ''}`);
  }
  target.click();
}

const texts = (window: DOMWindow): string[] =>
  [...window.document.querySelectorAll('[data-child-message] .turn-text')].map(
    (n) => n.textContent ?? '',
  );

describe('子の全文の画面（Issue #2438）', () => {
  it('開く → 古い発言を足す → 拒否されると本文が消える', async () => {
    const { window, requests } = boot([
      latest,
      older,
      { ok: false, code: 'denied', reason: '拒否' },
    ]);
    click(window, '.child-activity-open');
    await wait();
    click(window, '.child-history-open');
    await wait();

    expect(window.document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(requests[0]).toMatchObject({ action: 'childHistory', childId: 'child_A' });
    expect(requests[0]).not.toHaveProperty('cursor');
    expect(texts(window)).toEqual(['本文m2', '本文m3']);
    const origins = [...window.document.querySelectorAll('.child-history-origin')].map(
      (n) => n.textContent,
    );
    expect(origins).toEqual(['親にも表示', '子の記録だけ']);
    expect(window.document.body.textContent).toContain('全4件のうち3〜4件目');
    expect(window.document.querySelector('textarea, input')).toBeNull();

    click(window, 'button', '古い発言を読む');
    await wait();
    expect(requests[1]).toMatchObject({ cursor: 'm2' });
    expect(texts(window)).toEqual(['本文m0', '本文m1', '本文m2', '本文m3']);

    click(window, 'button', '最新を読み直す');
    await wait();
    expect(texts(window)).toEqual([]);
    expect(window.document.querySelector('[role="alert"], .error, .notice')).not.toBeNull();
  });

  it('Escで閉じる', async () => {
    const { window } = boot([latest]);
    click(window, '.child-activity-open');
    await wait();
    click(window, '.child-history-open');
    await wait();
    const box = window.document.querySelector('.child-history-box');
    box?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait();
    expect(window.document.querySelector('[role="dialog"]')).toBeNull();
  });
});
