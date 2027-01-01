import { appendFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Conversation } from '../../src/core/conversation';
import { MAX_RUNS, TELL_WAIT_MS } from '../../src/core/handoff/auto';
import { HandoffBox, type HandoffWait } from '../../src/core/handoff/box';
import { JUDGE_MS, readJudgement } from '../../src/core/handoff/judge';
import { endsWithHandoff, isAsking } from '../../src/core/handoff/signs';
import { OldRecords } from '../../src/core/lineage/old';
import type { Allowed } from '../../src/core/publish/allowed';
import { COMPACTED } from '../../src/core/speech';
import { ConversationStore } from '../../src/core/store';
import { ConversationHub } from '../../src/host/hub';
import { FAKE_KEY, FakeProvider, itemsOf, temporaryDir } from './helpers';

const COMPACT_AT = 100_000;
/** 85%ちょうど。 */
const LONG = { type: 'context', used: 85_000, compactAt: COMPACT_AT } as const;
const DOCUMENT = '````\n# 継続 2027-01-02 main\nschema: handoff/v1\n次:\n1. 測る\n````';

let root: string;
let cli: FakeProvider;
let isOn: boolean;
let isAuto: boolean;
let allowed: Allowed[];
beforeEach(() => {
  vi.useFakeTimers();
  root = temporaryDir();
  cli = new FakeProvider();
  isOn = true;
  isAuto = false;
  allowed = [];
  answer('continue');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function window(): ConversationHub {
  const hub = new ConversationHub(new ConversationStore(root), new Map([['claude', cli]]), {
    onReveal: () => undefined,
    onUndelivered: () => undefined,
    openDocument: () => undefined,
    isAutoHandoff: () => isOn,
    isAuto: () => isAuto,
    allowedPublishing: () => allowed,
    old: new OldRecords(join(root, 'old')),
  });
  onTestFinished(() => hub.dispose());
  return hub;
}
/** 判定の質問への答え。 */
function answer(state: string, change: object = {}): void {
  const full = { request: '検索を速くして', next: '速さを測る', state, ...change };
  cli.answerAside = () => Promise.resolve(JSON.stringify(full));
}
/** 答えを、後から返す。 */
function answerLater(): (state: string) => void {
  let reply: (text: string) => void = () => undefined;
  cli.answerAside = () => new Promise((resolve) => (reply = resolve));
  return (state) => reply(JSON.stringify({ request: '検索を速くして', next: '速さを測る', state }));
}
/** 応答を1つ終える。 */
function finish(text = '索引を作った。次は測る。'): void {
  cli.emit({ type: 'text', id: `t${Math.random()}`, text, part: 'full' });
  cli.emit({ type: 'end', interrupted: false });
}
function started(hub: ConversationHub): Conversation {
  const parent = hub.create('claude', '/work');
  parent.send('検索を速くして', 'edit');
  return parent;
}
/** 1往復して、基準に達した会話。 */
function long(hub = window(), text?: string): Conversation {
  const parent = started(hub);
  finish(text);
  cli.emit(LONG);
  return parent;
}
const settled = () => vi.advanceTimersByTimeAsync(100);
/** 見回りが1回は通る長さ。 */
const patrolled = () => vi.advanceTimersByTimeAsync(3_000);
/** 別の会話から文が届いた。 */
function letter(to: string): void {
  new ConversationStore(root).requests.post(to, {
    ...{ id: 'r1', createdAt: new Date().toISOString(), kind: 'message', text: '別の頼み' },
    from: { id: 'other', title: '別の会話', cli: 'claude' },
    expectReply: false,
  });
}
/** 別のウィンドウが、この会話を引き取った。戻り値は、そのウィンドウがいなくなったことにする。 */
function takeAway({ info }: Conversation): () => void {
  const path = join(root, 'conversations', info.id, 'owner.json');
  writeFileSync(path, JSON.stringify({ owner: 'other', pid: process.pid }));
  return () => rmSync(path);
}
const count = () => new ConversationStore(root).list().conversations.length;
const sends = () => cli.sent.flatMap((each) => (each.type === 'send' ? [each] : []));
const notices = (conversation: Conversation) =>
  itemsOf(conversation.allItems, 'notice').map(({ text }) => text);
const isMoved = (conversation: Conversation) => conversation.info.handoff?.step === 'moved';
function heirOf(hub: ConversationHub, parent: Conversation): Conversation {
  const child = hub.open(parent.info.handoff?.heir ?? '');
  if (child === undefined) throw new Error('引き継ぎ先が無い');
  return child;
}
const waits = ({ info }: Conversation): HandoffWait[] =>
  readFileSync(join(root, 'conversations', info.id, 'handoffs', 'waits.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as HandoffWait);

describe('自動の引き継ぎのきっかけ', () => {
  it('要約が始まる量の85%に達し、残りがあると答えたら、利用者が何もしなくても引き継ぐ', async () => {
    const hub = window();
    const parent = long(hub);
    expect(cli.asked).toHaveLength(1);
    await settled();
    expect(isMoved(parent)).toBe(true);
    expect(count()).toBe(2);
    expect(sends()).toHaveLength(2);
    // 根拠と次の作業は、AIの判断だと示して、知らせと始めの文に出す
    for (const text of [notices(parent).join(), sends()[1]?.text ?? '']) {
      expect(text).toContain('速さを測る');
      expect(text).toContain('検索を速くして');
      expect(text).toMatch(/AIの判断|AIが答えた判断/);
    }
  });

  it('85%に届かなければ聞かない', async () => {
    const parent = started(window());
    finish();
    cli.emit({ ...LONG, used: 84_999 });
    await settled();
    expect(cli.asked).toHaveLength(0);
    expect(isMoved(parent)).toBe(false);
  });

  it('量は応答の終わりより後に届いた物だけで決め、前の応答の量では始めない', async () => {
    const hub = window();
    const parent = started(hub);
    cli.emit(LONG);
    finish();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(cli.asked).toHaveLength(0);
    cli.emit({ ...LONG, used: 10_000 });
    await settled();
    expect(cli.asked).toHaveLength(0);
    expect(isMoved(parent)).toBe(false);
  });

  it('終わりより前に量を知らせるCLIでは、その応答の終わりに始める', async () => {
    cli.hasUsageBeforeEnd = true;
    const parent = started(window());
    cli.emit({ ...LONG, used: 84_999 });
    finish();
    await settled();
    expect(cli.asked).toHaveLength(0);
    parent.send('続けて', 'edit');
    cli.emit(LONG);
    await settled();
    // 応答の途中では始めない
    expect(cli.asked).toHaveLength(0);
    finish();
    await settled();
    expect(isMoved(parent)).toBe(true);
  });

  it('終わりより前に量を知らせるCLIでも、量の後に要約したか、量の無い応答の終わりには始めない', async () => {
    cli.hasUsageBeforeEnd = true;
    const parent = started(window());
    cli.emit(LONG, { type: 'tool', id: 'c', title: COMPACTED, status: 'done' });
    finish();
    await settled();
    parent.send('続けて', 'edit');
    cli.emit({ ...LONG, used: 10_000 });
    finish();
    await settled();
    expect(cli.asked).toHaveLength(0);
    parent.send('続けて', 'edit');
    cli.emit(LONG);
    cli.emit({ type: 'end', interrupted: true });
    parent.send('続けて', 'edit');
    finish();
    await patrolled();
    expect(cli.asked).toHaveLength(0);
    expect(isMoved(parent)).toBe(false);
  });

  it('裏のコマンドが動いている間は待ち、AIが読まないまま終わっても、その結果を渡して始める', async () => {
    cli.hasUsageBeforeEnd = true;
    const parent = started(window());
    cli.emit(LONG);
    [cli.background, cli.tasks] = [1, [{ id: 'c1', kind: 'command', name: 'npm test' }]];
    finish();
    await patrolled();
    expect(cli.asked).toHaveLength(0);
    [cli.background, cli.tasks] = [0, []];
    cli.unread = [{ name: 'npm test', isFailed: false, output: '3件通過' }];
    await patrolled();
    expect(isMoved(parent)).toBe(true);
    expect(cli.sent.flatMap((each) => (each.type === 'send' ? [each.text] : [])).at(-1)).toMatch(
      /npm test: 終わった\n3件通過/,
    );
  });

  it('自動の要約を切った会話は、読める量の80%で始める', async () => {
    const parent = started(window());
    finish();
    cli.emit({ type: 'context', used: 79_999, max: 100_000 });
    await settled();
    expect(cli.asked).toHaveLength(0);
    parent.send('続けて', 'edit');
    finish();
    cli.emit({ type: 'context', used: 80_000, max: 100_000 });
    await settled();
    expect(isMoved(parent)).toBe(true);
    expect(notices(parent).join()).not.toContain('95%');
  });

  it('自動の要約を切った会話が95%を超えたら1回知らせ、要約のある会話では知らせない', async () => {
    answer('done');
    const parent = started(window());
    for (let n = 0; n < 2; n += 1) {
      finish();
      cli.emit({ type: 'context', used: 95_000, max: 100_000 });
      await settled();
      parent.send('続けて', 'edit');
    }
    expect(notices(parent).filter((text) => text.includes('95%'))).toHaveLength(1);
    const other = started(window());
    finish();
    cli.emit({ type: 'context', used: 99_000, compactAt: COMPACT_AT, max: 100_000 });
    await settled();
    expect(notices(other).join()).not.toContain('95%');
  });

  it('応答が引き継ぎ文で終われば、量が届かなくても引き継ぎ、文を切らずに渡す', async () => {
    const body = DOCUMENT.replace('次:', `${'前提の説明。'.repeat(900)}\n次:`);
    const parent = started(window());
    finish(body);
    await settled();
    expect(isMoved(parent)).toBe(true);
    expect(sends()[1]?.text).toContain('schema: handoff/v1');
    expect(notices(parent).join()).toContain('AIが引き継ぎ文を出したので');
  });

  it('引き継ぎ文の後に、裏の作業の結果を読む応答が挟まっても、文を切らずに引き継ぐ', async () => {
    const task = { id: 'b1', kind: 'local_bash', name: 'npm test' };
    [cli.background, cli.tasks] = [1, [task]];
    const parent = started(window());
    finish(DOCUMENT.replace('次:', `${'前提の説明。'.repeat(900)}\n次:`));
    await patrolled();
    expect(cli.asked).toHaveLength(0);
    [cli.background, cli.tasks] = [0, []];
    cli.emit({ type: 'begin' });
    finish('試験は通った。');
    await settled();
    expect(isMoved(parent)).toBe(true);
    expect(sends()[1]?.text).toContain('schema: handoff/v1');
    expect(sends()[1]?.text).toContain('試験は通った。');
  });

  it('引き継ぎ文の後に、待っていた別の会話の文への応答が挟まっても引き継ぐ', async () => {
    const parent = started(window());
    letter(parent.info.id);
    await patrolled();
    finish(DOCUMENT);
    finish('別の頼みを済ませた。');
    await settled();
    expect(sends()[1]?.text).toContain('別の頼み');
    expect(isMoved(parent)).toBe(true);
  });

  it('引き継ぎ文は、判断した後と、利用者の次の発言の後には、きっかけにしない', async () => {
    answer('done');
    const parent = started(window());
    finish(DOCUMENT);
    await settled();
    cli.emit({ type: 'begin' });
    finish('試験は通った。');
    await patrolled();
    expect(cli.asked).toHaveLength(1);
    cli.background = 1;
    parent.send('続けて', 'edit');
    finish(DOCUMENT);
    cli.background = 0;
    parent.send('先に直して', 'edit');
    finish();
    await patrolled();
    expect(cli.asked).toHaveLength(1);
  });

  it('文の無い応答の後は、前の応答の問いかけも引き継ぎ文も読まない', async () => {
    const parent = started(window());
    finish('どちらにしますか？');
    parent.send('2で', 'edit');
    cli.emit({ type: 'end', interrupted: false }, LONG);
    await settled();
    expect(isMoved(parent)).toBe(true);
    answer('done');
    const other = started(window());
    finish(DOCUMENT);
    await settled();
    const before = cli.asked.length;
    other.send('直して', 'edit');
    cli.emit({ type: 'end', interrupted: false });
    await patrolled();
    expect(cli.asked).toHaveLength(before);
  });

  it('1つの応答では、2度聞かない', async () => {
    answer('waiting');
    started(window());
    finish(DOCUMENT);
    await settled();
    cli.emit(LONG);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(cli.asked).toHaveLength(1);
  });
});

describe('自動では始めない', () => {
  it('設定がオフなら、聞きも知らせもしない。後でオンにしても、次の応答が終わるまで始めない', async () => {
    isOn = false;
    const parent = long();
    await settled();
    isOn = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(cli.asked).toHaveLength(0);
    expect(notices(parent)).toEqual([]);
    expect(cli.starts[0]?.willHandOff).toBeUndefined();
  });

  it('引き継げないCLIでは始めず、引き継ぐとも知らせない', async () => {
    cli.canHandOff = false;
    long();
    await settled();
    expect(cli.asked).toHaveLength(0);
    expect(cli.starts[0]?.willHandOff).toBeUndefined();
  });

  it('オンの会話では、拡張機能が引き継ぐことをCLIへ知らせる', () => {
    started(window());
    expect(cli.starts[0]?.willHandOff).toBe(true);
  });

  it('問いかけで終わったら聞かず、ほかの応答が挟まっても、利用者が答えた応答が終わるまで待つ', async () => {
    const parent = long(window(), '案は2つある。\n\n1と2のどちらにしますか？');
    await settled();
    expect(cli.asked).toHaveLength(0);
    // 裏の作業の終わりなどで、CLIが自分から応答した
    cli.emit({ type: 'begin' });
    finish('試験は通った。');
    cli.emit(LONG);
    await settled();
    expect(cli.asked).toHaveLength(0);
    parent.send('2で', 'edit');
    finish('2で作り始めた。');
    cli.emit(LONG);
    await settled();
    expect(isMoved(parent)).toBe(true);
    // 「2」が何かを、引き継ぎ先が読める。利用者の言葉の囲いには入れない
    const text = sends().at(-1)?.text ?? '';
    const asked = text.indexOf('1と2のどちらにしますか？');
    expect(asked).toBeGreaterThan(text.indexOf('</past-record'));
  });

  it('問いかけの前から待っていた別の会話の文や指示を、答えと取り違えない', async () => {
    const parent = started(window());
    letter(parent.info.id);
    await patrolled();
    parent.send('待ち行列に入れた指示', 'edit');
    finish('1と2のどちらにしますか？');
    for (const text of ['別の頼みを済ませた。', '指示を済ませた。']) {
      finish(text);
      cli.emit(LONG);
      await settled();
    }
    expect(sends()).toHaveLength(3);
    expect(cli.asked).toHaveLength(0);
    parent.send('2で', 'edit');
    finish();
    cli.emit(LONG);
    await settled();
    expect(isMoved(parent)).toBe(true);
  });

  it('問いかけを見る前にほかのウィンドウで送った発言も、答えと取り違えない', async () => {
    const parent = started(window());
    window().open(parent.info.id)?.send('ついでに直して', 'edit');
    finish('1と2のどちらにしますか？');
    await patrolled();
    expect(sends().at(-1)?.text).toContain('ついでに直して');
    finish('直した。');
    cli.emit(LONG);
    await patrolled();
    expect(cli.asked).toHaveLength(0);
    parent.send('2で', 'edit');
    finish();
    cli.emit(LONG);
    await settled();
    expect(isMoved(parent)).toBe(true);
  });

  it('答えの前の問いかけが長くて切れるなら、理由を1回知らせて始めない', async () => {
    const parent = started(window());
    finish(`${'説明。'.repeat(1_400)}\nどちらにしますか？`);
    for (let n = 0; n < 2; n += 1) {
      parent.send(n === 0 ? '2で' : '2でよい。続けて', 'edit');
      finish();
      cli.emit(LONG);
      await settled();
      if (n === 0) expect(cli.asked).toHaveLength(0);
    }
    expect(notices(parent).filter((text) => text.includes('尋ねた文が長く'))).toHaveLength(1);
  });

  it.each([
    ['done', '終わった'],
    ['unsure', '決められない'],
  ])('%sと答えたら、理由と手で引き継ぐ方法を1回だけ知らせる', async (state, reason) => {
    answer(state);
    const parent = long();
    await settled();
    parent.send('ほかも見て', 'edit');
    finish();
    cli.emit(LONG);
    await settled();
    expect(cli.asked).toHaveLength(2);
    expect(count()).toBe(1);
    const told = notices(parent).filter((text) => text.includes(reason));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('新しい会話へ引き継ぐ');
  });

  it('返事待ちと答えたら、知らせずに始めない', async () => {
    answer('waiting');
    const parent = long();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(cli.asked).toHaveLength(1);
    expect([count(), notices(parent)]).toEqual([1, []]);
  });

  it.each([
    ['読めない答え', () => Promise.resolve('続けます')],
    ['根拠の無い続き', () => Promise.resolve('{"state":"continue","request":"","next":"測る"}')],
    ['聞けなかった', () => Promise.reject(new Error('切れた'))],
  ])('%sなら、始めずに知らせる', async (_, reply) => {
    cli.answerAside = reply;
    const parent = long();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(count()).toBe(1);
    expect(notices(parent).join()).toContain('確かめられない');
    expect(cli.asked).toHaveLength(1);
  });

  it('60秒たっても答えが無ければ始めず、後から届いた答えも使わない', async () => {
    const reply = answerLater();
    const parent = long();
    await vi.advanceTimersByTimeAsync(JUDGE_MS - 100);
    expect(notices(parent)).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(notices(parent).join()).toContain('時間内に');
    reply('continue');
    await settled();
    expect(count()).toBe(1);
  });

  it('中断した応答と、失敗した応答の後には始めない', async () => {
    const parent = started(window());
    cli.emit({ type: 'end', interrupted: true }, LONG);
    await settled();
    parent.send('続けて', 'edit');
    cli.emit({ type: 'failure', message: '混んでいる', fatal: false }, LONG);
    await settled();
    expect(cli.asked).toHaveLength(0);
  });

  it('開き直した会話は、応答が1回終わるまで始めない', async () => {
    isOn = false;
    const first = window();
    const { id } = long(first).info;
    first.dispose();
    isOn = true;
    const hub = window();
    const again = hub.open(id);
    if (again === undefined) throw new Error('会話が無い');
    hub.listen(id, { onChange: () => undefined, onClose: () => undefined });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(again.info.context?.used).toBe(LONG.used);
    expect(cli.asked).toHaveLength(0);
    again.send('続けて', 'edit');
    finish();
    cli.emit(LONG);
    await settled();
    expect(isMoved(again)).toBe(true);
  });

  it('問いかけの後に開き直しても、利用者が答えるまでは、別の会話の文への応答の後に始めない', async () => {
    const first = window();
    const { id } = long(first, 'どちらにしますか？').info;
    first.dispose();
    const hub = window();
    hub.open(id);
    hub.listen(id, { onChange: () => undefined, onClose: () => undefined });
    letter(id);
    await patrolled();
    expect(sends().at(-1)?.text).toContain('別の頼み');
    finish('別の頼みを済ませた。');
    cli.emit(LONG);
    await patrolled();
    expect(cli.asked).toHaveLength(0);
    hub.open(id)?.send('2で', 'edit');
    finish();
    cli.emit(LONG);
    await settled();
    expect(count()).toBe(2);
  });

  it('待ち行列に指示が残っていれば、それを送った応答が終わってから始める', async () => {
    const parent = started(window());
    parent.send('次へ', 'edit');
    finish();
    cli.emit(LONG);
    await settled();
    expect(cli.asked).toHaveLength(0);
    finish();
    cli.emit(LONG);
    await settled();
    expect(isMoved(parent)).toBe(true);
  });
});

describe('判定を待つ間の変化', () => {
  const during: [string, (parent: Conversation) => void][] = [
    ['発言', (parent) => void parent.send('待って', 'edit')],
    ['CLIが始めた応答', () => cli.emit({ type: 'begin' })],
    ['中断', (parent) => parent.interrupt()],
    ['全部を止めること', (parent) => parent.halt()],
    ['自動の引き継ぎのオフ', () => void (isOn = false)],
    ['裏の作業', () => void (cli.background = 1)],
    ['会話を閉じること', (parent) => void parent.close()],
    ['失敗', () => cli.emit({ type: 'failure', message: '混んでいる', fatal: false })],
    ['別の会話からの文', (parent) => letter(parent.info.id)],
    ['ほかのウィンドウの引き取り', (parent) => void takeAway(parent)],
  ];
  it.each(during)('%sがあれば、答えを捨てる', async (_, change) => {
    const reply = answerLater();
    const parent = long();
    change(parent);
    reply('continue');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(count()).toBe(1);
    expect(parent.info.handoff).toBeUndefined();
    expect(notices(parent).join()).not.toContain('自動では');
  });

  it('ほかのウィンドウが引き取り、いなくなった後に戻っても、前の答えでは始めない', async () => {
    const reply = answerLater();
    const hub = window();
    const parent = long(hub);
    hub.listen(parent.info.id, { onChange: () => undefined, onClose: () => undefined });
    const leave = takeAway(parent);
    await patrolled();
    expect(parent.isRemote).toBe(true);
    leave();
    await patrolled();
    expect(parent.isRemote).toBe(false);
    reply('continue');
    await patrolled();
    expect([count(), cli.asked.length]).toEqual([1, 1]);
    expect(notices(parent).join()).not.toContain('引き継ぐ');
  });

  it('ほかのウィンドウから届いた発言をまだ読んでいなければ、先に引き継がず、1回だけ届ける', async () => {
    const reply = answerLater();
    const parent = long();
    expect(window().open(parent.info.id)?.send('先に直して', 'edit')).toBeUndefined();
    reply('continue');
    await vi.advanceTimersByTimeAsync(0);
    expect(parent.info.handoff).toBeUndefined();
    await patrolled();
    expect(sends().filter(({ text }) => text.startsWith('先に直して'))).toHaveLength(1);
    expect([sends().length, count()]).toEqual([2, 1]);
  });

  it('発言は元の会話に1回だけ届き、その応答が終わってから、もう一度確かめる', async () => {
    const reply = answerLater();
    const parent = long();
    parent.send('先に直して', 'edit');
    reply('continue');
    await settled();
    expect(sends().map(({ text }) => text)).toEqual(['検索を速くして', '先に直して']);
    answer('continue');
    finish();
    cli.emit(LONG);
    await settled();
    expect(isMoved(parent)).toBe(true);
    expect(sends()).toHaveLength(3);
  });

  it.each([
    ['権限', (parent: Conversation) => parent.choose('trust')],
    ['モデル', (parent: Conversation) => parent.choose('edit', { model: 'opus' })],
    ['Autoモード', () => void (isAuto = true)],
    [
      '公開の範囲',
      () => {
        const into = { repository: 'github.com/me/app', allow: ['push'] };
        allowed = [into as unknown as Allowed];
      },
    ],
  ])('%sを変えたら、答えを捨てて聞き直す', async (_, change) => {
    const reply = answerLater();
    const parent = long();
    // 聞き直しにも、答えを返さない
    const again = answerLater();
    change(parent);
    reply('continue');
    await settled();
    expect(parent.info.handoff).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(cli.asked).toHaveLength(2);
    expect(isMoved(parent)).toBe(false);
    again('continue');
    await settled();
    expect(isMoved(parent)).toBe(true);
  });
});

describe('裏の作業を待つ', () => {
  const task = (id: string, name = id) => ({ id, kind: 'local_bash', name });

  it('終わるまで聞かず、終わった後の応答が終わってから始める', async () => {
    [cli.background, cli.tasks] = [1, [task('b1', 'npm test')]];
    const parent = long();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cli.asked).toHaveLength(0);
    [cli.background, cli.tasks] = [0, []];
    cli.emit({ type: 'begin' });
    finish('試験は通った。');
    cli.emit(LONG);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(isMoved(parent)).toBe(true);
    expect(waits(parent)).toMatchObject([
      { how: 'gone', tasks: [{ kind: 'local_bash', name: 'npm test' }] },
    ]);
    expect(waits(parent)[0]?.ms).toBeGreaterThanOrEqual(9_000);
  });

  it('応答を始めないまま消えたら、すぐには始めず、落ち着いてから確かめ直す', async () => {
    [cli.background, cli.tasks] = [1, [task('b1')]];
    const parent = long();
    await vi.advanceTimersByTimeAsync(2_000);
    [cli.background, cli.tasks, cli.isSettling] = [0, [], true];
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cli.asked).toHaveLength(0);
    cli.isSettling = false;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(isMoved(parent)).toBe(true);
  });

  it('5分を超えたら、待っている物の名前を1回だけ、認証情報を伏せて知らせる', async () => {
    [cli.background, cli.tasks] = [1, [task('b1', `serve --token ${FAKE_KEY}`)]];
    const parent = long();
    await vi.advanceTimersByTimeAsync(TELL_WAIT_MS - 1_000);
    expect(notices(parent)).toEqual([]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(notices(parent)).toHaveLength(1);
    expect(notices(parent)[0]).toContain('serve --token');
    expect(notices(parent)[0]).not.toContain(FAKE_KEY);
    // 同じ物が残ったまま次の応答が終わっても、繰り返さない
    parent.send('続けて', 'edit');
    finish();
    cli.emit(LONG);
    await vi.advanceTimersByTimeAsync(TELL_WAIT_MS + 2_000);
    expect(notices(parent)).toHaveLength(1);
    expect(waits(parent)[0]).toMatchObject({ how: 'turn' });
    expect(JSON.stringify(waits(parent))).not.toContain(FAKE_KEY);
    expect(count()).toBe(1);
  });

  it.each([
    ['同じ作業が残っていれば、前から待った長さで知らせる', 'b1', 1],
    ['別の作業に替わっていれば、数え直す', 'b2', 0],
  ])('応答が挟まっても、%s', async (_, next, told) => {
    [cli.background, cli.tasks] = [1, [task('b1')]];
    const parent = long();
    await vi.advanceTimersByTimeAsync(TELL_WAIT_MS / 2);
    parent.send('続けて', 'edit');
    cli.tasks = [task(next)];
    finish();
    cli.emit(LONG);
    await vi.advanceTimersByTimeAsync(TELL_WAIT_MS / 2 + 2_000);
    expect(notices(parent)).toHaveLength(told);
    await vi.advanceTimersByTimeAsync(TELL_WAIT_MS / 2);
    expect(notices(parent)).toHaveLength(1);
    expect(notices(parent)[0]).toContain(`「${next}」`);
  });

  const watching = { ...task('w1', 'CIを待つ'), command: 'gh run watch 123 -R octo/demo' };
  it('外のジョブの見張りだけなら、終わりを待たずに引き継ぎ、見張り直させる', async () => {
    [cli.background, cli.tasks] = [1, [watching]];
    const parent = long();
    await settled();
    expect(isMoved(parent)).toBe(true);
    expect(sends().at(-1)?.text).toContain('`gh run watch 123 -R octo/demo --exit-status`');
    const records = join(root, 'conversations', parent.info.id, 'handoffs');
    expect(readdirSync(records)).not.toContain('waits.jsonl');
  });

  it('見張りとほかの作業が残っていれば、ほかの作業だけを待つ', async () => {
    [cli.background, cli.tasks] = [2, [watching, task('b1', 'npm test')]];
    const parent = long();
    await vi.advanceTimersByTimeAsync(TELL_WAIT_MS + 2_000);
    expect(cli.asked).toHaveLength(0);
    expect(notices(parent)[0]).toContain('「npm test」');
    expect(notices(parent)[0]).not.toContain('CIを待つ');
    [cli.background, cli.tasks] = [1, [watching]];
    await patrolled();
    expect(isMoved(parent)).toBe(true);
    expect(waits(parent)).toMatchObject([{ how: 'gone', tasks: [{ name: 'npm test' }] }]);
  });

  it('判定を待つ間に見張りが終わったら、答えを捨てて聞き直す', async () => {
    const reply = answerLater();
    [cli.background, cli.tasks] = [1, [watching]];
    const parent = long();
    await settled();
    [cli.background, cli.tasks] = [0, []];
    reply('continue');
    await settled();
    expect(isMoved(parent)).toBe(false);
    await patrolled();
    expect(cli.asked).toHaveLength(2);
  });

  it('中断した後は、同じ作業が残っていても、待った長さを数え直す', async () => {
    [cli.background, cli.tasks, cli.endsAtOnce] = [1, [task('b1')], true];
    const parent = long();
    await vi.advanceTimersByTimeAsync(TELL_WAIT_MS / 2);
    parent.send('続けて', 'edit');
    await patrolled();
    parent.interrupt();
    parent.send('やり直して', 'edit');
    finish();
    cli.emit(LONG);
    await vi.advanceTimersByTimeAsync(TELL_WAIT_MS / 2 + 2_000);
    expect(notices(parent).join()).not.toContain('待っている');
    await vi.advanceTimersByTimeAsync(TELL_WAIT_MS / 2);
    expect(notices(parent).join()).toContain('待っている');
  });

  it('時刻を決めた予約があって数が分からなければ、理由を1回知らせて始めない', async () => {
    cli.background = undefined;
    const parent = long();
    await vi.advanceTimersByTimeAsync(3_000);
    parent.send('続けて', 'edit');
    finish();
    cli.emit(LONG);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(cli.asked).toHaveLength(0);
    expect(notices(parent)).toHaveLength(1);
    expect(notices(parent)[0]).toContain('予約');
  });

  it('数が分からなくても、計画の返事を待つ間は知らせない', async () => {
    cli.background = undefined;
    const parent = started(window());
    cli.emit({ type: 'plan', requestId: 'p1', markdown: '## 結論\n索引を作る。' });
    finish();
    cli.emit(LONG);
    await patrolled();
    expect(parent.status).toBe('waiting');
    expect(notices(parent)).toEqual([]);
  });

  it.each<[string, (parent: Conversation) => unknown, Conversation['status']]>([
    ['全部を止めること', (parent) => parent.halt(), 'idle'],
    ['会話を閉じること', (parent) => parent.close(), 'idle'],
    [
      'CLIごとの失敗',
      () => cli.emit({ type: 'failure', message: '落ちた', fatal: true }),
      'failed',
    ],
  ])('待った記録を書けなくても、%sは最後まで進む', async (_, stop, status) => {
    [cli.background, cli.tasks] = [1, [task('b1')]];
    vi.spyOn(HandoffBox.prototype, 'addWait').mockImplementation(() => {
      throw new Error('空きが無い');
    });
    const parent = long();
    await patrolled();
    expect(() => stop(parent)).not.toThrow();
    expect([cli.stops, parent.status]).toEqual([1, status]);
    [cli.background, cli.tasks] = [0, []];
    await patrolled();
    expect([count(), cli.asked.length]).toEqual([1, 0]);
  });

  it('待った記録を書けなければ、1回知らせて、引き継ぎは続ける', async () => {
    [cli.background, cli.tasks] = [1, [task('b1')]];
    vi.spyOn(HandoffBox.prototype, 'addWait').mockImplementation(() => {
      throw new Error('空きが無い');
    });
    const parent = long();
    await patrolled();
    [cli.background, cli.tasks] = [0, []];
    await patrolled();
    expect(isMoved(parent)).toBe(true);
    expect(notices(parent).filter((text) => text.includes('空きが無い'))).toHaveLength(1);
  });

  it('待っている間にウィンドウを閉じたら、そこまで待った時間を残す', async () => {
    [cli.background, cli.tasks] = [1, [task('b1')]];
    const hub = window();
    const parent = long(hub);
    await patrolled();
    hub.dispose();
    expect(waits(parent)).toMatchObject([{ how: 'stopped', tasks: [{ name: 'b1' }] }]);
  });

  it('手で予約した引き継ぎも、終わった作業の結果を読む応答を待つ', async () => {
    isOn = false;
    const parent = started(window());
    finish();
    cli.isSettling = true;
    parent.handoff.reserve();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(parent.info.handoff?.step).toBe('reserved');
    cli.isSettling = false;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(isMoved(parent)).toBe(true);
  });
});

describe('続けて引き継ぐ', () => {
  /** 引き継ぎ先でも、すぐ基準に達する。 */
  async function chain(hub: ConversationHub, parent: Conversation, times: number) {
    let last = parent;
    for (let n = 0; n < times; n += 1) {
      await settled();
      last = heirOf(hub, last);
      finish(DOCUMENT);
    }
    await settled();
    return last;
  }

  it(`利用者の発言が無いまま${MAX_RUNS}回続いたら止め、発言があれば数え直す`, async () => {
    const hub = window();
    const last = await chain(hub, long(hub), MAX_RUNS);
    expect(count()).toBe(MAX_RUNS + 1);
    expect(last.info.handoff).toBeUndefined();
    expect(notices(last).join()).toContain(`${MAX_RUNS}回続いた`);
    last.send('続けて', 'edit');
    finish(DOCUMENT);
    await settled();
    expect(isMoved(last)).toBe(true);
    const made = new ConversationStore(root).handoffs.read(
      last.info.id,
      last.info.handoff?.id ?? '',
    );
    expect(made).toMatchObject({ kind: 'moved', heir: { autoRuns: 1 } });
  });

  it('答えの前の問いかけは、次の引き継ぎ先にも渡る', async () => {
    const hub = window();
    const parent = started(hub);
    finish('1と2のどちらにしますか？');
    parent.send('2で', 'edit');
    finish();
    cli.emit(LONG);
    await chain(hub, parent, 1);
    expect(sends().at(-1)?.text).toContain('1と2のどちらにしますか？');
    expect(count()).toBe(3);
  });

  it('手の引き継ぎで切れた問いかけを受け取った会話は、利用者が次に言うまで自動では始めない', async () => {
    isOn = false;
    const hub = window();
    const parent = started(hub);
    finish(`${'説明。'.repeat(1_400)}\nどちらにしますか？`);
    parent.send('2で', 'edit');
    finish();
    parent.handoff.reserve();
    await settled();
    isOn = true;
    const child = heirOf(hub, parent);
    finish(DOCUMENT);
    await settled();
    expect(child.info.handoff).toBeUndefined();
    expect(notices(child).join()).toContain('尋ねた文が長く');
    child.send('続けて', 'edit');
    finish(DOCUMENT);
    await settled();
    expect(isMoved(child)).toBe(true);
  });

  it('前の引き継ぎの記録が読めなければ、始めずに知らせる', async () => {
    const hub = window();
    const parent = long(hub);
    await settled();
    const child = heirOf(hub, parent);
    const { id, handoff } = parent.info;
    appendFileSync(join(root, 'conversations', id, 'handoffs', `${handoff?.id}.json`), '壊れた');
    finish(DOCUMENT);
    await settled();
    expect(child.info.handoff).toBeUndefined();
    expect(notices(child).join()).toContain('失敗した');
  });
});

describe('応答から読む印', () => {
  it.each([
    '1と2のどちらにしますか？',
    '進めてよいですか。',
    'この順で進めてよろしいでしょうか。',
    '案は2つある。いかがでしょうか（推奨は1）\n1か2か、いかがでしょうか',
    '先に直しませんか。',
    '「続けましょうか」。',
    '**この計画で進めてよいか**',
    'どちらにするか決めてほしい。\n- 1\n- 2\n「どれか」',
    '作った。\n\n次に進みますか?\n\n```sh\nnpm test\n```',
  ])('問いかけと読む: %s', (text) => {
    expect(isAsking(text)).toBe(true);
  });
  it.each([
    '索引を作った。次は測る。',
    '直した。\n```\nどちらにしますか？\n```',
    'なぜ遅いのか？\n1行目\n2行目\n3行目',
    '原因は索引が無いことでしょう。',
    '直すところはもうありません。',
    '',
  ])('問いかけと読まない: %s', (text) => {
    expect(isAsking(text)).toBe(false);
  });

  it('引き継ぎ文は、応答の終わりにある囲いだけを数える', () => {
    expect(endsWithHandoff(`作った。\n\n${DOCUMENT}\n`)).toBe(true);
    expect(endsWithHandoff(`${DOCUMENT}\n\n以上が書式の例。`)).toBe(false);
    expect(endsWithHandoff(`\`\`\`\`\`md\n例:\n\n\n説明\n見本\n${DOCUMENT}\n\`\`\`\`\``)).toBe(
      false,
    );
    expect(endsWithHandoff('```\nnpm test\n```')).toBe(false);
    expect(endsWithHandoff('schema: handoff/v1')).toBe(false);
  });

  it('答えは、前後に文があっても読み、認証情報を伏せてから切る', () => {
    const next = `${'あ'.repeat(190)} ${FAKE_KEY}`;
    const read = readJudgement(
      `答え:\n\`\`\`json\n${JSON.stringify({ state: 'continue', request: '頼む', next })}\n\`\`\``,
    );
    expect(read).toMatchObject({ state: 'continue', request: '頼む' });
    expect(JSON.stringify(read)).not.toContain(FAKE_KEY.slice(0, 8));
    expect(() => readJudgement('{"state":"go"}')).toThrow('決めた形');
  });
});
