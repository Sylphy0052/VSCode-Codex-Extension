import { describe, expect, it } from 'vitest';
import { listFailedAttempts, locateFailure } from '../../src/orchestrator/failureLocator';
import { haltStage, NO_FAILURE_REASON, type TaskRun } from '../../src/orchestrator/taskRunState';
import { FIXTURE_NOW, makeRun, runningTask } from '../helpers/taskRunFixture';

/** 実装工程に新しい実行回`a<n>`（会話`s<n>`）を始めた状態にする。やり直しの遷移の代わり。 */
function startAttempt(run: TaskRun, n: number, withSession = true): TaskRun {
  const sessionRef = withSession ? `s${String(n)}` : undefined;
  const task = run.tasks.T1!;
  const record = task.stages.implement;
  // 1回目の失敗の記録は引き継がない
  const base = { ...record.attempts[0]! };
  delete base.failure;
  return {
    ...run,
    tasks: {
      T1: {
        ...task,
        currentAttemptId: `a${n}`,
        attention: 'none',
        failure: undefined,
        stages: {
          ...task.stages,
          implement: {
            ...record,
            status: 'running',
            attempts: [
              ...record.attempts,
              { ...base, attemptId: `a${n}`, kind: 'retry', endedAt: undefined, sessionRef },
            ],
          },
        },
      },
    },
  };
}

function fail(run: TaskRun, reason: string, callId?: string): TaskRun {
  return haltStage(run, 'T1', 'failed', reason, FIXTURE_NOW, { callId });
}

/** 1回目（会話s1）と2回目（会話s2）が失敗し、3回目（会話s3）が動いているrun。 */
function threeAttempts(): TaskRun {
  let run = makeRun([runningTask('T1', 'implement', 's1', { currentAttemptId: 'a1' })]);
  run = {
    ...run,
    tasks: {
      T1: {
        ...run.tasks.T1!,
        stages: {
          ...run.tasks.T1!.stages,
          implement: {
            ...run.tasks.T1!.stages.implement,
            attempts: [{ ...run.tasks.T1!.stages.implement.attempts[0]!, attemptId: 'a1' }],
          },
        },
      },
    },
  };
  run = fail(run, '1回目: テストが落ちた', 'item-1');
  run = startAttempt(run, 2);
  run = fail(run, '2回目: lintが落ちた', 'item-2');
  return startAttempt(run, 3);
}

describe('haltStage records per-attempt failures (Issue #2413)', () => {
  it('keeps the failure of each attempt after the task failure is cleared by a retry', () => {
    const run = threeAttempts();
    expect(run.tasks.T1!.failure).toBeUndefined();
    const attempts = run.tasks.T1!.stages.implement.attempts;
    expect(attempts.map((a) => a.failure?.reason)).toEqual([
      '1回目: テストが落ちた',
      '2回目: lintが落ちた',
      undefined,
    ]);
    expect(attempts[1]!.failure).toEqual({
      reason: '2回目: lintが落ちた',
      at: FIXTURE_NOW.toISOString(),
      callId: 'item-2',
    });
  });

  it('records no failure for stopped or awaitingUser', () => {
    for (const attention of ['stopped', 'awaitingUser'] as const) {
      const run = haltStage(threeAttempts(), 'T1', attention, '理由', FIXTURE_NOW, {
        callId: 'item-3',
      });
      expect(run.tasks.T1!.stages.implement.attempts[2]!.failure).toBeUndefined();
      expect(run.tasks.T1!.stages.implement.attempts[2]!.endedAt).toBeDefined();
    }
  });

  it('records a fixed reason when failed without a failure text', () => {
    for (const attention of ['failed', 'needsAction'] as const) {
      const run = haltStage(threeAttempts(), 'T1', attention, undefined, FIXTURE_NOW);
      expect(run.tasks.T1!.stages.implement.attempts[2]!.failure).toEqual({
        reason: NO_FAILURE_REASON,
        at: FIXTURE_NOW.toISOString(),
        callId: undefined,
      });
      expect(run.tasks.T1!.failure).toBeUndefined();
    }
  });

  it('leaves attempts untouched and keeps only the task failure when no attempt is running', () => {
    const base = makeRun([runningTask('T1', 'implement', 's1', { currentAttemptId: undefined })]);
    const run = haltStage(base, 'T1', 'failed', '開く前に失敗した', FIXTURE_NOW, { callId: 'x' });
    const attempt = run.tasks.T1!.stages.implement.attempts[0]!;
    expect(attempt.failure).toBeUndefined();
    expect(attempt.endedAt).toBeUndefined();
    expect(run.tasks.T1!.failure).toBe('開く前に失敗した');
  });

  it('does not record a failure when a person stops the stage', () => {
    const run = haltStage(threeAttempts(), 'T1', 'stopped', '人が止めた', FIXTURE_NOW);
    expect(run.tasks.T1!.stages.implement.attempts[2]!.failure).toBeUndefined();
  });
});

