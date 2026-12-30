import { beforeEach, describe, expect, it } from 'vitest';
import { Conversation } from '../../src/core/conversation';
import { requestMarker } from '../../src/core/inbox';
import { ConversationStore } from '../../src/core/store';
import { FAKE_KEY, FakeProvider, itemsOf, temporaryDir } from './helpers';

let root: string;
let cli: FakeProvider;
beforeEach(() => {
  root = temporaryDir();
  cli = new FakeProvider();
});

const options = (owner: string) => ({
  store: new ConversationStore(root),
  provider: cli,
  owner,
  onChange: () => undefined,
  onPlan: () => undefined,
});
/** 1つ目の依頼で作業中の会話。 */
function working(): Conversation {
  const chat = Conversation.create({ cli: 'claude', cwd: '/work' }, options('a'));
  chat.send('1つ目', 'default');
  return chat;
}
function reopen(chat: Conversation, owner = 'b'): Conversation {
  const next = Conversation.load(chat.info.id, options(owner));
  if (next === undefined) throw new Error('会話が無い');
  return next;
}
const settled = () => new Promise((done) => setTimeout(done, 0));
const end = (interrupted = false) => cli.emit({ type: 'end', interrupted });
const waiting = (chat: Conversation) => chat.queue?.entries.map(({ text }) => text) ?? [];
const idOf = (chat: Conversation, text: string) =>
  chat.queue?.entries.find((entry) => entry.text === text)?.id ?? '';
/** CLIへ渡った文。印は除く。 */
const texts = () =>
  cli.sent.flatMap((s) => (s.type === 'answer' ? [] : [s.text.replace(/\n\n［.*$/, '')]));

describe('待ち行列', () => {
  it('応答が終わるたびに、先頭から1件ずつ送る', () => {
    const chat = working();
    chat.send('2つ目', 'default');
    chat.send('3つ目', 'plan');
    end();
    expect(texts()).toEqual(['1つ目', '2つ目']);
    expect([chat.status, chat.info.queued]).toEqual(['running', 1]);
    end();
    expect(cli.sent.at(-1)).toMatchObject({ mode: 'plan' });
    expect(texts()).toEqual(['1つ目', '2つ目', '3つ目']);
    expect(chat.queue).toBeUndefined();
  });

  it('次を続けて送る間は、終わったと残さない。最後の1件が終わると残す', () => {
    const chat = working();
    chat.send('2つ目', 'default');
    end();
    expect(chat.info.ended).toBeUndefined();
    end();
    expect(chat.info.ended?.how).toBe('done');
  });

  it('返事待ちの間は送らず、答えて作業が終わってから送る', () => {
    const chat = working();
    chat.send('2つ目', 'default');
    cli.emit({ type: 'plan', requestId: 'p', markdown: '# 案' });
    end();
    chat.poll();
    expect(texts()).toEqual(['1つ目']);
    const [plan] = itemsOf(chat.allItems, 'plan');
    chat.answer(plan?.id ?? '', { kind: 'plan', approve: true, comment: '' });
    end();
    expect(texts().at(-1)).toBe('2つ目');
  });

  it('直す・消す・並べ替えができる', () => {
    const chat = working();
    for (const text of ['a', 'b', 'c']) chat.send(text, 'default');
    chat.editQueue({ op: 'up', id: idOf(chat, 'c') });
    expect(waiting(chat)).toEqual(['a', 'c', 'b']);
    chat.editQueue({ op: 'down', id: idOf(chat, 'a') });
    chat.editQueue({ op: 'remove', id: idOf(chat, 'b') });
    chat.editQueue({ op: 'save', id: idOf(chat, 'c'), text: 'c2' });
    expect(waiting(chat)).toEqual(['c2', 'a']);
    expect(chat.editQueue({ op: 'remove', id: 'none' })).toMatch(/もう待ち行列に無い/);
  });

  it('直している間は送らず、直し終えた文を送る', () => {
    const chat = working();
    chat.send('古い文', 'default');
    const id = idOf(chat, '古い文');
    chat.editQueue({ op: 'edit', id });
    end();
    expect(texts()).toEqual(['1つ目']);
    chat.editQueue({ op: 'save', id, text: '新しい文' });
    expect(texts()).toEqual(['1つ目', '新しい文']);
  });

  it('中断すると送らずに残し、利用者が続けると送る', () => {
    const chat = working();
    chat.send('2つ目', 'default');
    chat.interrupt();
    end(true);
    chat.poll();
    expect(texts()).toEqual(['1つ目']);
    expect(chat.queue?.held).toBe('interrupted');
    chat.editQueue({ op: 'resume' });
    expect(texts()).toEqual(['1つ目', '2つ目']);
  });

  it('送信に失敗した1件は、先頭に戻して止める', async () => {
    const chat = working();
    chat.send('2つ目', 'default');
    chat.send('3つ目', 'default');
    end();
    cli.delivery = 'missing';
    cli.emit({ type: 'failure', message: '切れた', fatal: true });
    await settled();
    chat.poll();
    expect([waiting(chat), chat.queue?.held]).toEqual([['2つ目', '3つ目'], 'failed']);
    expect(chat.status).toBe('failed');
    expect(texts()).toEqual(['1つ目', '2つ目']);
  });

  it('開き直しても残り、利用者が続けるまで送らない', () => {
    const chat = working();
    chat.send('2つ目', 'default');
    chat.dispose();
    const next = reopen(chat);
    next.poll();
    expect(next.queue).toMatchObject({ entries: [{ text: '2つ目' }], held: 'reopened' });
    expect(texts()).toEqual(['1つ目']);
    next.editQueue({ op: 'resume' });
    expect(texts()).toEqual(['1つ目', '2つ目']);
  });

  it('認証情報は伏せて残す。同じウィンドウからは元の文を送り、開き直した後は伏せた文だと示す', () => {
    const chat = working();
    chat.send(`鍵は${FAKE_KEY}`, 'default');
    expect(JSON.stringify(chat.queue)).not.toContain(FAKE_KEY);
    expect(JSON.stringify(chat.queue)).not.toContain('isMasked');
    expect(JSON.stringify(new ConversationStore(root).readQueue(chat.info.id))).not.toContain(
      FAKE_KEY,
    );
    const next = (chat.dispose(), reopen(chat));
    expect(next.queue?.entries).toMatchObject([{ isMasked: true }]);
  });

  it('別のウィンドウから送った物も1回だけ積み、そのウィンドウからも操作できる', () => {
    const chat = working();
    const other = reopen(chat);
    other.send('外から', 'default');
    chat.poll();
    chat.poll();
    other.poll();
    expect([waiting(chat), waiting(other)]).toEqual([['外から'], ['外から']]);
    expect(itemsOf(other.allItems, 'user').at(-1)?.delivery).toBe('queued');
    other.editQueue({ op: 'remove', id: idOf(other, '外から') });
    chat.poll();
    expect(waiting(chat)).toEqual([]);
  });
});

