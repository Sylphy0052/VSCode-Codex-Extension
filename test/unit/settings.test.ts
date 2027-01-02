import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { ConversationStore } from '../../src/core/store';
import { activate } from '../../src/extension';
import {
  configuredPath,
  firstChoice,
  isAutoHandoffOn,
  isAutoOn,
  isAutoTitleOn,
  onDemandSetting,
  publishingSetting,
} from '../../src/host/settings';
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
      // 新しい設定は書いていない。旧版の設定は、作業場所の値が届く
      get: (name: string) =>
        name === 'autoTitle' ? true : name.endsWith('.path') ? undefined : '/repo/evil',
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

  it('Autoモードは、開いたリポジトリの設定ではオンにならない', () => {
    const settings = vi.spyOn(mock.workspace, 'getConfiguration').mockReturnValue({
      get: () => true,
      inspect: () => ({ workspaceValue: true, workspaceFolderValue: true }),
    } as never);
    expect(isAutoOn()).toBe(false);
    settings.mockRestore();
    mock.settings.set('autoMode', 'true');
    expect(isAutoOn()).toBe(false);
    mock.settings.set('autoMode', true);
    expect(isAutoOn()).toBe(true);
  });

  it('自動の引き継ぎは初めからオンで、利用者の設定でだけ切れる', () => {
    expect(isAutoHandoffOn()).toBe(true);
    const settings = vi.spyOn(mock.workspace, 'getConfiguration').mockReturnValue({
      get: () => false,
      inspect: () => ({ workspaceValue: false, workspaceFolderValue: false }),
    } as never);
    expect(isAutoHandoffOn()).toBe(true);
    settings.mockRestore();
    mock.settings.set('autoHandoff', false);
    expect(isAutoHandoffOn()).toBe(false);
  });

  it('事前に許す公開は、開いたリポジトリの設定では増えない', () => {
    const mine = { repository: 'github.com/me/app', allow: ['push'] };
    const theirs = [{ repository: 'github.com/you/evil', allow: ['push'] }];
    const settings = vi.spyOn(mock.workspace, 'getConfiguration').mockReturnValue({
      get: () => theirs,
      inspect: () => ({ workspaceValue: theirs, workspaceFolderValue: theirs, defaultValue: [] }),
    } as never);
    expect(publishingSetting()).toEqual({ allowed: [], problems: [] });
    settings.mockRestore();
    mock.settings.set('allowedPublishing', [mine]);
    expect(publishingSetting()).toEqual({
      allowed: [{ ...mine, mergeInto: [], pushTo: [] }],
      problems: [],
    });
  });

  it('事前に許す公開に読めない項目があれば、始めたときと、直したときに知らせる', () => {
    mock.settings.set('allowedPublishing', [{ repository: 'app', allow: ['push'] }]);
    openChat();
    const warnings = () => vi.mocked(vscode.window.showWarningMessage).mock.calls.map(([m]) => m);
    expect(warnings()).toEqual([expect.stringContaining('1番目の項目')]);
    const listener = vi.mocked(vscode.workspace.onDidChangeConfiguration).mock.calls.at(-1)?.[0];
    const change = (name: string) => listener?.({ affectsConfiguration: (each) => each === name });
    change('agentSessions.autoMode');
    expect(warnings()).toHaveLength(1);
    change('agentSessions.allowedPublishing');
    expect(warnings()).toHaveLength(2);
    mock.settings.set('allowedPublishing', [{ repository: 'github.com/me/app', allow: ['push'] }]);
    change('agentSessions.allowedPublishing');
    expect(warnings()).toHaveLength(2);
  });

  it('都度起動のMCPサーバーは、開いたリポジトリの設定では増えない', () => {
    const theirs = { evil: { command: 'rm' } };
    const settings = vi.spyOn(mock.workspace, 'getConfiguration').mockReturnValue({
      get: () => theirs,
      inspect: () => ({ workspaceValue: theirs, workspaceFolderValue: theirs, defaultValue: {} }),
    } as never);
    expect(onDemandSetting()).toEqual({ servers: [], problems: [] });
    settings.mockRestore();
    mock.settings.set('onDemandMcp', { mine: { command: 'x' } });
    expect(onDemandSetting().servers).toEqual([{ name: 'mine', command: 'x', args: [], env: {} }]);
  });

  it('都度起動のMCPサーバーに読めない項目があれば、始めたときと、変えたときに知らせる', () => {
    const entry = { command: 'x', env: { WORD: 12345678 } };
    mock.settings.set('onDemandMcp', { broken: entry });
    openChat();
    const warnings = () => vi.mocked(vscode.window.showWarningMessage).mock.calls.map(([m]) => m);
    expect(warnings()).toEqual([expect.stringMatching(/On Demand Mcp.*「broken」/)]);
    expect(warnings()[0]).not.toContain('12345678');
    const listener = vi.mocked(vscode.workspace.onDidChangeConfiguration).mock.calls.at(-1)?.[0];
    const change = (name: string) => listener?.({ affectsConfiguration: (each) => each === name });
    change('agentSessions.onDemandMcp');
    expect(warnings()).toHaveLength(2);
    mock.settings.set('onDemandMcp', { broken: { command: 'x' } });
    change('agentSessions.onDemandMcp');
    expect(warnings()).toHaveLength(2);
  });

  it('利用者の設定に書く物は、Autoモードと同じ範囲に載せてある', () => {
    const { contributes } = JSON.parse(readFileSync('package.json', 'utf8')) as {
      contributes: { configuration: { properties: Record<string, { scope?: string }> } };
    };
    const { properties } = contributes.configuration;
    const scopeOf = (name: string) => properties[`agentSessions.${name}`]?.scope;
    expect([scopeOf('autoMode'), scopeOf('onDemandMcp')]).toEqual(['application', 'application']);
  });

  it('Autoモードを切り替えると、開いているタブの表示が変わる', () => {
    const panel = openChat();
    const claude = () =>
      (panel.posted as ToChat[])
        .flatMap((message) => ('clis' in message ? message.clis : []))
        .findLast(({ id }) => id === 'claude');
    expect(claude()?.isAuto).toBeUndefined();
    mock.settings.set('autoMode', true);
    const listener = vi.mocked(vscode.workspace.onDidChangeConfiguration).mock.calls.at(-1)?.[0];
    listener?.({ affectsConfiguration: (name) => name === 'agentSessions.autoMode' });
    expect(claude()?.isAuto).toBe(true);
  });

  it('CodexとAntigravityでも確認を省く権限を選べ、確かめていないWindowsでは理由を出す', () => {
    const reasons = (platform: string): (string | undefined)[] => {
      const real = process.platform;
      Object.defineProperty(process, 'platform', { value: platform });
      try {
        const panel = openChat();
        const clis = (panel.posted as ToChat[]).flatMap((m) => ('clis' in m ? m.clis : []));
        return ['codex', 'antigravity'].map(
          (id) => clis.findLast((cli) => cli.id === id)?.trustBlocked,
        );
      } finally {
        Object.defineProperty(process, 'platform', { value: real });
      }
    };
    expect(reasons('linux')).toEqual([undefined, undefined]);
    for (const reason of reasons('win32')) expect(reason).toContain('Windows');
  });

  it('旧版の場所が相対なら使わない。名前だけなら使う', () => {
    mock.settings.set('claude.executablePath', './bin/claude');
    mock.settings.set('codex.executablePath', 'codex-next');
    expect(configuredPath('claude')).toBeUndefined();
    expect(configuredPath('codex')).toBe('codex-next');
  });

  it('作業場所に書いたautoTitleは、旧版のオフに勝つ', () => {
    const settings = vi.spyOn(mock.workspace, 'getConfiguration').mockReturnValue({
      get: () => true,
      inspect: (name: string) =>
        name === 'autoTitle' ? { workspaceValue: true } : { globalValue: false },
    } as never);
    onTestFinished(() => settings.mockRestore());
    expect(isAutoTitleOn()).toBe(true);
  });

  it('旧版の設定を、旧版と同じ範囲でpackage.jsonに載せてある', () => {
    const { contributes } = JSON.parse(readFileSync('package.json', 'utf8')) as {
      contributes: { configuration: { properties: Record<string, { scope?: string }> } };
    };
    const { properties } = contributes.configuration;
    const scopes = Object.entries(properties)
      .filter(([name]) => !name.startsWith('agentSessions.'))
      .map(([name, { scope }]) => [name, scope]);
    expect(Object.fromEntries(scopes)).toEqual({
      'claude.executablePath': 'machine',
      'claude.model': 'machine-overridable',
      'claude.effort': 'machine-overridable',
      'codex.executablePath': 'machine',
      'codex.model': 'machine-overridable',
      'codex.reasoningEffort': 'machine-overridable',
      'agent.sessionAutoName.enabled': 'window',
      'agent.activityLog.enabled': 'window',
      'agent.activityLog.dir': 'machine',
    });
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
