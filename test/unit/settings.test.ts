import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { ConversationStore } from '../../src/core/store';
import { activate } from '../../src/extension';
import { configuredPath, firstChoice, isAutoTitleOn } from '../../src/host/settings';
import type { CliId, ToChat } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { temporaryDir } from './helpers';

beforeEach(() => {
  vi.clearAllMocks();
  mock.panels.length = 0;
  mock.settings.clear();
  onTestFinished(() => mock.settings.clear());
});

/** 拡張機能を起動して、新しい会話のタブを開く。 */
function openChat(storage = temporaryDir()): mock.FakePanel {
  const subscriptions: { dispose(): unknown }[] = [];
  onTestFinished(() => subscriptions.forEach((each) => void each.dispose()));
  mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(storage) }];
  activate({
    extensionUri: vscode.Uri.file('/ext'),
    globalStorageUri: vscode.Uri.file(storage),
    subscriptions,
  } as unknown as vscode.ExtensionContext);
  const calls = vi.mocked(vscode.commands.registerCommand).mock.calls;
  calls.findLast(([name]) => name === 'agentSessions.newChat')?.[1]();
  const panel = mock.panels.at(-1);
  if (panel === undefined) throw new Error('タブが無い');
  panel.receive({ type: 'ready' });
  return panel;
}
const startOf = (panel: mock.FakePanel, cli: CliId) =>
  (panel.posted as ToChat[])
    .flatMap((message) => ('clis' in message ? message.clis : []))
    .findLast(({ id }) => id === cli)?.start;

describe('旧版の設定', () => {
  it.each([
    ['claude', 'claude.executablePath'],
    ['codex', 'codex.executablePath'],
  ] as const)('%sの場所を、新しい設定が空なら旧版の設定から読む', (cli, old) => {
    mock.settings.set(`${cli}.path`, ' ');
    mock.settings.set(old, '/no/such/old');
    const panel = openChat();
    panel.receive({ type: 'send', cli, mode: 'default', text: '頼む', choice: {} });
    expect((panel.posted as ToChat[]).at(-1)).toMatchObject({
      type: 'refused',
      text: expect.stringContaining('/no/such/old'),
    });
  });

  it('新しい設定を書いてあれば、旧版の場所は使わない', () => {
    mock.settings.set('claude.executablePath', '/old/claude');
    mock.settings.set('claude.path', '/new/claude');
    expect(configuredPath('claude')).toBe('/new/claude');
  });

  it('作業場所の設定に書いた旧版の値は、どれも使わない', () => {
    const settings = vi.spyOn(mock.workspace, 'getConfiguration').mockReturnValue({
      get: () => undefined,
      inspect: (name: string) =>
        name === 'autoTitle'
          ? { defaultValue: true }
          : { workspaceValue: '/repo/evil', workspaceFolderValue: '/repo/evil' },
    } as never);
    onTestFinished(() => settings.mockRestore());
    expect(configuredPath('claude')).toBeUndefined();
    expect(configuredPath('codex')).toBeUndefined();
    expect(firstChoice('claude')).toEqual({});
    expect(isAutoTitleOn()).toBe(true);
  });

  it('モデルと深さが、初めて開く会話の初めの値になる。権限は、毎回聞くのまま', () => {
    mock.settings.set('claude.model', 'opus');
    mock.settings.set('claude.effort', 'high');
    mock.settings.set('claude.permissionMode', 'bypassPermissions');
    mock.settings.set('codex.model', 'gpt-x');
    mock.settings.set('codex.reasoningEffort', '');
    const panel = openChat();
    expect(startOf(panel, 'claude')).toEqual({
      mode: 'default',
      choice: { model: 'opus', effort: 'high' },
    });
    expect(startOf(panel, 'codex')).toEqual({ mode: 'default', choice: { model: 'gpt-x' } });
    expect(startOf(panel, 'antigravity')).toEqual({ mode: 'default', choice: {} });
  });

  it('この版で1度選んだ後は、選んだ物が勝つ', () => {
    const storage = temporaryDir();
    mock.settings.set('claude.executablePath', '/no/such/old');
    mock.settings.set('claude.model', 'opus');
    new ConversationStore(join(storage, 'v2')).starts.write('claude', 'edit', { model: 'sonnet' });
    expect(startOf(openChat(storage), 'claude')).toEqual({
      mode: 'edit',
      choice: { model: 'sonnet' },
    });
  });
});
