import { request as httpRequest } from 'node:http';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Conversation } from '../../src/core/conversation';
import { ToolServer } from '../../src/core/peers/server';
import { createTools } from '../../src/core/peers/tools';
import { REQUEST_LIMIT_MS } from '../../src/core/requests';
import { ConversationStore } from '../../src/core/store';
import type { Catalog, CliId } from '../../src/shared/model';
import { parseFromChat } from '../../src/shared/parse';
import { FAKE_KEY, FakeProvider, itemsOf, temporaryDir } from './helpers';

type Args = Record<string, unknown>;
interface Side {
  cli: FakeProvider;
  chat: Conversation;
}

let root: string;
let server: ToolServer;
let blocked: Partial<Record<CliId, string>>;
let catalog: Catalog;
let me: Side;
let you: Side;

const options = (cli: FakeProvider, owner: string) => {
  const store = new ConversationStore(root);
  return {
    ...{ store, provider: cli, owner, onChange: () => undefined, onPlan: () => undefined },
    makeTools: (speaker: Parameters<typeof createTools>[0]) =>
      createTools(speaker, {
        ...{ store, server },
        catalog: () => Promise.resolve(catalog),
        blocked: (each) => blocked[each],
      }),
  };
};
/** 1つ目の応答を終えた会話。 */
function open(id: CliId, owner: string, text: string): Side {
  const cli = new FakeProvider(id);
  const chat = Conversation.create({ cli: id, cwd: `/${owner}` }, options(cli, owner));
  chat.send(text, 'default');
  cli.starts[0]?.onSession(`ref-${owner}`);
  cli.emit({ type: 'end', interrupted: false });
  return { cli, chat };
}

beforeEach(() => {
  root = temporaryDir();
  server = new ToolServer();
  onTestFinished(() => server.dispose());
  blocked = {};
  catalog = { models: [{ id: 'big', name: 'Big', efforts: ['low', 'high'] }] };
  me = open('claude', 'a', '設計する');
  you = open('codex', 'b', '実装する');
});

async function call(side: Side, name: string, args: Args = {}) {
  const tools = side.cli.starts.at(-1)?.tools;
  if (tools === undefined) throw new Error('ツールが渡っていない');
  const message = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  };
  const { result } = (await tools.handle(message)) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  return { text: result.content[0]?.text ?? '', isError: result.isError === true };
}
const letterTo = (to: Side, body = '型を変えた', expectReply = false): Args => ({
  ...{ to: to.chat.info.id, body, expectReply },
});
/** 利用者が許可して、CLIが送る。 */
async function speak(args = letterTo(you), side = me) {
  side.cli.starts.at(-1)?.tools?.permit(args);
  return call(side, 'send_message', args);
}
const poll = (): void => {
  you.chat.poll();
  me.chat.poll();
};
const letter = () => itemsOf(me.chat.allItems, 'letter').at(-1);
const received = () => itemsOf(you.chat.allItems, 'user').filter(({ from }) => from !== undefined);
const told = (side = you): string[] =>
  side.cli.sent.flatMap((s) => (s.type === 'send' ? s.text : []));
const reply = (side = you): void =>
  side.cli.emit({ type: 'text', id: 't', text: '読んだ', part: 'full' });
const end = (side = you, interrupted = false): void => side.cli.emit({ type: 'end', interrupted });

