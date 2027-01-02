import { realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { withoutLinks } from '../../src/core/notices';
import { REDACTED } from '../../src/core/redact';
import { ConversationStore } from '../../src/core/store';
import { startApp } from '../../src/host/app';
import type { ToChat } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FakeProvider, temporaryDir } from './helpers';

const PAST = { ref: 'r1', title: 'ターミナルの会話', updatedAt: '2020-01-01T00:00:00.000Z' };
const FAILED = '$(warning) Claude Codeの前の会話を読めない';
let storage: string;
let cli: FakeProvider;
beforeEach(() => {
  vi.clearAllMocks();
  mock.panels.length = 0;
  mock.quickPicks.length = 0;
  storage = temporaryDir();
  mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(storage) }];
  cli = new FakeProvider();
  cli.past = [{ ...PAST, cwd: storage }];
  cli.talk = [{ kind: 'user', text: '前の依頼' }];
  const subscriptions: { dispose(): unknown }[] = [];
  onTestFinished(() => subscriptions.forEach((s) => s.dispose()));
  const context = {
    extensionUri: vscode.Uri.file('/ext'),
    globalState: new mock.FakeMemento(),
    globalStorageUri: vscode.Uri.file(storage),
    subscriptions,
  } as unknown as vscode.ExtensionContext;
  startApp(context, new Map([['claude', cli]]));
});

const settle = () => new Promise((done) => setTimeout(done, 5));
const run = (command: string): unknown =>
  vi
    .mocked(vscode.commands.registerCommand)
    .mock.calls.findLast(([name]) => name === command)?.[1]();
function pick(): mock.FakeQuickPick {
  run('agentSessions.openChat');
  const picker = mock.quickPicks.at(-1);
  if (picker === undefined) throw new Error('選ぶ画面が無い');
  return picker;
}
/** 選ぶ画面を出し、全部の一覧が届いてから、その行を選ぶ。 */
async function choose(label: string): Promise<mock.FakeQuickPick> {
  const picker = pick();
  await settle();
  picker.accept(label);
  await settle();
  return picker;
}
const chats = () => mock.panels.filter((p) => p.viewType === 'agentSessions.chat');
/** いちばん新しいタブと、開いたときに出たやり取り。 */
function shown() {
  const panel = chats().at(-1);
  if (panel === undefined) throw new Error('タブが無い');
  panel.receive({ type: 'ready' });
  const items = (panel.posted as ToChat[]).flatMap((m) => (m.type === 'reset' ? m.items : []));
  return { panel, texts: items.map((item) => 'text' in item && item.text) };
}
const send = (panel: mock.FakePanel, text: string): void =>
  panel.receive({ type: 'send', text, cli: 'claude', mode: 'default', choice: {} });

