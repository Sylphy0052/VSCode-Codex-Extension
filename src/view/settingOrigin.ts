import { maskForLog } from '../orchestrator/sanitize';
import type {
  McPresetRow,
  McProvider,
  McSettingOrigin,
  McSettingSource,
} from '../webview/missionControl/protocol';

/**
 * 起動値がどこで決まったか（Issue #2405、計画のF184）。vscodeに依らない部分。
 *
 * 実効値と理由は`previewPreset`（F076）が決めたものをそのまま使い、ここでは判定をやり直さない。
 * 行の`source`から採用された層を決め、その上下の層を「採らなかった」「隠れた」として並べる。
 */

export type SettingKey = McPresetRow['key'];

/** VS Codeの設定の層（`WorkspaceConfiguration.inspect`の結果）。空文字は未設定と同じ。 */
export interface SettingLayers {
  default?: string | undefined;
  user?: string | undefined;
  workspace?: string | undefined;
  /** machineスコープのキー。ワークスペースの値は効かない。 */
  machine: boolean;
}

export interface ExplainScope {
  provider: McProvider;
  /** `previewPreset`が決めた行。 */
  row: Pick<McPresetRow, 'requested' | 'effective' | 'reason' | 'source'>;
  /** 会話の指定（起動ダイアログで選んだ値）。 */
  conversation?: string | undefined;
  /** Claude Codeの`claude.additionalArgs`から読んだ値。 */
  additionalArgs?: string | undefined;
  /** Codexの承認とサンドボックスの無効化で上書きした値。 */
  turnOverride?: string | undefined;
  /** VS Codeの設定の層。受け取れなければ`extension`に今の値を入れる。 */
  layers?: SettingLayers | undefined;
  extension?: string | undefined;
  /** CLIの設定ファイルの値。 */
  cliConfig?: string | undefined;
}

export interface SettingExplanation {
  orderedSources: McSettingSource[];
  winner: McSettingOrigin | undefined;
  maskedValue: string;
}

/** 行の`key`に対応するVS Codeの設定キー（`workingDirectory`とClaude Codeの`sandbox`は無い）。 */
export function settingKeyFor(provider: McProvider, key: SettingKey): string | undefined {
  const table: Record<McProvider, Partial<Record<SettingKey, string>>> = {
    claude: {
      model: 'claude.model',
      effort: 'claude.effort',
      approvalMode: 'claude.permissionMode',
    },
    codex: {
      model: 'codex.model',
      effort: 'codex.reasoningEffort',
      approvalMode: 'codex.approvalMode',
      sandbox: 'codex.sandbox',
    },
  };
  return table[provider][key];
}

/** 層ごとに開く先の設定キー。開けない層は`undefined`。 */
export function openTargetFor(
  provider: McProvider,
  key: SettingKey,
  origin: McSettingOrigin,
): string | undefined {
  switch (origin) {
    case 'preset':
      return 'agent.sessionPresets';
    case 'additionalArgs':
      return provider === 'claude' ? 'claude.additionalArgs' : undefined;
    case 'turnOverride':
      return provider === 'codex' ? 'codex.bypassApprovalsAndSandbox' : undefined;
    case 'workspace':
    case 'user':
    case 'default':
    case 'extension':
      return settingKeyFor(provider, key);
    case 'cliConfig':
      return provider === 'claude' ? 'settings.json' : 'config.toml';
    default:
      return undefined;
  }
}

function label(provider: McProvider, key: SettingKey, origin: McSettingOrigin): string {
  const setting = settingKeyFor(provider, key) ?? '';
  switch (origin) {
    case 'turnOverride':
      return 'Codexのターン設定（承認とサンドボックスの無効化）';
    case 'additionalArgs':
      return '追加の起動引数（claude.additionalArgs）';
    case 'conversation':
      return '会話の指定';
    case 'launchTarget':
      return '起動先（Mission Control）';
    case 'preset':
      return 'プリセット';
    case 'workspace':
      return `ワークスペース設定（${setting}）`;
    case 'user':
      return `ユーザー設定（${setting}）`;
    case 'default':
      return `既定値（${setting}）`;
    case 'extension':
      return `拡張機能の設定（${setting}）`;
    case 'cliConfig':
      return provider === 'claude' ? 'Claude Codeのsettings.json' : 'Codexのconfig.toml';
    case 'cliDefault':
      return 'CLIの既定（値は未確認）';
  }
}

function present(value: string | undefined): value is string {
  return value !== undefined && value !== '';
}

/** VS Codeの設定の層のうち、実際に効く最上位。どれも未設定なら`undefined`。 */
function topLayer(layers: SettingLayers): 'workspace' | 'user' | 'default' | undefined {
  if (!layers.machine && present(layers.workspace)) return 'workspace';
  if (present(layers.user)) return 'user';
  if (present(layers.default)) return 'default';
  return undefined;
}

