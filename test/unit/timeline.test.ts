import { appendFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { Conversation } from '../../src/core/conversation';
import { readOverview } from '../../src/core/overview';
import { ConversationStore } from '../../src/core/store';
import { makeTimeline, type TimelinePlace } from '../../src/core/timeline';
import { startApp } from '../../src/host/app';
import { RECONCILE_MS } from '../../src/host/hub';
import { STALL_MS, type FlowBar, type Timeline, type ToTimeline } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FakeProvider, temporaryDir } from './helpers';

const HOUR = 60 * 60_000;
const DAY = { from: Date.parse('2026-12-30T00:00:00Z'), to: Date.parse('2026-12-31T00:00:00Z') };
const NEXT = { from: DAY.to, to: DAY.to + 24 * HOUR };
/** その日の時刻。24時を超えると次の日。 */
const at = (hour: number, minute = 0): number => DAY.from + hour * HOUR + minute * 60_000;
const goTo = (hour: number, minute = 0) => void vi.setSystemTime(at(hour, minute));
const DONE = { type: 'end', interrupted: false } as const;
const ASK = { type: 'permission', requestId: 'r', title: 'push', detail: '' } as const;

let root: string;
let cli: FakeProvider;
beforeEach(() => {
  vi.useFakeTimers();
  goTo(9);
  root = temporaryDir();
  cli = new FakeProvider();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const store = () => new ConversationStore(root);
const options = (owner: string) => ({
  ...{ store: store(), provider: cli, owner },
  ...{ onChange: () => undefined, onPlan: () => undefined, onUndelivered: () => undefined },
});
function begin(text = '作業', cwd = '/work', owner = 'a'): Conversation {
  const chat = Conversation.create({ cli: 'claude', cwd }, options(owner));
  chat.send(text, 'default');
  return chat;
}
function reopen(chat: Conversation, owner: string): Conversation {
  const opened = Conversation.load(chat.info.id, options(owner));
  if (opened === undefined) throw new Error('会話が無い');
  return opened;
}
const flowOf = (chat: Conversation) => join(root, 'conversations', chat.info.id, 'flow.jsonl');
/** 動かしているウィンドウのプロセスが無くなったことにする。 */
function kill(): void {
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
  });
}
function timeline(day = DAY, change: Partial<TimelinePlace> = {}) {
  const box = store();
  return makeTimeline(box, readOverview(box), day, {
    folders: ['/work'],
    isHere: () => false,
    stateOf: ({ status }) => status,
    now: Date.now(),
    ...change,
  });
}
const rows = (...args: Parameters<typeof timeline>) =>
  timeline(...args).folders.flatMap((folder) => folder.rows);
const bars = (...args: Parameters<typeof timeline>): FlowBar[] | undefined =>
  rows(...args)[0]?.bars;

