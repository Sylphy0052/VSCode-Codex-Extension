import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { startApp } from '../../src/host/app';
import { RECONCILE_MS } from '../../src/host/hub';
import { REQUEST_LIMIT_MS, RequestBox } from '../../src/core/requests';
import { STALL_MS } from '../../src/shared/model';
import type { NowView, PlanRow, ToNow, ToPlans, ToSidebar } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FAKE_KEY, FakeProvider, temporaryDir } from './helpers';
import { picture } from './imageLab';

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
    globalState: new mock.FakeMemento(),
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
  panel.receive({ type: 'send', text, cli: 'claude', mode, choice: {} });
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
/** 残してある会話を、開き直したウィンドウのタブに出す。 */
function restoreChat(panel: mock.FakePanel, conversationId: string): void {
  const calls = vi.mocked(vscode.window.registerWebviewPanelSerializer).mock.calls;
  const serializer = calls.findLast(([type]) => type === 'agentSessions.chat')?.[1];
  const target = panel as unknown as vscode.WebviewPanel;
  void serializer?.deserializeWebviewPanel(target, { conversationId });
  panel.receive({ type: 'ready' });
}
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

describe('要求の直前に、AIが書いた説明', () => {
  const ask = () =>
    cli.emit({
      ...{ type: 'question', requestId: 'q' },
      questions: [{ id: 'q', text: 'どこへ出すか', options: [], multiple: false }],
    });
  const say = (text: string, id = 'm') => cli.emit({ type: 'text', id, text, part: 'full' });
  const tool = (status: 'running' | 'done', id = 't') =>
    cli.emit({ type: 'tool', id, title: 'npm test', status });

  it.each([
    ['質問', ask],
    ['許可', () => permission()],
  ])('%sに、最後に書いた文を伏せ字のまま付ける', (_, request) => {
    start();
    begin('作業');
    say('先に調べる', 'm1');
    say(`3つの案を比べた ${FAKE_KEY}`, 'm2');
    request();
    openNow();
    expect(card()?.before).toContain('3つの案を比べた');
    expect(card()?.before).not.toContain(FAKE_KEY);
  });

  it('許可を求めている、まだ終わっていない道具は飛ばす', () => {
    start();
    begin('作業');
    say('試験で確かめる');
    tool('running');
    permission();
    openNow();
    expect(card()?.before).toBe('試験で確かめる');
  });

  it.each([
    { type: 'permission' as const, requestId: 'r', title: 'Bash', detail: 'ls', agent: 'Explore' },
    { type: 'question' as const, requestId: 'q', questions: [], agent: 'Explore' },
  ])('下位のエージェントの要求には、親が書いた文を付けない（$type）', (request) => {
    start();
    begin('作業');
    say('調べ物を任せる');
    cli.emit(request);
    openNow();
    expect(card()?.item).toMatchObject({ kind: request.type, agent: 'Explore' });
    expect(card()?.before).toBeUndefined();
  });

  it.each<[string, () => void]>([
    ['何も書いていない', () => undefined],
    [
      '終わった道具',
      () => {
        say('試験で確かめる');
        tool('done');
      },
    ],
    [
      'AIが作った画像',
      () => {
        say('試験で確かめる');
        cli.emit({ type: 'image', id: 'i', source: { data: picture() } });
      },
    ],
    [
      '答え終わった要求',
      () => {
        say('試験で確かめる');
        permission('first');
        openNow();
        reply({ kind: 'permission', allow: true });
      },
    ],
    [
      '利用者の発言',
      () => {
        say('前の仕事は終わった');
        cli.emit({ type: 'end', interrupted: false });
        mock.panels[0]?.receive({
          ...{ type: 'send', text: '次の仕事', cli: 'claude', mode: 'default', choice: {} },
        });
      },
    ],
    [
      '頼まれずに始まった、次の応答の道具',
      () => {
        say('前の仕事は終わった');
        cli.emit({ type: 'end', interrupted: false });
        cli.emit({ type: 'begin' });
        tool('running');
      },
    ],
    [
      '頼まれずに始まった、次の応答',
      () => {
        say('前の仕事は終わった');
        cli.emit({ type: 'end', interrupted: false });
        cli.emit({ type: 'begin' });
      },
    ],
  ])('間に挟まる物があれば出さない（%s）', (_, between) => {
    start();
    begin('作業');
    between();
    ask();
    openNow();
    nowTab()?.receive({ type: 'show', key: view().next?.key ?? card()?.row.key });
    expect(card()?.item?.kind).toBe('question');
    expect(card()?.before).toBeUndefined();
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

  it('計画の前に選んでいた権限を、承認の後の権限として出す', () => {
    start();
    const chat = begin('検索を速くする', 'edit');
    cli.emit({ type: 'end', interrupted: false });
    const more = { text: '計画して', cli: 'claude', mode: 'plan', choice: {} };
    chat.receive({ type: 'send', ...more });
    planEvent('p');
    openNow();
    expect(card()?.nextMode).toBe('edit');
    reply({ kind: 'plan', approve: true, comment: '' });
    expect(cli.sent.at(-1)).toMatchObject({ answer: { approve: true, mode: 'edit' } });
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
    expect(cli.sent.at(-1)).toMatchObject({
      type: 'send',
      text: expect.stringContaining('承認'),
      choice: {},
    });
    cli.emit({ type: 'text', id: 't', text: '始める', part: 'full' });
    expect(card()?.reply?.step).toBe('resumed');
  });

  it('届いたか分からない承認の後に新しい版が届いたら、入れ違いと出す', () => {
    start();
    const chat = begin('検索を速くする', 'plan');
    planEvent('p');
    openNow();
    reply({ kind: 'plan', approve: true, comment: '' });
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    expect(card()?.reply?.step).toBe('unknown');
    chat.receive({ type: 'send', text: '作り直す', cli: 'claude', mode: 'plan', choice: {} });
    planEvent('p2', '# 索引を2回作る');
    expect(card()?.reply).toMatchObject({
      step: 'missed',
      reason: expect.stringContaining('入れ違い'),
    });
  });

  const arrivals = () =>
    (nowTab()?.posted as ToNow[]).flatMap((m) => (m.type === 'now' ? (m.view.arrived ?? []) : []));

  it('差し戻しが届いたら、画面の書きかけを消させる', () => {
    start();
    begin('検索を速くする', 'plan');
    planEvent('p');
    openNow();
    reply({ kind: 'plan', approve: false, comment: '直す' });
    expect(arrivals()).toEqual([]);
    cli.emit({ type: 'tool', id: 't', title: 'Read', status: 'running' });
    expect(card()?.reply).toMatchObject({ step: 'delivered', isNo: true });
    expect(arrivals()).toEqual([card()?.row.key]);
  });

  it('隠れている間に返事が届いたら、前に出たときに書きかけを消させる', () => {
    start();
    begin('作業');
    permission();
    const tab = openNow();
    tab.visible = false;
    reply({ kind: 'permission', allow: false });
    settle();
    tab.visible = true;
    tab.receive({ type: 'ready' });
    expect(view().arrived).toEqual([card()?.row.key]);
    settle();
    tab.receive({ type: 'ready' });
    expect(view().arrived).toBeUndefined();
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
    expect(cli.sent.at(-1)).toMatchObject({ type: 'send', text: `鍵は${FAKE_KEY}`, choice: {} });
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

  it('何も書かなければ「続けて」と送り、何も返らずまた落ちたら、届いたとは出さない', () => {
    start();
    begin('作業');
    stop();
    openNow();
    press('resume', { text: ' ' });
    expect(cli.sent.at(-1)).toMatchObject({ text: '続けて' });
    cli.emit({ type: 'failure', message: 'また落ちた', fatal: true });
    expect(card()?.reply).toMatchObject({
      step: 'silent',
      reason: expect.stringContaining('作業が止まった'),
    });
    // 書いた文は届いていないかもしれないので、画面の書きかけを消させない
    expect(view().arrived).toBeUndefined();
    settle();
    expect(view().next).toMatchObject({ key: card()?.row.key });
  });

  it('隠れている間に、何も返らないまままた落ちたら、通知で知らせる', () => {
    start();
    begin('作業');
    stop();
    const tab = openNow();
    press('resume', { text: '残りを頼む' });
    tab.visible = false;
    cli.emit({ type: 'failure', message: 'また落ちた', fatal: true });
    expect(mock.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('CLIが何も返さないまま'),
      '書いた文をコピー',
    );
  });

  it('承認にCLIが反応する前に会話を閉じたら、届いたとは出さず、書きかけも消させない', async () => {
    start();
    const chat = begin('検索を速くする', 'plan');
    planEvent('p');
    openNow();
    reply({ kind: 'plan', approve: true, comment: '急ぎで' });
    chat.active = true;
    mock.window.showWarningMessage.mockResolvedValueOnce('止めて閉じる' as never);
    run('agentSessions.closeChat');
    await vi.advanceTimersByTimeAsync(RECONCILE_MS);
    expect(chat.isDisposed).toBe(true);
    expect(card()?.reply).toMatchObject({
      step: 'silent',
      reason: expect.stringContaining('会話を閉じた'),
    });
    expect(view().arrived).toBeUndefined();
  });

  it('続けた後、何も返る前に中断したら、再開したとは出さない', () => {
    start();
    const chat = begin('作業');
    stop();
    openNow();
    press('resume', { text: '' });
    chat.receive({ type: 'interrupt' });
    cli.emit({ type: 'end', interrupted: true });
    expect(card()?.reply).toMatchObject({
      step: 'silent',
      reason: expect.stringContaining('作業が終わった'),
    });
  });

  it('続けた後、何か返ってから落ちたら、届いた後に止まったと出す', () => {
    start();
    begin('作業');
    permission();
    openNow();
    reply({ kind: 'permission', allow: true });
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    expect(card()?.reply?.step).toBe('stopped');
  });

  it('出している物に合わない中断と、閉じる操作は受け付けない', async () => {
    start();
    begin('作業');
    permission();
    openNow();
    press('interrupt');
    press('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(refusals()).toEqual([
      'この会話は、応答なしではない',
      'この会話は、ここからは閉じられない',
    ]);
    expect(cli.interrupts).toBe(0);
    expect(cli.stops).toBe(0);
    expect(card()?.gone).toBeUndefined();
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
    expect(refusals()).toEqual(['この会話は、もう止まっていない']);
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

  /** 止まった会話を持つウィンドウと、それを「いま」に出している別のウィンドウ。 */
  function watchStopped(text = '作業'): mock.FakePanel {
    start();
    const chat = begin(text);
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    start(new FakeProvider());
    openNow();
    return chat;
  }
  const sends = (part: string) =>
    cli.sent.filter((sent) => sent.type === 'send' && sent.text.includes(part));

  it('続けるを2回押しても、CLIに届くのは1回', () => {
    watchStopped();
    press('resume', { text: '残りを頼む' });
    press('resume', { text: '残りを頼む' });
    expect(refusals()).toEqual(['もう返事を送っている']);
    settle();
    settle();
    expect(sends('残りを頼む')).toHaveLength(1);
    cli.emit({ type: 'text', id: 't', text: '続ける', part: 'full' });
    settle();
    expect(card()?.reply?.step).toBe('resumed');
    expect((nowTab()?.posted as ToNow[]).some((m) => m.type === 'now' && m.view.arrived)).toBe(
      true,
    );
  });

  it('届かなかった返事は、理由を出し、まだ止まっていればもう一度出す', () => {
    const chat = watchStopped();
    press('resume', { text: '残りを頼む' });
    // 頼んだ直後に、動かしているウィンドウで別の作業が始まる
    chat.receive({ type: 'send', text: '割り込み', cli: 'claude', mode: 'default', choice: {} });
    settle();
    expect(card()?.reply).toMatchObject({
      step: 'missed',
      reason: expect.stringContaining('作業中'),
      text: '残りを頼む',
    });
    expect(sends('残りを頼む')).toEqual([]);
    expect((nowTab()?.posted as ToNow[]).some((m) => m.type === 'now' && m.view.arrived)).toBe(
      false,
    );
    expect(mock.window.showWarningMessage).not.toHaveBeenCalled();
    cli.emit({ type: 'failure', message: 'また落ちた', fatal: true });
    settle();
    expect(view().next).toMatchObject({ key: card()?.row.key });
  });

  it('「いま」が隠れている間に届かなかった返事は、リンクにならない文で通知する', () => {
    const chat = watchStopped('[開く](command:workbench.action.quit)');
    press('resume', { text: '残りを頼む' });
    const tab = nowTab();
    if (tab !== undefined) tab.visible = false;
    chat.receive({ type: 'send', text: '割り込み', cli: 'claude', mode: 'default', choice: {} });
    settle();
    expect(mock.window.showWarningMessage).toHaveBeenCalledTimes(1);
    const [shown, copy] = mock.window.showWarningMessage.mock.calls[0] as unknown as string[];
    expect(shown).toContain('「［開く］(command:workbench.action.quit)」: 届かなかった: ');
    expect(shown).not.toMatch(/\[[^\]]*\]\(/);
    expect(copy).toBe('書いた文をコピー');
  });

  it('同じウィンドウに会話のタブがあっても、届かなかったことは「いま」だけで知らせる', () => {
    const chat = watchStopped();
    press('openChat');
    const here = tabs('agentSessions.chat').at(-1);
    here?.receive({ type: 'ready' });
    if (here !== undefined) here.visible = false;
    press('resume', { text: '残りを頼む' });
    chat.receive({ type: 'send', text: '割り込み', cli: 'claude', mode: 'default', choice: {} });
    settle();
    expect(here).not.toBe(chat);
    expect(card()?.reply?.step).toBe('missed');
    expect(mock.window.showWarningMessage).not.toHaveBeenCalled();
  });

  describe('届いたか確かめられない承認', () => {
    beforeEach(() => {
      start();
      begin('検索を速くする', 'plan');
      planEvent('p');
      start(new FakeProvider());
      openNow();
      reply({ kind: 'plan', approve: true, comment: '' });
      settle();
      cli.emit({ type: 'failure', message: '落ちた', fatal: true });
      settle();
      expect(card()?.reply?.step).toBe('unknown');
    });
    /** 動かしているウィンドウが、依頼を受け付けないまま時間が過ぎる。 */
    function ignoreRequests(): void {
      const pending = vi.spyOn(RequestBox.prototype, 'pending').mockReturnValue([]);
      vi.advanceTimersByTime(REQUEST_LIMIT_MS + RECONCILE_MS);
      pending.mockRestore();
    }

    it('送り直すを2回押しても、CLIに届くのは1回', async () => {
      cli.delivery = 'missing';
      press('redeliver', { send: true });
      press('redeliver', { send: true });
      await vi.advanceTimersByTimeAsync(RECONCILE_MS);
      press('redeliver', { send: true });
      await vi.advanceTimersByTimeAsync(RECONCILE_MS);
      expect(sends('承認')).toHaveLength(1);
    });

    it('送り直しを頼めなかったら、届かなかったとはせず、理由を出してまた選べる', async () => {
      press('redeliver', { send: true });
      ignoreRequests();
      expect(card()?.reply).toMatchObject({
        step: 'unknown',
        reason: expect.stringContaining('送り直せなかった'),
      });
      cli.delivery = 'missing';
      press('redeliver', { send: true });
      await vi.advanceTimersByTimeAsync(RECONCILE_MS);
      expect(sends('承認')).toHaveLength(1);
    });

    it('会話のタブから頼んだ送り直しができなければ、そのタブに理由を出す', () => {
      press('redeliver', { send: true });
      ignoreRequests();
      const itemId = card()?.row.itemId;
      press('openChat');
      const chat = tabs('agentSessions.chat').at(-1);
      chat?.receive({ type: 'ready' });
      chat?.receive({ type: 'redeliver', itemId, send: true });
      ignoreRequests();
      expect(chat?.posted.at(-1)).toMatchObject({
        type: 'refused',
        text: expect.stringContaining('送り直せなかった'),
      });
    });

    it('同じ会話へ頼んだ別のことができなくても、返事が届かなかったことにしない', () => {
      press('openChat');
      const chat = tabs('agentSessions.chat').at(-1);
      chat?.receive({ type: 'ready' });
      chat?.receive({ type: 'reveal' });
      ignoreRequests();
      expect(chat?.posted.at(-1)).toMatchObject({
        type: 'refused',
        text: expect.stringContaining('前に出せなかった'),
      });
      expect(card()?.reply).toMatchObject({ step: 'unknown' });
      expect(card()?.reply?.reason).toBeUndefined();
    });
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
      ['approved', 'unsure'],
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
      chat.receive({ type: 'send', text: '続けて', cli: 'claude', mode: 'default', choice: {} });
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
    chat.receive({ type: 'send', text: '作り直す', cli: 'claude', mode: 'plan', choice: {} });
    vi.advanceTimersByTime(1_000);
    planEvent('p2');
    cli.emit({ type: 'end', interrupted: false });
    expect(states()).toEqual([
      ['waiting', undefined],
      ['approved', 'stopped'],
    ]);
  });

  it.each(['なぜ止まった', '続けて'])(
    '止まった後の計画モードの発言（%s）では、「終わった」にしない',
    (said) => {
      start();
      const chat = begin('検索を速くする', 'plan');
      decide(true);
      text();
      cli.emit({ type: 'end', interrupted: true });
      chat.receive({ type: 'send', text: said, cli: 'claude', mode: 'plan', choice: {} });
      cli.emit({ type: 'end', interrupted: false });
      expect(states()).toEqual([['approved', 'stopped']]);
    },
  );

  const say = (chat: mock.FakePanel, text: string) => {
    chat.receive({ type: 'send', text, cli: 'claude', mode: 'default', choice: {} });
    cli.emit({ type: 'end', interrupted: false });
  };
  /** 承認した計画の作業が、途中で落ちた会話。 */
  function failAfterApproval(isDelivered: boolean): mock.FakePanel {
    start();
    const chat = begin('検索を速くする', 'plan');
    decide(true);
    if (isDelivered) text();
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    return chat;
  }
  const planFile = (name: string) => {
    const [id = ''] = readdirSync(join(storage, 'v2', 'conversations'));
    return join(storage, 'v2', 'conversations', id, name);
  };

  it.each(['別の頼み', '続けて'])(
    '承認が届いたか確かめられない計画は、次の作業（%s）が終わっても「終わった」にしない',
    (next) => {
      const chat = failAfterApproval(false);
      expect(states()).toEqual([['approved', 'unsure']]);
      say(chat, next);
      expect(states()).toEqual([['approved', 'unsure']]);
    },
  );

  it('届いたか確かめられない承認の後に続けて終わり、届いたことにしたら「終わった」になる', () => {
    const chat = failAfterApproval(false);
    say(chat, '続けて');
    const { itemId } = JSON.parse(readFileSync(planFile('plans/0001.json'), 'utf8')) as {
      itemId: string;
    };
    chat.receive({ type: 'redeliver', itemId, send: false });
    expect(states()).toEqual([['approved', 'done']]);
  });

  it('止まった後に別の頼みをしたら、それが動いても終わっても「止まった」のまま', () => {
    const chat = failAfterApproval(true);
    chat.receive({ type: 'send', text: '別の頼み', cli: 'claude', mode: 'default', choice: {} });
    expect(states()).toEqual([['approved', 'stopped']]);
    cli.emit({ type: 'end', interrupted: false });
    expect(states()).toEqual([['approved', 'stopped']]);
    // 直前の作業は別の頼みなので、その続きは計画の続きではない
    say(chat, '続けて');
    expect(states()).toEqual([['approved', 'stopped']]);
  });

  it.each([false, true])(
    '「いま」の「続ける」は、書いた文に関わらず計画の続きになる（別のウィンドウ: %s）',
    (isRemote) => {
      failAfterApproval(true);
      if (isRemote) start(new FakeProvider());
      openNow();
      press('resume', { text: '残りはテストから' });
      settle();
      expect(states()).toEqual([['approved', 'running']]);
      cli.emit({ type: 'end', interrupted: false });
      expect(states()).toEqual([['approved', 'done']]);
    },
  );

  it('結果を残す前の版で承認した計画は、次の作業が終わっても「終わった」にしない', () => {
    const close = start();
    begin('検索を速くする', 'plan');
    decide(true);
    text();
    close();
    const meta = JSON.parse(readFileSync(planFile('meta.json'), 'utf8')) as object;
    const old = { ...meta, running: false, status: 'idle', planWork: undefined };
    writeFileSync(planFile('meta.json'), JSON.stringify(old));
    start();
    expect(states()).toEqual([['approved', 'unknown']]);
    settle();
    const { id } = old as unknown as { id: string };
    const chat = new mock.FakePanel('agentSessions.chat', '');
    restoreChat(chat, id);
    say(chat, '続けて');
    expect(states()).toEqual([['approved', 'unknown']]);
  });

  it('作業の途中でウィンドウが閉じた計画は、開いて別の頼みをしても「止まった」のまま', () => {
    const close = start();
    begin('検索を速くする', 'plan');
    decide(true);
    text();
    close();
    const { id } = JSON.parse(readFileSync(planFile('meta.json'), 'utf8')) as { id: string };
    start();
    expect(states()).toEqual([['approved', 'stopped']]);
    const chat = new mock.FakePanel('agentSessions.chat', '');
    restoreChat(chat, id);
    say(chat, '別の頼み');
    expect(states()).toEqual([['approved', 'stopped']]);
  });

  it('承認を送る前に新しい版が届いたら、古い版には「送っていない」と出す', () => {
    start();
    begin('検索を速くする', 'plan');
    planEvent('p1');
    start(new FakeProvider());
    openNow();
    vi.advanceTimersByTime(1_000);
    reply({ kind: 'plan', approve: true, comment: '' });
    planEvent('p2', '# 索引を2回作る');
    expect(states()).toEqual([
      ['waiting', undefined],
      ['approved', 'unsent'],
    ]);
  });

  it('作業の途中で新しい版が届いたら、応答が終わっても、前の版を「終わった」にしない', () => {
    start();
    begin('検索を速くする', 'plan');
    decide(true);
    text();
    vi.advanceTimersByTime(1_000);
    planEvent('p2', '# 索引を2回作る');
    cli.emit({ type: 'end', interrupted: false });
    expect(states()).toEqual([
      ['waiting', undefined],
      ['approved', 'unknown'],
    ]);
  });

  it('前の版のウィンドウから届いた「続けて」も、計画の続きになる', () => {
    failAfterApproval(true);
    const post = Object.getOwnPropertyDescriptor(RequestBox.prototype, 'post')?.value as (
      ...args: Parameters<RequestBox['post']>
    ) => void;
    const old = vi.spyOn(RequestBox.prototype, 'post').mockImplementation(function (
      this: RequestBox,
      id,
      request,
    ) {
      const before = Object.entries(request).filter(([name]) => name !== 'isResume');
      post.call(this, id, Object.fromEntries(before) as typeof request);
    });
    start(new FakeProvider());
    openNow();
    press('resume', { text: '' });
    old.mockRestore();
    settle();
    cli.emit({ type: 'end', interrupted: false });
    expect(states()).toEqual([['approved', 'done']]);
  });

  it('結果を残せなくても会話は終わり、結果を読めない計画だけをそう出す', () => {
    start();
    const chat = begin('検索を速くする', 'plan');
    decide(true);
    text();
    mkdirSync(planFile('plans/0001.outcome'));
    cli.emit({ type: 'end', interrupted: false });
    settle();
    const { status } = JSON.parse(readFileSync(planFile('meta.json'), 'utf8')) as {
      status: string;
    };
    expect(status).toBe('idle');
    expect(JSON.stringify(chat.posted)).toContain('計画の結果を残せなかった');
    vi.advanceTimersByTime(1_000);
    chat.receive({ type: 'send', text: '次の計画', cli: 'claude', mode: 'plan', choice: {} });
    planEvent('p2');
    expect(states()).toEqual([
      ['waiting', undefined],
      ['approved', 'unreadable'],
    ]);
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
