import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Conversation, INTERRUPT_MS, REST_MS } from '../../src/core/conversation';
import { markerOf } from '../../src/core/plan/delivery';
import type { Allowed } from '../../src/core/publish/allowed';
import { ConversationStore } from '../../src/core/store';
import type { Item } from '../../src/shared/model';
import { FAKE_KEY, FakeProvider, itemsOf, temporaryDir } from './helpers';

const PLAN = '# 検索を速くする\n\n## 結論\n索引を作る。\n\n## 進め方\n1. 索引を足す\n2. 測る';
const PLAN2 = PLAN.replace('2. 測る', '2. 1万枚で測る');

let root: string;
let cli: FakeProvider;
let plans: number[];
beforeEach(() => {
  root = temporaryDir();
  cli = new FakeProvider();
  plans = [];
});

function options(owner = 'window-a') {
  return {
    store: new ConversationStore(root),
    provider: cli,
    owner,
    onChange: () => undefined,
    onPlan: (version: number) => void plans.push(version),
  };
}
function begin(): Conversation {
  return Conversation.create({ cli: 'claude', cwd: '/work' }, options());
}
/** 拡張機能が突然消えた後、別のウィンドウで開き直す。片付けは何も走らない。 */
function reopenAfterCrash(conversation: Conversation, owner = 'window-b'): Conversation {
  const { id } = conversation.info;
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
  });
  const opened = Conversation.load(id, options(owner));
  if (opened === undefined) throw new Error('会話が無い');
  return opened;
}
function plan(conversation: Conversation, version?: number) {
  const all = itemsOf(conversation.allItems, 'plan');
  const found = version === undefined ? all.at(-1) : all.find((p) => p.version === version);
  if (found === undefined) throw new Error('計画が無い');
  return found;
}
const approve = { kind: 'plan', approve: true, comment: '' } as const;
const revise = (comment: string) => ({ kind: 'plan', approve: false, comment }) as const;
const settled = () => new Promise((done) => setTimeout(done, 0));

describe('会話', () => {
  it('送った文がCLIへ届き、応答が1つの項目にまとまる', () => {
    const chat = begin();
    expect(chat.send('検索を速くして', 'default')).toBeUndefined();
    expect(chat.status).toBe('running');
    cli.emit(
      { type: 'text', id: 'm1', text: '調べ', part: 'delta' },
      { type: 'text', id: 'm1', text: 'ます', part: 'delta' },
      { type: 'text', id: 'm1', text: '調べます。', part: 'full' },
      { type: 'end', interrupted: false },
    );
    expect(cli.sent).toEqual([{ type: 'send', text: '検索を速くして', mode: 'default' }]);
    expect(itemsOf(chat.allItems, 'text').map((i) => i.text)).toEqual(['調べます。']);
    expect(chat.status).toBe('idle');
    expect(chat.info.title).toBe('検索を速くして');
  });

  it('CLIが次の発言で同じ番号を使っても、前の応答を書き換えない', () => {
    const chat = begin();
    for (const text of ['1つ目', '2つ目']) {
      chat.send(text, 'default');
      cli.emit(
        { type: 'text', id: 'step-1', text, part: 'full' },
        { type: 'end', interrupted: false },
      );
    }
    expect(itemsOf(chat.allItems, 'text').map((i) => i.text)).toEqual(['1つ目', '2つ目']);
  });

  it('作業中に送った発言は、CLIへ渡さず待ち行列に入れる', () => {
    const chat = begin();
    chat.send('1つ目', 'default');
    expect(chat.send('2つ目', 'default')).toBeUndefined();
    expect(cli.sent).toHaveLength(1);
    expect(chat.queue?.entries).toMatchObject([{ text: '2つ目', mode: 'default' }]);
  });

  it('つながっていないCLIでは、理由を返して何も残さない', () => {
    const empty = Conversation.create(
      { cli: 'codex', cwd: '/work' },
      { ...options(), provider: undefined },
    );
    expect(empty.send('やって', 'default')).toMatch(/Codexは、まだつながっていない/);
    expect(empty.allItems).toEqual([]);
  });

  it('中断すると、CLIの終わりを待って止まる。終わりが2回届いても1回だけ扱う', () => {
    const chat = begin();
    chat.send('長い作業', 'default');
    cli.emit({ type: 'tool', id: 't1', title: 'npm test', status: 'running' });
    chat.interrupt();
    expect(cli.interrupts).toBe(1);
    cli.emit({ type: 'end', interrupted: true }, { type: 'end', interrupted: true });
    expect(chat.status).toBe('idle');
    expect(itemsOf(chat.allItems, 'tool')[0]?.status).toBe('failed');
    expect(itemsOf(chat.allItems, 'notice').map((n) => n.text)).toEqual(['中断した']);
  });

  it('中断にCLIが応えなければ、CLIごと止めて次を送れるようにする', () => {
    vi.useFakeTimers();
    const chat = begin();
    chat.send('長い作業', 'default');
    chat.interrupt();
    vi.advanceTimersByTime(INTERRUPT_MS);
    vi.useRealTimers();
    expect(cli.stops).toBe(1);
    expect(chat.status).toBe('idle');
    expect(chat.send('続けて', 'default')).toBeUndefined();
    expect(cli.starts[1]?.resume).toBe('session-1');
  });

  it('確認の理由も、伏せてから残す', () => {
    const chat = begin();
    chat.send('消して', 'default');
    const reason = `変数が空かもしれない ${FAKE_KEY}`;
    const more = { title: 'Bash', detail: 'rm x', reason, reasonType: 'safetyCheck' };
    cli.emit({ type: 'permission', requestId: 'r1', ...more });
    const [item] = itemsOf(chat.allItems, 'permission');
    expect(item?.reason).toContain('変数が空かもしれない');
    expect(item?.reason).not.toContain(FAKE_KEY);
    expect(item?.reasonType).toBe('safetyCheck');
    const typed = { title: 'Bash', detail: 'a && b', reasonType: 'subcommandResults' };
    cli.emit({ type: 'permission', requestId: 'r2', ...typed });
    expect(itemsOf(chat.allItems, 'permission')[1]?.reasonType).toBe('subcommandResults');
  });

  it('中断した場で終わりが届いても、次の作業を後から止めない', () => {
    vi.useFakeTimers();
    cli.endsAtOnce = true;
    const chat = begin();
    chat.send('長い作業', 'default');
    chat.interrupt();
    expect(chat.status).toBe('idle');
    chat.send('次の作業', 'default');
    vi.advanceTimersByTime(INTERRUPT_MS);
    vi.useRealTimers();
    expect(cli.stops).toBe(0);
    expect(chat.status).toBe('running');
  });

  it('応答中にCLIが落ちると、待ちを残さず失敗と出し、次の発言で続きから始める', () => {
    const chat = begin();
    chat.send('作業', 'default');
    cli.emit(
      { type: 'text', id: 'm1', text: '途中', part: 'delta' },
      { type: 'permission', requestId: 'r1', title: 'Bash', detail: 'rm x' },
      { type: 'failure', message: 'CLIが止まった', fatal: true },
    );
    expect(chat.status).toBe('failed');
    expect(itemsOf(chat.allItems, 'permission')[0]?.state).toBe('expired');
    expect(itemsOf(chat.allItems, 'text')[0]?.done).toBe(true);
    chat.send('続けて', 'default');
    expect(cli.starts[1]?.resume).toBe('session-1');
  });

  it('前のCLIから遅れて届いた応答を、新しい応答に混ぜない', () => {
    const chat = begin();
    chat.send('1つ目', 'default');
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    chat.send('2つ目', 'default');
    cli.emitFrom(0, { type: 'text', id: 'late', text: '遅れた応答', part: 'full' });
    cli.emitFrom(0, { type: 'end', interrupted: false });
    expect(itemsOf(chat.allItems, 'text')).toEqual([]);
    expect(chat.status).toBe('running');
  });

  it('CLIを起動できないと、待ちを残さず理由を出す', () => {
    cli.failToStart = new Error('claude が見つからない');
    const chat = begin();
    chat.send('作業', 'default');
    expect(chat.status).toBe('failed');
    expect(itemsOf(chat.allItems, 'notice')[0]?.text).toMatch(/見つからない/);
  });
});

