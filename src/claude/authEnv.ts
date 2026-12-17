/**
 * 設定ディレクトリの認証より優先されうる環境変数を外す（Issue #2427）。残すと、別アカウントの
 * 会話や計測が環境変数のアカウントで動いてしまう。待機中の使用率計測とプロファイルの会話で共用する。
 */

const AUTH_ENV_KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

/**
 * 接続先や認証方式を差し替える環境変数の接頭辞（`ANTHROPIC_BASE_URL`・`ANTHROPIC_CUSTOM_HEADERS`・
 * `CLAUDE_CODE_USE_BEDROCK`/`CLAUDE_CODE_USE_VERTEX` など）。個別に列挙すると漏れるので接頭辞で外す。
 */
const AUTH_ENV_PREFIXES = ['ANTHROPIC_', 'CLAUDE_CODE_USE_', 'AWS_BEARER_TOKEN_'];

/** プロファイルの設定ディレクトリでCLIを動かす環境。認証の環境変数は外す。 */
export function profileEnvironment(configDir: string): NodeJS.ProcessEnv {
  return { ...withoutAuthEnv(process.env), CLAUDE_CONFIG_DIR: configDir };
}

/** 利用者がターミナルで実行するログインのコマンド。設定ディレクトリは引用符で囲む。 */
export function profileLoginCommand(configDir: string): string {
  return `CLAUDE_CONFIG_DIR='${configDir.replace(/'/g, `'\\''`)}' claude auth login`;
}

/** 認証を上書きしうる環境変数を除いた写しを返す。元は変えない。 */
export function withoutAuthEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (AUTH_ENV_KEYS.includes(key) || AUTH_ENV_PREFIXES.some((p) => key.startsWith(p))) {
      continue;
    }
    out[key] = value;
  }
  return out;
}
