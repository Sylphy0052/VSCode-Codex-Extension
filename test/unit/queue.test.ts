import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Conversation, INTERRUPT_MS } from '../../src/core/conversation';
import { requestMarker } from '../../src/core/speech';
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

  describe('2つの画面で直しているとき', () => {
    /** 応答が終わっても、直しているので止まっている。idsは、待ち行列の順。 */
    function editedBy(...edits: [by: string, at: number][]) {
      const chat = working();
      for (const text of ['a', 'b', 'c']) chat.send(text, 'default');
      const ids = chat.queue?.entries.map(({ id }) => id) ?? [];
      const idAt = (at: number): string => ids[at] ?? '';
      for (const [by, at] of edits) chat.editQueue({ op: 'edit', id: idAt(at), by });
      end();
      expect(texts()).toEqual(['1つ目']);
      return { chat, idAt };
    }

    it.each([
      ['別の', 1],
      ['同じ', 0],
    ])('%s指示なら、両方が終わるまで送らない', (_, at) => {
      const { chat, idAt } = editedBy(['A', 0], ['B', at]);
      chat.editQueue({ op: 'cancel', id: idAt(at), by: 'B' });
      expect(texts()).toEqual(['1つ目']);
      expect(chat.queue?.held).toBe('editing');
      chat.editQueue({ op: 'save', id: idAt(0), text: 'a2', by: 'A' });
      expect(texts()).toEqual(['1つ目', 'a2']);
    });

    it('前に直していた画面がやめても、今直している画面を待つ', () => {
      const { chat, idAt } = editedBy(['A', 1]);
      // ほかの画面で続けて送った後、同じ指示をその画面で直し始めた
      chat.editQueue({ op: 'resume' });
      expect(texts()).toEqual(['1つ目', 'a']);
      chat.editQueue({ op: 'edit', id: idAt(1), by: 'B' });
      chat.editQueue({ op: 'cancel', id: idAt(1), by: 'A' });
      end();
      expect(texts()).toEqual(['1つ目', 'a']);
      chat.editQueue({ op: 'save', id: idAt(1), text: 'b2', by: 'B' });
      expect(texts()).toEqual(['1つ目', 'a', 'b2']);
    });

    it('片方のタブを閉じたら、もう片方が保存しても、続けるまで送らない', () => {
      const { chat, idAt } = editedBy(['A', 0], ['B', 1]);
      chat.editQueue({ op: 'leave', id: idAt(1), by: 'B' });
      chat.editQueue({ op: 'save', id: idAt(0), text: 'a2', by: 'A' });
      expect(texts()).toEqual(['1つ目']);
      expect(chat.queue?.held).toBe('left');
      chat.editQueue({ op: 'resume' });
      expect(texts()).toEqual(['1つ目', 'a2']);
    });

    it('直している指示をほかの画面で消したら、残りを続けて送る', () => {
      const { chat, idAt } = editedBy(['A', 0]);
      chat.editQueue({ op: 'remove', id: idAt(1), by: 'B' });
      expect(texts()).toEqual(['1つ目']);
      chat.editQueue({ op: 'remove', id: idAt(0), by: 'B' });
      expect(texts()).toEqual(['1つ目', 'c']);
    });
  });

  it('直している指示をほかの画面で今すぐ伝えたら、残りは応答の後に続けて送る', () => {
    const chat = working();
    for (const text of ['a', 'b']) chat.send(text, 'default');
    const id = idOf(chat, 'a');
    chat.editQueue({ op: 'edit', id, by: 'A' });
    expect(chat.queue?.held).toBe('editing');
    expect(chat.editQueue({ op: 'tell', id, by: 'B' })).toBeUndefined();
    expect(chat.queue?.held).toBeUndefined();
    cli.emit({ type: 'told', id, isRead: true });
    end();
    expect(texts().at(-1)).toBe('b');
  });

  it('直した文を保存できなければ、直す前の文を送らずに止める', () => {
    const chat = working();
    chat.send('a', 'default');
    const id = idOf(chat, 'a');
    chat.editQueue({ op: 'edit', id });
    end();
    const text = 'a ［画像 0123456789ab.png］';
    expect(chat.editQueue({ op: 'save', id, text })).toBeDefined();
    expect(texts()).toEqual(['1つ目']);
    expect(chat.queue).toMatchObject({ held: 'left', entries: [{ text: 'a' }] });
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

  it('預かった文は伏せる前のまま送り、ほかのウィンドウが直した後は、直した文を送る', () => {
    const chat = working();
    chat.send(`鍵は${FAKE_KEY}`, 'default');
    end();
    expect(texts().at(-1)).toBe(`鍵は${FAKE_KEY}`);
    cli.emit({ type: 'text', id: 't', text: 'はい', part: 'full' });
    chat.send('古い文', 'default');
    const { id } = chat.info;
    const store = new ConversationStore(root);
    // 長く止まっている間に引き取られ、直してから閉じられた
    store.releaseOwner(id, 'a');
    const next = reopen(chat);
    next.editQueue({ op: 'save', id: idOf(next, '古い文'), text: '新しい文' });
    chat.poll();
    next.dispose();
    chat.poll();
    chat.editQueue({ op: 'resume' });
    expect(texts().at(-1)).toBe('新しい文');
  });

  it('読まれる前に中断した発言は、会話に出さず、伏せる前の文を待ち行列の先頭に戻す', () => {
    const chat = Conversation.create({ cli: 'claude', cwd: '/work' }, options('a'));
    chat.send(`鍵は${FAKE_KEY}`, 'default');
    chat.tell('急ぎ', 'default');
    const [first, second] = itemsOf(chat.allItems, 'user');
    chat.interrupt();
    cli.emit({ type: 'unread' }, { type: 'told', id: second?.id ?? '', isRead: false });
    end(true);
    expect(chat.queue).toMatchObject({ entries: [{}, { text: '急ぎ' }], held: 'interrupted' });
    expect(JSON.stringify(chat.queue)).not.toContain(FAKE_KEY);
    expect(itemsOf(chat.allItems, 'user')[0]).toMatchObject({ id: first?.id, delivery: 'queued' });
    chat.editQueue({ op: 'resume' });
    expect(texts().at(-1)).toBe(`鍵は${FAKE_KEY}`);
  });

  it.each([
    ['CLIが落ちた', 'failed', () => cli.emit({ type: 'failure', message: '切れた', fatal: true })],
    ['中断が時間切れになった', 'interrupted', () => vi.advanceTimersByTime(INTERRUPT_MS)],
    ['会話を閉じた', 'interrupted', (chat: Conversation) => chat.close()],
    ['ウィンドウを閉じた', 'reopened', (chat: Conversation) => chat.dispose()],
  ])('読まれる前に%sときも、直に送った発言を待ち行列に戻す', (_, held, stop) => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const chat = working();
    cli.hasUnread = true;
    chat.interrupt();
    stop(chat);
    chat.dispose();
    const next = reopen(chat);
    expect(waiting(next)).toEqual(['1つ目']);
    expect(next.queue?.held).toBe(held);
    expect(itemsOf(next.allItems, 'user')[0]?.delivery).toBe('queued');
    expect(texts()).toEqual(['1つ目']);
  });

  it.each([
    ['気づいた', (chat: Conversation) => chat.poll()],
    ['気づかずに閉じた', (chat: Conversation) => chat.dispose()],
  ])(
    'ほかのウィンドウに引き取られたら、%sときも、新しい持ち主の待ち行列を書き換えない',
    (_, stop) => {
      const chat = working();
      const store = new ConversationStore(root);
      cli.hasUnread = true;
      store.releaseOwner(chat.info.id, 'a');
      const next = reopen(chat);
      next.send('2つ目', 'default');
      next.send('新しい持ち主の分', 'default');
      const before = store.readQueue(chat.info.id);
      stop(chat);
      expect(store.readQueue(chat.info.id)).toEqual(before);
      expect(waiting(next)).toEqual(['新しい持ち主の分']);
    },
  );

  it('待ち行列から送って読まれる前に中断した物も、先頭に戻す', () => {
    const chat = working();
    chat.send('2つ目', 'default');
    chat.send('3つ目', 'default');
    end();
    chat.interrupt();
    cli.emit({ type: 'unread' });
    end(true);
    expect([waiting(chat), chat.queue?.held]).toEqual([['2つ目', '3つ目'], 'interrupted']);
  });

  it('読まれる前に届いた、前の作業の出来事では、届いたことにしない', () => {
    const chat = working();
    chat.send('2つ目', 'default');
    end();
    cli.hasUnread = true;
    cli.emit({ type: 'text', id: 't', text: '裏の作業が終わった', part: 'full' });
    expect(itemsOf(chat.allItems, 'user').at(-1)?.delivery).toBe('sending');
    cli.hasUnread = false;
    cli.emit({ type: 'text', id: 't2', text: 'はい', part: 'full' });
    expect(itemsOf(chat.allItems, 'user').at(-1)?.delivery).toBe('sent');
  });

  it('届いたかを確かめている間は、計画への指摘を待ち行列に入れずに断る', async () => {
    const chat = working();
    chat.send('2つ目', 'default');
    end();
    cli.hasUnread = true;
    cli.emit({ type: 'plan', requestId: 'p', markdown: '# 案' });
    chat.dispose();
    cli.delivery = 'delivered';
    const next = reopen(chat);
    expect(next.send('指摘', 'default')).toMatch(/確かめている/);
    expect(next.queue).toBeUndefined();
    await settled();
    expect(next.send('指摘', 'default')).toBeUndefined();
    expect(itemsOf(next.allItems, 'plan')[0]).toMatchObject({ state: 'revised', comment: '指摘' });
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

  it.each([
    ['渡す前', false],
    ['渡した印を残した後', true],
  ])('%sに落ちた物は、届いていなければ待ち行列の先頭に戻す', async (_, isClaimed) => {
    const chat = working();
    chat.send('3つ目', 'default');
    const { id } = chat.info;
    chat.dispose();
    const store = new ConversationStore(root);
    const { entries } = store.readQueue(id) as { entries: object[] };
    const sending = [{ ...entries[0], id: 's1', text: '2つ目' }];
    store.writeQueue(id, { entries, sending });
    if (isClaimed) store.queued.claimSending(id, 's1', 1);
    cli.delivery = 'missing';
    const next = reopen(chat);
    // 届いたかを確かめるのは、渡した印があるときだけ
    expect(waiting(next)).toEqual(isClaimed ? ['3つ目'] : ['2つ目', '3つ目']);
    await settled();
    expect(waiting(next)).toEqual(['2つ目', '3つ目']);
    expect(store.readQueue(id)).toMatchObject({ held: 'reopened', sending: [] });
    expect(texts()).toEqual(['1つ目']);
  });

  it('壊れていたら理由を出し、次に預かっても、元の記録を上書きしない', () => {
    const chat = working();
    chat.dispose();
    const store = new ConversationStore(root);
    const broken = { entries: [{ id: '../x', text: '残っていた指示' }], sending: [] };
    store.writeQueue(chat.info.id, broken);
    const next = reopen(chat);
    expect(itemsOf(next.allItems, 'notice').at(-1)?.text).toMatch(/待ち行列を読めない/);
    expect(next.queue).toBeUndefined();
    next.send('次', 'default');
    next.send('その次', 'default');
    expect(waiting(next)).toEqual(['その次']);
    const folder = join(root, 'conversations', chat.info.id);
    const kept = readdirSync(folder).filter((name) => name.startsWith('queue.unreadable-'));
    expect(kept.map((name) => readFileSync(join(folder, name), 'utf8'))).toEqual([
      JSON.stringify(broken),
    ]);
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
    // 確かめている間も、続きがあるので「終わった」とは残さない
    expect([chat.status, chat.info.ended]).toEqual(['idle', undefined]);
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

  it('別のウィンドウから伝えた物は、先に応答が終わっていれば、ふつうの発言として1回だけ送る', () => {
    const chat = working();
    const other = reopen(chat);
    other.tell('途中へ', 'default');
    chat.poll();
    const told = cli.sent.at(-1);
    if (told?.type !== 'tell') throw new Error('途中へ伝えていない');
    cli.emit({ type: 'told', id: told.id, isRead: true });
    other.tell('終わった後へ', 'default');
    end();
    chat.poll();
    chat.poll();
    expect(cli.sent.slice(1).map(({ type }) => type)).toEqual(['tell', 'send']);
    expect(texts().at(-1)).toBe('終わった後へ');
    cli.emit({ type: 'text', id: 't', text: 'はい', part: 'full' });
    other.poll();
    expect(itemsOf(other.allItems, 'user').at(-1)?.delivery).toBe('sent');
  });

  it('別のウィンドウから伝えた物は、先に中断していれば、続けるまで送らない', () => {
    const chat = working();
    const other = reopen(chat);
    other.tell('途中へ', 'default');
    chat.interrupt();
    end(true);
    chat.poll();
    chat.poll();
    other.poll();
    expect(texts()).toEqual(['1つ目']);
    expect(chat.queue).toMatchObject({ entries: [{ text: '途中へ' }], held: 'interrupted' });
    expect(itemsOf(other.allItems, 'user').at(-1)?.delivery).toBe('queued');
  });

  it('別のウィンドウから伝えた物を待ち行列に戻した直後に落ちても、2件にしない', () => {
    const chat = working();
    const other = reopen(chat);
    other.tell('途中へ', 'default');
    chat.interrupt();
    end(true);
    const store = new ConversationStore(root);
    const { id } = chat.info;
    const [request] = store.requests.all(id);
    // 待ち行列に入れた後、依頼に印を付ける前に落ちた
    store.requests.take(id, request?.id ?? '', 'owner');
    const entry = { id: `q-${request?.id}`, text: '途中へ', mode: 'default', createdAt: 'x' };
    store.writeQueue(id, { held: 'interrupted', entries: [entry], sending: [] });
    store.releaseOwner(id, 'a');
    const next = reopen(chat, 'c');
    next.poll();
    next.poll();
    expect(waiting(next)).toEqual(['途中へ']);
    expect(store.requests.pending(id)).toEqual([]);
    expect(texts()).toEqual(['1つ目']);
  });

  it('別のウィンドウからの発言を待ち行列に戻した直後に落ちても、二重に送らない', async () => {
    const chat = working();
    end();
    const other = reopen(chat);
    other.send('外から', 'default');
    chat.poll();
    const store = new ConversationStore(root);
    const { id } = chat.info;
    const [request] = store.requests.all(id);
    // 閉じる手順を踏まずに落ちた
    store.releaseOwner(id, 'a');
    // 待ち行列に入れた後、依頼に印を付ける前に落ちた
    const entry = { id: `q-${request?.id}`, text: '外から', mode: 'default', createdAt: 'x' };
    store.writeQueue(id, { entries: [entry], sending: [] });
    cli.delivery = 'missing';
    const next = reopen(chat, 'c');
    await settled();
    next.poll();
    expect(waiting(next)).toEqual(['外から']);
    expect(texts()).toEqual(['1つ目', '外から']);
  });

  it('別のウィンドウから届いた発言が読まれる前に中断したら、待ち行列の先頭に戻す', () => {
    const chat = working();
    end();
    const other = reopen(chat);
    other.send('外から', 'default');
    chat.poll();
    expect(texts().at(-1)).toBe('外から');
    chat.interrupt();
    cli.emit({ type: 'unread' });
    end(true);
    chat.poll();
    other.poll();
    expect([waiting(chat), waiting(other)]).toEqual([['外から'], ['外から']]);
    expect(texts()).toEqual(['1つ目', '外から']);
    expect(itemsOf(other.allItems, 'user').at(-1)?.delivery).toBe('queued');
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

describe('画像と`/`コマンド', () => {
  const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
  /** 貼り付けて、まだ送っていない画像。 */
  const pasted = (): string => new ConversationStore(root).images.add(PNG);
  const last = () => cli.sent.at(-1);
  const image = { path: expect.stringMatching(/\.png$/), type: 'image/png' };

  it('始めの発言、待ち行列、応答の途中のどれでも、番号を付けた文と画像を渡す', () => {
    const chat = Conversation.create({ cli: 'claude', cwd: '/work' }, options('a'));
    chat.send(`見て ${pasted()}`, 'default');
    expect(last()).toEqual({
      type: 'send',
      text: '見て ［画像 1］',
      mode: 'default',
      images: [image],
    });
    chat.tell(`急ぎ ${pasted()}`, 'default');
    expect(last()).toMatchObject({ type: 'tell', images: [image] });
    expect(texts().at(-1)).toBe('急ぎ ［画像 1］');
    const told = last();
    if (told?.type === 'tell') cli.emit({ type: 'told', id: told.id, isRead: true });
    chat.send(`次 ${pasted()}`, 'default');
    end();
    expect(last()).toMatchObject({ type: 'send', images: [image] });
    expect(texts().at(-1)).toBe('次 ［画像 1］');
  });

  it.each(['send', 'tell'] as const)('画像が残っていなければ、%sで送らずに理由を返す', (how) => {
    const chat = working();
    const gone = '［画像 0123456789ab.png］';
    expect(chat[how](`見て ${gone}`, 'default')).toContain('残っていない');
    expect(chat.queue).toBeUndefined();
    expect(texts()).toEqual(['1つ目']);
  });

  it('待ち行列の文を直して画像を足しても、残っていない物は断る', () => {
    const chat = working();
    chat.send('2つ目', 'default');
    const id = idOf(chat, '2つ目');
    const text = '2つ目 ［画像 0123456789ab.png］';
    expect(chat.editQueue({ op: 'save', id, text })).toContain('残っていない');
    expect(waiting(chat)).toEqual(['2つ目']);
  });

  it('計画への指摘に画像を付けたら、差し戻さずに断る。外せば届く', () => {
    const chat = Conversation.create({ cli: 'claude', cwd: '/work' }, options('a'));
    chat.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: '## 結論\n索引を作る。' });
    expect(chat.send(`ここ ${pasted()}`, 'default')).toContain('画像は付けられない');
    expect(cli.sent.filter((s) => s.type === 'answer')).toEqual([]);
    chat.send('ここ', 'default');
    expect(last()).toMatchObject({ type: 'answer', answer: { approve: false, comment: 'ここ' } });
  });

  it('計画への返事を待つ間のコマンドは、指摘として渡さずに断る', () => {
    const chat = Conversation.create({ cli: 'claude', cwd: '/work' }, options('a'));
    chat.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: '## 結論\n索引を作る。' });
    expect(chat.send('/compact', 'default')).toContain('先に計画へ答える');
    expect(cli.sent.filter((s) => s.type === 'answer')).toEqual([]);
  });

  it('CLIへ渡すと一部が消える文は、送る・伝える・待ち行列で直すのどれでも断る', () => {
    const chat = working();
    cli.refused = { text: '/compact 要点', reason: '文は付けられない' };
    chat.send('2つ目', 'default');
    const save = { op: 'save', id: idOf(chat, '2つ目'), text: '/compact 要点' } as const;
    expect([
      chat.send('/compact 要点', 'default'),
      chat.tell('/compact 要点', 'default'),
      chat.editQueue(save),
    ]).toEqual(Array(3).fill('文は付けられない'));
    expect(waiting(chat)).toEqual(['2つ目']);
  });

  it('待ち行列から送ったコマンドは、届いたかを記録から決めつけず、利用者に確かめる', async () => {
    const chat = working();
    chat.send('/compact', 'default');
    end();
    // 印が無いので記録には見つからないが、届いていないとは言えない
    cli.delivery = 'missing';
    cli.emit({ type: 'failure', message: '切れた', fatal: true });
    await settled();
    chat.poll();
    expect(itemsOf(chat.allItems, 'user').at(-1)).toMatchObject({
      text: '/compact',
      delivery: 'unknown',
    });
    expect(texts()).toEqual(['1つ目', '/compact']);
  });

  it('コマンドは応答の途中へ伝えられないと断り、待ち行列からは印を付けずに送る', () => {
    const chat = working();
    expect(chat.tell('/compact 要点', 'default')).toContain('待ち行列に入れる');
    chat.send('/compact 要点', 'default');
    const id = idOf(chat, '/compact 要点');
    expect(chat.editQueue({ op: 'tell', id })).toContain('待ち行列に入れる');
    expect(waiting(chat)).toEqual(['/compact 要点']);
    end();
    expect(last()).toMatchObject({ type: 'send', text: '/compact 要点' });
  });
});
