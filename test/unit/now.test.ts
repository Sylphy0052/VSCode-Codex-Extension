import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { startApp } from '../../src/host/app';
import { RECONCILE_MS } from '../../src/host/hub';
import { STALL_MS } from '../../src/core/board';
import type { NowView, PlanRow, ToNow, ToPlans, ToSidebar } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FAKE_KEY, FakeProvider, temporaryDir } from './helpers';

let storage: string;
let cli: FakeProvider;
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  mock.panels.length = 0;
  mock.viewProviders.clear();
  storage = temporaryDir();
  cli = new FakeProvider();
  mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/work/here') }];
});
afterEach(() => vi.useRealTimers());

/** ウィンドウを1つ開く。返すのは、そのウィンドウを閉じる処理。 */
function start(provider = cli): () => void {
  const subscriptions: { dispose(): unknown }[] = [];
  const context = {
    extensionUri: vscode.Uri.file('/ext'),
    globalStorageUri: vscode.Uri.file(storage),
    subscriptions,
  } as unknown as vscode.ExtensionContext;
  startApp(context, new Map([['claude', provider]]));
  vi.advanceTimersByTime(0);
  const close = () => subscriptions.splice(0).forEach((s) => void s.dispose());
  onTestFinished(close);
  return close;
}
function run(command: string): void {
  const calls = vi.mocked(vscode.commands.registerCommand).mock.calls;
  calls.findLast(([name]) => name === command)?.[1]();
}
const settle = () => vi.advanceTimersByTime(RECONCILE_MS);
/** 会話を始める。時刻をずらして、待った時間の順を決める。 */
function begin(text: string, mode = 'default'): mock.FakePanel {
  vi.advanceTimersByTime(1_000);
  run('agentSessions.newChat');
  const panel = mock.panels.at(-1);
  if (panel === undefined) throw new Error('タブが無い');
  panel.receive({ type: 'ready' });
  panel.receive({ type: 'send', text, cli: 'claude', mode });
  return panel;
}
const permission = (requestId = 'r') =>
  cli.emit({ type: 'permission', requestId, title: 'Bash', detail: 'npm test' });
const planEvent = (requestId: string, markdown = '# 索引を作る\n\n1回だけ作る。') =>
  cli.emit({ type: 'plan', requestId, markdown });

const tabs = (type: string) => mock.panels.filter((p) => p.viewType === type && !p.isDisposed);
const nowTab = () => tabs('agentSessions.now').at(-1);
function openNow(): mock.FakePanel {
  settle();
  run('agentSessions.openNow');
  const tab = nowTab();
  if (tab === undefined) throw new Error('「いま」が無い');
  tab.receive({ type: 'ready' });
  return tab;
}
function view(tab = nowTab()): NowView {
  const message = (tab?.posted as ToNow[]).findLast((m) => m.type !== 'refused');
  if (message?.type !== 'now') throw new Error('「いま」の中身が届いていない');
  return message.view;
}
const card = () => view().card;
const refusals = (tab = nowTab()) =>
  (tab?.posted as ToNow[]).flatMap((m) => (m.type === 'refused' ? m.text : []));
/** 出している1件へ、返事を送る。 */
function reply(answer: object): void {
  const { key, itemId } = card()?.row ?? {};
  nowTab()?.receive({ type: 'answer', key, itemId, answer });
}
const press = (type: string, more: object = {}) =>
  nowTab()?.receive({ type, key: card()?.row.key, ...more });