describe('操作の許可と質問', () => {
  it('CLIが取り下げた要求だけを閉じる', () => {
    const chat = begin();
    chat.send('作業', 'default');
    const ask = (requestId: string) =>
      cli.emit({ type: 'permission', requestId, title: 'Bash', detail: requestId });
    ask('r1');
    ask('r2');
    cli.emit({ type: 'withdrawn', requestId: 'r1' });
    expect(itemsOf(chat.allItems, 'permission').map((i) => i.state)).toEqual([
      'expired',
      'waiting',
    ]);
    expect(chat.status).toBe('waiting');
    cli.emit({ type: 'withdrawn', requestId: 'r2' });
    expect(chat.status).toBe('running');
  });

  it.each([
    [true, 'allowed'],
    [false, 'denied'],
  ])('許可=%s を1回だけCLIへ届ける', (allow, state) => {
    const chat = begin();
    chat.send('作業', 'default');
    cli.emit({ type: 'permission', requestId: 'r1', title: 'Bash', detail: 'npm test' });
    expect(chat.status).toBe('waiting');
    const [item] = itemsOf(chat.allItems, 'permission');
    chat.answer(item?.id ?? '', { kind: 'permission', allow });
    expect(chat.answer(item?.id ?? '', { kind: 'permission', allow: !allow })).toMatch(/もう/);
    expect(cli.sent.slice(1)).toEqual([
      { type: 'answer', requestId: 'r1', answer: { kind: 'permission', allow } },
    ]);
    expect(itemsOf(chat.allItems, 'permission')[0]?.state).toBe(state);
    expect(chat.status).toBe('running');
  });

  it('質問に答えると、選んだ内容が届く', () => {
    const chat = begin();
    chat.send('作業', 'default');
    const questions = [{ id: 'q1', text: 'どちら?', options: [{ label: 'A' }], multiple: false }];
    cli.emit({ type: 'question', requestId: 'r1', questions });
    const [item] = itemsOf(chat.allItems, 'question');
    const answer = { kind: 'question', answers: { q1: ['A'] } } as const;
    expect(
      chat.answer(item?.id ?? '', { kind: 'question', answers: { q1: ['A'] } }),
    ).toBeUndefined();
    expect(cli.sent.at(-1)).toEqual({ type: 'answer', requestId: 'r1', answer });
  });
});

describe('計画の承認', () => {
  function planned(): Conversation {
    const chat = begin();
    chat.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    return chat;
  }

  it('届いた計画を版として残し、承認を1回だけ届けて実行に移る', () => {
    const chat = planned();
    expect(plans).toEqual([1]);
    expect(chat.status).toBe('waiting');
    expect(plan(chat)).toMatchObject({
      version: 1,
      title: '検索を速くする',
      summary: '索引を作る。',
    });
    expect(chat.answer(plan(chat).id, approve)).toBeUndefined();
    expect(chat.answer(plan(chat).id, revise('やめて'))).toMatch(/もう/);
    expect(cli.sent.filter((s) => s.type === 'answer')).toHaveLength(1);
    expect(plan(chat)).toMatchObject({ state: 'approved', delivery: 'sending' });
    cli.emit({ type: 'text', id: 'm', text: '始めます', part: 'full' });
    expect(plan(chat).delivery).toBe('sent');
    expect(chat.info.mode).toBe('default');
  });

  it('差し戻すと指摘が届き、次の版で変わった所の数が出る', () => {
    const chat = planned();
    chat.answer(plan(chat).id, revise('測る枚数を書いて'));
    expect(cli.sent.at(-1)).toMatchObject({
      requestId: 'p1',
      answer: { approve: false, comment: '測る枚数を書いて' },
    });
    cli.emit({ type: 'plan', requestId: 'p2', markdown: PLAN2 });
    expect(plan(chat)).toMatchObject({ version: 2, state: 'waiting', changed: 1 });
    expect(plan(chat, 1).state).toBe('revised');
    expect(chat.info.mode).toBe('plan');
  });

  it('返事待ちの間に送った発言は、計画への指摘として届く', () => {
    const chat = planned();
    chat.send('測る枚数を書いて', 'default');
    expect(cli.sent.at(-1)).toMatchObject({
      answer: { approve: false, comment: '測る枚数を書いて' },
    });
  });

  it('新しい版が届いた後は、古い版の承認が通らない', () => {
    const chat = planned();
    const old = plan(chat).id;
    cli.emit({ type: 'plan', requestId: 'p2', markdown: PLAN2 });
    expect(chat.answer(old, approve)).toBeTruthy();
    expect(cli.sent.filter((s) => s.type === 'answer')).toEqual([]);
    expect(plan(chat, 1).state).toBe('superseded');
    expect(plan(chat, 2).state).toBe('waiting');
  });

  it('書いた版の中身は、次の版が届いても変わらない', () => {
    const chat = planned();
    const store = new ConversationStore(root);
    const before = store.readPlanHtml(chat.info.id, 1);
    chat.answer(plan(chat).id, revise('直して'));
    cli.emit({ type: 'plan', requestId: 'p2', markdown: PLAN2 });
    expect(store.readPlanHtml(chat.info.id, 1)).toBe(before);
    expect(before).toContain('測る');
    expect(store.readPlanHtml(chat.info.id, 2)).toContain('1万枚で測る');
  });

  it('CLIの要求がもう無ければ、次の発言として返事を送る', () => {
    const chat = planned();
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    expect(chat.status).toBe('waiting');
    chat.answer(plan(chat).id, { ...approve, comment: '急がなくてよい' });
    const last = cli.sent.at(-1);
    expect(last).toMatchObject({ type: 'send', mode: 'default' });
    expect(last?.type === 'send' && last.text).toMatch(/第1版を承認する[\s\S]*急がなくてよい/);
    expect(cli.starts[1]?.resume).toBe('session-1');
  });
});

