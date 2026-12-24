import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  McHistoryItem,
  McLineageEdge,
  McLineageEntry,
  McLineageTarget,
} from '../../src/webview/missionControl/protocol';

// 履歴ダイアログの系列の年表（Issue #2742）。ダイアログをbundleしてJSDOMで動かす
const bundle = buildSync({
  stdin: {
    contents: [
      "import { h, render } from 'preact';",
      "import { HistoryDialog } from './lifecycle';",
      "import { refreshAccessKeys, trapTab } from './accessKeys';",
      'window.__refreshAccessKeys = () => refreshAccessKeys(document);',
      "window.__trapTab = (back) => trapTab(document.querySelector('[role=dialog]'), back);",
      'window.__mount = (bridge, initialLineage) => {',
      "  const root = document.getElementById('root');",
      '  render(h(HistoryDialog, { bridge, initialLineage, onClose() {}, onOpened() {}, onShowHandoffs() {} }), root);',
      '};',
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

const id = (n: number): string => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const claude = (n: number): string => `claude:${id(n)}`;

function item(n: number, title: string): McHistoryItem {
  return {
    provider: 'claude',
    threadId: id(n),
    title,
    repoKey: 'repo',
    repoLabel: 'repo',
    cwdFull: '/repo',
    updatedAt: 1,
    archived: false,
  };
}

const HISTORY = [
  item(1, '最初の会話'),
  item(2, '2番目の会話'),
  item(3, '今の会話の題名'),
  item(4, '捨てた引き継ぎ先'),
  item(5, '分岐した会話'),
];

/** 1→2→3が続き。4は2の作り直し前の引き継ぎ先、5は2からの分岐。 */
const EDGES: McLineageEdge[] = [
  { parent: claude(1), child: claude(2), kind: 'handoff', at: 1_000 },
  { parent: claude(2), child: claude(4), kind: 'handoff', at: 2_000, abandoned: true },
  { parent: claude(2), child: claude(5), kind: 'fork', at: 2_500 },
  { parent: claude(2), child: claude(3), kind: 'handoff', at: 3_000 },
];

const text = (value: string, source: 'note' | 'transcript' = 'note', clipped = false) => ({
  text: value,
  source,
  clipped,
});

const ENTRIES: McLineageEntry[] = [
  { ref: claude(1), request: text('依頼1'), answer: text('応答1'), issue: 10, note: 'a.md' },
  {
    ref: claude(2),
    request: text('依頼2', 'note', true),
    answer: text('応答2'),
    issue: 20,
    note: 'b.md',
    trigger: '手動',
  },
  { ref: claude(3), issue: 20 },
];

interface Win {
  __mount(bridge: unknown, initialLineage?: McLineageTarget): void;
  __refreshAccessKeys(): void;
  __trapTab(backward: boolean): boolean;
}

interface Options {
  history?: McHistoryItem[];
  omitted?: number;
  edges?: McLineageEdge[];
  entries?: McLineageEntry[];
  browser?: boolean;
  initialLineage?: McLineageTarget;
  /** 年表の幅。渡さなければ幅を測れない環境になり、1列のまま。 */
  width?: number;
  lineage?: () => Promise<unknown>;
  lineageEntries?: () => Promise<unknown>;
  lineageDetail?: (ref: string) => Promise<unknown>;
}

function boot(options: Options = {}) {
  const resizers: ((width: number) => void)[] = [];
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  // JSDOMに無い。無いと一覧の側で例外になり、後に続く年表の副作用まで動かない
  dom.window.HTMLElement.prototype.scrollIntoView = () => undefined;
  if (options.width !== undefined) {
    const width = options.width;
    Object.assign(dom.window, {
      ResizeObserver: class {
        constructor(callback: (entries: { contentRect: { width: number } }[]) => void) {
          resizers.push((next) => callback([{ contentRect: { width: next } }]));
        }
        observe(): void {}
        disconnect(): void {}
      },
    });
    dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width }) as DOMRect;
  }
  dom.window.eval(bundle ?? '');
  const window = dom.window as unknown as Win & Window & typeof globalThis;
  const doc = dom.window.document;
  const calls = { details: [] as string[], notes: [] as string[], asked: [] as string[][] };
  const entries = options.entries ?? ENTRIES;
  window.__mount(
    {
      browser: options.browser,
      history: async () => ({
        ok: true,
        history: options.history ?? HISTORY,
        historyOmitted: options.omitted ?? 0,
      }),
      historySearch: async () => ({ ok: true, hits: [] }),
      groups: async () => ({ ok: true, groups: [] }),
      historyLineage:
        options.lineage ??
        (async () => ({ ok: true, lineage: { edges: options.edges ?? EDGES, truncated: false } })),
      lineageEntries: async (refs: string[]) => {
        calls.asked.push(refs);
        return options.lineageEntries === undefined
          ? { ok: true, lineageEntries: entries.filter((e) => refs.includes(e.ref)) }
          : options.lineageEntries();
      },
      lineageDetail: async (ref: string) => {
        calls.details.push(ref);
        return options.lineageDetail === undefined
          ? {
              ok: true,
              lineageEntries: [
                {
                  ref,
                  request: text('全文の依頼\n2行目', 'transcript'),
                  answer: text('全文の応答', 'transcript'),
                },
              ],
            }
          : options.lineageDetail(ref);
      },
      openSession: async (_opening: unknown, sessionId: string) => ({
        ok: true,
        opened: { kind: 'history', status: 'ended', text: `${sessionId}の本文` },
      }),
      handoffOpen: async (name: string) => {
        calls.notes.push(name);
        return { ok: true };
      },
    },
    options.initialLineage,
  );
  const buttons = (): HTMLButtonElement[] => [...doc.querySelectorAll('button')];
  const button = (label: string): HTMLButtonElement => {
    const found = buttons().find(
      (b) => b.getAttribute('aria-label') === label || b.textContent?.includes(label),
    );
    if (found === undefined) throw new Error(`ボタン「${label}」が無い: ${doc.body.innerHTML}`);
    return found;
  };
  const rowOf = (n: number): HTMLElement => {
    const found = doc.querySelector<HTMLElement>(`[data-lineage="${claude(n)}"]`);
    if (found === null) throw new Error(`会話${String(n)}の行が無い: ${doc.body.innerHTML}`);
    return found;
  };
  return {
    doc,
    calls,
    refreshAccessKeys: () => window.__refreshAccessKeys(),
    trapTab: (backward: boolean) => window.__trapTab(backward),
    button,
    buttons,
    rowOf,
    toggle: (n: number): void => rowOf(n).querySelector<HTMLElement>('.lineage-row')?.click(),
    detail: (n: number): Element | null => rowOf(n).querySelector('.lineage-detail'),
    refs: (): (string | undefined)[] =>
      [...doc.querySelectorAll<HTMLElement>('[data-lineage]')].map((li) => li.dataset['lineage']),
    gaps: (): (string | null)[] =>
      [...doc.querySelectorAll('.lineage-gap')].map((li) => li.textContent),
    resize: (width: number): void => resizers.forEach((resizer) => resizer(width)),
    pane: (): Element | null => doc.querySelector('.lineage-pane'),
    count: (): string | null | undefined => doc.querySelector('.lineage-count')?.textContent,
    filter: (value: string): void => {
      const input = doc.querySelector<HTMLInputElement>('.lineage-query');
      if (input === null) throw new Error('絞り込みの欄が無い');
      input.value = value;
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    },
    selected: (): string | undefined =>
      doc.querySelector('.history-list .row.selected .row-title')?.textContent ?? undefined,
    notices: (): (string | null)[] =>
      [...doc.querySelectorAll('.history-tree .notice, .history-tree .error, .help .error')].map(
        (p) => p.textContent,
      ),
    type: (value: string): void => {
      const input = doc.querySelector<HTMLInputElement>('input[type="search"]');
      if (input === null) throw new Error('検索欄が無い');
      input.value = value;
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    },
    key: (target: Element, name: string): void => {
      target.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true }));
    },
  };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
};

