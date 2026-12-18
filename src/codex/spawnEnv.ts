/**
 * Codexの子プロセスの環境を組む（Issue #2427）。`process.env`を書き換えず、起動する子プロセスの
 * 分だけを作る。書き換えると同じ拡張ホストの他の拡張へ及ぶ。
 */

/**
 * プロファイルの子プロセスへ渡さない環境変数。`CODEX_HOME`の資格情報より優先されうるもの
 * （残すと別アカウントの会話がこの鍵で動く）と、状態DBの置き場所（残すと履歴が混ざる）。
 * 接続先を変える`OPENAI_BASE_URL`などは、社内の中継のために設定されうるので残す。
 * 名前で挙げているので、Codexが認証や状態DBの変数を足したらここへ加える。
 */
export const PROFILE_EXCLUDED_ENV_KEYS: readonly string[] = [
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'CODEX_ACCESS_TOKEN',
  'OPENAI_ORGANIZATION',
  'OPENAI_PROJECT',
  'OPENAI_FEDERATION_RULE_ID',
  'OPENAI_IDENTITY_TOKEN_FILE',
  'OPENAI_IDENTITY_TOKEN_SOURCE',
  'CODEX_SQLITE_HOME',
];

/** `PROFILE_EXCLUDED_ENV_KEYS`を除いた写しを返す。Windowsは大文字小文字を区別しないため、綴りの違いも外す。元は変えない。 */
export function withoutProfileExcludedEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (PROFILE_EXCLUDED_ENV_KEYS.includes(key.toUpperCase())) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** `CODEX_HOME`を差し替えた環境から、既存の綴り違い（Windowsの`Codex_Home`など）を除く。 */
function withCodexHome(source: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (key.toUpperCase() !== 'CODEX_HOME') {
      out[key] = value;
    }
  }
  out['CODEX_HOME'] = home;
  return out;
}

/**
 * 子プロセスへ渡す環境。
 * - プロファイル（`profileHome`あり）: `CODEX_HOME`をそこへ向け、認証の環境変数を外す
 * - 既定: 設定`codexHome`が空でなければ`CODEX_HOME`だけ足す。空なら`undefined`（spawnは継承する）
 */
export function codexSpawnEnv(options: {
  /** プロファイルのホーム。省略すると既定のアカウント。 */
  profileHome?: string | undefined;
  /** 設定`codexHome`。プロファイルのときは使わない。 */
  configuredHome?: string | undefined;
  base?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv | undefined {
  const base = options.base ?? process.env;
  if (options.profileHome !== undefined) {
    return withCodexHome(withoutProfileExcludedEnv(base), options.profileHome);
  }
  const configured = options.configuredHome?.trim() ?? '';
  if (configured === '') {
    return undefined;
  }
  return withCodexHome(base, configured);
}

/**
 * 利用者が端末で実行するログインのコマンド。ホームと実行ファイルは引用符で囲む。
 * Windowsの端末の既定はPowerShellなので、そこでは`$env:`で設定し、終わったら元の値へ戻す。
 * APIキーの環境変数は、残るとログインが別のアカウントを見るので外す。
 */
export function codexLoginCommand(
  home: string,
  executable = 'codex',
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    // PowerShellは`'`のほか‘’‚‛も単引用符として扱うので、どれも重ねてエスケープする
    const ps = (s: string): string =>
      `'${s.replace(/['\u2018\u2019\u201A\u201B]/g, (c) => c + c)}'`;
    const keys = [...PROFILE_EXCLUDED_ENV_KEYS, 'CODEX_HOME'].map((k) => `'${k}'`).join(',');
    const remove = 'Remove-Item "Env:$k" -ErrorAction SilentlyContinue';
    return [
      '$saved=@{}',
      `foreach ($k in ${keys}) { $saved[$k]=[Environment]::GetEnvironmentVariable($k); ${remove} }`,
      `$env:CODEX_HOME=${ps(home)}`,
      `& ${ps(executable)} login`,
      `foreach ($k in $saved.Keys) { if ($saved[$k]) { Set-Item "Env:$k" $saved[$k] } else { ${remove} } }`,
    ].join('; ');
  }
  const sh = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
  return `env ${PROFILE_EXCLUDED_ENV_KEYS.map((k) => `-u ${k}`).join(' ')} CODEX_HOME=${sh(home)} ${sh(executable)} login`;
}