describe('「いま」に出す1件', () => {
  it('待った時間のいちばん長い1件と、頼んだことと、答える材料を出す', () => {
    start();
    begin('試験を通す');
    permission();
    begin('検索を速くする', 'plan');
    planEvent('p');
    openNow();
    expect(view()).toMatchObject({ at: 1, count: 2, next: { title: '検索を速くする' } });
    expect(card()).toMatchObject({
      row: { kind: 'permission', title: '試験を通す', folder: 'here' },
      asked: '試験を通す',
      item: { kind: 'permission', detail: 'npm test', state: 'waiting' },
    });
    nowTab()?.receive({ type: 'show', key: view().next?.key });
    expect(card()).toMatchObject({ row: { kind: 'plan' }, item: { version: 1 } });
    expect(card()?.html).toContain('1回だけ作る。');
  });

  it('0件なら何も出さず、届いたら出す。別の物が届いても、読んでいる物は替えない', () => {
    start();
    openNow();
    expect(view()).toMatchObject({ count: 0, hasFolder: true, hasConversations: false });
    expect(card()).toBeUndefined();
    begin('先');
    permission();
    settle();
    expect(card()?.row.title).toBe('先');
    begin('後');
    permission();
    settle();
    expect(card()?.row.title).toBe('先');
    expect(view().count).toBe(2);
  });

  it('後にすると最後へ回り、一回りすると戻る', () => {
    start();
    for (const title of ['一', '二', '三']) {
      begin(title);
      permission();
    }
    openNow();
    const seen = [card()?.row.title];
    for (let i = 0; i < 3; i += 1) {
      press('later');
      seen.push(card()?.row.title);
    }
    expect(seen).toEqual(['一', '二', '三', '一']);
  });

  it('左の列の行を押すと、その1件が出る', () => {
    start();
    begin('先');
    permission();
    begin('後');
    permission();
    settle();
    const side = new mock.FakeView();
    mock.viewProviders.get('agentSessions.sidebar')?.resolveWebviewView(side);
    side.panel.receive({ type: 'ready' });
    const state = side.panel.posted.at(-1) as Extract<ToSidebar, { type: 'board' }>;
    side.panel.receive({ type: 'answer', key: state.board.attention[1]?.key });
    nowTab()?.receive({ type: 'ready' });
    expect(card()?.row.title).toBe('後');
  });

  it('VS Codeを開き直すと、前に出していた1件へ戻る', () => {
    start();
    begin('先');
    permission();
    begin('後');
    permission();
    settle();
    openNow();
    const key = view().next?.key;
    nowTab()?.dispose();
    const restored = new mock.FakePanel('agentSessions.now', 'いま');
    void mock.serializers.get('agentSessions.now')?.deserializeWebviewPanel(restored, { key });
    restored.receive({ type: 'ready' });
    expect(view(restored).card?.row.title).toBe('後');
  });

  it('見るだけでは、落ちたウィンドウの会話の持ち主にならない', () => {
    const close = start();
    begin('作業');
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    close();
    start();
    openNow();
    expect(card()).toMatchObject({ row: { kind: 'stopped' }, error: '落ちた' });
    const [id = ''] = readdirSync(join(storage, 'v2', 'conversations'));
    expect(readdirSync(join(storage, 'v2', 'conversations', id))).not.toContain('owner.json');
    expect(readdirSync(join(storage, 'v2', 'conversations', id)).join()).not.toMatch(/owner/);
  });

  it('材料を読めないときは、理由を出す', () => {
    start();
    begin('作業');
    permission();
    settle();
    const [id = ''] = readdirSync(join(storage, 'v2', 'conversations'));
    const path = join(storage, 'v2', 'conversations', id, 'items.jsonl');
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll('"permission"', '"text"'));
    openNow();
    expect(card()?.problem).toContain('見つからない');
  });
});

