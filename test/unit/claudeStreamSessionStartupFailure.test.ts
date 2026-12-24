import { describe, expect, it } from 'vitest';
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
const REASON = `No conversation found with session ID: ${SESSION_ID}`;

type Target = Parameters<ClaudeStreamSession['start']>[0]['target'];

const RESUME: Target = { kind: 'resume', sessionId: SESSION_ID };
/** 途中の発言からの分岐。 */
const CUT_FORK: Target = {
  kind: 'fork',
  sessionId: '22222222-2222-2222-2222-222222222222',
  resumeSessionAt: '33333333-3333-3333-3333-333333333333',
};

function resume(target = RESUME, onForkLaunch?: ClaudeStreamSession['onForkLaunch']) {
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
  session.onForkLaunch = onForkLaunch;
  session.start({
    cwd: '/w',
    target,
    sessionId: target.kind === 'fork' ? SESSION_ID : undefined,
    config: emptyClaudeConfig,
  });
  return {
    session,
    proc,
    receive: (event: Record<string, unknown>) =>
      proc.stdout.emit('data', Buffer.from(`${JSON.stringify(event)}\n`)),
    startup: () =>
      session
        .getState()
        .items.filter((item) => item.id.startsWith('startupFailed'))
        .map((item) => item.detail),
    turnFailures: () =>
      session.getState().items.filter((item) => item.id.startsWith('turnFailed:')).length,
  };
}

describe('ClaudeStreamSession: 最初の発言より前の失敗を会話に残す（Issue #2824）', () => {
  it('失敗のresultと終了が続けて届いても、理由を1件だけ残す', () => {
    const { proc, receive, startup } = resume();
    proc.stderr.emit('data', Buffer.from(`${REASON}\n`));
    receive({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: [REASON],
    });
    proc.emit('exit', 1);

    expect(startup()).toEqual([`Claude Codeが会話を始められずに終わりました: ${REASON}`]);
  });

  it('resultが無ければ、警告ではなくstderrの最後の行を理由にする', () => {
    const { proc, startup } = resume();
    proc.stderr.emit('data', Buffer.from(`Warning: something\n${REASON}\n`));
    proc.emit('exit', 1);

    expect(startup()).toEqual([`Claude Codeが会話を始められずに終わりました: ${REASON}`]);
  });

  it('理由が無くても、終了したことを残す', () => {
    const { proc, startup } = resume();
    proc.emit('exit', 1);

    expect(startup()).toEqual([
      'Claude Codeが会話を始められずに終わりました: CLIが終了しました (code 1)',
    ]);
  });

  it('発言を送った後の失敗は、ターンの失敗だけを知らせる', () => {
    const { session, proc, startup, turnFailures } = resume();
    session.send('続けて');
    proc.emit('exit', 1);

    expect(startup()).toEqual([]);
    expect(turnFailures()).toBe(1);
  });

  it('途中の発言からの分岐は、受け手がいれば任せ、いなければ会話に残す', () => {
    const outcomes: unknown[] = [];
    const handled = resume(CUT_FORK, (outcome) => outcomes.push(outcome));
    handled.proc.emit('exit', 1);
    expect(outcomes).toHaveLength(1);
    expect(handled.startup()).toEqual([]);

    const restored = resume(CUT_FORK);
    restored.proc.emit('exit', 1);
    expect(restored.startup()).toHaveLength(1);
  });

  it('会話が始まった後の終了では、起動の失敗と書かない', () => {
    const { proc, receive, startup } = resume();
    receive({ type: 'system', subtype: 'init', session_id: SESSION_ID });
    proc.emit('exit', 1);

    expect(startup()).toEqual([]);
  });
});
