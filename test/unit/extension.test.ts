import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { ChangeSignal } from '../../src/core/changes';
import { Conversation } from '../../src/core/conversation';
import { OldRecords } from '../../src/core/lineage/old';
import { isGroupAlive } from '../../src/core/processGroup';
import { ConversationStore } from '../../src/core/store';
import { activate, deactivate } from '../../src/extension';
import { startApp } from '../../src/host/app';
import { ConversationHub, RECONCILE_MS } from '../../src/host/hub';
import type { PlanRow, ToChat, ToPlan, ToViewer } from '../../src/shared/model';
import { FakeMcp } from '../fakeMcp';
import * as mock from '../mocks/vscode';
import { FakeProvider, itemsOf, temporaryDir } from './helpers';

const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as {
  activationEvents: string[];
  contributes: { commands: { command: string }[]; views: Record<string, { id: string }[]> };
};
const PLAN = '## 結論\n索引を作る。\n## 進め方\n- 甲';

let storage: string;
let cli: FakeProvider;
beforeEach(() => {
  vi.clearAllMocks();
  mock.panels.length = 0;
  mock.quickPicks.length = 0;
  mock.serializers.clear();
  mock.viewProviders.clear();
  storage = temporaryDir();
  cli = new FakeProvider();
  mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(storage) }];
});