describe('待ち行列の記録', () => {
  it('届いた印を残した直後に落ちた物は、送り直さない', async () => {
    const chat = working();
    chat.send('2つ目', 'default');
    end();
    const id = itemsOf(chat.allItems, 'user').at(-1)?.id ?? '';
    const store = new ConversationStore(root);
    const { id: conversation } = chat.info;
    store.queued.markSent(conversation, id);
    chat.dispose();
    const next = reopen(chat);
    await settled();
    next.poll();
    expect(texts()).toEqual(['1つ目', '2つ目']);
    expect(store.readQueue(conversation)).toMatchObject({ entries: [], sending: [] });
    expect(itemsOf(next.allItems, 'user').at(-1)?.delivery).toBe('sent');
  });

  it('壊れていたら理由を出し、会話は開ける', () => {
    const chat = working();
    chat.dispose();
    new ConversationStore(root).writeQueue(chat.info.id, {
      entries: [{ id: '../x' }],
      sending: [],
    });
    const next = reopen(chat);
    expect(itemsOf(next.allItems, 'notice').at(-1)?.text).toMatch(/待ち行列を読めない/);
    expect(next.queue).toBeUndefined();
  });
});

describe('応答の途中へ伝える', () => {
  it('作業を止めずに渡し、CLIが読むまで送信中と出す', () => {
    const chat = working();
    chat.tell('急ぎ', 'default');
    const said = () => itemsOf(chat.allItems, 'user').at(-1);
    expect(said()).toMatchObject({ text: '急ぎ', delivery: 'sending' });
    const id = said()?.id ?? '';
    expect(cli.sent.at(-1)).toEqual({ type: 'tell', id, text: `急ぎ\n\n${requestMarker(id)}` });
    cli.emit({ type: 'told', id, isRead: true });
    expect(said()?.delivery).toBe('sent');
    expect([chat.status, cli.interrupts]).toEqual(['running', 0]);
  });

  it('待ち行列の1件を、順番を待たずに伝える', () => {
    const chat = working();
    chat.send('a', 'default');
    chat.send('b', 'default');
    chat.editQueue({ op: 'tell', id: idOf(chat, 'b') });
    expect([waiting(chat), texts().at(-1)]).toEqual([['a'], 'b']);
  });

  it('読まれないまま応答が終わったら、待ち行列の先頭に戻して次に送る', async () => {
    const chat = working();
    chat.send('後の分', 'default');
    chat.tell('急ぎ', 'default');
    cli.delivery = 'missing';
    end();
    await settled();
    chat.poll();
    expect(texts().at(-1)).toBe('急ぎ');
    expect(waiting(chat)).toEqual(['後の分']);
  });

  it('中断で取り消された物は、送らずに待ち行列に残す', () => {
    const chat = working();
    chat.tell('急ぎ', 'default');
    const id = itemsOf(chat.allItems, 'user').at(-1)?.id ?? '';
    chat.interrupt();
    cli.emit({ type: 'told', id, isRead: false });
    end(true);
    chat.poll();
    expect(chat.queue).toMatchObject({ entries: [{ text: '急ぎ' }], held: 'interrupted' });
    expect(chat.status).toBe('idle');
  });

  it('許可を待っている間は断る', () => {
    const chat = working();
    cli.emit({ type: 'permission', requestId: 'r', title: 'Bash', detail: 'ls' });
    expect(chat.tell('急ぎ', 'default')).toMatch(/先に/);
  });
});

describe('CLIが自分から始めた応答', () => {
  it('作業中と出し、中断できる。その間に送った物は待ち行列に入る', () => {
    const chat = working();
    end();
    cli.emit({ type: 'begin' });
    expect(chat.status).toBe('running');
    chat.send('2つ目', 'default');
    expect(waiting(chat)).toEqual(['2つ目']);
    chat.interrupt();
    expect(cli.interrupts).toBe(1);
  });

  it('中断した後に裏の作業が残っていれば、そう出す', () => {
    const chat = working();
    cli.background = 2;
    end(true);
    expect(itemsOf(chat.allItems, 'notice').at(-1)?.text).toMatch(/裏の作業が2件残っている/);
  });
});
