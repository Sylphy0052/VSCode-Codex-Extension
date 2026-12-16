import { describe, expect, it } from 'vitest';
import { haltStage, type TaskRun } from '../../src/orchestrator/taskRunState';
import { STAGE_LABELS } from '../../src/orchestrator/taskStagePrompts';
import { buildMcRuns, parseRunTaskOpenFailure } from '../../src/view/missionControlRuns';
import { buildTaskRunKanban } from '../../src/view/taskRunKanbanModel';
import { FIXTURE_NOW, makeRun, runningTask } from '../helpers/taskRunFixture';

/** runの一覧と盤面を実物のモデルから組み、`heldRunIds`を渡してMission Controlの形にする。 */
function build(run: TaskRun, heldRunIds: readonly string[]) {
  const board = buildTaskRunKanban([run], run.runId, [run.workspaceRoot]);
  const details = new Map(board.run === undefined ? [] : [[run.runId, board.run]]);
  return buildMcRuns(board.runs, details, [run.workspaceRoot], 8, new Set(heldRunIds)).runs[0];
}

describe('buildMcRuns（保留中のrun。Issue #2235）', () => {
  const run = makeRun([runningTask('T1', 'implement')]);

  it('一時停止を保存できずに保留中のrunは、一時停止中と同じく出す', () => {
    expect(build(run, [run.runId])).toMatchObject({
      state: 'waiting',
      halted: true,
      status: '一時停止中',
      assessment: '一時停止中',
    });
  });

  it('保留中でないrunは実行中のまま出す', () => {
    expect(build(run, ['別のrun'])).toMatchObject({
      state: 'running',
      halted: false,
      status: '実行中',
      assessment: '進行中',
    });
  });

  it('保留中でも計画の承認待ちのrunは、承認待ちの表示のまま出す', () => {
    const awaiting: TaskRun = { ...run, planStatus: 'awaitingApproval' };
    expect(build(awaiting, [awaiting.runId])).toMatchObject({
      halted: true,
      status: '計画の承認待ち',
      assessment: '計画の承認待ち',
    });
  });

  it('人が一時停止したrunは一時停止中として出す', () => {
    expect(build({ ...run, haltedByUser: true }, [])).toMatchObject({
      state: 'waiting',
      halted: true,
    });
  });
});

describe('失敗した実行回（Issue #2413）', () => {
  it('失敗した実行回を工程と1始まりの番号で載せ、理由は1行にする', () => {
    const base = makeRun([runningTask('T1', 'implement', 's1')]);
    const halted = haltStage(
      base,
      'T1',
      'failed',
      'テストが落ちた\n偽の行',
      FIXTURE_NOW,
      undefined,
      'item-9',
    );
    expect(build(halted, [])?.tasks[0]?.failures).toEqual([
      {
        stage: 'implement',
        stageLabel: STAGE_LABELS.implement,
        attempt: 1,
        reason: expect.not.stringContaining('\n') as unknown,
        at: FIXTURE_NOW.toISOString(),
        callId: 'item-9',
        canOpen: true,
      },
    ]);
  });

  it('失敗が無ければ省く', () => {
    expect(build(makeRun([runningTask('T1', 'implement', 's1')]), [])?.tasks[0]).not.toHaveProperty(
      'failures',
    );
  });
});

describe('parseRunTaskOpenFailure', () => {
  const ok = { runId: 'run-1', taskId: 'T1', stage: 'implement', attempt: 2 };
  it('形の合う要求を通す', () => {
    expect(parseRunTaskOpenFailure(ok)).toEqual(ok);
  });
  it.each([
    [{ ...ok, stage: 'deploy' }, '工程が正しくありません'],
    [{ ...ok, stage: '__proto__' }, '工程が正しくありません'],
    [{ ...ok, attempt: 0 }, '実行回が正しくありません'],
    [{ ...ok, attempt: 1.5 }, '実行回が正しくありません'],
    [{ ...ok, attempt: '2' }, '実行回が正しくありません'],
    [{ ...ok, taskId: 'constructor' }, 'タスクが正しくありません'],
    [{ ...ok, runId: '' }, 'runが正しくありません'],
  ])('合わない値は理由を返す %#', (message, reason) => {
    expect(parseRunTaskOpenFailure(message)).toBe(reason);
  });
  it('継承したプロパティは読まない', () => {
    expect(parseRunTaskOpenFailure(Object.create(ok) as Record<string, unknown>)).toBe(
      'runが正しくありません',
    );
  });
});
