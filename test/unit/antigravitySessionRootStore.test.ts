import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgySessionRootStore } from '../../src/antigravity/sessionRootStore';

const read = [{ path: '/ro', access: 'read' as const }];
const write = [{ path: '/rw', access: 'write' as const }];

describe('会話に足したリポジトリの記録（Issue #2776）', () => {
  let dir: string;
  let parentOf: Map<string, string>;
  const readAncestors = vi.fn(async (_id: string) => ({ parentOf }));
  const create = () => new AgySessionRootStore(dir, readAncestors);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agy-root-store-'));
    parentOf = new Map();
    readAncestors.mockClear();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('別のウィンドウで書いた記録も、作り直さずに読む', async () => {
    const reader = create();
    await expect(reader.resolve('a')).resolves.toEqual([]);
    await create().set('a', read);
    await expect(reader.resolve('a')).resolves.toEqual(read);
    expect(readdirSync(dir)).toEqual(['a.json']);
  });

  it('自分の記録が無ければ、最も近い分岐元の記録を使う', async () => {
    parentOf = new Map([
      ['child', 'middle'],
      ['middle', 'near'],
      ['near', 'far'],
    ]);
    await create().set('far', write);
    await create().set('near', read);
    await expect(create().resolve('child')).resolves.toEqual(read);
  });

  it('自分の記録があれば、空でも分岐元を見ない', async () => {
    parentOf.set('child', 'parent');
    await create().set('parent', read);
    await create().set('child', []);
    await expect(create().resolve('child')).resolves.toEqual([]);
    expect(readAncestors).not.toHaveBeenCalled();
  });

  it('分岐元が循環していても終わる', async () => {
    parentOf = new Map([
      ['a', 'b'],
      ['b', 'a'],
    ]);
    await expect(create().resolve('a')).resolves.toEqual([]);
  });

  it.each(['{', '{}', '[{"path":"/ro","access":"other"}]'])(
    '壊れた記録（%s）は「無い」とせずに投げる',
    async (text) => {
      writeFileSync(join(dir, 'a.json'), text);
      await expect(create().resolve('a')).rejects.toThrow('壊れています');
      parentOf.set('child', 'a');
      await expect(create().resolve('child')).rejects.toThrow('壊れています');
    },
  );

  it('置き場所の外を指す会話IDは、書かずに断る', async () => {
    await expect(create().set('../a', read)).rejects.toThrow('会話ID');
    expect(readdirSync(dir)).toEqual([]);
  });
});