describe('「いま」からの返事', () => {
  it('許可すると、届いた後に作業の再開までを出し、次へは勝手に移らない', () => {
    start();
    begin('先');
    permission();
    const run = cli.starts.length - 1;
    begin('後');
    permission('r2');
    openNow();
    reply({ kind: 'permission', allow: true });
    expect(cli.sent.at(-1)).toMatchObject({ type: 'answer', requestId: 'r' });
    expect(card()?.reply).toMatchObject({ step: 'delivered', isNo: false });
    settle();
    expect(card()?.row.title).toBe('先');
    cli.emitFrom(run, { type: 'text', id: 't', text: '続ける', part: 'full' });
    expect(card()?.reply?.step).toBe('resumed');
    expect(view().next?.title).toBe('後');
    nowTab()?.receive({ type: 'show', key: view().next?.key });
    expect(card()?.row.title).toBe('後');
    expect(card()?.reply).toBeUndefined();
  });

  it('一覧に反映される前でも、答えた物を次の1件として出さない', () => {
    start();
    begin('先');
    permission();
    begin('後');
    permission();
    openNow();
    reply({ kind: 'permission', allow: false });
    nowTab()?.receive({ type: 'show', key: view().next?.key });
    expect(card()?.row.title).toBe('後');
    expect(view()).toMatchObject({ at: 1, count: 1 });
    expect(view().next).toBeUndefined();
  });

  it('答えたその場で作業が終わっても、届かなかったことにしない', () => {
    start();
    begin('作業');
    permission();
    const at = cli.starts.length - 1;
    openNow();
    const answer = vi.spyOn(cli.open, 'delete').mockImplementationOnce(() => {
      cli.emitFrom(at, { type: 'text', id: 't', text: '済んだ', part: 'full' });
      cli.emitFrom(at, { type: 'end', interrupted: false });
      return true;
    });
    reply({ kind: 'permission', allow: true });
    expect(answer).toHaveBeenCalled();
    expect(card()?.reply?.step).toBe('resumed');
  });

  it('許可しないと、実行しなかった返事として終わる', () => {
    start();
    begin('作業');
    permission();
    openNow();
    reply({ kind: 'permission', allow: false });
    expect(cli.sent.at(-1)).toMatchObject({ answer: { kind: 'permission', allow: false } });
    expect(card()?.reply).toMatchObject({ step: 'delivered', isNo: true });
  });

  it('質問に答える', () => {
    start();
    begin('作業');
    const options = [{ label: '本番' }, { label: '試験' }];
    const questions = [{ id: 'q', text: 'どこへ出すか', options, multiple: false }];
    cli.emit({ type: 'question', requestId: 'r', questions });
    openNow();
    reply({ kind: 'question', answers: { q: ['試験'] } });
    expect(cli.sent.at(-1)).toMatchObject({ answer: { answers: { q: ['試験'] } } });
    expect(card()?.reply?.text).toBe('試験');
  });

  it('計画を承認すると、CLIが反応してから「届いた」になる', () => {
    start();
    begin('検索を速くする', 'plan');
    planEvent('p');
    openNow();
    reply({ kind: 'plan', approve: true, comment: '急ぎで' });
    expect(cli.sent.at(-1)).toMatchObject({ answer: { approve: true } });
    expect(card()?.reply).toMatchObject({ step: 'sent', text: '急ぎで' });
    cli.emit({ type: 'tool', id: 't', title: 'Edit', status: 'running' });
    expect(card()?.reply?.step).toBe('resumed');
  });

  it('読んでいる間に新しい版が届いたら、古い版へは答えられず、新しい版へ移れる', () => {
    start();
    begin('検索を速くする', 'plan');
    planEvent('p1');
    openNow();
    const old = card()?.row;
    planEvent('p2', '# 索引を2回作る');
    settle();
    expect(card()).toMatchObject({
      row: { key: old?.key },
      gone: expect.stringContaining('新しい版'),
    });
    const count = cli.sent.length;
    reply({ kind: 'plan', approve: true, comment: '' });
    expect(cli.sent).toHaveLength(count);
    expect(refusals().at(-1)).toContain('新しい版');
    nowTab()?.receive({ type: 'show', key: card()?.newer?.key });
    expect(card()).toMatchObject({ item: { version: 2 } });
  });

  it('一覧が新しくなる前に押しても、古い版の計画は承認にならない', () => {
    start();
    begin('検索を速くする', 'plan');
    planEvent('p1');
    openNow();
    planEvent('p2', '# 索引を2回作る');
    const count = cli.sent.length;
    reply({ kind: 'plan', approve: true, comment: '' });
    expect(cli.sent).toHaveLength(count);
    expect(refusals()).toHaveLength(1);
    expect(card()?.reply).toBeUndefined();
  });

  it('ほかの画面で答えたら、そう出して、返事を受け付けない', () => {
    start();
    const chat = begin('作業');
    permission();
    openNow();
    const itemId = card()?.row.itemId;
    chat.receive({ type: 'answer', itemId, answer: { kind: 'permission', allow: true } });
    settle();
    expect(card()?.gone).toBe('ほかの画面で答えた');
    reply({ kind: 'permission', allow: false });
    expect(refusals()).toEqual(['ほかの画面で答えた']);
  });

  it('違う1件への操作と、違う要求への答えは受け付けない', () => {
    start();
    begin('作業');
    permission();
    const tab = openNow();
    const answer = { kind: 'permission', allow: true };
    const { key, itemId } = card()?.row ?? {};
    tab.receive({ type: 'answer', key: 'other', itemId, answer });
    tab.receive({ type: 'answer', key, itemId: 'other', answer });
    expect(refusals()).toHaveLength(2);
    expect(cli.sent.filter(({ type }) => type === 'answer')).toEqual([]);
  });

  it('届いたか分からない返事は、確かめてから送り直せる', async () => {
    start();
    begin('検索を速くする', 'plan');
    planEvent('p');
    openNow();
    reply({ kind: 'plan', approve: true, comment: '' });
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    expect(card()?.reply?.step).toBe('unknown');
    cli.delivery = 'missing';
    press('redeliver', { send: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(cli.sent.at(-1)).toMatchObject({ type: 'send', text: expect.stringContaining('承認') });
    cli.emit({ type: 'text', id: 't', text: '始める', part: 'full' });
    expect(card()?.reply?.step).toBe('resumed');
  });

  it('次の1件へ移った後で届いたか分からなくなったら、通知で知らせる', () => {
    start();
    begin('検索を速くする', 'plan');
    planEvent('p');
    const run = cli.starts.length - 1;
    begin('後');
    permission();
    openNow();
    reply({ kind: 'plan', approve: true, comment: '急ぎで' });
    nowTab()?.receive({ type: 'show', key: view().next?.key });
    cli.emitFrom(run, { type: 'failure', message: '落ちた', fatal: true });
    expect(mock.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringMatching(/「検索を速くする」: 届いたか確かめられない/),
      '書いた文をコピー',
    );
    expect(card()?.row.title).toBe('後');
  });
});

describe('止まった会話', () => {
  function stop(): void {
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    settle();
  }

  it('伝えることを書いて続けられ、また止まったら、もう一度選べる', () => {
    start();
    begin('作業');
    stop();
    openNow();
    expect(card()).toMatchObject({ row: { kind: 'stopped', canClose: true }, error: '落ちた' });
    press('resume', { text: `鍵は${FAKE_KEY}` });
    expect(cli.sent.at(-1)).toMatchObject({ type: 'send', text: `鍵は${FAKE_KEY}` });
    expect(card()?.reply?.step).toBe('sent');
    cli.emit({ type: 'text', id: 't', text: '続ける', part: 'full' });
    expect(card()?.reply?.step).toBe('resumed');
    settle();
    expect(view().next).toBeUndefined();
    stop();
    expect(view().next).toMatchObject({ key: card()?.row.key });
    press('show');
    expect(card()?.reply).toBeUndefined();
  });

  it('何も書かなければ「続けて」と送り、CLIがまた落ちたら止まったと出す', () => {
    start();
    begin('作業');
    stop();
    openNow();
    press('resume', { text: ' ' });
    expect(cli.sent.at(-1)).toMatchObject({ text: '続けて' });
    cli.emit({ type: 'failure', message: 'また落ちた', fatal: true });
    expect(card()?.reply?.step).toBe('stopped');
  });

  it('CLIを使えないときは、会話を開かずに理由を出す', () => {
    start();
    begin('作業');
    stop();
    openNow();
    const count = cli.sent.length;
    Object.assign(cli, { blocked: () => '見つからない' });
    press('resume', { text: '' });
    expect(refusals()).toEqual(['Claude Codeを使えない: 見つからない']);
    expect(cli.sent).toHaveLength(count);
  });

  it('会話を閉じると、要対応から外れたと出す', async () => {
    start();
    begin('作業');
    stop();
    openNow();
    press('close');
    await vi.advanceTimersByTimeAsync(RECONCILE_MS);
    expect(card()?.gone).toContain('もう止まっていない');
    expect(view().count).toBe(0);
  });

  it('応答なしの会話は、中断できる', () => {
    start();
    begin('作業');
    vi.advanceTimersByTime(STALL_MS + RECONCILE_MS);
    openNow();
    expect(card()?.row.kind).toBe('stalled');
    press('resume', { text: '' });
    expect(refusals()).toEqual(['この会話は止まっていない']);
    press('interrupt');
    expect(cli.interrupts).toBe(1);
  });
});

describe('別のウィンドウの会話', () => {
  it('「いま」で答えると、動かしているウィンドウが1回だけ届ける', () => {
    start();
    begin('作業');
    permission();
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/work/there') }];
    const other = new FakeProvider();
    start(other);
    openNow();
    expect(card()?.row.folder).toBe('here');
    reply({ kind: 'permission', allow: true });
    expect(card()?.reply?.step).toBe('sent');
    settle();
    expect(cli.sent.filter(({ type }) => type === 'answer')).toHaveLength(1);
    expect(other.sent).toEqual([]);
    expect(card()?.reply?.step).toBe('delivered');
    cli.emit({ type: 'text', id: 't', text: '続ける', part: 'full' });
    settle();
    expect(card()?.reply?.step).toBe('resumed');
  });
});

describe('過去の計画', () => {
  function rows(): PlanRow[] {
    settle();
    run('agentSessions.openPlan');
    const tab = tabs('agentSessions.plans').at(-1);
    tab?.receive({ type: 'ready' });
    const message = tab?.posted.at(-1) as ToPlans;
    if (message.type !== 'plans') throw new Error('一覧が届いていない');
    return message.rows;
  }
  /** 計画を出させて、会話のタブから答える。 */
  function decide(approve: boolean): void {
    planEvent('p');
    const [plan] = mock.panels.filter((p) => p.viewType === 'agentSessions.plan').slice(-1);
    plan?.receive({ type: 'ready' });
    const shown = plan?.posted.findLast((m) => (m as { type: string }).type === 'plan');
    const { itemId } = (shown as { plan: { itemId: string } }).plan;
    plan?.receive({ type: 'answer', itemId, answer: { kind: 'plan', approve, comment: '直す' } });
  }
  const text = () => cli.emit({ type: 'text', id: 't', text: '進める', part: 'full' });
  const states = () => rows().map(({ state, result }) => [state, result]);

  it('新しい順に、決定と、その後の結果を出す', () => {
    start();
    begin('検索を速くする', 'plan');
    decide(false);
    vi.advanceTimersByTime(1_000);
    decide(true);
    expect(rows()[0]).toMatchObject({ version: 2, conversation: '検索を速くする', folder: 'here' });
    expect(states()).toEqual([
      ['approved', 'unsent'],
      ['revised', undefined],
    ]);
    text();
    expect(states()[0]).toEqual(['approved', 'running']);
    cli.emit({ type: 'end', interrupted: false });
    expect(states()[0]).toEqual(['approved', 'done']);
  });

  it('途中で止まった計画は、続けて終わると「終わった」になり、その後の失敗では変わらない', () => {
    start();
    const chat = begin('検索を速くする', 'plan');
    const say = () =>
      chat.receive({ type: 'send', text: '続けて', cli: 'claude', mode: 'default' });
    decide(true);
    text();
    cli.emit({ type: 'end', interrupted: true });
    expect(states()).toEqual([['approved', 'stopped']]);
    say();
    cli.emit({ type: 'end', interrupted: false });
    expect(states()).toEqual([['approved', 'done']]);
    say();
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    expect(states()).toEqual([['approved', 'done']]);
  });

  it('CLIが落ちたら「止まった」になり、次の版が届いても残る', () => {
    start();
    const chat = begin('検索を速くする', 'plan');
    decide(true);
    text();
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    expect(states()).toEqual([['approved', 'stopped']]);
    chat.receive({ type: 'send', text: '作り直す', cli: 'claude', mode: 'plan' });
    vi.advanceTimersByTime(1_000);
    planEvent('p2');
    cli.emit({ type: 'end', interrupted: false });
    expect(states()).toEqual([
      ['waiting', undefined],
      ['approved', 'stopped'],
    ]);
  });

  it('止まった後に計画モードで相談しただけでは、「終わった」にしない', () => {
    start();
    const chat = begin('検索を速くする', 'plan');
    decide(true);
    text();
    cli.emit({ type: 'end', interrupted: true });
    chat.receive({ type: 'send', text: 'なぜ止まった', cli: 'claude', mode: 'plan' });
    cli.emit({ type: 'end', interrupted: false });
    expect(states()).toEqual([['approved', 'stopped']]);
  });

  it('計画の記録が1件壊れていても、ほかの計画を出し、壊れた数を知らせる', () => {
    start();
    begin('壊れる', 'plan');
    planEvent('p1');
    const [id = ''] = readdirSync(join(storage, 'v2', 'conversations'));
    writeFileSync(join(storage, 'v2', 'conversations', id, 'plans', '0001.json'), '{');
    begin('残る', 'plan');
    planEvent('p2');
    expect(rows().map(({ conversation }) => conversation)).toEqual(['残る']);
    expect(tabs('agentSessions.plans')[0]?.posted.at(-1)).toMatchObject({ unreadable: 1 });
  });

  it('計画の画面から、過去の計画の一覧を開ける', () => {
    start();
    begin('検索を速くする', 'plan');
    planEvent('p');
    tabs('agentSessions.plan')[0]?.receive({ type: 'openHistory' });
    expect(tabs('agentSessions.plans')).toHaveLength(1);
  });
});
