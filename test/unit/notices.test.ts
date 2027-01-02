import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import type { NoticeMark } from '../../src/core/notices';
import { startApp } from '../../src/host/app';
import { RECONCILE_MS } from '../../src/host/hub';
import { GROUP_MS, TAKEOVER_MS } from '../../src/host/notifier';
import { STALL_MS } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FAKE_KEY, FakeProvider, temporaryDir } from './helpers';

let storage: string;
let cli: FakeProvider;
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  mock.panels.length = 0;
  mock.focusListeners.length = 0;
  storage = temporaryDir();
  cli = new FakeProvider();
  mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/work/here') }];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** ウィンドウを1つ開く。返すのは、そのウィンドウを閉じる処理。 */
function start(first: () => void = () => undefined): () => void {
  const subscriptions: { dispose(): unknown }[] = [];
  const context = {
    extensionUri: vscode.Uri.file('/ext'),
    globalState: new mock.FakeMemento(),
    globalStorageUri: vscode.Uri.file(storage),
    subscriptions,
  } as unknown as vscode.ExtensionContext;
  startApp(context, new Map([['claude', cli]]));
  first();
  vi.advanceTimersByTime(0);
  const close = () => subscriptions.splice(0).forEach((s) => void s.dispose());
  onTestFinished(close);
  return close;
}
/** いちばん新しいウィンドウで、コマンドを動かす。 */
function run(name: string): void {
  const calls = vi.mocked(vscode.commands.registerCommand).mock.calls;
  calls.findLast(([command]) => command === `agentSessions.${name}`)?.[1]();
}
/** 会話を始めて、そのタブを隠す。 */
function begin(text: string, isVisible = false): mock.FakePanel {
  run('newChat');
  const panel = mock.panels.at(-1);
  if (panel === undefined) throw new Error('タブが無い');
  panel.receive({ type: 'ready' });
  panel.receive({ type: 'send', text, cli: 'claude', mode: 'default', choice: {} });
  panel.visible = isVisible;
  return panel;
}
/** 記録の見直しを1回だけ進める。待ちを挟むと、変化の知らせが先に届いて、始まりの時刻がずれる。 */
const notice = () => vi.advanceTimersByTime(RECONCILE_MS);
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(RECONCILE_MS + GROUP_MS + ms);
const infos = () => vi.mocked(vscode.window.showInformationMessage).mock.calls.map(([t]) => t);
const warnings = () => vi.mocked(vscode.window.showWarningMessage).mock.calls.map(([t]) => t);
const ask = (detail = 'npm test') =>
  cli.emit({ type: 'permission', requestId: 'r', title: `Bash: ${detail}`, detail });
const end = () => cli.emit({ type: 'end', interrupted: false });
const fail = () => cli.emit({ type: 'failure', message: '上限', fatal: false });
const root = () => join(storage, 'v2', 'conversations');
/** 残った印。 */
function marks(): (NoticeMark & { id: string })[] {
  return readdirSync(root()).flatMap((id) => {
    const folder = join(root(), id, 'notices');
    if (!existsSync(folder)) return [];
    return readdirSync(folder).map((name) => ({
      ...(JSON.parse(readFileSync(join(folder, name), 'utf8')) as NoticeMark),
      id: name.replace('.json', ''),
    }));
  });
}
const how = () => marks().map((mark) => mark.how);