describe('線の記録', () => {
  it('作業中・返事待ち・終わりの時刻と、線が一致する', () => {
    const chat = begin();
    goTo(9, 10);
    cli.emit(ASK);
    const id = chat.allItems.findLast(({ kind }) => kind === 'permission')?.id ?? '';
    goTo(9, 40);
    chat.answer(id, { kind: 'permission', allow: true });
    goTo(10);
    cli.emit(DONE);
    goTo(12);
    expect(bars()).toEqual([
      { state: 'running', from: at(9), to: at(9, 10) },
      { state: 'waiting', from: at(9, 10), to: at(9, 40) },
      { state: 'running', from: at(9, 40), to: at(10), how: 'done' },
    ]);
  });

  it('続いている線には終わりが無く、今の状態が付く', () => {
    begin();
    goTo(11);
    expect(rows()[0]).toMatchObject({
      bars: [{ state: 'running', from: at(9) }],
      state: 'running',
    });
    expect(bars()?.[0]?.to).toBeUndefined();
  });

  it('CLIが自分から始めた応答も線になる', () => {
    begin();
    goTo(9, 5);
    cli.emit(DONE);
    goTo(10);
    cli.emit({ type: 'begin' });
    goTo(10, 5);
    cli.emit(DONE);
    expect(bars()?.map(({ from, to }) => [from, to])).toEqual([
      [at(9), at(9, 5)],
      [at(10), at(10, 5)],
    ]);
  });

  it.each([
    ['中断', 'interrupted', { type: 'end', interrupted: true }],
    ['CLIの失敗', 'failed', { type: 'failure', message: '落ちた', fatal: true }],
  ] as const)('%sは、終わった物と分ける', (_name, how, event) => {
    begin();
    goTo(9, 30);
    cli.emit(event);
    expect(bars()).toEqual([{ state: 'running', from: at(9), to: at(9, 30), how }]);
  });

  it('作業の途中でウィンドウを閉じると、閉じた時刻で終わる。開き直しても延びない', () => {
    const chat = begin();
    goTo(10);
    chat.dispose();
    const lost = { state: 'running', from: at(9), to: at(10), how: 'lost' };
    goTo(15);
    expect(bars()).toEqual([lost]);
    const again = reopen(chat, 'b');
    expect(bars()).toEqual([lost]);
    again.send('続けて', 'default');
    goTo(16);
    cli.emit(DONE);
    expect(bars()).toEqual([lost, { state: 'running', from: at(15), to: at(16), how: 'done' }]);
  });

  it('ウィンドウが落ちると、最後に生きていた時刻で終わる。ほかのウィンドウが引き取っても変わらない', () => {
    const chat = begin();
    cli.emit(ASK);
    goTo(11);
    chat.poll();
    goTo(15);
    kill();
    const waiting = { state: 'waiting', from: at(9), to: at(11), how: 'lost' };
    expect(bars()?.at(-1)).toEqual(waiting);
    reopen(chat, 'b');
    expect(bars()?.at(-1)).toEqual(waiting);
  });

  it('計画の返事待ちは、ウィンドウを閉じても続く', () => {
    const chat = begin();
    cli.emit({ type: 'plan', requestId: 'p', markdown: '# 題\n\n## 結論\n作る' }, DONE);
    goTo(10);
    chat.dispose();
    goTo(12);
    const last = () => rows()[0]?.bars.at(-1);
    expect(last()).toEqual({ state: 'waiting', from: at(9) });
    expect(rows()[0]?.state).toBe('waiting');
    reopen(chat, 'b');
    goTo(13);
    expect(last()).toEqual({ state: 'waiting', from: at(9) });
  });

  it('計画と許可の両方を待っているときに閉じても、計画の返事待ちは続く', () => {
    const chat = begin();
    cli.emit({ type: 'plan', requestId: 'p', markdown: '# 題\n\n## 結論\n作る' }, DONE, ASK);
    expect(chat.info.waiting.map(({ kind }) => kind).sort()).toEqual(['permission', 'plan']);
    goTo(10);
    chat.dispose();
    goTo(12);
    expect(bars()?.at(-1)).toEqual({ state: 'waiting', from: at(9) });
    reopen(chat, 'b');
    expect(bars()?.at(-1)).toEqual({ state: 'waiting', from: at(9) });
  });

  it('止まった会話を開くだけでは、記録が増えない', () => {
    const chat = begin();
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    chat.dispose();
    const box = store();
    const before = box.flow.bars(chat.info.id);
    const add = vi.spyOn(box.flow, 'turn');
    Conversation.load(chat.info.id, { ...options('b'), store: box });
    expect(add).toHaveBeenCalled();
    expect(box.flow.bars(chat.info.id)).toBe(before);
  });

  it('線の記録が壊れていても、途中で閉じた会話を開いて続けられる', () => {
    const chat = begin();
    chat.dispose();
    appendFileSync(flowOf(chat), '\n{"at":"いつか","state":"未知"}');
    const again = reopen(chat, 'b');
    expect(again.isRemote).toBe(false);
    expect(again.send('続けて', 'default')).toBeUndefined();
    expect(again.status).toBe('running');
  });

  it('固まっている間に引き取られたウィンドウは、新しい持ち主の線を閉じない', () => {
    const chat = begin();
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    goTo(10);
    kill();
    const other = reopen(chat, 'b');
    other.send('続けて', 'default');
    goTo(11);
    chat.dispose();
    expect(store().flow.bars(chat.info.id).at(-1)).toEqual({ state: 'running', from: at(10) });
  });

  it('線だけを書いて落ちても、次の作業と1本につながらない', () => {
    const chat = begin();
    cli.emit(DONE);
    chat.dispose();
    goTo(10);
    appendFileSync(flowOf(chat), `\n{"at":"${new Date().toISOString()}","state":"running"}`);
    goTo(15);
    reopen(chat, 'b').send('次', 'default');
    goTo(16);
    cli.emit(DONE);
    expect(bars()?.slice(1)).toEqual([
      { state: 'running', from: at(10), to: at(10), how: 'lost' },
      { state: 'running', from: at(15), to: at(16), how: 'done' },
    ]);
  });

  it('書きかけの行は捨て、形の違う行があれば読めない会話に数える', () => {
    const chat = begin();
    goTo(10);
    cli.emit(DONE);
    begin('ほかの作業');
    const path = flowOf(chat);
    appendFileSync(path, '\n{"at":"2026-12-30T1');
    expect(timeline()).toMatchObject({ unreadable: 0 });
    expect(rows()).toHaveLength(2);
    appendFileSync(path, '\n{"at":"いつか","state":"idle"}');
    expect(timeline()).toMatchObject({ unreadable: 1 });
    expect(rows().map(({ title }) => title)).toEqual(['ほかの作業']);
  });
});

