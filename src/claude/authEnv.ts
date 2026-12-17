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
 * `settings.json`の`env`にあると、別アカウントの資格情報や接続先を持ち込むもの。`ANTHROPIC_`は
 * 接続先（`ANTHROPIC_BASE_URL`）や認証ヘッダ（`ANTHROPIC_CUSTOM_HEADERS`）も含むため全体を見るが、
 * `ANTHROPIC_MODEL`のようなモデルの指定では起動を止めないよう、名前に`MODEL`を含むものは除く。
 * Windowsの環境変数は大文字小文字を区別しないため、比較も区別しない。
 */
const SETTINGS_CREDENTIAL_PATTERN =
  /^(?:ANTHROPIC_(?!.*MODEL)|CLAUDE_CODE_OAUTH_|CLAUDE_CODE_API_KEY|CLAUDE_CODE_USE_|AWS_BEARER_TOKEN_)/i;

/** `settings.json`の最上位で、資格情報を取り出すコマンドを指定するキー。 */
const SETTINGS_CREDENTIAL_KEYS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport'] as const;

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
    // PowerShellは`'`のほか‘’‚‛も単引用符として扱うので、どれも重ねてエスケープする
    const ps = (s: string): string =>
      `'${s.replace(/['\u2018\u2019\u201A\u201B]/g, (c) => c + c)}'`;
    return `$env:CLAUDE_CONFIG_DIR=${ps(configDir)}; & ${ps(executable)} auth login; Remove-Item Env:CLAUDE_CONFIG_DIR`;
  }
  const sh = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
  return `CLAUDE_CONFIG_DIR=${sh(configDir)} ${sh(executable)} auth login`;
}

/** 認証を上書きしうる環境変数を除いた写しを返す。元は変えない。 */
export function withoutAuthEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    // Windowsの環境変数は大文字小文字を区別しないため、綴りの違いでも外す
    const upper = key.toUpperCase();
    if (AUTH_ENV_PREFIXES.some((p) => upper.startsWith(p))) {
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
 * 空なら空を返す。JSONとして解釈できないときは、CLIが別の解釈で読む可能性を残さないよう、
 * 中身を確かめられなかったことを1件として返す（止める側に倒す）。名前はファイル由来なので、
 * 画面に出す前に制御文字を除いて長さと件数を絞る。
 */
export function settingsAuthOverrides(settingsJson: string): string[] {
  const text = settingsJson.replace(/^\uFEFF/, '');
  if (text.trim() === '') {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [UNPARSABLE_SETTINGS];
  }
  if (parsed === null || typeof parsed !== 'object') {
    return [];
  }
  const settings = parsed as Record<string, unknown>;
  const found: string[] = [];
  for (const key of SETTINGS_CREDENTIAL_KEYS) {
    const value = settings[key];
    if (typeof value === 'string' && value.trim() !== '') found.push(key);
  }
  const envSection = settings['env'];
  if (envSection !== null && typeof envSection === 'object') {
    for (const key of Object.keys(envSection)) {
      if (SETTINGS_CREDENTIAL_PATTERN.test(key)) found.push(`env.${displayKey(key)}`);
    }
  }
  if (found.length <= MAX_LISTED_OVERRIDES) {
    return found;
  }
  return [
    ...found.slice(0, MAX_LISTED_OVERRIDES),
    `ほか${String(found.length - MAX_LISTED_OVERRIDES)}件`,
  ];
}

/** 解釈できない`settings.json`を表す、`settingsAuthOverrides`の要素。 */
export const UNPARSABLE_SETTINGS = 'JSONとして解釈できない内容';

const MAX_LISTED_OVERRIDES = 5;
const MAX_KEY_LENGTH = 64;

/** ファイル由来のキー名を、画面とログに出せる形にする。 */
function displayKey(key: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = key.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  return plain.length > MAX_KEY_LENGTH ? `${plain.slice(0, MAX_KEY_LENGTH)}…` : plain;
}
