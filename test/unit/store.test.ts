import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { OWNER_CONFIRM_MS, OWNER_STALE_MS } from '../../src/core/marks';
import { ConversationStore, type ConversationMeta } from '../../src/core/store';
import { temporaryDir } from './helpers';

const meta: ConversationMeta = {
  id: 'c1',
  cli: 'claude',
  cwd: '/work',
  title: '会話',
  mode: 'default',
  createdAt: '2026-12-30T00:00:00Z',
  running: false,
  status: 'idle',
  lastActiveAt: '2026-12-30T00:00:00Z',
  waiting: [],
  closed: false,
};
let root: string;
let store: ConversationStore;
beforeEach(() => {
  root = temporaryDir();
  store = new ConversationStore(root);
  store.create(meta);
});
const file = (...parts: string[]) => join(root, 'conversations', 'c1', ...parts);

it('消えた持ち主の印を2つのウィンドウが同時に引き取っても、先に取ったほうの印を消さない', () => {
  store.claimOwner('c1', 'a');
  const path = join(root, 'conversations', 'c1', 'owner.json');
  const kill = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
    // bが「aは居ない」と分かった直後に、cが引き取った
    writeFileSync(path, JSON.stringify({ owner: 'c', pid: process.pid }));
    throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
  });
  onTestFinished(() => kill.mockRestore());
  expect(store.claimOwner('c1', 'b')).toBe(false);
  expect(store.ownerOf('c1')).toBe('c');
});

describe('会話の保存', () => {
  it('同じ番号の項目は、後の行が勝ち、並びは初めのまま', () => {
    store.appendItem('c1', { id: 'a', kind: 'text', text: '書きかけ', done: false });
    store.appendItem('c1', { id: 'b', kind: 'user', text: '次' });
    store.appendItem('c1', { id: 'a', kind: 'text', text: '全文', done: true });
    expect(store.readItems('c1').map((i) => i.id)).toEqual(['a', 'b']);
    expect(store.readItems('c1')[0]).toMatchObject({ text: '全文' });
  });

  it('書きかけで終わった行だけを失い、その後に足した項目も読める', () => {
    const good = JSON.stringify({ id: 'a', kind: 'user', text: 'x' });
    writeFileSync(file('items.jsonl'), `${good}\n{"id":"b"`);
    expect(store.readItems('c1')).toHaveLength(1);
    store.appendItem('c1', { id: 'c', kind: 'user', text: '続き' });
    expect(store.readItems('c1').map((i) => i.id)).toEqual(['a', 'c']);
  });

  it('会話は、最後に動いた順に並ぶ。書き直しただけでは変わらない', () => {
    store.create({ ...meta, id: 'c2', lastActiveAt: '2026-12-30T02:00:00Z' });
    store.create({ ...meta, id: 'c3', lastActiveAt: '2026-12-30T01:00:00Z' });
    store.writeMeta(meta);
    expect(store.list().conversations.map(({ id }) => id)).toEqual(['c2', 'c3', 'c1']);
  });

  it('状態を残していない前の版の記録も読める', () => {
    const { id, cli, cwd, title, mode, createdAt, running } = meta;
    const old = { id, cli, cwd, title, mode, createdAt, running };
    writeFileSync(file('meta.json'), JSON.stringify(old));
    expect(store.readMeta('c1')).toEqual({ ...meta, lastActiveAt: createdAt });
  });

  it('止めた見張りの文がある引き継ぎも、無い前の版の引き継ぎも読め、文でなければ投げる', () => {
    const save = (handoff: object): void =>
      writeFileSync(file('meta.json'), JSON.stringify({ ...meta, handoff }));
    const handoff = { id: 'h1', step: 'stopping' };
    for (const good of [handoff, { ...handoff, watching: '見張り直し方' }]) {
      save(good);
      expect(store.readMeta('c1')?.handoff).toEqual(good);
    }
    for (const watching of [1, null, ['見張り直し方']]) {
      save({ ...handoff, watching });
      expect(() => store.readMeta('c1')).toThrow();
    }
  });

  it('フォルダーの外を指す番号を受け付けない', () => {
    expect(() => store.readMeta('../../etc')).toThrow();
    expect(() => store.readDecision('c1', '../meta')).toThrow();
  });

  it('無い会話はundefined、壊れた会話は投げる', () => {
    expect(store.readMeta('none')).toBeUndefined();
    mkdirSync(join(root, 'conversations', 'bad'));
    writeFileSync(join(root, 'conversations', 'bad', 'meta.json'), '{');
    expect(() => store.readMeta('bad')).toThrow();
  });
});

describe('会話を動かすウィンドウ', () => {
  it('生きているウィンドウからは引き取れず、手放したら引き取れる', () => {
    expect(store.claimOwner('c1', 'a')).toBe(true);
    expect(store.claimOwner('c1', 'a')).toBe(true);
    expect(store.claimOwner('c1', 'b')).toBe(false);
    store.releaseOwner('c1', 'b');
    expect(store.claimOwner('c1', 'b')).toBe(false);
    store.releaseOwner('c1', 'a');
    expect(store.claimOwner('c1', 'b')).toBe(true);
  });

  it('印が古いままなら、少し待ってから引き取る。前の持ち主は、更新で気づける', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    store.claimOwner('c1', 'a');
    const old = new Date(Date.now() - OWNER_STALE_MS - 1000);
    utimesSync(file('owner.json'), old, old);
    expect(store.claimOwner('c1', 'b')).toBe(false);
    vi.advanceTimersByTime(OWNER_CONFIRM_MS);
    expect(store.claimOwner('c1', 'b')).toBe(true);
    expect(store.touchOwner('c1', 'a')).toBe(false);
    expect(store.touchOwner('c1', 'b')).toBe(true);
  });
});

describe('引き取りの待ち', () => {
  it('スリープから戻った持ち主が印を更新すれば、引き取らない', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    store.claimOwner('c1', 'a');
    vi.advanceTimersByTime(3_600_000);
    expect(store.claimOwner('c1', 'b')).toBe(false);
    expect(store.touchOwner('c1', 'a')).toBe(true);
    vi.advanceTimersByTime(OWNER_CONFIRM_MS);
    expect(store.claimOwner('c1', 'b')).toBe(false);
  });
});

describe('決定', () => {
  it('初めの1つだけが残り、2つ目には初めの内容を返す', () => {
    const first = { answer: { kind: 'permission', allow: true }, decidedAt: '1' } as const;
    const second = { answer: { kind: 'permission', allow: false }, decidedAt: '2' } as const;
    expect(store.decide('c1', 'r1', first)).toEqual({ isFirst: true, decision: first });
    expect(store.decide('c1', 'r1', second)).toEqual({ isFirst: false, decision: first });
  });

  it('同じ回を送り始められるのは1つだけ', () => {
    expect(store.decisions.claimSending('c1', 'r1', 1)).toBe(true);
    expect(store.decisions.claimSending('c1', 'r1', 1)).toBe(false);
    expect(store.decisions.attempts('c1', 'r1')).toBe(1);
  });
});