async function openTimeline(options: Options = {}, title = '今の会話の題名') {
  const ui = boot(options);
  await settle();
  ui.button(`「${title}」の系列をたどる`).click();
  await settle();
  return ui;
}

describe('系列の年表の並びと行（Issue #2742）', () => {
  it('古い順に並べ、選んだ会話に印を付け、件数を出す', async () => {
    const ui = await openTimeline();
    expect(ui.refs()).toEqual([claude(1), claude(2), claude(3)]);
    expect(ui.rowOf(3).getAttribute('aria-current')).toBe('true');
    expect(ui.rowOf(3).querySelector('.lineage-tag.current')?.textContent).toBe('選んだ会話');
    expect(ui.doc.querySelectorAll('[aria-current="true"]')).toHaveLength(1);
    expect(ui.count()).toBe('3件（古い順）');
    expect(ui.doc.querySelector('.history-list')?.hasAttribute('hidden')).toBe(true);
    // 開いた直後は、選んだ会話の行にフォーカスがある
    expect(ui.doc.activeElement).toBe(ui.rowOf(3).querySelector('.lineage-row'));
  });

  it('行には題名と最後の応答だけを出し、依頼・契機・Issue・取得元は詳細に出す', async () => {
    const ui = await openTimeline({
      lineageDetail: async (ref) => ({ ok: true, lineageEntries: [{ ref }] }),
    });
    const row = ui.rowOf(2).querySelector('.lineage-row')?.textContent ?? '';
    expect(row).toContain('2番目の会話');
    expect(row).toContain('応答2');
    expect(row).not.toContain('依頼2');
    expect(row).not.toContain('手動');
    expect(row).not.toContain('申し送り');
    ui.toggle(2);
    await settle();
    const detail = ui.detail(2);
    expect(detail?.querySelector('.lineage-facts')?.textContent).toContain(
      'Claude Code · Issue #20 · 引き継いだ契機: 手動',
    );
    expect(
      [...(detail?.querySelectorAll('.lineage-item') ?? [])].map((d) => d.textContent),
    ).toEqual(['依頼（申し送り・抜粋）依頼2', '最後の応答（申し送り）応答2']);
    // 行の下に詳細を出している間は、同じ応答を行に重ねない
    expect(ui.rowOf(2).querySelector('.lineage-excerpt')).toBeNull();
  });

  it('引き継ぎ用プロンプトの目印は、応答の冒頭の決まった位置にあるときだけ示す', async () => {
    const answers = [
      '````markdown # 継続 2026-12-23 main schema: handoff/v1 handoff_id: x',
      '仕様は次のとおり。````markdown # 継続 2026-12-23 main schema: handoff/v1',
      '```ts const a = 1;',
    ];
    const ui = await openTimeline({
      entries: answers.map((a, i) => ({ ref: claude(i + 1), answer: text(a), note: 'n.md' })),
    });
    const marked = [1, 2, 3].map((n) => ui.rowOf(n).textContent?.includes('目印あり'));
    expect(marked).toEqual([true, false, false]);
    // 抜粋は原文のまま
    expect(ui.rowOf(1).textContent).toContain(answers[0]);
  });

  it('CLI名は、経路に違うCLIが混ざるときだけ行に出す', async () => {
    const same = await openTimeline();
    expect(same.rowOf(1).textContent).not.toContain('Claude Code');
    const mixed = await openTimeline({
      edges: [{ parent: 'codex:parent-1', child: claude(3), kind: 'handoff', at: 1 }],
      entries: [],
    });
    expect(mixed.rowOf(3).textContent).toContain('Claude Code');
  });

  it('年表の間は、一覧にしか効かない欄とボタンを隠し、一覧へ戻ると出す', async () => {
    const ui = await openTimeline({ omitted: 2 });
    const hidden = (selector: string): boolean =>
      ui.doc.querySelector(selector)?.closest('[hidden]') !== null;
    const labels = (): (string | null)[] =>
      [...ui.doc.querySelectorAll('.actions button')].map((b) => b.textContent);
    expect(ui.doc.querySelector('h2')?.textContent).toBe('会話の系列');
    expect(hidden('.history-filter')).toBe(true);
    expect(hidden('.history-groups')).toBe(true);
    expect(labels()).toEqual(['閉じる']);
    expect(ui.doc.body.textContent).not.toContain('履歴に載せていません');
    ui.button('一覧へ戻る').click();
    await settle();
    expect(hidden('.history-filter')).toBe(false);
    expect(hidden('.history-groups')).toBe(false);
    expect(labels()).toContain('再開（Enter）');
  });

  it('申し送りのそろった会話は会話記録を読まず、無い会話だけ読んで補う', async () => {
    const ui = await openTimeline();
    expect(ui.calls.asked).toEqual([[claude(1), claude(2), claude(3)]]);
    expect(ui.calls.details).toEqual([claude(3)]);
    const row = ui.rowOf(3).querySelector('.lineage-row')?.textContent ?? '';
    expect(row).toContain('全文の応答');
  });

  it('記録に無い項目は「記録なし」、読めなかった項目は「読み込めませんでした」と分ける', async () => {
    const none = await openTimeline({
      lineageDetail: async (ref) => ({ ok: true, lineageEntries: [{ ref }] }),
    });
    expect(none.rowOf(3).textContent).toContain('最後の応答: 記録なし');
    const failed = await openTimeline({ lineageDetail: async () => ({ ok: false }) });
    expect(failed.rowOf(3).textContent).toContain('最後の応答: 読み込めませんでした');
    expect(failed.rowOf(3).textContent).not.toContain('記録なし');
  });

  it('読めない記録があった会話は、無い項目を「読み込めませんでした」と出し、開き直すと読み直す', async () => {
    let unread = true;
    const ui = await openTimeline({
      lineageDetail: async (ref) => ({
        ok: true,
        lineageEntries: [
          unread
            ? { ref, request: text('題名だけ'), unread }
            : { ref, request: text('題名だけ'), answer: text('読めた応答', 'transcript') },
        ],
      }),
    });
    expect(ui.rowOf(3).textContent).toContain('最後の応答: 読み込めませんでした');
    ui.toggle(3);
    await settle();
    expect(ui.detail(3)?.textContent).toContain('読み込めない記録がありました');
    unread = false;
    ui.toggle(3);
    await settle();
    ui.toggle(3);
    await settle();
    expect(ui.detail(3)?.textContent).toContain('読めた応答');
    expect(ui.detail(3)?.textContent).not.toContain('読み込めない記録がありました');
  });

  it('詳細の読み取りに失敗した会話は開き直すと読み直し、読めた会話は読み直さない', async () => {
    let broken = true;
    const ui = await openTimeline({
      lineageDetail: async (ref) =>
        broken
          ? { ok: false, error: '失敗の理由' }
          : { ok: true, lineageEntries: [{ ref, answer: text('読めた応答', 'transcript') }] },
    });
    ui.toggle(1);
    await settle();
    expect(ui.detail(1)?.textContent).toContain('失敗の理由');
    broken = false;
    for (let i = 0; i < 4; i += 1) {
      ui.toggle(1);
      await settle();
    }
    expect(ui.detail(1)?.textContent).toContain('読めた応答');
    expect(ui.calls.details.filter((ref) => ref === claude(1))).toHaveLength(2);
  });

  it('見えた行の会話記録は1件ずつ読み、年表を閉じたら残りを読まない', async () => {
    const waiting: (() => void)[] = [];
    const ui = await openTimeline({
      entries: [1, 2, 3].map((n) => ({ ref: claude(n) })),
      lineageDetail: (ref) =>
        new Promise((resolve) =>
          waiting.push(() => resolve({ ok: true, lineageEntries: [{ ref }] })),
        ),
    });
    expect(ui.calls.details).toHaveLength(1);
    waiting[0]?.();
    await settle();
    expect(ui.calls.details).toHaveLength(2);
    ui.button('一覧へ戻る').click();
    await settle();
    waiting[1]?.();
    await settle();
    expect(ui.calls.details).toHaveLength(2);
  });

  it('過去の会話の文を、HTMLとして解釈せず文字のまま出す', async () => {
    const html = '<img src=x onerror="alert(1)"><b>太字</b>';
    const ui = await openTimeline({
      entries: [{ ref: claude(1), request: text(html), answer: text(html), note: 'a.md' }],
      lineageDetail: async (ref) => ({
        ok: true,
        lineageEntries: [{ ref, request: text(html, 'transcript') }],
      }),
    });
    ui.toggle(1);
    await settle();
    expect(ui.detail(1)?.querySelector('.lineage-text')?.textContent).toBe(html);
    expect(ui.doc.querySelector('.lineage-timeline img, .lineage-timeline b')).toBeNull();
  });

  it('一覧に無い会話は未解決と出し、開くボタンも一覧へ移るボタンも出さない', async () => {
    const ui = await openTimeline({ history: HISTORY.filter((h) => h.threadId !== id(1)) });
    expect(ui.rowOf(1).classList.contains('unresolved')).toBe(true);
    expect(ui.rowOf(1).textContent).toContain('未解決');
    expect(ui.notices()[0]).toContain('履歴の一覧に無い会話が1件あります');
    ui.toggle(1);
    await settle();
    expect([...(ui.detail(1)?.querySelectorAll('button') ?? [])].map((b) => b.textContent)).toEqual(
      ['申し送りを開く'],
    );
  });
});

