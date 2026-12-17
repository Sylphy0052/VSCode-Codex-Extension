import { describe, expect, it } from 'vitest';
import {
  childActivity,
  listChildren,
  type ChildSource,
} from '../../src/webview/missionControl/childActivity';
import type { McChildRef, McTurn } from '../../src/webview/missionControl/protocol';
import { logFromPage, mergeTurnPage } from '../../src/webview/missionControl/turnLog';

const tool = (title: string, ...children: McChildRef[]): McTurn => ({
  role: 'tool',
  text: '',
  truncated: false,
  title,
  ...(children.length > 0 ? { children } : {}),
});
const ev = (id: string, eventId: string, extra: Partial<McChildRef> = {}): McChildRef => ({
  id,
  eventId,
  ...extra,
});

describe('childActivity（Issue #2424）', () => {
  it('2つの子が交互に動いても、片方だけを時系列で取れる', () => {
    const source: ChildSource = {
      provider: 'claude',
      key: 'k1',
      start: 0,
      turns: [
        tool('ツール: Agent: a', ev('A', 'A', { root: true, status: 'running' })),
        tool('ツール: Agent: b', ev('B', 'B', { root: true, status: 'completed' })),
        tool('ツール: Read', ev('A', 'a1')),
        tool('ツール: Grep', ev('B', 'b1')),
        tool('ツール: Edit', ev('A', 'a2')),
        tool('$ ls'),
      ],
    };
    const a = childActivity([source], { provider: 'claude', key: 'k1', id: 'A' });
    expect(a.events.map((e) => e.eventId)).toEqual(['A', 'a1', 'a2']);
    expect(a.events.map((e) => e.index)).toEqual([0, 2, 4]);
    expect(a.status).toBe('running');
    expect(a.sourceTurn).toBe(0);
    expect(a.missing).toBe(false);
    const b = childActivity([source], { provider: 'claude', key: 'k1', id: 'B' });
    expect(b.events.map((e) => e.eventId)).toEqual(['B', 'b1']);
    expect(b.status).toBe('completed');
    const after = childActivity([source], { provider: 'claude', key: 'k1', id: 'A' }, 'a1');
    expect(after.events.map((e) => e.eventId)).toEqual(['a2']);
  });

  it('同じeventIdの再送は二重にせず、終了状態を保つ', () => {
    const source: ChildSource = {
      provider: 'claude',
      key: 'k1',
      turns: [
        tool('Agent', ev('A', 'A', { root: true, status: 'running' })),
        tool('Agent', ev('A', 'A', { root: true, status: 'completed' })),
        tool('Agent', ev('A', 'A', { root: true, status: 'running' })),
      ],
    };
    const result = childActivity([source], { provider: 'claude', key: 'k1', id: 'A' });
    expect(result.events).toHaveLength(1);
    expect(result.status).toBe('completed');
  });

  it('CLIと会話keyが違えば、同じ子IDでも別の子として分ける', () => {
    const sources: ChildSource[] = [
      { provider: 'claude', key: 'k1', turns: [tool('x', ev('same', 'e1', { root: true }))] },
      {
        provider: 'codex',
        key: 'k2',
        turns: [tool('y', ev('same', 'e2', { root: true, status: 'stopped' }))],
      },
    ];
    const list = listChildren(sources);
    expect(list.map((c) => [c.ref.provider, c.ref.key, c.status])).toEqual([
      ['claude', 'k1', 'unknown'],
      ['codex', 'k2', 'stopped'],
    ]);
    const codex = childActivity(sources, { provider: 'codex', key: 'k2', id: 'same' });
    expect(codex.events.map((e) => e.eventId)).toEqual(['e2']);
  });

  it('古いやり取りが未読込なら未取得を示し、無いeventIdの後ろ指定も未取得にする', () => {
    const source: ChildSource = {
      provider: 'claude',
      key: 'k1',
      start: 5,
      turns: [tool('Read', ev('A', 'a9'))],
    };
    const ref = { provider: 'claude', key: 'k1', id: 'A' };
    expect(childActivity([source], ref).missing).toBe(true);
    expect(childActivity([source], ref).sourceTurn).toBeUndefined();
    expect(listChildren([source])[0]?.missing).toBe(true);
    const full = { ...source, start: 0 };
    expect(childActivity([full], ref).missing).toBe(false);
    expect(childActivity([full], ref, 'nope').missing).toBe(true);
  });

  it('範囲が分からない（startが無い）ときも未取得にする', () => {
    const source: ChildSource = {
      provider: 'claude',
      key: 'k1',
      start: undefined,
      turns: [tool('Read', ev('A', 'a9'))],
    };
    const ref = { provider: 'claude', key: 'k1', id: 'A' };
    expect(listChildren([source])[0]?.missing).toBe(true);
    expect(childActivity([source], ref).missing).toBe(true);
  });

  it('見出しの改行や制御文字を1行にする', () => {
    const source: ChildSource = {
      provider: 'claude',
      key: 'k1',
      turns: [tool('a\nb\u0000c', ev('A', 'e'))],
    };
    expect(listChildren([source])[0]?.latest).toBe('a b c');
  });

  it('古いやり取りを先頭まで読み足すと、未取得の印が消え、末尾の取り直し後も保たれる', () => {
    const ref = { provider: 'claude', key: 'k1', id: 'A' };
    const sourceOf = (log: { turns: McTurn[]; start: number | undefined }): ChildSource => ({
      provider: 'claude',
      key: 'k1',
      start: log.start,
      turns: log.turns,
    });
    const older = [tool('ツール: Agent: a', ev('A', 'A', { root: true, status: 'running' }))];
    const recent = [tool('ツール: Read', ev('A', 'a1'))];
    let log = logFromPage({ turns: recent, start: 1, total: 2 });
    expect(childActivity([sourceOf(log)], ref).missing).toBe(true);
    log = mergeTurnPage(log, { turns: older, start: 0, total: 2 });
    expect(log.start).toBe(0);
    expect(childActivity([sourceOf(log)], ref).missing).toBe(false);
    log = mergeTurnPage(log, {
      turns: [...recent, tool('ツール: Grep', ev('A', 'a2'))],
      start: 1,
      total: 3,
    });
    const after = childActivity([sourceOf(log)], ref);
    expect(log.start).toBe(0);
    expect(after.missing).toBe(false);
    expect(after.events.map((e) => e.eventId)).toEqual(['A', 'a1', 'a2']);
  });
});
