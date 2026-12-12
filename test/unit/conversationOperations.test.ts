import { describe, expect, expectTypeOf, it } from 'vitest';
import { isSessionProvider, type SessionProvider } from '../../src/orchestrator/sessionBridge';
import {
  prepareConversationRequest,
  type ConversationAdapter,
  type ConversationEvent,
  type ConversationFailure,
  type ConversationRequest,
  type ConversationResult,
  type ConversationTarget,
} from '../../src/provider/conversation';
import { PROVIDER_IDS, type ProviderId } from '../../src/provider/id';
import type { McProvider } from '../../src/webview/missionControl/protocol';

const providers = ['claude', 'codex', 'antigravity'] as const;
const target: ConversationTarget = {
  provider: 'claude',
  environmentId: 'local',
  accountRef: 'account-1',
  sessionId: 'same',
  windowId: 'window-1',
  rootId: 'root-1',
  generation: 2,
};
const current = { target, revision: 4 };
const request: ConversationRequest<'send'> = {
  feature: 'send',
  requestId: 'request-1',
  target,
  expectedRevision: current.revision,
  payload: { text: 'hello' },
};
const response: ConversationResult<'send'> = {
  feature: 'send',
  requestId: request.requestId,
  target,
  revision: 5,
  ok: true,
  data: { turnId: 'turn-1' },
};
const connection = { provider: target.provider, capabilities: { send: 'supported' } } as const;

function pending() {
  const result = prepareConversationRequest(request, current, connection);
  if (!result.ok) throw new Error(result.reason);
  return result;
}

describe('BASEの操作受付', () => {
  it('履歴と既存画面の接続先は2種類のまま', () => {
    expect(PROVIDER_IDS).toEqual(['codex', 'claude']);
    expectTypeOf<ProviderId>().toEqualTypeOf<'claude' | 'codex'>();
    expectTypeOf<McProvider>().toEqualTypeOf<ProviderId>();
  });

  it('未知の接続先を要求と応答の両方で拒否する', () => {
    const unknown = { ...target, provider: 'other' as SessionProvider };
    expect(isSessionProvider(unknown.provider)).toBe(false);
    expect(
      prepareConversationRequest(
        { ...request, target: unknown },
        { ...current, target: unknown },
        { ...connection, provider: unknown.provider },
      ),
    ).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(pending().accept({ ...response, target: unknown }, current)).toBeUndefined();
  });

  it('未確認・未対応・別の接続先へは送らず、権限不足を区別する', () => {
    for (const adapter of [
      { ...connection, capabilities: {} },
      { ...connection, capabilities: { send: 'unsupported' } },
      { ...connection, provider: 'codex' },
    ] as const) {
      expect(prepareConversationRequest(request, current, adapter)).toMatchObject({
        ok: false,
        reason: 'unsupported',
      });
    }
    expect(
      prepareConversationRequest(request, current, {
        ...connection,
        capabilities: { send: 'denied' },
      }),
    ).toEqual({ ok: false, reason: 'denied', recovery: 'checkPermissions' });
  });

  it('送信前に対象と版が一致することを確かめる', () => {
    for (const state of [
      { ...current, target: { ...target, rootId: 'other' } },
      { ...current, revision: 5 },
    ]) {
      expect(prepareConversationRequest(request, state, connection)).toEqual({
        ok: false,
        reason: 'stale',
        recovery: 'reload',
      });
    }
    expect(
      prepareConversationRequest({ ...request, requestId: '' }, current, connection),
    ).toMatchObject({ ok: false, reason: 'failed' });
  });
});

