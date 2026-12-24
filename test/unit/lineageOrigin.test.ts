import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lineageSnapshotPath } from '../../src/view/handoffLineage';
import {
  cleanLineageTitle,
  lineageOriginSources,
  readLineageOrigin,
} from '../../src/view/lineageOrigin';
import {
  readRelationLinks,
  recordForkLinks,
  recordHandoffLinks,
  sessionLinksPath,
} from '../../src/view/sessionLinks';

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'lineage-origin-'));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const LINEAGE = { lineageId: 'line-1', snapshot: 'b-snapshot' };
const link = (parent: string, child: string, at: number, extra = {}) =>
  recordHandoffLinks(base, { provider: 'claude', parent, child, at, ...extra });
const origin = (id: string, provider: 'claude' | 'codex' = 'claude') =>
  readLineageOrigin(provider, id, lineageOriginSources(base));

async function writeSnapshot(parentMissing: boolean): Promise<void> {
  const path = lineageSnapshotPath(base, LINEAGE);
  await mkdir(dirname(path), { recursive: true });
  const record = {
    kind: 'handoff',
    gen: 1,
    sessionId: 'a',
    at: '2026-12-23T00:00:00.000Z',
    trigger: 'manual',
    ...(parentMissing ? { parentMissing: true } : {}),
  };
  await writeFile(path, `${JSON.stringify(record)}\n`);
}

describe('前のセッションの題名（Issue #2810）', () => {
  const titled = (id: string, title: (id: string) => string | undefined) =>
    readLineageOrigin('claude', id, {
      ...lineageOriginSources(base),
      title: async (_provider, sessionId) => title(sessionId),
    });

  it('最初の会話ではなく、すぐ前の会話の題名を返し、分からなければ持たない', async () => {
    await link('a', 'b', 1);
    await link('b', 'c', 2);
    expect((await titled('c', (id) => `${id}の題名`))?.parentTitle).toBe('bの題名');
    expect(await titled('c', () => undefined)).not.toHaveProperty('parentTitle');
    expect(await titled('a', () => '題名')).toBeUndefined();
  });

  it('題名は1行に均し、資格情報らしい文字列を伏せ、空なら持たない', () => {
    expect(cleanLineageTitle(' 1行目\n2行目 ')).toBe('1行目 2行目');
    expect(cleanLineageTitle('password: hunter2secret')).not.toContain('hunter2secret');
    expect(cleanLineageTitle(' \n')).toBeUndefined();
    expect(cleanLineageTitle(undefined)).toBeUndefined();
  });
});

describe('readLineageOrigin（Issue #2742）', () => {
  it('親の無い会話は返さず、3番目の会話は前の会話と3世代目を返す', async () => {
    await link('a', 'b', 1);
    await link('b', 'c', 2, LINEAGE);
    await writeSnapshot(false);
    expect(await origin('a')).toBeUndefined();
    expect(await origin('none')).toBeUndefined();
    expect(await origin('c')).toEqual({ kind: 'handoff', generation: 3 });
  });

  it('途中の会話の記録ファイルが無ければ、前の会話だけを返して番号を付けない', async () => {
    await link('a', 'b', 1);
    await link('b', 'c', 2, LINEAGE);
    await writeSnapshot(false);
    await rm(sessionLinksPath(base, 'b') as string);
    expect(await origin('c')).toEqual({ kind: 'handoff' });
  });

  it('系列ファイルに親の欠けの印があるか、参照先を読めなければ番号を付けない', async () => {
    await link('a', 'b', 1, LINEAGE);
    expect((await origin('b'))?.generation).toBeUndefined();
    await writeSnapshot(true);
    expect((await origin('b'))?.generation).toBeUndefined();
    await writeSnapshot(false);
    expect((await origin('b'))?.generation).toBe(2);
  });

  it('系列ファイルの参照が無い引き継ぎ（過去の作業履歴の書き写し）では番号を付けない', async () => {
    await link('a', 'b', 1);
    expect(await origin('b')).toEqual({ kind: 'handoff' });
    // 引き継ぎの後に分岐しても、欠けを確かめられないのは同じ
    await recordForkLinks(base, { provider: 'claude', parent: 'b', child: 'c', at: 2 });
    expect(await origin('c')).toEqual({ kind: 'fork' });
  });

  it('分岐も親として数え、別のCLIの記録と循環では番号を付けない', async () => {
    await recordForkLinks(base, { provider: 'codex', parent: 'a', child: 'b', at: 1 });
    expect(await origin('b', 'codex')).toEqual({ kind: 'fork', generation: 2 });
    expect(await origin('b', 'claude')).toBeUndefined();
    await link('x', 'y', 1);
    await link('y', 'x', 2);
    expect(await origin('y')).toEqual({ kind: 'handoff' });
  });
});

describe('readRelationLinksの付加情報（Issue #2742）', () => {
  it('最後の引き継ぎ先だけを残し、前の引き継ぎ先に作り直しの印を付ける', async () => {
    await link('a', 'old', 1, { trigger: 'manual' });
    await link('a', 'new', 2, { trigger: 'threshold' });
    await recordForkLinks(base, { provider: 'claude', parent: 'a', child: 'side', at: 3 });
    const { children } = await readRelationLinks(base, 'a');
    expect(children.map((c) => [c.peer, c.at, c.trigger, c.abandoned])).toEqual([
      ['old', 1, 'manual', true],
      ['new', 2, 'threshold', undefined],
      ['side', 3, undefined, undefined],
    ]);
  });
});
