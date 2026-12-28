/**
 * 調べるだけの会話（`TaskSessionInput.researchOnly`。Issue #2622）の起動引数。
 *
 * 設定ファイルの`permissions.allow`に当たる操作は、権限モードが`manual`でも承認の要求が届かずに
 * 通る。設定とMCPサーバーを読ませず、使えるツールも絞る。空の引数は`argvBuilder`が捨てるため、
 * 値なしの`--setting-sources`は`=`で渡す。
 *
 * 文書レビューの担当の評価（Issue #2631）が本番と同じ条件で動かすため、`vscode`に依存しない
 * このファイルに置く。
 */
export const RESEARCH_ONLY_CLAUDE_ARGS: readonly string[] = [
  '--setting-sources=',
  '--strict-mcp-config',
  '--tools',
  'Bash,Read,Glob,Grep,WebSearch',
];

/** `RESEARCH_ONLY_CLAUDE_ARGS`からBashを外したもの（`TaskSessionInput.noShell`。Issue #2923）。 */
export const RESEARCH_ONLY_NO_SHELL_CLAUDE_ARGS: readonly string[] = RESEARCH_ONLY_CLAUDE_ARGS.map(
  (arg) =>
    arg
      .split(',')
      .filter((tool) => tool !== 'Bash')
      .join(','),
);