describe('会話の状態の記録', () => {
  const saved = (chat: Conversation) => new ConversationStore(root).readMeta(chat.info.id);
  const permission = { type: 'permission', title: 'Bash: npm test', detail: '' } as const;
  /** 会話を閉じずに、記録だけから開き直す。 */
  const reopen = (chat: Conversation) => Conversation.load(chat.info.id, options());

  it('作業中・返事待ち・終わり・失敗が、変わるたびに残る', () => {
    const chat = begin();
    expect(saved(chat)?.status).toBe('idle');
    chat.send('作業', 'default');
    expect(saved(chat)?.status).toBe('running');
    cli.emit({ ...permission, requestId: 'r1' });
    expect(saved(chat)?.status).toBe('waiting');
    cli.emit({ type: 'withdrawn', requestId: 'r1' });
    expect(saved(chat)?.status).toBe('running');
    cli.emit({ type: 'end', interrupted: false });
    expect(saved(chat)?.status).toBe('idle');
    chat.send('作業', 'default');
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    expect(saved(chat)?.status).toBe('failed');
  });

  it('待っている要求の種類と題と待ち始めた時刻が残り、答えると消える', () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-30T01:00:00Z') });
    const chat = begin();
    chat.send('作業', 'default');
    cli.emit({ ...permission, requestId: 'r1' });
    vi.setSystemTime(Date.parse('2026-12-30T01:05:00Z'));
    const options = [{ label: '甲' }];
    const questions = [{ id: '0', text: `どちらか ${FAKE_KEY}`, options, multiple: false }];
    cli.emit({ type: 'question', requestId: 'r2', questions });
    expect(saved(chat)?.waiting).toMatchObject([
      { kind: 'permission', title: 'Bash: npm test', since: '2026-12-30T01:00:00.000Z' },
      { kind: 'question', since: '2026-12-30T01:05:00.000Z' },
    ]);
    expect(saved(chat)?.waiting[1]?.title).toMatch(/^どちらか /);
    expect(JSON.stringify(saved(chat))).not.toContain(FAKE_KEY);

    const [first] = itemsOf(chat.allItems, 'permission');
    chat.answer(first?.id ?? '', { kind: 'permission', allow: true });
    expect(saved(chat)?.waiting.map((w) => w.kind)).toEqual(['question']);
    vi.useRealTimers();
  });

  it('最後に動いた時刻は、発言と応答で進み、開き直しただけでは変わらない', () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-30T01:00:00Z') });
    const chat = begin();
    vi.setSystemTime(Date.parse('2026-12-30T01:01:00Z'));
    chat.send('作業', 'default');
    expect(saved(chat)?.lastActiveAt).toBe('2026-12-30T01:01:00.000Z');
    // 本文が届き続けるだけでは項目を書かないが、動いていることは残す
    vi.setSystemTime(Date.parse('2026-12-30T01:03:00Z'));
    cli.emit({ type: 'text', id: 'm', text: '調べ', part: 'delta' });
    expect(saved(chat)?.lastActiveAt).toBe('2026-12-30T01:03:00.000Z');
    cli.emit({ type: 'end', interrupted: false });
    chat.dispose();
    vi.setSystemTime(Date.parse('2026-12-30T05:00:00Z'));
    reopen(chat);
    expect(saved(chat)?.lastActiveAt).toBe('2026-12-30T01:03:00.000Z');
    vi.useRealTimers();
  });

  it.each([
    ['失敗したまま', () => cli.emit({ type: 'failure', message: '落ちた', fatal: true })],
    ['作業の途中で', () => undefined],
  ])('%s閉じた会話は、開き直しても止まったと分かり、次の発言で動く', (_name, stop) => {
    const chat = begin();
    chat.send('作業', 'default');
    stop();
    chat.dispose();
    const opened = reopen(chat);
    expect(opened?.status).toBe('failed');
    expect(opened?.send('続けて', 'default')).toBeUndefined();
    expect(saved(chat)?.status).toBe('running');
  });
});

describe('動いている道具の記録', () => {
  const tool = (id: string, title: string, status: 'running' | 'done') =>
    ({ type: 'tool', id, title, status }) as const;
  const saved = (chat: Conversation) =>
    new ConversationStore(root).readMeta(chat.info.id)?.runningTool;

  it('動いている間だけ、いちばん新しい道具の名前が残る', () => {
    const chat = begin();
    chat.send('頼む', 'default');
    expect(saved(chat)).toBeUndefined();
    cli.emit(tool('a', 'npm test', 'running'), tool('b', 'npm run lint', 'running'));
    expect(saved(chat)).toBe('npm run lint');
    cli.emit(tool('b', 'npm run lint', 'done'));
    expect(saved(chat)).toBe('npm test');
    cli.emit(tool('a', 'npm test', 'done'));
    expect(saved(chat)).toBeUndefined();
  });

  it('道具の終わりが届かないまま応答が終わっても、残さない', () => {
    const chat = begin();
    chat.send('頼む', 'default');
    cli.emit(tool('a', 'npm test', 'running'), { type: 'end', interrupted: false });
    expect(saved(chat)).toBeUndefined();
  });

  it('認証情報は、長さで切る前に伏せる', () => {
    const chat = begin();
    chat.send('頼む', 'default');
    // 切る位置（100文字）が、認証情報の途中に来る
    cli.emit(tool('a', `${'x'.repeat(85)} ${FAKE_KEY}`, 'running'));
    expect(saved(chat)).not.toContain(FAKE_KEY.slice(0, 10));
  });
});

