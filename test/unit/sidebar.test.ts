import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { STALL_MS } from '../../src/shared/model';
import { startApp } from '../../src/host/app';
import { RECHECK_MS } from '../../src/host/boardWatch';
import { RECONCILE_MS } from '../../src/host/hub';
import type { Board, ToSidebar } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FakeProvider, temporaryDir } from './helpers';

let storage: string;
let cli: FakeProvider;
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  mock.panels.length = 0;
  mock.statusBarItems.length = 0;
  mock.viewProviders.clear();
  storage = temporaryDir();
  cli = new FakeProvider();
  mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/work/here') }];
});
afterEach(() => vi.useRealTimers());

/** ウィンドウを1つ開く。返すのは、そのウィンドウを閉じる処理。 */
function start(): () => void {
  const subscriptions: { dispose(): unknown }[] = [];
  const context = {
    extensionUri: vscode.Uri.file('/ext'),
    globalState: new mock.FakeMemento(),
    globalStorageUri: vscode.Uri.file(storage),
    subscriptions,
  } as unknown as vscode.ExtensionContext;
  startApp(context, new Map([['claude', cli]]));
  vi.advanceTimersByTime(0);
  const close = () => subscriptions.splice(0).forEach((s) => void s.dispose());
  onTestFinished(close);
  return close;
}
/** 左の列を開く。画面の中身は、まだ読み込んでいない。 */
function resolveSidebar(): mock.FakeView {
  const view = new mock.FakeView();
  mock.viewProviders.get('agentSessions.sidebar')?.resolveWebviewView(view);
  return view;
}
function openSidebar(): mock.FakeView {
  const view = resolveSidebar();
  view.panel.receive({ type: 'ready' });
  return view;
}
const conversations = () => join(storage, 'v2', 'conversations');
/** いちばん新しい会話の記録を、直接書き換える。 */
function rewrite(change: object): void {
  const [id = ''] = readdirSync(conversations());
  const path = join(conversations(), id, 'meta.json');
  const meta = JSON.parse(readFileSync(path, 'utf8')) as object;
  writeFileSync(path, JSON.stringify({ ...meta, ...change }));
}
const last = (view: mock.FakeView) => view.panel.posted.at(-1) as ToSidebar | undefined;
function boardOf(view: mock.FakeView): Board {
  const state = last(view);
  if (state?.type !== 'board') throw new Error('一覧が届いていない');
  return state.board;
}
/** 会話を始めて、そのタブを返す。 */
function begin(text: string): mock.FakePanel {
  const calls = vi.mocked(vscode.commands.registerCommand).mock.calls;
  calls.findLast(([name]) => name === 'agentSessions.newChat')?.[1]();
  const panel = mock.panels.at(-1);
  if (panel === undefined) throw new Error('タブが無い');
  panel.receive({ type: 'ready' });
  panel.receive({ type: 'send', text, cli: 'claude', mode: 'default', choice: {} });
  return panel;
}
const settle = () => vi.advanceTimersByTime(RECONCILE_MS);
const status = () => mock.statusBarItems.at(-1);
const ask = () =>
  cli.emit({ type: 'permission', requestId: 'r', title: 'Bash', detail: 'npm test' });

describe('ステータスバーとバッジ', () => {
  it('サイドバーを開かなくても、起動の直後から件数を出し、押すと「いま」が開く', () => {
    start();
    expect(status()).toMatchObject({
      isShown: true,
      text: '要対応 0 · 作業中 0',
      command: 'agentSessions.openNow',
    });
    begin('作業');
    settle();
    expect(status()?.text).toBe('要対応 0 · 作業中 1');
    ask();
    settle();
    expect(status()?.text).toBe('要対応 1 · 作業中 0');
    expect(status()?.accessibilityInformation?.label).toBe('Agent Sessions、要対応 1、作業中 0');
  });

  it('バッジは要対応の件数で、0件になると消える', () => {
    start();
    const view = openSidebar();
    expect(view.badge).toBeUndefined();
    begin('作業');
    ask();
    settle();
    expect(view.badge).toMatchObject({ value: 1 });
    cli.emit({ type: 'withdrawn', requestId: 'r' });
    settle();
    expect(view.badge).toBeUndefined();
  });
});

