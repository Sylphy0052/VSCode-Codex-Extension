import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { previewPreset, type LaunchCatalog } from '../../src/view/missionControlLaunchOptions';
import { openSettingSource } from '../../src/view/missionControlLauncher';
import { launchConfigKey } from '../../src/view/missionControlSettings';
import type { MissionControlLauncherDeps } from '../../src/view/missionControlLauncher';
import {
  explainSetting,
  HIDDEN_SETTING_VALUE,
  openTargetFor,
  parseSettingSourceRequest,
} from '../../src/view/settingOrigin';
import { __mock } from '../mocks/vscode';
import type { McPresetRow } from '../../src/webview/missionControl/protocol';

function catalog(layers: { workspace?: string; user?: string; preset?: string }): LaunchCatalog {
  // 拡張機能の設定（get()の結果）は層の最上位と同じになる
  const effective = layers.workspace ?? layers.user ?? 'opus';
  return {
    models: { claude: [], codex: [] },
    presets: [
      {
        provider: 'claude',
        name: 'p',
        model: layers.preset ?? '',
        effort: '',
        approvalMode: '',
        sandbox: '',
        workingDirectory: '',
      },
    ],
    current: {
      claude: { model: effective, effort: 'medium', approval: '' },
      codex: { model: '', effort: '', approval: '' },
    },
    baseline: { claudePermissionMode: '', codexSandbox: '', codexApprovalMode: '' },
    settingLayers: {
      claude: {
        model: { default: 'opus', user: layers.user, workspace: layers.workspace, machine: false },
      },
    },
  };
}

function modelRow(c: LaunchCatalog, model?: string): McPresetRow {
  const result = previewPreset('p', model === undefined ? {} : { model }, 'claude', c);
  if ('error' in result) throw new Error(result.error);
  const row = result.preview.rows.find((r) => r.key === 'model');
  if (row === undefined) throw new Error('model行が無い');
  return row;
}

describe('設定値がどこで決まったか（#2405）', () => {
  it('上位の指定を外すと次に有効な層へ戻る', () => {
    const layers = { workspace: 'sonnet', user: 'haiku', preset: 'opus' };
    expect(modelRow(catalog(layers), 'sonnet').winner).toBe('conversation');
    expect(modelRow(catalog(layers)).winner).toBe('preset');
    const withoutPreset = modelRow(catalog({ workspace: 'sonnet', user: 'haiku' }));
    expect(withoutPreset).toMatchObject({ winner: 'workspace', effective: 'sonnet' });
    const withoutWorkspace = modelRow(catalog({ user: 'haiku' }));
    expect(withoutWorkspace).toMatchObject({ winner: 'user', effective: 'haiku' });
    expect(modelRow(catalog({}))).toMatchObject({ winner: 'default', effective: 'opus' });
  });

  it('値が同じでも採用元が変わればrevisionが変わる', () => {
    const both = previewPreset('p', {}, 'claude', catalog({ workspace: 'sonnet', user: 'sonnet' }));
    const userOnly = previewPreset('p', {}, 'claude', catalog({ user: 'sonnet' }));
    if ('error' in both || 'error' in userOnly) throw new Error('error');
    const model = (rows: McPresetRow[]) => rows.find((r) => r.key === 'model');
    expect(model(both.preview.rows)?.effective).toBe(model(userOnly.preview.rows)?.effective);
    expect(model(both.preview.rows)?.winner).toBe('workspace');
    expect(model(userOnly.preview.rows)?.winner).toBe('user');
    expect(both.preview.revision).not.toBe(userOnly.preview.revision);
    const sources = model(both.preview.rows)?.sources ?? [];
    expect(sources.find((s) => s.origin === 'user')).toMatchObject({ state: 'shadowed' });
  });

  it('machineスコープのワークスペースの値は無視として示す', () => {
    const explained = explainSetting('approvalMode', {
      provider: 'codex',
      row: { requested: '', effective: 'on-request', reason: '', source: '拡張機能' },
      layers: { default: '', user: 'on-request', workspace: 'never', machine: true },
    });
    expect(explained.winner).toBe('user');
    expect(explained.orderedSources.find((s) => s.origin === 'workspace')).toMatchObject({
      state: 'ignored',
      note: expect.stringContaining('machine'),
    });
  });

  it('採用されなかった上位の層は行の理由付きで無視になる', () => {
    const explained = explainSetting('model', {
      provider: 'claude',
      row: {
        requested: 'x',
        effective: 'sonnet',
        reason: '追加の起動引数で上書き',
        source: 'claude.additionalArgs',
      },
      additionalArgs: 'sonnet',
      extension: 'opus',
    });
    expect(explained.winner).toBe('additionalArgs');
    expect(explained.orderedSources.map((s) => [s.origin, s.state])).toEqual([
      ['additionalArgs', 'winner'],
      ['conversation', 'unset'],
      ['preset', 'shadowed'],
      ['extension', 'shadowed'],
      ['cliConfig', 'unset'],
      ['cliDefault', 'unset'],
    ]);
  });

  it('値はトークンらしい文字列を伏せる', () => {
    const token = 'sk-' + 'a'.repeat(40);
    const explained = explainSetting('model', {
      provider: 'codex',
      row: { requested: token, effective: '', reason: '値が不正', source: 'CLIの設定' },
    });
    expect(explained.winner).toBe('cliDefault');
    const preset = explained.orderedSources.find((s) => s.origin === 'preset');
    expect(preset?.state).toBe('ignored');
    expect(preset?.value).not.toContain(token);
  });

  it('採用元を開く指定は許可した値だけ通す', () => {
    expect(parseSettingSourceRequest({ provider: 'claude', key: 'model', origin: 'user' })).toEqual(
      { provider: 'claude', key: 'model', origin: 'user' },
    );
    expect(
      parseSettingSourceRequest({ provider: 'claude', key: '../x', origin: 'user' }),
    ).toBeUndefined();
    expect(
      parseSettingSourceRequest({ provider: 'gemini', key: 'model', origin: 'user' }),
    ).toBeUndefined();
  });
});

