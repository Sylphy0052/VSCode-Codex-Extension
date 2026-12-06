import { describe, expect, it } from 'vitest';
import { parseStartRoadmapOrchestratorToolArgs } from '../../src/orchestrator/messaging';
import { validateRoadmapPlan } from '../../src/orchestrator/roadmapImport';
import { isEndReviewTarget } from '../../src/orchestrator/taskRunEndReview';
import { resolveTaskPlan, type PlanTaskInput } from '../../src/orchestrator/taskRunPlan';
import {
  buildRoadmapInitialPlan,
  buildRoadmapPlanNodes,
} from '../../src/orchestrator/taskRunRoadmap';
import {
  assessTaskRun,
  decideStageStart,
  describeStalled,
  listOutOfScopeBlockers,
  listQueuedStages,
  listStagesAwaitingDecision,
} from '../../src/orchestrator/taskRunScheduler';
import {
  finishTaskRunIfDone,
  isTaskOutOfScope,
  setTaskRunScope,
  type OrchestratedTask,
  type TaskRun,
} from '../../src/orchestrator/taskRunState';
import { buildStagePrompt } from '../../src/orchestrator/taskStagePrompts';
import { FIXTURE_NOW, makeRun, makeTask } from '../helpers/taskRunFixture';

/** runの範囲（`start_roadmap_orchestrator`の`issueNumbers`。Issue #2221）。 */

const children = [11, 12, 13].map((issueNumber) => ({
  issueNumber,
  title: `子${String(issueNumber)}`,
  checked: issueNumber === 13,
}));

function existingTask(
  taskId: string,
  issueNumber: number,
  overrides: Partial<OrchestratedTask> = {},
): OrchestratedTask {
  const task = makeTask(taskId, 'implement', 'notStarted', {
    existingIssueNumber: issueNumber,
    issueNumber,
    ...overrides,
  });
  return {
    ...task,
    stages: {
      ...task.stages,
      issuePlan: { ...task.stages.issuePlan, status: 'skipped' },
      issueCreate: { ...task.stages.issueCreate, status: 'skipped' },
    },
  };
}

function doneTask(taskId: string, issueNumber: number): OrchestratedTask {
  const task = makeTask(taskId, 'mergeCleanup', 'done', {
    existingIssueNumber: issueNumber,
    issueNumber,
  });
  return task;
}

function scopedRun(tasks: readonly OrchestratedTask[], scope: readonly number[]): TaskRun {
  return {
    ...makeRun(tasks),
    roadmap: {
      issueNumber: 1,
      title: 'RM',
      scope,
      snapshot: {
        children: children.map((c) => ({
          issueNumber: c.issueNumber,
          title: c.title,
          completed: c.checked,
        })),
        plan: undefined,
        readAt: FIXTURE_NOW.toISOString(),
      },
    },
  };
}

const proposal = (id: string, existingIssueNumber: number | undefined): PlanTaskInput => ({
  id,
  title: id,
  summary: '',
  acceptanceCriteria: [],
  dependsOn: [],
  existingIssueNumber,
});

describe('初期計画と区画', () => {
  const planNodes = [
    { issueNumber: 12, dependsOn: [], wave: undefined },
    { issueNumber: 11, dependsOn: [12], wave: undefined },
    { issueNumber: 13, dependsOn: [], wave: undefined },
  ];

  it('未完了の子をタスクにし、範囲外の子に印を付ける', () => {
    const plan = buildRoadmapInitialPlan({
      roadmapIssueNumber: 1,
      children,
      planNodes,
      planSectionHash: 'h',
      closedIssueNumbers: new Set(),
      scope: [11],
      now: FIXTURE_NOW,
    });

    expect(plan.tasks.map((t) => [t.existingIssueNumber, t.outOfScope])).toEqual([
      [12, true],
      [11, undefined],
    ]);
    expect(plan.snapshot.children.find((c) => c.issueNumber === 13)?.completed).toBe(true);
    expect(plan.tasks[1]?.dependsOn).toEqual(['issue12']);
    // 初期計画の範囲外の子は、範囲外の既存Issueの追加として拒まない
    const run = scopedRun([], [11]);
    expect(resolveTaskPlan(run, plan.tasks).ok).toBe(true);
  });

  it('書き戻す区画は検証のエラーが0件', () => {
    const run = scopedRun(
      [existingTask('T1', 12), existingTask('T2', 11, { dependsOn: ['T1'] }), doneTask('T3', 13)],
      [11],
    );

    expect(validateRoadmapPlan(buildRoadmapPlanNodes(run, children), children)).toEqual([]);
  });
});

