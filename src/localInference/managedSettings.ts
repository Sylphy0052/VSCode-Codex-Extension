import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { release, userInfo } from 'node:os';

/**
 * 組織の管理設定が、ローカルの推論先を上書きしないかを調べる（Issue #2422）。
 *
 * 管理設定は`--settings`より優先されるため、接続先やプロキシの指定があると会話が外部へ送られる。
 * 中身を確かめられない管理設定があるときも、開始しない側に倒す。
 */

/** 推論の送り先・認証・経路を変えうる環境変数。`ANTHROPIC_MODEL`などのモデルの指定も含む。 */
const ROUTING_ENV =
  /^(?:ANTHROPIC_|CLAUDE_CODE_(?:USE_|OAUTH_|API_KEY|SUBAGENT_MODEL|MAX_CONTEXT_TOKENS|DISABLE_NONESSENTIAL_TRAFFIC)|AWS_BEARER_TOKEN_)|_PROXY$/i;
const ROUTING_KEYS = [
  'apiKeyHelper',
  'awsAuthRefresh',
  'awsCredentialExport',
  'gcpAuthRefresh',
  // 設定そのものを起動時に作るコマンド。出力を前もって確かめられない
  'policyHelper',
  'policyHelpers',
] as const;

const WINDOWS_POLICY_KEYS = [
  'HKLM\\SOFTWARE\\Policies\\ClaudeCode',
  'HKCU\\SOFTWARE\\Policies\\ClaudeCode',
];
const REG_QUERY_TIMEOUT_MS = 5_000;

/**
 * WSLから見たWindows側。Windowsの管理設定は`wslInheritsWindowsSettings`でWSLのCLIにも効く。
 * その指定の有無は見ず、Windows側に送り先を変えうる設定があれば断る。場所はCLI（2.1.351）が持つ固定の
 * パスと同じ。`reg.exe`を実行できないとき（interopが無効など）は、確かめられないものとして断る。
 */
interface WslHost {
  managedDir: string;
  regPath: string;
}
const WSL_HOST: WslHost = {
  managedDir: '/mnt/c/Program Files/ClaudeCode',
  regPath: '/mnt/c/Windows/System32/reg.exe',
};

function detectWslHost(platform: NodeJS.Platform): WslHost | undefined {
  return platform === 'linux' && /microsoft/i.test(release()) ? WSL_HOST : undefined;
}

export function managedSettingsDir(platform: NodeJS.Platform): string {
  switch (platform) {
    case 'darwin':
      return '/Library/Application Support/ClaudeCode';
    case 'win32':
      return 'C:\\Program Files\\ClaudeCode';
    default:
      return '/etc/claude-code';
  }
}

/** 管理設定の本文1つから、推論の送り先を変えうる項目の名前を返す。読めなければその旨を返す。 */
export function routingOverrides(settingsJson: string): string[] {
  const text = settingsJson.replace(/^\uFEFF/, '');
  if (text.trim() === '') {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return ['JSONとして読めない設定'];
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return [];
  }
  const settings = parsed as Record<string, unknown>;
  const env = settings['env'];
  const names = typeof env === 'object' && env !== null ? Object.keys(env) : [];
  return [
    ...ROUTING_KEYS.filter((key) => settings[key] !== undefined),
    ...names.filter((name) => ROUTING_ENV.test(name)),
  ];
}

/** 管理設定のファイルと断片。 */
function settingsFiles(managedDir: string): string[] {
  const dropIns = join(managedDir, 'managed-settings.d');
  return [
    join(managedDir, 'managed-settings.json'),
    ...(existsSync(dropIns)
      ? readdirSync(dropIns)
          .filter((name) => name.endsWith('.json'))
          .map((name) => join(dropIns, name))
      : []),
  ];
}

/** レジストリの値が無いことを確かめられたときだけ`false`。 */
function hasWindowsPolicy(reg: string, key: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(reg, ['query', key], { timeout: REG_QUERY_TIMEOUT_MS }, (error) =>
      // キーが無ければ`reg`は1で終わる。それ以外の失敗は「あるかもしれない」とみなす
      resolve(error === null || error.code !== 1),
    );
  });
}

/** OSの仕組みで配られた管理設定のうち、中身を確かめられないもの。 */
async function unreadablePolicies(
  platform: NodeJS.Platform,
  wslHost: WslHost | undefined,
): Promise<string[]> {
  if (platform === 'darwin') {
    const base = '/Library/Managed Preferences';
    const file = 'com.anthropic.claudecode.plist';
    return [join(base, file), join(base, userInfo().username, file)].filter((p) => existsSync(p));
  }
  const reg = platform === 'win32' ? 'reg' : wslHost?.regPath;
  if (reg !== undefined && (platform === 'win32' || existsSync(reg))) {
    const found = await Promise.all(
      WINDOWS_POLICY_KEYS.map(async (key) => ((await hasWindowsPolicy(reg, key)) ? [key] : [])),
    );
    return found.flat();
  }
  return [];
}

export interface ManagedSettingsOptions {
  /** Claude Codeの設定ディレクトリ（`~/.claude`）。 */
  configDir: string;
  platform?: NodeJS.Platform;
  managedDir?: string;
  /** WSLから見たWindows側の場所。`null`なら調べない。省くとWSLかどうかから決める。 */
  wslHost?: WslHost | null;
}

/** ローカルの会話を始められない理由。問題なければ`undefined`。 */
export async function managedSettingsRefusal(
  options: ManagedSettingsOptions,
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  const managedDir = options.managedDir ?? managedSettingsDir(platform);
  const wslHost =
    options.wslHost === undefined ? detectWslHost(platform) : (options.wslHost ?? undefined);
  const policies = await unreadablePolicies(platform, wslHost);
  if (policies.length > 0) {
    return `組織の管理設定（${policies.join('、')}）の中身を確認できないため、ローカルの会話を開始できません`;
  }
  try {
    const files = [
      ...settingsFiles(managedDir),
      ...(wslHost === undefined ? [] : settingsFiles(wslHost.managedDir)),
      // 配布元から取得した設定は、設定ディレクトリにある
      join(options.configDir, 'remote-settings.json'),
    ];
    for (const file of files) {
      const found = existsSync(file) ? routingOverrides(readFileSync(file, 'utf8')) : [];
      if (found.length > 0) {
        return `組織の管理設定（${file}）が推論の送り先を変えうるため、ローカルの会話を開始できません: ${found.join('、')}`;
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `組織の管理設定を読めないため、ローカルの会話を開始できません（${reason}）`;
  }
  return undefined;
}
