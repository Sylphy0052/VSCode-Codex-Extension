import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  McHistoryItem,
  McHistorySearchResult,
} from '../../src/webview/missionControl/protocol';

// 履歴の本文検索（Issue #2397）の画面側。部品だけをbundleしてJSDOMの上で動かす
const bundle = buildSync({
  stdin: {
    contents: [
      "import { h, render } from 'preact';",
      "import { useState } from 'preact/hooks';",
      "import { useHistoryBodySearch, HistoryBodySearchStatus, HistoryPreview } from './historySearch';",
      'function Harness(props) {',
      '  const [query, setQuery] = useState(props.query);',
      '  const [items, setItems] = useState(props.items);',
      '  window.__setQuery = setQuery;',
      '  window.__setItems = setItems;',
      '  const { search, more } = useHistoryBodySearch(props.bridge, true, query, items);',
      '  return h("div", null,',
      '    h("ul", null, [...search.hits.values()].map((hit) => h("li", { key: hit.opening }, String(hit.opening) + ":" + hit.excerpt))),',
      '    h(HistoryBodySearchStatus, { search, shortQuery: false, onMore: more }));',
      '}',
      "window.__mount = (bridge, query, items) => render(h(Harness, { bridge, query, items }), document.getElementById('root'));",
      "window.__preview = (text, query, hit) => render(h(HistoryPreview, { text, query, hit }), document.getElementById('root'));",
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '../../src/webview/missionControl'),
    loader: 'tsx',
  },
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
}).outputFiles[0]?.text;

interface Win {
  __mount(bridge: unknown, query: string, items: McHistoryItem[]): void;
  __preview(text: string, query: string, hit: unknown): void;
  __setQuery(query: string): void;
  __setItems(items: McHistoryItem[]): void;
}

function item(generation: number): McHistoryItem {
  return {
    provider: 'claude',
    threadId: 't' + String(generation),
    title: 't' + String(generation),
    repoKey: 'r',
    repoLabel: 'r',
    cwdFull: '/r',
    updatedAt: generation,
    archived: false,
    opening: { windowId: 'w', generation, status: 'unknown', resumable: true },
  };
}

function page(
  generation: number,
  openings: number[],
  extra: Partial<McHistorySearchResult> = {},
): McHistorySearchResult {
  return {
    generation,
    stale: false,
    hits: openings.map((opening) => ({
      opening,
      excerpt: 'hit' + String(opening),
      count: 1,
      offset: 0,
      beyondPreview: false,
    })),
    skipped: [],
    scanned: openings.length,
    total: 10,
    partial: false,
    ...extra,
  };
}

function boot() {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  dom.window.eval(bundle ?? '');
  return { window: dom.window as unknown as Win & Window, doc: dom.window.document };
}

const tick = async (ms = 20): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(ms);
};

describe('useHistoryBodySearch（Issue #2397）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('続きのページを取り寄せ、検索語を変えたら古い応答を捨てる', async () => {
    const pending: {
      query: string;
      cursor: number | undefined;
      generation: number;
      resolve(r: unknown): void;
    }[] = [];
    const bridge = {
      historySearch: (query: string, cursor: number | undefined, generation: number) =>
        new Promise((resolve) => pending.push({ query, cursor, generation, resolve })),
    };
    const { window, doc } = boot();
    window.__mount(bridge, 'old', [item(1), item(2), item(3)]);
    await tick(100);
    expect(pending).toHaveLength(1);
    const first = pending[0]!;
    expect(first).toMatchObject({ query: 'old', cursor: undefined });
    first.resolve({ ok: true, historySearch: page(first.generation, [1], { nextCursor: 2 }) });
    await tick();
    // 続きを自動で取り寄せる
    expect(pending[1]).toMatchObject({ query: 'old', cursor: 2, generation: first.generation });
    window.__setQuery('new');
    await tick(100);
    const fresh = pending.find((p) => p.query === 'new')!;
    expect(fresh.generation).toBeGreaterThan(first.generation);
    // 古い検索の続きの応答が後から届いても混ぜない
    pending[1]!.resolve({ ok: true, historySearch: page(first.generation, [3]) });
    fresh.resolve({ ok: true, historySearch: page(fresh.generation, [2]) });
    await tick();
    expect([...doc.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['2:hit2']);
  });

  it('一覧を取り直したら検索し直し、前の一致を消す', async () => {
    const calls: number[] = [];
    const bridge = {
      historySearch: async (_q: string, _c: number | undefined, generation: number) => {
        calls.push(generation);
        return { ok: true, historySearch: page(generation, calls.length === 1 ? [1] : []) };
      },
    };
    const { window, doc } = boot();
    window.__mount(bridge, 'needle', [item(1)]);
    await tick(100);
    expect(doc.querySelectorAll('li')).toHaveLength(1);
    window.__setItems([item(5)]);
    await tick(100);
    expect(calls).toHaveLength(2);
    expect(doc.querySelectorAll('li')).toHaveLength(0);
  });

  it('続きのページで取り消された一致の抜粋を消し、理由を出す（Issue #2791）', async () => {
    const bridge = {
      historySearch: async (_q: string, cursor: number | undefined, generation: number) => ({
        ok: true,
        historySearch:
          cursor === undefined
            ? page(generation, [1, 2], { nextCursor: 3 })
            : page(generation, [3], {
                revoked: [1],
                skipped: [{ opening: 1, reason: '読めなくなった' }],
              }),
      }),
    };
    const { window, doc } = boot();
    window.__mount(bridge, 'needle', [item(1), item(2), item(3)]);
    await tick(100);
    expect([...doc.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      '2:hit2',
      '3:hit3',
    ]);
    expect(doc.body.textContent).toContain('読めなくなった（1件）');
  });

  it('拡張側で打ち切られたら理由を出して止まる', async () => {
    const bridge = {
      historySearch: async (_q: string, _c: number | undefined, generation: number) => ({
        ok: true,
        historySearch: page(generation, [], { stale: true }),
      }),
    };
    const { window, doc } = boot();
    window.__mount(bridge, 'needle', [item(1)]);
    await tick(100);
    expect(doc.querySelector('[role="alert"]')?.textContent).toContain('一覧が更新された');
  });
});

describe('HistoryPreview（Issue #2397）', () => {
  it('一致を印で囲み、本文で一致した行の一致が表示範囲に無ければ案内する', () => {
    const { window, doc } = boot();
    window.__preview('a Needle b', 'needle', undefined);
    expect([...doc.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['Needle']);
    expect(doc.querySelector('.notice')).toBeNull();
    // 見出しだけで一致した行（本文の一致なし）には案内を出さない
    window.__preview('nothing', 'needle', undefined);
    expect(doc.querySelector('.notice')).toBeNull();
    window.__preview('nothing', 'needle', { opening: 1, beyondPreview: true });
    expect(doc.querySelector('.notice')?.textContent).toContain('範囲（直近の発話）より前');
  });
});
