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
  /**
   * 文字列以外の値が書かれた層。拡張機能は文字列以外を空として読む（`config.ts`の`str`）ので
   * 効かないが、書かれていることは示す。
   */
  invalid?: ReadonlyArray<'default' | 'user' | 'workspace'> | undefined;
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
      if (key === 'workingDirectory') return undefined;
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

/** model・effort・承認・サンドボックスの値として表示してよい形（名前・版番号の文字だけ）。 */
const PLAIN_SETTING_VALUE = /^[A-Za-z0-9._:@/+[\]-]{1,100}$/u;
/** 文字列以外の値が書かれた層の表示。 */
const INVALID_LAYER_VALUE = '文字列以外';
/** 形に合わない値の代わりに出す文。 */
export const HIDDEN_SETTING_VALUE = '[値は非表示]';

/**
 * 画面へ出す値。作業ディレクトリ以外は名前らしい形のものだけ出し、それ以外（空白・記号入りの
 * 長い文字列など、秘密が紛れうる値）は伏せる。どちらも`maskForLog`を通す。
 */
function displayValue(key: SettingKey, value: string): string {
  return key === 'workingDirectory' ? maskForLog(value) : maskSettingValue(value);
}

/** 名前・版番号の形の値だけを`maskForLog`を通して返し、それ以外は伏せる。 */
export function maskSettingValue(value: string): string {
  return PLAIN_SETTING_VALUE.test(value) ? maskForLog(value) : HIDDEN_SETTING_VALUE;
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
    case '拡張機能': {
      if (scope.layers === undefined) return 'extension';
      const top = topLayer(scope.layers);
      // 拡張機能の設定が空ならCLIが決める（設定ファイルの値があれば`previewPreset`が付け替える）
      if (top === undefined) return present(scope.row.effective) ? undefined : 'cliDefault';
      // 権限制約で丸めた値など、層の値と実効値が違うときはその層を採用元と言わない
      return scope.layers[top] === scope.row.effective ? top : undefined;
    }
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
      const layer = (origin: 'workspace' | 'user' | 'default') =>
        layers.invalid?.includes(origin)
          ? { origin, value: INVALID_LAYER_VALUE, note: '文字列以外の値のため無効' }
          : origin === 'workspace' && layers.machine
            ? {
                origin,
                value: layers.workspace,
                note: 'machineスコープのためワークスペースでは無効',
              }
            : { origin, value: layers[origin] };
      candidates.push(layer('workspace'), layer('user'), layer('default'));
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
      value: present(raw) ? displayValue(key, raw) : '',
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
    maskedValue: present(row.effective) ? displayValue(key, row.effective) : '',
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
