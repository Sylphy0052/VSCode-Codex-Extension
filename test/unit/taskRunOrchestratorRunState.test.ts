import { describe, expect, it } from 'vitest';
import { diffTaskRunEvents } from '../../src/orchestrator/taskRunOrchestrator';
import { openStageGate } from '../../src/orchestrator/taskRunGates';
import {
  formatTaskRunState,
  formatTaskRunSummary,
  parseTaskRunOrchestratorCall,
} from '../../src/orchestrator/taskRunOrchestratorTools';
import {
  approveTaskPlan,
  createTaskRun,
  proposeTaskPlan,
  setTaskRunScope,
  type TaskDraft,
  type TaskRun,
} from '../../src/orchestrator/taskRunState';
import { haltedTask, makeTask } from '../helpers/taskRunFixture';

/** Issue #1980: get_run_stateの差分取得・full・taskIds・完了済みタスクの畳み込み。 */

const NOW = new Date('2026-10-18T00:00:00Z');

function draft(taskId: string, overrides: Partial<TaskDraft> = {}): TaskDraft {
  return {
    taskId,
    title: `タスク${taskId}`,
    summary: '要約',
    acceptanceCriteria: ['基準'],
    dependsOn: [],
    existingIssueNumber: undefined,
    ...overrides,
  };
}

/** T1・T2は未着手、T3はrunで完了済み。 */
function makeRun(): TaskRun {
  const created = createTaskRun({
    runId: 'run-1',
    workspaceRoot: '/ws',
    engine: 'codex',
    maxParallel: 2,
    now: NOW,
  });
  const run = { ...created, taskOrder: ['T1', 'T2', 'T3'], nextTaskNumber: 4 };
  const approved = approveTaskPlan(
    proposeTaskPlan(
      run,
      [draft('T1'), draft('T2', { existingIssueNumber: 12 })],
      (id) => `exec-${id}`,
      NOW,
    ),
  );
  const done = makeTask('T3', 'mergeCleanup', 'done', {
    title: 'タスクT3',
    issueNumber: 13,
  });
  return {
    ...approved,
    taskOrder: [...approved.taskOrder, 'T3'],
    tasks: { ...approved.tasks, T3: done },
  };
}

/** T2の実装工程を実行中にする。 */
function advanceT2(run: TaskRun): TaskRun {
  const t2 = run.tasks['T2'];
  if (t2 === undefined) {
    throw new Error('T2が無い');
  }
  return {
    ...run,
    tasks: {
      ...run.tasks,
      T2: {
        ...t2,
        stages: { ...t2.stages, implement: { ...t2.stages.implement, status: 'running' } },
      },
    },
  };
}

const none = new Map();

