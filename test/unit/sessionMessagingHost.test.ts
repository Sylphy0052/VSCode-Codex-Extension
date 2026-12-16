import { afterEach, describe, expect, it } from 'vitest';

import type { SessionBridgePort, SessionSummary } from '../../src/orchestrator/sessionBridge';
import {
  startSessionMessagingHost,
  type SessionMessagingHost,
} from '../../src/orchestrator/sessionMessagingHost';

/**
 * 通常のチャットセッション向けメッセージング用MCPサーバ（Issue #1305）。
 *
 * 確かめるのは「宛先が束縛されるまで・失効した後は誰も名乗れない」ことと、
 * 「runを前提にした道具が通常の会話へ漏れない」ことの2点。どちらも実体（`extension.ts`）を
 * 通さずHTTPの口から直接叩いて見る。
 */

const WINDOW_ID = '11111111-2222-3333-4444-555555555555';

function fakeBridge(): SessionBridgePort & { sent: { to: string; body: string }[] } {
  const sent: { to: string; body: string }[] = [];
  return {
    sent,
    listSessions: (): readonly SessionSummary[] => [],
    send: async (target, body) => {
      sent.push({ to: target.threadId, body });
      return { ok: true };
    },
    ask: async () => ({ ok: true, questionId: 'q1' }),
    askResult: async () => ({ ok: true, status: 'done' as const, answer: 'a' }),
  };
}

function toolCall(url: string, name: string, args: Record<string, unknown>): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
}

function toolsList(url: string): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
}