describe('会話の寿命', () => {
  const saved = (chat: Conversation) => new ConversationStore(root).readMeta(chat.info.id);
  function finished(): Conversation {
    const chat = begin();
    chat.send('作業', 'default');
    cli.emit({ type: 'end', interrupted: false });
    return chat;
  }
  function pass(ms: number, ...chats: Conversation[]): void {
    vi.setSystemTime(Date.now() + ms);
    for (const chat of chats) chat.poll();
  }
  beforeEach(() => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
  });

  it('何も動いていないまま30分たつとCLIだけを止め、次の発言で続きから始める', () => {
    const chat = finished();
    pass(REST_MS - 1_000, chat);
    expect(cli.stops).toBe(0);
    pass(1_000, chat);
    expect(cli.stops).toBe(1);
    expect(chat.status).toBe('idle');
    expect(chat.send('続き', 'default')).toBeUndefined();
    expect(cli.starts.at(-1)?.resume).toBe('session-1');
    expect(cli.sent.at(-1)).toMatchObject({ text: '続き' });
  });

  it.each<[string, (chat: Conversation) => void]>([
    ['作業が続いている', (chat) => void chat.send('長い作業', 'default')],
    ['裏の作業がある', () => (cli.background = 1)],
    ['裏の作業があるか分からない', () => (cli.background = undefined)],
    [
      '計画への返事を待っている',
      (chat) => {
        chat.send('計画', 'plan');
        cli.emit(
          { type: 'plan', requestId: 'p', markdown: PLAN },
          { type: 'end', interrupted: false },
        );
      },
    ],
  ])('%sときは、30分たってもCLIを止めない', (_name, prepare) => {
    const chat = finished();
    prepare(chat);
    pass(REST_MS * 2, chat);
    expect(cli.stops).toBe(0);
  });

  it('途中の作業を閉じると、CLIを止め、待っている要求を残さず、閉じたと記録する', () => {
    const chat = begin();
    chat.send('作業', 'default');
    cli.emit({ type: 'permission', requestId: 'r', title: 'Bash', detail: '' });
    expect(chat.unfinished).toBe('作業の途中');
    chat.close();
    expect(cli.stops).toBe(1);
    expect(saved(chat)).toMatchObject({
      closed: true,
      running: false,
      status: 'idle',
      waiting: [],
    });
    expect(itemsOf(chat.allItems, 'permission')[0]?.state).toBe('expired');

    const opened = Conversation.load(chat.info.id, options('window-b'));
    expect(opened?.status).toBe('idle');
    // 見ただけでは戻らず、動かすと戻る
    expect(saved(chat)?.closed).toBe(true);
    opened?.send('続き', 'default');
    expect(saved(chat)?.closed).toBe(false);
  });

  it('応答の後に届いた許可の要求も、閉じると残らない', () => {
    const chat = finished();
    cli.emit({ type: 'permission', requestId: 'r', title: 'Bash', detail: '' });
    chat.close();
    expect(saved(chat)).toMatchObject({ closed: true, status: 'idle', waiting: [] });
  });

  it.each<[string, () => void]>([
    ['会話の番号', () => cli.starts[0]?.onSession('古い番号')],
    ['中断の時間切れ', () => vi.advanceTimersByTime(INTERRUPT_MS)],
  ])('引き取られた後の%sで、新しい持ち主の記録を変えない', (_name, late) => {
    const chat = begin();
    chat.send('作業', 'default');
    chat.interrupt();
    reopenAfterCrash(chat);
    const before = [saved(chat), new ConversationStore(root).readItems(chat.info.id)];
    late();
    expect([saved(chat), new ConversationStore(root).readItems(chat.info.id)]).toEqual(before);
    expect(chat.isRemote).toBe(true);
  });

  it('失敗した会話を閉じて開き直しても、終わった会話に見せない', () => {
    const chat = begin();
    chat.send('作業', 'default');
    cli.emit({ type: 'failure', message: '落ちた', fatal: false });
    chat.close();
    expect(saved(chat)).toMatchObject({ closed: true, status: 'failed' });
    expect(Conversation.load(chat.info.id, options('window-b'))?.status).toBe('failed');
  });

  it('別のウィンドウが動かしている会話は、理由を返して閉じない', () => {
    const chat = finished();
    const other = Conversation.load(chat.info.id, options('window-b'));
    expect(other?.close()).toMatch(/別のウィンドウ/);
    expect(saved(chat)?.closed).toBe(false);
    expect(cli.stops).toBe(0);
  });

  it.each<[string, () => void, () => void]>([
    ['途中で何か届いた', () => undefined, () => cli.emit({ type: 'withdrawn', requestId: 'x' })],
    ['長い裏の作業が終わった', () => (cli.background = 1), () => (cli.background = 0)],
  ])('%s時から数え直して30分待つ', (_name, before, after) => {
    const chat = finished();
    before();
    pass(REST_MS - 60_000, chat);
    after();
    pass(120_000, chat);
    expect(cli.stops).toBe(0);
    pass(REST_MS, chat);
    expect(cli.stops).toBe(1);
  });

  it('引き取られた後に届いた本文で、新しい持ち主の記録を上書きしない', () => {
    const chat = begin();
    chat.send('作業', 'default');
    const other = reopenAfterCrash(chat);
    vi.setSystemTime(Date.now() + 26_000);
    cli.emit({ type: 'tool', id: 't', title: '古い', status: 'running' });
    expect(chat.isRemote).toBe(true);
    expect(itemsOf(new ConversationStore(root).readItems(chat.info.id), 'tool')).toEqual([]);
    expect(saved(chat)?.status).toBe(other.status);
    expect(saved(chat)?.running).toBe(false);
  });

  it('返事が届いたかを確かめている間は、見ている画面が無くても続ける', async () => {
    const chat = begin();
    chat.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    cli.open.clear();
    chat.answer(plan(chat).id, approve);
    const opened = reopenAfterCrash(chat);
    expect(opened.isKept).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(opened.isKept).toBe(false);
  });

  it('閉じると失われる物を言う。無ければ言わない', () => {
    const chat = finished();
    expect(chat.unfinished).toBeUndefined();
    cli.background = 2;
    expect(chat.unfinished).toBe('裏の作業が2件残っている');
    cli.background = undefined;
    expect(chat.unfinished).toMatch(/確かめられない/);
  });
});

