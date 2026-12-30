import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { ConversationStore } from '../../src/core/store';
import { activate } from '../../src/extension';
import { startApp } from '../../src/host/app';
import { ConversationHub } from '../../src/host/hub';
import type { ToChat, ToPlan, ToViewer } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FakeProvider, itemsOf, temporaryDir } from './helpers';

const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as {
  activationEvents: string[];
  contributes: { commands: { command: string }[] };
};
const PLAN = '## 結論\n索引を作る。\n## 進め方\n- 甲';

let storage: string;
let cli: FakeProvider;
beforeEach(() => {
  vi.clearAllMocks();
  mock.panels.length = 0;
  mock.serializers.clear();
  storage = temporaryDir();
  cli = new FakeProvider();
  mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(storage) }];
});

function context(): vscode.ExtensionContext {
  const subscriptions: { dispose(): unknown }[] = [];
  onTestFinished(() => subscriptions.forEach((s) => s.dispose()));
  return {
    extensionUri: vscode.Uri.file('/ext'),
    globalStorageUri: vscode.Uri.file(storage),
    subscriptions,
  } as unknown as vscode.ExtensionContext;
}
function start() {
  const app = context();
  startApp(app, new Map([['claude', cli]]));
  return app;
}
function run(command: string): unknown {
  const calls = vi.mocked(vscode.commands.registerCommand).mock.calls;
  return calls.findLast(([name]) => name === command)?.[1]();
}
function runWith(command: string, ...args: unknown[]): unknown {
  const calls = vi.mocked(vscode.commands.registerCommand).mock.calls;
  return calls.findLast(([name]) => name === command)?.[1](...args);
}
function openChat(): mock.FakePanel {
  run('agentSessions.newChat');
  const panel = mock.panels.at(-1);
  if (panel === undefined) throw new Error('タブが無い');
  panel.receive({ type: 'ready' });
  return panel;
}
const send = (panel: mock.FakePanel, text: string, mode = 'default') =>
  panel.receive({ type: 'send', text, cli: 'claude', mode });
/** まとめて送る分が画面へ届くのを待って、いちばん新しい項目を返す。 */
async function itemsIn(panel: mock.FakePanel) {
  await new Promise((done) => setTimeout(done, 70));
  const items = new Map(
    (panel.posted as ToChat[]).flatMap((m) => ('items' in m ? m.items : [])).map((i) => [i.id, i]),
  );
  return [...items.values()];
}
const planPanel = () => mock.panels.find((p) => p.viewType === 'agentSessions.plan');
const shownPlan = () =>
  (planPanel()?.posted as ToPlan[]).flatMap((m) => (m.type === 'plan' ? m.plan : [])).at(-1);

describe('拡張機能の起動', () => {
  it('package.jsonに載せたコマンドを全部登録し、残っていたタブを戻せる', () => {
    activate(context());
    const names = vi.mocked(vscode.commands.registerCommand).mock.calls.map(([name]) => name);
    expect(names.sort()).toEqual(manifest.contributes.commands.map((c) => c.command).sort());
    expect([...mock.serializers.keys()].map((type) => `onWebviewPanel:${type}`).sort()).toEqual(
      [...manifest.activationEvents].sort(),
    );
  });

  it('設定に書いた場所にCLIが無ければ、送らずに理由を返す', () => {
    const get = (key: string) => (key === 'claude.path' ? '/no/such/claude' : undefined);
    const settings = vi.spyOn(mock.workspace, 'getConfiguration').mockReturnValue({ get } as never);
    onTestFinished(() => settings.mockRestore());
    activate(context());
    const panel = openChat();
    panel.receive({ type: 'send', cli: 'claude', mode: 'default', text: '頼む' });
    expect((panel.posted as ToChat[]).at(-1)).toMatchObject({
      type: 'refused',
      text: expect.stringContaining('/no/such/claude'),
      draft: '頼む',
    });
  });

  it('「新しい会話」は、呼ぶたびに会話のタブを1つ開く', () => {
    start();
    openChat();
    openChat();
    expect(mock.panels.map((p) => [p.viewType, p.title])).toEqual([
      ['agentSessions.chat', '新しい会話'],
      ['agentSessions.chat', '新しい会話'],
    ]);
  });

  it('画面から読めるファイルを、画面用の出力だけにする', () => {
    start();
    openChat();
    const options = vi.mocked(vscode.window.createWebviewPanel).mock.calls[0]?.[3];
    expect(options?.localResourceRoots?.map((uri) => uri.fsPath)).toEqual(['/ext/dist/webview']);
  });

  it('画面は、印の付いた自前のスクリプト以外を動かさず、外と通信しない', () => {
    start();
    const { html } = openChat().webview;
    const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
    const nonce = /script-src 'nonce-([^']+)'(;|$)/.exec(csp)?.[1];
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/connect-src|img-src|frame-src/);
    expect(nonce).toBeTruthy();
    expect(html.match(/<script[^>]*>/g)).toEqual([
      `<script nonce="${nonce}" src="https://webview.test/ext/dist/webview/chat.js">`,
    ]);
  });
});