describe('CLIの履歴から開く', () => {
  it('CLIの側に残る会話を足して並べ、選ぶと前のやり取りから続けられる', async () => {
    run('agentSessions.newChat');
    send(shown().panel, '新しい依頼');
    const picker = pick();
    expect([picker.labels, picker.busy]).toEqual([['新しい依頼'], true]);
    await settle();
    expect(picker.busy).toBe(false);
    expect(picker.labels.slice(0, 2)).toEqual(['新しい依頼', 'ターミナルの会話']);
    expect(cli.listed).toEqual([[storage]]);
    picker.accept('ターミナルの会話');
    await settle();
    const { panel, texts } = shown();
    expect(texts).toEqual(['前の依頼']);
    send(panel, '続き');
    expect(cli.starts.at(-1)).toMatchObject({ resume: 'r1' });
    // 写した会話を、履歴の側にもう1回出さない
    const again = pick();
    await settle();
    expect(again.labels.filter((label) => label === 'ターミナルの会話')).toHaveLength(1);
  });

  it('読めない会話は、理由を出して開かない', async () => {
    const picker = pick();
    await settle();
    cli.pastError = new Error('形が変わった');
    picker.accept('ターミナルの会話');
    await settle();
    expect(mock.window.showErrorMessage).toHaveBeenCalledWith('前の会話を開けない: 形が変わった');
    expect(chats()).toEqual([]);
    expect(new ConversationStore(join(storage, 'v2')).list().conversations).toEqual([]);
  });

  it('一覧を読めないCLIは、0件にせず理由の行を出す', async () => {
    cli.pastError = new Error('EACCES');
    const picker = await choose(FAILED);
    expect(picker.items.find(({ label }) => label === FAILED)?.detail).toBe('EACCES');
    expect(picker.isHidden).toBe(false);
  });

  it.each([
    ['やめると開かない', { isLive: true }, undefined, 0],
    ['開くを選ぶと開く', { isLive: true }, '開く', 1],
    ['動いた直後も確かめる', { updatedAt: new Date().toISOString() }, undefined, 0],
  ])('ほかの画面で開いている会話は、先に確かめる。%s', async (_name, change, picked, count) => {
    cli.past = [{ ...PAST, cwd: storage, ...change }];
    mock.window.showWarningMessage.mockResolvedValueOnce(picked);
    await choose('ターミナルの会話');
    expect(mock.window.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(chats()).toHaveLength(count);
  });

  it('写しただけの会話がCLIの側で進んだら、写し直して開く', async () => {
    await choose('ターミナルの会話');
    chats().at(-1)?.dispose();
    cli.past = [{ ...PAST, cwd: storage, updatedAt: '2021-01-01T00:00:00.000Z' }];
    cli.talk = [...cli.talk, { kind: 'user', text: 'ターミナルでの続き' }];
    await choose('ターミナルの会話');
    expect(shown().texts).toEqual(['前の依頼', 'ターミナルでの続き']);
  });

  it('別のウィンドウが動かしている写しは、CLIの側で進んでも写し直さない', async () => {
    await choose('ターミナルの会話');
    chats().at(-1)?.dispose();
    const store = new ConversationStore(join(storage, 'v2'));
    const [copied] = store.list().conversations;
    if (copied === undefined) throw new Error('写しが無い');
    store.claimOwner(copied.id, 'other-window');
    cli.past = [{ ...PAST, cwd: storage, updatedAt: '2021-01-01T00:00:00.000Z' }];
    const picker = pick();
    await settle();
    const rows = picker.items.filter(({ label }) => label === 'ターミナルの会話');
    expect(rows.map(({ description }) => description)).toEqual([
      expect.stringContaining('別のウィンドウ'),
    ]);
  });

  /** CLIの履歴から開いて続けた後、閉じる。 */
  async function continued(): Promise<void> {
    await choose('ターミナルの会話');
    const { panel } = shown();
    send(panel, '続き');
    cli.emit({ type: 'end', interrupted: false });
    panel.active = true;
    await run('agentSessions.closeChat');
  }

  it('ここで続けた会話も、ほかの画面で開いていれば、先に確かめる', async () => {
    await continued();
    cli.past = [{ ...PAST, cwd: storage, isLive: true }];
    const count = chats().length;
    const picker = await choose('ターミナルの会話');
    expect(picker.items.find(({ label }) => label === 'ターミナルの会話')?.description).toContain(
      'ほかで開いている',
    );
    expect(mock.window.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(chats()).toHaveLength(count);
  });

  it('写しただけの会話も、CLIの側で動いた直後なら、先に確かめる', async () => {
    cli.past = [{ ...PAST, cwd: storage, updatedAt: new Date().toISOString() }];
    mock.window.showWarningMessage.mockResolvedValueOnce('開く');
    await choose('ターミナルの会話');
    chats().at(-1)?.dispose();
    const count = chats().length;
    await choose('ターミナルの会話');
    expect(mock.window.showWarningMessage).toHaveBeenCalledTimes(2);
    expect(chats()).toHaveLength(count);
  });

  it('CLIの一覧が届く前に選んでも、届くのを待って、開いているかと続きの有無を確かめる', async () => {
    await choose('ターミナルの会話');
    chats().at(-1)?.dispose();
    const count = chats().length;
    cli.past = [{ ...PAST, cwd: storage, isLive: true }];
    pick().accept('ターミナルの会話');
    await settle();
    expect(mock.window.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(chats()).toHaveLength(count);
    cli.past = [{ ...PAST, cwd: storage, updatedAt: '2021-01-01T00:00:00.000Z' }];
    cli.talk = [...cli.talk, { kind: 'user', text: 'ターミナルでの続き' }];
    pick().accept('ターミナルの会話');
    await settle();
    expect(shown().texts).toEqual(['前の依頼', 'ターミナルでの続き']);
  });

  it('CLIの一覧がいつまでも届かなければ、5秒で待つのをやめて開く', async () => {
    await choose('ターミナルの会話');
    chats().at(-1)?.dispose();
    const count = chats().length;
    vi.spyOn(cli, 'listPast').mockReturnValue(new Promise(() => undefined));
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    pick().accept('ターミナルの会話');
    await vi.advanceTimersByTimeAsync(4_900);
    expect(chats()).toHaveLength(count);
    await vi.advanceTimersByTimeAsync(200);
    expect(chats()).toHaveLength(count + 1);
  });

  it('ここで続けた会話がCLIの側で進んだら、続きがそちらにあると出す', async () => {
    await continued();
    const detail = async (updatedAt: string) => {
      cli.past = [{ ...PAST, cwd: storage, updatedAt }];
      const picker = pick();
      await settle();
      return picker.items.find(({ label }) => label === 'ターミナルの会話')?.detail;
    };
    expect(await detail(new Date().toISOString())).not.toContain('CLIの側');
    expect(await detail('2100-01-01T00:00:00.000Z')).toContain('CLIの側にだけある');
  });

  it('CLIが返したモデルと権限を、画面へ渡す', async () => {
    await choose('ターミナルの会話');
    const { panel } = shown();
    send(panel, '続き');
    cli.emit({ type: 'profile', model: 'm1', permission: 'plan' });
    panel.receive({ type: 'ready' });
    expect((panel.posted as ToChat[]).findLast((m) => m.type === 'reset')?.meta.profile).toEqual({
      ...{ model: 'm1', permission: 'plan' },
    });
  });

  it('CLIが返した残量を、画面へ渡す', async () => {
    await choose('ターミナルの会話');
    const { panel } = shown();
    send(panel, '続き');
    cli.emit({ type: 'context', used: 10, max: 100 });
    panel.receive({ type: 'ready' });
    const reset = (panel.posted as ToChat[]).findLast((m) => m.type === 'reset');
    expect(reset?.meta.context).toEqual({ used: 10, max: 100 });
  });

  it('1つも出せないとき、読めなかったのか、無いのかを分けて言う', async () => {
    cli.past = [];
    cli.pastError = new Error('token=abcdefghijklmnop1234 で断られた');
    const picker = pick();
    await settle();
    expect(picker.placeholder).toBe('読めた範囲に、このフォルダーの会話は無い');
    expect(picker.items.find(({ label }) => label === FAILED)?.detail).toBe(
      `token=${withoutLinks(REDACTED)} で断られた`,
    );
  });

  it('リンクで開いたフォルダーでは、たどった先の名前でも探し、同じ会話として扱う', async () => {
    const link = join(temporaryDir(), 'link');
    symlinkSync(storage, link);
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(link) }];
    cli.past = [{ ...PAST, cwd: realpathSync(storage) }];
    await choose('ターミナルの会話');
    expect(cli.listed.at(-1)).toEqual([link, realpathSync(storage)]);
    const { conversations } = new ConversationStore(join(storage, 'v2')).list();
    expect(conversations.map(({ cwd }) => cwd)).toEqual([link]);
  });
});