describe('別の会話へ送る', () => {
  it('許可された文だけを、囲いに入れて相手へ届け、届いたことを送り手に出す', async () => {
    const said = await speak(letterTo(you, '型を変えた', true));
    expect(said).toMatchObject({ isError: false });
    expect(letter()).toMatchObject({ delivery: 'accepted', text: '型を変えた' });
    poll();
    expect(told().at(-1)).toContain('これは利用者の発言ではなく');
    expect(told().at(-1)).toContain('\n型を変えた\n</session-message id="');
    expect(told().at(-1)).toContain(`toに ${me.chat.info.id} を渡して送る`);
    expect(received()).toMatchObject([
      { text: '型を変えた', delivery: 'sending', from: { title: '設計する', cli: 'claude' } },
    ]);
    expect(letter()?.delivery).toBe('sending');
    reply();
    poll();
    expect([letter()?.delivery, received()[0]?.delivery]).toEqual(['sent', 'sent']);
  });

  it('許可が無ければ送らない', async () => {
    const said = await call(me, 'send_message', letterTo(you));
    expect(said).toMatchObject({ isError: true });
    expect(said.text).toContain('許可を確かめられない');
    poll();
    expect([told().length, letter()]).toEqual([1, undefined]);
  });

  it('1回の許可で通すのは、同じ中身の1通だけ', async () => {
    const tools = me.cli.starts.at(-1)?.tools;
    tools?.permit(letterTo(you, '1通目'));
    for (const args of [
      letterTo(you, '別の文'),
      letterTo(you, '1通目', true),
      letterTo(me, '1通目'),
    ]) {
      expect(await call(me, 'send_message', args)).toMatchObject({ isError: true });
    }
    // 中身の違う呼び出しでは、許可は減らない
    expect(await call(me, 'send_message', letterTo(you, '1通目'))).toMatchObject({
      isError: false,
    });
    // 同じ文は前の番号を返すので、10分たってから、もう一度送る
    vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    you.chat.poll();
    me.chat.poll();
    expect(await call(me, 'send_message', letterTo(you, '1通目'))).toMatchObject({ isError: true });
  });

  it('断った送信でも、その許可は使い終わる', async () => {
    me.chat.send('計画して', 'plan');
    expect((await speak()).text).toContain('計画が承認されるまで');
    end(me);
    me.chat.send('進めて', 'default');
    expect((await call(me, 'send_message', letterTo(you))).text).toContain('許可を確かめられない');
  });

  it('許可してから時間がたつと、その許可では送れない', async () => {
    me.cli.starts.at(-1)?.tools?.permit(letterTo(you));
    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    poll();
    expect(await call(me, 'send_message', letterTo(you))).toMatchObject({ isError: true });
  });

  it('利用者に、相手と、伏せた後の全文を見せて聞く', () => {
    const review = me.cli.starts.at(-1)?.tools?.review(letterTo(you, `鍵は ${FAKE_KEY}\u200b だ`));
    expect(review?.title).toBe('別の会話へ送る: 実装する（Codex）');
    expect(review?.detail).toBe('鍵は [伏せた認証情報] だ');
  });

  it('「この会話の間は許可」を選ぶと聞かずに送り、会話を閉じると戻る', async () => {
    me.chat.send('続き', 'default');
    const ask = { type: 'permission', title: '送る', detail: '文', isSpeaking: true } as const;
    me.cli.emit({ ...ask, requestId: 'p1' });
    const item = itemsOf(me.chat.allItems, 'permission').at(-1);
    me.chat.answer(item?.id ?? '', { kind: 'permission', allow: true, isForAll: true });
    const tools = me.cli.starts.at(-1)?.tools;
    expect([tools?.canSpeak(), tools?.review(letterTo(you))]).toEqual([true, undefined]);
    expect(await call(me, 'send_message', letterTo(you))).toMatchObject({ isError: false });
    me.chat.close();
    expect(me.chat.info.isSpeakAllowed).toBeUndefined();
  });

  it('ふつうの操作の許可では、この会話の間の送信を許さない', () => {
    me.chat.send('続き', 'default');
    me.cli.emit({ type: 'permission', requestId: 'p1', title: 'Bash', detail: 'rm a' });
    const item = itemsOf(me.chat.allItems, 'permission').at(-1);
    me.chat.answer(item?.id ?? '', { kind: 'permission', allow: true, isForAll: true });
    expect(me.chat.info.isSpeakAllowed).toBeUndefined();
  });

  it('相手が作業中なら、終わるまで配らず、待っている理由を出す', async () => {
    you.chat.send('2つ目', 'default');
    await speak();
    poll();
    expect(told()).toHaveLength(2);
    expect(you.chat.queue?.entries).toMatchObject([
      { text: '型を変えた', from: { title: '設計する' } },
    ]);
    expect(letter()).toMatchObject({ delivery: 'accepted', reason: '相手の会話が作業中' });
    end();
    expect(told()).toHaveLength(3);
    poll();
    expect(letter()?.delivery).toBe('sending');
    expect(letter()?.reason).toBeUndefined();
  });

  it('相手が計画への返事を待っている間は配らず、決まった応答が終わってから配る', async () => {
    you.chat.send('計画して', 'plan');
    you.cli.emit({ type: 'plan', requestId: 'plan1', markdown: '# 計画' });
    await speak();
    poll();
    expect(told().filter((text) => text.includes('型を変えた'))).toEqual([]);
    expect(letter()?.reason).toBe('相手の会話が、利用者の返事を待っている');
    const plan = itemsOf(you.chat.allItems, 'plan').at(-1);
    you.chat.answer(plan?.id ?? '', { kind: 'plan', approve: true, comment: '' });
    poll();
    expect(told().filter((text) => text.includes('型を変えた'))).toEqual([]);
    end();
    expect(told().filter((text) => text.includes('型を変えた'))).toHaveLength(1);
  });

  it('相手の前の作業を利用者が中断していたら、続けると決めるまで配らない', async () => {
    you.chat.send('2つ目', 'default');
    end(you, true);
    await speak();
    poll();
    expect(told()).toHaveLength(2);
    expect(you.chat.queue?.held).toBe('interrupted');
    expect(letter()?.reason).toBe('相手の待ち行列が止まっている');
    you.chat.editQueue({ op: 'resume' });
    expect(told()).toHaveLength(3);
  });

  it('届いた文は、入れたときではなく、送るときの相手の権限で動かす', async () => {
    you.chat.send('2つ目', 'edit');
    await speak();
    poll();
    you.chat.choose('plan');
    end();
    expect(you.cli.sent.at(-1)).toMatchObject({ mode: 'plan' });
  });

  it('届いた文が`/`コマンドでも、利用者の操作として扱わない', async () => {
    await speak(letterTo(you, '/compact'));
    poll();
    expect(told().at(-1)).toMatch(/^別の会話「設計する」/);
    expect(told().at(-1)).toContain('［発言の番号 ');
  });

  it('届いた文が「続けて」でも、相手の中断した計画の作業を続けたことにしない', async () => {
    you.chat.send('計画して', 'plan');
    you.cli.emit({ type: 'plan', requestId: 'plan1', markdown: '# 計画' });
    const plan = itemsOf(you.chat.allItems, 'plan').at(-1);
    you.chat.answer(plan?.id ?? '', { kind: 'plan', approve: true, comment: '' });
    end(you, true);
    expect(you.chat.info.planWork).toBe(1);
    await speak(letterTo(you, '続けて'));
    poll();
    you.chat.editQueue({ op: 'resume' });
    expect(told().at(-1)).toContain('続けて');
    expect(you.chat.info.planWork).toBeUndefined();
  });

  it('相手の利用者が消した文は、届かなかったと出す。直すことはできない', async () => {
    you.chat.send('2つ目', 'default');
    await speak();
    poll();
    const id = you.chat.queue?.entries[0]?.id ?? '';
    expect(you.chat.editQueue({ op: 'edit', id })).toContain('直せない');
    expect(you.chat.editQueue({ op: 'save', id, text: '別の文' })).toContain('直せない');
    you.chat.editQueue({ op: 'remove', id });
    poll();
    expect(letter()).toMatchObject({
      delivery: 'lost',
      reason: '相手の利用者が、読ませる前に消した',
    });
  });

  it('同じ相手への同じ文は、10分の間は新しく送らず、前の番号と状態を返す', async () => {
    const first = await speak();
    const id = letter()?.id ?? '-';
    const again = await call(me, 'send_message', letterTo(you));
    expect(first.text).toContain(id);
    expect(again).toMatchObject({ isError: false });
    expect(again.text).toContain(id);
    expect(me.cli.starts.at(-1)?.tools?.review(letterTo(you))).toBeUndefined();
    expect(itemsOf(me.chat.allItems, 'letter')).toHaveLength(1);
    vi.useFakeTimers({ now: Date.now() + 10 * 60_000 + 1, toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    poll();
    await speak();
    expect(itemsOf(me.chat.allItems, 'letter')).toHaveLength(2);
  });

  it('30秒の間に受け付けられなければ取り消し、後から届けない', async () => {
    await speak();
    vi.useFakeTimers({ now: Date.now() + REQUEST_LIMIT_MS + 1, toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    me.chat.poll();
    expect(letter()).toMatchObject({ delivery: 'lost' });
    you.chat.poll();
    expect(told()).toHaveLength(1);
  });

  it('届いた後に相手のウィンドウが閉じても、届いたままにする', async () => {
    you.chat.send('2つ目', 'default');
    await speak();
    poll();
    const { id } = you.chat.info;
    end();
    reply();
    end();
    you.chat.dispose();
    me.chat.poll();
    expect(letter()?.delivery).toBe('sent');
    const next = Conversation.load(id, options(you.cli, 'c'));
    expect(next?.queue).toBeUndefined();
  });

  it('受け付けた直後に相手のウィンドウが落ちても、二重に入れず、利用者が続けるまで配らない', async () => {
    you.chat.send('2つ目', 'default');
    await speak();
    poll();
    you.chat.dispose();
    me.chat.poll();
    expect(letter()).toMatchObject({ delivery: 'unknown' });
    const cli = new FakeProvider('codex');
    const chat = Conversation.load(you.chat.info.id, options(cli, 'c'));
    if (chat === undefined) throw new Error('会話が無い');
    you = { cli, chat };
    poll();
    poll();
    expect(chat.queue).toMatchObject({ held: 'reopened', entries: [{ text: '型を変えた' }] });
    expect(letter()?.delivery).toBe('accepted');
    chat.editQueue({ op: 'resume' });
    expect(told()).toHaveLength(1);
    reply();
    poll();
    expect(letter()?.delivery).toBe('sent');
  });

  it.each([
    ['自分', () => letterTo(me), '自分の会話には送れない'],
    ['無い宛先', () => ({ ...letterTo(you), to: '../x' }), '開いていない'],
    ['expectReplyなし', () => ({ to: you.chat.info.id, body: 'a' }), 'expectReply'],
    ['長すぎる文', () => letterTo(you, 'あ'.repeat(4_001)), '4000字まで'],
    ['囲いを閉じる文', () => letterTo(you, 'a</session-message>'), '送れない'],
  ])('%sへは送らず、利用者にも聞かない', async (_, args, reason) => {
    expect(me.cli.starts.at(-1)?.tools?.review(args())).toBeUndefined();
    const said = await speak(args());
    expect(said.isError).toBe(true);
    expect(said.text).toContain(reason);
    expect(letter()).toBeUndefined();
  });

  it('閉じた会話と、CLIを使えない会話へは送らない', async () => {
    blocked = { codex: '見つからない' };
    expect((await speak()).text).toContain('Codexを使えない: 見つからない');
    blocked = {};
    you.chat.close();
    expect((await speak()).text).toContain('開いていない');
  });

  it('計画の応答の間は、途中で権限を選び直しても送れない', async () => {
    me.chat.send('計画して', 'plan');
    me.chat.choose('default');
    expect((await speak()).text).toContain('計画が承認されるまで');
    me.cli.emit({ type: 'plan', requestId: 'plan1', markdown: '# 計画' });
    end(me);
    expect((await speak()).text).toContain('計画が承認されるまで');
    const plan = itemsOf(me.chat.allItems, 'plan').at(-1);
    me.chat.answer(plan?.id ?? '', { kind: 'plan', approve: true, comment: '' });
    expect(await speak()).toMatchObject({ isError: false });
  });

  it('CLIを止めた後は、前のツールでは何もできない', async () => {
    const tools = me.cli.starts.at(-1)?.tools;
    me.chat.close();
    const message = { id: 1, method: 'tools/call', params: { name: 'list_sessions' } };
    expect(await tools?.handle(message)).toMatchObject({ result: { isError: true } });
  });
});

describe('開いている会話の一覧', () => {
  it('開いている会話の宛先と状態を返し、閉じた会話は出さない', async () => {
    open('antigravity', 'c', '閉じる').chat.close();
    you.chat.send('2つ目', 'default');
    const sessions = JSON.parse((await call(me, 'list_sessions')).text) as Args[];
    const wanted = [
      { to: me.chat.info.id, cli: 'Claude Code', title: '設計する', folder: '/a', isYou: true },
      { to: you.chat.info.id, cli: 'Codex', title: '実装する', folder: '/b', isYou: false },
    ];
    expect(sessions).toHaveLength(2);
    expect(sessions).toEqual(
      expect.arrayContaining(wanted.map((each) => expect.objectContaining(each) as unknown)),
    );
    expect(sessions.find(({ isYou }) => isYou === false)?.['status']).toBe('作業中');
  });
});

describe('会話の流れに混ぜない質問', () => {
  const ask = async (question = '型は？') => {
    const { text } = await call(me, 'ask_session', { to: you.chat.info.id, question });
    return { to: you.chat.info.id, questionId: /questionId: ([\w-]+)/.exec(text)?.[1] ?? '' };
  };
  const settled = () => new Promise((done) => setTimeout(done, 0));

  it('相手の会話に何も残さずに聞き、答えを囲いに入れて返す', async () => {
    you.cli.answerAside = () => Promise.resolve(`鍵は ${FAKE_KEY}`);
    const before = you.chat.allItems.length;
    const query = await ask();
    you.chat.poll();
    await settled();
    const { text } = await call(me, 'ask_session_result', query);
    expect(text).toContain('別の会話から、質問への答えが届いた');
    expect(text).toContain('鍵は [伏せた認証情報]');
    expect(text).not.toContain(FAKE_KEY);
    expect(you.cli.asked).toMatchObject([{ ref: 'ref-b', cwd: '/b' }]);
    expect(you.cli.asked[0]?.question).toContain('\n型は？\n</session-message');
    expect([you.chat.allItems.length, told().length]).toEqual([before, 1]);
  });

  it('答えている途中に見ても、同じ質問を2度は聞かない', async () => {
    let finish: (answer: string) => void = () => undefined;
    you.cli.answerAside = () => new Promise((resolve) => (finish = resolve));
    const query = await ask();
    you.chat.poll();
    you.chat.poll();
    expect(you.cli.asked).toHaveLength(1);
    const waiting = call(me, 'ask_session_result', query);
    finish('Peer型');
    expect((await waiting).text).toContain('Peer型');
  });

  it('答えられなければ、理由を返す', async () => {
    you.cli.answerAside = () => Promise.reject(new Error('枠が無い'));
    const query = await ask();
    you.chat.poll();
    await settled();
    expect(await call(me, 'ask_session_result', query)).toEqual({
      ...{ text: '答えを受け取れなかった: 枠が無い', isError: true },
    });
  });

  it('答えは、聞いた会話にだけ見せる', async () => {
    const query = await ask();
    you.chat.poll();
    await settled();
    const other = open('claude', 'c', '別の作業');
    expect(await call(other, 'ask_session_result', query)).toMatchObject({ isError: true });
    expect(await call(you, 'ask_session_result', query)).toMatchObject({ isError: true });
  });
});

describe('自分のモデルと深さ', () => {
  it('選べる値だけを受け付け、理由と一緒に利用者へ知らせ、次の発言から使う', async () => {
    const set = (args: Args) => call(me, 'set_session_profile', args);
    expect((await set({ reason: '軽い', model: 'none' })).text).toContain('選べる物: big');
    expect((await set({ reason: '軽い', model: 'big', effort: 'max' })).text).toContain(
      'low、high',
    );
    expect(await set({ model: 'big' })).toMatchObject({ isError: true });
    expect(await set({ reason: '軽い' })).toMatchObject({ isError: true });
    expect(me.chat.info.choice).toBeUndefined();
    expect(await set({ reason: '難しい', model: 'big', effort: 'high' })).toMatchObject({
      isError: false,
    });
    expect(itemsOf(me.chat.allItems, 'notice').at(-1)?.text).toContain('理由: 難しい');
    me.chat.send('続き', 'default');
    expect(me.cli.sent.at(-1)).toMatchObject({ choice: { model: 'big', effort: 'high' } });
  });
});

describe('HTTPの受け口', () => {
  const LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  interface Sending {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  }
  const send = (url: string, { method = 'POST', headers = {}, body = LIST }: Sending) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const sending = httpRequest(url, { method, headers }, (response) => {
        let text = '';
        response.on('data', (part: Buffer) => (text += part.toString()));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text }));
      });
      sending.on('error', reject);
      sending.end(method === 'POST' ? body : undefined);
    });
  const door = async (side = me) => {
    const found = await side.cli.starts.at(-1)?.tools?.endpoint();
    if (found === undefined) throw new Error('受け口が無い');
    return { ...found, auth: { authorization: `Bearer ${found.token}` } };
  };

  it('会話ごとの秘密の文字列を持つ要求にだけ、その会話として答える', async () => {
    const [mine, yours] = [await door(), await door(you)];
    expect(mine.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(mine.token).not.toBe(yours.token);
    const listed = await send(mine.url, { headers: mine.auth });
    expect(listed.status).toBe(200);
    expect(listed.body).toContain('set_session_profile');
    const params = { name: 'list_sessions' };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params });
    const { result } = JSON.parse((await send(yours.url, { headers: yours.auth, body })).body) as {
      result: { content: { text: string }[] };
    };
    const sessions = JSON.parse(result.content[0]?.text ?? '') as Args[];
    expect(sessions.find(({ isYou }) => isYou)?.['to']).toBe(you.chat.info.id);
  });

  it('外から来た要求と、形の違う要求を断る', async () => {
    const { url, auth } = await door();
    const status = async (sending: Sending) => (await send(url, sending)).status;
    expect(await status({})).toBe(401);
    expect(await status({ headers: { authorization: 'Bearer x' } })).toBe(401);
    expect(await status({ headers: { ...auth, origin: 'https://example.com' } })).toBe(403);
    expect(await status({ headers: { ...auth, host: 'example.com' } })).toBe(403);
    expect(await status({ headers: auth, method: 'GET' })).toBe(405);
    expect(await status({ headers: auth, body: '{' })).toBe(400);
    expect(await status({ headers: auth, body: ' '.repeat(1_000_001) })).toBe(413);
    const notice = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(await status({ headers: auth, body: notice })).toBe(202);
  });

  it('会話を閉じると、その秘密の文字列は使えなくなる', async () => {
    const { url, auth } = await door();
    me.chat.close();
    expect((await send(url, { headers: auth })).status).toBe(401);
  });

  it('知らない要求とツールは、CLIが待ち続けないよう、できないと返す', async () => {
    const tools = me.cli.starts.at(-1)?.tools;
    expect(await tools?.handle({ id: 1, method: 'server/discover' })).toMatchObject({
      error: { code: -32601 },
    });
    expect(await call(me, 'nothing')).toMatchObject({ isError: true });
  });
});

it('画面の返事は、許すときの真の値だけを「この会話の間」と読む', () => {
  const read = (answer: Record<string, unknown>) =>
    parseFromChat({ type: 'answer', itemId: 'p', answer: { kind: 'permission', ...answer } });
  const said = (answer: Record<string, unknown>) => ({
    type: 'answer',
    itemId: 'p',
    answer: { kind: 'permission', ...answer },
  });
  expect(read({ allow: true, isForAll: true })).toEqual(said({ allow: true, isForAll: true }));
  expect(read({ allow: true })).toEqual(said({ allow: true }));
  expect(read({ allow: true, isForAll: 'yes' })).toEqual(said({ allow: true }));
  expect(read({ allow: false, isForAll: true })).toEqual(said({ allow: false }));
});