describe('会話の画面', () => {
  it('送ると会話が始まり、応答が画面へ届く', async () => {
    start();
    const panel = openChat();
    send(panel, '検索を速くして');
    cli.emit({ type: 'text', id: 'm', text: '調べます', part: 'full' });
    expect(cli.sent).toEqual([{ type: 'send', text: '検索を速くして', mode: 'default' }]);
    expect((await itemsIn(panel)).map((i) => i.kind)).toEqual(['user', 'text']);
    expect(panel.title).toBe('検索を速くして');
  });

  it.each([
    [
      'フォルダーが無い',
      () => (mock.workspace.workspaceFolders = undefined),
      'claude',
      /フォルダー/,
    ],
    ['つながっていない', () => undefined, 'codex', /Codexを使えない: まだつながっていない/],
  ])('%sときは、書いた文を返して始めない', (_name, prepare, id, reason) => {
    prepare();
    start();
    const panel = openChat();
    panel.receive({ type: 'send', text: 'やって', cli: id, mode: 'default' });
    const last = panel.posted.at(-1) as ToChat;
    expect(last).toMatchObject({ type: 'refused', draft: 'やって' });
    expect(last.type === 'refused' && last.text).toMatch(reason);
    expect(cli.starts).toHaveLength(0);
  });

  it('形の違う知らせは捨てる', () => {
    start();
    const panel = openChat();
    for (const bad of [
      null,
      'send',
      { type: 'send', text: 1, cli: 'claude', mode: 'default' },
      { type: 'send', text: 'x', cli: '__proto__', mode: 'default' },
      { type: 'send', text: 'x', cli: 'claude', mode: 'bypass' },
      { type: 'openPlan', version: '../1' },
    ]) {
      expect(() => panel.receive(bad)).not.toThrow();
    }
    expect(cli.starts).toHaveLength(0);
  });

  it('リンクは、Webとファイルだけを開く', () => {
    start();
    const panel = openChat();
    panel.receive({ type: 'openLink', href: 'https://example.com/a' });
    panel.receive({ type: 'openLink', href: 'src/a.ts:12' });
    panel.receive({ type: 'openLink', href: 'command:workbench.action.quit' });
    expect(mock.openExternal).toHaveBeenCalledTimes(1);
    expect(mock.window.showTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: `${storage}/src/a.ts` }),
      expect.objectContaining({
        selection: expect.objectContaining({ start: { line: 11, character: 0 } }),
      }),
    );
    expect(mock.window.showWarningMessage).toHaveBeenCalledTimes(1);
  });
});