describe('サイドバー', () => {
  it('開き直した画面にも件数を付け、画面の用意ができたら一覧を送る', () => {
    start();
    begin('作業');
    ask();
    settle();
    const view = resolveSidebar();
    expect(view.badge).toMatchObject({ value: 1 });
    view.panel.posted.length = 0;
    view.panel.receive({ type: 'ready' });
    expect(boardOf(view).attention).toHaveLength(1);
  });

  it('画面が無くなった後は送らず、ウィンドウを閉じた後は何も動かない', () => {
    const close = start();
    const view = openSidebar();
    const count = view.panel.posted.length;
    view.panel.dispose();
    begin('作業');
    settle();
    expect(view.panel.posted).toHaveLength(count);
    const again = openSidebar();
    close();
    const after = again.panel.posted.length;
    vi.advanceTimersByTime(STALL_MS * 2);
    expect(again.panel.posted).toHaveLength(after);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['待ち始めた時刻が無い', { waiting: [{ itemId: 'p', kind: 'plan', title: '題' }] }],
    [
      '待っている物の種類が分からない',
      { waiting: [{ itemId: 'p', kind: 'x', title: '題', since: '2026-12-30' }] },
    ],
    ['最後に動いた時刻が日付でない', { lastActiveAt: 'x' }],
    ['状態が分からない', { status: 'toString' }],
    ['道具の名前が文でない', { runningTool: {} }],
  ])('%s記録は、読めない会話に数え、ほかの会話は出し続ける', (_name, change) => {
    start();
    const view = openSidebar();
    begin('壊れる');
    rewrite(change);
    // 動かしている間は記録が書き直されるので、別のウィンドウの会話として足す
    renameSync(conversations(), `${conversations()}-broken`);
    begin('残る');
    const [id = ''] = readdirSync(`${conversations()}-broken`);
    renameSync(join(`${conversations()}-broken`, id), join(conversations(), id));
    settle();
    expect(boardOf(view)).toMatchObject({ unreadable: 1, work: [{ title: '残る' }] });
  });

  it('一度読めた後に読めなくなり、同じ中身で読めるように戻っても、表示が戻る', () => {
    start();
    const view = openSidebar();
    settle();
    expect(boardOf(view).attention).toEqual([]);
    writeFileSync(conversations(), 'フォルダーではない');
    settle();
    expect(last(view)?.type).toBe('failed');
    rmSync(conversations());
    settle();
    expect(boardOf(view).attention).toEqual([]);
  });

  it('PCが寝ていた後は、すぐに応答なしにしない', () => {
    start();
    const view = openSidebar();
    begin('作業');
    settle();
    // 寝ている間はタイマーが動かず、時計だけが進む
    vi.setSystemTime(Date.now() + STALL_MS * 3);
    settle();
    expect(boardOf(view)).toMatchObject({ attention: [], running: 1 });
    vi.advanceTimersByTime(STALL_MS);
    expect(boardOf(view).attention).toMatchObject([{ kind: 'stalled' }]);
  });

  it('会話が変わらなくても、時間がたつと応答なしになる', () => {
    start();
    const view = openSidebar();
    begin('作業');
    settle();
    expect(boardOf(view).attention).toEqual([]);
    vi.advanceTimersByTime(STALL_MS);
    expect(boardOf(view).attention).toMatchObject([{ kind: 'stalled', title: '作業' }]);
    expect(status()?.text).toBe('要対応 1 · 作業中 0');
  });

  it('CLIが使えるようになると、開き直さなくても表示が変わる', () => {
    let reason: string | undefined = '見つからない';
    Object.assign(cli, { blocked: () => reason });
    start();
    const view = openSidebar();
    const names = () => boardOf(view).blocked.map(({ name }) => name);
    expect(names()).toContain('Claude Code');
    reason = undefined;
    vi.advanceTimersByTime(RECHECK_MS);
    settle();
    expect(names()).not.toContain('Claude Code');
  });

  it('フォルダーを足すと、すぐに一覧へ入る', () => {
    start();
    const view = openSidebar();
    expect(boardOf(view).here).toEqual(['here']);
    mock.workspace.workspaceFolders?.push({ uri: mock.Uri.file('/work/more') });
    mock.workspace.onDidChangeWorkspaceFolders.mock.calls.at(-1)?.[0]();
    expect(boardOf(view).here).toEqual(['here', 'more']);
  });

  it('一覧を読めないときは0件にせず理由を出し、読めるようになると戻る', () => {
    mkdirSync(join(storage, 'v2'), { recursive: true });
    const path = join(storage, 'v2', 'conversations');
    writeFileSync(path, 'フォルダーではない');
    start();
    const view = openSidebar();
    expect(last(view)).toMatchObject({ type: 'failed', text: expect.stringContaining('ENOTDIR') });
    expect(status()?.text).toBe('会話の一覧を読めない');
    expect(status()?.tooltip).toContain('ENOTDIR');
    rmSync(path);
    settle();
    expect(boardOf(view).attention).toEqual([]);
    expect(status()?.text).toBe('要対応 0 · 作業中 0');
  });

  it('行を押すと会話のタブを開き、一覧に無い番号は受け付けない', () => {
    start();
    const view = openSidebar();
    const panel = begin('作業');
    panel.dispose();
    settle();
    const [row] = boardOf(view).work;
    const count = mock.panels.length;
    view.panel.receive({ type: 'open', conversationId: '../../secret' });
    view.panel.receive({ type: 'open', conversationId: 1 });
    view.panel.receive({ type: 'close', conversationId: '../../secret' });
    expect(mock.panels).toHaveLength(count);
    expect(mock.window.showWarningMessage).not.toHaveBeenCalled();
    view.panel.receive({ type: 'open', conversationId: row?.conversationId });
    expect(mock.panels).toHaveLength(count + 1);
    expect(mock.panels.at(-1)?.title).toBe('作業');
  });

  it.each(['open', 'close'])(
    '一覧に出した後で記録が壊れていたら、理由を出す（%s）',
    async (type) => {
      const first = start();
      begin('作業');
      cli.emit({ type: 'failure', message: '落ちた', fatal: true });
      first();
      start();
      const view = openSidebar();
      const [row] = boardOf(view).attention;
      rewrite({ title: 1 });
      view.panel.receive({ type, conversationId: row?.conversationId });
      await vi.advanceTimersByTimeAsync(0);
      expect(mock.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringMatching(/会話を(開けない|閉じられない): .*壊れている/),
      );
    },
  );

  it('止まった会話を閉じると、要対応から消える', () => {
    start();
    const view = openSidebar();
    begin('作業');
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    settle();
    const [row] = boardOf(view).attention;
    expect(row?.kind).toBe('stopped');
    view.panel.receive({ type: 'close', conversationId: row?.conversationId });
    settle();
    expect(boardOf(view)).toMatchObject({ attention: [], work: [], older: 1 });
    expect(mock.panels[0]?.isDisposed).toBe(true);
  });

  it('ほかのリポジトリを押すと、そのウィンドウを前に出す', () => {
    start();
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/work/there') }];
    start();
    const view = openSidebar();
    settle();
    expect(boardOf(view).others.map(({ name }) => name)).toEqual(['here']);
    view.panel.receive({ type: 'focusFolder', path: '/work/here' });
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      'vscode.openFolder',
      expect.objectContaining({ fsPath: expect.stringContaining('/work/here') as string }),
      { forceNewWindow: true },
    );
  });

  const REMOTE = 'vscode-remote://ssh-remote+evil/work/here';
  const SHARE = 'file://attacker/share/here';
  const THERE = [{ uri: mock.Uri.file('/work/there') }];
  it.each([
    ['別の機械を指していれば開かない', THERE, REMOTE, 0],
    ['共有フォルダーを指していれば開かない', THERE, SHARE, 0],
    ['行き先が無ければ開かない', THERE, undefined, 0],
    ['フォルダーの無いウィンドウからも、別の機械は開かない', undefined, REMOTE, 0],
    ['フォルダーの無いウィンドウからも、共有フォルダーは開かない', undefined, SHARE, 0],
    ['フォルダーの無いウィンドウから、同じ機械なら開く', undefined, 'file:///work/here', 1],
    ['ワークスペースのファイルも開く', THERE, 'file:///work/a.code-workspace', 1],
  ])('ほかのウィンドウの行き先が%s', (_name, own, target, opened) => {
    start();
    const folder = join(storage, 'v2', 'windows');
    const [name = ''] = readdirSync(folder);
    const mark = JSON.parse(readFileSync(join(folder, name), 'utf8')) as object;
    writeFileSync(join(folder, name), JSON.stringify({ ...mark, target }));
    mock.workspace.workspaceFolders = own;
    start();
    const view = openSidebar();
    settle();
    view.panel.receive({ type: 'focusFolder', path: '/work/here' });
    expect(vscode.commands.executeCommand).toHaveBeenCalledTimes(opened);
    expect(mock.window.showInformationMessage).toHaveBeenCalledTimes(1 - opened);
  });

  it.each([
    ['newChat', () => expect(mock.panels).toHaveLength(1)],
    ['pick', () => expect(mock.window.createQuickPick).toHaveBeenCalledTimes(1)],
    [
      'openFolder',
      () =>
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
          'workbench.action.files.openFolder',
        ),
    ],
  ])('%sのボタンが、対応する操作を呼ぶ', (type, check) => {
    start();
    openSidebar().panel.receive({ type });
    check();
  });
});
