import { describe, expect, it } from 'vitest';
import {
  parseLaunchSettings,
  resolveLaunchSettings,
  type LaunchCatalog,
} from '../../src/view/missionControlLaunchOptions';

const catalog: LaunchCatalog = {
  models: { codex: [], claude: [] },
  presets: [],
  baseline: { codexSandbox: '', codexApprovalMode: 'on-request', claudePermissionMode: 'default' },
  current: {
    codex: { model: '', effort: '', approval: 'on-request' },
    claude: { model: '', effort: '', approval: 'default' },
  },
  claudeProfiles: [{ id: 'p1', name: '仕事用' }],
};

describe('起動時のプロファイル（Issue #2427）', () => {
  it('parseは文字列のidを通し、空は未指定、制御文字は断る', () => {
    expect(parseLaunchSettings({ profile: 'p1' })).toEqual({ profile: 'p1' });
    expect(parseLaunchSettings({ profile: '' })).toEqual({});
    expect(parseLaunchSettings({ profile: 'a\nb' })).toBe('profileの指定が不正です');
    expect(parseLaunchSettings({ profile: 3 })).toBe('profileの指定が不正です');
  });

  it('profileだけの指定でも実効値を返し、idを載せる', () => {
    const resolved = resolveLaunchSettings('claude', { profile: 'p1' }, catalog);
    expect(resolved).toMatchObject({ profile: 'p1' });
  });

  it('一覧に無いidとClaude以外は断る', () => {
    expect(resolveLaunchSettings('claude', { profile: 'zzz' }, catalog)).toEqual({
      error: 'プロファイルが見つかりません',
    });
    expect(resolveLaunchSettings('codex', { profile: 'p1' }, catalog)).toEqual({
      error: 'プロファイルはClaude Codeでだけ選べます',
    });
  });

  it('未指定なら従来どおりundefined', () => {
    expect(resolveLaunchSettings('claude', {}, catalog)).toBeUndefined();
  });
});
