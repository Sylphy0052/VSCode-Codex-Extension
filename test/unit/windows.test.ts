import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../../src/core/conversation';
import { RESUME_LIMIT_MS } from '../../src/core/inbox';
import { readOverview } from '../../src/core/overview';
import {
  REQUEST_LIMIT_MS,
  RequestBox,
  type WindowRequest,
  type Undelivered,
} from '../../src/core/requests';
import { ConversationStore } from '../../src/core/store';
import { FAKE_KEY, FakeProvider, itemsOf, temporaryDir } from './helpers';

const PLAN = '# 題\n\n## 結論\n索引を作る。\n\n## 進め方\n1. 足す';
const AGO = (ms: number): string => new Date(Date.now() - ms).toISOString();

let root: string;
let cli: FakeProvider;
let failures: { reason: string; draft: string | undefined }[];
let revealed: string[];
/** 画面へ知らせた回数。 */
let changes: Record<string, number>;
beforeEach(() => {
  changes = {};
  vi.useFakeTimers();
  root = temporaryDir();
  cli = new FakeProvider();
  failures = [];
  revealed = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function options(owner: string) {
  return {
    store: new ConversationStore(root),
    provider: cli,
    owner,
    onChange: () => void (changes[owner] = (changes[owner] ?? 0) + 1),
    onPlan: () => undefined,
    onReveal: () => void revealed.push(owner),
    onUndelivered: ({ reason, draft }: Undelivered) => void failures.push({ reason, draft }),
  };
}
/** 動かしているウィンドウと、同じ会話を見ている別のウィンドウ。 */
function pair(): { owner: Conversation; other: Conversation } {
  const owner = Conversation.create({ cli: 'claude', cwd: '/work' }, options('window-a'));
  owner.send('始め', 'default');
  cli.emit({ type: 'end', interrupted: false });
  return { owner, other: open(owner, 'window-b') };
}
function open(conversation: Conversation, owner: string): Conversation {
  const opened = Conversation.load(conversation.info.id, options(owner));
  if (opened === undefined) throw new Error('会話が無い');
  return opened;
}
/** 動かしているウィンドウのプロセスが無くなったことにする。 */
function kill(): void {
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
  });
}
const store = () => new ConversationStore(root);
const folder = (chat: Conversation) => join(root, 'conversations', chat.info.id, 'requests');
const said = (chat: Conversation) => itemsOf(chat.allItems, 'user').at(-1);
const texts = () => cli.sent.flatMap((s) => (s.type === 'send' ? s.text.split('\n')[0] : []));
const stateOf = (chat: Conversation) => {
  const id = said(chat)?.id ?? '';
  return store().requests.state(chat.info.id, id);
};
/** 届いているかを確かめる処理が終わるまで進める。 */
const verified = () => vi.advanceTimersByTimeAsync(0);

function brokenMeta(change: object): string {
  const whole = { id: 'broken', cli: 'claude', cwd: '/w', title: '題', createdAt: AGO(0) };
  return JSON.stringify({ ...whole, ...change });
}

describe('落ちたウィンドウの見分け', () => {
  const isAbandoned = () => readOverview(store()).conversations[0]?.isAbandoned;

  it('突然落ちたときだけ印が残り、普通に閉じたときと、動いている間は違う', () => {
    const { owner } = pair();
    owner.send('続き', 'default');
    expect(isAbandoned()).toBe(false);
    kill();
    expect(isAbandoned()).toBe(true);
  });

  it('作業の途中でも、普通に閉じたときは落ちた物に数えない', () => {
    const { owner } = pair();
    owner.send('続き', 'default');
    owner.dispose();
    expect(isAbandoned()).toBe(false);
  });
});

