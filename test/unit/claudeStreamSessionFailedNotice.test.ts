import { describe, expect, it } from 'vitest';
import type { ChatItem } from '../../src/appserver/chatState';
import { ClaudeStreamSession, type ClaudeSpawnPort } from '../../src/claude/streamSession';
import { emptyClaudeConfig } from '../../src/claude/types';
import type { Logger } from '../../src/log';
import { createFakeChildProcess } from '../helpers/fakeChildProcess';

const fakeLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};

const SESSION_ID = '11111111-1111-1111-1111-111111111111';

/** 発言を1件送り、応答中にしたセッション。 */
function createBusySession() {
  const { proc } = createFakeChildProcess();
  const spawnProcess: ClaudeSpawnPort = () => proc;
  const session = new ClaudeStreamSession(
    () => 'claude',
    fakeLogger,
    () => undefined,
    () => undefined,
    () => undefined,
    undefined,
    spawnProcess,
  );
  session.start({
    cwd: '/w',
    target: { kind: 'new' },
    sessionId: SESSION_ID,
    config: emptyClaudeConfig,
  });
  const receive = (event: Record<string, unknown>): void => {
    proc.stdout.emit('data', Buffer.from(`${JSON.stringify(event)}\n`));
  };
  receive({ type: 'system', subtype: 'init', session_id: SESSION_ID });
  session.send('直して');
  expect(session.getState().busy).toBe(true);
  return { session, proc, receive };
}

function assistantText(text: string): Record<string, unknown> {
  return {
    type: 'assistant',
    uuid: 'a1',
    message: { id: 'm1', model: '<synthetic>', content: [{ type: 'text', text }] },
  };
}

function notices(session: ClaudeStreamSession): ChatItem[] {
  return session.getState().items.filter((item) => item.id.startsWith('turnFailed:'));
}

describe('ClaudeStreamSession: 失敗したことを会話に残す（Issue #2639）', () => {
  it('発言を伴わない失敗は、注記を1件だけ足す', () => {
    const { session, receive } = createBusySession();
    const result = {
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      uuid: 'r1',
    };
    receive(result);
    receive(result);

    expect(session.getState().busy).toBe(false);
    expect(notices(session).map((item) => item.detail)).toEqual(['応答が失敗した']);
  });

  it('errorsに理由があれば注記へ書く', () => {
    const { session, receive } = createBusySession();
    receive({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['connection reset'],
    });

    expect(notices(session).map((item) => item.detail)).toEqual([
      '応答が失敗した（connection reset）',
    ]);
  });

  it('CLIが失敗の文言を発言として流していれば、重ねて足さない', () => {
    const { session, receive } = createBusySession();
    const text = 'API Error: 500 fake upstream failure';
    receive(assistantText(text));
    receive({ type: 'result', subtype: 'success', is_error: true, result: text });

    expect(session.getState().turnFailed).toBe(true);
    expect(session.getState().items.some((item) => item.text === text)).toBe(true);
    expect(notices(session)).toHaveLength(0);
  });

  it('途中まで応答してから別の理由で失敗したら、注記を足す', () => {
    const { session, receive } = createBusySession();
    receive(assistantText('調べます'));
    receive({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 500' });

    expect(notices(session).map((item) => item.detail)).toEqual([
      '応答が失敗した（API Error: 500）',
    ]);
  });

  it('認証切れと成功では足さない', () => {
    const auth = createBusySession();
    auth.receive({
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: 'Not logged in · Please run /login',
    });
    expect(auth.session.getState().turnAuthFailed).toBe(true);
    expect(notices(auth.session)).toHaveLength(0);

    const ok = createBusySession();
    ok.receive({ type: 'result', subtype: 'success', result: '直しました' });
    expect(notices(ok.session)).toHaveLength(0);
  });

  it('利用者が中断したあとに届く失敗のresultでは足さない', () => {
    const { session, receive } = createBusySession();
    session.interrupt();
    receive({ type: 'result', subtype: 'error_during_execution', is_error: true });

    expect(notices(session)).toHaveLength(0);
  });

  it('応答中にプロセスが落ちたら足し、応答中でなければ足さない', () => {
    const busy = createBusySession();
    busy.proc.emit('exit', null);
    expect(busy.session.getState().busy).toBe(false);
    expect(notices(busy.session).map((item) => item.detail)).toEqual([
      '応答が失敗した（Claude Codeのプロセスが終了した）',
    ]);

    const idle = createBusySession();
    idle.receive({ type: 'result', subtype: 'success', result: '直しました' });
    idle.proc.emit('exit', 0);
    expect(notices(idle.session)).toHaveLength(0);
  });
});

describe('ClaudeStreamSession: やり直し中の注記を残さない（Issue #2834）', () => {
  const retry = {
    type: 'system',
    subtype: 'api_retry',
    attempt: 1,
    max_retries: 10,
    retry_delay_ms: 500,
  };
  const retryNotices = (session: ClaudeStreamSession): ChatItem[] =>
    session.getState().items.filter((item) => item.detail.includes('やり直している'));

  it('中断ボタンで止めると、resultが届かなくても注記が消える', () => {
    const { session, receive } = createBusySession();
    receive(retry);
    expect(retryNotices(session)).toHaveLength(1);

    session.interrupt();

    expect(session.getState().busy).toBe(false);
    expect(retryNotices(session)).toHaveLength(0);

    // 止めた後に遅れて届いた行でも、出し直さない
    receive(retry);
    expect(retryNotices(session)).toHaveLength(0);
  });

  it('やり直し中に中断すると、切れた本文が遅れて届いても失敗とは出さない', () => {
    const { session, receive } = createBusySession();
    receive({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
    receive({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '一' } },
    });
    receive({
      type: 'stream_event',
      event: { type: 'message_stop' },
      abandoned_blocks: { api_message_id: 'm1', from_block_index: 0 },
    });
    receive(retry);
    session.interrupt();
    // CLI 2.1.354で実測した、中断の後に届く並び。やり直しの断片が先に届くこともある
    receive({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm2' } } });
    receive({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '一' } },
    });
    expect(session.getState().busy).toBe(false);
    receive({
      type: 'assistant',
      aborted: true,
      message: { id: 'm2', content: [{ type: 'text', text: '一' }] },
    });
    expect(session.getState().busy).toBe(false);
    receive({ type: 'result', subtype: 'error_during_execution', is_error: true, uuid: 'r1' });

    expect(session.getState().busy).toBe(false);
    expect(notices(session)).toHaveLength(0);
    // 次のターンは今までどおり応答中になる
    receive({ type: 'system', subtype: 'init', session_id: SESSION_ID });
    expect(session.getState().busy).toBe(true);
    expect(
      session
        .getState()
        .items.filter((item) => item.kind === 'agentMessage')
        .map((item) => item.text),
    ).toEqual(['一']);
  });

  it('取り込み待ちの指示が残っていて応答中のままでも、中断すると注記が消える', () => {
    const { session, receive } = createBusySession();
    receive(retry);
    session.sendOrQueue('急いで');
    session.flushQueue();
    expect(session.getState().held).toHaveLength(1);
    expect(retryNotices(session)).toHaveLength(1);

    session.interrupt();

    expect(session.getState().busy).toBe(true);
    expect(retryNotices(session)).toHaveLength(0);
  });

  it('やり直し中にプロセスが落ちると、注記が消える', () => {
    const { session, proc, receive } = createBusySession();
    receive(retry);
    proc.emit('exit', 1);
    expect(retryNotices(session)).toHaveLength(0);
  });
});
