import { beforeEach, describe, expect, it } from 'vitest';
import { Conversation } from '../../src/core/conversation';
import {
  copyPast,
  isOutdated,
  MAX_PAST_ITEMS,
  newestItems,
  type PastItem,
} from '../../src/core/past';
import { ConversationStore } from '../../src/core/store';
import { FAKE_KEY, FakeProvider, itemsOf, temporaryDir } from './helpers';

const past = { ref: 'r1', cwd: '/work', title: '題', updatedAt: '2026-12-01T00:00:00.000Z' };
const later = { ...past, updatedAt: '2026-12-02T00:00:00.000Z' };
const talk = (...texts: string[]): PastItem[] => texts.map((text) => ({ kind: 'user', text }));

let store: ConversationStore;
let cli: FakeProvider;
beforeEach(() => {
  store = new ConversationStore(temporaryDir());
  cli = new FakeProvider('codex');
});
const copy = (items: PastItem[], from = past): string =>
  copyPast(store, 'codex', from, newestItems(items));
function load(id: string): Conversation {
  const chat = Conversation.load(id, {
    ...{ store, provider: cli, owner: 'w' },
    onChange: () => undefined,
    onPlan: () => undefined,
  });
  if (chat === undefined) throw new Error('会話が無い');
  return chat;
}
const textsOf = (id: string) => itemsOf(store.readItems(id), 'user').map(({ text }) => text);

describe('前の会話の写し', () => {
  it('前のやり取りを出し、続きを元の会話へ送る。題と動いた時刻は変えない', () => {
    const chat = load(copy(talk('前の依頼')));
    expect(chat.info).toMatchObject({ title: '題', status: 'idle', lastActiveAt: past.updatedAt });
    expect(chat.send('続き', 'default')).toBeUndefined();
    expect(cli.starts[0]).toMatchObject({ resume: 'r1', cwd: '/work', mode: 'default' });
    expect(textsOf(chat.info.id)).toEqual(['前の依頼', '続き']);
    expect(chat.info.title).toBe('題');
  });

  it('認証情報を、長さで切る前に伏せる', () => {
    const output = `${'a'.repeat(1_990)} ${FAKE_KEY}`;
    const id = copy([...talk(FAKE_KEY), { kind: 'tool', title: FAKE_KEY, output, status: 'done' }]);
    expect(JSON.stringify(store.readItems(id))).not.toContain(FAKE_KEY.slice(0, 9));
  });

  it('やり取りが無ければ、空の会話を作らない', () => {
    expect(() => copy([])).toThrow('1件も残っていない');
    expect(store.list().conversations).toEqual([]);
  });

  it('多すぎる分は、新しい物を残して省いたと出す', () => {
    const id = copy(talk(...Array.from({ length: MAX_PAST_ITEMS + 5 }, (_, i) => String(i))));
    expect(store.readItems(id)[0]).toMatchObject({ kind: 'notice', text: 'これより前は省いた' });
    expect(textsOf(id)).toHaveLength(MAX_PAST_ITEMS);
    expect(textsOf(id).at(-1)).toBe(String(MAX_PAST_ITEMS + 4));
  });

  it('CLIの側だけで進んだら写し直し、ここで続けた後は変えない', () => {
    const id = copy(talk('1'));
    const isOld = (from: typeof past): boolean => {
      const meta = store.readMeta(id);
      return meta !== undefined && isOutdated(meta, from);
    };
    expect([isOld(past), isOld(later)]).toEqual([false, true]);
    expect(copy(talk('1', '2'), later)).toBe(id);
    expect(textsOf(id)).toEqual(['1', '2']);
    load(id).send('ここの続き', 'default');
    expect(isOld({ ...later, updatedAt: '2027-01-01T00:00:00.000Z' })).toBe(false);
    copy(talk('9'), later);
    expect(textsOf(id)).toEqual(['1', '2', 'ここの続き']);
  });
});

it('CLIが返した設定だけを残し、CLIを動かし直したら、また届くまで消す', () => {
  const chat = load(copy(talk('前の依頼')));
  expect(chat.info.profile).toBeUndefined();
  chat.send('続き', 'default');
  cli.emit({ type: 'profile', model: 'm1', permission: 'default' });
  cli.emit({ type: 'profile', permission: 'plan' });
  expect(chat.info.profile).toEqual({ model: 'm1', permission: 'plan' });
  cli.emit({ type: 'failure', message: '止まった', fatal: true });
  chat.send('もう1回', 'default');
  expect(chat.info.profile).toBeUndefined();
});
