import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { STALL_MS } from '../../src/core/board';
import { startApp } from '../../src/host/app';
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
    globalStorageUri: vscode.Uri.file(storage),
    subscriptions,
  } as unknown as vscode.ExtensionContext;
  startApp(context, new Map([['claude', cli]]));
  vi.advanceTimersByTime(0);
  const close = () => subscriptions.splice(0).forEach((s) => void s.dispose());
  onTestFinished(close);
  return close;
}
function openSidebar(): mock.FakeView {
  const view = new mock.FakeView();
  mock.viewProviders.get('agentSessions.sidebar')?.resolveWebviewView(view);
  view.panel.receive({ type: 'ready' });
  return view;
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
  panel.receive({ type: 'send', text, cli: 'claude', mode: 'default' });
  return panel;
}
const settle = () => vi.advanceTimersByTime(RECONCILE_MS);
const status = () => mock.statusBarItems.at(-1);
const ask = () =>
  cli.emit({ type: 'permission', requestId: 'r', title: 'Bash', detail: 'npm test' });

describe('ステータスバーとバッジ', () => {
  it('サイドバーを開かなくても、起動の直後から件数を出し、押すとサイドバーが開く', () => {
    start();
    expect(status()).toMatchObject({
      isShown: true,
      text: '要対応 0 · 作業中 0',
      command: 'agentSessions.sidebar.focus',
    });
    begin('作業');
    settle();
    expect(status()?.text).toBe('要対応 0 · 作業中 1');
    ask();
    settle();
    expect(status()?.text).toBe('要対応 1 · 作業中 0');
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
    expect(mock.panels).toHaveLength(count);
    view.panel.receive({ type: 'open', conversationId: row?.conversationId });
    expect(mock.panels).toHaveLength(count + 1);
    expect(mock.panels.at(-1)?.title).toBe('作業');
  });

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

  it.each([
    ['newChat', () => expect(mock.panels).toHaveLength(1)],
    ['pick', () => expect(mock.window.showInformationMessage).toHaveBeenCalledTimes(1)],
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
