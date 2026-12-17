import { describe, expect, it } from 'vitest';
import {
  GROUPS_DROPPED_KEY,
  GROUPS_STATE_KEY,
  MAX_GROUP_REFS,
  SessionGroupStore,
  isGroupRef,
  parseGroupInput,
  readGroupState,
} from '../../src/view/missionControlGroups';

class FakeMemento {
  readonly values = new Map<string, unknown>();
  get(key: string): unknown {
    return this.values.get(key);
  }
  update(key: string, value: unknown): Promise<void> {
    // globalStateと同じく、保存した値は複製として残る
    this.values.set(key, JSON.parse(JSON.stringify(value)) as unknown);
    return Promise.resolve();
  }
}

const all = (): boolean => true;

describe('isGroupRef', () => {
  it('3つのCLIの参照を受け、それ以外を断る', () => {
    expect(isGroupRef('claude:abc')).toBe(true);
    expect(isGroupRef('codex:thread-1')).toBe(true);
    expect(isGroupRef('antigravity:conv-1')).toBe(true);
    expect(isGroupRef('gemini:x')).toBe(false);
    expect(isGroupRef('claude:')).toBe(false);
    expect(isGroupRef(':abc')).toBe(false);
    expect(isGroupRef('claude:a\nb')).toBe(false);
    expect(isGroupRef(1)).toBe(false);
  });
});

describe('parseGroupInput', () => {
  it('名前を1行にし、参照の重複を先に出た方だけ残す', () => {
    expect(
      parseGroupInput({ name: '  調査\nまとめ ', refs: ['claude:a', 'codex:b', 'claude:a'] }),
    ).toEqual({ name: '調査 まとめ', refs: ['claude:a', 'codex:b'] });
  });

  it('不正な入力は理由の文を返す', () => {
    expect(parseGroupInput(null)).toBe('グループの内容が不正です');
    expect(parseGroupInput({ name: ' ', refs: [] })).toBe('グループの名前を入れてください');
    expect(typeof parseGroupInput({ name: 'a', refs: ['bad'] })).toBe('string');
    expect(
      typeof parseGroupInput({
        name: 'a',
        refs: Array.from({ length: MAX_GROUP_REFS + 1 }, (_, i) => `claude:${String(i)}`),
      }),
    ).toBe('string');
    expect(parseGroupInput({ id: 'g', name: 'a', refs: [] })).toBe('グループの版が不正です');
  });
});

describe('readGroupState', () => {
  it('壊れた要素・idの重複・不正な参照を捨てる', () => {
    const state = readGroupState({
      version: 1,
      groups: [
        { id: 'g1', name: 'A', refs: ['claude:a', 'bad', 'codex:b'], revision: 1, updatedAt: 5 },
        { id: 'g1', name: 'dup', refs: [], revision: 1 },
        { id: 'g2', name: '', refs: [], revision: 1 },
        'x',
      ],
    });
    expect(state.groups).toEqual([
      { id: 'g1', name: 'A', refs: ['claude:a', 'codex:b'], revision: 1, updatedAt: 5 },
    ]);
  });

  it('新しい版の形は読まずに印を付ける', () => {
    expect(readGroupState({ version: 2, groups: [] })).toEqual({ groups: [], newer: true });
  });
});