describe('通知する出来事', () => {
  it.each([
    [
      '操作の許可',
      () => ask(),
      '「作業」 操作の許可を待っている: Bash: npm test（Claude Code・here）',
    ],
    [
      '質問',
      () =>
        cli.emit({
          type: 'question',
          requestId: 'q',
          questions: [{ id: '0', text: '色は?', multiple: false, options: [] }],
        }),
      '「作業」 質問に答えるのを待っている: 色は?（Claude Code・here）',
    ],
    [
      '計画',
      () => cli.emit({ type: 'plan', requestId: 'p', markdown: '# 索引\n\n## 結論\n作る。' }),
      '「作業」 計画の承認を待っている: 索引（Claude Code・here）',
    ],
    ['終わり', end, '「作業」 終わった（Claude Code・here）'],
  ])('隠れた会話の%sを、1回だけ知らせる', async (name, happen, text) => {
    start();
    const panel = begin('作業');
    happen();
    // 計画のタブは自動で開く。それも隠れていることにする
    for (const it of mock.panels) it.visible = false;
    await settle();
    expect(infos(), name).toEqual([text]);
    await settle(TAKEOVER_MS);
    expect(infos()).toHaveLength(1);
    expect(warnings()).toEqual([]);
    expect(how()).toEqual(['shown']);
    expect(panel.isDisposed).toBe(false);
  });

  it('失敗して止まったことを、警告で知らせる', async () => {
    start();
    begin('作業');
    fail();
    await settle();
    expect(warnings()).toEqual(['「作業」 止まった（Claude Code・here）']);
    expect(infos()).toEqual([]);
  });

  it('10分何も届かないことを知らせ、動き出してまた止まれば、もう一度知らせる', async () => {
    start();
    begin('作業');
    await settle(STALL_MS);
    expect(warnings()).toEqual(['「作業」 応答が無い（Claude Code・here）']);
    cli.emit({ type: 'text', id: 'm', text: '続き', part: 'full' });
    await settle(STALL_MS);
    expect(warnings()).toHaveLength(2);
  });

  it('続けて2回起きた終わりと失敗を、別の物として知らせる', async () => {
    start();
    const panel = begin('作業');
    end();
    await settle();
    panel.receive({ type: 'send', text: '次', cli: 'claude', mode: 'default', choice: {} });
    end();
    await settle();
    expect(infos()).toHaveLength(2);
    panel.receive({ type: 'send', text: '次', cli: 'claude', mode: 'default', choice: {} });
    fail();
    await settle();
    panel.receive({ type: 'send', text: '次', cli: 'claude', mode: 'default', choice: {} });
    fail();
    await settle();
    expect(warnings()).toHaveLength(2);
  });

  it('利用者が中断したか閉じた会話は、知らせない', async () => {
    start();
    const panel = begin('作業');
    panel.receive({ type: 'interrupt' });
    cli.emit({ type: 'end', interrupted: true });
    await settle();
    panel.active = true;
    run('closeChat');
    await settle();
    expect([...infos(), ...warnings()]).toEqual([]);
  });

  it('計画を出して終わったときは、承認待ちだけを知らせる', async () => {
    start();
    begin('作業');
    cli.emit({ type: 'plan', requestId: 'p', markdown: '# 索引\n\n## 結論\n作る。' });
    end();
    for (const panel of mock.panels) panel.visible = false;
    await settle();
    expect(infos()).toEqual(['「作業」 計画の承認を待っている: 索引（Claude Code・here）']);
  });

  it('外から来た文に、リンク・認証情報・文の向きを変える文字を残さない', async () => {
    start();
    begin('[押す](command:x)\u202E');
    ask(`echo ${'a'.repeat(60)} ${FAKE_KEY}`);
    await settle();
    const [text = ''] = infos();
    expect(text).toContain('「［押す］(command:x)」');
    expect(text).not.toMatch(/\[|\u202E|sk-ant/);
  });
});

describe('見えている物', () => {
  it('会話のタブが見えていれば出さず、出さなかった記録を残す', async () => {
    start();
    begin('作業', true);
    ask();
    await settle();
    expect(infos()).toEqual([]);
    expect(how()).toEqual(['seen']);
  });

  it('見ている間に終わった物は、すぐ後にタブを替えても知らせない', async () => {
    start();
    const panel = begin('作業', true);
    end();
    notice();
    panel.visible = false;
    await settle();
    expect(infos()).toEqual([]);
  });

  it('知らせる前にタブを開けば、出さない', async () => {
    start();
    const panel = begin('作業');
    ask();
    notice();
    panel.visible = true;
    await settle();
    expect(infos()).toEqual([]);
    expect(how()).toEqual(['seen']);
  });

  it('「いま」にその1件が出ていれば出さず、ほかの1件なら知らせる', async () => {
    start();
    run('openNow');
    const now = mock.panels.at(-1);
    now?.receive({ type: 'ready' });
    begin('前の作業');
    ask();
    await settle();
    expect(infos()).toEqual([]);
    begin('後の作業');
    ask('ls');
    await settle();
    expect(infos()).toEqual(['「後の作業」 操作の許可を待っている: Bash: ls（Claude Code・here）']);
    // 隠れた「いま」は、見えていない
    if (now !== undefined) now.visible = false;
    begin('その後の作業');
    ask('pwd');
    await settle();
    expect(infos()).toHaveLength(2);
  });

  it('隠れた「いま」に出ていても、見えてはいないので知らせる', async () => {
    start();
    run('openNow');
    const now = mock.panels.at(-1);
    if (now === undefined) throw new Error('「いま」が無い');
    now.receive({ type: 'ready' });
    now.visible = false;
    begin('作業');
    ask();
    await settle();
    expect(infos()).toHaveLength(1);
  });

  it('計画のタブが見えていれば出さない', async () => {
    start();
    const chat = begin('作業');
    cli.emit({ type: 'plan', requestId: 'p', markdown: '# 索引\n\n## 結論\n作る。' });
    expect(chat.visible).toBe(false);
    await settle();
    expect(infos()).toEqual([]);
    expect(how()).toEqual(['seen']);
  });

  it('知らせる前に答えた物は、出さずに記録だけを残す', async () => {
    start();
    const panel = begin('作業');
    ask();
    notice();
    const [id = ''] = readdirSync(root());
    const meta = JSON.parse(readFileSync(join(root(), id, 'meta.json'), 'utf8')) as {
      waiting: { itemId: string }[];
    };
    const itemId = meta.waiting[0]?.itemId;
    panel.receive({ type: 'answer', itemId, answer: { kind: 'permission', allow: true } });
    await settle();
    expect(infos()).toEqual([]);
    expect(how()).toEqual(['gone']);
  });
});

describe('落ちたウィンドウの会話の引き取り', () => {
  /** どのウィンドウも同じプロセスなので、引き取った後は元へ戻す。戻さないと、引き取った側まで落ちて見える。 */
  const die = () =>
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
  const restore = (id: string) => {
    const panel = new mock.FakePanel('agentSessions.chat', '');
    panel.visible = false;
    void mock.serializers
      .get('agentSessions.chat')
      ?.deserializeWebviewPanel(panel, { conversationId: id });
  };

  it('隠れたタブで開いていた会話を引き取っても、止まったことを1回知らせる', async () => {
    start();
    begin('落ちる作業');
    const [id = ''] = readdirSync(root());
    vi.clearAllTimers();
    start();
    restore(id);
    notice();
    const dead = die();
    vi.advanceTimersByTime(1_000);
    dead.mockRestore();
    await settle(TAKEOVER_MS);
    expect(warnings()).toEqual(['「落ちる作業」 止まった（Claude Code・here）']);
    expect(marks()).toHaveLength(1);
  });

  it('開き直したときに、一覧より先にタブが引き取っても知らせる', async () => {
    start();
    begin('落ちた作業');
    const [id = ''] = readdirSync(root());
    vi.clearAllTimers();
    const dead = die();
    start(() => {
      restore(id);
      dead.mockRestore();
    });
    await settle(TAKEOVER_MS);
    expect(warnings()).toEqual(['「落ちた作業」 止まった（Claude Code・here）']);
  });

  it('知らせた後に引き取っても、同じ停止をもう一度は知らせない', async () => {
    start();
    begin('落ちた作業');
    const [id = ''] = readdirSync(root());
    vi.clearAllTimers();
    const dead = die();
    start();
    await settle(TAKEOVER_MS);
    expect(warnings()).toHaveLength(1);
    restore(id);
    dead.mockRestore();
    await settle(TAKEOVER_MS);
    expect(warnings()).toHaveLength(1);
  });
});

describe('題の設定', () => {
  it.each([
    [undefined, '短い題'],
    [true, '短い題'],
    [false, '作業'],
  ])('autoTitleが%sなら、タブの名前は「%s」になる', async (value, title) => {
    mock.settings.set('autoTitle', value);
    onTestFinished(() => mock.settings.clear());
    cli.title = () => Promise.resolve('短い題');
    start();
    const panel = begin('作業', true);
    end();
    await settle();
    expect(panel.title).toBe(title);
  });

  it.each([
    [undefined, '作業'],
    [true, '短い題'],
  ])('旧版の自動命名がオフで、autoTitleが%sなら「%s」になる', async (value, title) => {
    mock.settings.set('agent.sessionAutoName.enabled', false);
    if (value !== undefined) mock.settings.set('autoTitle', value);
    onTestFinished(() => mock.settings.clear());
    cli.title = () => Promise.resolve('短い題');
    start();
    const panel = begin('作業', true);
    end();
    await settle();
    expect(panel.title).toBe(title);
  });
});

describe('まとめ方と押した先', () => {
  it('3秒以内に重なった分を、件数と名前を付けて1つにまとめる', async () => {
    start();
    begin('索引');
    ask();
    begin('検索');
    end();
    begin('整理');
    end();
    await settle();
    expect(infos()).toHaveLength(1);
    expect(infos()[0]).toMatch(/^操作の許可を待っている 1件、終わった 2件: 「/);
    for (const name of ['「索引」', '「検索」', '「整理」']) expect(infos()[0]).toContain(name);
    expect(new Set(marks().map(({ group }) => group)).size).toBe(1);
    expect(marks()).toHaveLength(3);
  });

  it('知らせる直前に起きた物も、同じ通知に入れる', () => {
    start();
    begin('索引');
    ask();
    notice();
    vi.advanceTimersByTime(GROUP_MS - 500);
    begin('検索');
    end();
    // フォルダーの変化で、記録を読み直させる
    vi.mocked(vscode.workspace.onDidChangeWorkspaceFolders).mock.calls.at(-1)?.[0](
      undefined as never,
    );
    vi.advanceTimersByTime(500);
    expect(infos()).toHaveLength(1);
    expect(infos()[0]).toMatch(/許可を待っている 1件、終わった 1件/);
  });

  it('3秒より離れた分は、別に知らせる', async () => {
    start();
    begin('索引');
    end();
    await settle();
    begin('検索');
    end();
    await settle();
    expect(infos()).toHaveLength(2);
  });

  const press = (label: string) =>
    vi.mocked(vscode.window.showInformationMessage).mockResolvedValue(label as never);
  it('要対応なら「いま」を、終わりなら会話を開く', async () => {
    start();
    press('「いま」で見る');
    begin('作業');
    ask();
    await settle();
    expect(mock.panels.at(-1)?.viewType).toBe('agentSessions.now');

    press('会話を開く');
    const panel = begin('次の作業');
    end();
    await settle();
    expect(panel.reveal).toHaveBeenCalled();
  });

  it('終わりが重なったら、会話を選ばせる', async () => {
    start();
    press('会話を選ぶ');
    begin('索引');
    end();
    begin('検索');
    end();
    await settle();
    expect(vscode.window.createQuickPick).toHaveBeenCalled();
  });

  it('押さなければ、何も開かない', async () => {
    start();
    begin('作業');
    ask();
    const count = mock.panels.length;
    await settle();
    expect(mock.panels).toHaveLength(count);
  });
});

describe('複数のウィンドウ', () => {
  const owners = () =>
    readdirSync(join(storage, 'v2', 'windows')).map(
      (name) =>
        JSON.parse(readFileSync(join(storage, 'v2', 'windows', name), 'utf8')) as {
          owner: string;
          focusedAt?: number;
        },
    );
  const focus = (index: number) => {
    vi.advanceTimersByTime(10);
    mock.focusListeners[index]?.({ focused: true });
  };
  const front = () => owners().sort((a, b) => (b.focusedAt ?? 0) - (a.focusedAt ?? 0))[0]?.owner;

  it.each([0, 1, 2])('3つ開いていても、最後に前へ出した%i番目だけが1回知らせる', async (index) => {
    start();
    start();
    start();
    focus((index + 1) % 3);
    focus(index);
    begin('作業');
    ask();
    await settle(TAKEOVER_MS);
    expect(infos()).toHaveLength(1);
    expect(marks().map(({ by }) => by)).toEqual([front()]);
  });

  it('ほかのウィンドウで会話が見えていても、前のウィンドウで見えていなければ知らせる', async () => {
    start();
    begin('作業', true);
    start();
    focus(1);
    ask();
    await settle();
    expect(infos()).toHaveLength(1);
  });

  /** 前に出ているのに、何も知らせないウィンドウを置く。 */
  function ghost(): void {
    const folder = join(storage, 'v2', 'windows');
    mkdirSync(folder, { recursive: true });
    const [mine] = readdirSync(folder);
    const mark = JSON.parse(readFileSync(join(folder, mine ?? ''), 'utf8')) as object;
    const place = { ...mark, owner: 'ghost', folders: [], focusedAt: Date.now() + 1_000 };
    writeFileSync(join(folder, 'ghost.json'), JSON.stringify(place));
  }

  it('前のウィンドウが知らせなければ、ほかのウィンドウが代わる', async () => {
    start();
    ghost();
    begin('作業');
    ask();
    await settle();
    expect(infos()).toEqual([]);
    ghost();
    await settle(TAKEOVER_MS);
    expect(infos()).toHaveLength(1);
  });

  it('代わるウィンドウで会話が見えていても、後ろのウィンドウなので知らせる', async () => {
    start();
    ghost();
    begin('作業', true);
    ask();
    vi.advanceTimersByTime(RECONCILE_MS + GROUP_MS);
    ghost();
    await settle(TAKEOVER_MS);
    expect(infos()).toHaveLength(1);
  });

  it('知らせないまま閉じた昔の終わりは、そのフォルダーを開いても知らせない', async () => {
    const close = start();
    begin('昔の作業');
    end();
    close();
    vi.advanceTimersByTime(60_000);
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/work/other') }];
    start();
    await settle();
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/work/here') }];
    start();
    await settle(TAKEOVER_MS);
    expect(infos()).toEqual([]);
  });

  it('待っている間に時計が戻っても、知らせる', () => {
    start();
    begin('作業');
    ask();
    notice();
    vi.setSystemTime(Date.now() - 3_600_000);
    vi.advanceTimersByTime(GROUP_MS);
    begin('次の作業');
    ask('ls');
    vi.advanceTimersByTime(RECONCILE_MS + GROUP_MS);
    expect(infos()).toHaveLength(2);
  });

  it('起動の後に時計が戻っても、その後の終わりを知らせる', () => {
    start();
    notice();
    vi.setSystemTime(Date.now() - 3_600_000);
    begin('作業');
    end();
    vi.advanceTimersByTime(RECONCILE_MS + GROUP_MS);
    expect(infos()).toHaveLength(1);
  });

  it('起動の後に時計が進んでも、その前の終わりを知らせる', () => {
    start();
    begin('作業');
    end();
    vi.setSystemTime(Date.now() + 3_600_000);
    vi.advanceTimersByTime(RECONCILE_MS + GROUP_MS);
    expect(infos()).toHaveLength(1);
  });

  it('時計が戻っても、昔の終わりは、そのフォルダーを開いたときに知らせない', async () => {
    const close = start();
    begin('昔の作業');
    end();
    close();
    vi.advanceTimersByTime(60_000);
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/work/other') }];
    start();
    await settle();
    vi.setSystemTime(Date.now() - 3_600_000);
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file('/work/here') }];
    begin('次の作業');
    await settle(TAKEOVER_MS);
    expect(infos()).toEqual([]);
  });

  it('まだ知らせていない応答なしは、後から開いて前に出たウィンドウがすぐ知らせる', async () => {
    start();
    ghost();
    begin('作業');
    vi.advanceTimersByTime(STALL_MS);
    start();
    vi.advanceTimersByTime(2_000);
    mock.focusListeners.at(-1)?.({ focused: true });
    expect(warnings()).toEqual([]);
    await settle();
    expect(warnings()).toEqual(['「作業」 応答が無い（Claude Code・here）']);
  });

  it('起動する前に終わっていた会話でも、続けた後の終わりは知らせる', async () => {
    start();
    const panel = begin('作業');
    end();
    await settle();
    expect(infos()).toHaveLength(1);
    start();
    mock.focusListeners.at(-1)?.({ focused: true });
    await settle();
    panel.receive({ type: 'send', text: '続き', cli: 'claude', mode: 'default', choice: {} });
    end();
    // 前からあるウィンドウが代わる前に、後から開いたウィンドウが出す
    await settle();
    expect(infos()).toHaveLength(2);
  });

  it('知らせた記録を残せなくても知らせ、理由を1回だけ出す', async () => {
    start();
    for (const name of ['作業', '次の作業']) {
      begin(name);
      for (const id of readdirSync(root())) writeFileSync(join(root(), id, 'notices'), '');
      ask();
      await settle();
    }
    expect(infos()).toHaveLength(2);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('知らせた記録を残せない');
  });

  it('代わるときに、前のウィンドウがこれからまとめる分は取らない', async () => {
    start();
    ghost();
    begin('前の作業');
    ask();
    vi.advanceTimersByTime(RECONCILE_MS + TAKEOVER_MS);
    ghost();
    begin('後の作業');
    ask('ls');
    notice();
    expect(infos()).toEqual([
      '「前の作業」 操作の許可を待っている: Bash: npm test（Claude Code・here）',
    ]);
  });

  it('起動し直しても、前に終わった物と知らせた物は出さず、待っている計画は知らせる', async () => {
    const close = start();
    begin('終わった作業');
    end();
    begin('計画の作業');
    cli.emit({ type: 'plan', requestId: 'p', markdown: '# 索引\n\n## 結論\n作る。' });
    // 知らせる前に閉じる
    close();
    start();
    await settle();
    expect(infos()).toEqual(['「計画の作業」 計画の承認を待っている: 索引（Claude Code・here）']);
    start();
    await settle(TAKEOVER_MS);
    expect(infos()).toHaveLength(1);
  });

  it('全部のウィンドウが落ちた後に開き直すと、止まった作業を知らせる', async () => {
    start();
    begin('落ちた作業');
    // 片付けをせずに、何も動かなくなる
    vi.clearAllTimers();
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    start();
    await settle(TAKEOVER_MS);
    expect(warnings()).toEqual(['「落ちた作業」 止まった（Claude Code・here）']);
  });

  it('作業中のウィンドウが落ちたら知らせ、普通に閉じたときは知らせない', async () => {
    const close = start();
    begin('閉じる作業');
    start();
    close();
    await settle();
    expect(warnings()).toEqual([]);

    begin('落ちる作業');
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    start();
    await settle(TAKEOVER_MS);
    expect(warnings().some((text) => text.includes('「落ちる作業」 止まった'))).toBe(true);
  });
});
