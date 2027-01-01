/** 送信待ちの指示を、引き継ぎ先へ移す。 */
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Conversation } from '../../src/core/conversation';
import { MAX_RUNS } from '../../src/core/handoff/auto';
import type { Outcome } from '../../src/core/handoff/box';
import { OldRecords } from '../../src/core/lineage/old';
import { Dispatch, type LetterItem } from '../../src/core/peers/dispatch';
import { GONE_WITHIN_MS } from '../../src/core/processGroup';
import { COMPACTED } from '../../src/core/speech';
import { ConversationStore } from '../../src/core/store';
import { ConversationHub } from '../../src/host/hub';
import { FAKE_KEY, FakeProvider, itemsOf, temporaryDir } from './helpers';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const LONG = { type: 'context', used: 85_000, compactAt: 100_000 } as const;
/** 始めの文にある、次の発言を待たせる案内。 */
const WAITS_FOR_NEXT = '次の発言が届く';

let root: string;
let cli: FakeProvider;
let isOn: boolean;
beforeEach(() => {
  vi.useFakeTimers();
  root = temporaryDir();
  cli = new FakeProvider();
  isOn = false;
  // 聞かれたら、始めないほうに倒れる答えを返す
  cli.answerAside = () => Promise.resolve('{"state":"done"}');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const store = () => new ConversationStore(root);
function window(): ConversationHub {
  const hub = new ConversationHub(store(), new Map([['claude', cli]]), {
    onReveal: () => undefined,
    onUndelivered: () => undefined,
    openDocument: () => undefined,
    isAutoHandoff: () => isOn,
    old: new OldRecords(join(root, 'old')),
  });
  onTestFinished(() => hub.dispose());
  return hub;
}
/** 作業の途中の会話。 */
function working(hub: ConversationHub): Conversation {
  const parent = hub.create('claude', '/work');
  parent.send('検索を速くして', 'edit');
  return parent;
}
function finish(text = '索引を作った。'): void {
  cli.emit({ type: 'text', id: `t${Math.random()}`, text, part: 'full' });
  cli.emit({ type: 'end', interrupted: false });
}
const settled = () => vi.advanceTimersByTimeAsync(100);
/** 見回りが1回は通る長さ。 */
const patrolled = () => vi.advanceTimersByTimeAsync(3_000);
function heirOf(hub: ConversationHub, parent: Conversation): Conversation {
  const child = hub.open(parent.info.handoff?.heir ?? '');
  if (child === undefined) throw new Error('引き継ぎ先が無い');
  return child;
}
/** CLIへ送った発言。待ち行列から送る時に付く、発言の番号は除く。 */
const sends = () =>
  cli.sent.flatMap((each) =>
    each.type === 'send' ? [{ ...each, text: each.text.replace(/\n\n［発言の番号 .*$/s, '') }] : [],
  );
const last = () => sends().at(-1)?.text ?? '';
const countOf = (text: string) => sends().filter((each) => each.text === text).length;
const waiting = (conversation: Conversation | undefined) =>
  conversation?.queue?.entries.map(({ text }) => text);
const notices = (conversation: Conversation) =>
  itemsOf(conversation.allItems, 'notice').map(({ text }) => text);
const countOfConversations = () => store().list().conversations.length;
const queueIdOf = (conversation: Conversation, text: string) =>
  conversation.queue?.entries.find((entry) => entry.text === text)?.id ?? '';
/** 別の会話から、文が届いた。 */
function letter(to: string): void {
  store().requests.post(to, {
    ...{ id: 'r1', createdAt: new Date().toISOString(), kind: 'message', text: '別の頼み' },
    from: { id: 'other', title: '別の会話', cli: 'claude' },
    expectReply: false,
  });
}
/** 動かしていたウィンドウが、片付けをせずに落ちた。 */
function crash(): void {
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
  });
}
/** 保存先にある全部のファイルの中身。 */
function saved(folder = root): string {
  return readdirSync(folder)
    .map((name) => join(folder, name))
    .map((path) => (statSync(path).isDirectory() ? saved(path) : readFileSync(path, 'utf8')))
    .join('\n');
}