describe('startSessionMessagingHost（Issue #1305）', () => {
  let host: SessionMessagingHost | undefined;

  afterEach(async () => {
    await host?.close();
    host = undefined;
  });

  it('bindするまでは404、bindすると宛先refを送信元として通り、disposeすると再び404になる', async () => {
    const bridge = fakeBridge();
    host = await startSessionMessagingHost({ windowId: WINDOW_ID, sessionBridge: () => bridge });
    const registration = host.register('codex');

    // スレッドidが確定する前は、URLを知っていても一切受け付けない
    const beforeBind = await toolsList(registration.url);
    expect(beforeBind.status).toBe(404);

    registration.bind('thread-1');
    const afterBind = await toolCall(registration.url, 'send_message', {
      to: `session:claude:${WINDOW_ID}:thread-2`,
      body: 'hello',
      expectReply: false,
    });
    expect(afterBind.status).toBe(200);
    expect(bridge.sent).toHaveLength(1);
    expect(bridge.sent[0]?.to).toBe('thread-2');
    // 送信元の名乗りはURLのトークンから解決した宛先refに固定される（引数では名乗れない）
    expect(bridge.sent[0]?.body).toContain(`session:codex:${WINDOW_ID}:thread-1`);

    registration.dispose();
    const afterDispose = await toolsList(registration.url);
    expect(afterDispose.status).toBe(404);
    // 二度disposeしても壊れない（タブを閉じたときと明示的な解放が重なりうる）
    expect(() => registration.dispose()).not.toThrow();
  });

  it('runを前提にした道具は見えず、名前を推測して呼んでも拒否される', async () => {
    const bridge = fakeBridge();
    host = await startSessionMessagingHost({ windowId: WINDOW_ID, sessionBridge: () => bridge });
    const registration = host.register('claude');
    registration.bind('thread-1');

    const listed = await toolsList(registration.url);
    const body = (await listed.json()) as { result: { tools: { name: string }[] } };
    const names = body.result.tools.map((tool) => tool.name).sort();
    expect(names).toEqual(['ask_session', 'ask_session_result', 'list_sessions', 'send_message']);

    const listTasks = await toolCall(registration.url, 'list_tasks', {});
    const rejected = (await listTasks.json()) as { error?: { code: number } };
    expect(rejected.error?.code).toBe(-32602);

    const askOrchestrator = await toolCall(registration.url, 'ask_orchestrator', {
      question: 'これは通るべきではない',
      blocking: false,
    });
    const rejectedAsk = (await askOrchestrator.json()) as { error?: { code: number } };
    expect(rejectedAsk.error?.code).toBe(-32602);
  });

  it('recall_lineageは口があるときだけ見え、呼び出し元は接続から決まる（Issue #2372）', async () => {
    const bridge = fakeBridge();
    const calls: { callerSessionId: string; sessionId?: string | undefined }[] = [];
    host = await startSessionMessagingHost({
      windowId: WINDOW_ID,
      sessionBridge: () => bridge,
      recallLineage: async (args) => {
        calls.push(args);
        return { ok: args.sessionId !== 'denied', text: `年表 ${args.callerSessionId}` };
      },
    });
    const registration = host.register('claude');
    registration.bind('thread-9');

    const listed = await toolsList(registration.url);
    const body = (await listed.json()) as {
      result: { tools: { name: string; description: string }[] };
    };
    const tool = body.result.tools.find((t) => t.name === 'recall_lineage');
    expect(tool?.description).toContain('一連の作業・経緯・最初の目的を問われたら呼ぶ');

    const ok = await toolCall(registration.url, 'recall_lineage', { sessionId: 'x1' });
    const okBody = (await ok.json()) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    expect(okBody.result.content[0]?.text).toBe('年表 thread-9');
    expect(okBody.result.isError).toBeUndefined();
    expect(calls[0]).toMatchObject({ callerSessionId: 'thread-9', sessionId: 'x1' });

    const denied = await toolCall(registration.url, 'recall_lineage', { sessionId: 'denied' });
    const deniedBody = (await denied.json()) as { result: { isError?: boolean } };
    expect(deniedBody.result.isError).toBe(true);

    const badArg = await toolCall(registration.url, 'recall_lineage', { sessionId: 5 });
    const badBody = (await badArg.json()) as { result: { isError?: boolean } };
    expect(badBody.result.isError).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('recall_lineageの口が無ければ見えず、呼んでも拒否される', async () => {
    const bridge = fakeBridge();
    host = await startSessionMessagingHost({ windowId: WINDOW_ID, sessionBridge: () => bridge });
    const registration = host.register('codex');
    registration.bind('thread-1');
    const listed = await toolsList(registration.url);
    const body = (await listed.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name)).not.toContain('recall_lineage');
    const res = await toolCall(registration.url, 'recall_lineage', {});
    const rejected = (await res.json()) as { error?: { code: number } };
    expect(rejected.error?.code).toBe(-32602);
  });

  it('discussの口が無ければdiscuss系は見えず、呼んでも拒否される（Issue #2418）', async () => {
    const bridge = fakeBridge();
    host = await startSessionMessagingHost({ windowId: WINDOW_ID, sessionBridge: () => bridge });
    const registration = host.register('antigravity');
    registration.bind('thread-1');
    const listed = await toolsList(registration.url);
    const body = (await listed.json()) as { result: { tools: { name: string }[] } };
    const names = body.result.tools.map((t) => t.name);
    expect(names).not.toContain('discuss');
    expect(names).not.toContain('discuss_result');
    const res = await toolCall(registration.url, 'discuss', {});
    const rejected = (await res.json()) as { error?: { code: number } };
    expect(rejected.error?.code).toBe(-32602);
  });

  it('discussの口があれば全プロバイダの会話に見え、呼び出し元は接続のrefになる', async () => {
    const bridge = fakeBridge();
    const calls: string[] = [];
    host = await startSessionMessagingHost({
      windowId: WINDOW_ID,
      sessionBridge: () => bridge,
      discussion: () => ({
        start: async (callerRef) => {
          calls.push(callerRef);
          return { accepted: true, discussionId: 'd1', reason: 'ok' };
        },
        result: () => ({ status: 'running', reason: '進行中' }),
      }),
    });
    const registration = host.register('antigravity');
    registration.bind('thread-7');
    const listed = await toolsList(registration.url);
    const body = (await listed.json()) as { result: { tools: { name: string }[] } };
    const names = body.result.tools.map((t) => t.name);
    expect(names).toContain('discuss');
    expect(names).toContain('discuss_result');
    const res = await toolCall(registration.url, 'discuss', {
      topic: 't',
      participants: [{ to: 'session:codex:w:a' }, { to: 'session:claude:w:b' }],
      chair: 'session:codex:w:a',
    });
    const ok = (await res.json()) as { result: { isError?: boolean } };
    expect(ok.result.isError).toBeUndefined();
    expect(calls).toEqual([`session:antigravity:${WINDOW_ID}:thread-7`]);
    const empty = await toolCall(registration.url, 'discuss_result', { discussionId: '' });
    const emptyBody = (await empty.json()) as { result: { isError?: boolean } };
    expect(emptyBody.result.isError).toBe(true);
  });
});
