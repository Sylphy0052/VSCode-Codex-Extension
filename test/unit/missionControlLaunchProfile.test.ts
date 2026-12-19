import { describe, expect, it } from 'vitest';
import { listEndpointModels } from '../../src/localInference/endpointModels';
import {
  buildLaunchChoices,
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
  codexProfiles: [{ id: 'c1', name: '個人' }],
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

  it('一覧に無いidと、別のプロバイダーの一覧にだけあるidは断る', () => {
    expect(resolveLaunchSettings('claude', { profile: 'zzz' }, catalog)).toEqual({
      error: 'プロファイルが見つかりません',
    });
    expect(resolveLaunchSettings('codex', { profile: 'p1' }, catalog)).toEqual({
      error: 'プロファイルが見つかりません',
    });
    expect(resolveLaunchSettings('claude', { profile: 'c1' }, catalog)).toEqual({
      error: 'プロファイルが見つかりません',
    });
  });

  it('Codexは自分の一覧のidを通す。一覧が無ければ選べない', () => {
    expect(resolveLaunchSettings('codex', { profile: 'c1' }, catalog)).toMatchObject({
      profile: 'c1',
    });
    const without: LaunchCatalog = { ...catalog };
    delete without.codexProfiles;
    expect(resolveLaunchSettings('codex', { profile: 'c1' }, without)).toEqual({
      error: 'プロファイルが見つかりません',
    });
  });

  it('未指定なら従来どおりundefined', () => {
    expect(resolveLaunchSettings('claude', {}, catalog)).toBeUndefined();
  });
});

describe('起動時のローカルの推論先（Issue #2422）', () => {
  const endpoint = { id: 'gpu', label: 'GPUサーバー', baseUrl: 'http://127.0.0.1:11434' };
  const withLocal: LaunchCatalog = {
    ...catalog,
    current: {
      claude: { model: 'opus', effort: 'high', approval: 'default' },
      codex: { model: 'gpt-6.3-astra', effort: 'high', approval: 'on-request' },
    },
    localEndpoints: [endpoint],
  };
  const choice = { localEndpoint: 'gpu', localModel: 'gpt-oss:20b' };

  it.each([
    ['claude', 'default'],
    ['codex', 'on-request'],
  ] as const)(
    '%s: 推論先とモデルを実効値へ載せ、拡張機能の設定のmodelとeffortは使わない',
    (provider, approvalMode) => {
      const settings = parseLaunchSettings({ ...choice });
      expect(settings).toEqual(choice);
      expect(resolveLaunchSettings(provider, choice, withLocal)).toMatchObject({
        local: { endpointId: 'gpu', modelId: 'gpt-oss:20b' },
        model: 'gpt-oss:20b',
        effort: '',
        approvalMode,
      });
    },
  );

  it.each([
    ['モデルが未選択', 'claude', { localEndpoint: 'gpu' }],
    ['接続先が未選択', 'claude', { localModel: 'gpt-oss:20b' }],
    ['登録に無い接続先', 'claude', { ...choice, localEndpoint: 'gone' }],
    ['Codexでモデルが未選択', 'codex', { localEndpoint: 'gpu' }],
    ['Codexでプロファイルの同時指定', 'codex', { ...choice, profile: 'c1' }],
    ['modelの同時指定', 'claude', { ...choice, model: 'opus' }],
    ['プロファイルの同時指定', 'claude', { ...choice, profile: 'p1' }],
  ] as const)('%s なら断り、外部のモデルで起動しない', (_label, provider, settings) => {
    expect(resolveLaunchSettings(provider, settings, withLocal)).toEqual({
      error: expect.any(String),
    });
  });

  it('緩い承認方針は、ローカルの推論先でも断る', () => {
    expect(
      resolveLaunchSettings('claude', { ...choice, approval: 'bypassPermissions' }, withLocal),
    ).toHaveProperty('error');
  });

  it('接続先ごとにモデルを聞き、1件が止まっていても残りを出す', async () => {
    const down = { ...endpoint, id: 'down' };
    const listed = await listEndpointModels([endpoint, down], (target) => ({
      listInstalled: () =>
        Promise.resolve(
          target.id === 'down'
            ? { status: 'failed', message: '接続できません' }
            : {
                status: 'ok',
                data: [{ id: 'gpt-oss:20b', digest: 'd', sizeBytes: undefined }],
              },
        ),
      listRunning: () => Promise.resolve({ status: 'ok', data: [] }),
    }));
    const observedAt = expect.any(Number) as number;
    expect(listed).toEqual([
      {
        ...endpoint,
        models: [{ id: 'gpt-oss:20b', digest: 'd', status: 'installed' }],
        observedAt,
      },
      { ...down, models: [], error: '接続できません', observedAt },
    ]);
    expect(buildLaunchChoices(withLocal, {}, listed).localEndpoints).toEqual(listed);
    // 登録が無ければ選択欄を出さない
    expect(buildLaunchChoices(withLocal, {}, [])).not.toHaveProperty('localEndpoints');
  });
});