describe('系列の年表の操作（Issue #2742）', () => {
  it('行を選ぶと全文を出し、もう一度選ぶと閉じる。読み直しはしない', async () => {
    const ui = await openTimeline();
    ui.toggle(1);
    await settle();
    expect(ui.detail(1)?.textContent).toContain('全文の依頼\n2行目');
    expect(ui.rowOf(1).querySelector('.lineage-row')?.getAttribute('aria-expanded')).toBe('true');
    ui.toggle(1);
    await settle();
    expect(ui.detail(1)).toBeNull();
    ui.toggle(1);
    await settle();
    expect(ui.calls.details.filter((ref) => ref === claude(1))).toHaveLength(1);
  });

  it('申し送りを開ける。ブラウザー版ではそのボタンを出さない', async () => {
    const ui = await openTimeline();
    ui.toggle(2);
    await settle();
    ui.button('申し送りを開く').click();
    expect(ui.calls.notes).toEqual(['b.md']);

    const web = await openTimeline({ browser: true });
    web.toggle(2);
    await settle();
    expect(web.detail(2)?.textContent).toContain('会話を開く');
    expect(web.detail(2)?.textContent).not.toContain('申し送りを開く');
  });

  it('別の続きの種類を示し、選ぶとその会話を通る経路へ切り替わり、戻れる', async () => {
    const ui = await openTimeline();
    expect(ui.rowOf(1).querySelector('.lineage-branches')).toBeNull();
    ui.button('別の続き2件').click();
    await settle();
    expect(
      [...ui.rowOf(2).querySelectorAll('.lineage-branch')].map((b) => b.textContent).sort(),
    ).toEqual(['作り直し前 · 捨てた引き継ぎ先', '分岐 · 分岐した会話'].sort());

    ui.button('分岐 · 分岐した会話').click();
    await settle();
    expect(ui.refs()).toEqual([claude(1), claude(2), claude(5)]);
    expect(ui.doc.activeElement).toBe(ui.rowOf(5).querySelector('.lineage-row'));
    // 印は、たどり始めた会話にだけ付く
    expect(ui.doc.querySelector('[aria-current="true"]')).toBeNull();

    ui.button('選んだ会話の経路へ戻る').click();
    await settle();
    expect(ui.refs()).toEqual([claude(1), claude(2), claude(3)]);
  });

  it('経路を切り替えた後に届いた、前の経路の応答は使わない', async () => {
    const waiting: ((reply: unknown) => void)[] = [];
    const ui = await openTimeline({
      lineageEntries: () => new Promise((resolve) => waiting.push(resolve)),
    });
    const ok = { ok: true, lineageEntries: ENTRIES };
    waiting[0]?.(ok);
    await settle();
    ui.button('別の続き2件').click();
    await settle();
    ui.button('分岐 · 分岐した会話').click();
    await settle();
    ui.button('選んだ会話の経路へ戻る').click();
    await settle();
    expect(waiting).toHaveLength(3);
    waiting[1]?.({ ok: false, error: '前の経路の失敗' });
    await settle();
    // 今の経路の応答はまだなので、年表は出さない
    expect(ui.refs()).toEqual([]);
    waiting[2]?.(ok);
    await settle();
    expect(ui.refs()).toEqual([claude(1), claude(2), claude(3)]);
    expect(ui.notices()).toEqual([]);
  });

  it('絞り込むと一致した会話だけを残し、隠れた区間を件数で示して、線を切る', async () => {
    const ui = await openTimeline();
    ui.filter('会話');
    await settle();
    expect(ui.refs()).toHaveLength(3);
    // 題名・依頼・応答・Issue番号のどれでも探せる。語はすべて含むものだけ
    ui.filter('＃10 応答1');
    await settle();
    expect(ui.refs()).toEqual([claude(1)]);
    expect(ui.count()).toBe('一致1件 / 全3件');
    expect(ui.gaps()).toEqual(['この後に2件（絞り込みで非表示）']);
    ui.filter('依頼2');
    await settle();
    expect(ui.refs()).toEqual([claude(2)]);
    expect(ui.gaps()).toEqual([
      'この前に1件（絞り込みで非表示）',
      'この後に1件（絞り込みで非表示）',
    ]);
    expect(ui.rowOf(2).className).not.toContain('joined');
    ui.filter('どこにも無い語');
    await settle();
    expect(ui.refs()).toEqual([]);
    expect(ui.gaps()).toEqual(['一致する会話はありません']);
    ui.filter('');
    await settle();
    expect(ui.refs()).toEqual([claude(1), claude(2), claude(3)]);
    expect(ui.gaps()).toEqual([]);
    expect(ui.rowOf(2).className).toContain('joined-before joined-after');
  });

  it('応答を読めていない会話があれば、一致なしと言い切らず件数を出す', async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ui = await openTimeline({
      lineageDetail: async () => {
        await held;
        return { ok: false };
      },
    });
    const undecided = (): (string | null)[] =>
      [...ui.doc.querySelectorAll('.lineage-undecided')].map((el) => el.textContent);
    expect(undecided()).toEqual([]);
    ui.filter('どこにも無い語');
    await settle();
    expect(undecided()).toEqual(['応答を読み込み中1件']);
    expect(ui.gaps()).toEqual(['一致する会話を探しています…']);
    release?.();
    await settle();
    expect(undecided()).toEqual(['応答を読めず、一致を確かめられない会話1件']);
    expect(ui.gaps()).toEqual(['読めた範囲に、一致する会話はありません']);
  });

  it('絞り込みの欄のEscは絞り込みだけを外し、空なら一覧へ戻る', async () => {
    const ui = await openTimeline();
    const input = ui.doc.querySelector('.lineage-query');
    if (input === null) throw new Error('絞り込みの欄が無い');
    ui.filter('依頼2');
    await settle();
    ui.key(input, 'Escape');
    await settle();
    expect(ui.refs()).toHaveLength(3);
    ui.key(input, 'ArrowDown');
    expect(ui.doc.activeElement).toBe(ui.rowOf(1).querySelector('.lineage-row'));
    ui.key(input, 'Escape');
    await settle();
    expect(ui.doc.querySelector('.history-tree')).toBeNull();
  });

  it('「選んだ会話へ」は、絞り込みで隠れていても外して移る', async () => {
    const ui = await openTimeline();
    ui.filter('依頼1');
    await settle();
    expect(ui.refs()).toEqual([claude(1)]);
    ui.button('選んだ会話へ').click();
    await settle();
    expect(ui.doc.activeElement).toBe(ui.rowOf(3).querySelector('.lineage-row'));
  });

  it('上下の矢印とHome・Endで、行・別の続きを順に移り、端で止まる', async () => {
    const ui = await openTimeline();
    const press = (name: string): string | null | undefined => {
      const active = ui.doc.activeElement;
      if (active === null) throw new Error('フォーカスが無い');
      ui.key(active, name);
      const now = ui.doc.activeElement;
      const ref = now?.closest<HTMLElement>('[data-lineage]')?.dataset['lineage'];
      return now?.classList.contains('lineage-row') ? ref : now?.textContent;
    };
    expect(press('Home')).toBe(claude(1));
    expect(press('ArrowUp')).toBe(claude(1));
    expect(press('ArrowDown')).toBe(claude(2));
    expect(press('ArrowDown')).toBe('別の続き2件');
    expect(press('End')).toBe(claude(3));
    expect(press('ArrowDown')).toBe(claude(3));
    expect(press('ArrowUp')).toBe('別の続き2件');
  });

  it('矢印で移れるボタンには英字のアクセスキーを割り当てず、詳細のボタンに残す', async () => {
    const ui = await openTimeline();
    ui.toggle(1);
    await settle();
    ui.refreshAccessKeys();
    const nav = [...ui.doc.querySelectorAll('[data-lineage-nav]')];
    expect(nav.length).toBeGreaterThan(0);
    expect(nav.filter((button) => button.hasAttribute('data-akey'))).toEqual([]);
    expect(ui.button('履歴の行へ移る').hasAttribute('data-akey')).toBe(true);
  });

  it('隠した一覧の部品には、Tabでもアクセスキーでも届かない', async () => {
    const ui = await openTimeline();
    ui.refreshAccessKeys();
    const keyed = [...ui.doc.querySelectorAll('[data-akey]')];
    expect(keyed.length).toBeGreaterThan(0);
    expect(keyed.filter((el) => el.closest('[hidden]') !== null)).toEqual([]);
    ui.button('閉じる').focus();
    expect(ui.trapTab(false)).toBe(true);
    expect(ui.doc.activeElement).toBe(ui.button('一覧へ戻る'));
    expect(ui.trapTab(true)).toBe(true);
    expect(ui.doc.activeElement).toBe(ui.button('閉じる'));
  });

  it('一覧の選択と違う会話を開いても、その会話の本文を出す', async () => {
    const opening = { windowId: 'w', status: 'ended' as const, resumable: true };
    const ui = await openTimeline({
      history: HISTORY.map((row, i) => ({ ...row, opening: { ...opening, generation: i + 1 } })),
    });
    ui.toggle(1);
    await settle();
    ui.button('会話を開く').click();
    await settle();
    expect(ui.selected()).toBe('最初の会話');
    expect(ui.doc.body.textContent).toContain(`${id(1)}の本文`);
  });

  it('履歴の行へ移ると絞り込みを外してその行を選び、戻ると開いた詳細と絞り込みが残る', async () => {
    const ui = boot();
    await settle();
    ui.type('今の会話');
    await settle();
    ui.button('「今の会話の題名」の系列をたどる').click();
    await settle();
    ui.filter('依頼1');
    ui.toggle(1);
    await settle();
    ui.button('履歴の行へ移る').click();
    await settle();
    expect(ui.doc.querySelector('.history-tree')).toBeNull();
    expect(ui.selected()).toBe('最初の会話');

    ui.button('系列へ戻る').click();
    await settle();
    expect(ui.refs()).toEqual([claude(1)]);
    expect(ui.detail(1)?.textContent).toContain('全文の応答');
  });

  it('Escはダイアログを閉じずに一覧へ戻り、スクロール位置を覚えている', async () => {
    const ui = await openTimeline();
    const list = ui.doc.querySelector('.lineage-timeline');
    if (list === null) throw new Error('年表が無い');
    list.scrollTop = 40;
    ui.key(ui.rowOf(1), 'Escape');
    await settle();
    expect(ui.doc.querySelector('.history-tree')).toBeNull();
    expect(ui.doc.querySelector('[role="dialog"][aria-label="履歴"]')).not.toBeNull();
    // 一覧の矢印とEnterが続けて効くよう、検索欄にフォーカスがある
    expect(ui.doc.activeElement?.getAttribute('type')).toBe('search');
    ui.button('系列へ戻る').click();
    await settle();
    expect(ui.doc.querySelector('.lineage-timeline')?.scrollTop).toBe(40);
  });

  it('フォーカスが年表の外にあってもEscで一覧へ戻る', async () => {
    const ui = await openTimeline();
    const search = ui.doc.querySelector('input[type="search"]');
    if (search === null) throw new Error('検索欄が無い');
    ui.key(search, 'Escape');
    await settle();
    expect(ui.doc.querySelector('.history-tree')).toBeNull();
    expect(ui.doc.querySelector('[role="dialog"][aria-label="履歴"]')).not.toBeNull();
  });

  it('一覧の表示範囲に出せない会話は、理由を出して諦める', async () => {
    // 最初の会話のIDを含む新しい会話が表示の上限を超えて並び、外しても最初の会話は範囲の外
    const crowd = Array.from({ length: 201 }, (_, i) => ({
      ...item(1, `同じIDを含む会話${String(i)}`),
      threadId: `${id(1)}-${String(i)}`,
      updatedAt: 2,
    }));
    const ui = boot({ history: [...HISTORY, ...crowd] });
    await settle();
    ui.type('今の会話');
    await settle();
    ui.button('「今の会話の題名」の系列をたどる').click();
    await settle();
    ui.toggle(1);
    await settle();
    ui.button('履歴の行へ移る').click();
    await settle();
    expect(ui.notices()).toContain('選んだ会話を一覧に出せませんでした');
  });
});

