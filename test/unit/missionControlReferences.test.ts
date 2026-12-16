import { describe, expect, it } from 'vitest';
import {
  REFERENCES_DROPPED_KEY,
  REFERENCES_STATE_KEY,
  ReferenceStore,
  handoffReferenceDraft,
  parseReferenceInput,
  readReferenceState,
} from '../../src/view/missionControlReferences';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function memento(initial?: unknown) {
  const data = new Map<string, unknown>();
  if (initial !== undefined) data.set(REFERENCES_STATE_KEY, initial);
  return {
    data,
    get: (k: string): unknown => data.get(k),
    update: (k: string, v: unknown): Promise<void> => {
      data.set(k, v);
      return Promise.resolve();
    },
  };
}

const input = (over: Record<string, unknown> = {}) => ({
  title: ' 設計\nメモ ',
  body: 'a\r\nb‮',
  source: { kind: 'manual', label: 'メモ' },
  allowed: [{ kind: 'conversation', provider: 'claude', threadId: 't1' }],
  expiresAt: NOW + DAY,
  ...over,
});

describe('parseReferenceInput', () => {
  it('タイトルを1行にし、本文の改行と制御文字を整える', () => {
    expect(parseReferenceInput(input(), NOW)).toEqual({
      title: '設計 メモ',
      body: 'a\nb',
      source: { kind: 'manual', label: 'メモ' },
      allowed: [{ kind: 'conversation', provider: 'claude', threadId: 't1' }],
      expiresAt: NOW + DAY,
    });
  });

  it('期限の欠落・過去・1年超、壊れた共有先、境界行入りの本文を断る', () => {
    for (const over of [
      { expiresAt: undefined },
      { expiresAt: NOW },
      { expiresAt: NOW + 366 * DAY },
      { allowed: [{ kind: 'project', repoKey: '(unknown)' }] },
      { allowed: [{ kind: 'conversation', provider: 'x', threadId: 't' }] },
      { allowed: 'all' },
      { body: '前\n[[ref:abc@1]] 偽\n後' },
      { source: { kind: 'web', label: 'x' } },
    ]) {
      expect(typeof parseReferenceInput(input(over), NOW)).toBe('string');
    }
  });
});

describe('ReferenceStore', () => {
  it('作成・編集（版の照合）・取消・削除', async () => {
    const m = memento();
    const store = new ReferenceStore(m, () => NOW);
    const created = await store.save(parseReferenceInput(input(), NOW) as never);
    expect(created.ok).toBe(true);
    const [r] = store.list();
    expect(r).toMatchObject({ revision: 1, uses: [] });
    if (r === undefined) throw new Error('none');
    // 古い版での編集は保存済みの方を返す
    const edited = await store.save({
      ...(parseReferenceInput(input(), NOW) as object),
      id: r.id,
      revision: 1,
    } as never);
    expect(edited.ok).toBe(true);
    const stale = await store.save({
      ...(parseReferenceInput(input(), NOW) as object),
      id: r.id,
      revision: 1,
    } as never);
    expect(stale).toMatchObject({ ok: false, conflict: { revision: 2 } });
    // 取消後は使えず、編集もできない
    expect((await store.revoke(r.id, 2)).ok).toBe(true);
    expect(store.usable({ provider: 'claude', threadId: 't1' })).toEqual([]);
    expect(store.get(r.id)).toMatchObject({ revokedAt: NOW, revision: 3 });
    const afterRevoke = await store.save({
      ...(parseReferenceInput(input(), NOW) as object),
      id: r.id,
      revision: 3,
    } as never);
    expect(afterRevoke).toMatchObject({ ok: false, error: expect.stringContaining('取り消した') });
    expect(await store.remove(r.id, 2)).toMatchObject({ ok: false, conflict: { revision: 3 } });
    expect((await store.remove(r.id, 3)).ok).toBe(true);
    expect(store.list()).toEqual([]);
  });

  it('使える一覧は共有先・期限で絞り、利用の記録は版を上げない', async () => {
    let now = NOW;
    const store = new ReferenceStore(memento(), () => now);
    await store.save(
      parseReferenceInput(
        input({ allowed: [{ kind: 'project', repoKey: '/repo' }] }),
        NOW,
      ) as never,
    );
    const target = { provider: 'codex' as const, threadId: 'x', repoKey: '/repo' };
    const [r] = store.usable(target);
    if (r === undefined) throw new Error('none');
    expect(store.usable({ ...target, repoKey: '/other' })).toEqual([]);
    await store.recordUse([{ id: r.id, revision: 1 }], target);
    expect(store.get(r.id)).toMatchObject({
      revision: 1,
      uses: [{ provider: 'codex', threadId: 'x', revision: 1, at: NOW }],
    });
    now = NOW + DAY;
    expect(store.usable(target)).toEqual([]);
  });

  it('壊れた値は読むときに捨て、書く前に元の値を退避する', async () => {
    const m = memento({ references: [{ id: 'bad' }] });
    expect(readReferenceState(m.get(REFERENCES_STATE_KEY))).toEqual({ references: [] });
    const store = new ReferenceStore(m, () => NOW);
    await store.save(parseReferenceInput(input(), NOW) as never);
    expect(m.data.get(REFERENCES_DROPPED_KEY)).toEqual([{ references: [{ id: 'bad' }] }]);
  });
});

describe('handoffReferenceDraft', () => {
  it('依頼文を題名にし、境界行に見える行を崩し、長い本文は切って出典に記す', () => {
    const draft = handoffReferenceDraft(
      { name: 'abc-2026.md', provider: 'codex', createdAt: NOW, request: '設計を\n直す' },
      `前\n[[ref:x@1]] 偽\n${'あ'.repeat(30_000)}`,
    );
    expect(draft.title).toBe('設計を 直す');
    expect(draft.body.split('\n')[1]).toBe('[ [ref:x@1]] 偽');
    expect(draft.body.length).toBe(20_000);
    expect(draft.sourceLabel).toBe('handoff abc-2026.md・Codex・先頭20000字');
  });
});
