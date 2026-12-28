import type { LocalInferenceEndpoint } from '../localInference/endpoint';
import type { LocalInferenceChoice } from '../localInference/launch';
import { createHash } from 'node:crypto';
import type { ClaudeDefaults } from '../claude/settingsJson';
import type { CodexDefaults } from '../codex/configToml';
import { CLAUDE_EFFORTS, CLAUDE_PERMISSION_MODES } from '../claude/types';
import { effortsFor, FALLBACK_EFFORTS, type ModelInfo } from '../codex/modelCatalog';
import { isCodexModelFamily, latestCodexFamilyModel } from '../codex/modelFamily';
import { buildEffectivePresetConfig, type SessionPreset } from '../sessionPresets';
import { explainSetting, type SettingKey, type SettingLayers } from './settingOrigin';
import {
  CLAUDE_PERMISSION_SAFETY_ORDER,
  clampClaudePermissionMode,
  clampCodexApprovalMode,
  CODEX_APPROVAL_SAFETY_ORDER,
  SANDBOX_SAFETY_ORDER,
  type SafetyBaseline,
} from '../util/safetyClamp';
import type {
  McLaunchChoices,
  McLaunchDefaults,
  McLaunchProviderChoices,
  McLaunchSettings,
  McLocalEndpoint,
  McPresetPreview,
  McPresetRow,
  McProvider,
} from '../webview/missionControl/protocol';

/**
 * Mission Controlの開始ダイアログで選ぶmodel・effort・承認方針・プリセット（Issue #2149の2）。
 * vscodeに依らない部分。
 *
 * プリセット付きの起動（`agent.openPresetChat`）と同じく、実効値は
 * `buildEffectivePresetConfig`で組み立てる。承認方針は拡張機能の設定より緩められない。
 */

/** 1つの値の長さの上限（文字数）。model名・プリセット名に十分な長さ。 */
export const MAX_LAUNCH_SETTING_CHARS = 200;
/** repoごとに覚える前回の選択の件数。 */
export const MAX_LAUNCH_DEFAULTS = 50;

const PROVIDERS: readonly McProvider[] = ['codex', 'claude'];

/** 拡張機能の今の設定のうち、開始ダイアログに要る分。 */
export interface LaunchCurrentSettings {
  model: string;
  effort: string;
  approval: string;
}

export interface LaunchCatalog {
  invalidFields?: Map<string, string[]> | undefined;
  bypass?: boolean;
  claudeArgs?: readonly string[];
  claudeDefaults?: ClaudeDefaults;
  codexDefaults?: CodexDefaults;
  models: Record<McProvider, readonly ModelInfo[]>;
  presets: readonly SessionPreset[];
  baseline: SafetyBaseline;
  /** Claudeのプロファイル一覧（Issue #2427）。無ければ選べない。 */
  claudeProfiles?: readonly { id: string; name: string }[];
  /** Codexのプロファイル一覧（Issue #2427）。無ければ選べない。 */
  codexProfiles?: readonly { id: string; name: string }[];
  /** ローカル推論の接続先（Issue #2422）。無ければ選べない。 */
  localEndpoints?: readonly LocalInferenceEndpoint[];
  current: Record<McProvider, LaunchCurrentSettings>;
  /**
   * VS Codeの設定の層（Issue #2405）。無ければ採用経路では拡張機能の設定を1つの層として出す。
   */
  settingLayers?: Partial<Record<McProvider, Partial<Record<SettingKey, SettingLayers>>>>;
}

function readSetting(value: unknown): string | undefined | false {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (
    typeof value !== 'string' ||
    value.length > MAX_LAUNCH_SETTING_CHARS ||
    // 制御文字はCLIの引数・設定へ渡す値として不正
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    return false;
  }
  return value;
}