describe('一覧と詳細を左右に並べる幅（Issue #2810）', () => {
  it('会話を選ぶと右に詳細を1件だけ出し、行の下には出さない', async () => {
    const ui = await openTimeline({ width: 900 });
    // 開いた直後は、たどり始めた会話を選んでいる
    expect(ui.pane()?.querySelector('h3')?.textContent).toBe('今の会話の題名');
    ui.toggle(1);
    await settle();
    await settle();
    expect(ui.pane()?.querySelector('h3')?.textContent).toBe('最初の会話');
    expect(ui.pane()?.textContent).toContain('全文の依頼');
    expect(ui.doc.querySelectorAll('.lineage-detail')).toHaveLength(1);
    expect(ui.detail(1)).toBeNull();
    const pressed = [1, 2, 3].map((n) =>
      ui.rowOf(n).querySelector('.lineage-row')?.getAttribute('aria-pressed'),
    );
    expect(pressed).toEqual(['true', 'false', 'false']);
  });

  it('矢印で移った会話の詳細を出し、Tabの順には選んだ行だけを入れる', async () => {
    const ui = await openTimeline({ width: 900 });
    const active = ui.doc.activeElement;
    if (active === null) throw new Error('フォーカスが無い');
    ui.key(active, 'Home');
    await settle();
    expect(ui.pane()?.querySelector('h3')?.textContent).toBe('最初の会話');
    const tabs = [1, 2, 3].map((n) =>
      ui.rowOf(n).querySelector('.lineage-row')?.getAttribute('tabindex'),
    );
    expect(tabs).toEqual(['0', '-1', '-1']);
  });

  it('先に選んだ会話の応答が後から届いても、今の会話の詳細に出さない', async () => {
    const waiting = new Map<string, () => void>();
    const ui = await openTimeline({
      width: 900,
      lineageDetail: (ref) =>
        new Promise((resolve) =>
          waiting.set(ref, () =>
            resolve({ ok: true, lineageEntries: [{ ref, answer: text(`${ref}の応答`) }] }),
          ),
        ),
    });
    ui.toggle(1);
    await settle();
    await settle();
    ui.toggle(2);
    // 選んでから読み始めるまでの待ちを越える
    await settle();
    await settle();
    expect([...waiting.keys()]).toEqual(expect.arrayContaining([claude(1), claude(2)]));
    waiting.get(claude(2))?.();
    waiting.get(claude(1))?.();
    await settle();
    expect(ui.pane()?.textContent).toContain(`${claude(2)}の応答`);
    expect(ui.pane()?.textContent).not.toContain(`${claude(1)}の応答`);
  });

  it('選んだ会話が絞り込みで隠れている間は、詳細を出さない', async () => {
    const ui = await openTimeline({ width: 900 });
    ui.filter('依頼1');
    await settle();
    expect(ui.pane()?.querySelector('.lineage-detail')).toBeNull();
    expect(ui.pane()?.textContent).toContain('会話を選ぶと');
  });

  it('絞り込みで隠れた選択を、一覧へ戻って開き直しても別の会話に替えない', async () => {
    const ui = await openTimeline({ width: 900 });
    ui.filter('依頼1');
    await settle();
    ui.button('一覧へ戻る').click();
    await settle();
    ui.button('系列へ戻る').click();
    await settle();
    expect(ui.refs()).toEqual([claude(1)]);
    expect(ui.doc.activeElement).toBe(ui.doc.querySelector('.lineage-query'));
    ui.filter('');
    await settle();
    expect(ui.pane()?.querySelector('h3')?.textContent).toBe('今の会話の題名');
  });

  it('後から届く応答だけに一致する会話も、開き直したら元の選択へ戻す', async () => {
    const waiting: (() => void)[] = [];
    let slow = false;
    const ui = await openTimeline({
      width: 900,
      lineageDetail: async (ref) => {
        if (slow) await new Promise<void>((resolve) => waiting.push(resolve));
        return { ok: true, lineageEntries: [{ ref, answer: text('後から届く応答') }] };
      },
    });
    const reopen = async (): Promise<void> => {
      ui.button('一覧へ戻る').click();
      await settle();
      ui.button('系列へ戻る').click();
      await settle();
    };
    ui.filter('後から届く');
    await settle();
    expect(ui.refs()).toEqual([claude(3)]);
    slow = true;
    await reopen();
    expect(ui.refs()).toEqual([]);
    waiting.splice(0).forEach((resolve) => resolve());
    await settle();
    expect(ui.doc.activeElement).toBe(ui.rowOf(3).querySelector('.lineage-row'));

    // 待つ間に別の所を操作したら、フォーカスを奪わない
    await reopen();
    ui.button('一覧へ戻る').focus();
    waiting.splice(0).forEach((resolve) => resolve());
    await settle();
    expect(ui.refs()).toEqual([claude(3)]);
    expect(ui.doc.activeElement).toBe(ui.button('一覧へ戻る'));
  });

  it('応答が届くたびに元の位置へ戻し直し、利用者がスクロールしたらやめる', async () => {
    const waiting: (() => void)[] = [];
    let slow = false;
    const ui = await openTimeline({
      width: 900,
      // 3件とも、申し送りが無く会話記録から読む
      entries: ENTRIES.map(({ note: _note, ...entry }) => entry),
      lineageDetail: async (ref) => {
        if (slow) await new Promise<void>((resolve) => waiting.push(resolve));
        return { ok: true, lineageEntries: [{ ref, answer: text('後から届く応答') }] };
      },
    });
    const list = (): HTMLElement => {
      const found = ui.doc.querySelector<HTMLElement>('.lineage-timeline');
      if (found === null) throw new Error('年表が無い');
      return found;
    };
    const reopen = async (): Promise<void> => {
      ui.button('一覧へ戻る').click();
      await settle();
      ui.button('系列へ戻る').click();
      await settle();
      expect(waiting.length).toBeGreaterThan(0);
    };
    const release = async (): Promise<void> => {
      waiting.splice(0).forEach((resolve) => resolve());
      await settle();
    };
    const Event = ui.doc.defaultView?.Event;
    if (Event === undefined) throw new Error('windowが無い');
    ui.filter('後から届く');
    await settle();
    list().scrollTop = 40;
    slow = true;
    await reopen();
    expect(list().scrollTop).toBe(40);
    // 行が足りずに切り詰められた位置を、読めた後に戻す
    list().scrollTop = 0;
    await release();
    expect(list().scrollTop).toBe(40);
    await release();
    await release();

    for (const name of ['wheel', 'pointerdown', 'keydown']) {
      await reopen();
      list().dispatchEvent(new Event(name, { bubbles: true }));
      list().scrollTop = 7;
      await release();
      expect(list().scrollTop, name).toBe(7);
      await release();
      await release();
      list().scrollTop = 40;
    }
  });

  it('矢印で通り過ぎた会話の記録は読まない', async () => {
    const ui = await openTimeline({ width: 900 });
    await settle();
    ui.calls.details.length = 0;
    // 2番目の会話には「別の続き」のボタンがあるので、最初の会話まで3回かかる
    for (let i = 0; i < 3; i += 1) {
      const active = ui.doc.activeElement;
      if (active === null) throw new Error('フォーカスが無い');
      ui.key(active, 'ArrowUp');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await settle();
    await settle();
    expect(ui.calls.details).toEqual([claude(1)]);
  });

  it('開いた後に幅が変わったら、選んだ会話を保って並べ方を切り替える', async () => {
    const ui = await openTimeline({ width: 900 });
    ui.toggle(1);
    await settle();
    ui.resize(899);
    await settle();
    expect(ui.pane()).toBeNull();
    expect(ui.detail(1)).not.toBeNull();
    ui.resize(900);
    await settle();
    expect(ui.detail(1)).toBeNull();
    expect(ui.pane()?.querySelector('h3')?.textContent).toBe('最初の会話');
  });

  it('幅が足りなければ1列にする', async () => {
    const ui = await openTimeline({ width: 899 });
    expect(ui.pane()).toBeNull();
    ui.toggle(1);
    await settle();
    expect(ui.detail(1)).not.toBeNull();
  });
});

describe('会話画面の帯からの行き先（Issue #2742）', () => {
  it('前のセッションへの入口では、その会話の詳細を開いてフォーカスを置く', async () => {
    const ui = boot({ initialLineage: { ref: claude(3), focus: 'parent' } });
    await settle();
    expect(ui.detail(2)?.textContent).toContain('全文の応答');
    expect(ui.detail(3)).toBeNull();
    expect(ui.doc.activeElement).toBe(ui.rowOf(2).querySelector('.lineage-row'));
    expect(ui.rowOf(3).getAttribute('aria-current')).toBe('true');
  });

  it('系列全体への入口では今の会話の行に置き、一覧へ戻った後に開き直さない', async () => {
    const ui = boot({ initialLineage: { ref: claude(3), focus: 'current' } });
    await settle();
    expect(ui.detail(2)).toBeNull();
    expect(ui.doc.activeElement).toBe(ui.rowOf(3).querySelector('.lineage-row'));
    // 会話画面から来たときだけ「今の会話」と呼ぶ
    expect(ui.rowOf(3).querySelector('.lineage-tag.current')?.textContent).toBe('今の会話');
    ui.button('一覧へ戻る').click();
    await settle();
    expect(ui.doc.querySelector('.history-tree')).toBeNull();
  });
});

describe('系列の年表の知らせ（Issue #2742）', () => {
  it('系列を取り寄せられなければ理由を出す', async () => {
    const failed = await openTimeline({
      lineage: async () => ({ ok: false, error: '会話を指定できませんでした' }),
    });
    expect(failed.notices()).toEqual(['会話を指定できませんでした']);
    const thrown = await openTimeline({ lineage: async () => Promise.reject(new Error('切断')) });
    expect(thrown.notices()).toEqual(['系列を読み込めませんでした']);
  });

  it('項目だけを読めないときは、理由を出して行は残す', async () => {
    const ui = await openTimeline({
      lineageEntries: async () => Promise.reject(new Error('切断')),
    });
    expect(ui.notices()).toEqual(['各会話の項目を読み込めませんでした']);
    expect(ui.refs()).toEqual([claude(1), claude(2), claude(3)]);
    expect(ui.rowOf(1).textContent).toContain('読み込めませんでした');
  });

  it('打ち切り・読めない記録・省いた行を知らせる', async () => {
    const ui = await openTimeline({
      omitted: 3,
      lineage: async () => ({
        ok: true,
        lineage: { edges: EDGES, truncated: true, partial: true, forksUnread: true },
      }),
    });
    expect(ui.notices()).toEqual([
      '履歴の一覧から3件を省いているため、CodexとAntigravityの分岐の一部が出ないことがあります。',
      '関係が多いため、途中までたどって打ち切りました。',
      '記録が大きい会話があり、古い関係を読めていません。',
      'Antigravityの記録に読めないものがあるため、拡張機能の外で作った分岐の一部が出ないことがあります。',
    ]);
  });

  it('関係の記録が無い会話は、その会話だけを出して断る', async () => {
    const ui = await openTimeline({ edges: [], entries: [{ ref: claude(3) }] });
    expect(ui.refs()).toEqual([claude(3)]);
    expect(ui.notices()).toEqual([
      'この会話の親子・分岐の記録はありません。記録に残った関係だけを表示します。',
    ]);
    const partial = await openTimeline({
      entries: [{ ref: claude(3) }],
      lineage: async () => ({ ok: true, lineage: { edges: [], truncated: false, partial: true } }),
    });
    expect(partial.notices()).toContain('読めた範囲に、この会話の親子・分岐の記録はありません。');
    const omitted = await openTimeline({ edges: [], entries: [{ ref: claude(3) }], omitted: 2 });
    expect(omitted.notices()).toContain('読めた範囲に、この会話の親子・分岐の記録はありません。');
  });
});