describe('手で引き継ぐとき', () => {
  it('区切りで引き継ぎ、残りの指示は引き継ぎ先で、始めの文の後に元の順と権限で1回ずつ送る', async () => {
    const hub = window();
    const parent = working(hub);
    parent.send('測るのも頼む', 'edit');
    parent.send('最後にまとめて', 'default');
    parent.handoff.reserve();
    finish();
    await settled();
    expect(sends()).toHaveLength(2);
    expect(last()).toContain('前の会話の続き');
    expect(last()).toContain(WAITS_FOR_NEXT);
    expect(parent.queue).toBeUndefined();
    expect(store().readMeta(parent.info.id)?.queued).toBeUndefined();
    const child = heirOf(hub, parent);
    expect(waiting(child)).toEqual(['測るのも頼む', '最後にまとめて']);
    finish('引き継いだ');
    expect(sends().at(-1)).toMatchObject({ text: '測るのも頼む', mode: 'edit' });
    finish();
    expect(sends().at(-1)).toMatchObject({ text: '最後にまとめて', mode: 'default' });
    finish();
    await patrolled();
    expect(sends()).toHaveLength(4);
    expect(countOfConversations()).toBe(2);
  });

  it('残りの指示が無ければ、始めの文に次の発言のことを書かない', async () => {
    const parent = working(window());
    parent.handoff.reserve();
    finish();
    await settled();
    expect(last()).toContain('前の会話の続き');
    expect(last()).not.toContain(WAITS_FOR_NEXT);
  });

  it('外のジョブの見張りもあれば、見張り直しだけを先にさせる', async () => {
    const parent = working(window());
    parent.send('測るのも頼む', 'edit');
    cli.background = 1;
    cli.tasks = [{ id: 'b1', kind: 'shell', name: 'CI', command: 'gh run watch 12' }];
    parent.handoff.reserve();
    finish();
    await settled();
    expect(last()).toMatch(/次の発言が届く。この文では、上のジョブの状態を見て/);
  });

  it('中断して止めてあった指示は、引き継ぎ先でも、続けるまで送らない', async () => {
    const hub = window();
    const parent = working(hub);
    parent.send('測るのも頼む', 'edit');
    parent.interrupt();
    cli.emit({ type: 'end', interrupted: true });
    parent.handoff.reserve();
    await settled();
    expect(last()).toContain('前の会話の続き');
    expect(last()).not.toContain(WAITS_FOR_NEXT);
    const child = heirOf(hub, parent);
    finish();
    await patrolled();
    expect(child.queue).toMatchObject({ held: 'carried', entries: [{ text: '測るのも頼む' }] });
    expect(countOf('測るのも頼む')).toBe(0);
    child.editQueue({ op: 'resume' });
    expect(countOf('測るのも頼む')).toBe(1);
  });

  it('始めの文が届かずに戻っても、送り直した後に、止めてあった指示を送らない', async () => {
    const hub = window();
    const parent = working(hub);
    parent.send('測るのも頼む', 'edit');
    parent.interrupt();
    cli.emit({ type: 'end', interrupted: true });
    parent.handoff.reserve();
    await settled();
    const child = heirOf(hub, parent);
    cli.emit({ type: 'unread' });
    cli.emit({ type: 'end', interrupted: false });
    await patrolled();
    expect(sends().filter(({ text }) => text.includes('前の会話の続き'))).toHaveLength(2);
    finish();
    await patrolled();
    expect(child.queue).toMatchObject({ held: 'carried' });
    expect(countOf('測るのも頼む')).toBe(0);
  });

  it('認証情報のある指示は、元の文のまま送り、記録には伏せた文だけを残す', async () => {
    const hub = window();
    const parent = working(hub);
    parent.send(`鍵は ${FAKE_KEY}`, 'edit');
    parent.handoff.reserve();
    finish();
    await settled();
    finish('引き継いだ');
    expect(last()).toBe(`鍵は ${FAKE_KEY}`);
    expect(saved()).not.toContain(FAKE_KEY);
  });

  it('付けた画像も渡す', async () => {
    const hub = window();
    const parent = working(hub);
    const mark = hub.store.images.add(PNG);
    parent.send(`これを見て ${mark}`, 'edit');
    parent.handoff.reserve();
    finish();
    await settled();
    finish('引き継いだ');
    const folder = join(root, 'conversations', heirOf(hub, parent).info.id, 'images');
    const path = join(folder, readdirSync(folder)[0] ?? '');
    expect(cli.sent.at(-1)).toMatchObject({ images: [{ path, type: 'image/png' }] });
    expect(readFileSync(path)).toEqual(PNG);
  });

  it('別の会話から届いた文も移し、届くまでの進み具合を送り手へ知らせる', async () => {
    const hub = window();
    const parent = working(hub);
    const { id } = parent.info;
    letter(id);
    await patrolled();
    expect(waiting(parent)).toEqual(['別の頼み']);
    parent.handoff.reserve();
    finish();
    await settled();
    hub.close(id);
    let sent: LetterItem = {
      ...{ id: 'r1', kind: 'letter', text: '別の頼み', delivery: 'accepted' },
      ...{ to: { id, title: '検索', cli: 'claude' }, at: new Date().toISOString() },
    };
    const sender = new Dispatch({
      ...{ store: store(), letters: () => [sent] },
      put: (item) => (sent = item),
    });
    sender.poll();
    expect(sent.delivery).toBe('accepted');
    finish('引き継いだ');
    expect(last()).toContain('別の頼み');
    finish();
    sender.poll();
    expect(sent.delivery).toBe('sent');
    expect(sends().filter(({ text }) => text.includes('別の頼み'))).toHaveLength(1);
  });

  it('引き継ぎ先がまた引き継いでも、別の会話の文の進み具合を、初めに届いた会話へ返す', async () => {
    const hub = window();
    const parent = working(hub);
    letter(parent.info.id);
    await patrolled();
    parent.handoff.reserve();
    finish();
    await settled();
    const child = heirOf(hub, parent);
    child.handoff.reserve();
    finish('引き継いだ');
    await settled();
    expect(waiting(heirOf(hub, child))).toEqual(['別の頼み']);
    finish('引き継いだ');
    finish();
    expect(store().requests.state(parent.info.id, 'r1')).toEqual({ state: 'delivered' });
  });

  it('引き継ぎ先で別の会話の文を消したら、送り手に断ったと伝える', async () => {
    const hub = window();
    const parent = working(hub);
    letter(parent.info.id);
    await patrolled();
    parent.handoff.reserve();
    finish();
    await settled();
    heirOf(hub, parent).editQueue({ op: 'remove', id: 'q-r1' });
    expect(store().requests.state(parent.info.id, 'r1')).toMatchObject({ state: 'refused' });
  });

  it.each([
    ['動いている', false],
    ['中断して止めてある', true],
  ])('%s待ち行列の指示を直している間は待ち、直した文を移す', async (_, isHeld) => {
    const hub = window();
    const parent = working(hub);
    parent.send('測るのも頼む', 'edit');
    if (isHeld) {
      parent.interrupt();
      cli.emit({ type: 'end', interrupted: true });
    }
    const id = queueIdOf(parent, '測るのも頼む');
    parent.editQueue({ op: 'edit', id });
    parent.handoff.reserve();
    if (!isHeld) finish();
    await patrolled();
    expect(parent.info.handoff?.step).toBe('reserved');
    parent.editQueue({ op: 'save', id, text: '速さだけ測って' });
    await patrolled();
    expect(waiting(heirOf(hub, parent))).toEqual(['速さだけ測って']);
    expect(countOf('速さだけ測って')).toBe(0);
  });

  it('止めている間と移した後は、どのウィンドウからも、待ち行列の操作を断る', async () => {
    const hub = window();
    const parent = working(hub);
    parent.send('測るのも頼む', 'edit');
    hub.listen(parent.info.id, { onChange: () => undefined, onClose: () => undefined });
    const op = { op: 'remove', id: queueIdOf(parent, '測るのも頼む') } as const;
    parent.handoff.reserve();
    finish();
    expect(parent.info.handoff?.step).toBe('stopping');
    expect(parent.editQueue(op)).toMatch(/止めている/);
    const createdAt = new Date().toISOString();
    store().requests.post(parent.info.id, { kind: 'queue', op, id: 'w1', createdAt });
    await patrolled();
    expect(store().requests.state(parent.info.id, 'w1')).toMatchObject({ state: 'refused' });
    expect(parent.editQueue(op)).toMatch(/引き継いだ/);
    expect(waiting(heirOf(hub, parent))).toEqual(['測るのも頼む']);
  });

  it('止めている間にほかのウィンドウから頼まれた操作は、できなかったと返す', async () => {
    const alive = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    onTestFinished(() => void alive.kill('SIGKILL'));
    cli.pid = alive.pid;
    const parent = working(window());
    parent.send('測るのも頼む', 'edit');
    const op = { op: 'remove', id: queueIdOf(parent, '測るのも頼む') } as const;
    parent.handoff.reserve();
    finish();
    const createdAt = new Date().toISOString();
    store().requests.post(parent.info.id, { kind: 'queue', op, id: 'w1', createdAt });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(parent.info.handoff?.step).toBe('stopping');
    expect(store().requests.state(parent.info.id, 'w1')).toMatchObject({
      state: 'refused',
      reason: expect.stringContaining('止めている') as string,
    });
    expect(waiting(parent)).toEqual(['測るのも頼む']);
  });

  it('裏の作業が終わるのを待つ間は、この会話で続けて送る', async () => {
    const parent = working(window());
    parent.send('測るのも頼む', 'edit');
    cli.background = 1;
    cli.tasks = [{ id: 'b1', kind: 'shell', name: 'ビルド', command: 'npm run build' }];
    parent.handoff.reserve();
    finish();
    await settled();
    expect(countOf('測るのも頼む')).toBe(1);
    expect(parent.info.handoff?.step).toBe('reserved');
  });

  it('CLIがいなくならずにやめたら、残りの指示はこの会話で送る', async () => {
    const alive = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    onTestFinished(() => void alive.kill('SIGKILL'));
    cli.pid = alive.pid;
    const parent = working(window());
    parent.send('測るのも頼む', 'edit');
    parent.handoff.reserve();
    finish();
    await vi.advanceTimersByTimeAsync(GONE_WITHIN_MS + 3_000);
    expect(parent.info.handoff).toBeUndefined();
    expect(countOfConversations()).toBe(1);
    expect(countOf('測るのも頼む')).toBe(1);
  });
});