function context(): vscode.ExtensionContext {
  const subscriptions: { dispose(): unknown }[] = [];
  onTestFinished(() => subscriptions.forEach((s) => s.dispose()));
  return {
    extensionUri: vscode.Uri.file('/ext'),
    globalState: new mock.FakeMemento(),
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
  panel.receive({ type: 'send', text, cli: 'claude', mode, choice: {} });
/** まとめて送る分が画面へ届くのを待って、いちばん新しい項目を返す。 */
async function itemsIn(panel: mock.FakePanel) {
  await new Promise((done) => setTimeout(done, 70));
  const items = new Map(
    (panel.posted as ToChat[]).flatMap((m) => ('items' in m ? m.items : [])).map((i) => [i.id, i]),
  );
  return [...items.values()];
}
/** 「前の会話を開く」を押して、出た画面を返す。 */
function pick(): mock.FakeQuickPick {
  run('agentSessions.openChat');
  const picker = mock.quickPicks.at(-1);
  if (picker === undefined) throw new Error('選ぶ画面が無い');
  return picker;
}
const planPanel = () => mock.panels.find((p) => p.viewType === 'agentSessions.plan');
const shownPlan = () =>
  (planPanel()?.posted as ToPlan[]).flatMap((m) => (m.type === 'plan' ? m.plan : [])).at(-1);

describe('拡張機能の起動', () => {
  it('package.jsonに載せたコマンドと画面を全部登録し、残っていたタブを戻せる', () => {
    activate(context());
    const names = vi.mocked(vscode.commands.registerCommand).mock.calls.map(([name]) => name);
    expect(names.sort()).toEqual(manifest.contributes.commands.map((c) => c.command).sort());
    const restored = [...mock.serializers.keys()].map((type) => `onWebviewPanel:${type}`);
    // 件数を、画面を開く前から出すため、起動の後にも動き出す
    expect([...restored, 'onStartupFinished'].sort()).toEqual(
      [...manifest.activationEvents].sort(),
    );
    expect([...mock.viewProviders.keys()]).toEqual(
      Object.values(manifest.contributes.views).flatMap((views) => views.map(({ id }) => id)),
    );
    // この名前はVS Code本体が使っていて、使うとアイコンが出ない
    expect(Object.keys(manifest.contributes.views)).not.toContain('agentSessions');
  });

  it('会話に渡すツールは、旧版の保存先に残った引き継ぎの記録を読む', async () => {
    start();
    send(openChat(), '続き');
    cli.starts[0]?.onSession('child');
    mkdirSync(join(storage, 'handoff', 'sessions'), { recursive: true });
    const at = Date.UTC(2026, 11, 1, 1);
    const link = { kind: 'handoffIn', at, parent: 'parent', provider: 'claude' };
    writeFileSync(join(storage, 'handoff', 'sessions', 'child.jsonl'), JSON.stringify(link));
    const note = join(storage, 'handoff', 'parent-2026-12-01T01-00-00-000.md');
    writeFileSync(note, '色は緑に決めた');
    const said = await cli.starts[0]?.tools?.handle({
      ...{ jsonrpc: '2.0', id: 1, method: 'tools/call' },
      params: { name: 'recall_lineage', arguments: { query: '緑' } },
    });
    expect(JSON.stringify(said)).toContain('色は緑に決めた');
  });

  it('設定に書いた場所にCLIが無ければ、送らずに理由を返す', () => {
    const get = (key: string) => (key === 'claude.path' ? '/no/such/claude' : undefined);
    const settings = vi
      .spyOn(mock.workspace, 'getConfiguration')
      .mockReturnValue({ get, inspect: () => undefined } as never);
    onTestFinished(() => settings.mockRestore());
    activate(context());
    const panel = openChat();
    panel.receive({ type: 'send', cli: 'claude', mode: 'default', text: '頼む', choice: {} });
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
    expect(csp).not.toMatch(/connect-src|frame-src/);
    // 画像の中身は本体から受け取る。blob:は、画面が自分で作った物だけを指す
    expect(csp.match(/img-src[^;]*/g)).toEqual(['img-src data: blob:']);
    expect(nonce).toBeTruthy();
    expect(html.match(/<script[^>]*>/g)).toEqual([
      `<script nonce="${nonce}" src="https://webview.test/ext/dist/webview/chat.js">`,
    ]);
  });
});

describe('会話の画面', () => {
  it('待ち行列を画面へ出し、画面からの操作を会話へ渡す', async () => {
    start();
    const panel = openChat();
    send(panel, '1つ目');
    send(panel, '2つ目');
    const queue = async () => {
      await itemsIn(panel);
      const last = (panel.posted as ToChat[]).findLast((m) => m.type === 'patch');
      return last?.type === 'patch' ? last.meta.queue : undefined;
    };
    const [entry] = (await queue())?.entries ?? [];
    expect(entry).toMatchObject({ text: '2つ目' });
    panel.receive({ type: 'queue', op: { op: 'tell', id: entry?.id } });
    expect(cli.sent.at(-1)).toMatchObject({ type: 'tell' });
    expect(await queue()).toBeUndefined();
    panel.receive({ type: 'tell', text: '急ぎ', mode: 'default' });
    expect(cli.sent.at(-1)).toMatchObject({ text: expect.stringMatching(/^急ぎ/) as string });
    // もう無い指示を直した文は、手元へ戻す
    panel.receive({ type: 'queue', op: { op: 'save', id: 'none', text: '直した文' } });
    expect(panel.posted.at(-1)).toMatchObject({ type: 'refused', draft: '直した文' });
  });

  it('送ると会話が始まり、応答が画面へ届く', async () => {
    start();
    const panel = openChat();
    send(panel, '検索を速くして');
    cli.emit({ type: 'text', id: 'm', text: '調べます', part: 'full' });
    expect(cli.sent).toEqual([
      { type: 'send', text: '検索を速くして', mode: 'default', choice: {} },
    ]);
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
    panel.receive({ type: 'send', text: 'やって', cli: id, mode: 'default', choice: {} });
    const last = panel.posted.at(-1) as ToChat;
    expect(last).toMatchObject({ type: 'refused', draft: 'やって' });
    expect(last.type === 'refused' && last.text).toMatch(reason);
    expect(cli.starts).toHaveLength(0);
  });

  it('設定に書いた公開の範囲が、会話の審査まで届く', () => {
    onTestFinished(() => mock.settings.clear());
    start();
    const panel = openChat();
    send(panel, '頼む', 'trust');
    // ほかの操作が混ざるpushは、許した範囲があるときだけ確かめて、分けさせる
    const command = 'git status && git push';
    const push = { kind: 'command', command, isContained: false } as const;
    expect(cli.starts[0]?.review?.(push)).not.toHaveProperty('confirm');
    mock.settings.set('allowedPublishing', [{ repository: 'github.com/me/app', allow: ['push'] }]);
    expect(cli.starts[0]?.review?.(push)).toHaveProperty('confirm');
  });

  it('設定に書いた都度起動のMCPサーバーが、会話まで届く', () => {
    onTestFinished(() => mock.settings.clear());
    start();
    send(openChat(), '頼む');
    mock.settings.set('onDemandMcp', { mine: { command: 'x' }, broken: {} });
    send(openChat(), '頼む');
    expect(cli.starts.map(({ servers }) => servers?.names)).toEqual([undefined, ['mine']]);
  });

  it('拡張機能の終わりは、合図を聞かない本体の子がいなくなるまで待ち、2度片付けても困らない', async () => {
    const fake = new FakeMcp(temporaryDir());
    onTestFinished(() => {
      mock.settings.clear();
      for (const pid of fake.alive) process.kill(pid, 'SIGKILL');
    });
    mock.settings.set('onDemandMcp', { fake: fake.entry() });
    const app = context();
    const shutDown = startApp(app, new Map([['claude', cli]]));
    send(openChat(), '頼む');
    const call = { id: 1, method: 'tools/call', params: { name: 'spawn_child', arguments: {} } };
    await cli.starts[0]?.servers?.handle('fake', call);
    expect(fake.alive).toHaveLength(2);
    const ended = shutDown();
    // VS Codeは、約束を待たずに、すぐ後で片付ける
    for (const each of app.subscriptions) each.dispose();
    await ended;
    expect(fake.alive).toEqual([]);
  }, 20_000);

  it.runIf(process.platform !== 'win32')(
    '拡張機能の終わりは、合図を聞かないCLIがいなくなるまで待つ',
    async () => {
      onTestFinished(() => mock.settings.clear());
      const [command, log] = [join(storage, 'deaf.sh'), join(storage, 'deaf.pid')];
      writeFileSync(
        command,
        `#!/bin/sh\ntrap '' TERM\necho $$ > '${log}'\nwhile :; do sleep 0.1; done\n`,
        { mode: 0o755 },
      );
      mock.settings.set('claude.path', command);
      activate(context());
      send(openChat(), '頼む');
      await vi.waitFor(() => expect(readFileSync(log, 'utf8')).toMatch(/\d+\n/), 5_000);
      const pid = Number(readFileSync(log, 'utf8'));
      onTestFinished(() => {
        if (isGroupAlive(pid)) process.kill(-pid, 'SIGKILL');
      });
      await deactivate();
      expect(isGroupAlive(pid)).toBe(false);
    },
    20_000,
  );

  it('自動の引き継ぎは初めから会話まで届き、設定で切ると届かない', () => {
    onTestFinished(() => mock.settings.clear());
    start();
    send(openChat(), '頼む');
    mock.settings.set('autoHandoff', false);
    send(openChat(), '頼む');
    expect(cli.starts.map(({ willHandOff }) => willHandOff)).toEqual([true, undefined]);
  });

  it('形の違う知らせは捨てる', () => {
    start();
    const panel = openChat();
    for (const bad of [
      null,
      'send',
      { type: 'send', text: 1, cli: 'claude', mode: 'default', choice: {} },
      { type: 'send', text: 'x', cli: '__proto__', mode: 'default', choice: {} },
      { type: 'send', text: 'x', cli: 'claude', mode: 'bypass', choice: {} },
      { type: 'send', text: 'x', cli: 'claude', mode: 'default' },
      { type: 'send', text: 'x', cli: 'claude', mode: 'default', choice: { model: 1 } },
      { type: 'choose', cli: 'claude', mode: 'default', choice: { effort: '' } },
      { type: 'choose', cli: 'claude', mode: 'bypass', choice: {} },
      { type: 'openPlan', version: '../1' },
      { type: 'drafting', isDrafting: 'yes' },
    ]) {
      expect(() => panel.receive(bad)).not.toThrow();
    }
    expect(cli.starts).toHaveLength(0);
  });

  it('選んだ権限とモデルは、次の発言から効き、次の会話の初めの値になる', async () => {
    start();
    const panel = openChat();
    const choice = { model: 'opus', effort: 'high' };
    panel.receive({ type: 'send', text: '1つ目', cli: 'claude', mode: 'default', choice });
    expect(cli.sent.at(-1)).toMatchObject({ choice });
    cli.emit({ type: 'end', interrupted: false });
    const next = { model: 'haiku' };
    panel.receive({ type: 'choose', cli: 'claude', mode: 'edit', choice: next });
    send(panel, '2つ目', 'edit');
    expect(cli.sent.at(-1)).toMatchObject({ mode: 'edit', choice: next });
    await itemsIn(panel);
    expect((panel.posted as ToChat[]).at(-1)).toMatchObject({ meta: { choice: next } });
    // 権限だけを変えても、モデルの選択は残る
    panel.receive({ type: 'choose', cli: 'claude', mode: 'default' });
    panel.receive({ type: 'choose', cli: 'claude', mode: 'edit' });
    const clis = (openChat().posted as ToChat[]).flatMap((m) => (m.type === 'reset' ? m.clis : []));
    expect(clis.map(({ id, start }) => [id, start])).toEqual([
      ['claude', { mode: 'edit', choice: next }],
      ['codex', { mode: 'default', choice: {} }],
      ['antigravity', { mode: 'default', choice: {} }],
    ]);
  });

  it('前に選んだ設定の記録が壊れていれば、知らせて、毎回聞く権限から始める', () => {
    start();
    openChat().receive({ type: 'choose', cli: 'claude', mode: 'edit', choice: {} });
    const folder = join(storage, 'v2', 'starts');
    writeFileSync(join(folder, 'claude.json'), '{"mode":"bypass","choice":{}}');
    const posted = openChat().posted as ToChat[];
    expect(posted[0]).toMatchObject({ clis: [{ start: { mode: 'default', choice: {} } }, {}, {}] });
    expect(posted[1]).toMatchObject({ type: 'refused', text: expect.stringContaining('claude') });
    // 選び直せば、読める記録に戻る
    mock.panels.at(-1)?.receive({ type: 'choose', cli: 'claude', mode: 'edit' });
    expect((openChat().posted as ToChat[])[0]).toMatchObject({
      clis: [{ start: { mode: 'edit' } }, {}, {}],
    });
  });

  it('利用枠は少しの間使い回す。読み直しのボタンと、読めなかった後は読み直す', async () => {
    start();
    const panel = openChat();
    const ask = async (more = {}) => {
      panel.receive({ type: 'usage', cli: 'claude', ...more });
      await new Promise((done) => setTimeout(done, 0));
      return (panel.posted as ToChat[]).findLast((m) => m.type === 'usage');
    };
    cli.usageError = new Error('通信できない');
    expect(await ask()).toEqual({ type: 'usage', cli: 'claude', problem: '通信できない' });
    cli.usageError = undefined;
    expect(await ask()).toEqual({ type: 'usage', cli: 'claude', usage: cli.limits });
    await ask();
    expect(cli.usageReads).toBe(2);
    await ask({ isForced: true });
    expect(cli.usageReads).toBe(3);
    const later = Date.now() + 5 * 60_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    onTestFinished(() => clock.mockRestore());
    await ask();
    expect(cli.usageReads).toBe(4);
  });

  it('モデルの候補は1度だけ読む。読めなければ理由を出し、次に頼まれたら読み直す', async () => {
    start();
    const ask = async (panel: mock.FakePanel, id = 'claude') => {
      panel.receive({ type: 'catalog', cli: id });
      await new Promise((done) => setTimeout(done, 0));
      return (panel.posted as ToChat[]).findLast((m) => m.type === 'catalog');
    };
    cli.catalogError = new Error('ログインしていない');
    const panel = openChat();
    expect(await ask(panel)).toEqual({
      ...{ type: 'catalog', cli: 'claude' },
      problem: 'ログインしていない',
    });
    cli.catalogError = undefined;
    cli.models = { models: [{ id: 'opus', name: 'Opus', efforts: ['low'] }] };
    const read = { type: 'catalog', cli: 'claude', catalog: cli.models };
    expect(await ask(panel)).toEqual(read);
    expect(await ask(openChat())).toEqual(read);
    expect(cli.cataloged).toEqual([storage, storage]);
    expect(await ask(panel, 'codex')).toMatchObject({ problem: 'まだつながっていない' });
    mock.workspace.workspaceFolders = undefined;
    expect(await ask(panel)).toMatchObject({ problem: '先にフォルダーを開く' });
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
  const metas = () => new ConversationStore(join(storage, 'v2')).list().conversations;
  /** 会話を選んで開き、その画面を返す。 */
  async function reopen(): Promise<mock.FakePanel> {
    pick().accept();
    await new Promise((done) => setTimeout(done, 5)); // CLIの一覧が届いてから開く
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
    const shown = pick().items;
    expect(shown.map((item) => item.label)).toEqual(['1つ目', '2つ目']);
    expect(shown.map((item) => item.description)).toEqual([
      'Claude Code｜別のウィンドウ',
      'Claude Code｜作業中｜別のウィンドウ',
    ]);
  });

  it('「前の会話を開く」は、ここで動いている会話を、フォルダーが違っても状態と一緒に出す', async () => {
    start();
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/other') }];
    send(openChat(), 'よその会話');
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(storage) }];
    expect(pick().items).toMatchObject([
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
      '動かしているウィンドウを開く',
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
      {
        onReveal: () => undefined,
        onUndelivered: () => undefined,
        openDocument: () => undefined,
        old: new OldRecords(storage),
      },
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

describe('複数のウィンドウ', () => {
  const tick = (ms = 1_000) => vi.advanceTimersByTimeAsync(ms);
  const refusals = (panel: mock.FakePanel) =>
    (panel.posted as ToChat[]).filter((m) => m.type === 'refused');
  const windows = () => new ConversationStore(join(storage, 'v2')).windows.list();
  /** 終わった会話を動かしているウィンドウと、同じ会話を開いた2つ目のウィンドウ。 */
  async function openTwice() {
    const first = start();
    const owner = openChat();
    send(owner, '始め');
    cli.emit({ type: 'end', interrupted: false });
    await tick();
    const second = start();
    pick().accept();
    const viewer = mock.panels.at(-1);
    if (viewer === undefined) throw new Error('タブが無い');
    viewer.receive({ type: 'ready' });
    return { first, owner, second, viewer };
  }
  beforeEach(() => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
  });

  it('2つ目のウィンドウから送ると、1つ目のCLIへ1回だけ届く', async () => {
    const { viewer } = await openTwice();
    expect((viewer.posted as ToChat[]).at(-1)).toMatchObject({ meta: { isRemote: true } });
    send(viewer, '続き');
    await tick(3_000);
    expect(cli.starts).toHaveLength(1);
    const sent = cli.sent.filter((s) => s.type === 'send' && s.text.startsWith('続き'));
    expect(sent).toHaveLength(1);
    expect(refusals(viewer)).toEqual([]);
  });

  it('送れなかった文は、理由と一緒に手元へ戻す', async () => {
    const { owner, viewer } = await openTwice();
    send(viewer, '後の文');
    send(owner, '先の文');
    cli.emit({ type: 'plan', requestId: 'p', markdown: '# 案' });
    await tick(2_000);
    expect(refusals(viewer)).toEqual([
      {
        type: 'refused',
        text: expect.stringContaining('計画が届いている') as string,
        draft: '後の文',
      },
    ]);
    expect(mock.window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('タブを閉じた後に送れなかったと分かったら、通知で知らせる', async () => {
    const { owner, viewer } = await openTwice();
    send(viewer, '後の文');
    send(owner, '先の文');
    cli.emit({ type: 'plan', requestId: 'p', markdown: '# 案' });
    viewer.dispose();
    mock.window.showWarningMessage.mockResolvedValueOnce('書いた文をコピー');
    await tick(2_000);
    expect(mock.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringMatching(/「始め」.*送れなかった.*計画が届いている/),
      '書いた文をコピー',
    );
    expect(mock.env.clipboard.writeText).toHaveBeenCalledWith('後の文');
  });

  it('隠れたタブで送れなかったと分かったら、通知し、次に開いたときに文を戻す', async () => {
    const { owner, viewer } = await openTwice();
    send(viewer, '後の文');
    send(owner, '先の文');
    cli.emit({ type: 'plan', requestId: 'p', markdown: '# 案' });
    viewer.visible = false;
    mock.window.showWarningMessage.mockResolvedValueOnce('書いた文をコピー');
    await tick(2_000);
    expect(refusals(viewer)).toEqual([]);
    expect(mock.window.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(mock.env.clipboard.writeText).toHaveBeenCalledWith('後の文');
    viewer.visible = true;
    viewer.receive({ type: 'ready' });
    viewer.receive({ type: 'ready' });
    expect(refusals(viewer)).toMatchObject([{ draft: '後の文' }]);
  });

  it('動かしているウィンドウを開くと、相手のタブと、そのウィンドウが前に出る', async () => {
    const { owner, viewer } = await openTwice();
    viewer.receive({ type: 'reveal' });
    expect(mock.commands.executeCommand).toHaveBeenCalledWith(
      'vscode.openFolder',
      expect.objectContaining({ fsPath: `file://${storage}` }),
      { forceNewWindow: true },
    );
    await tick();
    expect(owner.reveal).toHaveBeenCalledTimes(1);
    expect(viewer.reveal).not.toHaveBeenCalled();
  });

  it('フォルダーを開いていないウィンドウは前に出せないので、自分で切り替えるよう伝える', async () => {
    mock.workspace.workspaceFile = mock.Uri.parse('untitled:Untitled-1');
    onTestFinished(() => void (mock.workspace.workspaceFile = undefined));
    const { viewer } = await openTwice();
    viewer.receive({ type: 'reveal' });
    expect(mock.commands.executeCommand).not.toHaveBeenCalled();
    expect(mock.window.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('自分で切り替える'),
    );
  });

  it('届いたか分からない発言を送り直せないときは、理由を返す', async () => {
    const { owner } = await openTwice();
    owner.receive({ type: 'redeliver', itemId: 'no-such-item', send: true });
    expect(refusals(owner)).toHaveLength(1);
  });

  it('開いているフォルダーを残し、変わると書き直し、閉じると消す', () => {
    const app = start();
    const target = `file://${storage}`;
    expect(windows()).toMatchObject([{ folders: [storage], target }]);
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/other') }];
    const changed = mock.workspace.onDidChangeWorkspaceFolders.mock.calls.at(-1)?.[0];
    changed?.();
    expect(windows()).toMatchObject([{ folders: ['/other'] }]);
    app.subscriptions.forEach((s) => void s.dispose());
    expect(windows()).toEqual([]);
    // 閉じた後に届いた変化で、消した印を戻さない
    changed?.();
    vi.advanceTimersByTime(2_000);
    expect(windows()).toEqual([]);
  });

  it('ワークスペースを開いているときは、そのファイルを開く。保存していなければ開けない', () => {
    mock.workspace.workspaceFile = mock.Uri.file('/w/a.code-workspace');
    onTestFinished(() => void (mock.workspace.workspaceFile = undefined));
    start();
    mock.workspace.workspaceFile = mock.Uri.parse('untitled:Untitled-1');
    start();
    expect(
      windows()
        .map(({ target }) => target)
        .sort(),
    ).toEqual(['file:///w/a.code-workspace', undefined]);
  });

  it('片付けられた印は、動いている間に書き直す', () => {
    start();
    const folder = join(storage, 'v2', 'windows');
    rmSync(folder, { recursive: true });
    vi.advanceTimersByTime(1_000);
    expect(windows()).toHaveLength(1);
  });

  it('読めない会話の記録があると、ほかの会話を出したうえで知らせる', async () => {
    await openTwice();
    const broken = join(storage, 'v2', 'conversations', 'broken');
    mkdirSync(broken);
    writeFileSync(join(broken, 'meta.json'), '');
    const { items } = pick();
    expect(mock.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('読めない会話が1件'),
    );
    expect(items).toHaveLength(1);
  });

  it('見張りを始められなくても、定期の照合で変化を知らせる', () => {
    mkdirSync(join(storage, 'v2'), { recursive: true });
    writeFileSync(join(storage, 'v2', 'signal'), 'フォルダーを作れなくする');
    const none = {
      onReveal: () => undefined,
      onUndelivered: () => undefined,
      openDocument: () => undefined,
      old: new OldRecords(storage),
    };
    const store = new ConversationStore(join(storage, 'v2'));
    const hub = new ConversationHub(store, new Map([['claude', cli]]), none);
    onTestFinished(() => hub.dispose());
    const seen: number[] = [];
    const stop = hub.watchAll({
      onChange: ({ conversations }) => void seen.push(conversations.length),
      onError: vi.fn(),
    });
    vi.advanceTimersByTime(RECONCILE_MS);
    hub.create('claude', storage);
    vi.advanceTimersByTime(RECONCILE_MS * 2);
    expect(seen).toEqual([0, 1]);
    stop();
    hub.create('claude', storage);
    vi.advanceTimersByTime(RECONCILE_MS);
    expect(seen).toEqual([0, 1]);
  });
});

describe('変化の知らせ', () => {
  it('知らせが届くと、定期の照合を待たずに、依頼を処理して全部の状態を見直す', () => {
    const watched = vi.spyOn(ChangeSignal.prototype, 'watch');
    onTestFinished(() => watched.mockRestore());
    const none = {
      onReveal: () => undefined,
      onUndelivered: () => undefined,
      openDocument: () => undefined,
      old: new OldRecords(storage),
    };
    const store = new ConversationStore(join(storage, 'v2'));
    const hub = new ConversationHub(store, new Map([['claude', cli]]), none);
    onTestFinished(() => hub.dispose());
    const poll = vi.spyOn(hub.create('claude', storage), 'poll');
    const seen = vi.fn();
    hub.watchAll({ onChange: seen, onError: vi.fn() });
    watched.mock.calls[0]?.[0]();
    expect(poll).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('ほかのウィンドウの会話が変わると、OSの見張りを通して気づく', async (test) => {
    // ほかのプログラムが見張りの数を使い切っていると、始められない。そのときの動作は上の試験で見る
    try {
      watch(storage).close();
    } catch {
      test.skip();
    }
    const root = join(storage, 'v2');
    const none = {
      onReveal: () => undefined,
      onUndelivered: () => undefined,
      openDocument: () => undefined,
      old: new OldRecords(storage),
    };
    const hubOf = () => {
      const hub = new ConversationHub(
        new ConversationStore(root),
        new Map([['claude', cli]]),
        none,
      );
      onTestFinished(() => hub.dispose());
      return hub;
    };
    const [here, there] = [hubOf(), hubOf()];
    const seen: string[] = [];
    here.watchAll({
      onChange: ({ conversations }) => void seen.push(conversations[0]?.status ?? ''),
      onError: vi.fn(),
    });
    const started = Date.now();
    there.create('claude', storage).send('作業', 'default');
    await vi.waitFor(() => expect(seen.at(-1)).toBe('running'), { timeout: 3_000 });
    expect(Date.now() - started).toBeLessThan(RECONCILE_MS);
  });
});

describe('計画の画面', () => {
  function plan(before?: string): mock.FakePanel {
    start();
    const chat = openChat();
    if (before !== undefined) {
      send(chat, '直して', before);
      cli.emit({ type: 'end', interrupted: false });
    }
    send(chat, '計画して', 'plan');
    cli.emit({ type: 'plan', requestId: 'p1', markdown: PLAN });
    planPanel()?.receive({ type: 'ready' });
    return chat;
  }

  it.each([undefined, 'edit'])('計画の前の権限(%s)を、承認の後の権限として出す', (before) => {
    plan(before);
    expect(shownPlan()?.nextMode).toBe(before ?? 'default');
  });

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
    const list = mock.panels.find((p) => p.viewType === 'agentSessions.plans');
    list?.receive({ type: 'ready' });
    const [row] = (list?.posted.at(-1) as { rows: PlanRow[] }).rows;
    list?.receive({ type: 'open', conversationId: '../../secret', version: 1 });
    list?.receive({ type: 'open', conversationId: row?.conversationId, version: 9 });
    expect(planPanel()).toBeUndefined();
    list?.receive({ type: 'open', conversationId: row?.conversationId, version: row?.version });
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
    // 直している途中に送った物は、待ち行列に入る
    reply(false, 'もっと短く');
    expect(posted().at(-1)).toEqual({ type: 'sent', isQueued: true });
  });

  it.each(['default', 'edit'])('承認すると、計画モードを終え、前の権限%sで進める', async (mode) => {
    const chat = await openFromChat(mode);
    send(chat, '次は計画して', 'plan');
    cli.emit({ type: 'end', interrupted: false });
    reply(true, '');
    expect(cli.sent.at(-1)).toMatchObject({
      mode,
      text: expect.stringContaining('承認する'),
    });
  });

  it('会話で選んだだけで、まだ送っていない権限も、資料への指摘に効く', async () => {
    const chat = await openFromChat('edit');
    chat.receive({ type: 'choose', cli: 'claude', mode: 'default' });
    reply(false, '短く');
    expect(cli.sent.at(-1)).toMatchObject({ type: 'send', mode: 'default' });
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

  it.each([
    ['C:\\out\\a.html', '/mnt/c/out/a.html'],
    ['~/out/a.html', join(homedir(), 'out/a.html')],
    ['/work/100%.html#risk', '/work/100%.html'],
    ['/work/%E5%A0%B1%E5%91%8A%201.html', '/work/報告 1.html'],
  ])('会話からも、資料の中のリンクからも、%sを同じ場所として開く', async (href, expected) => {
    mock.env.remoteName = 'wsl';
    onTestFinished(() => void (mock.env.remoteName = undefined));
    /** 最後に開いた資料の場所。無いファイルでも、読もうとした場所を知らせる。 */
    const shown = async (): Promise<string | undefined> => {
      const panel = viewers().at(-1);
      panel?.receive({ type: 'ready' });
      await vi.waitFor(() => expect(posted(panel)).not.toHaveLength(0));
      const last = posted(panel).at(-1);
      return last?.type === 'failed' ? last.path : undefined;
    };
    const chat = await openFromChat();
    const report = viewers().at(-1);
    chat.receive({ type: 'openLink', href });
    expect(viewers()).toHaveLength(2);
    expect(await shown()).toBe(expected);
    viewers().at(-1)?.dispose();
    report?.receive({ type: 'openLink', href });
    expect(viewers()).toHaveLength(3);
    expect(await shown()).toBe(expected);
  });

  describe('ブラウザーで開くボタンと、パスをコピーするボタン', () => {
    const told = (chat: mock.FakePanel) => chat.posted as ToChat[];
    const browsing = (chat: mock.FakePanel) =>
      told(chat).flatMap((m) => (m.type === 'browsing' ? [m.hrefs] : []));
    const refused = (chat: mock.FakePanel) =>
      told(chat).flatMap((m) => (m.type === 'refused' ? m.text : []));
    beforeEach(() => {
      vi.stubEnv('WSL_DISTRO_NAME', '');
      onTestFinished(() => void vi.unstubAllEnvs());
    });

    it('押したときだけブラウザーで開き、待つ間は2つ目を開かない', async () => {
      const chat = await openFromChat();
      expect(vscode.env.openExternal).not.toHaveBeenCalled();
      const href = 'report.html';
      chat.receive({ type: 'browse', href });
      chat.receive({ type: 'browse', href });
      await vi.waitFor(() => expect(browsing(chat)).toEqual([[href], []]));
      expect(mock.openExternal.mock.calls).toEqual([[vscode.Uri.file(path)]]);
      expect(refused(chat)).toEqual([]);
    });

    it('開けなければ理由を会話に出し、ボタンを戻す。画面が隠れていれば、次に開いたときに出す', async () => {
      const chat = await openFromChat();
      chat.receive({ type: 'browse', href: 'none.html' });
      await vi.waitFor(() => expect(refused(chat)).toHaveLength(1));
      expect(refused(chat)[0]).toContain('ファイルが無い');
      expect(browsing(chat).at(-1)).toEqual([]);
      chat.setView({ active: false, visible: false });
      chat.receive({ type: 'browse', href: 'none.html' });
      await vi.waitFor(() => expect(browsing(chat)).toHaveLength(4));
      expect(refused(chat)).toHaveLength(1);
      chat.setView({ active: true, visible: true });
      chat.receive({ type: 'ready' });
      expect(refused(chat)).toHaveLength(2);
    });

    /** 起動の返事を、呼ぶまで待たせる。 */
    function holdLaunch(): (isOpened: boolean) => void {
      let answer: (isOpened: boolean) => void = () => undefined;
      mock.openExternal.mockReturnValueOnce(new Promise((done) => (answer = done)));
      return (isOpened) => answer(isOpened);
    }

    it('起動を待つ間に画面を作り直しても、ボタンを押せないままにする', async () => {
      const chat = await openFromChat();
      const answer = holdLaunch();
      chat.receive({ type: 'browse', href: 'report.html' });
      chat.setView({ active: false, visible: false });
      chat.setView({ active: true, visible: true });
      chat.posted.length = 0;
      chat.receive({ type: 'ready' });
      const kinds = told(chat).map((m) => m.type);
      expect(kinds.indexOf('browsing')).toBeGreaterThan(kinds.indexOf('reset'));
      expect(browsing(chat)).toEqual([['report.html']]);
      answer(true);
      await vi.waitFor(() => expect(browsing(chat)).toEqual([['report.html'], []]));
    });

    it('起動を待つ間にタブを閉じたら、開けなかった理由を通知で出す', async () => {
      const chat = await openFromChat();
      const answer = holdLaunch();
      chat.receive({ type: 'browse', href: 'report.html' });
      chat.dispose();
      answer(false);
      await vi.waitFor(() =>
        expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
          expect.stringContaining('起動できなかった'),
        ),
      );
    });

    it('会話の作業場から見た場所を写し、写せなければ理由を出す', async () => {
      const chat = await openFromChat();
      chat.receive({ type: 'copyPlace', href: 'report.html#risk' });
      await vi.waitFor(() => expect(vscode.env.clipboard.writeText).toHaveBeenCalledWith(path));
      vi.mocked(vscode.env.clipboard.writeText).mockRejectedValueOnce(new Error('使えない'));
      chat.receive({ type: 'copyPlace', href: 'report.html' });
      await vi.waitFor(() => expect(refused(chat)).toHaveLength(1));
      expect(refused(chat)[0]).toContain('コピーできなかった');
    });

    it.each([
      [undefined, true],
      ['wsl', true],
      ['ssh-remote', false],
      ['dev-container', false],
    ])('つなぎ先が%sなら、ブラウザーで開けるかを%sと画面へ伝える', (name, expected) => {
      mock.env.remoteName = name;
      onTestFinished(() => void (mock.env.remoteName = undefined));
      start();
      const reset = told(openChat()).find((m) => m.type === 'reset');
      expect(reset).toMatchObject({ canBrowse: expected });
    });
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

describe('会話の引き継ぎ', () => {
  const metaOf = (panel: mock.FakePanel | undefined) =>
    (panel?.posted as ToChat[]).flatMap((m) => ('meta' in m ? [m.meta] : [])).at(-1);
  async function handedOff() {
    const app = start();
    const parent = openChat();
    send(parent, '検索を速くして');
    cli.emit({ type: 'end', interrupted: false });
    parent.active = true;
    run('agentSessions.handOffChat');
    await new Promise((done) => setTimeout(done, 100));
    const child = mock.panels.at(-1);
    if (child === undefined || child === parent) throw new Error('引き継ぎ先のタブが無い');
    child.receive({ type: 'ready' });
    return { app, parent, child };
  }

  /** 引き継いだ会話の、保存してある見出し。閉じたタブには、もう届かない。 */
  const passedMeta = () =>
    new ConversationStore(join(storage, 'v2'))
      .list()
      .conversations.find(({ handoff }) => handoff?.step === 'moved');

  it('コマンドで引き継ぐと、新しい会話のタブを開いて元のタブを閉じ、互いに開き直せる', async () => {
    const { parent, child } = await handedOff();
    expect(metaOf(child)).toMatchObject({ isInherited: true, title: '検索を速くして' });
    expect(parent.isDisposed).toBe(true);
    expect(child.isDisposed).toBe(false);
    child.receive({ type: 'handoff', op: 'openPrevious' });
    const again = mock.panels.at(-1);
    expect(mock.panels).toHaveLength(3);
    again?.receive({ type: 'ready' });
    expect(metaOf(again)).toMatchObject({
      conversationId: passedMeta()?.id,
      handoff: 'moved',
    });
    again?.receive({ type: 'handoff', op: 'openNext' });
    expect(child.reveal).toHaveBeenCalledTimes(1);
    expect(again?.isDisposed).toBe(false);
    expect(mock.panels).toHaveLength(3);
  });

  it.each([
    ['書きかけの文が無ければ、前に出ていたタブと同じ場所に開いて入力先を移す', true, [], [3]],
    ['書いている途中なら、自動では開かず、「続きを開く」で開ける', true, [true], []],
    ['書きかけのまま別の列へ移っていても、書きかけのタブを隠さない', false, [true], []],
    ['書いた文を消した後なら開く', true, [true, false], [3]],
  ])('自動の引き継ぎは、%s', async (_, isActive, drafting, opened) => {
    cli.answerAside = () =>
      Promise.resolve('{"state":"continue","request":"検索を速くして","next":"速さを測る"}');
    start();
    const parent = openChat();
    [parent.active, parent.viewColumn] = [isActive, 3];
    send(parent, '検索を速くして');
    for (const isDrafting of drafting) parent.receive({ type: 'drafting', isDrafting });
    const create = vi.mocked(vscode.window.createWebviewPanel);
    create.mockClear();
    cli.emit({ type: 'end', interrupted: false });
    cli.emit({ type: 'context', used: 90_000, compactAt: 100_000 });
    await vi.waitFor(() => expect(passedMeta()).toMatchObject({ closed: true }));
    expect(create.mock.calls.map(([, , column]) => column)).toEqual(opened);
    expect(parent.isDisposed).toBe(opened.length > 0);
    if (opened.length > 0) return;
    parent.receive({ type: 'handoff', op: 'openNext' });
    expect(create).toHaveBeenCalledTimes(1);
    expect(parent.isDisposed).toBe(false);
  });

  it('直す途中で会話ごと閉じたら、閉じた会話に頼みを残さない', async () => {
    start();
    const panel = openChat();
    send(panel, '検索を速くして');
    send(panel, '測るのも頼む');
    await itemsIn(panel);
    const { conversationId = '', queue } = metaOf(panel) ?? {};
    panel.receive({ type: 'queue', op: { op: 'edit', id: queue?.entries[0]?.id } });
    cli.emit({ type: 'end', interrupted: false });
    panel.active = true;
    vi.mocked(mock.window.showWarningMessage).mockImplementationOnce((_, ...rest: unknown[]) =>
      Promise.resolve(rest.at(-1) as string),
    );
    await run('agentSessions.closeChat');
    expect(panel.isDisposed).toBe(true);
    const requests = join(storage, 'v2', 'conversations', conversationId, 'requests');
    expect(existsSync(requests) ? readdirSync(requests) : []).toEqual([]);
  });

  it('待ち行列の指示を直す操作には、どのタブで直しているかを付ける', () => {
    start();
    const edit = vi.spyOn(Conversation.prototype, 'editQueue');
    for (const text of ['検索を速くして', '題を直して']) {
      const panel = openChat();
      send(panel, text);
      for (const op of ['edit', 'cancel']) panel.receive({ type: 'queue', op: { op, id: 'x' } });
    }
    const [a, a2, b, b2] = edit.mock.calls.map(([op]) => ('by' in op ? op.by : undefined));
    edit.mockRestore();
    expect(a).toMatch(/./);
    expect([a2, b2]).toEqual([a, b]);
    expect(b).not.toBe(a);
  });

  it('手で引き継いだ時は、書きかけの文があっても新しい会話のタブを開き、元のタブは残す', async () => {
    start();
    const parent = openChat();
    send(parent, '検索を速くして');
    cli.emit({ type: 'end', interrupted: false });
    parent.active = true;
    parent.receive({ type: 'drafting', isDrafting: true });
    run('agentSessions.handOffChat');
    await vi.waitFor(() => expect(mock.panels).toHaveLength(2));
    expect(parent.isDisposed).toBe(false);
  });

  it('付けるファイルを選んでいる間に引き継いだら、選んだ物を失わないよう、元のタブを残す', async () => {
    start();
    const parent = openChat();
    send(parent, '検索を速くして');
    cli.emit({ type: 'end', interrupted: false });
    parent.active = true;
    vi.mocked(vscode.window.showOpenDialog).mockReturnValueOnce(new Promise(() => undefined));
    parent.receive({ type: 'pickFiles' });
    run('agentSessions.handOffChat');
    await vi.waitFor(() => expect(mock.panels).toHaveLength(2));
    expect(parent.isDisposed).toBe(false);
  });

  it('付けるファイルを選ぶのをやめた後なら、元のタブを閉じる', async () => {
    start();
    const parent = openChat();
    send(parent, '検索を速くして');
    cli.emit({ type: 'end', interrupted: false });
    parent.active = true;
    vi.mocked(vscode.window.showOpenDialog).mockResolvedValueOnce(undefined);
    parent.receive({ type: 'pickFiles' });
    await new Promise((done) => setTimeout(done, 0));
    run('agentSessions.handOffChat');
    await vi.waitFor(() => expect(mock.panels).toHaveLength(2));
    await vi.waitFor(() => expect(parent.isDisposed).toBe(true));
  });

  it.each([
    ['中断して止めてある', true],
    ['応答を待っている', false],
  ])(
    '%s指示を直す途中でタブを閉じると、送らずに止め、開き直した後に引き継げる',
    async (_, isCut) => {
      start();
      const first = openChat();
      send(first, '検索を速くして');
      send(first, '測るのも頼む');
      if (isCut) first.receive({ type: 'interrupt' });
      if (isCut) cli.emit({ type: 'end', interrupted: true });
      await itemsIn(first);
      const id = metaOf(first)?.conversationId ?? '';
      const entry = metaOf(first)?.queue?.entries[0];
      expect(entry).toMatchObject({ text: '測るのも頼む' });
      first.receive({ type: 'queue', op: { op: 'edit', id: entry?.id } });
      first.dispose();
      if (!isCut) cli.emit({ type: 'end', interrupted: false });
      pick().accept();
      const again = mock.panels.at(-1);
      if (again === undefined || again === first) throw new Error('開き直したタブが無い');
      again.receive({ type: 'ready' });
      expect(metaOf(again)?.queue?.held).toBe(isCut ? 'interrupted' : 'left');
      again.active = true;
      run('agentSessions.handOffChat');
      await vi.waitFor(() => expect(passedMeta()).toMatchObject({ id }));
      expect(cli.sent.filter((each) => 'text' in each && each.text.startsWith('測る'))).toEqual([]);
    },
  );

  it('作業中に予約し、画面から取りやめられる', () => {
    start();
    const panel = openChat();
    send(panel, '検索を速くして');
    panel.active = true;
    run('agentSessions.handOffChat');
    panel.receive({ type: 'handoff', op: 'cancel' });
    cli.emit({ type: 'end', interrupted: false });
    expect(cli.stops).toBe(0);
    expect(mock.panels).toHaveLength(1);
  });

  it('渡し終える前に落ちた引き継ぎは、起動した時に続きを用意し、開き方を知らせる', async () => {
    const { app } = await handedOff();
    app.subscriptions.splice(0).forEach((each) => void each.dispose());
    const box = join(storage, 'v2', 'conversations', passedMeta()?.id ?? '', 'handoffs');
    const mark = readdirSync(box).find((name) => name.endsWith('.sent')) ?? '';
    rmSync(join(box, mark));
    vi.mocked(vscode.window.showInformationMessage).mockClear();
    start();
    const said = vi.mocked(vscode.window.showInformationMessage).mock.calls[0]?.[0];
    expect(said).toMatch(/1件の続きを、新しい会話に用意した/);
  });

  it('会話のタブが前に無ければ、引き継がずに知らせる', () => {
    start();
    run('agentSessions.handOffChat');
    expect(vi.mocked(vscode.window.showWarningMessage).mock.calls[0]?.[0]).toMatch(/会話のタブ/);
  });
});