describe('別のウィンドウの会話へ送る', () => {
  it('動かしているウィンドウが1回だけ送り、届くまで「送信中」と出る', () => {
    const { owner, other } = pair();
    expect(other.isRemote).toBe(true);
    expect(other.send('続き', 'plan')).toBeUndefined();
    expect(said(other)).toMatchObject({ text: '続き', delivery: 'sending' });
    expect(texts()).toEqual(['始め']);

    owner.poll();
    owner.poll();
    expect(texts()).toEqual(['始め', '続き']);
    // CLIの記録から探せるように、番号を添えて送る
    const marker = expect.stringContaining(`［発言の番号 ${said(other)?.id}］`) as string;
    expect(cli.sent.at(-1)).toMatchObject({ mode: 'plan', text: marker });
    other.poll();
    expect(said(other)?.delivery).toBe('sending');
    expect(other.status).toBe('running');
    expect(other.isKept).toBe(true);

    cli.emit({ type: 'text', id: 'm', text: 'はい', part: 'full' });
    other.poll();
    other.poll();
    expect(said(other)).toMatchObject({ text: '続き', delivery: 'sent' });
    expect(itemsOf(other.allItems, 'user')).toHaveLength(2);
    expect(itemsOf(owner.allItems, 'user')).toEqual(itemsOf(other.allItems, 'user'));
    expect(other.isKept).toBe(false);
    expect(failures).toEqual([]);
  });

  it('コマンドは、引数に混ざる印を付けずに渡し、落ちたら届いたかを利用者に確かめる', async () => {
    const { owner, other } = pair();
    expect(other.send('/review 名前', 'default')).toBeUndefined();
    owner.poll();
    expect(cli.sent.at(-1)).toMatchObject({ type: 'send', text: '/review 名前' });
    // 印が無いので、記録に見つからなくても、届いていないとは言えない
    cli.delivery = 'missing';
    kill();
    const next = open(owner, 'window-c');
    next.poll();
    await verified();
    expect(said(next)).toMatchObject({ text: '/review 名前', delivery: 'unknown' });
    expect(cli.sent.filter((s) => s.type === 'send' && s.text.startsWith('/review'))).toHaveLength(
      1,
    );
  });

  it('項目が増えなくても、状態が変われば画面へ知らせる', () => {
    const { owner, other } = pair();
    owner.send('作業', 'default');
    other.poll();
    const before = changes['window-b'] ?? 0;
    other.poll();
    expect(changes['window-b']).toBe(before);
    cli.emit({ type: 'end', interrupted: false });
    other.poll();
    expect(changes['window-b']).toBe(before + 1);
    expect(other.status).toBe('idle');
  });

  it('頼むと、動かしているウィンドウがすぐ気づけるように知らせる', () => {
    const { other } = pair();
    rmSync(join(root, 'signal'), { recursive: true });
    other.interrupt();
    expect(existsSync(join(root, 'signal', 'changed'))).toBe(true);
  });

  it('題の無い会話へ送ると、その文が題になる', () => {
    const owner = Conversation.create({ cli: 'claude', cwd: '/work' }, options('window-a'));
    const other = open(owner, 'window-b');
    other.send('索引を作る\n2行目', 'default');
    owner.poll();
    other.poll();
    expect(other.info.title).toBe('索引を作る');
  });

  it('行き違いで計画が届いていたら断り、書いた文を戻す', () => {
    const { owner, other } = pair();
    other.send('後の文', 'default');
    owner.send('先の文', 'plan');
    cli.emit({ type: 'plan', requestId: 'p', markdown: '# 案' });
    owner.poll();
    other.poll();
    expect(texts()).toEqual(['始め', '先の文']);
    expect(failures).toEqual([
      { reason: expect.stringContaining('計画が届いている') as string, draft: '後の文' },
    ]);
    const lost = itemsOf(other.allItems, 'user').find((i) => i.text === '後の文');
    expect(lost).toMatchObject({
      delivery: 'lost',
      reason: expect.stringContaining('計画が届いている') as string,
    });
    // 作業が終わった後に、勝手に送らない
    cli.emit({ type: 'end', interrupted: false });
    owner.poll();
    expect(texts()).toEqual(['始め', '先の文']);
  });

  it('結果を見る前に送り手のウィンドウが消えても、届かなかった文を会話に残す', () => {
    const { owner, other } = pair();
    other.send('後の文', 'default');
    owner.send('先の文', 'plan');
    cli.emit({ type: 'plan', requestId: 'p', markdown: '# 案' });
    other.dispose();
    owner.poll();
    const lost = {
      text: '後の文',
      delivery: 'lost',
      reason: expect.stringContaining('計画が届いている'),
    };
    expect(itemsOf(owner.allItems, 'user').at(-1)).toMatchObject(lost);
    expect(itemsOf(store().readItems(owner.info.id), 'user').at(-1)).toMatchObject(lost);
  });

  it('送り始めた後に記録を書けなくても、「送信中」のままにせず、確かめて送り直す', async () => {
    const { owner, other } = pair();
    other.send('続き', 'default');
    cli.delivery = 'missing';
    const write = vi.spyOn(ConversationStore.prototype, 'writeMeta');
    write.mockImplementationOnce(() => {
      throw new Error('空きが無い');
    });
    expect(() => owner.poll()).toThrow('空きが無い');
    expect(texts()).toEqual(['始め']);
    owner.poll();
    await verified();
    owner.poll();
    expect(texts()).toEqual(['始め', '続き']);
  });

  it('受け付ける前に計画が届いたら、読んでいない計画への指摘にしない', () => {
    const { owner, other } = pair();
    owner.send('計画して', 'plan');
    // 作業中の状態が見える前に送った
    other.send('別の話', 'default');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    owner.poll();
    other.poll();
    expect(itemsOf(owner.allItems, 'plan')[0]?.state).toBe('waiting');
    expect(failures[0]).toMatchObject({ draft: '別の話' });
    expect(failures[0]?.reason).toContain('計画が届いている');
  });

  it('認証情報は、依頼のファイルに残さず、戻す文では元のまま返す', () => {
    const { owner, other } = pair();
    other.send(`鍵は ${FAKE_KEY}`, 'default');
    const files = readdirSync(folder(owner)).map((name) =>
      readFileSync(join(folder(owner), name), 'utf8'),
    );
    expect(files.join('')).toContain('鍵は');
    expect(files.join('')).not.toContain(FAKE_KEY);
    vi.advanceTimersByTime(REQUEST_LIMIT_MS);
    other.poll();
    expect(failures[0]?.draft).toBe(`鍵は ${FAKE_KEY}`);
    expect(said(other)?.text).not.toContain(FAKE_KEY);
  });
});