describe('会話の寿命', () => {
  const chats = () =>
    mock.panels.filter((p) => p.viewType === 'agentSessions.chat' && !p.isDisposed);
  const metas = () => new ConversationStore(join(storage, 'v2')).list();
  /** 会話を選んで開き、その画面を返す。 */
  async function reopen(): Promise<mock.FakePanel> {
    await run('agentSessions.openChat');
    const panel = chats().at(-1);
    if (panel === undefined) throw new Error('タブが無い');
    panel.receive({ type: 'ready' });
    return panel;
  }

  it('タブを全部閉じても続き、開き直すと閉じていた間の応答が出る', async () => {
    start();
    const panel = openChat();
    send(panel, '作業');
    panel.dispose();
    expect(cli.stops).toBe(0);
    cli.emit(
      { type: 'text', id: 'm', text: '終わりました', part: 'full' },
      { type: 'permission', requestId: 'r', title: 'Bash', detail: 'npm test' },
    );
    const again = await reopen();
    const items = await itemsIn(again);
    expect(itemsOf(items, 'text')[0]?.text).toBe('終わりました');
    const [asked] = itemsOf(items, 'permission');
    again.receive({
      type: 'answer',
      itemId: asked?.id,
      answer: { kind: 'permission', allow: true },
    });
    expect(cli.sent.at(-1)).toMatchObject({ requestId: 'r', answer: { allow: true } });
    expect(cli.starts).toHaveLength(1);
  });

  it('ウィンドウを閉じると、タブの無い会話もCLIを止める', () => {
    const app = start();
    const panel = openChat();
    send(panel, '作業');
    panel.dispose();
    app.subscriptions.forEach((s) => void s.dispose());
    expect(cli.stops).toBe(1);
    expect(metas()[0]).toMatchObject({ closed: false, running: true });
  });

  it('見ただけの会話は、タブを閉じると手放す', async () => {
    const first = start();
    const panel = openChat();
    send(panel, '作業');
    cli.emit({ type: 'end', interrupted: false });
    first.subscriptions.forEach((s) => void s.dispose());

    start();
    const owner = join(storage, 'v2', 'conversations', metas()[0]?.id ?? '', 'owner.json');
    const viewed = await reopen();
    expect(existsSync(owner)).toBe(true);
    viewed.dispose();
    expect(existsSync(owner)).toBe(false);
  });

  it('「前の会話を開く」は、このフォルダーの会話だけを、動いた順に出す', async () => {
    start();
    for (const text of ['1つ目', '2つ目']) {
      send(openChat(), text);
      await new Promise((done) => setTimeout(done, 2));
    }
    cli.emitFrom(0, { type: 'end', interrupted: false });
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/other') }];
    const away = start();
    send(openChat(), 'よその会話');
    away.subscriptions.forEach((s) => void s.dispose());
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(storage) }];
    start();
    await run('agentSessions.openChat');
    const shown = vi.mocked(mock.window.showQuickPick).mock.calls.at(-1)?.[0] as {
      label: string;
      description: string;
    }[];
    expect(shown.map((item) => item.label)).toEqual(['1つ目', '2つ目']);
    // 開いていない会話の状態は、記録が作業中のままでも出さない
    expect(shown.map((item) => item.description)).toEqual(['Claude Code', 'Claude Code']);
  });

  it('「前の会話を開く」は、ここで動いている会話を、フォルダーが違っても状態と一緒に出す', async () => {
    start();
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/other') }];
    send(openChat(), 'よその会話');
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(storage) }];
    await run('agentSessions.openChat');
    expect(vi.mocked(mock.window.showQuickPick).mock.calls.at(-1)?.[0]).toMatchObject([
      { label: 'よその会話', description: 'Claude Code｜作業中' },
    ]);
  });

  it.each([
    ['選ぶと、CLIを止めて会話と計画のタブを閉じる', '止めて閉じる', 1, 0],
    ['やめると、何も止めない', undefined, 0, 2],
  ])('途中の会話を閉じるときは先に聞く。%s', async (_name, picked, stops, left) => {
    start();
    const panel = openChat();
    send(panel, '計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    panel.active = true;
    vi.mocked(mock.window.showWarningMessage).mockResolvedValueOnce(picked);
    await run('agentSessions.closeChat');
    expect(mock.window.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(cli.stops).toBe(stops);
    expect(mock.panels.filter((p) => !p.isDisposed)).toHaveLength(left);
    expect(metas()[0]?.closed).toBe(stops === 1);
  });

  it('別のウィンドウが動かしている会話は、タブを残して理由を出す', async () => {
    start();
    send(openChat(), '作業');
    cli.emit({ type: 'end', interrupted: false });
    start(); // 2つ目のウィンドウ
    const viewed = await reopen();
    viewed.active = true;
    await run('agentSessions.closeChat');
    expect(mock.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('そのウィンドウで閉じる'),
    );
    expect(viewed.isDisposed).toBe(false);
    expect(cli.stops).toBe(0);
  });

  it('1つの会話の照合が失敗しても、ほかの会話は続ける', () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const hub = new ConversationHub(
      new ConversationStore(join(storage, 'v2')),
      new Map([['claude', cli]]),
    );
    const [bad, good] = [hub.create('claude', storage), hub.create('claude', storage)];
    onTestFinished(() => hub.dispose());
    vi.spyOn(bad, 'poll').mockImplementation(() => {
      throw new Error('読めない');
    });
    const poll = vi.spyOn(good, 'poll');
    expect(() => vi.advanceTimersByTime(1_000)).toThrow('会話の照合に失敗した');
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('終わった会話は、聞かずに閉じる', async () => {
    start();
    const panel = openChat();
    send(panel, '作業');
    cli.emit({ type: 'end', interrupted: false });
    panel.active = true;
    await run('agentSessions.closeChat');
    expect(mock.window.showWarningMessage).not.toHaveBeenCalled();
    expect(cli.stops).toBe(1);
    expect(panel.isDisposed).toBe(true);
    expect(metas()[0]?.closed).toBe(true);
  });
});

describe('計画の画面', () => {
  function plan(): mock.FakePanel {
    start();
    const chat = openChat();
    send(chat, '計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    planPanel()?.receive({ type: 'ready' });
    return chat;
  }

  it('計画が届くと隣のタブで開き、そこで承認すると会話へ届く', async () => {
    const chat = plan();
    const view = shownPlan();
    expect(view).toMatchObject({ version: 1, versions: [1], state: 'waiting' });
    expect(view?.html).toContain('索引を作る。');
    planPanel()?.receive({
      type: 'answer',
      itemId: view?.itemId,
      answer: { kind: 'plan', approve: true, comment: '' },
    });
    expect(cli.sent.at(-1)).toMatchObject({ requestId: 'p1', answer: { approve: true } });
    expect(shownPlan()?.state).toBe('approved');
    expect(itemsOf(await itemsIn(chat), 'plan')[0]?.state).toBe('approved');
  });

  it('次の版が届くと、同じタブが新しい版に替わり、前の版も選べる', () => {
    plan();
    const itemId = shownPlan()?.itemId;
    const answer = { kind: 'plan', approve: false, comment: '乙も' };
    planPanel()?.receive({ type: 'answer', itemId, answer });
    cli.emit({ type: 'plan', requestId: 'p2', markdown: `${PLAN}\n- 乙` });
    expect(mock.panels.filter((p) => p.viewType === 'agentSessions.plan')).toHaveLength(1);
    expect(shownPlan()).toMatchObject({ version: 2, versions: [1, 2] });
    planPanel()?.receive({ type: 'show', version: 1 });
    expect(shownPlan()).toMatchObject({ version: 1, state: 'revised' });
  });

  it('返事の前に新しい版が届いても、読んでいる版は替わらない', () => {
    plan();
    const itemId = shownPlan()?.itemId;
    cli.emit({ type: 'plan', requestId: 'p2', markdown: `${PLAN}\n- 乙` });
    expect(shownPlan()).toMatchObject({ version: 1, versions: [1, 2], state: 'superseded' });
    const answer = { kind: 'plan', approve: true, comment: '' };
    planPanel()?.receive({ type: 'answer', itemId, answer });
    expect(cli.sent).toHaveLength(1);
    planPanel()?.receive({ type: 'show', version: 2 });
    expect(shownPlan()).toMatchObject({ version: 2, state: 'waiting' });
  });

  it('会話のタブを閉じた後に届いた計画は、勝手に開かない。開いてある計画は新しくなる', () => {
    const chat = plan();
    chat.dispose();
    const itemId = shownPlan()?.itemId;
    const answer = { kind: 'plan', approve: false, comment: '乙も' };
    planPanel()?.receive({ type: 'answer', itemId, answer });
    mock.panels.findLast((p) => p.viewType === 'agentSessions.chat')?.dispose();
    cli.emit({ type: 'plan', requestId: 'p2', markdown: `${PLAN}\n- 乙` });
    expect(shownPlan()).toMatchObject({ version: 2, state: 'waiting' });

    planPanel()?.dispose();
    const count = mock.panels.length;
    cli.emit({ type: 'plan', requestId: 'p3', markdown: `${PLAN}\n- 丙` });
    expect(mock.panels).toHaveLength(count);
  });

  it('開き直しても、承認待ちの計画と会話が戻る', async () => {
    const app = start();
    const chat = openChat();
    send(chat, '計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    planPanel()?.receive({ type: 'ready' });
    const before = shownPlan();
    app.subscriptions.forEach((s) => void s.dispose());

    mock.panels.length = 0;
    start();
    const { conversationId, version } = before ?? {};
    const restored = new mock.FakePanel('agentSessions.plan', '');
    mock.panels.push(restored);
    await mock.serializers
      .get('agentSessions.plan')
      ?.deserializeWebviewPanel(restored, { conversationId, version });
    restored.receive({ type: 'ready' });
    expect(shownPlan()).toEqual(before);
    const answer = { kind: 'plan', approve: true, comment: '' };
    restored.receive({ type: 'answer', itemId: before?.itemId, answer });
    expect(cli.sent.at(-1)).toMatchObject({
      type: 'send',
      text: expect.stringContaining('承認する'),
    });
  });

  it.each([
    [1, vscode.ViewColumn.Beside],
    [2, 1],
  ])('計画が%i列目にあるとき、会話は計画を隠さない列へ開く', async (at, expected) => {
    const chat = plan();
    chat.dispose();
    const view = planPanel();
    if (view !== undefined) view.viewColumn = at;
    vi.mocked(vscode.window.createWebviewPanel).mockClear();
    view?.receive({ type: 'openChat' });
    const call = vi.mocked(vscode.window.createWebviewPanel).mock.calls[0];
    expect(call?.[0]).toBe('agentSessions.chat');
    expect(call?.[2]).toBe(expected);
  });

  it('過去の計画を選ぶと、同じ中身が開く', async () => {
    plan();
    const before = shownPlan();
    planPanel()?.dispose();
    mock.panels.length = 0;
    await run('agentSessions.openPlan');
    planPanel()?.receive({ type: 'ready' });
    expect(shownPlan()?.html).toBe(before?.html);
  });
});

describe('HTMLの資料の画面', () => {
  let path: string;
  const viewers = () => mock.panels.filter((p) => p.viewType === 'agentSessions.viewer');
  const posted = (panel = viewers().at(-1)) => (panel?.posted ?? []) as ToViewer[];
  const file = () => posted().flatMap((m) => (m.type === 'file' ? m.file : []));
  beforeEach(() => {
    path = join(storage, 'report.html');
    writeFileSync(path, '<p>初稿</p>');
  });

  /** 会話が資料を書き、利用者がその場所を押した。 */
  async function openFromChat(mode = 'default') {
    start();
    const chat = openChat();
    send(chat, '報告を書いて', mode);
    if (mode === 'plan') cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    else {
      cli.emit({ type: 'text', id: 'm', text: 'report.html に書いた', part: 'full' });
      cli.emit({ type: 'end', interrupted: false });
    }
    chat.receive({ type: 'openLink', href: 'report.html' });
    viewers().at(-1)?.receive({ type: 'ready' });
    await vi.waitFor(() => expect(file()).toHaveLength(1));
    return chat;
  }
  const reply = (approve: boolean, comment: string) =>
    viewers()
      .at(-1)
      ?.receive({ type: 'send', conversationId: file().at(-1)?.target, approve, comment });

  it('会話から開いた資料への指摘が、その会話へ届く', async () => {
    await openFromChat();
    expect(file()[0]).toMatchObject({ path, html: '<p>初稿</p>' });
    reply(false, '短く');
    expect(cli.sent.at(-1)).toMatchObject({
      type: 'send',
      text: expect.stringMatching(/「report\.html」への指摘[^]*短く$/),
    });
    expect(posted().at(-1)).toEqual({ type: 'sent' });
  });

  it('承認すると、計画モードを終えて進める', async () => {
    await openFromChat();
    reply(true, '');
    expect(cli.sent.at(-1)).toMatchObject({
      mode: 'default',
      text: expect.stringContaining('承認する'),
    });
  });

  it('会話が計画への返事を待っている間は、資料の承認を計画への返事にしない', async () => {
    await openFromChat('plan');
    reply(true, '');
    expect(posted().at(-1)).toMatchObject({ type: 'refused' });
    expect(cli.sent).toHaveLength(1);
  });

  it('書き直すと新しい中身を送り、消えると知らせる', async () => {
    await openFromChat();
    writeFileSync(path, '<p>第2稿です</p>');
    await vi.waitFor(() => expect(file().at(-1)?.html).toContain('第2稿'), 3_000);
    rmSync(path);
    await vi.waitFor(() => expect(posted().at(-1)).toMatchObject({ type: 'failed' }), 3_000);
  });

  it('エクスプローラーから開くと、その資料を書いた会話が送り先になる', async () => {
    await openFromChat();
    const maker = file()[0]?.target;
    viewers().at(-1)?.dispose();
    mock.panels.length = 0;
    await runWith('agentSessions.openHtml', vscode.Uri.file(path));
    viewers().at(-1)?.receive({ type: 'ready' });
    await vi.waitFor(() => expect(file()).toHaveLength(1));
    expect(maker).toBeTruthy();
    expect(file()[0]?.target).toBe(maker);
  });

  it('同じ資料は1枚だけ開き、HTMLでないファイルはエディターで開く', async () => {
    const chat = await openFromChat();
    chat.receive({ type: 'openLink', href: 'report.html#risk' });
    expect(viewers()).toHaveLength(1);
    chat.receive({ type: 'openLink', href: 'a.ts:3' });
    expect(viewers()).toHaveLength(1);
    expect(vscode.window.showTextDocument).toHaveBeenCalled();
  });

  it('資料の画面だけが、資料のスクリプトを動かせる。通信はどこへも許さない', async () => {
    await openFromChat();
    const csp = /Content-Security-Policy" content="([^"]*)"/.exec(
      viewers().at(-1)?.webview.html ?? '',
    )?.[1];
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("'unsafe-inline'");
    expect(csp).not.toMatch(/connect-src|frame-src|https?:\/\/(?!webview\.test)/);
  });
});
