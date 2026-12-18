import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { userInfo } from 'node:os';

/**
 * 組織の管理設定が、ローカルの推論先を上書きしないかを調べる（Issue #2422）。
 *
 * 管理設定は`--settings`より優先されるため、接続先やプロキシの指定があると会話が外部へ送られる。
 * 中身を確かめられない管理設定があるときも、開始しない側に倒す。
 */

/** 推論の送り先・認証・経路を変えうる環境変数。`ANTHROPIC_MODEL`などのモデルの指定も含む。 */
const ROUTING_ENV =
  /^(?:ANTHROPIC_|CLAUDE_CODE_(?:USE_|OAUTH_|API_KEY|SUBAGENT_MODEL|MAX_CONTEXT_TOKENS|DISABLE_NONESSENTIAL_TRAFFIC)|AWS_BEARER_TOKEN_)|_PROXY$/i;
const ROUTING_KEYS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport'] as const;

const WINDOWS_POLICY_KEYS = [
  'HKLM\\SOFTWARE\\Policies\\ClaudeCode',
  'HKCU\\SOFTWARE\\Policies\\ClaudeCode',
];
const REG_QUERY_TIMEOUT_MS = 5_000;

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

/** 管理設定のファイル。配布元から取得した設定（`remote-settings.json`）は設定ディレクトリにある。 */
function settingsFiles(managedDir: string, configDir: string): string[] {
  const dropIns = join(managedDir, 'managed-settings.d');
  return [
    join(managedDir, 'managed-settings.json'),
    ...(existsSync(dropIns)
      ? readdirSync(dropIns)
          .filter((name) => name.endsWith('.json'))
          .map((name) => join(dropIns, name))
      : []),
    join(configDir, 'remote-settings.json'),
  ];
}

/** レジストリの値が無いことを確かめられたときだけ`false`。 */
function hasWindowsPolicy(key: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('reg', ['query', key], { timeout: REG_QUERY_TIMEOUT_MS }, (error) =>
      // キーが無ければ`reg`は1で終わる。それ以外の失敗は「あるかもしれない」とみなす
      resolve(error === null || error.code !== 1),
    );
  });
}

/** OSの仕組みで配られた管理設定のうち、中身を確かめられないもの。 */
async function unreadablePolicies(platform: NodeJS.Platform): Promise<string[]> {
  if (platform === 'darwin') {
    const base = '/Library/Managed Preferences';
    const file = 'com.anthropic.claudecode.plist';
    return [join(base, file), join(base, userInfo().username, file)].filter((p) => existsSync(p));
  }
  if (platform === 'win32') {
    const found = await Promise.all(
      WINDOWS_POLICY_KEYS.map(async (key) => ((await hasWindowsPolicy(key)) ? [key] : [])),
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
}

/** ローカルの会話を始められない理由。問題なければ`undefined`。 */
export async function managedSettingsRefusal(
  options: ManagedSettingsOptions,
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  const managedDir = options.managedDir ?? managedSettingsDir(platform);
  const policies = await unreadablePolicies(platform);
  if (policies.length > 0) {
    return `組織の管理設定（${policies.join('、')}）の中身を確認できないため、ローカルの会話を開始できません`;
  }
  try {
    for (const file of settingsFiles(managedDir, options.configDir)) {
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
