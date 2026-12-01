import { describe, expect, it } from 'vitest';
import { MAX_RELOAD_RESUMES } from '../../src/orchestrator/reloadResumePrompt';
import { findOpenGate } from '../../src/orchestrator/taskRunGates';
import {
  applyReloadAutoResume,
  reconcileTaskRunOnReload,
  RELOAD_HALT_REASON,
  RELOAD_LIMIT_REASON,
  restartStageAfterReload,
} from '../../src/orchestrator/taskRunReload';
import {
  completeStage,
  getTask,
  type OrchestratedTask,
  type TaskRun,
} from '../../src/orchestrator/taskRunState';
import {
  FIXTURE_NOW,
  makeRun,
  makeTask,
  runningTask,
  withOpenGate,
} from '../helpers/taskRunFixture';

const NO_FACTS = new Map();

function task(run: TaskRun, taskId: string): OrchestratedTask {
  const found = getTask(run, taskId);
  if (found === undefined) {
    throw new Error('タスクが無い');
  }
  return found;
}

/** 再読み込み後の復元と、専有権を取れた後の自動再開の操作を続けて行う。 */
function reload(run: TaskRun): TaskRun {
  const reconciled = reconcileTaskRunOnReload(run, NO_FACTS, FIXTURE_NOW, { autoResume: true });
  return applyReloadAutoResume(reconciled, FIXTURE_NOW);
}

describe('reconcileTaskRunOnReload（Issue #2225）', () => {
  it('自動再開が有効なら承認済みのrunを一時停止にしない', () => {
    const run = makeRun([runningTask('T1', 'implement', 'session-1')]);

    const next = reconcileTaskRunOnReload(run, NO_FACTS, FIXTURE_NOW, { autoResume: true });

    expect(next.haltedByUser).toBe(false);
    expect(task(next, 'T1').pause).toMatchObject({ reload: true, phase: 'resuming' });
  });

  it('自動再開が無効なら承認済みのrunを一時停止にする', () => {
    const run = makeRun([runningTask('T1', 'implement')]);

    for (const next of [
      reconcileTaskRunOnReload(run, NO_FACTS, FIXTURE_NOW),
      reconcileTaskRunOnReload(run, NO_FACTS, FIXTURE_NOW, { autoResume: false }),
    ]) {
      expect(next.haltedByUser).toBe(true);
      expect(task(next, 'T1').haltCause).toBe('reload');
      expect(applyReloadAutoResume(next, FIXTURE_NOW)).toBe(next);
    }
  });

  it('人が止めていたrunは一時停止のまま残し、工程を自動でやり直さない', () => {
    const run: TaskRun = { ...makeRun([runningTask('T1', 'implement')]), haltedByUser: true };

    const next = reload(run);

    expect(next.haltedByUser).toBe(true);
    expect(task(next, 'T1').stages.implement.status).toBe('halted');
    expect(task(next, 'T1').haltCause).toBe('reload');
    expect(task(next, 'T1').reloadAttempts).toBeUndefined();
  });

  it('中断したrunには自動でやり直す印を残さない', () => {
    const run: TaskRun = {
      ...makeRun([runningTask('T1', 'implement')]),
      suspendedAt: FIXTURE_NOW.toISOString(),
    };

    const next = reload(run);

    expect(task(next, 'T1').haltCause).toBe('reload');
    expect(task(next, 'T1').stages.implement.status).toBe('halted');
  });
});