describe('2つのウィンドウ', () => {
  it('同時に答えても、CLIへ届くのは先に決めた1回だけ', () => {
    const a = begin();
    a.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    const b = Conversation.load(a.info.id, options('window-b'));
    if (b === undefined) throw new Error('会話が無い');
    expect(b.isRemote).toBe(true);
    // 計画の返事待ちに送った文は、動かしていないウィンドウからでも計画への指摘になる
    expect(b.send('Bの指摘', 'default')).toBeUndefined();
    expect(a.answer(plan(a).id, approve)).toMatch(/先に決まっていた/);
    a.poll();
    b.poll();
    const answers = cli.sent.filter((s) => s.type === 'answer');
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ answer: { approve: false, comment: 'Bの指摘' } });
    expect(plan(a).state).toBe('revised');
    expect(plan(b).state).toBe('revised');
  });

  it('動かしているウィンドウは、ほかのウィンドウの決定を見つけて届ける', () => {
    const a = begin();
    a.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    const b = Conversation.load(a.info.id, options('window-b'));
    b?.answer(plan(a).id, approve);
    expect(cli.sent.filter((s) => s.type === 'answer')).toEqual([]);
    a.poll();
    expect(cli.sent.filter((s) => s.type === 'answer')).toHaveLength(1);
  });

  it('ほかが同じ返事を送り始めていたら、重ねて送らない', () => {
    const a = begin();
    a.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    const b = Conversation.load(a.info.id, options('window-b'));
    b?.answer(plan(a).id, approve);
    new ConversationStore(root).decisions.claimSending(a.info.id, plan(a).id, 1);
    a.poll();
    expect(cli.sent.filter((s) => s.type === 'answer')).toEqual([]);
  });

  it('届いたかを確かめている間に新しい版が届いたら、前の版への承認は送らない', async () => {
    const a = begin();
    a.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    a.answer(plan(a).id, approve);
    cli.emit({ type: 'failure', message: '落ちた', fatal: false });
    expect(plan(a).delivery).toBe('unknown');
    cli.delivery = 'missing';
    const before = cli.sent.length;
    a.redeliver(plan(a).id, true);
    cli.emit({ type: 'plan', requestId: 'p2', markdown: PLAN2 });
    await settled();
    expect(plan(a, 1).delivery).toBe('none');
    expect(cli.sent).toHaveLength(before);
  });

  it('ほかのウィンドウの承認と新しい版が入れ違ったら、古い版への承認は開き直しても送らない', () => {
    const a = begin();
    a.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    const b = Conversation.load(a.info.id, options('window-b'));
    b?.answer(plan(a).id, approve);
    cli.emit({ type: 'plan', requestId: 'p2', markdown: PLAN2 });
    a.poll();
    expect(itemsOf(a.allItems, 'notice').at(-1)?.text).toMatch(/第1版への返事は.*送っていない/);
    const reopened = reopenAfterCrash(a, 'window-c');
    expect(plan(reopened, 1).state).toBe('superseded');
    expect(reopened.status).toBe('waiting');
    expect(cli.sent).toHaveLength(1);
  });

  it('画面が古いウィンドウから、前の版を承認できない', () => {
    const a = begin();
    a.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    const b = Conversation.load(a.info.id, options('window-b'));
    cli.emit({ type: 'plan', requestId: 'p2', markdown: PLAN2 });
    expect(b?.answer(plan(a, 1).id, approve)).toMatch(/新しい版/);
    expect(new ConversationStore(root).readDecision(a.info.id, plan(a, 1).id)).toBeUndefined();
  });

  it('引き取られたことに気づく前に答えても、CLIへ送るのは新しい持ち主だけ', () => {
    const a = begin();
    a.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    const { id } = plan(a);
    const b = reopenAfterCrash(a);
    b.answer(id, approve);
    a.answer(id, approve);
    expect(a.isRemote).toBe(true);
    expect(cli.sent.filter((s) => s.type === 'answer' || s.text.includes('承認'))).toHaveLength(1);
  });

  it('ほかのウィンドウに引き取られたら、自分のCLIを止める', () => {
    const a = begin();
    a.send('作業', 'default');
    const b = reopenAfterCrash(a);
    expect(b.status).toBe('failed');
    a.poll();
    expect(a.status).toBe('failed');
    expect(a.isRemote).toBe(true);
    expect(cli.stops).toBe(1);
  });
});

