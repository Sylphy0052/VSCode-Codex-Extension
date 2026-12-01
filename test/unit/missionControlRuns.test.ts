import { describe, expect, it } from 'vitest';
import type { TaskRun } from '../../src/orchestrator/taskRunState';
import { buildMcRuns } from '../../src/view/missionControlRuns';
import { buildTaskRunKanban } from '../../src/view/taskRunKanbanModel';
import { makeRun, runningTask } from '../helpers/taskRunFixture';

/** runの一覧と盤面を実物のモデルから組み、`heldRunIds`を渡してMission Controlの形にする。 */
function build(run: TaskRun, heldRunIds: readonly string[]) {
  const board = buildTaskRunKanban([run], run.runId, [run.workspaceRoot]);
  const details = new Map(board.run === undefined ? [] : [[run.runId, board.run]]);
  return buildMcRuns(board.runs, details, [run.workspaceRoot], 8, new Set(heldRunIds)).runs[0];
}

describe('buildMcRuns（保留中のrun。Issue #2235）', () => {
  const run = makeRun([runningTask('T1', 'implement')]);

  it('一時停止を保存できずに保留中のrunは、一時停止中と同じく出す', () => {
    expect(build(run, [run.runId])).toMatchObject({ state: 'waiting', halted: true });
  });

  it('保留中でないrunは実行中のまま出す', () => {
    expect(build(run, ['別のrun'])).toMatchObject({ state: 'running', halted: false });
  });

  it('人が一時停止したrunは一時停止中として出す', () => {
    expect(build({ ...run, haltedByUser: true }, [])).toMatchObject({
      state: 'waiting',
      halted: true,
    });
  });
});