describe('受け付けと取り消し', () => {
  it('30秒の間に受け付けられなければ取り消し、その後に動き出しても送らない', () => {
    const { owner, other } = pair();
    other.send('続き', 'default');
    vi.advanceTimersByTime(REQUEST_LIMIT_MS - 1);
    other.poll();
    expect(failures).toEqual([]);
    vi.advanceTimersByTime(1);
    other.poll();
    expect(failures).toEqual([
      { reason: expect.stringContaining('30秒の間に受け付けなかった') as string, draft: '続き' },
    ]);
    expect(stateOf(other)).toMatchObject({ state: 'lost' });
    owner.poll();
    expect(texts()).toEqual(['始め']);
  });

  it('先に受け付けられた物は、30秒を過ぎても取り消さず、届いたかを疑って確かめ直しもしない', async () => {
    const { owner, other } = pair();
    other.send('続き', 'default');
    owner.poll();
    vi.advanceTimersByTime(REQUEST_LIMIT_MS * 2);
    owner.poll();
    await verified();
    other.poll();
    expect(failures).toEqual([]);
    expect(stateOf(other)).toEqual({ state: 'sending' });
  });

  it('取り消すのと同時に受け付けられたら、受け付けたほうに従う', () => {
    const { other } = pair();
    other.send('続き', 'default');
    vi.advanceTimersByTime(REQUEST_LIMIT_MS);
    const take = vi.spyOn(RequestBox.prototype, 'take').mockImplementationOnce((chat, id) => {
      store().requests.take(chat, id, 'owner');
      return false;
    });
    other.poll();
    expect(take).toHaveBeenCalled();
    expect(failures).toEqual([]);
    expect(stateOf(other)).toEqual({ state: 'accepted' });
  });

  it('送り手が消えて取り消されなかった古い依頼も、送らない', () => {
    const { owner, other } = pair();
    other.send('昨日の文', 'default');
    vi.advanceTimersByTime(REQUEST_LIMIT_MS + 1);
    owner.poll();
    expect(texts()).toEqual(['始め']);
    expect(stateOf(other)).toMatchObject({ state: 'lost' });
    other.poll();
    expect(failures).toHaveLength(1);
  });

  it('取り消した直後に送り手が落ちても、受け付けない', () => {
    const { owner, other } = pair();
    other.send('続き', 'default');
    store().requests.take(owner.info.id, said(other)?.id ?? '', 'sender');
    owner.poll();
    expect(texts()).toEqual(['始め']);
    expect(stateOf(other)).toMatchObject({ state: 'lost' });
  });

  it('壊れた依頼や知らない依頼があっても、ほかの依頼は届く', () => {
    const { owner, other } = pair();
    const { requests } = store();
    const createdAt = AGO(1_000);
    requests.post(owner.info.id, { id: 'new', createdAt, kind: '後の版の操作' } as never);
    writeFileSync(join(folder(owner), 'broken.json'), '{"id":');
    requests.post(owner.info.id, { id: 'torn', createdAt, kind: 'send', text: '甲', mode: 'plan' });
    writeFileSync(join(folder(owner), 'torn.taken'), '');
    other.send('続き', 'default');
    owner.poll();
    expect(texts()).toEqual(['始め', '続き']);
    expect(requests.state(owner.info.id, 'broken')).toMatchObject({ state: 'lost' });
    expect(requests.state(owner.info.id, 'torn')).toMatchObject({ state: 'lost' });
    expect(requests.state(owner.info.id, 'new')).toMatchObject({
      state: 'refused',
      reason: expect.stringContaining('知らない') as string,
    });
  });
});