describe('工程の開始', () => {
  it('範囲外のタスクは判断待ち・開始待ちに出ず、start_stageで拒む', () => {
    const queued = existingTask('T3', 14);
    const run = scopedRun(
      [
        existingTask('T1', 11),
        existingTask('T2', 12),
        {
          ...queued,
          stages: {
            ...queued.stages,
            implement: {
              ...queued.stages.implement,
              pendingDecision: {
                model: 'm',
                effort: 'high',
                reason: 'r',
                instruction: undefined,
                decidedAt: FIXTURE_NOW.toISOString(),
                recommended: undefined,
              },
            },
          },
        },
      ],
      [11],
    );

    expect(listStagesAwaitingDecision(run)).toEqual([{ taskId: 'T1', stage: 'implement' }]);
    expect(listQueuedStages(run)).toEqual([]);
    expect(decideStageStart(run, 'T1', 'implement')).toEqual({ ok: true });
    expect(decideStageStart(run, 'T2', 'implement')).toMatchObject({ reason: 'outOfScope' });
  });

  it('着手済み・runが作るIssueのタスクは範囲外にしない', () => {
    const started = makeTask('T1', 'review', 'notStarted', { existingIssueNumber: 12 });
    const retried = existingTask('T2', 12);
    const withAttempt: OrchestratedTask = {
      ...retried,
      stages: {
        ...retried.stages,
        implement: {
          ...retried.stages.implement,
          attempts: [{ attemptId: 'a1' } as OrchestratedTask['stages']['implement']['attempts'][0]],
        },
      },
    };
    const fresh = makeTask('T3', 'issuePlan', 'notStarted');
    const run = scopedRun([started, withAttempt, fresh], [11]);

    expect(Object.values(run.tasks).map((t) => isTaskOutOfScope(run, t))).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('範囲外の依存先が未完了なら依存待ちのままで、該当を挙げる', () => {
    const run = scopedRun(
      [existingTask('T1', 12), existingTask('T2', 11, { dependsOn: ['T1'] })],
      [11],
    );

    expect(decideStageStart(run, 'T2', 'implement')).toMatchObject({
      reason: 'dependenciesUnmet',
    });
    expect(
      listOutOfScopeBlockers(run).map((b) => [b.task.taskId, b.blockers.map((d) => d.taskId)]),
    ).toEqual([['T2', ['T1']]]);
    expect(assessTaskRun(run)).toMatchObject({ kind: 'stalled' });
  });

  it('範囲外のタスク待ちで止まると、停滞の判定にその項目があり、理由の文に待つタスクが出る（Issue #2226 再現手順3）', () => {
    const run = scopedRun(
      [existingTask('T1', 12), existingTask('T2', 11, { dependsOn: ['T1'] })],
      [11],
    );

    const assessment = assessTaskRun(run);
    expect(assessment).toEqual({
      kind: 'stalled',
      blockers: [],
      outOfScopeWaits: [{ taskId: 'T2', waitingFor: ['T1'] }],
    });
    if (assessment.kind !== 'stalled') {
      throw new Error('stalledでない');
    }
    expect(describeStalled(assessment)).toBe('範囲外の未完了タスク待ち（T2はT1を待つ）');
    expect(describeStalled({ blockers: ['T3'], outOfScopeWaits: [] })).toBe('人の対応待ち（T3）');
  });

  it('範囲を置き換えると始められるタスクが変わる', () => {
    const run = scopedRun([existingTask('T1', 11), existingTask('T2', 12)], [11]);

    expect(listStagesAwaitingDecision(setTaskRunScope(run, [12]))).toEqual([
      { taskId: 'T2', stage: 'implement' },
    ]);
    expect(setTaskRunScope(run, [11])).toBe(run);
  });
});

describe('完了の判定', () => {
  it('範囲外のタスクを数えずにrunを終える', () => {
    const run = scopedRun([doneTask('T1', 11), existingTask('T2', 12)], [11]);

    expect(assessTaskRun(run)).toMatchObject({ kind: 'finished' });
    const finished = finishTaskRunIfDone(run, FIXTURE_NOW);
    expect(finished.finishedAt).toBe(FIXTURE_NOW.toISOString());
    expect(isEndReviewTarget(finished)).toBe(true);
  });
});

describe('propose_plan', () => {
  const run = scopedRun([existingTask('T1', 11), existingTask('T2', 12)], [11]);
  const current = [proposal('T1', 11), proposal('T2', 12)];

  it('範囲外の既存Issueを足す提案を拒む', () => {
    const result = resolveTaskPlan(run, [...current, proposal('new1', 14)]);

    expect(result).toMatchObject({ ok: false });
    expect(result.ok ? '' : result.message).toContain('#14');
  });

  it('計画にある範囲外のタスクと、新しく作るIssueのタスクは通す', () => {
    expect(resolveTaskPlan(run, [...current, proposal('new1', undefined)]).ok).toBe(true);
  });
});

describe('起動の引数と工程プロンプト', () => {
  it('issueNumbersは重複を除き、不正な値を拒む', () => {
    expect(
      parseStartRoadmapOrchestratorToolArgs({ reason: 'r', issueNumbers: [3, 3, 4] }),
    ).toMatchObject({ ok: true, value: { issueNumbers: [3, 4] } });
    for (const issueNumbers of [[], [0], ['3'], 3]) {
      expect(parseStartRoadmapOrchestratorToolArgs({ reason: 'r', issueNumbers }).ok).toBe(false);
    }
  });

  it('実装工程は、着手条件を満たすと確かめられなければask_orchestratorで止める', () => {
    const prompt = buildStagePrompt(
      {
        task: existingTask('T1', 11),
        ref: { taskId: 'T1', executionId: 'exec-T1', stage: 'implement', attemptId: 'a1' },
        instruction: undefined,
        cwd: '/w',
      },
      'nonce',
    );

    expect(prompt).toContain('着手条件');
    expect(prompt).toContain('実装せずask_orchestratorで止める');
  });
});