/** webviewから届いた設定を確かめる。不正なら理由の文を返す。 */
export function parseLaunchSettings(message: Record<string, unknown>): McLaunchSettings | string {
  const result: McLaunchSettings = {};
  for (const key of [
    'model',
    'effort',
    'approval',
    'preset',
    'profile',
    'localEndpoint',
    'localModel',
  ] as const) {
    const value = readSetting(message[key]);
    if (value === false) {
      return `${key}の指定が不正です`;
    }
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

function effortFallback(provider: McProvider): readonly string[] {
  return provider === 'claude' ? CLAUDE_EFFORTS : FALLBACK_EFFORTS;
}

function approvalOrder(provider: McProvider): readonly string[] {
  return provider === 'claude' ? CLAUDE_PERMISSION_SAFETY_ORDER : CODEX_APPROVAL_SAFETY_ORDER;
}

function clampApproval(provider: McProvider, baseline: SafetyBaseline, value: string) {
  return provider === 'claude'
    ? clampClaudePermissionMode(baseline.claudePermissionMode, value)
    : clampCodexApprovalMode(baseline.codexApprovalMode, value);
}

/** 拡張機能の設定と同じか、それより厳しい承認方針（クランプで通るものだけ）。 */
export function allowedApprovals(provider: McProvider, baseline: SafetyBaseline): string[] {
  return approvalOrder(provider).filter((value) => {
    const result = clampApproval(provider, baseline, value);
    return result.warning === undefined && result.value === value;
  });
}

function providerChoices(provider: McProvider, catalog: LaunchCatalog): McLaunchProviderChoices {
  const models = catalog.models[provider];
  return {
    models: models.map((model) => ({
      slug: model.slug,
      label: model.displayName === '' ? model.slug : model.displayName,
      efforts: effortsFor([...models], model.slug, effortFallback(provider)),
    })),
    efforts: effortsFor([...models], '', effortFallback(provider)),
    approvals: allowedApprovals(provider, catalog.baseline).map((value) => ({
      value,
      label: value,
    })),
    current: catalog.current[provider],
  };
}

export function buildLaunchChoices(
  catalog: LaunchCatalog,
  defaults: Record<string, McLaunchDefaults>,
  localEndpoints: readonly McLocalEndpoint[] = [],
): McLaunchChoices {
  return {
    providers: {
      codex: providerChoices('codex', catalog),
      claude: providerChoices('claude', catalog),
    },
    presets: catalog.presets.map((preset) => ({
      name: preset.name,
      provider: preset.provider === 'claude' ? 'claude' : 'codex',
      model: preset.model,
      effort: preset.effort,
      approval: preset.approvalMode,
    })),
    ...(catalog.claudeProfiles === undefined
      ? {}
      : { claudeProfiles: catalog.claudeProfiles.map((p) => ({ id: p.id, name: p.name })) }),
    ...(catalog.codexProfiles === undefined
      ? {}
      : { codexProfiles: catalog.codexProfiles.map((p) => ({ id: p.id, name: p.name })) }),
    ...(localEndpoints.length === 0
      ? {}
      : { localEndpoints: localEndpoints.map((endpoint) => ({ ...endpoint })) }),
    defaults,
  };
}

/** 起動に使う実効値。`openNew`へ渡す設定の上書き分。 */
export interface EffectiveLaunchSettings {
  preview?: McPresetPreview;
  /** 会話の接続待ちを挟む場合は最初の送信直前にも照合する。 */
  confirmSend?: () => Promise<boolean>;
  model: string;
  effort: string;
  /** modelかeffortを選んで起動するか。最初の指示は、作業での切り替えをせずその値で送る（Issue #2844）。 */
  isProfilePicked?: true;
  approvalMode: string;
  /** Codexのみ。プリセットの`sandbox`をクランプした値（空文字は設定のまま）。 */
  sandbox: string;
  /** プリセットの緩める指定を無視した等の警告。ログへ出す。 */
  warnings: string[];
  /** プロファイルのid（Claude・Codex。Issue #2427）。無ければ既定のアカウント。起動の既定値には記憶しない。 */
  profile?: string;
  /** ローカルの推論先（Issue #2422）。モデルの有無と中身は、会話を開くときに照合する。 */
  local?: LocalInferenceChoice;
}

/** ローカルの推論先の指定を確かめる。選んでいなければ`undefined`。 */
function resolveLocalChoice(
  settings: McLaunchSettings,
  catalog: LaunchCatalog,
): LocalInferenceChoice | undefined | { error: string } {
  const { localEndpoint, localModel } = settings;
  if (localEndpoint === undefined && localModel === undefined) {
    return undefined;
  }
  // どれか1つでも欠けたまま進めると、外部のモデルで始まってしまう
  if (localEndpoint === undefined || localModel === undefined) {
    return { error: 'ローカルの推論先とモデルを両方選んでください' };
  }
  if (!(catalog.localEndpoints ?? []).some((endpoint) => endpoint.id === localEndpoint)) {
    return { error: 'ローカルの推論先の登録が見つかりません' };
  }
  const conflicting = (['model', 'effort', 'preset', 'profile'] as const).filter(
    (key) => settings[key] !== undefined,
  );
  return conflicting.length === 0
    ? { endpointId: localEndpoint, modelId: localModel }
    : { error: `ローカルの推論先と${conflicting.join('・')}は同時に指定できません` };
}

/** Codexの系統名を一覧の最新版へ置き換える。一覧に無ければそのまま返す。 */
function concreteModel(provider: McProvider, model: string, models: readonly ModelInfo[]): string {
  return provider === 'codex' && isCodexModelFamily(model)
    ? (latestCodexFamilyModel(model, models) ?? model)
    : model;
}

/**
 * 選んだ設定から実効値を組み立てる。何も選んでいなければ`undefined`（既定の起動のまま）。
 * 候補に無いmodel・effort、設定より緩い承認方針は理由の文で断る。
 */
export function resolveLaunchSettings(
  provider: McProvider,
  settings: McLaunchSettings,
  catalog: LaunchCatalog,
  directory?: { cwd: string; worktree: boolean },
): EffectiveLaunchSettings | undefined | { error: string } {
  const local = resolveLocalChoice(settings, catalog);
  if (local !== undefined && 'error' in local) {
    return local;
  }
  const resolved = resolveModelSettings(provider, settings, catalog, directory);
  if (local !== undefined && resolved !== undefined && !('error' in resolved)) {
    return { ...resolved, model: local.modelId, effort: '', local };
  }
  if (resolved === undefined || 'error' in resolved) {
    return resolved;
  }
  const preset = catalog.presets.find((p) => p.name === settings.preset);
  const isProfilePicked = [settings.model, settings.effort, preset?.model, preset?.effort].some(
    (value) => value !== undefined && value !== '',
  );
  return {
    ...resolved,
    ...(settings.profile === undefined ? {} : { profile: settings.profile }),
    ...(isProfilePicked ? { isProfilePicked: true } : {}),
  };
}

function resolveModelSettings(
  provider: McProvider,
  settings: McLaunchSettings,
  catalog: LaunchCatalog,
  directory?: { cwd: string; worktree: boolean },
): EffectiveLaunchSettings | undefined | { error: string } {
  if (
    settings.model === undefined &&
    settings.effort === undefined &&
    settings.approval === undefined &&
    settings.preset === undefined &&
    settings.profile === undefined &&
    settings.localEndpoint === undefined
  ) {
    return undefined;
  }
  // プロファイルはそのプロバイダーの一覧にあるものだけ通す（Issue #2427）
  if (settings.profile !== undefined) {
    const profiles = provider === 'claude' ? catalog.claudeProfiles : catalog.codexProfiles;
    if (!(profiles ?? []).some((p) => p.id === settings.profile)) {
      return { error: 'プロファイルが見つかりません' };
    }
  }
  if (settings.preset !== undefined) {
    return previewPreset(settings.preset, settings, provider, catalog, directory);
  }
  const current = catalog.current[provider];
  const models = catalog.models[provider];
  // Codexの系統名は、一覧と照合する前に最新の版へ置き換える（Issue #2923）
  const picked =
    settings.model === undefined ? undefined : concreteModel(provider, settings.model, models);
  const model = picked ?? concreteModel(provider, current.model, models);
  if (picked !== undefined && models.length > 0) {
    if (!models.some((m) => m.slug === picked)) {
      return { error: `model「${picked}」は候補にありません` };
    }
  }
  const effort = settings.effort ?? current.effort;
  if (settings.effort !== undefined) {
    const allowed = effortsFor([...models], model, effortFallback(provider));
    if (!allowed.includes(settings.effort)) {
      return { error: `effort「${settings.effort}」はこのmodelでは選べません` };
    }
  }
  if (
    settings.approval !== undefined &&
    !allowedApprovals(provider, catalog.baseline).includes(settings.approval)
  ) {
    return { error: '承認方針は拡張機能の設定より緩められません' };
  }
  const effective = buildEffectivePresetConfig(
    {
      name: 'Mission Control',
      provider,
      model,
      effort,
      approvalMode: settings.approval ?? '',
      sandbox: '',
      workingDirectory: '',
    },
    catalog.baseline,
  );
  return {
    model: effective.model,
    effort: effective.effort,
    approvalMode: effective.approvalMode,
    sandbox: effective.sandbox,
    warnings: effective.warnings,
  };
}

/** globalStateに覚えた前回の選択を読む。形の合わないものは捨てる。 */
export function readLaunchDefaults(raw: unknown): Record<string, McLaunchDefaults> {
  const result: Record<string, McLaunchDefaults> = {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return result;
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null) {
      continue;
    }
    const v = value as Record<string, unknown>;
    if (!PROVIDERS.includes(v.provider as McProvider)) {
      continue;
    }
    const settings = parseLaunchSettings(v);
    if (typeof settings === 'string') {
      continue;
    }
    result[key] = { ...settings, provider: v.provider as McProvider };
  }
  return result;
}

/** 前回の選択を覚える。新しいものを後ろへ置き、上限を超えたら古いものから捨てる。 */
export function rememberLaunchDefaults(
  current: Record<string, McLaunchDefaults>,
  repoKey: string,
  value: McLaunchDefaults,
): Record<string, McLaunchDefaults> {
  const entries = Object.entries(current).filter(([key]) => key !== repoKey);
  entries.push([repoKey, value]);
  return Object.fromEntries(entries.slice(-MAX_LAUNCH_DEFAULTS));
}

/** 候補と現在の設定だけから解決する。CLIを起動せず、画面から実効値を受け取らない。 */
export function previewPreset(
  presetId: string,
  given: McLaunchSettings,
  provider: McProvider,
  catalog: LaunchCatalog,
  directory?: { cwd: string; worktree: boolean },
): (EffectiveLaunchSettings & { preview: McPresetPreview }) | { error: string } {
  const found = catalog.presets.find((p) => p.name === presetId);
  if (!found) return { error: `プリセット「${presetId}」が見つかりません` };
  if (found.provider !== provider)
    return { error: `プリセット「${presetId}」は${found.provider}用です` };
  const models = catalog.models[provider];
  // Codexの系統名は、一覧と照合する前に最新の版へ置き換える（Issue #2923）
  const preset = { ...found, model: concreteModel(provider, found.model, models) };
  const saved = catalog.current[provider];
  const current = { ...saved, model: concreteModel(provider, saved.model, models) };
  const overrides =
    given.model === undefined
      ? given
      : { ...given, model: concreteModel(provider, given.model, models) };
  const claude = provider === 'claude';
  const invalid = catalog.invalidFields?.get(presetId) ?? [];
  const rows: McPresetRow[] = [];
  const add = (
    key: McPresetRow['key'],
    value: string,
    override?: string,
    reason = '',
    source = '',
  ): void => {
    const requested = preset[key];
    if (invalid.includes(key)) reason = '値が不正（文字列以外）';
    else if (!reason && override !== undefined && override !== requested)
      reason = '会話の指定で上書き';
    rows.push({
      key,
      requested: invalid.includes(key) ? '文字列以外' : requested,
      effective: value,
      reason,
      source:
        source ||
        (override !== undefined
          ? '会話'
          : requested && !reason
            ? 'プリセット'
            : value
              ? '拡張機能'
              : 'CLIの設定'),
    });
  };
  const rawModel = overrides.model ?? preset.model;
  if (overrides.model && models.length && !models.some((m) => m.slug === overrides.model))
    return { error: '指定したモデルは候補にありません。選び直してください' };
  // Claudeのカタログにはエイリアスだけが並ぶ場合がある。完全なIDを一律に除外しない。
  const unknownModel =
    !claude && rawModel !== '' && models.length > 0 && !models.some((m) => m.slug === rawModel);
  const badModel = readSetting(rawModel) === false || rawModel.startsWith('-');
  const model = badModel || unknownModel ? current.model : rawModel || current.model;
  const file = claude
    ? {
        model: catalog.claudeDefaults?.model,
        effort: catalog.claudeDefaults?.effort,
        approvalMode: catalog.claudeDefaults?.permissionMode,
        sandbox: undefined,
      }
    : { ...catalog.codexDefaults, effort: catalog.codexDefaults?.reasoningEffort };
  // argvBuilderと同様、空の追加引数を除いてからフラグと値を対応させる。
  const args = claude ? (catalog.claudeArgs ?? []).filter((arg) => arg !== '') : [];
  const extra = (flag: string) => {
    let index = args.length - 1;
    while (index >= 0 && args[index] !== flag && !args[index]?.startsWith(flag + '=')) index--;
    if (index < 0) return undefined;
    const value = args[index] === flag ? args[index + 1] : args[index]?.slice(flag.length + 1);
    return value && !value.startsWith('-') && readSetting(value) ? value : undefined;
  };
  const extraValues = {
    model: extra('--model'),
    effort: extra('--effort'),
    approvalMode: args.includes('--dangerously-skip-permissions')
      ? 'bypassPermissions'
      : extra('--permission-mode'),
    sandbox: undefined,
  };
  const rawEffort = overrides.effort ?? preset.effort;
  const allowed = effortsFor(
    [...models],
    extraValues.model || model || file.model || '',
    effortFallback(provider),
  );
  const validEffort = (value: string) =>
    allowed.includes(value) && (!claude || CLAUDE_EFFORTS.some((e) => e === value));
  if (overrides.effort && !validEffort(overrides.effort))
    return { error: '指定したeffortはこのモデルでは選べません' };
  const effort = validEffort(rawEffort)
    ? rawEffort
    : validEffort(current.effort)
      ? current.effort
      : '';
  const approval = overrides.approval ?? preset.approvalMode;
  const effective = buildEffectivePresetConfig(
    { ...preset, model, effort, approvalMode: approval },
    catalog.baseline,
  );
  add(
    'model',
    model,
    overrides.model,
    badModel ? '値が不正' : unknownModel ? 'モデル候補にないため未適用' : '',
  );
  const ignored = (rawEffort || current.effort) !== effort;
  add(
    'effort',
    effort,
    overrides.effort,
    ignored
      ? effortFallback(provider).includes(rawEffort || current.effort)
        ? 'このモデルでは未対応'
        : '値が不正'
      : '',
    ignored ? (effort ? '拡張機能' : 'CLIの設定') : '',
  );
  const permissionReason = (input: string, output: string, known: readonly string[]) =>
    !input || input === output ? '' : known.includes(input) ? '拡張機能の権限制約' : '値が不正';
  if (!claude && catalog.bypass) {
    add(
      'approvalMode',
      'never',
      undefined,
      '承認とサンドボックスの無効化で上書き',
      'Codexのターン設定',
    );
    add(
      'sandbox',
      'externalSandbox',
      undefined,
      '承認とサンドボックスの無効化で上書き',
      'Codexのターン設定',
    );
  } else {
    const invalidMode =
      claude &&
      effective.approvalMode !== '' &&
      !CLAUDE_PERMISSION_MODES.some((mode) => mode === effective.approvalMode);
    const reason = invalidMode
      ? '拡張機能の承認設定が不正なため未適用'
      : permissionReason(
          approval,
          effective.approvalMode,
          claude ? CLAUDE_PERMISSION_MODES : CODEX_APPROVAL_SAFETY_ORDER,
        );
    add(
      'approvalMode',
      invalidMode ? '' : effective.approvalMode,
      overrides.approval,
      reason,
      invalidMode ? 'CLIの設定' : reason ? '拡張機能' : '',
    );
    if (!claude)
      add(
        'sandbox',
        effective.sandbox,
        undefined,
        permissionReason(preset.sandbox, effective.sandbox, SANDBOX_SAFETY_ORDER),
      );
    else if (preset.sandbox || invalid.includes('sandbox'))
      add('sandbox', '指定なし', undefined, 'Claude Codeの起動引数では未対応', '未適用');
  }
  if (directory && (preset.workingDirectory || invalid.includes('workingDirectory'))) {
    const cwd = directory.worktree ? directory.cwd + ' の新規worktree' : directory.cwd;
    add(
      'workingDirectory',
      cwd,
      undefined,
      cwd === preset.workingDirectory ? '' : '起動先で上書き',
      'Mission Control',
    );
  }
  // 追加引数は通常の引数より後に付く。設定ファイルの既定値は表示だけに使い、引数に昇格させない。
  for (const row of rows) {
    if (row.key === 'workingDirectory') continue;
    const arg = extraValues[row.key];
    if (arg) {
      if (row.effective !== arg) row.reason = '追加の起動引数で上書き';
      row.effective = arg;
      row.source = 'claude.additionalArgs';
    } else if (!row.effective && file[row.key]) {
      row.effective = file[row.key] ?? '';
      row.source = claude ? 'settings.json' : 'config.toml';
    }
    if (
      row.key === 'approvalMode' &&
      overrides.approval &&
      overrides.approval !== row.requested &&
      overrides.approval !== row.effective
    ) {
      row.reason = `会話の指定「${overrides.approval}」も未適用（${row.reason}）`;
    }
  }
  // 採用経路（Issue #2405）。実効値・理由は上で決めたものを使い、層の並びだけを足す
  const conversationOf: Partial<Record<SettingKey, string | undefined>> = {
    model: overrides.model,
    effort: overrides.effort,
    approvalMode: overrides.approval,
  };
  const extensionOf: Partial<Record<SettingKey, string>> = {
    model: current.model,
    effort: current.effort,
    approvalMode: current.approval,
    ...(claude ? {} : { sandbox: catalog.baseline.codexSandbox }),
  };
  for (const row of rows) {
    const key = row.key;
    const settingKey = key === 'workingDirectory' ? undefined : key;
    const explained = explainSetting(row.key, {
      provider,
      row,
      conversation: conversationOf[row.key],
      additionalArgs: claude && settingKey ? extraValues[settingKey] : undefined,
      turnOverride:
        !claude && catalog.bypass && (row.key === 'approvalMode' || row.key === 'sandbox')
          ? row.effective
          : undefined,
      layers: catalog.settingLayers?.[provider]?.[row.key],
      extension: extensionOf[row.key],
      cliConfig: settingKey ? file[settingKey] : undefined,
    });
    row.sources = explained.orderedSources;
    row.winner = explained.winner;
  }
  const revision = createHash('sha256')
    .update(
      JSON.stringify([
        provider,
        presetId,
        rows,
        effective,
        directory?.cwd,
        directory?.worktree,
        preset.workingDirectory,
        claude ? extraValues : catalog.bypass,
      ]),
    )
    .digest('hex');
  return { ...effective, preview: { rows, revision } };
}