describe('動かしているウィンドウが落ちたとき', () => {
  it('受け付ける前に落ちたら、引き取ったウィンドウが1回だけ送る', () => {
    const { other } = pair();
    other.send('続き', 'default');
    kill();
    other.poll();
    other.poll();
    other.poll();
    expect(other.isRemote).toBe(false);
    expect(texts()).toEqual(['始め', '続き']);
    expect(failures).toEqual([]);
  });

  it('受け付けた後、送る前に落ちたら、引き取ったウィンドウが送る', () => {
    const { owner, other } = pair();
    other.send('続き', 'default');
    store().requests.take(owner.info.id, said(other)?.id ?? '', 'owner');
    kill();
    other.poll();
    other.poll();
    expect(texts()).toEqual(['始め', '続き']);
  });

  it.each([
    ['届いていれば、送り直さない', 'delivered', 1, 'sent'],
    ['届いていなければ、1回だけ送り直す', 'missing', 2, 'sending'],
    ['分からなければ、送らずに不明と出す', 'unknown', 1, 'unknown'],
  ] as const)(
    '送っている間に落ちたら、CLIの記録と照らす。%s',
    async (_name, delivery, sends, shown) => {
      const { owner, other } = pair();
      other.send('続き', 'default');
      owner.poll();
      cli.delivery = delivery;
      kill();
      other.poll();
      await verified();
      other.poll();
      expect(other.isRemote).toBe(false);
      expect(texts().filter((text) => text === '続き')).toHaveLength(sends);
      expect(said(other)?.delivery).toBe(shown);
      expect(itemsOf(other.allItems, 'user')).toHaveLength(2);
    },
  );

  it('不明のまま残った発言は、利用者が選んでから送り直す。別のウィンドウからも選べる', async () => {
    const { owner, other } = pair();
    other.send('続き', 'default');
    owner.poll();
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    other.poll();
    expect(said(other)?.delivery).toBe('unknown');
    expect(stateOf(other)).toMatchObject({ state: 'unknown' });
    expect(other.isKept).toBe(false);

    const { id = '' } = said(other) ?? {};
    other.redeliver(id, true);
    owner.poll();
    await verified();
    expect(texts()).toEqual(['始め', '続き', '続き']);
    expect(stateOf(other)).toEqual({ state: 'sending' });
    cli.emit({ type: 'text', id: 'm', text: 'はい', part: 'full' });
    other.poll();
    expect(said(other)?.delivery).toBe('sent');
    expect(stateOf(other)).toEqual({ state: 'delivered' });
  });

  it('前の発言が届いたかを確かめている間は、次の依頼を断らずに待つ', async () => {
    const { owner, other } = pair();
    const third = open(owner, 'window-c');
    other.send('1つ目', 'default');
    owner.poll();
    third.send('2つ目', 'default');
    cli.delivery = 'delivered';
    kill();
    other.poll();
    other.poll();
    expect(texts()).toEqual(['始め', '1つ目']);
    await verified();
    other.poll();
    expect(texts()).toEqual(['始め', '1つ目', '2つ目']);
    third.poll();
    expect(failures).toEqual([]);
  });

  it('届いた印の直後に落ちても、開き直すと「送信中」が消える', () => {
    const { owner, other } = pair();
    other.send('続き', 'default');
    owner.poll();
    store().requests.markSent(owner.info.id, said(other)?.id ?? '');
    kill();
    expect(said(open(owner, 'window-c'))?.delivery).toBe('sent');
  });

  it('30秒で取り消した発言は、後で開き直した会話にも残る', () => {
    const { owner, other } = pair();
    other.send('続き', 'default');
    vi.advanceTimersByTime(REQUEST_LIMIT_MS);
    other.poll();
    kill();
    const reopened = open(owner, 'window-c');
    expect(said(reopened)).toMatchObject({ text: '続き', delivery: 'lost' });
    expect(itemsOf(reopened.allItems, 'user')).toHaveLength(2);
  });

  it('作業の途中には、不明の発言を送り直さない', () => {
    const { owner, other } = pair();
    other.send('続き', 'default');
    owner.poll();
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    owner.send('別の作業', 'default');
    expect(owner.redeliver(said(other)?.id ?? '', true)).toContain('作業中');
    expect(texts()).toEqual(['始め', '続き', '別の作業']);
  });

  it.each<[string, (chat: Conversation, id: string) => void]>([
    ['受け付けただけ', (chat, id) => void store().requests.take(chat.info.id, id, 'owner')],
    ['送りかけ', (chat) => chat.poll()],
  ])(
    '%sで落ち、時間がたってから開き直したら、送らずに、届かなかったと出す',
    async (_name, before) => {
      const { owner, other } = pair();
      other.send('昨日の文', 'default');
      before(owner, said(other)?.id ?? '');
      const sent = texts().length;
      cli.delivery = 'missing';
      vi.advanceTimersByTime(RESUME_LIMIT_MS + 1);
      kill();
      const reopened = open(owner, 'window-c');
      reopened.poll();
      await verified();
      reopened.poll();
      expect(texts()).toHaveLength(sent);
      expect(said(reopened)).toMatchObject({
        text: '昨日の文',
        delivery: 'lost',
        reason: expect.stringContaining('送り直していない') as string,
      });
      expect(stateOf(reopened)).toMatchObject({ state: 'lost' });
    },
  );
});

