// BASE（#2382）。ホストとwebviewの両方で使う。履歴一覧のAgentProviderとは独立。
import type { PendingPrompt, PromptSubmission } from './prompt';
import { isSessionProvider, type SessionProvider } from '../orchestrator/sessionBridge';

export interface ConversationRef {
  readonly provider: SessionProvider;
  readonly environmentId: string;
  /** ホストで解決する不透明な参照。認証情報は含めない。 */
  readonly accountRef: string;
  readonly sessionId: string;
}

export interface ConversationTarget extends ConversationRef {
  readonly windowId: string;
  readonly rootId: string;
  readonly generation: number;
}

export interface ConversationState {
  readonly target: ConversationTarget;
  readonly revision: number;
}

/** startだけはtarget.sessionIdが一時ID。応答も一時IDを返し、dataに確定IDを載せる。 */
export interface ConversationOperations {
  start: { payload: null; data: { sessionId: string; subscriptionId: string } };
  resume: { payload: null; data: { subscriptionId: string } };
  send: { payload: { text: string }; data: { turnId: string } };
  answerPrompt: { payload: { pendingRequestId: string; submission: PromptSubmission }; data: null };
  reject: { payload: { approvalId: string }; data: null };
  interrupt: { payload: { turnId: string }; data: null };
  unsubscribe: { payload: { subscriptionId: string }; data: null };
}

export type ConversationFeature = keyof ConversationOperations;

export type ConversationRequest<F extends ConversationFeature = ConversationFeature> = {
  [K in F]: {
    feature: K;
    requestId: string;
    target: ConversationTarget;
    expectedRevision: number;
    payload: ConversationOperations[K]['payload'];
  };
}[F];

export type ConversationFailure = { ok: false } & (
  | { reason: 'unsupported'; recovery: 'checkCapabilities' }
  | { reason: 'denied'; recovery: 'checkPermissions' }
  | { reason: 'unauthenticated'; recovery: 'login' }
  // 結果不明の変更は再送せず、状態を読み直す。
  | { reason: 'stale' | 'cancelled' | 'timeout' | 'failed'; recovery: 'reload' }
);

// 成功時だけ操作ごとにdataが異なる。失敗理由と復旧方法は全操作で共通。
export type ConversationResult<F extends ConversationFeature = ConversationFeature> =
  ConversationState & { requestId: string } & (
      | { [K in F]: { feature: K; ok: true; data: ConversationOperations[K]['data'] } }[F]
      | ({ feature: F } & ConversationFailure)
    );

/** 各接続処理でCLIの通知を変換する。購読はunsubscribeまで有効。 */
export type ConversationEventBody =
  | { kind: 'output'; turnId: string; text: string }
  | { kind: 'approval'; approvalId: string }
  | { kind: 'question'; turnId: string; prompt: PendingPrompt }
  | { kind: 'resolved'; pendingRequestId: string }
  | { kind: 'turnEnded'; turnId: string }
  /** 会話に出し続ける警告（Issue #2856）。空文字なら消す。 */
  | { kind: 'warning'; text: string };

export type ConversationEvent = ConversationState & {
  subscriptionId: string;
} & ConversationEventBody;

export interface ConversationAdapter {
  readonly provider: SessionProvider;
  /** 接続時に確認した操作だけをsupportedとする。未記載は未確認。 */
  readonly capabilities: Partial<
    Record<ConversationFeature, 'supported' | 'denied' | 'unsupported'>
  >;
  execute(
    request: ConversationRequest,
    emit: (event: ConversationEvent) => void,
  ): Promise<ConversationResult>;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validCounter(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function sameConversationTarget(a: ConversationTarget, b: ConversationTarget): boolean {
  return (
    isSessionProvider(a.provider) &&
    a.provider === b.provider &&
    a.environmentId === b.environmentId &&
    a.accountRef === b.accountRef &&
    a.sessionId === b.sessionId &&
    a.windowId === b.windowId &&
    a.rootId === b.rootId &&
    a.generation === b.generation
  );
}

export interface PendingConversationRequest {
  ok: true;
  cancel(): void;
  /** 適用直前の状態と照合する。無関係な応答では正しい応答を待ち続ける。 */
  accept(
    result: ConversationResult,
    current: ConversationState,
  ): { result: ConversationResult; nextTarget: ConversationTarget } | undefined;
}

/**
 * ホストで検証した要求を送る前に1回だけ呼ぶ。requestIdは再利用しない。
 * 画面の切替・破棄時はcancelし、既存の購読は別途unsubscribeする。
 */
export function prepareConversationRequest(
  request: ConversationRequest,
  current: ConversationState,
  adapter: Pick<ConversationAdapter, 'provider' | 'capabilities'>,
): PendingConversationRequest | ConversationFailure {
  const { feature, requestId, expectedRevision } = request;
  const target = { ...request.target };
  if (!isSessionProvider(target.provider) || adapter.provider !== target.provider) {
    return { ok: false, reason: 'unsupported', recovery: 'checkCapabilities' };
  }
  if (
    !validId(requestId) ||
    !validCounter(target.generation) ||
    !validCounter(expectedRevision) ||
    ![
      target.environmentId,
      target.accountRef,
      target.sessionId,
      target.windowId,
      target.rootId,
    ].every(validId)
  ) {
    return { ok: false, reason: 'failed', recovery: 'reload' };
  }
  if (!sameConversationTarget(target, current.target) || current.revision !== expectedRevision) {
    return { ok: false, reason: 'stale', recovery: 'reload' };
  }
  const support = adapter.capabilities[feature];
  if (support === 'denied') {
    return { ok: false, reason: 'denied', recovery: 'checkPermissions' };
  }
  if (support !== 'supported') {
    return { ok: false, reason: 'unsupported', recovery: 'checkCapabilities' };
  }

  let pending = true;
  return {
    ok: true,
    cancel() {
      pending = false;
    },
    accept(result, latest) {
      if (!sameConversationTarget(target, latest.target) || latest.revision !== expectedRevision) {
        pending = false;
      }
      if (
        !pending ||
        result.requestId !== requestId ||
        result.feature !== feature ||
        !sameConversationTarget(target, result.target) ||
        !validCounter(result.revision) ||
        result.revision < expectedRevision
      ) {
        return undefined;
      }
      let nextTarget = target;
      if (result.ok && result.feature === 'start') {
        if (!validId(result.data.sessionId)) return undefined;
        nextTarget = { ...target, sessionId: result.data.sessionId };
      }
      pending = false;
      return { result, nextTarget };
    },
  };
}
