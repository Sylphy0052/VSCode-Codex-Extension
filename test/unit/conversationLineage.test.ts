import { describe, expect, it, vi } from 'vitest';
import { collectLineage, MAX_LINKS_PER_NODE } from '../../src/view/conversationLineage';
import type { RelationLink } from '../../src/view/sessionLinks';
import type { McHistoryItem } from '../../src/webview/missionControl/protocol';

type Links = { parents: RelationLink[]; children: RelationLink[] };

function relations(table: Record<string, Partial<Links>>) {
  return vi.fn(async (id: string): Promise<Links> => ({
    parents: table[id]?.parents ?? [],
    children: table[id]?.children ?? [],
  }));
}

const h = (peer: string, provider: 'claude' | 'codex' = 'claude'): RelationLink => ({
  kind: 'handoff',
  peer,
  provider,
});

function item(provider: McHistoryItem['provider'], threadId: string, forkedFrom?: string) {
  return {
    provider,
    threadId,
    title: 'same',
    repoKey: 'r',
    repoLabel: 'r',
    cwdFull: '/r',
    updatedAt: 0,
    archived: false,
    ...(forkedFrom === undefined ? {} : { forkedFrom }),
  } satisfies McHistoryItem;
}

describe('collectLineage（Issue #2399）', () => {
  it('親・子の両方向へたどり、循環する記録でも関係を一度ずつ返す', async () => {
    const rel = relations({
      b: { parents: [h('a')], children: [h('c')] },
      a: { children: [h('b')], parents: [h('c')] },
      c: { parents: [h('b')], children: [h('a')] },
    });
    const result = await collectLineage('claude:b', { relations: rel, items: [] });
    expect(result?.truncated).toBe(false);
    expect(result?.edges).toEqual(
      expect.arrayContaining([
        { parent: 'claude:a', child: 'claude:b', kind: 'handoff' },
        { parent: 'claude:b', child: 'claude:c', kind: 'handoff' },
        { parent: 'claude:c', child: 'claude:a', kind: 'handoff' },
      ]),
    );
    expect(result?.edges).toHaveLength(3);
    // 訪問済みの会話は読み直さない
    expect(rel).toHaveBeenCalledTimes(3);
  });

  it('記録のproviderが違う関係と、別CLIの同じIDの分岐元は結ばない', async () => {
    const rel = relations({
      x: { parents: [h('p', 'codex')], children: [h('q', 'claude')] },
    });
    const items = [item('codex', 'x', 'p'), item('claude', 'p'), item('codex', 'p')];
    const result = await collectLineage('claude:x', { relations: rel, items });
    expect(result?.edges).toEqual([{ parent: 'claude:x', child: 'claude:q', kind: 'handoff' }]);
    const codex = await collectLineage('codex:x', { relations: relations({}), items });
    expect(codex?.edges).toEqual([{ parent: 'codex:p', child: 'codex:x', kind: 'fork' }]);
  });

  it('Codexの分岐元から子もたどる', async () => {
    const items = [item('codex', 'c1', 'root'), item('codex', 'c2', 'root'), item('codex', 'root')];
    const result = await collectLineage('codex:root', { relations: relations({}), items });
    expect(result?.edges).toEqual([
      { parent: 'codex:root', child: 'codex:c1', kind: 'fork' },
      { parent: 'codex:root', child: 'codex:c2', kind: 'fork' },
    ]);
  });

  it('上限で打ち切ったことを返す', async () => {
    const rel = relations({ r: { children: [h('a'), h('b'), h('c')] } });
    const result = await collectLineage('claude:r', { relations: rel, items: [] }, 2);
    expect(result?.truncated).toBe(true);
    expect(rel).toHaveBeenCalledTimes(2);
    // 訪問しなかった相手（b・c）への関係も、葉として返す
    expect(result?.edges.map((e) => e.child)).toEqual(['claude:a', 'claude:b', 'claude:c']);
  });

  it('関係の数・1つの会話の親子の数・読めなかった古い記録でも打ち切りを返す', async () => {
    const many = Array.from({ length: 3 }, (_, i) => h(`c${String(i)}`));
    const byEdges = await collectLineage(
      'claude:r',
      { relations: relations({ r: { children: many } }), items: [] },
      200,
      2,
    );
    expect(byEdges?.edges).toHaveLength(2);
    expect(byEdges?.truncated).toBe(true);

    const wide = Array.from({ length: MAX_LINKS_PER_NODE + 1 }, (_, i) => h(`w${String(i)}`));
    const byLinks = await collectLineage('claude:r', {
      relations: relations({ r: { children: wide } }),
      items: [],
    });
    expect(byLinks?.edges).toHaveLength(MAX_LINKS_PER_NODE);
    expect(byLinks?.truncated).toBe(true);

    const partial = await collectLineage('claude:r', {
      relations: async () => ({ parents: [], children: [], partial: true }),
      items: [],
    });
    expect(partial).toEqual({ edges: [], truncated: false, partial: true });
  });

  it('Antigravityの分岐は、つながり記録とCLIの記録の両方にあっても1件にする（Issue #2721）', async () => {
    const f = (peer: string, provider: RelationLink['provider'] = 'antigravity'): RelationLink => ({
      kind: 'fork',
      peer,
      provider,
      at: 5,
    });
    const rel = relations({
      p: { children: [f('c'), f('x', 'claude')] },
      c: { parents: [f('p')] },
    });
    const items = [
      item('antigravity', 'c', 'p'),
      item('antigravity', 'outside', 'c'),
      // 別のCLIの同じIDの会話は、別の系列のまま
      item('codex', 'other', 'c'),
    ];
    const result = await collectLineage('antigravity:p', { relations: rel, items });
    expect(result?.edges).toEqual([
      { parent: 'antigravity:p', child: 'antigravity:c', kind: 'fork', at: 5 },
      { parent: 'antigravity:c', child: 'antigravity:outside', kind: 'fork' },
    ]);
  });

  it('Antigravityの記録が互いを親としていても、関係を一度ずつ返して止まる（Issue #2721）', async () => {
    const items = [item('antigravity', 'a', 'b'), item('antigravity', 'b', 'a')];
    const rel = relations({});
    const result = await collectLineage('antigravity:a', { relations: rel, items });
    expect(result?.edges).toEqual([
      { parent: 'antigravity:b', child: 'antigravity:a', kind: 'fork' },
      { parent: 'antigravity:a', child: 'antigravity:b', kind: 'fork' },
    ]);
    expect(rel).toHaveBeenCalledTimes(2);
  });

  it('参照の形でなければ断り、IDがパスにならなければ記録を読まない', async () => {
    const rel = relations({});
    expect(await collectLineage('nope', { relations: rel, items: [] })).toBeUndefined();
    expect(await collectLineage('claude:../x', { relations: rel, items: [] })).toEqual({
      edges: [],
      truncated: false,
      partial: false,
    });
    expect(rel).not.toHaveBeenCalled();
  });
});