describe('途中で落ちたとき', () => {
  const entry = { id: 'q1', text: '測るのも頼む', mode: 'edit', createdAt: '2027-01-01' } as const;
  /** 移すと決めた所までの記録がある会話。待ち行列は、まだ消していない。 */
  function cut(change: object = {}): Conversation {
    const parent = working(window());
    finish();
    const { info } = parent;
    store().writeQueue(info.id, { entries: [entry], sending: [] });
    store().writeMeta({ ...info, queued: 1, handoff: { id: 'h1', step: 'stopping' } });
    const heir = {
      ...{ id: 'child', openingId: 'opening', text: '前の会話の続き', title: '検索' },
      ...{ cli: 'claude', cwd: '/work', mode: 'edit', purpose: '検索', said: ['検索'] },
      origin: { conversationId: info.id, handoff: 'h1' },
      queue: { entries: [entry], isHeld: false },
      ...change,
    };
    const outcome = { kind: 'moved', at: '2027-01-01T00:00:00.000Z', heir } as Outcome;
    store().handoffs.decide(info.id, 'h1', outcome);
    crash();
    return parent;
  }

  it('開き直すと1回だけ移し、利用者が続けるまで送らず、続けると順に1回ずつ送る', async () => {
    const { info } = cut();
    const hub = window();
    const reopened = hub.open(info.id);
    await settled();
    expect(reopened?.queue).toBeUndefined();
    expect(waiting(hub.open('child'))).toEqual(['前の会話の続き', '測るのも頼む']);
    expect(store().readMeta('child')?.queued).toBe(2);
    await patrolled();
    expect(countOf('測るのも頼む')).toBe(0);
    hub.open('child')?.editQueue({ op: 'resume' });
    finish('引き継いだ');
    finish();
    await patrolled();
    expect(countOf('測るのも頼む')).toBe(1);
  });

  it('引き継ぎ先を作った後に落ちたら、2度は移さず、元の待ち行列だけを空にする', async () => {
    const { info } = cut();
    const first = window();
    first.open(info.id);
    await settled();
    first.open('child')?.editQueue({ op: 'resume' });
    finish('引き継いだ');
    finish();
    // 渡した印と、元の待ち行列を空にした記録だけが、残らなかった
    store().writeQueue(info.id, { entries: [entry], sending: [] });
    const at = join(root, 'conversations', info.id, 'handoffs', 'h1.sent');
    rmSync(at);
    first.dispose();
    const hub = window();
    expect(hub.open(info.id)?.queue).toBeUndefined();
    await patrolled();
    expect(hub.open('child')?.queue).toBeUndefined();
    expect(countOf('測るのも頼む')).toBe(1);
  });

  it.each([
    ['指示の形', { entries: [{ ...entry, mode: '?' }], isHeld: false }],
    ['届いた会話の番号', { entries: [{ ...entry, arrivedAt: '../x' }], isHeld: false }],
    ['止めてあったか', { entries: [entry] }],
  ])('移す指示の記録が壊れていれば（%s）、引き継ぎ先を作らず、元の指示も消さない', (_, queue) => {
    const { info } = cut({ queue });
    expect(() => window().open(info.id)).toThrow(/引き継ぎの記録が壊れている/);
    expect(store().readMeta('child')).toBeUndefined();
    expect(store().readQueue(info.id)).toMatchObject({ entries: [{ text: '測るのも頼む' }] });
  });
});