describe('採用経路の境界（#2405）', () => {
  it('未適用の行はどの層も採らず、値のある層を無視として示す', () => {
    const explained = explainSetting('sandbox', {
      provider: 'claude',
      row: { requested: 'read-only', effective: '指定なし', reason: '', source: '未適用' },
    });
    expect(explained.winner).toBeUndefined();
    expect(explained.orderedSources.find((s) => s.origin === 'preset')).toMatchObject({
      state: 'ignored',
      note: '未適用',
    });
  });

  it('作業ディレクトリは起動先が採用され、プリセットは下位になる', () => {
    const explained = explainSetting('workingDirectory', {
      provider: 'codex',
      row: {
        requested: '/a',
        effective: '/b',
        reason: '起動先で上書き',
        source: 'Mission Control',
      },
    });
    expect(explained.orderedSources.map((s) => [s.origin, s.state])).toEqual([
      ['launchTarget', 'winner'],
      ['preset', 'shadowed'],
    ]);
  });

  it('Codexのターン設定が採用されると下の層は下位になる', () => {
    const explained = explainSetting('approvalMode', {
      provider: 'codex',
      row: {
        requested: 'untrusted',
        effective: 'never',
        reason: '承認とサンドボックスの無効化で上書き',
        source: 'Codexのターン設定',
      },
      turnOverride: 'never',
      layers: { default: '', user: 'on-request', workspace: '', machine: true },
    });
    expect(explained.winner).toBe('turnOverride');
    expect(explained.orderedSources.find((s) => s.origin === 'user')?.state).toBe('shadowed');
    expect(explained.orderedSources.find((s) => s.origin === 'workspace')?.state).toBe('unset');
  });

  it('層の値と実効値が違う（権限制約で丸めた）ときは層を採用元にしない', () => {
    const explained = explainSetting('approvalMode', {
      provider: 'codex',
      row: {
        requested: 'never',
        effective: 'untrusted',
        reason: '拡張機能の権限制約',
        source: '拡張機能',
      },
      layers: { default: '', user: 'on-request', machine: true },
    });
    expect(explained.winner).toBeUndefined();
  });

  it('文字列以外が書かれた層は無効として示す', () => {
    const explained = explainSetting('model', {
      provider: 'claude',
      row: { requested: '', effective: 'opus', reason: '', source: '拡張機能' },
      layers: { default: 'opus', machine: false, invalid: ['user'] },
    });
    expect(explained.winner).toBe('default');
    expect(explained.orderedSources.find((s) => s.origin === 'user')).toMatchObject({
      state: 'ignored',
      note: expect.stringContaining('文字列以外'),
    });
  });

  it('名前らしくない値は伏せる', () => {
    const explained = explainSetting('model', {
      provider: 'claude',
      row: { requested: 'a b c', effective: 'sonnet', reason: '', source: 'claude.additionalArgs' },
      additionalArgs: 'sonnet',
    });
    expect(explained.orderedSources.find((s) => s.origin === 'preset')?.value).toBe(
      HIDDEN_SETTING_VALUE,
    );
    expect(explained.maskedValue).toBe('sonnet');
  });

  it('開ける層の許可表', () => {
    expect(openTargetFor('claude', 'sandbox', 'user')).toBeUndefined();
    expect(openTargetFor('codex', 'model', 'additionalArgs')).toBeUndefined();
    expect(openTargetFor('claude', 'model', 'turnOverride')).toBeUndefined();
    expect(openTargetFor('codex', 'workingDirectory', 'cliConfig')).toBeUndefined();
    expect(openTargetFor('codex', 'model', 'conversation')).toBeUndefined();
    expect(openTargetFor('codex', 'effort', 'workspace')).toBe('codex.reasoningEffort');
  });

  it('採用元を開く指定は不正なoriginと文字列以外を断る', () => {
    expect(
      parseSettingSourceRequest({ provider: 'codex', key: 'model', origin: 'shell' }),
    ).toBeUndefined();
    expect(
      parseSettingSourceRequest({ provider: 'codex', key: 1, origin: 'user' }),
    ).toBeUndefined();
  });
});

