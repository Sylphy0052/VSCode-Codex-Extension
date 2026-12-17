import type { RootGrant } from '../session/rootGrants';

/**
 * 追加ルートをClaude Codeの起動引数にする（Issue #2420）。
 *
 * - 全ての追加ルートへ`--add-dir <実パス>`を渡す
 * - 読取専用のルートがあるときだけ`--settings`を1回渡す。Editのdeny規則はbypassPermissionsでも効き、
 *   sandboxの`denyWrite`が規則では見抜けないBash・pythonからの書込を止める。`Write(...)`の規則は
 *   CLIが「Edit規則だけが効く」と警告するため使わない
 * - `--add-dir`は可変長なので、`--mcp-config`など後続のフラグより前に入れる（呼び出し側）
 */
export function claudeRootArgs(grants: readonly RootGrant[]): string[] {
  if (grants.length === 0) {
    return [];
  }
  const args = ['--add-dir', ...grants.map((g) => g.realPath)];
  const readOnly = grants.filter((g) => g.access === 'read').map((g) => g.realPath);
  if (readOnly.length > 0) {
    args.push('--settings', JSON.stringify(claudeReadOnlySettings(readOnly)));
  }
  return args;
}

/** 読取専用ルートを書込不可にする`--settings`の中身。 */
export function claudeReadOnlySettings(readOnlyPaths: readonly string[]): object {
  return {
    permissions: {
      // `//`始まりはファイルシステムのルートからの絶対パス
      deny: readOnlyPaths.map((p) => `Edit(/${p}/**)`),
    },
    sandbox: {
      enabled: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      filesystem: { denyWrite: [...readOnlyPaths] },
    },
  };
}