describe('SessionGroupStore', () => {
  it('3つのCLIの会話を束ね、作り直したストア（再起動）でも順序と所属が残る', async () => {
    const memento = new FakeMemento();
    const store = new SessionGroupStore(memento, () => 100);
    const refs = ['antigravity:x', 'claude:a', 'codex:b'];
    const created = await store.save({ name: '横断', refs }, all);
    expect(created.ok).toBe(true);
    const reopened = new SessionGroupStore(memento);
    const [group] = reopened.list();
    expect(group?.name).toBe('横断');
    expect(group?.refs).toEqual(refs);
    expect(group?.revision).toBe(1);
    expect(memento.get(GROUPS_STATE_KEY)).toMatchObject({ version: 1 });
  });

  it('同じ会話IDの別CLIの参照を外すと、選んだ参照だけが消え他のグループは残る', async () => {
    const memento = new FakeMemento();
    const store = new SessionGroupStore(memento);
    await store.save({ name: 'A', refs: ['claude:same', 'codex:same'] }, all);
    await store.save({ name: 'B', refs: ['claude:same'] }, all);
    const [a] = store.list();
    if (a === undefined) throw new Error('グループが無い');
    const result = await store.save(
      { id: a.id, revision: a.revision, name: a.name, refs: ['codex:same'] },
      () => false,
    );
    expect(result.ok).toBe(true);
    expect(store.list().map((g) => [g.name, g.refs])).toEqual([
      ['A', ['codex:same']],
      ['B', ['claude:same']],
    ]);
  });

  it('並べ替えと名前の変更で版が上がり、古い版の保存は競合として断る', async () => {
    const store = new SessionGroupStore(new FakeMemento());
    await store.save({ name: 'A', refs: ['claude:a', 'codex:b'] }, all);
    const [g] = store.list();
    if (g === undefined) throw new Error('グループが無い');
    const moved = await store.save(
      { id: g.id, revision: 1, name: 'A2', refs: ['codex:b', 'claude:a'] },
      () => false,
    );
    expect(moved.ok && moved.saved?.revision).toBe(2);
    const stale = await store.save({ id: g.id, revision: 1, name: 'old', refs: [] }, all);
    expect(stale).toMatchObject({ ok: false, conflict: { name: 'A2', revision: 2 } });
  });

  it('履歴の一覧に無い会話は新しく足せないが、元からある参照は残せる', async () => {
    const store = new SessionGroupStore(new FakeMemento());
    const created = await store.save({ name: 'A', refs: ['claude:gone'] }, all);
    if (!created.ok || created.saved === undefined) throw new Error('作れなかった');
    const known = (ref: string): boolean => ref === 'codex:b';
    const kept = await store.save(
      { id: created.saved.id, revision: 1, name: 'A', refs: ['claude:gone', 'codex:b'] },
      known,
    );
    expect(kept.ok).toBe(true);
    const refused = await store.save(
      { id: created.saved.id, revision: 2, name: 'A', refs: ['claude:other'] },
      known,
    );
    expect(refused).toMatchObject({ ok: false });
    expect(store.list()[0]?.refs).toEqual(['claude:gone', 'codex:b']);
  });

  it('削除はグループだけを消し、版が違えば断る', async () => {
    const store = new SessionGroupStore(new FakeMemento());
    await store.save({ name: 'A', refs: ['claude:a'] }, all);
    const [g] = store.list();
    if (g === undefined) throw new Error('グループが無い');
    expect(await store.remove(g.id, 2)).toMatchObject({ ok: false, conflict: { id: g.id } });
    expect((await store.remove(g.id, 1)).ok).toBe(true);
    expect(store.list()).toEqual([]);
    expect(await store.remove(g.id, 1)).toMatchObject({ ok: false, conflict: null });
  });

  it('読むときに捨てる値があれば、書く前に元の値を退避する', async () => {
    const memento = new FakeMemento();
    const broken = { version: 1, groups: [{ id: 'g', name: 'A', refs: ['bad'], revision: 1 }] };
    memento.values.set(GROUPS_STATE_KEY, broken);
    const store = new SessionGroupStore(memento);
    await store.save({ name: 'B', refs: [] }, all);
    expect(memento.get(GROUPS_DROPPED_KEY)).toEqual([broken]);
  });

  it('同じ版から同時に保存すると、片方だけが通り、もう片方は競合になる', async () => {
    const store = new SessionGroupStore(new FakeMemento());
    await store.save({ name: 'A', refs: ['claude:a'] }, all);
    const [g] = store.list();
    if (g === undefined) throw new Error('グループが無い');
    const results = await Promise.all([
      store.save({ id: g.id, revision: 1, name: 'B', refs: g.refs }, all),
      store.save({ id: g.id, revision: 1, name: 'C', refs: g.refs }, all),
    ]);
    expect(results.map((r) => r.ok)).toEqual([true, false]);
    expect(store.list()).toMatchObject([{ name: 'B', revision: 2 }]);
  });

  it('本体の書き込みに失敗して保存し直しても、同じ値を二重に退避しない', async () => {
    const memento = new FakeMemento();
    const broken = { version: 1, groups: [{ id: 'g', name: 'A', refs: ['bad'], revision: 1 }] };
    memento.values.set(GROUPS_STATE_KEY, broken);
    let failNext = true;
    const store = new SessionGroupStore({
      get: (key) => memento.get(key),
      update: (key, value) => {
        if (key === GROUPS_STATE_KEY && failNext) {
          failNext = false;
          return Promise.reject(new Error('disk'));
        }
        return memento.update(key, value);
      },
    });
    expect(await store.save({ name: 'B', refs: [] }, all)).toMatchObject({ ok: false });
    expect(await store.save({ name: 'B', refs: [] }, all)).toMatchObject({ ok: true });
    expect(memento.get(GROUPS_DROPPED_KEY)).toEqual([broken]);
  });

  it('大きすぎる退避は中身を残さず大きさだけを記録する', async () => {
    const memento = new FakeMemento();
    const huge = { version: 1, groups: 'x'.repeat(300_000) };
    memento.values.set(GROUPS_STATE_KEY, huge);
    const store = new SessionGroupStore(memento);
    await store.save({ name: 'B', refs: [] }, all);
    expect(memento.get(GROUPS_DROPPED_KEY)).toEqual([
      { tooLarge: true, chars: JSON.stringify(huge).length },
    ]);
  });

  it('新しい版の形で保存されていたら書き換えない', async () => {
    const memento = new FakeMemento();
    const newer = { version: 2, groups: [{ something: true }] };
    memento.values.set(GROUPS_STATE_KEY, newer);
    const store = new SessionGroupStore(memento);
    expect(await store.save({ name: 'A', refs: [] }, all)).toMatchObject({ ok: false });
    expect(memento.get(GROUPS_STATE_KEY)).toEqual(newer);
    expect(store.isNewer()).toBe(true);
  });

  it('保存の失敗は理由の文で返す', async () => {
    const store = new SessionGroupStore({
      get: () => undefined,
      update: () => Promise.reject(new Error('disk')),
    });
    expect(await store.save({ name: 'A', refs: [] }, all)).toEqual({
      ok: false,
      error: 'グループを保存できませんでした',
    });
  });
});