describe('突然落ちた後', () => {
  function planned(): Conversation {
    const chat = begin();
    chat.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    return chat;
  }
  const sends = () => cli.sent.filter((s) => s.type === 'send' && s.text.includes('［返事の番号'));

  it('承認待ちのまま開き直し、承認すると会話へ届く', () => {
    const chat = reopenAfterCrash(planned());
    expect(chat.status).toBe('waiting');
    expect(chat.answer(plan(chat).id, approve)).toBeUndefined();
    expect(sends()).toHaveLength(1);
    expect(cli.starts.at(-1)?.resume).toBe('session-1');
  });

  it('決めた直後に落ちても、開き直すと1回だけ届く', () => {
    const before = planned();
    const store = new ConversationStore(root);
    const { id } = before.info;
    store.decide(id, plan(before).id, { answer: approve, decidedAt: '' });
    const chat = reopenAfterCrash(before);
    expect(plan(chat).state).toBe('approved');
    expect(sends()).toHaveLength(1);
  });

  it.each([
    ['missing', 1, 'sending'],
    ['delivered', 0, 'sent'],
    ['unknown', 0, 'unknown'],
  ] as const)(
    '送信中に落ち、CLIの記録が %s なら、送り直しは%i回',
    async (delivery, count, shown) => {
      const before = planned();
      before.answer(plan(before).id, approve);
      cli.sent.length = 0;
      cli.delivery = delivery;
      const chat = reopenAfterCrash(before);
      await settled();
      expect(sends()).toHaveLength(count);
      expect(plan(chat)).toMatchObject({ state: 'approved', delivery: shown });
    },
  );

  it('設定の知らせだけでは、返事が届いたことにしない', () => {
    const chat = planned();
    chat.answer(plan(chat).id, approve);
    cli.emit({ type: 'profile', permission: 'default' });
    expect(plan(chat).delivery).toBe('sending');
    cli.emit({ type: 'tool', id: 't', title: 'Bash: ls', status: 'running' });
    expect(plan(chat).delivery).toBe('sent');
  });

  it('届いたか分からない返事は、利用者が選んだときだけ送り直す', async () => {
    const before = planned();
    before.answer(plan(before).id, approve);
    cli.sent.length = 0;
    const chat = reopenAfterCrash(before);
    await settled();
    chat.redeliver(plan(chat).id, true);
    await settled();
    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toMatchObject({ text: expect.stringContaining(markerOf(plan(chat).id)) });
  });

  it('古い版への返事が届いたか不明でも、新しい版が届いた後は送り直さない', async () => {
    const before = planned();
    before.answer(plan(before).id, revise('乙も'));
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    before.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p2', markdown: PLAN2 });
    cli.sent.length = 0;
    cli.delivery = 'missing';
    const chat = reopenAfterCrash(before);
    await settled();
    chat.redeliver(plan(chat, 1).id, true);
    await settled();
    expect(cli.sent).toEqual([]);
    expect(plan(chat, 1)).toMatchObject({ state: 'revised', delivery: 'none' });
    expect(chat.status).toBe('waiting');
  });

  it('確かめている途中で閉じて開き直しても、送り直すのは1回だけ', async () => {
    const before = planned();
    before.answer(plan(before).id, approve);
    cli.sent.length = 0;
    cli.delivery = 'missing';
    const closed = reopenAfterCrash(before);
    closed.dispose();
    Conversation.load(closed.info.id, options('window-b'));
    await settled();
    expect(sends()).toHaveLength(1);
  });

  it('計画を書いた後、会話へ足す前に落ちても、新しい版へ返事ができる', () => {
    const before = planned();
    const store = new ConversationStore(root);
    const { id } = before.info;
    const old = store.readPlan(id, 1);
    if (old === undefined) throw new Error('計画が無い');
    store.savePlan(id, { ...old, itemId: 'lost', requestId: 'p2', markdown: PLAN2 }, () => 'x');
    const chat = reopenAfterCrash(before);
    expect(plan(chat, 1).state).toBe('superseded');
    expect(plan(chat)).toMatchObject({ id: 'lost', version: 2, state: 'waiting' });
    expect(chat.answer('lost', approve)).toBeUndefined();
    expect(sends()).toHaveLength(1);
  });

  it('届いたかを確かめている間の発言は、確かめ終えてから送る', async () => {
    const before = planned();
    before.answer(plan(before).id, approve);
    cli.delivery = 'delivered';
    const chat = reopenAfterCrash(before);
    const sent = cli.sent.length;
    chat.send('続けて', 'default');
    expect(cli.sent).toHaveLength(sent);
    await settled();
    chat.poll();
    expect(cli.sent.slice(sent)).toMatchObject([
      { text: expect.stringMatching(/^続けて/) as string },
    ]);
  });

  it('CLIが反応した後に落ちたら、送り直さず、途中で閉じたと知らせる', async () => {
    const before = planned();
    before.answer(plan(before).id, approve);
    cli.emit({ type: 'text', id: 'm', text: '始めます', part: 'full' });
    cli.sent.length = 0;
    cli.delivery = 'missing';
    const chat = reopenAfterCrash(before);
    await settled();
    expect(cli.sent).toEqual([]);
    expect(plan(chat)).toMatchObject({ state: 'approved', delivery: 'sent' });
    expect(itemsOf(chat.allItems, 'notice').at(-1)?.text).toMatch(/作業の途中で閉じた/);
  });
});

describe('認証情報', () => {
  it('分かれて届いても、切り詰める位置をまたいでも、画面にもファイルにも残らない', () => {
    const shown: Item[] = [];
    const chat = Conversation.create(
      { cli: 'claude', cwd: '/work' },
      { ...options(), onChange: (items) => void shown.push(...items) },
    );
    chat.send(`鍵は ${FAKE_KEY}`, 'plan');
    const half = FAKE_KEY.length - 6;
    cli.emit(
      { type: 'text', id: 'm', text: `値: ${FAKE_KEY.slice(0, half)}`, part: 'delta' },
      { type: 'text', id: 'm', text: `${FAKE_KEY.slice(half)} です`, part: 'delta' },
      {
        type: 'tool',
        id: 't',
        title: 'cat',
        output: `${'あ'.repeat(19_990)}${FAKE_KEY}`,
        status: 'done',
      },
      { type: 'plan', requestId: 'p1', markdown: `${PLAN}\n\n${FAKE_KEY}` },
    );
    chat.answer(plan(chat).id, revise(`これを使う ${FAKE_KEY}`));

    const last = new Map(shown.map((item) => [item.id, item]));
    expect(JSON.stringify([...last.values()])).not.toMatch(/fake0123|abcdefghij/);
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .map((name) => join(root, name))
      .filter((path) => statSync(path).isFile());
    expect(files.length).toBeGreaterThan(5);
    const kept = files.map((path) => readFileSync(path, 'utf8')).join('\n');
    expect(kept).toContain('伏せた認証情報');
    expect(kept).not.toMatch(/fake0123|sk-ant/);
    // CLIには、利用者が書いたとおりに届く
    expect(cli.sent[0]).toMatchObject({ text: `鍵は ${FAKE_KEY}` });
  });

  it('質問の中の認証情報は伏せて残し、選んだ答えは元の文でCLIへ返す', () => {
    const chat = begin();
    chat.send('作業', 'default');
    const options = [{ label: `${FAKE_KEY} を使う`, description: FAKE_KEY }, { label: '使わない' }];
    cli.emit({
      type: 'question',
      requestId: 'q1',
      questions: [{ id: 'k', text: `${FAKE_KEY} でよいか`, options, multiple: false }],
    });
    const item = itemsOf(chat.allItems, 'question')[0];
    expect(JSON.stringify(item)).not.toContain(FAKE_KEY);
    const label = item?.questions[0]?.options[0]?.label ?? '';
    chat.answer(item?.id ?? '', { kind: 'question', answers: { k: [label] } });
    expect(cli.sent.at(-1)).toMatchObject({
      answer: { answers: { k: [`${FAKE_KEY} を使う`] } },
    });
    const dir = join(root, 'conversations', chat.info.id);
    expect(readFileSync(join(dir, 'items.jsonl'), 'utf8')).not.toContain(FAKE_KEY);
  });

  it('伏せると同じ文になる選択肢も、選んだ方がCLIへ届く', () => {
    const chat = begin();
    chat.send('作業', 'default');
    const second = FAKE_KEY.replace('0123', '9999');
    const options = [{ label: FAKE_KEY }, { label: second }];
    cli.emit({
      type: 'question',
      requestId: 'q1',
      questions: [{ id: 'k', text: 'どちら', options, multiple: false }],
    });
    const item = itemsOf(chat.allItems, 'question')[0];
    const label = item?.questions[0]?.options[1]?.label ?? '';
    chat.answer(item?.id ?? '', { kind: 'question', answers: { k: [label] } });
    expect(cli.sent.at(-1)).toMatchObject({ answer: { answers: { k: [second] } } });
  });
});

