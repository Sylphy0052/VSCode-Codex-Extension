import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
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
  panel.receive({ type: 'send', text, cli: 'claude', mode: 'default' });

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
});