describe('別のウィンドウの会話への、発言の外の依頼', () => {
  it('中断を頼むと、動かしているウィンドウが1回だけ中断する', () => {
    const { owner, other } = pair();
    owner.send('長い作業', 'default');
    other.poll();
    other.interrupt();
    other.interrupt();
    expect(cli.interrupts).toBe(0);
    owner.poll();
    owner.poll();
    expect(cli.interrupts).toBe(1);
    other.poll();
    expect(other.isKept).toBe(false);
    expect(failures).toEqual([]);
  });

  it('CLIを止めるよう頼むと、動かしているウィンドウが止め、止まってから知らせる', () => {
    const { owner, other } = pair();
    owner.send('長い作業', 'default');
    other.poll();
    const onHalted = vi.fn();
    other.halt(onHalted);
    other.poll();
    expect(onHalted).not.toHaveBeenCalled();
    owner.poll();
    expect(cli.stops).toBe(1);
    other.poll();
    expect(onHalted.mock.calls).toEqual([[undefined]]);
    expect(owner.info.closed).toBe(false);
  });

  it('CLIを止める依頼を受け付けられなければ、理由を知らせる', () => {
    const { other } = pair();
    const onHalted = vi.fn();
    other.halt(onHalted);
    vi.advanceTimersByTime(REQUEST_LIMIT_MS);
    other.poll();
    expect(onHalted.mock.calls).toEqual([[expect.stringContaining('受け付けなかった')]]);
    expect(cli.stops).toBe(0);
  });

  it('モデルを選ぶと、動かしているウィンドウの次の発言から効く', () => {
    const { owner, other } = pair();
    const choice = { model: 'haiku', effort: 'low' };
    other.choose('edit', choice);
    other.send('続き', 'edit');
    expect(owner.info.choice).toBeUndefined();
    owner.poll();
    expect(cli.sent.at(-1)).toMatchObject({ type: 'send', mode: 'edit', choice });
    other.poll();
    expect(other.info).toMatchObject({ mode: 'edit', choice });
    // 権限だけを変えても、モデルの選択は消えない
    other.choose('default');
    owner.poll();
    expect(owner.info).toMatchObject({ mode: 'default', choice });
    expect(failures).toEqual([]);
  });

  it('同じ時刻に続けて選んで送っても、選んだ順に効く', () => {
    const { owner, other } = pair();
    const models = Array.from({ length: 8 }, (_, i) => `m${i}`);
    for (const model of models) other.choose('default', { model });
    other.send('続き', 'edit');
    owner.poll();
    expect(cli.sent.at(-1)).toMatchObject({ type: 'send', choice: { model: 'm7' } });
    // 送った発言の権限は、次からも使う
    expect(owner.info.mode).toBe('edit');
    // 受け取った側で待ち行列に入っても同じ
    other.send('その次', 'plan');
    owner.poll();
    expect(owner.info).toMatchObject({ mode: 'plan', workMode: 'edit' });
  });

  it('前に出すよう頼むと、動かしているウィンドウだけが受ける', () => {
    const { owner, other } = pair();
    other.reveal();
    expect(revealed).toEqual([]);
    owner.poll();
    owner.poll();
    expect(revealed).toEqual(['window-a']);
  });

  it('届かなかったときは、何ができなかったかを言う', () => {
    const { other } = pair();
    other.interrupt();
    vi.advanceTimersByTime(REQUEST_LIMIT_MS);
    other.poll();
    expect(failures).toEqual([
      { reason: expect.stringMatching(/^中断できなかった: /) as string, draft: undefined },
    ]);
  });
});