describe('採用元を開く（#2405）', () => {
  const warnings: string[] = [];
  const deps = (files?: { claude: string; codex: string }): MissionControlLauncherDeps =>
    ({
      ...(files ? { settingFiles: () => files } : {}),
      log: { warn: (m: string) => warnings.push(m), info: () => undefined },
    }) as unknown as MissionControlLauncherDeps;
  beforeEach(() => {
    __mock.reset();
    warnings.length = 0;
  });

  it('ユーザー設定は設定画面をキーで開く', async () => {
    expect(await openSettingSource(deps(), 'codex', 'model', 'user')).toBeUndefined();
    expect(__mock.executedCommands).toEqual(['workbench.action.openSettings']);
  });

  it('ワークスペースが無ければワークスペース設定を開かない', async () => {
    __mock.clearWorkspaceFolder();
    expect(await openSettingSource(deps(), 'codex', 'model', 'workspace')).toContain(
      'ワークスペース',
    );
    expect(__mock.executedCommands).toEqual([]);
    __mock.setWorkspaceFolder('/w');
    expect(await openSettingSource(deps(), 'codex', 'model', 'workspace')).toBeUndefined();
    expect(__mock.executedCommands).toEqual(['workbench.action.openWorkspaceSettings']);
  });

  it('設定ファイルはホストが持つパスだけを開き、場所が分からなければ断る', async () => {
    expect(await openSettingSource(deps(), 'claude', 'model', 'cliConfig')).toContain('場所');
    const files = { claude: '/h/.claude/settings.json', codex: '/h/.codex/config.toml' };
    expect(await openSettingSource(deps(files), 'codex', 'model', 'cliConfig')).toBeUndefined();
    expect(__mock.openedTextDocumentPaths).toEqual(['/h/.codex/config.toml']);
  });

  it('開けない層は断る', async () => {
    expect(await openSettingSource(deps(), 'codex', 'model', 'conversation')).toContain(
      '開けません',
    );
  });
});

describe('起動値の照合キー（#2405）', () => {
  it('設定値とCLIの設定ファイルの更新で変わる', () => {
    __mock.reset();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setting-origin-'));
    try {
      const file = path.join(dir, 'config.toml');
      fs.writeFileSync(file, 'model = "a"\n');
      fs.utimesSync(file, 1, 1);
      const first = launchConfigKey([file]);
      expect(launchConfigKey([file])).toBe(first);
      fs.utimesSync(file, 2, 2);
      const touched = launchConfigKey([file]);
      expect(touched).not.toBe(first);
      __mock.setConfig('codex', { model: 'gpt-5.4' });
      expect(launchConfigKey([file])).not.toBe(touched);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
