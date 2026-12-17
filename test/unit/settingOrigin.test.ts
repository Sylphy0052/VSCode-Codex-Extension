import { describe, expect, it } from 'vitest';
import { previewPreset, type LaunchCatalog } from '../../src/view/missionControlLaunchOptions';
import { explainSetting, parseSettingSourceRequest } from '../../src/view/settingOrigin';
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
