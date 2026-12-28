import { describe, expect, it, vi } from 'vitest';
import { buildClaudeStreamArgs } from '../../src/claude/argvBuilder';
import type { ModelInfo } from '../../src/codex/modelCatalog';
import { parseSessionPresets } from '../../src/sessionPresets';
import {
  previewPreset,
  resolveLaunchSettings,
  type LaunchCatalog,
} from '../../src/view/missionControlLaunchOptions';
import { createMissionControlLauncher } from '../../src/view/missionControlLauncher';

function catalog(provider: 'claude' | 'codex'): LaunchCatalog {
  const current = { model: '', effort: '', approval: '' };
  return {
    models: { claude: [], codex: [] },
    presets: [
      {
        provider,
        name: 'p',
        model: provider === 'claude' ? 'sonnet' : 'gpt-5.4',
        effort: 'invalid',
        approvalMode: provider === 'claude' ? 'acceptEdits' : 'never',
        sandbox: provider === 'claude' ? 'read-only' : 'danger-full-access',
        workingDirectory: '',
      },
    ],
    current: { claude: current, codex: current },
    baseline: {
      claudePermissionMode: 'plan',
      codexSandbox: 'read-only',
      codexApprovalMode: 'untrusted',
    },
  };
}

describe('起動前のプリセット確認（#2394）', () => {
  it('Claudeの未対応項目・不正値・権限制約を起動引数と照合する', () => {
    const resolved = previewPreset('p', {}, 'claude', catalog('claude'));
    if ('error' in resolved) throw new Error(resolved.error);
    expect(resolved.preview.rows).toMatchObject([
      { key: 'model', effective: 'sonnet', reason: '' },
      { key: 'effort', effective: '', reason: '値が不正' },
      { key: 'approvalMode', effective: 'plan', reason: '拡張機能の権限制約' },
      { key: 'sandbox', effective: '指定なし', reason: expect.stringContaining('未対応') },
    ]);
    const { args } = buildClaudeStreamArgs({
      target: { kind: 'new' },
      cwd: undefined,
      sessionId: undefined,
      config: { ...resolved, permissionMode: resolved.approvalMode, agent: '', additionalArgs: [] },
    });
    expect(args.slice(args.indexOf('--model'))).toEqual([
      '--model',
      'sonnet',
      '--permission-mode',
      'plan',
    ]);
  });
  it('会話の指定と型違いを区別し、生のオブジェクトを表示しない', () => {
    const parsed = parseSessionPresets([
      { provider: 'codex', name: 'p', model: 'a', effort: { value: 'private' } },
    ]);
    const result = previewPreset('p', { model: 'b' }, 'codex', { ...catalog('codex'), ...parsed });
    if ('error' in result) throw new Error(result.error);
    expect(result.preview.rows.slice(0, 2)).toMatchObject([
      { requested: 'a', effective: 'b', source: '会話', reason: '会話の指定で上書き' },
      { key: 'effort', reason: '値が不正（文字列以外）' },
    ]);
    expect(JSON.stringify(result)).not.toContain('private');
  });
  it('Claudeの設定ファイルは引数を省いたときだけ参照し、後続の起動引数を優先する', () => {
    const result = previewPreset('p', {}, 'claude', {
      ...catalog('claude'),
      claudeArgs: ['--permission-mode', 'manual', '--permission-mode=plan'],
      claudeDefaults: { model: 'opus', effort: 'medium', permissionMode: 'manual' },
    });
    if ('error' in result) throw new Error(result.error);
    expect(result.preview.rows.slice(0, 3)).toMatchObject([
      { effective: 'sonnet', source: 'プリセット' },
      { effective: 'medium', source: 'settings.json' },
      { effective: 'plan', source: 'claude.additionalArgs' },
    ]);
    expect(result.effort).toBe('');
  });
  it('Claudeの引数生成が除く不正な権限と空の追加引数をプレビューにも反映する', () => {
    const config = catalog('claude');
    config.baseline.claudePermissionMode = 'invalid';
    config.claudeDefaults = { permissionMode: 'manual', model: undefined, effort: undefined };
    for (const claudeArgs of [[], ['--permission-mode', '', 'plan']]) {
      const result = previewPreset('p', {}, 'claude', { ...config, claudeArgs });
      if ('error' in result) throw new Error(result.error);
      const { args } = buildClaudeStreamArgs({
        target: { kind: 'new' },
        cwd: undefined,
        sessionId: undefined,
        config: {
          ...result,
          agent: '',
          permissionMode: result.approvalMode,
          additionalArgs: claudeArgs,
        },
      });
      const index = args.lastIndexOf('--permission-mode');
      expect(result.preview.rows[2]).toMatchObject({
        effective: index < 0 ? 'manual' : args[index + 1],
        source: index < 0 ? 'settings.json' : 'claude.additionalArgs',
      });
    }
  });
  it('会話で上書きした承認が制限されたとき、無視した会話の指定も示す', () => {
    const result = previewPreset('p', { approval: 'manual' }, 'claude', catalog('claude'));
    if ('error' in result) throw new Error(result.error);
    expect(result.preview.rows[2]).toMatchObject({
      requested: 'acceptEdits',
      effective: 'plan',
      reason: expect.stringContaining('manual'),
    });
  });
  it('Codexの候補外モデルと非対応のeffortを除き、無効化設定による上書きも表示する', () => {
    const config = catalog('codex');
    config.models.codex = [
      {
        slug: 'm',
        displayName: 'm',
        supportsEffort: false,
        efforts: [],
        defaultEffort: undefined,
        description: undefined,
      },
    ];
    config.current.codex.model = 'm';
    config.presets = [{ ...config.presets[0]!, effort: 'high' }];
    const result = previewPreset('p', {}, 'codex', { ...config, bypass: true });
    if ('error' in result) throw new Error(result.error);
    expect(result.preview.rows).toMatchObject([
      { effective: 'm', reason: expect.stringContaining('候補') },
      { effective: '', reason: expect.stringContaining('未対応') },
      { effective: 'never', source: 'Codexのターン設定' },
      { effective: 'externalSandbox', source: 'Codexのターン設定' },
    ]);
  });
  it.each(['claude', 'codex'] as const)(
    '%sの権限が準備中に狭まると止め、再確認後の値だけで起動する',
    async (provider) => {
      const strict = catalog(provider);
      const initial = {
        ...strict,
        baseline: {
          claudePermissionMode: 'acceptEdits',
          codexSandbox: 'danger-full-access',
          codexApprovalMode: 'never',
        },
      };
      let active = initial;
      const open = vi.fn(
        async (
          _provider: string,
          _cwd: string,
          _prompt: string,
          settings?: { confirmSend?: () => Promise<boolean> },
        ) => (settings?.confirmSend && !(await settings.confirmSend()) ? undefined : 'session'),
      );
      const launcher = createMissionControlLauncher({
        catalog: async () => active,
        loadModels: vi.fn(),
        open,
        globalState: { get: vi.fn(), update: vi.fn(), keys: () => [] },
        openFolders: () => [],
        historyCwds: async () => [],
        sessionCwds: () => [],
        resolveRepo: () => ({ key: 'a', label: 'a', full: process.cwd() }),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
      });
      const request = {
        provider,
        cwd: process.cwd(),
        prompt: 'hello',
        worktree: false,
        preset: 'p',
      };
      const preview = async () => {
        const result = await launcher.previewPreset?.(request);
        if (!result || 'error' in result) throw new Error('preview');
        return result;
      };
      const old = await preview();
      expect(open).not.toHaveBeenCalled();
      const pending = launcher.launch({ ...request, previewRevision: old.revision });
      active = strict;
      expect(await pending).toMatchObject({ ok: false, error: expect.stringContaining('権限') });
      expect(await launcher.launch({ ...request, previewRevision: old.revision })).toMatchObject({
        ok: false,
      });
      expect(open).not.toHaveBeenCalled();
      active = initial;
      open.mockImplementationOnce(async (_provider, _cwd, _prompt, settings) => {
        active = strict;
        return (await settings?.confirmSend?.()) ? 'session' : undefined;
      });
      expect(await launcher.launch({ ...request, previewRevision: old.revision })).toMatchObject({
        ok: false,
        error: expect.stringContaining('送信していません'),
      });
      open.mockClear();
      const next = await preview();
      expect(next.rows.find((r) => r.key === 'approvalMode')?.reason).toContain('権限制約');
      expect(await launcher.launch({ ...request, previewRevision: next.revision })).toMatchObject({
        ok: true,
      });
      expect(open).toHaveBeenCalledExactlyOnceWith(
        provider,
        request.cwd,
        'hello',
        expect.objectContaining(
          provider === 'codex'
            ? { approvalMode: 'untrusted', sandbox: 'read-only' }
            : { approvalMode: 'plan', sandbox: '' },
        ),
      );
    },
  );

  it.each([
    [undefined, undefined, 2],
    [{ remember: false, background: true }, true, 0],
  ])('起動の指定%jを、会話の開き方と記憶へ反映する', async (options, background, updates) => {
    const open = vi.fn(async (..._args: unknown[]) => 'session');
    const update = vi.fn(async () => undefined);
    const launcher = createMissionControlLauncher({
      catalog: async () => catalog('claude'),
      loadModels: vi.fn(),
      open,
      globalState: { get: vi.fn(), update, keys: () => [] },
      openFolders: () => [],
      historyCwds: async () => [],
      sessionCwds: () => [],
      resolveRepo: () => ({ key: 'a', label: 'a', full: process.cwd() }),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
    });
    const request = {
      provider: 'claude' as const,
      cwd: process.cwd(),
      prompt: 'hello',
      worktree: false,
    };
    expect(await launcher.launch(request, options)).toMatchObject({ ok: true });
    expect(open.mock.calls[0]?.[5]).toBe(background);
    expect(update).toHaveBeenCalledTimes(updates);
  });

  it('Antigravityを始めた後に最近使ったrepoを保存できなくても、起動は成功を返す（#2653）', async () => {
    const warn = vi.fn();
    const update = vi.fn(async () => Promise.reject(new Error('保存できない')));
    const launcher = createMissionControlLauncher({
      catalog: async () => catalog('claude'),
      loadModels: vi.fn(),
      open: vi.fn(),
      globalState: { get: vi.fn(), update, keys: () => [] },
      openFolders: () => [],
      historyCwds: async () => [],
      sessionCwds: () => [],
      resolveRepo: () => ({ key: 'a', label: 'a', full: process.cwd() }),
      log: { info: vi.fn(), warn, error: vi.fn(), show: vi.fn() },
      antigravity: {
        findLaunchProblem: () => undefined,
        launchModels: async () => [],
        recordWorktree: async (cwd) => cwd,
        launch: async () => 's',
      },
    });
    const result = await launcher.launchAntigravity?.({
      provider: 'antigravity',
      cwd: process.cwd(),
      prompt: '',
      worktree: false,
    });
    expect(result).toMatchObject({ ok: true, threadId: 's' });
    expect(update).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('保存できない'));
  });
});

describe('系統名のモデル（Issue #2923）', () => {
  it('Codexは一覧の最新の版へ置き換えてから照合する', () => {
    const base = catalog('codex');
    const withFamily: LaunchCatalog = {
      ...base,
      models: {
        claude: [],
        codex: [{ slug: 'gpt-6.1-sol' }, { slug: 'gpt-6.2-sol' }] as ModelInfo[],
      },
      presets: base.presets.map((preset) => ({ ...preset, model: 'sol' })),
    };
    const fromPreset = previewPreset('p', {}, 'codex', withFamily);
    const override = previewPreset('p', { model: 'sol' }, 'codex', withFamily);
    const direct = resolveLaunchSettings('codex', { model: 'sol' }, withFamily);
    for (const resolved of [fromPreset, override, direct]) {
      expect(resolved).toMatchObject({ model: 'gpt-6.2-sol' });
    }
  });
});