describe('1日に並べる', () => {
  it('日をまたぐ仕事は両方の日に出し、続きがある端に印を付ける', () => {
    goTo(23);
    begin();
    goTo(25);
    cli.emit(DONE);
    goTo(30);
    expect(rows(DAY)).toMatchObject([{ isFromBefore: false, isToNext: true }]);
    expect(bars(DAY)).toEqual([{ state: 'running', from: at(23), to: at(24) }]);
    expect(rows(NEXT)).toMatchObject([{ isFromBefore: true, isToNext: false }]);
    expect(bars(NEXT)).toEqual([{ state: 'running', from: at(24), to: at(25), how: 'done' }]);
    expect(rows({ from: NEXT.to, to: NEXT.to + 24 * HOUR })).toEqual([]);
  });

  it('前の日から続く作業は、前の日では「次の日へ続く」になり、今の状態を出さない', () => {
    goTo(23);
    begin();
    goTo(26);
    expect(rows(DAY)[0]).toMatchObject({ isToNext: true });
    expect(rows(DAY)[0]?.state).toBeUndefined();
    expect(rows(NEXT)[0]).toMatchObject({ isFromBefore: true, isToNext: false, state: 'running' });
  });

  it('両方の日に動いても、日の境で止まっていれば、続きの印は付けない', () => {
    const chat = begin();
    cli.emit(DONE);
    goTo(33);
    chat.send('次', 'default');
    cli.emit(DONE);
    for (const day of [DAY, NEXT]) {
      expect(rows(day)).toMatchObject([{ isFromBefore: false, isToNext: false }]);
    }
  });

  it('リポジトリごとに、このウィンドウの分を先に、始めた順で並べる。閉じた会話も出す', () => {
    begin('向こう', '/another');
    goTo(10);
    begin('遅い').close();
    goTo(11);
    begin('最後');
    const { folders } = timeline();
    expect(folders.map(({ name, isHere }) => [name, isHere])).toEqual([
      ['work', true],
      ['another', false],
    ]);
    expect(folders[0]?.rows.map(({ title }) => title)).toEqual(['遅い', '最後']);
  });

  it('開いていないリポジトリの仕事は、件数だけを出す', () => {
    begin('向こう', '/closed').close();
    begin('こちら');
    expect(timeline()).toMatchObject({ hidden: 1, folders: [{ name: 'work' }] });
    expect(timeline(NEXT)).toMatchObject({ hidden: 0 });
  });

  it('始めただけで何も頼んでいない会話は、仕事に数えない', () => {
    Conversation.create({ cli: 'claude', cwd: '/work' }, options('a'));
    expect(timeline()).toMatchObject({ folders: [], hasConversations: true });
  });
});