describe('全部の会話の状態', () => {
  const seen = (chat: Conversation, from = store()) =>
    readOverview(from).conversations.find(({ id }) => id === chat.info.id);

  it('動かしているウィンドウと、記録した状態を出す', () => {
    const { owner } = pair();
    expect(seen(owner)).toMatchObject({ status: 'idle', owner: 'window-a' });
    owner.send('作業', 'default');
    expect(seen(owner)).toMatchObject({ status: 'running', owner: 'window-a' });
    owner.dispose();
    expect(seen(owner)?.owner).toBeUndefined();
  });

  const ask = { requestId: 'r', title: 'Bash', detail: '' };
  it.each<[string, () => void, string, number]>([
    ['作業中', () => undefined, 'failed', 0],
    ['許可待ち', () => cli.emit({ type: 'permission', ...ask }), 'failed', 0],
    [
      '応答の後の許可待ち',
      () => cli.emit({ type: 'end', interrupted: false }, { type: 'permission', ...ask }),
      'failed',
      0,
    ],
    [
      '計画の返事待ち',
      () => cli.emit({ type: 'plan', requestId: 'p', markdown: PLAN }),
      'waiting',
      1,
    ],
    ['失敗', () => cli.emit({ type: 'failure', message: '落ちた', fatal: true }), 'failed', 0],
    ['終わり', () => cli.emit({ type: 'end', interrupted: false }), 'idle', 0],
  ])('%sで落ちた会話は、開き直した後と同じ状態に見せる', (_name, before, status, waiting) => {
    const { owner } = pair();
    owner.send('作業', 'default');
    before();
    kill();
    const shown = seen(owner);
    expect(shown?.owner).toBeUndefined();
    expect([shown?.status, shown?.waiting.length]).toEqual([status, waiting]);
    const reopened = open(owner, 'window-c');
    expect([reopened.status, reopened.info.waiting.length]).toEqual([status, waiting]);
  });

  it('応答しなくなったウィンドウの会話は、60秒以内に止まったと出る', () => {
    const { owner } = pair();
    owner.send('作業', 'default');
    const watching = store();
    const statuses: (string | undefined)[] = [];
    for (let passed = 0; passed < 60_000; passed += 5_000) {
      statuses.push(seen(owner, watching)?.status);
      vi.advanceTimersByTime(5_000);
    }
    expect(statuses.slice(0, 4)).toEqual(Array(4).fill('running'));
    expect(statuses.at(-1)).toBe('failed');
  });

  it('答えた要求は、CLIへ渡る前でも、返事待ちに出さない', () => {
    const { owner, other } = pair();
    owner.send('作業', 'default');
    cli.emit({ type: 'permission', ...ask });
    expect(seen(owner)).toMatchObject({ status: 'waiting', waiting: [{ kind: 'permission' }] });
    other.poll();
    other.answer(itemsOf(other.allItems, 'permission')[0]?.id ?? '', {
      kind: 'permission',
      allow: true,
    });
    expect(seen(owner)).toMatchObject({ status: 'running', waiting: [] });
  });

  it.each([
    ['途中で切れた記録', '{"id":'],
    ['空の記録', ''],
    ['形の違う記録', '{"id":"broken"}'],
    ['値の無い記録', 'null'],
    ['返事待ちの形が違う記録', brokenMeta({ waiting: {} })],
    ['返事待ちの番号が違う記録', brokenMeta({ waiting: [{ itemId: '../x' }] })],
    ['時刻の形が違う記録', brokenMeta({ lastActiveAt: 1 })],
  ])('%sが1件あっても、ほかの会話は出し、読めない物を知らせる', (_name, text) => {
    const { owner } = pair();
    mkdirSync(join(root, 'conversations', 'broken'));
    writeFileSync(join(root, 'conversations', 'broken', 'meta.json'), text);
    const { conversations, unreadable } = readOverview(store());
    expect(conversations.map(({ id }) => id)).toEqual([owner.info.id]);
    expect(unreadable).toEqual(['broken']);
  });

  it('会話が500件あっても、1秒以内に読める', () => {
    vi.useRealTimers();
    const { owner } = pair();
    const from = store();
    for (let n = 0; n < 500; n += 1) from.create({ ...owner.info, id: `c${n}` });
    const started = performance.now();
    expect(readOverview(from).conversations).toHaveLength(501);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('開いているウィンドウ', () => {
  const place = { folders: ['/work'], target: 'file:///work' };

  it('開いているフォルダーを出し、閉じると消える', () => {
    const { windows } = store();
    expect(windows.list()).toEqual([]);
    windows.announce('window-a', place);
    windows.announce('window-b', { folders: [] });
    expect(store().windows.list()).toMatchObject([
      { owner: 'window-a', ...place },
      { owner: 'window-b', folders: [] },
    ]);
    windows.remove('window-a');
    expect(windows.touch('window-a')).toBe(false);
    expect(store().windows.list()).toMatchObject([{ owner: 'window-b' }]);
  });

  it('落ちたウィンドウの分は片付ける', () => {
    const { windows } = store();
    windows.announce('window-a', place);
    kill();
    expect(windows.list()).toEqual([]);
    expect(readdirSync(join(root, 'windows'))).toEqual([]);
  });

  it('中身の壊れた印は出さず、更新が止まってから片付ける', () => {
    const { windows } = store();
    windows.announce('window-a', place);
    const path = join(root, 'windows', 'broken.json');
    writeFileSync(path, '{');
    expect(windows.list()).toHaveLength(1);
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    windows.list();
    vi.advanceTimersByTime(5_000);
    windows.touch('window-a');
    windows.list();
    expect(readdirSync(join(root, 'windows'))).toEqual(['window-a.json']);
  });
});

it('依頼は、古い順に出す', () => {
  const { requests } = store();
  store().create({ ...pair().owner.info, id: 'c1' });
  const post = (id: string, ago: number): void =>
    requests.post('c1', { id, kind: 'interrupt', createdAt: AGO(ago) } satisfies WindowRequest);
  post('a', 1_000);
  post('b', 3_000);
  post('c', 2_000);
  expect(requests.pending('c1').map(({ id }) => id)).toEqual(['b', 'c', 'a']);
});
