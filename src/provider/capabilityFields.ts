/**
 * CLIの応答から項目を読む小さな共通関数と、MCPサーバーの既定の失敗理由（Issue #2404）。
 * ClaudeとCodexの材料の読み取りで同じものを使う。
 */

export function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 配列から空でない文字列だけを取る。配列でなければ空。 */
export function readStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((v): v is string => typeof v === 'string' && v !== '');
}

/** 配列の各要素から`key`の文字列を取り、空でないものだけ返す。 */
export function readNamedList(raw: unknown, key: string): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map((entry) => asString(asRecord(entry)?.[key])).filter((n) => n !== '');
}

/** CLIが理由を添えなかったときの既定の失敗理由。 */
export const AUTH_REQUIRED_REASON = '認証が必要です';
export const CONNECT_FAILED_REASON = '接続に失敗しました';