describe('get_run_stateの差分取得（Issue #1980）', () => {
  it('同じ世代で2回続けて呼び状態が変わらなければ、2回目はタスク行が無く「変化なし」の1行だけになる', () => {
    const run = makeRun();
    const first = formatTaskRunState(run, none);
    expect(first.text).toContain('- T1 タスクT1');
    expect(first.text).toContain('- T2 タスクT2');
    expect(first.text).toContain('- T3 タスクT3');
    expect(first.text).toContain('初めての呼出し');

    const second = formatTaskRunState(run, none, [], undefined, first.shown);
    expect(second.text).not.toMatch(/^- T\d/m);
    expect(second.text).not.toContain('現在の工程:');
    expect(second.text).toContain('変化なし: 3件（T1, T2, T3）');
    expect(second.text).toContain('判断待ちの工程:');
  });

  it('2回の間に1タスクの工程が進むと、2回目はそのタスクの行だけが出る', () => {
    const run = makeRun();
    const first = formatTaskRunState(run, none);
    const second = formatTaskRunState(advanceT2(run), none, [], undefined, first.shown);
    expect(second.text).toContain('- T2 タスクT2');
    expect(second.text).toContain('implement=running');
    expect(second.text).not.toContain('- T1 タスクT1');
    expect(second.text).not.toContain('- T3 タスクT3');
    expect(second.text).toContain('変化なし: 2件（T1, T3）');
  });

  it('開いている関門があるタスクは、行が変わらなくても「変化なし」にせず毎回返す', () => {
    const run = advanceT2(makeRun());
    const t2 = run.tasks['T2'];
    if (t2 === undefined) {
      throw new Error('T2が無い');
    }
    const halted = {
      ...run,
      tasks: {
        ...run.tasks,
        T2: {
          ...t2,
          stages: {
            ...t2.stages,
            implement: { ...t2.stages.implement, status: 'halted' as const },
          },
        },
      },
    };
    const gated = openStageGate(
      halted,
      'T2',
      { gateId: 'g1', kind: 'stageFailed', detail: '失敗した' },
      NOW,
    );
    const first = formatTaskRunState(gated, none);
    expect(first.text).toContain('関門 gateId=g1');
    const second = formatTaskRunState(gated, none, [], undefined, first.shown);
    expect(second.text).toContain('関門 gateId=g1');
    expect(second.text).toContain('- T2 タスクT2');
    expect(second.text).toContain('変化なし: 2件（T1, T3）');
  });

  it('前回の記録が無ければ（新しい世代・圧縮の後）全タスクを返す', () => {
    const run = makeRun();
    formatTaskRunState(run, none);
    const fresh = formatTaskRunState(run, none, [], undefined, undefined);
    expect(fresh.text).toContain('- T1 タスクT1');
    expect(fresh.text).toContain('- T2 タスクT2');
    expect(fresh.text).not.toContain('変化なし');
  });

  it('full: trueは全タスクを返し、完了済みのタスクは1行に畳む', () => {
    const run = makeRun();
    const first = formatTaskRunState(run, none);
    const full = formatTaskRunState(run, none, [], { full: true, taskIds: undefined }, first.shown);
    expect(full.text).toContain('- T1 タスクT1');
    expect(full.text).toContain('- T2 タスクT2');
    expect(full.text).toMatch(/- T3 タスクT3 \/ Issue #13 \/ 終わり方: merge済み/);
    expect(full.text).not.toContain('変化なし');
    expect(full.text.match(/現在の工程:/g)?.length).toBe(2);
  });

  it('taskIdsで指定したタスクは完了済みでも全項目で返り、ほかのタスクは出ない', () => {
    const run = makeRun();
    const view = formatTaskRunState(run, none, [], { full: false, taskIds: ['T3', 'T9'] });
    expect(view.text).toContain('- T3 タスクT3');
    expect(view.text).toContain('現在の工程: 完了');
    expect(view.text).toContain('mergeCleanup=done');
    expect(view.text).not.toContain('- T1');
    expect(view.text).toContain('見つからないtaskId: T9');
  });

  it('計画から外れたタスクを知らせ、記録から消す', () => {
    const run = makeRun();
    const first = formatTaskRunState(run, none);
    const removed = { ...run, taskOrder: ['T1', 'T2'] };
    const second = formatTaskRunState(removed, none, [], undefined, first.shown);
    expect(second.text).toContain('計画から外れたタスク: T3');
    expect(second.shown.has('T3')).toBe(false);
  });

  it('通常の1タスクが既定表示の目安より長くても差分で取得できる', () => {
    const created = createTaskRun({
      runId: 'run-wide-task',
      workspaceRoot: '/ws',
      engine: 'claude',
      maxParallel: 2,
      now: NOW,
    });
    const dependencies = Array.from({ length: 1100 }, (_, i) => draft(`T${String(i + 1)}`));
    const target = draft('T1101', {
      existingIssueNumber: 1101,
      dependsOn: dependencies.map((task) => task.taskId),
    });
    const run = approveTaskPlan(
      proposeTaskPlan(created, [...dependencies, target], (id) => `exec-${id}`, NOW),
    );
    const ids = dependencies.map((task) => task.taskId);
    let previous: ReadonlyMap<string, string> | undefined;
    for (let start = 0; start < ids.length; start += 250) {
      previous = formatTaskRunState(
        run,
        none,
        [],
        { full: false, taskIds: ids.slice(start, start + 250) },
        previous,
      ).shown;
    }
    expect(previous?.size).toBe(ids.length);
    const first = formatTaskRunState(run, none, [], undefined, previous);
    expect(first.text).toContain('- T1101 タスクT1101');
    expect(first.text).toContain('T1100(未)');
    expect(first.shown.has('T1101')).toBe(true);
  });

  it('長い既定表示は見せたタスクだけを記録し、次の差分で続きを返す', () => {
    const created = createTaskRun({
      runId: 'run-long',
      workspaceRoot: '/ws',
      engine: 'claude',
      maxParallel: 2,
      now: NOW,
    });
    const done = Array.from({ length: 100 }, (_, i) =>
      makeTask(`T${String(i + 1)}`, 'mergeCleanup', 'done', {
        title: `タスク${String(i + 1)} ${'固定の長いタイトル'.repeat(18)}`,
        issueNumber: i + 1,
      }),
    );
    const approved = approveTaskPlan(created);
    const failed = haltedTask('T101', { failure: 'fixture.ts:317 型の不一致' });
    const failedWithoutReason = haltedTask('T102', { attention: 'failed' });
    const run = {
      ...approved,
      taskOrder: [...done.map((task) => task.taskId), failed.taskId, failedWithoutReason.taskId],
      tasks: {
        ...Object.fromEntries(done.map((task) => [task.taskId, task])),
        [failed.taskId]: failed,
        [failedWithoutReason.taskId]: failedWithoutReason,
      },
      nextTaskNumber: 103,
    };
    const first = formatTaskRunState(run, none);
    expect(first.text).toContain('表示: この世代で初めての呼出し（続きあり）');
    expect(first.text).toContain(`続きのタスク: ${String(102 - first.shown.size)}件`);
    expect(first.text).toMatch(
      /続きのタスク:[\s\S]+^- T101 [\s\S]+理由: fixture\.ts:317 型の不一致\n- T102 [\s\S]+^- T1 /m,
    );
    expect(first.shown.has('T1')).toBe(true);
    expect(first.shown.has('T100')).toBe(false);
    const second = formatTaskRunState(run, none, [], undefined, first.shown);
    expect(second.text).toContain('表示: 差分の一部');
    expect(second.text).not.toMatch(/^- T1 /m);
    expect(second.shown.size).toBeGreaterThan(first.shown.size);
    const full = formatTaskRunState(run, none, [], { full: true, taskIds: undefined });
    expect(full.shown.size).toBe(102);
    expect(full.text).not.toContain('続きのタスク');
  });

  it('長い既定表示では失敗に続けて未完了タスクのPRを返し、全件取得は計画順を保つ', () => {
    const failed = haltedTask('T102', { failure: 'fixture.ts:317 型の不一致' });
    const tasks = Array.from({ length: 100 }, (_, i) =>
      makeTask(`T${String(i + 1)}`, 'implement', 'notStarted', {
        title: '固定の長いタイトル'.repeat(18),
        dependsOn: [failed.taskId],
      }),
    );
    const pullRequest = { number: 101, url: 'https://example.test/pull/101' };
    const review = makeTask('T101', 'implement', 'notStarted', {
      dependsOn: [failed.taskId],
      pullRequest,
    });
    tasks.push(review, failed);
    const large = {
      ...makeRun(),
      engine: 'claude' as const,
      taskOrder: tasks.map(({ taskId }) => taskId),
      tasks: Object.fromEntries(tasks.map((task) => [task.taskId, task])),
    };
    const first = formatTaskRunState(large, none);
    expect(first.text.match(/^- T\d+ /gm)?.slice(0, 3)).toEqual(['- T102 ', '- T101 ', '- T1 ']);
    expect(first.text).toContain('PR: #101 https://example.test/pull/101');
    expect(first.shown.has(review.taskId)).toBe(true);
    const second = formatTaskRunState(large, none, [], undefined, first.shown);
    expect(second.text).not.toMatch(/^- T101 /m);
    const full = formatTaskRunState(large, none, [], { full: true, taskIds: undefined });
    expect(full.text.match(/^- T\d+ /gm)?.slice(-3)).toEqual(['- T100 ', '- T101 ', '- T102 ']);
  });

  it('導入文向けの要約はタスク数と状態別の件数を1行で返す', () => {
    const summary = formatTaskRunSummary(advanceT2(makeRun()));
    expect(summary).toBe(
      'run: run-1 / 計画: approved / タスク: 3件（完了1 / 実行中1 / 停止中0 / 未着手1） / 判断待ちの工程: 1件（うち通知の対象1件）',
    );
    expect(summary).not.toContain('\n');
  });
});

describe('get_run_stateの引数の検証（Issue #1980）', () => {
  it('引数なしは差分、fullとtaskIdsを受け取る', () => {
    expect(parseTaskRunOrchestratorCall('get_run_state', {})).toEqual({
      ok: true,
      call: { tool: 'get_run_state', request: { full: false, taskIds: undefined } },
    });
    expect(
      parseTaskRunOrchestratorCall('get_run_state', { full: true, taskIds: ['T1', 'T1', 'T2'] }),
    ).toEqual({
      ok: true,
      call: { tool: 'get_run_state', request: { full: true, taskIds: ['T1', 'T2'] } },
    });
  });

  it('不正なfull・taskIdsは断る', () => {
    expect(parseTaskRunOrchestratorCall('get_run_state', { full: 'yes' }).ok).toBe(false);
    expect(parseTaskRunOrchestratorCall('get_run_state', { taskIds: [] }).ok).toBe(false);
    expect(parseTaskRunOrchestratorCall('get_run_state', { taskIds: ['x'] }).ok).toBe(false);
    expect(parseTaskRunOrchestratorCall('get_run_state', { taskIds: 'T1' }).ok).toBe(false);
  });
});

describe('範囲外のタスク待ちで止まったときの知らせ（Issue #2226 再現手順3）', () => {
  /** 範囲は#11だけ。T1（#11）は範囲外のT2（#12、未完了）に依存する。 */
  function scopedRun(): TaskRun {
    const created = createTaskRun({
      runId: 'run-1',
      workspaceRoot: '/ws',
      engine: 'codex',
      maxParallel: 2,
      now: NOW,
    });
    const run = { ...created, taskOrder: ['T1', 'T2'], nextTaskNumber: 3 };
    const approved = approveTaskPlan(
      proposeTaskPlan(
        run,
        [
          draft('T1', { existingIssueNumber: 11, dependsOn: ['T2'] }),
          draft('T2', { existingIssueNumber: 12 }),
        ],
        (id) => `exec-${id}`,
        NOW,
      ),
    );
    return {
      ...approved,
      roadmap: {
        issueNumber: 7,
        title: 'RM',
        snapshot: { children: [], plan: undefined, readAt: NOW.toISOString() },
        scope: [11],
      },
    };
  }

  it('get_run_stateの全体の行に、待っている範囲外のタスクが出る', () => {
    const { text } = formatTaskRunState(scopedRun(), none);
    expect(text).toContain('全体: 止まっている: 範囲外の未完了タスク待ち（T1はT2を待つ）');
  });

  it('Orchestratorへの停滞の知らせが空にならず、待っている範囲外のタスクが出る', () => {
    const run = scopedRun();
    // 範囲を#11へ狭める前は、T2も範囲内で始められた
    const before = setTaskRunScope(run, [11, 12]);
    const stalled = diffTaskRunEvents(before, run).find((e) => e.kind === 'runStalled');
    expect(stalled?.body).toBe(
      '進めるタスクがありません: 範囲外の未完了タスク待ち（T1はT2を待つ）',
    );
  });

  /** `scopedRun`のT2を、着手条件の関門で「今回は外す」にしたrun。 */
  function runWithExcludedT2(): TaskRun {
    const run = scopedRun();
    const t2 = run.tasks['T2']!;
    return {
      ...run,
      tasks: {
        ...run.tasks,
        T2: {
          ...t2,
          stages: {
            ...t2.stages,
            issuePlan: { ...t2.stages.issuePlan, status: 'skipped' },
            issueCreate: { ...t2.stages.issueCreate, status: 'skipped' },
            implement: { ...t2.stages.implement, status: 'skipped' },
            review: { ...t2.stages.review, status: 'skipped' },
            mergeCleanup: { ...t2.stages.mergeCleanup, status: 'skipped' },
          },
          gates: [
            {
              gateId: 'g',
              kind: 'startCondition',
              stage: 'implement',
              status: 'resolved',
              detail: '条件',
              reflexSummary: undefined,
              resolution: { choice: 'close', by: 'user', at: NOW.toISOString() },
              openedAt: NOW.toISOString(),
            },
          ],
        },
      },
    };
  }

  it('get_run_stateの依存の行に、外した依存先が決着待ちである理由が出る', () => {
    const { text } = formatTaskRunState(runWithExcludedT2(), none);
    expect(text).toContain(
      '依存: T2(未・着手条件の関門で今回は外した。このタスクを進めるかの決着待ち)',
    );
  });

  it('依存元のタスクが範囲外で関門が立たなければ、決着待ちとは出さない', () => {
    // 範囲を#12だけにすると、T2に依存するT1が範囲外になる
    const { text } = formatTaskRunState(setTaskRunScope(runWithExcludedT2(), [12]), none);
    expect(text).toContain(
      '依存: T2(未・着手条件の関門で今回は外した。このタスクは範囲外のため始めない)',
    );
    expect(text).not.toContain('このタスクを進めるかの決着待ち');
  });

  it('依存元のタスクが完了していれば、決着待ちとは出さない', () => {
    const run = runWithExcludedT2();
    const t1 = run.tasks['T1']!;
    const { stages } = run.tasks['T2']!;
    const finished: TaskRun = { ...run, tasks: { ...run.tasks, T1: { ...t1, stages } } };
    const { text } = formatTaskRunState(finished, none, [], { full: false, taskIds: ['T1'] });
    expect(text).toContain('依存: T2(未・着手条件の関門で今回は外した)');
    expect(text).not.toContain('このタスクを進めるかの決着待ち');
  });
});