/** 行の`source`（F076の表示名）から採用された層を決める。 */
function winnerOf(scope: ExplainScope): McSettingOrigin | undefined {
  switch (scope.row.source) {
    case '会話':
      return 'conversation';
    case 'プリセット':
      return 'preset';
    case 'claude.additionalArgs':
      return 'additionalArgs';
    case 'settings.json':
    case 'config.toml':
      return 'cliConfig';
    case 'CLIの設定':
      return 'cliDefault';
    case 'Codexのターン設定':
      return 'turnOverride';
    case 'Mission Control':
      return 'launchTarget';
    case '拡張機能':
      if (scope.layers === undefined) return 'extension';
      // 拡張機能の設定が空ならCLIが決める（設定ファイルの値があれば`previewPreset`が付け替える）
      return topLayer(scope.layers) ?? 'cliDefault';
    default:
      // 「未適用」など。どの層も採っていない
      return undefined;
  }
}

/**
 * 1行分の採用経路を返す。`orderedSources`は優先順位の高い順で、採用された層より上で値がある
 * 層は`ignored`（理由は行の`reason`）、下で値がある層は`shadowed`になる。値は`maskForLog`で
 * トークンらしい文字列・ホームディレクトリを伏せる。
 */
export function explainSetting(key: SettingKey, scope: ExplainScope): SettingExplanation {
  const { provider, row } = scope;
  const candidates: Array<{ origin: McSettingOrigin; value: string | undefined; note?: string }> =
    [];
  if (key === 'workingDirectory') {
    candidates.push(
      { origin: 'launchTarget', value: row.effective },
      { origin: 'preset', value: row.requested },
    );
  } else {
    if (provider === 'claude')
      candidates.push({ origin: 'additionalArgs', value: scope.additionalArgs });
    else candidates.push({ origin: 'turnOverride', value: scope.turnOverride });
    candidates.push(
      { origin: 'conversation', value: scope.conversation },
      { origin: 'preset', value: row.requested },
    );
    const layers = scope.layers;
    if (layers === undefined) {
      candidates.push({ origin: 'extension', value: scope.extension });
    } else {
      candidates.push(
        {
          origin: 'workspace',
          value: layers.workspace,
          ...(layers.machine ? { note: 'machineスコープのためワークスペースでは無効' } : {}),
        },
        { origin: 'user', value: layers.user },
        { origin: 'default', value: layers.default },
      );
    }
    candidates.push(
      { origin: 'cliConfig', value: scope.cliConfig },
      { origin: 'cliDefault', value: undefined },
    );
  }

  const winner = winnerOf(scope);
  const winnerIndex = candidates.findIndex((c) => c.origin === winner);
  const orderedSources = candidates.map((candidate, index): McSettingSource => {
    const isWinner = index === winnerIndex;
    // 採用された層の値は行の実効値で示す（クランプ後の値などと食い違わないように）
    const raw = isWinner ? row.effective : candidate.value;
    const openable = openTargetFor(provider, key, candidate.origin) !== undefined;
    const base = {
      origin: candidate.origin,
      label: label(provider, key, candidate.origin),
      value: present(raw) ? maskForLog(raw) : '',
      openable,
    };
    if (isWinner) return { ...base, state: 'winner', note: '' };
    if (!present(candidate.value)) return { ...base, state: 'unset', note: '' };
    // machineスコープのワークスペースの値は、順位にかかわらず効かない
    if (candidate.note !== undefined) return { ...base, state: 'ignored', note: candidate.note };
    if (winnerIndex === -1 || index < winnerIndex) {
      return { ...base, state: 'ignored', note: row.reason || '未適用' };
    }
    return { ...base, state: 'shadowed', note: '上位の指定が優先' };
  });
  return {
    orderedSources,
    winner,
    maskedValue: present(row.effective) ? maskForLog(row.effective) : '',
  };
}

const SETTING_KEYS: readonly SettingKey[] = [
  'model',
  'effort',
  'approvalMode',
  'sandbox',
  'workingDirectory',
];
const ORIGINS: readonly McSettingOrigin[] = [
  'turnOverride',
  'additionalArgs',
  'conversation',
  'launchTarget',
  'preset',
  'workspace',
  'user',
  'default',
  'extension',
  'cliConfig',
  'cliDefault',
];

/** webviewから届いた「採用元を開く」の指定を確かめる。不正なら`undefined`。 */
export function parseSettingSourceRequest(
  message: Record<string, unknown>,
): { provider: McProvider; key: SettingKey; origin: McSettingOrigin } | undefined {
  const { provider, key, origin } = message;
  if (provider !== 'codex' && provider !== 'claude') return undefined;
  const settingKey = SETTING_KEYS.find((k) => k === key);
  const settingOrigin = ORIGINS.find((o) => o === origin);
  if (settingKey === undefined || settingOrigin === undefined) return undefined;
  return { provider, key: settingKey, origin: settingOrigin };
}
