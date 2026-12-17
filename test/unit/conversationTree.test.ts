import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectLineage } from '../../src/view/conversationLineage';
import type { RelationLink } from '../../src/view/sessionLinks';
import { ancestorPath, conversationTree } from '../../src/webview/missionControl/conversationTree';
import type { McHistoryItem, McLineageEdge } from '../../src/webview/missionControl/protocol';

// 会話の系列のツリー（Issue #2399）。純関数と、履歴ダイアログをbundleしてJSDOMで動かす画面側
const bundle = buildSync({
  stdin: {
    contents: [
      "import { h, render } from 'preact';",
      "import { HistoryDialog } from './lifecycle';",
      'window.__mount = (bridge) => {',
      "  const root = document.getElementById('root');",
      '  render(h(HistoryDialog, { bridge, onClose() {}, onOpened() {}, onShowHandoffs() {} }), root);',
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

function item(
  provider: McHistoryItem['provider'],
  threadId: string,
  title: string,
  forkedFrom?: string,
): McHistoryItem {
  return {
    provider,
    threadId,
    title,
    repoKey: provider,
    repoLabel: `repo-${provider}`,
    cwdFull: `/${provider}`,
    updatedAt: 1,
    archived: false,
    ...(forkedFrom === undefined ? {} : { forkedFrom }),
  };
}

const edge = (parent: string, child: string, kind: McLineageEdge['kind'] = 'fork') => ({
  parent,
  child,
  kind,
});

describe('conversationTree（Issue #2399）', () => {
  it('循環していても各会話を1回だけ出し、祖先の道で止まる', () => {
    const edges = [edge('codex:a', 'codex:b'), edge('codex:b', 'codex:a')];
    expect(ancestorPath('codex:a', edges)).toEqual(['codex:b', 'codex:a']);
    const tree = conversationTree('codex:a', edges, [], new Set(['codex:a', 'codex:b']));
    expect(tree.nodes.map((n) => [n.ref, n.depth, n.current])).toEqual([
      ['codex:b', 0, false],
      ['codex:a', 1, true],
    ]);
    expect(tree.nodes[1]?.hasChildren).toBe(false);
  });

  it('一覧に無い親は未解決として出し、同じ題名の会話には結ばない', () => {
    const child = item('claude', id(1), '同じ題名');
    const sameTitle = item('codex', id(2), '同じ題名');
    const edges = [edge(`claude:${id(9)}`, `claude:${id(1)}`, 'handoff')];
    const tree = conversationTree(`claude:${id(1)}`, edges, [child, sameTitle], new Set());
    expect(tree.unresolved).toEqual([`claude:${id(9)}`]);
    expect(tree.nodes[0]?.ref).toBe(`claude:${id(9)}`);
    expect(tree.nodes[0]?.item).toBeUndefined();
    // 畳んだ親の下は出さない
    expect(tree.nodes).toHaveLength(1);
    expect(tree.nodes[0]?.hasChildren).toBe(true);
  });

  it('展開した会話だけ子を出し、関係の種類を添える', () => {
    const edges = [
      edge('codex:a', 'codex:b'),
      edge('codex:a', 'codex:c', 'handoff'),
      edge('codex:b', 'codex:d'),
    ];
    const tree = conversationTree('codex:a', edges, [], new Set(['codex:a']));
    expect(tree.nodes.map((n) => [n.ref, n.depth, n.kind, n.hasChildren])).toEqual([
      ['codex:a', 0, undefined, true],
      ['codex:b', 1, 'fork', true],
      ['codex:c', 1, 'handoff', false],
    ]);
  });
});

interface Win {
  __mount(bridge: unknown): void;
}

describe('HistoryDialogの系列のツリー（Issue #2399）', () => {
  const ROOT = item('codex', id(1), '最初の会話');
  const MID = item('codex', id(2), '分岐した会話', id(1));
  const LEAF = item('codex', id(3), '分岐の分岐', id(2));
  const HANDED = item('claude', id(4), '引き継がれた会話');
  const HISTORY = [ROOT, MID, LEAF, HANDED];
  const relations = async (
    sessionId: string,
  ): Promise<{ parents: RelationLink[]; children: RelationLink[] }> =>
    sessionId === id(4)
      ? { parents: [{ kind: 'handoff', peer: id(8), provider: 'claude' }], children: [] }
      : { parents: [], children: [] };

  function boot() {
    const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
      runScripts: 'outside-only',
      pretendToBeVisual: true,
    });
    dom.window.eval(bundle ?? '');
    const window = dom.window as unknown as Win & Window & typeof globalThis;
    const doc = dom.window.document;
    window.__mount({
      history: async () => ({ ok: true, history: HISTORY, historyOmitted: 0 }),
      historySearch: async () => ({ ok: true, hits: [] }),
      groups: async () => ({ ok: true, groups: [] }),
      historyLineage: async (ref: string) => {
        const lineage = await collectLineage(ref, { relations, items: HISTORY });
        return lineage === undefined
          ? { ok: false, error: '指定できません' }
          : { ok: true, lineage };
      },
    });
    const button = (label: string): HTMLButtonElement => {
      const found = [...doc.querySelectorAll('button')].find(
        (b) => b.getAttribute('aria-label') === label || b.textContent?.includes(label),
      );
      if (found === undefined) throw new Error(`ボタン「${label}」が無い: ${doc.body.innerHTML}`);
      return found;
    };
    const type = (value: string): void => {
      const input = doc.querySelector<HTMLInputElement>('input[type="search"]');
      if (input === null) throw new Error('検索欄が無い');
      input.value = value;
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    };
    const nodes = (): string[] =>
      [...doc.querySelectorAll('.history-tree-nodes li')].map(
        (li) => `${li.getAttribute('aria-current') === 'true' ? '*' : ''}${li.textContent ?? ''}`,
      );
    const selected = (): string | undefined =>
      doc.querySelector('.history-list .row.selected .row-title')?.textContent ?? undefined;
    return { doc, button, type, nodes, selected };
  }

  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  };

  it('系列を開き、選んだ会話へ一覧を移し、系列へ戻ると展開状態が戻る', async () => {
    const ui = boot();
    await settle();
    ui.type('分岐の分岐');
    await settle();
    ui.button('「分岐の分岐」の系列をたどる').click();
    await settle();
    // 最上位の祖先から、たどり始めた会話まで展開して出す
    expect(ui.nodes()).toEqual([
      '▾Codex · 最初の会話',
      '▾分岐Codex · 分岐した会話',
      '*分岐Codex · 分岐の分岐',
    ]);
    expect(ui.doc.querySelector('.history-list')?.hasAttribute('hidden')).toBe(true);

    ui.button('畳む').click(); // 最初の会話を畳む
    await settle();
    expect(ui.nodes()).toEqual(['▸Codex · 最初の会話']);

    // 今の絞り込みでは見えない会話を選ぶと、絞り込みを外して一覧のその行へ移る
    ui.button('Codex · 最初の会話').click();
    await settle();
    expect(ui.doc.querySelector('.history-tree')).toBeNull();
    expect(ui.selected()).toBe('最初の会話');

    ui.button('系列へ戻る').click();
    await settle();
    expect(ui.nodes()).toEqual(['▸Codex · 最初の会話']);
  });

  it('一覧に無い親は未解決と出し、選べない', async () => {
    const ui = boot();
    await settle();
    ui.button('「引き継がれた会話」の系列をたどる').click();
    await settle();
    const [parent, child] = ui.nodes();
    expect(parent).toContain('未解決');
    expect(child).toBe('*引き継ぎClaude Code · 引き継がれた会話');
    expect(ui.doc.querySelector('.history-tree-nodes li.unresolved button.tree-title')).toBeNull();
  });
});