describe('applyReloadAutoResume（Issue #2225）', () => {
  it('会話の記録が無い工程は未着手へ戻して回数を数える', () => {
    const next = reload(makeRun([runningTask('T1', 'implement')]));

    expect(task(next, 'T1').stages.implement.status).toBe('notStarted');
    expect(task(next, 'T1').attention).toBe('none');
    expect(task(next, 'T1').failure).toBeUndefined();
    expect(task(next, 'T1').reloadAttempts).toEqual({ implement: 1 });
  });

  it('同じ会話を開き直す工程は再開待ちのまま回数を数える', () => {
    const next = reload(makeRun([runningTask('T1', 'implement', 'session-1')]));

    expect(task(next, 'T1').stages.implement.status).toBe('running');
    expect(task(next, 'T1').reloadAttempts).toEqual({ implement: 1 });
  });

  it('開き直した回数が試行の上限に達した工程は、新しい会話で始め直す', () => {
    const running = runningTask('T1', 'implement', 'session-1');
    const record = running.stages.implement;
    const exhausted: OrchestratedTask = {
      ...running,
      stages: {
        ...running.stages,
        implement: {
          ...record,
          attempts: record.attempts.map((a) => ({ ...a, reloadResumes: MAX_RELOAD_RESUMES })),
        },
      },
    };

    const next = reload(makeRun([exhausted]));

    expect(task(next, 'T1').stages.implement.status).toBe('notStarted');
  });

  it.each([
    ['やり直す', undefined],
    ['開き直す', 'session-1'],
  ])('%s回数が上限に達した工程だけを止め、runと他の工程は進める', (_label, sessionRef) => {
    const run = makeRun([
      runningTask('T1', 'implement', sessionRef, {
        reloadAttempts: { implement: MAX_RELOAD_RESUMES },
      }),
      runningTask('T2', 'implement'),
    ]);

    const next = reload(run);

    expect(next.haltedByUser).toBe(false);
    expect(task(next, 'T1').stages.implement.status).toBe('halted');
    expect(task(next, 'T1').failure).toBe(RELOAD_LIMIT_REASON);
    expect(task(next, 'T1').haltCause).toBe('reload');
    expect(task(next, 'T1').pause).toBeUndefined();
    expect(task(next, 'T2').stages.implement.status).toBe('notStarted');
  });

  it('上限で止めた工程は次の再読み込みでもやり直さない', () => {
    const run = makeRun([
      runningTask('T1', 'implement', undefined, {
        reloadAttempts: { implement: MAX_RELOAD_RESUMES },
      }),
    ]);

    const next = reload(reload(run));

    expect(task(next, 'T1').failure).toBe(RELOAD_LIMIT_REASON);
    expect(task(next, 'T1').reloadAttempts).toEqual({ implement: MAX_RELOAD_RESUMES });
  });

  it('mergeとcleanupは自動でやり直さない', () => {
    const next = reload(makeRun([runningTask('T1', 'mergeCleanup', 'session-1')]));

    expect(task(next, 'T1').stages.mergeCleanup.status).toBe('halted');
    expect(task(next, 'T1').failure).toBe(RELOAD_HALT_REASON);
    expect(task(next, 'T1').haltCause).toBe('reload');
  });

  it('関門の判定中だったタスクはユーザーの判断待ちにし、他のタスクは進める', () => {
    const run = withOpenGate(
      makeRun([makeTask('T1', 'implement', 'halted'), runningTask('T2', 'implement')]),
      'T1',
      'gate-1',
      'stageFailed',
    );
    expect(findOpenGate(task(run, 'T1'))?.status).toBe('judging');

    const next = reload(run);

    expect(task(next, 'T1').stages.implement.status).toBe('halted');
    expect(findOpenGate(task(next, 'T1'))?.status).toBe('awaitingUser');
    expect(task(next, 'T2').stages.implement.status).toBe('notStarted');
  });

  it('終わった工程の回数は完了で消す', () => {
    const running = runningTask('T1', 'implement', 'session-1', {
      reloadAttempts: { implement: 2 },
    });

    const next = completeStage(
      makeRun([running]),
      {
        taskId: 'T1',
        executionId: running.executionId,
        stage: 'implement',
        attemptId: 'a-T1',
      },
      { stage: 'implement', pullRequest: { number: 1, url: 'https://example.com/pull/1' } },
      FIXTURE_NOW,
    );

    expect(task(next, 'T1').stages.implement.status).toBe('done');
    expect(task(next, 'T1').reloadAttempts).toBeUndefined();
  });
});

describe('restartStageAfterReload（Issue #2225）', () => {
  it('実行中の工程を未着手へ戻して回数を数える', () => {
    const next = restartStageAfterReload(
      makeRun([runningTask('T1', 'implement', 'session-1')]),
      'T1',
      FIXTURE_NOW,
    );

    expect(task(next, 'T1').stages.implement.status).toBe('notStarted');
    expect(task(next, 'T1').currentAttemptId).toBeUndefined();
    expect(task(next, 'T1').reloadAttempts).toEqual({ implement: 1 });
  });
});
