/**
 * 設定ディレクトリの認証より優先されうる環境変数を外す（Issue #2427）。残すと、別アカウントの
 * 会話や計測が環境変数のアカウントで動いてしまう。待機中の使用率計測とプロファイルの会話で共用する。
 */

/**
 * 認証・接続先・認証方式を差し替える環境変数の接頭辞。個別に列挙すると漏れるので接頭辞で外す。
 * `ANTHROPIC_MODEL`のような認証でない値も外れるが、モデルなどは起動引数で渡すため影響しない。
 * - `ANTHROPIC_`: `ANTHROPIC_API_KEY`・`ANTHROPIC_AUTH_TOKEN`・`ANTHROPIC_BASE_URL`・`ANTHROPIC_CUSTOM_HEADERS`など
 * - `CLAUDE_CODE_OAUTH_`: `CLAUDE_CODE_OAUTH_TOKEN`・`CLAUDE_CODE_OAUTH_REFRESH_TOKEN`など
 * - `CLAUDE_CODE_API_KEY`: `CLAUDE_CODE_API_KEY_*`（ファイル記述子で鍵を渡すもの）
 * - `CLAUDE_CODE_USE_`: `CLAUDE_CODE_USE_BEDROCK`・`CLAUDE_CODE_USE_VERTEX`など
 * - `AWS_BEARER_TOKEN_`: Bedrockの鍵
 */
const AUTH_ENV_PREFIXES = [
  'ANTHROPIC_',
  'CLAUDE_CODE_OAUTH_',
  'CLAUDE_CODE_API_KEY',
  'CLAUDE_CODE_USE_',
  'AWS_BEARER_TOKEN_',
];

/**
 * `settings.json`の`env`にあると、別アカウントの資格情報を持ち込むもの。`ANTHROPIC_MODEL`のような
 * 資格情報でない値で起動を止めないよう、プロセスの環境変数より狭く取る。
 */
const SETTINGS_CREDENTIAL_PATTERN =
  /^(?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_|CLAUDE_CODE_API_KEY|CLAUDE_CODE_USE_|AWS_BEARER_TOKEN_)/;

/** プロファイルの設定ディレクトリでCLIを動かす環境。認証の環境変数は外す。 */
export function profileEnvironment(configDir: string): NodeJS.ProcessEnv {
  return { ...withoutAuthEnv(process.env), CLAUDE_CONFIG_DIR: configDir };
}

/**
 * 利用者がターミナルで実行するログインのコマンド。設定ディレクトリと実行ファイルは引用符で囲む。
 * Windowsのターミナルの既定はPowerShellなので、そこでは`$env:`で設定し、終わったら外す。
 */
export function profileLoginCommand(
  configDir: string,
  executable = 'claude',
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    const ps = (s: string): string => `'${s.replace(/'/g, "''")}'`;
    return `$env:CLAUDE_CONFIG_DIR=${ps(configDir)}; & ${ps(executable)} auth login; Remove-Item Env:CLAUDE_CONFIG_DIR`;
  }
  const sh = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
  return `CLAUDE_CONFIG_DIR=${sh(configDir)} ${sh(executable)} auth login`;
}

/** 認証を上書きしうる環境変数を除いた写しを返す。元は変えない。 */
export function withoutAuthEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (AUTH_ENV_PREFIXES.some((p) => key.startsWith(p))) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * 既定の`settings.json`のうち、`--settings`でプロファイルの会話へ渡すと別アカウントの資格情報を
 * 持ち込みうるものの名前（`apiKeyHelper`、`env`の資格情報）。CLIが`--settings`のこれらを
 * 使うかは確かめていないため、含まれていればプロファイルの起動を止める側に倒す。
 * 壊れているときは空を返す（CLI自身も読めないため、持ち込まれない）。
 */
export function settingsAuthOverrides(settingsJson: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(settingsJson);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== 'object') {
    return [];
  }
  const settings = parsed as { apiKeyHelper?: unknown; env?: unknown };
  const found: string[] = [];
  if (typeof settings.apiKeyHelper === 'string' && settings.apiKeyHelper.trim() !== '') {
    found.push('apiKeyHelper');
  }
  if (settings.env !== null && typeof settings.env === 'object') {
    for (const key of Object.keys(settings.env)) {
      if (SETTINGS_CREDENTIAL_PATTERN.test(key)) found.push(`env.${key}`);
    }
  }
  return found;
}