describe('モデルと権限の切替', () => {
  const sends = () =>
    cli.sent.flatMap((s) => (s.type === 'send' ? [[s.text, s.mode, s.choice]] : []));
  const end = () => cli.emit({ type: 'end', interrupted: false });

  it('選んだモデルは次の発言から効き、待ち行列の指示にも、開き直した後にも効く', () => {
    const first = { model: 'opus', effort: 'low' };
    const chat = Conversation.create({ cli: 'claude', cwd: '/work', choice: first }, options());
    chat.send('1つ目', 'default');
    chat.send('2つ目', 'edit');
    chat.choose('default', { model: 'haiku' });
    expect(sends()).toEqual([['1つ目', 'default', first]]);
    end();
    expect(sends()).toHaveLength(2);
    expect(sends()[1]?.[0]).toMatch(/^2つ目/);
    expect(sends()[1]?.slice(1)).toEqual(['edit', { model: 'haiku' }]);
    end();
    chat.choose('default', {});
    chat.dispose();
    const opened = Conversation.load(chat.info.id, options());
    opened?.send('3つ目', 'default');
    expect(sends()[2]).toEqual(['3つ目', 'default', {}]);
  });

  it.each([
    ['要求が残っていれば、答えと一緒に', true],
    ['要求が消えていれば、次の発言で', false],
  ])('計画を承認すると、計画の前に選んでいた権限で進める。%s渡す', (_name, isOpen) => {
    const chat = begin();
    chat.send('直して', 'edit');
    end();
    chat.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    // 差し戻しても、計画の前の権限は忘れない
    chat.answer(plan(chat).id, revise('枚数を書いて'));
    expect(cli.sent.at(-1)).toMatchObject({ answer: { approve: false, mode: 'plan' } });
    expect(chat.info.mode).toBe('plan');
    cli.emit({ type: 'plan', requestId: 'p2', markdown: PLAN2 });
    if (!isOpen) cli.open.clear();
    chat.answer(plan(chat).id, approve);
    expect(cli.sent.at(-1)).toMatchObject(
      isOpen
        ? { type: 'answer', answer: { approve: true, mode: 'edit' } }
        : { type: 'send', mode: 'edit' },
    );
    expect(chat.info.mode).toBe('edit');
  });

  it('待ち行列の指示は入れたときの権限で送り、その後に選んだ権限は変えない', () => {
    const chat = begin();
    chat.send('1つ目', 'edit');
    chat.send('2つ目', 'edit');
    chat.choose('default');
    end();
    expect(sends()[1]?.[1]).toBe('edit');
    expect(chat.info.mode).toBe('default');
  });

  it('権限だけを選んでも、モデルを選んだことにしない', () => {
    const chat = begin();
    chat.choose('edit');
    expect(chat.info).toMatchObject({ mode: 'edit' });
    chat.send('頼む', 'edit');
    expect(sends()).toEqual([['頼む', 'edit', undefined]]);
  });

  it('計画の前に選んだだけで送っていない権限と、計画を待つ間に選んだモデルで進める', () => {
    const chat = begin();
    chat.send('直して', 'edit');
    end();
    chat.choose('default');
    chat.choose('plan');
    chat.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    chat.choose('plan', { model: 'haiku' });
    chat.answer(plan(chat).id, approve);
    expect(cli.sent.at(-1)).toMatchObject({
      answer: { approve: true, mode: 'default', choice: { model: 'haiku' } },
    });
  });

  it('計画を作っている間に選んだ権限は、差し戻した後の承認にも効く', () => {
    const chat = begin();
    chat.send('計画して', 'plan');
    chat.choose('edit');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    chat.answer(plan(chat).id, revise('短く'));
    expect(chat.info.mode).toBe('plan');
    cli.emit({ type: 'plan', requestId: 'p2', markdown: PLAN2 });
    chat.answer(plan(chat).id, approve);
    expect(cli.sent.at(-1)).toMatchObject({ answer: { approve: true, mode: 'edit' } });
  });

  it('計画から始めた会話は、承認の後も毎回聞く', () => {
    const chat = begin();
    chat.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    chat.answer(plan(chat).id, approve);
    expect(cli.sent.at(-1)).toMatchObject({ answer: { approve: true, mode: 'default' } });
  });
});

