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
          provider: w.__provider,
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

function boot(replies: ChildHistoryResult[], provider = 'claude') {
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
  (window as unknown as Record<string, unknown>)['__provider'] = provider;
  window.eval(bundle ?? '');
  return { window, requests };
}

/** 以後の要求を、`release`を呼ぶまで返さない。 */
function holdReplies(window: DOMWindow) {
  const bridge = (window as unknown as { __bridge: { request: unknown; calls: number } }).__bridge;
  let release: (value: unknown) => void = () => undefined;
  bridge.calls = 0;
  bridge.request = () => {
    bridge.calls += 1;
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  return { bridge, release: (value: unknown) => release(value) };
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

  it('Tabは両端でダイアログの中へ戻り、背後の画面へ抜けない', async () => {
    const { window } = boot([latest]);
    click(window, '.child-activity-open');
    await wait();
    click(window, '.child-history-open');
    await wait();
    const { document } = window;
    const box = document.querySelector<HTMLElement>('.child-history-box');
    const stops = [...(box?.querySelectorAll<HTMLElement>('button, ul') ?? [])];
    const first = stops[0];
    const last = stops[stops.length - 1];
    const tab = (shiftKey: boolean): boolean | undefined =>
      document.activeElement?.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey,
          bubbles: true,
          cancelable: true,
        }),
      );
    expect(document.activeElement).toBe(box);
    expect(tab(true)).toBe(false);
    expect(document.activeElement).toBe(last);
    expect(tab(false)).toBe(false);
    expect(document.activeElement).toBe(first);
    expect(tab(true)).toBe(false);
    expect(document.activeElement).toBe(last);
  });

  it('先頭まで読み込んだ後は一覧が最初のTabの止まり先になり、逆向きでも抜けない', async () => {
    const { window } = boot([older]);
    click(window, '.child-activity-open');
    await wait();
    click(window, '.child-history-open');
    await wait();
    const { document } = window;
    const list = document.querySelector<HTMLElement>('.child-history-list');
    list?.focus();
    expect(document.activeElement).toBe(list);
    list?.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement?.textContent).toContain('閉じる');
  });

  it('古い発言の読み込みに失敗した後の読み直しで、最新の発言の位置へ送る', async () => {
    const { window } = boot([
      latest,
      { ok: false, code: 'failed', reason: '失敗' },
      structuredClone(latest),
    ]);
    click(window, '.child-activity-open');
    await wait();
    click(window, '.child-history-open');
    await wait();
    const list = window.document.querySelector<HTMLElement>('.child-history-list')!;
    Object.defineProperty(list, 'scrollHeight', { value: 500, configurable: true });
    click(window, 'button', '古い発言を読む');
    await wait();
    list.scrollTop = 0;
    click(window, 'button', '最新を読み直す');
    await wait();
    expect(list.scrollTop).toBe(500);
  });

  it('別の場所で入力している間はフォーカスを奪わず、戻ってきたら枠へ戻す', async () => {
    const { window } = boot([latest, older]);
    click(window, '.child-activity-open');
    await wait();
    click(window, '.child-history-open');
    await wait();
    const { document } = window;
    const button = [...document.querySelectorAll<HTMLElement>('button')].find((n) =>
      n.textContent?.includes('古い発言を読む'),
    );
    button?.focus();
    button?.click();
    let focused = false;
    document.hasFocus = () => focused;
    await wait();
    expect(document.activeElement).toBe(document.body);
    focused = true;
    window.dispatchEvent(new window.Event('focus'));
    expect(document.activeElement).toBe(document.querySelector('.child-history-box'));
  });

  it('押したボタンが消えてもフォーカスがダイアログに残り、Escで閉じられる', async () => {
    const { window } = boot([latest, older]);
    click(window, '.child-activity-open');
    await wait();
    click(window, '.child-history-open');
    await wait();
    const { document } = window;
    const button = [...document.querySelectorAll<HTMLElement>('button')].find((n) =>
      n.textContent?.includes('古い発言を読む'),
    );
    button?.focus();
    button?.click();
    await wait();
    expect(document.body.textContent).toContain('記録の先頭');
    expect(document.activeElement).toBe(document.querySelector('.child-history-box'));
    document.activeElement?.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await wait();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('読み込み中に続けて押しても、要求を重ねない', async () => {
    const { window, requests } = boot([latest, older]);
    click(window, '.child-activity-open');
    await wait();
    click(window, '.child-history-open');
    await wait();
    const { bridge, release } = holdReplies(window);
    click(window, 'button', '古い発言を読む');
    await wait();
    click(window, 'button', '読み込み中');
    click(window, 'button', '最新を読み直す');
    await wait();
    expect(requests).toHaveLength(1);
    expect(bridge.calls).toBe(1);
    release({ ok: true, childHistory: older });
    await wait();
    expect(texts(window)).toEqual(['本文m0', '本文m1', '本文m2', '本文m3']);
  });
});

describe('取得できない操作の説明（Issue #2713）', () => {
  it.each([
    ['antigravity', true],
    ['claude', false],
    ['codex', false],
  ])('%sの一覧に出すか: %s', async (provider, isShown) => {
    const { window } = boot([], provider);
    await wait();
    const text = window.document.body.textContent ?? '';
    expect(text).toContain('子の作業');
    expect(text.includes('未取得')).toBe(isShown);
  });
});