describe('自動で引き継ぐとき', () => {
  /** 前の応答の後の量が基準に達していて、次の応答の途中の会話。 */
  function longWorking(hub: ConversationHub, used: number = LONG.used): Conversation {
    isOn = true;
    const parent = working(hub);
    finish();
    // 量が届くより先に、次の発言をした
    parent.send('索引を見直して', 'edit');
    cli.emit({ ...LONG, used });
    return parent;
  }

  it('長くなった会話では、次の指示を送らずに、AIにも聞かずに始めて、引き継ぎ先で送る', async () => {
    const hub = window();
    const parent = longWorking(hub);
    parent.send('測るのも頼む', 'edit');
    finish();
    await settled();
    expect(cli.asked).toHaveLength(0);
    expect(last()).toContain(WAITS_FOR_NEXT);
    expect(notices(parent).join()).toContain('会話が長くなったので、待ち行列の指示を新しい会話へ');
    finish('引き継いだ');
    expect(last()).toBe('測るのも頼む');
    expect(countOf('測るのも頼む')).toBe(1);
    // 利用者が頼まずに始まった物として数える
    const { id, handoff } = parent.info;
    const outcome = store().handoffs.read(id, handoff?.id ?? '');
    expect(outcome?.kind === 'moved' ? outcome.heir.autoRuns : undefined).toBe(1);
  });

  it('AIが引き継ぎ文を出していれば、量が足りなくても始める', async () => {
    const parent = longWorking(window(), 10);
    parent.send('測るのも頼む', 'edit');
    finish('````\n# 継続 2027-01-02 main\nschema: handoff/v1\n次:\n1. 測る\n````');
    await settled();
    expect(parent.info.handoff?.step).toBe('moved');
    expect(cli.asked).toHaveLength(0);
  });

  it('外のジョブの見張りだけが残るなら始める', async () => {
    const parent = longWorking(window());
    parent.send('測るのも頼む', 'edit');
    cli.background = 1;
    cli.tasks = [{ id: 'b1', kind: 'shell', name: 'CI', command: 'gh run watch 12' }];
    finish();
    await settled();
    expect(parent.info.handoff?.step).toBe('moved');
  });

  const stays: [string, (parent: Conversation) => void, string?][] = [
    ['設定がオフなら', () => (isOn = false)],
    [
      '要約で縮んだ後なら',
      () => cli.emit({ type: 'tool', id: 'c', title: COMPACTED, status: 'done' }),
    ],
    ['AIが尋ねて終わったなら', () => undefined, 'どちらにしますか？'],
    [
      '待つ必要のある裏の作業があれば',
      () => {
        cli.background = 1;
        cli.tasks = [{ id: 'b1', kind: 'shell', name: 'ビルド', command: 'npm run build' }];
      },
    ],
  ];
  it.each(stays)('%s、この会話で続けて送る', async (_, change, text) => {
    const parent = longWorking(window());
    parent.send('測るのも頼む', 'edit');
    change(parent);
    finish(text);
    await settled();
    expect(last()).toBe('測るのも頼む');
    expect(parent.info.handoff).toBeUndefined();
    expect(countOfConversations()).toBe(1);
  });

  it('要約で縮んだ後も、次に届いた量がまた基準に達していれば始める', async () => {
    const parent = longWorking(window());
    parent.send('測るのも頼む', 'edit');
    parent.send('最後にまとめて', 'edit');
    cli.emit({ type: 'tool', id: 'c', title: COMPACTED, status: 'done' });
    finish();
    expect(last()).toBe('測るのも頼む');
    cli.emit(LONG);
    finish();
    await settled();
    expect(parent.info.handoff?.step).toBe('moved');
  });

  it('基準に届かなければ、この会話で続けて送る', async () => {
    const parent = longWorking(window(), LONG.used - 1);
    parent.send('測るのも頼む', 'edit');
    finish();
    await settled();
    expect(last()).toBe('測るのも頼む');
    expect(parent.info.handoff).toBeUndefined();
  });

  it('次がコマンドか、別の会話の文なら、この会話で読ませる', async () => {
    const parent = longWorking(window());
    parent.send('/compact', 'edit');
    finish();
    await settled();
    expect(last()).toBe('/compact');
    letter(parent.info.id);
    await patrolled();
    expect(waiting(parent)).toEqual(['別の頼み']);
    finish();
    await settled();
    expect(last()).toContain('別の頼み');
    expect(countOfConversations()).toBe(1);
  });

  it('止めてある指示が残っていても、残りの作業があればAIに聞いて始め、止めたまま移す', async () => {
    const hub = window();
    isOn = true;
    const parent = working(hub);
    parent.send('測るのも頼む', 'edit');
    parent.interrupt();
    cli.emit({ type: 'end', interrupted: true });
    parent.editQueue({ op: 'up', id: queueIdOf(parent, '測るのも頼む') });
    parent.send('索引だけ直して', 'edit');
    cli.answerAside = () =>
      Promise.resolve('{"state":"continue","request":"検索を速くして","next":"索引を直す"}');
    finish();
    cli.emit(LONG);
    await settled();
    expect(cli.asked).toHaveLength(1);
    finish();
    await patrolled();
    expect(heirOf(hub, parent).queue).toMatchObject({ held: 'carried' });
    expect(countOf('測るのも頼む')).toBe(0);
  });

  it('前の引き継ぎの記録を読めなければ、知らせて、この会話で続けて送る', async () => {
    const hub = window();
    const parent = longWorking(hub);
    parent.send('測るのも頼む', 'edit');
    finish();
    await settled();
    const child = heirOf(hub, parent);
    const { origin } = child.info;
    const box = join(root, 'conversations', parent.info.id, 'handoffs', `${origin?.handoff}.json`);
    writeFileSync(box, '{壊れた');
    finish('引き継いだ');
    cli.emit(LONG);
    child.send('まとめて', 'edit');
    finish();
    await settled();
    expect(last()).toBe('まとめて');
    expect(notices(child).join()).toContain('確かめる途中で失敗した');
  });

  it(`利用者の発言が無いまま${MAX_RUNS}回続いていても、次の指示を渡せば数え直す`, async () => {
    const hub = window();
    const parent = longWorking(hub);
    parent.send('測るのも頼む', 'edit');
    finish();
    await settled();
    const child = heirOf(hub, parent);
    expect(child.handoff.autoRuns).toBe(1);
    finish('引き継いだ');
    expect(child.handoff.autoRuns).toBe(0);
  });
});
