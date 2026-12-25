import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AgySessionRootStore,
  ForkParentsUnsupportedError,
} from '../../src/antigravity/sessionRootStore';

const read = [{ path: '/ro', access: 'read' as const, realPath: '/real/ro' }];
const write = [{ path: '/rw', access: 'write' as const, realPath: '/rw' }];

describe('会話に足したリポジトリの記録（Issue #2776）', () => {
  let dir: string;
  let parentOf: Map<string, string>;
  let unread: boolean;
  const readAncestors = vi.fn(async (_id: string) => ({ parentOf, unread }));
  const create = () => new AgySessionRootStore(dir, readAncestors);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agy-root-store-'));
    parentOf = new Map();
    unread = false;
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

  it('分岐元から引き継いだ指定は、後で分岐元が変わっても保つ', async () => {
    parentOf.set('child', 'parent');
    await create().set('parent', read);
    await create().resolve('child');
    await create().set('parent', []);
    await expect(create().resolve('child')).resolves.toEqual(read);
  });

  it('足していない会話から分岐した会話は、開いた後で分岐元に足しても引き継がない', async () => {
    parentOf.set('child', 'parent');
    await create().resolve('child');
    await create().set('parent', read);
    await expect(create().resolve('child')).resolves.toEqual([]);
  });

  it('分岐元を読めなければ、足した会話があるときだけ「無い」とせずに投げる', async () => {
    unread = true;
    await expect(create().resolve('child')).resolves.toEqual([]);
    await create().set('dropped', []);
    await expect(create().resolve('child')).resolves.toEqual([]);
    await create().set('other', read);
    await expect(create().resolve('child')).rejects.toThrow('分岐元を確かめられない');
    // 途中まで読めて記録が見つかれば、その先を読めなくてもよい
    parentOf.set('child', 'other');
    await expect(create().resolve('child')).resolves.toEqual(read);
  });

  it('分岐元を読む手段が無ければ、足した会話があるときだけ、待っても直らない失敗として投げる', async () => {
    const store = new AgySessionRootStore(dir, async () => ({
      parentOf,
      unread: true,
      unsupported: true,
    }));
    await expect(store.resolve('child')).resolves.toEqual([]);
    await store.set('other', read);
    const failure = await store.resolve('child').catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ForkParentsUnsupportedError);
    expect(String(failure)).toContain('VS Codeを更新');
    expect(String(failure)).not.toContain('時間をおいて');
    // 足した会話そのものは、分岐元を読まなくても開ける
    await expect(store.resolve('other')).resolves.toEqual(read);
    await expect(store.read('child')).resolves.toBeUndefined();
  });

  it('ほかの利用者に読ませず、書きかけの古い残りだけを片付ける', async () => {
    await create().set('a', read);
    expect(statSync(join(dir, 'a.json')).mode & 0o077).toBe(0);
    const old = join(dir, '.old.tmp');
    const recent = join(dir, '.recent.tmp');
    writeFileSync(old, '');
    writeFileSync(recent, '');
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    utimesSync(old, yesterday, yesterday);
    await create().set('b', []);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });

  it('分岐元を読めず、ほかの記録も壊れていれば、足した会話があるものとして扱う', async () => {
    unread = true;
    await create().set('dropped', []);
    writeFileSync(join(dir, 'other.json'), '{');
    await expect(create().resolve('child')).rejects.toThrow('分岐元を確かめられない');
  });

  it('記録や置き場を読めないときは、「無い」とせずに投げる', async () => {
    mkdirSync(join(dir, 'a.json'));
    await expect(create().read('a')).rejects.toThrow('記録を読めません（EISDIR）');
    unread = true;
    const file = join(dir, 'file');
    writeFileSync(file, '');
    const store = new AgySessionRootStore(file, async () => ({ parentOf, unread }));
    await expect(store.resolve('child')).rejects.toThrow('記録');
  });

  it.skipIf(process.getuid?.() === 0)('置き場の一覧だけを読めないときも投げる', async () => {
    unread = true;
    await create().set('other', read);
    chmodSync(dir, 0o300);
    try {
      await expect(create().resolve('child')).rejects.toThrow('置き場を読めません');
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('置き換えに失敗しても、書きかけを残さない', async () => {
    mkdirSync(join(dir, 'a.json', 'x'), { recursive: true });
    await expect(create().set('a', read)).rejects.toThrow();
    expect(readdirSync(dir)).toEqual(['a.json']);
  });

  it('書いている途中の内容を、記録として見せない', async () => {
    await create().set('a', read);
    const { ino } = statSync(join(dir, 'a.json'));
    await create().set('a', []);
    // 上書きではなく、書き終えた別のファイルへ置き換わる
    expect(statSync(join(dir, 'a.json')).ino).not.toBe(ino);
  });

  it('分岐元が循環していても終わる', async () => {
    parentOf = new Map([
      ['a', 'b'],
      ['b', 'a'],
    ]);
    await expect(create().resolve('a')).resolves.toEqual([]);
  });

  it.each(['{', '{}', '[{"path":"/ro","access":"other"}]', '[{"path":"/ro","access":"read"}]'])(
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