describe('locateFailure', () => {
  it('moves from the 2nd failure to the 2nd call, not the latest attempt', () => {
    const located = locateFailure(threeAttempts(), 'T1', 'implement', 2);
    expect(located).toEqual({
      ok: true,
      provider: 'claude',
      sessionRef: 's2',
      callId: 'item-2',
      errorRef: { reason: '2回目: lintが落ちた', at: FIXTURE_NOW.toISOString(), callId: 'item-2' },
    });
  });

  it('opens the conversation of the run engine CLI', () => {
    const run = { ...threeAttempts(), engine: 'codex' as const };
    const located = locateFailure(run, 'T1', 'implement', 1);
    expect(located.ok && located.provider).toBe('codex');
    expect(located.ok && located.sessionRef).toBe('s1');
  });

  it('refuses attempts that did not fail or do not exist', () => {
    const run = threeAttempts();
    expect(locateFailure(run, 'T1', 'implement', 3)).toEqual({
      ok: false,
      reason: '指定した実行回は失敗していません',
    });
    expect(locateFailure(run, 'T1', 'implement', 4).ok).toBe(false);
    expect(locateFailure(run, 'T1', 'implement', 0).ok).toBe(false);
    expect(locateFailure(run, 'T1', 'review', 1).ok).toBe(false);
    expect(locateFailure(run, 'T9', 'implement', 1).ok).toBe(false);
  });

  it('returns the saved reason when the attempt failed before opening a conversation', () => {
    const run = fail(startAttempt(threeAttempts(), 4, false), '4回目: セッションを開けなかった');
    const located = locateFailure(run, 'T1', 'implement', 4);
    expect(located.ok).toBe(false);
    expect(!located.ok && located.errorRef?.reason).toBe('4回目: セッションを開けなかった');
  });

  it('counts the conversation after a handoff as its own attempt and returns that conversation', () => {
    // 1回目（会話s1）は失敗せず引き継ぎ、2回目（引き継ぎ後の会話s2）が失敗した
    let run = makeRun([runningTask('T1', 'implement', 's1', { currentAttemptId: 'a1' })]);
    run = startAttempt(run, 2);
    const task = run.tasks.T1!;
    const attempts = task.stages.implement.attempts.map((a) =>
      a.attemptId === 'a2' ? { ...a, kind: 'handoff' as const } : a,
    );
    run = {
      ...run,
      tasks: {
        T1: {
          ...task,
          stages: { ...task.stages, implement: { ...task.stages.implement, attempts } },
        },
      },
    };
    run = fail(run, '引き継ぎ後に失敗した', 'item-7');
    expect(listFailedAttempts(run.tasks.T1!).map((f) => [f.attempt, f.sessionRef])).toEqual([
      [2, 's2'],
    ]);
    const located = locateFailure(run, 'T1', 'implement', 2);
    expect(located.ok && located.sessionRef).toBe('s2');
    expect(located.ok && located.callId).toBe('item-7');
    expect(locateFailure(run, 'T1', 'implement', 1).ok).toBe(false);
  });

  it('lists failed attempts with 1-based numbers', () => {
    const listed = listFailedAttempts(threeAttempts().tasks.T1!);
    expect(listed.map((f) => [f.stage, f.attempt, f.sessionRef])).toEqual([
      ['implement', 1, 's1'],
      ['implement', 2, 's2'],
    ]);
  });
});
