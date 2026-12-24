/**
 * `codex app-server`の起動引数。設定`codex.additionalArgs`の値を後ろに足す（Issue #2759）。
 * 空文字は、サブコマンドの名前と読まれて起動に失敗するため外す。
 */
export function appServerArgs(additionalArgs: readonly string[]): string[] {
  return ['app-server', ...additionalArgs.filter((arg) => arg !== '')];
}

/** 起動できなかった理由に、確かめる設定の名前を添える。引数を足していなければそのまま返す。 */
export function withArgsHint(message: string, args: readonly string[]): string {
  return args.length > 1
    ? `${message}。起動引数が原因なら、設定「codex.additionalArgs」を直してください。詳しい理由は出力「Agent Sessions」にあります`
    : message;
}
