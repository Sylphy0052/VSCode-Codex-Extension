import { createHash, randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { McPrefs, McProvider, McSavedFilter } from '../webview/missionControl/protocol';
import type { LaunchCatalog } from './missionControlLaunchOptions';
import { readMcPrefs, readSavedFilters, type McPrefChange } from './missionControlPrefs';
import { settingKeyFor, type SettingKey, type SettingLayers } from './settingOrigin';

/** 名前を付けた絞り込みの置き場所（globalState。全ウィンドウ共通）。 */
const SAVED_FILTERS_KEY = 'agent.missionControl.savedFilters';

/**
 * Mission Controlの設定の変更と絞り込みの保存（Issue #2162）。値の検証は
 * `missionControlPrefs.ts`で済ませてから呼ぶ。
 */
export interface McSettingsPort {
  prefs(): McPrefs;
  /** 失敗したら理由の文、成功なら`undefined`。 */
  setPref(change: McPrefChange): Promise<string | undefined>;
  savedFilters(): McSavedFilter[];
  writeSavedFilters(filters: readonly McSavedFilter[]): Promise<void>;
  /** 起動値に効く設定の照合用の文字列（Issue #2405）。 */
  launchConfigKey?(): string;
}

export function createMcSettingsPort(globalState: vscode.Memento): McSettingsPort {
  const config = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('agent');
  return {
    prefs: () => readMcPrefs((key) => config().get<unknown>(key)),
    async setPref(change) {
      const c = config();
      // ワークスペースの設定があればそちらが効くので、そちらを書き換える（ユーザー設定へ
      // 書いても画面の値が変わらず、反映されないように見えるため）
      const inspected = c.inspect(change.key);
      const target =
        inspected?.workspaceValue !== undefined
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global;
      try {
        await c.update(change.key, change.value, target);
      } catch (e: unknown) {
        return `設定を変えられませんでした: ${e instanceof Error ? e.message : String(e)}`;
      }
      return undefined;
    },
    savedFilters: () => readSavedFilters(globalState.get<unknown>(SAVED_FILTERS_KEY)),
    async writeSavedFilters(filters) {
      await globalState.update(SAVED_FILTERS_KEY, filters);
    },
    launchConfigKey,
  };
}

/** 起動値の採用経路で層を出す設定（Issue #2405）。machineスコープは`package.json`と合わせる。 */
const LAUNCH_SETTING_KEYS: ReadonlyArray<{
  provider: McProvider;
  key: SettingKey;
  machine: boolean;
}> = [
  { provider: 'claude', key: 'model', machine: false },
  { provider: 'claude', key: 'effort', machine: false },
  { provider: 'claude', key: 'approvalMode', machine: true },
  { provider: 'codex', key: 'model', machine: false },
  { provider: 'codex', key: 'effort', machine: false },
  { provider: 'codex', key: 'approvalMode', machine: true },
  { provider: 'codex', key: 'sandbox', machine: true },
];

const asText = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/**
 * 起動値に効く設定の層を`inspect`で読む（Issue #2405）。拡張機能の設定は`getConfiguration`を
 * resourceなしで読んでいる（`readConfig`）ので、ここも同じ見え方にする（フォルダーの層は出さない）。
 */
export function readLaunchSettingLayers(): NonNullable<LaunchCatalog['settingLayers']> {
  const result: NonNullable<LaunchCatalog['settingLayers']> = {};
  for (const entry of LAUNCH_SETTING_KEYS) {
    const name = settingKeyFor(entry.provider, entry.key);
    if (name === undefined) continue;
    const inspected = vscode.workspace.getConfiguration().inspect<unknown>(name);
    const raw = {
      default: inspected?.defaultValue,
      user: inspected?.globalValue,
      workspace: inspected?.workspaceValue,
    };
    const invalid = (['default', 'user', 'workspace'] as const).filter(
      (layer) => raw[layer] !== undefined && typeof raw[layer] !== 'string',
    );
    const layers: SettingLayers = {
      default: asText(raw.default),
      user: asText(raw.user),
      workspace: asText(raw.workspace),
      machine: entry.machine,
      ...(invalid.length > 0 ? { invalid } : {}),
    };
    result[entry.provider] = { ...result[entry.provider], [entry.key]: layers };
  }
  return result;
}

const LAUNCH_CONFIG_SALT = randomBytes(16);

/** 起動値に効く設定の層の照合用の文字列（Issue #2405）。変わったら画面が確認をやり直す。 */
export function launchConfigKey(): string {
  const names = [
    ...LAUNCH_SETTING_KEYS.map((entry) => settingKeyFor(entry.provider, entry.key)),
    'agent.sessionPresets',
    'claude.additionalArgs',
    'codex.bypassApprovalsAndSandbox',
  ];
  const config = vscode.workspace.getConfiguration();
  const layers = names.map((name) => {
    const inspected = name === undefined ? undefined : config.inspect<unknown>(name);
    // 拡張機能の設定はresourceなしで読む（フォルダーの層は効かない）ので、ここも見ない
    return [inspected?.globalValue, inspected?.workspaceValue];
  });
  // 設定値の総当たりで逆算されないよう、プロセスごとの乱数を混ぜる（ブラウザー版にも届くため）
  return createHash('sha256')
    .update(LAUNCH_CONFIG_SALT)
    .update(JSON.stringify(layers))
    .digest('hex')
    .slice(0, 16);
}