describe('BASEの模擬応答', () => {
  it.each(providers)('%sと同じ会話ID・要求IDを使う他の2接続先の応答を捨てる', async (provider) => {
    const state = { ...current, target: { ...target, provider } };
    const adapter: ConversationAdapter = {
      provider,
      capabilities: connection.capabilities,
      async execute(req, emit) {
        emit({ ...state, subscriptionId: 'sub', kind: 'output', turnId: 'turn-1', text: 'reply' });
        return { ...response, target: req.target };
      },
    };
    const req = { ...request, target: state.target };
    const waiting = prepareConversationRequest(req, state, adapter);
    if (!waiting.ok) throw new Error(waiting.reason);
    for (const other of providers.filter((id) => id !== provider)) {
      const foreign = { ...response, target: { ...target, provider: other } };
      expect(waiting.accept(foreign, state)).toBeUndefined();
    }
    const events: ConversationEvent[] = [];
    const result = await adapter.execute(req, (event) => events.push(event));
    expect(events).toMatchObject([{ kind: 'output', target: state.target }]);
    expect(waiting.accept(result, state)).toEqual({ result, nextTarget: state.target });
    expect(waiting.accept(result, state)).toBeUndefined();
  });

  it('別会話・旧世代・別操作・別要求・古い版の応答は正しい応答を消費しない', () => {
    const waiting = pending();
    for (const change of [
      { sessionId: 'other' },
      { environmentId: 'remote' },
      { accountRef: 'other' },
      { windowId: 'other' },
      { rootId: 'other' },
      { generation: 1 },
    ]) {
      expect(
        waiting.accept({ ...response, target: { ...target, ...change } }, current),
      ).toBeUndefined();
    }
    expect(
      waiting.accept({ ...response, feature: 'interrupt', data: null }, current),
    ).toBeUndefined();
    expect(waiting.accept({ ...response, requestId: 'other' }, current)).toBeUndefined();
    expect(waiting.accept({ ...response, revision: 3 }, current)).toBeUndefined();
    expect(waiting.accept(response, current)?.result).toEqual(response);
  });

  it('要求と応答が一致しても、切替・再起動・版更新・取消の後は適用しない', () => {
    for (const latest of [
      { ...current, target: { ...target, sessionId: 'next' } },
      { ...current, target: { ...target, generation: 3 } },
      { ...current, revision: 5 },
    ]) {
      expect(pending().accept(response, latest)).toBeUndefined();
    }
    const waiting = pending();
    waiting.cancel();
    expect(waiting.accept(response, current)).toBeUndefined();
  });

  it('開始時の一時IDに一致した成功応答だけが確定IDを返す', () => {
    const start = { ...request, feature: 'start', payload: null } as const;
    const waiting = prepareConversationRequest(start, current, {
      provider: target.provider,
      capabilities: { start: 'supported' },
    });
    if (!waiting.ok) throw new Error(waiting.reason);
    const success = {
      ...response,
      feature: 'start',
      data: { sessionId: 'final', subscriptionId: 'sub' },
    } as const;
    const confirmed = { ...target, sessionId: 'final' };
    expect(waiting.accept({ ...success, target: confirmed }, current)).toBeUndefined();
    expect(waiting.accept(success, current)?.nextTarget).toEqual(confirmed);
    expect(waiting.accept(success, current)).toBeUndefined();
  });

  const failures: ConversationFailure[] = [
    { ok: false, reason: 'denied', recovery: 'checkPermissions' },
    { ok: false, reason: 'unsupported', recovery: 'checkCapabilities' },
    { ok: false, reason: 'stale', recovery: 'reload' },
    { ok: false, reason: 'cancelled', recovery: 'reload' },
    { ok: false, reason: 'timeout', recovery: 'reload' },
    { ok: false, reason: 'failed', recovery: 'reload' },
  ];
  it.each(failures)('$reasonの復旧方法を返し、遅れて届いた成功を捨てる', (failure) => {
    const waiting = pending();
    const result = {
      ...current,
      feature: request.feature,
      requestId: request.requestId,
      ...failure,
    };
    expect(waiting.accept(result, current)).toEqual({ result, nextTarget: target });
    expect(waiting.accept(response, current)).toBeUndefined();
  });
});