describe('下位のエージェントと残量', () => {
  const agent = { type: 'agent', id: 't1', name: '調べ役' } as const;
  const rows = (chat: Conversation) => itemsOf(chat.allItems, 'agent');

  it('道具の行を引き継ぎ、次の応答に入ってから終わっても、同じ行を直す', () => {
    const chat = begin();
    chat.send('調べて', 'default');
    cli.emit({ type: 'tool', id: 't1', title: 'Agent', status: 'running' });
    cli.emit({ ...agent, status: 'running', task: FAKE_KEY });
    expect(itemsOf(chat.allItems, 'tool')).toEqual([]);
    expect(chat.info.runningTool).toBe('下位のエージェント: 調べ役');
    cli.emit({ type: 'end', interrupted: false });
    expect(rows(chat)).toMatchObject([{ status: 'running' }]);
    chat.send('次', 'default');
    cli.emit({ ...agent, status: 'done', result: '結果' });
    expect(rows(chat)).toMatchObject([{ status: 'done', result: '結果' }]);
    expect(JSON.stringify(rows(chat))).not.toContain(FAKE_KEY);
  });

  it('許可の要求に、認証情報を伏せたエージェントの名前を残す', () => {
    const chat = begin();
    chat.send('調べて', 'default');
    const ask = { type: 'permission', requestId: 'r', title: 'Bash', detail: 'ls' } as const;
    cli.emit({ ...ask, agent: `調べ役 ${FAKE_KEY}` });
    const [asked] = itemsOf(chat.allItems, 'permission');
    expect(asked?.agent).toContain('調べ役');
    expect(asked?.agent).not.toContain(FAKE_KEY);
  });

  it('エージェントの状態と残量が届いても、返事が届いた印にしない', () => {
    const chat = begin();
    chat.send('計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    chat.answer(plan(chat).id, approve);
    cli.emit({ ...agent, status: 'done' }, { type: 'context', used: 10 });
    expect(plan(chat).delivery).toBe('sending');
    cli.emit({ type: 'text', id: 'm', text: '始める', part: 'full' });
    expect(plan(chat).delivery).toBe('sent');
  });

  it('CLIが止まれば、動いていたエージェントも止めたと残す。不明な物はそのまま', () => {
    const chat = begin();
    chat.send('調べて', 'default');
    cli.emit({ ...agent, status: 'running' }, { ...agent, id: 't2', status: 'unknown' });
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    expect(rows(chat).map(({ status }) => status)).toEqual(['stopped', 'unknown']);
  });

  it('落ちた後に開き直すと、動いていたエージェントは止めたと出る', () => {
    const chat = begin();
    chat.send('調べて', 'default');
    cli.emit({ ...agent, status: 'running' });
    expect(rows(reopenAfterCrash(chat))).toMatchObject([{ status: 'stopped' }]);
  });

  it('残量を記録に残し、開き直しても出す', () => {
    const chat = begin();
    chat.send('調べて', 'default');
    cli.emit({ type: 'context', used: 10, max: 100 });
    expect(reopenAfterCrash(chat).info.context).toEqual({ used: 10, max: 100 });
  });
});

describe('確認を省く権限', () => {
  const PUSH = { kind: 'command', command: 'git push', isContained: false } as const;

  it('審査へは、操作のたびに今のAutoモードを渡す', () => {
    let isAuto = false;
    const conversation = Conversation.create(
      { cli: 'claude', cwd: '/work' },
      { ...options(), isAuto: () => isAuto },
    );
    conversation.send('頼む', 'trust');
    expect(cli.starts[0]?.mode).toBe('trust');
    expect(cli.starts[0]?.review?.(PUSH).how).toBe('ask');
    isAuto = true;
    expect(cli.starts[0]?.review?.(PUSH)).toMatchObject({
      how: 'allow',
      waived: expect.any(String) as string,
    });
  });

  it('Autoモードを渡さなければ、いつも聞く', () => {
    begin().send('頼む', 'trust');
    expect(cli.starts[0]?.review?.(PUSH).how).toBe('ask');
    expect(cli.starts[0]?.review?.({ ...PUSH, command: 'npm test' }, '怪しい').how).toBe('ask');
  });

  it('聞かずに通した操作を、認証情報を伏せて会話に残す', () => {
    const conversation = begin();
    conversation.send('頼む', 'trust');
    cli.starts[0]?.emit({
      ...{ type: 'waived', title: 'Bash', reason: 'リポジトリへ送る' },
      detail: `git push ${FAKE_KEY}`,
    });
    const [item] = itemsOf(conversation.allItems, 'permission');
    expect(item).toMatchObject({ state: 'allowed', isWaived: true, reason: 'リポジトリへ送る' });
    expect(item?.detail).not.toContain(FAKE_KEY);
  });

  it('事前に許した公開の行き先も、認証情報を伏せて残す', () => {
    const conversation = begin();
    conversation.send('頼む', 'trust');
    const waived = { type: 'waived', title: 'Bash', detail: 'git push', reason: '送る' } as const;
    cli.starts[0]?.emit({ ...waived, to: `github.com/me/appの${FAKE_KEY}` });
    cli.starts[0]?.emit(waived);
    const [checked, auto] = itemsOf(conversation.allItems, 'permission');
    expect(checked).toMatchObject({
      ...{ isWaived: true, waivedTo: expect.stringContaining('github.com/me/app') as string },
    });
    expect(checked?.waivedTo).not.toContain(FAKE_KEY);
    expect(auto).toMatchObject({ isWaived: true });
    expect(auto).not.toHaveProperty('waivedTo');
  });

  it('事前に許した範囲は、操作のたびに読み、公開だけに確かめる手を付ける', () => {
    let allowed: Allowed[] = [];
    const conversation = Conversation.create(
      { cli: 'claude', cwd: '/work' },
      { ...options(), allowedPublishing: () => allowed },
    );
    conversation.send('頼む', 'trust');
    const review = (command: string) => cli.starts[0]?.review?.({ ...PUSH, command });
    // ほかの操作が混ざるpushは、許した範囲があるときだけ確かめて、分けさせる
    expect(review('git status && git push')).not.toHaveProperty('confirm');
    // pushだけなら、範囲が空でも、リポジトリの設定で別のコマンドが動かないかを確かめる
    expect(review('git push')).toHaveProperty('confirm');
    allowed = [{ repository: 'github.com/me/app', allow: ['push'], mergeInto: [], pushTo: [] }];
    expect(review('git status && git push')).toHaveProperty('confirm');
    expect(review('git push')).toHaveProperty('confirm');
    expect(review('git reset --hard')).not.toHaveProperty('confirm');
    expect(review('git push --force')).not.toHaveProperty('confirm');
  });

  it('後で送る文も、選んだ権限のまま渡す', () => {
    const conversation = begin();
    conversation.send('1つ目', 'trust');
    conversation.send('2つ目', 'trust');
    expect(cli.sent).toHaveLength(1);
    cli.starts[0]?.emit({ type: 'end', interrupted: false });
    expect(cli.sent.at(-1)).toMatchObject({ mode: 'trust' });
  });
});
