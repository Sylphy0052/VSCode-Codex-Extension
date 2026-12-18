import { isUnauthorizedError } from '../appserver/chatState';

/**
 * app-serverの通知から、認証の状態の変化を読む（Issue #2427）。vscodeには依存しない。
 * `turn/completed`の`unauthorized`は`ChatState.turnAuthFailed`が運ぶので、ここでは読まない。
 *
 * - `expired`: 認証切れ。`threadId`があればその会話だけ、無ければその接続の会話すべて
 * - `recovered`: ログイン状態に戻った（`account/updated`の`authMode`が文字列）
 * - `undefined`: 何も変えない
 */
export type AuthSignal =
  { kind: 'expired'; threadId: string | undefined } | { kind: 'recovered' } | undefined;

function rec(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

export function readAuthSignal(method: string, params: Record<string, unknown>): AuthSignal {
  const threadId = typeof params['threadId'] === 'string' ? params['threadId'] : undefined;
  switch (method) {
    case 'error':
      // 再試行の間は、まだ失敗が確定していない
      if (params['willRetry'] === true) return undefined;
      return isUnauthorizedError(rec(params['error'])) ? { kind: 'expired', threadId } : undefined;
    case 'account/updated': {
      // reason付きでも届くので、authModeの有無だけで決める。キー自体が無ければ何も変えない
      if (!('authMode' in params)) return undefined;
      const mode = params['authMode'];
      if (mode === null) return { kind: 'expired', threadId: undefined };
      return typeof mode === 'string' ? { kind: 'recovered' } : undefined;
    }
    default:
      return undefined;
  }
}