describe('「全体」のタブ', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.panels.length = 0;
    mock.viewProviders.clear();
    mock.serializers.clear();
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/work') }];
  });
  function start(): void {
    const subscriptions: { dispose(): unknown }[] = [];
    const context = {
      extensionUri: vscode.Uri.file('/ext'),
      globalState: new mock.FakeMemento(),
      globalStorageUri: vscode.Uri.file(root),
      subscriptions,
    } as unknown as vscode.ExtensionContext;
    startApp(context, new Map([['claude', cli]]));
    vi.advanceTimersByTime(0);
    onTestFinished(() => subscriptions.forEach((s) => void s.dispose()));
  }
  /** コマンドを選んだことにする。 */
  function run(command: string): void {
    const calls = mock.commands.registerCommand.mock.calls;
    calls.findLast(([name]) => name === `agentSessions.${command}`)?.[1]();
  }
  const tab = (type: string): mock.FakePanel => {
    const found = mock.panels.findLast(({ viewType }) => viewType === `agentSessions.${type}`);
    if (found === undefined) throw new Error(`タブが無い: ${type}`);
    return found;
  };
  const show = (day = DAY) => tab('timeline').receive({ type: 'show', ...day });
  const last = () => tab('timeline').posted.at(-1) as ToTimeline | undefined;
  const shown = (): Timeline | undefined => {
    const message = last();
    return message?.type === 'timeline' ? message.timeline : undefined;
  };
  function work(text: string): string {
    run('newChat');
    const chat = tab('chat');
    chat.receive({ type: 'ready' });
    chat.receive({ type: 'send', text, cli: 'claude', mode: 'default', choice: {} });
    vi.advanceTimersByTime(RECONCILE_MS);
    const [id = ''] = readdirSync(join(root, 'v2', 'conversations'));
    return id;
  }

  it('コマンド・サイドバー・「いま」から開け、2枚は開かない', () => {
    start();
    const view = new mock.FakeView();
    mock.viewProviders.get('agentSessions.sidebar')?.resolveWebviewView(view);
    const count = () => mock.panels.filter((p) => p.viewType === 'agentSessions.timeline').length;
    run('openTimeline');
    expect(count()).toBe(1);
    run('openTimeline');
    expect(count()).toBe(1);
    expect(tab('timeline').reveal).toHaveBeenCalledOnce();
    tab('timeline').dispose();
    view.panel.receive({ type: 'openTimeline' });
    expect(count()).toBe(2);
    tab('timeline').dispose();
    run('openNow');
    tab('now').receive({ type: 'openTimeline' });
    expect(count()).toBe(3);
  });

  it('その日の仕事と要対応の件数を出し、変わると出し直す。押すとその会話が開く', () => {
    start();
    const id = work('検索を速くする');
    run('openTimeline');
    expect(tab('timeline').posted).toEqual([]);
    show();
    expect(shown()).toMatchObject({
      attention: 0,
      folders: [{ isHere: true, rows: [{ title: '検索を速くする', state: 'running' }] }],
    });
    cli.emit(ASK);
    vi.advanceTimersByTime(RECONCILE_MS);
    expect(shown()).toMatchObject({ attention: 1, folders: [{ rows: [{ state: 'waiting' }] }] });

    const count = tab('timeline').posted.length;
    vi.advanceTimersByTime(3 * RECONCILE_MS);
    expect(tab('timeline').posted).toHaveLength(count);

    tab('chat').dispose();
    const chats = mock.panels.length;
    // 出していない日の会話は、番号が届いても開かない
    show(NEXT);
    tab('timeline').receive({ type: 'open', conversationId: id });
    expect(mock.panels).toHaveLength(chats);
    show();
    tab('timeline').receive({ type: 'open', conversationId: id });
    expect(mock.panels.at(-1)?.viewType).toBe('agentSessions.chat');

    tab('timeline').receive({ type: 'openNow' });
    expect(mock.panels.at(-1)?.viewType).toBe('agentSessions.now');
  });

  it('記録が変わらなくても、長く何も届かなければ「応答なし」に変わる', () => {
    start();
    work('作業');
    run('openTimeline');
    show();
    vi.advanceTimersByTime(STALL_MS + RECONCILE_MS);
    expect(shown()?.folders[0]?.rows[0]?.state).toBe('stalled');
  });

  it('隠れている間は送らず、前に出て読み直されると、同じ中身でも送る', () => {
    start();
    work('作業');
    run('openTimeline');
    show();
    const panel = tab('timeline');
    const count = panel.posted.length;
    panel.visible = false;
    cli.emit(DONE);
    vi.advanceTimersByTime(RECONCILE_MS);
    expect(panel.posted).toHaveLength(count);
    panel.visible = true;
    show();
    show();
    expect(panel.posted).toHaveLength(count + 2);
  });

  it('1日の長さでない範囲は受け付けない', () => {
    start();
    work('作業');
    run('openTimeline');
    for (const to of [DAY.from + HOUR, DAY.from + 48 * HOUR, 'x', Number.NaN]) {
      tab('timeline').receive({ type: 'show', from: DAY.from, to });
    }
    expect(tab('timeline').posted).toEqual([]);
    // 夏時間の切り替わる日
    show({ from: DAY.from, to: DAY.from + 23 * HOUR });
    expect(shown()?.folders).toHaveLength(1);
  });

  it('会話の一覧を読めないときは理由を出し、読めるようになると戻る', () => {
    start();
    run('openTimeline');
    show();
    const list = vi.spyOn(ConversationStore.prototype, 'list').mockImplementation(() => {
      throw new Error('読めない場所');
    });
    vi.advanceTimersByTime(2 * RECONCILE_MS);
    expect(last()).toEqual({ type: 'failed', text: '読めない場所' });
    list.mockRestore();
    vi.advanceTimersByTime(2 * RECONCILE_MS);
    expect(shown()).toMatchObject({ folders: [], hasFolder: true, hasConversations: false });
  });

  it('0件のときの、新しい会話とフォルダーのボタンが動く。VS Codeを開き直すとタブが戻る', async () => {
    start();
    const panel = new mock.FakePanel('agentSessions.timeline', '全体');
    await mock.serializers.get('agentSessions.timeline')?.deserializeWebviewPanel(panel, {});
    panel.receive({ type: 'show', ...DAY });
    expect(panel.posted).toHaveLength(1);
    panel.receive({ type: 'newChat' });
    expect(mock.panels.at(-1)?.viewType).toBe('agentSessions.chat');
    panel.receive({ type: 'openFolder' });
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.action.files.openFolder',
    );
    const second = new mock.FakePanel('agentSessions.timeline', '全体');
    await mock.serializers.get('agentSessions.timeline')?.deserializeWebviewPanel(second, {});
    expect(second.isDisposed).toBe(true);
  });

  it('開こうとした会話の記録が壊れていれば、理由を知らせる', () => {
    const box = new ConversationStore(join(root, 'v2'));
    const chat = Conversation.create(
      { cli: 'claude', cwd: '/work' },
      { ...options('a'), store: box },
    );
    chat.send('作業', 'default');
    chat.close();
    start();
    run('openTimeline');
    show();
    expect(shown()?.folders[0]?.rows).toHaveLength(1);
    writeFileSync(join(root, 'v2', 'conversations', chat.info.id, 'meta.json'), '{');
    tab('timeline').receive({ type: 'open', conversationId: chat.info.id });
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('会話を開けない'),
    );
  });
});
