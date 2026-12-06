import type { TaskRunController } from '../../src/orchestrator/taskRunController';
import { resolveTaskPlan } from '../../src/orchestrator/taskRunPlan';
import { buildRoadmapInitialPlan } from '../../src/orchestrator/taskRunRoadmap';
import { proposeTaskPlan } from '../../src/orchestrator/taskRunState';
import { FIXTURE_NOW } from './taskRunFixture';

/** #2308より前に保存された、未承認のロードマップ計画を再現する。 */
export async function seedLegacyRoadmapRun(
  controller: TaskRunController,
  input: Parameters<TaskRunController['startRoadmapRun']>[0],
  planWasSaved = true,
) {
  const started = await controller.startRoadmapRun(input);
  if (!started.ok || started.reused) {
    return started;
  }
  await controller.updateRun(started.runId, (run) => {
    const { selection, ...roadmap } = run.roadmap!;
    const closedIssueNumbers = new Set(
      roadmap.snapshot.children.filter((c) => c.completed).map((c) => c.issueNumber),
    );
    const plan = buildRoadmapInitialPlan({ ...input, closedIssueNumbers, now: FIXTURE_NOW });
    const legacy = {
      ...run,
      roadmap: {
        ...roadmap,
        ...(selection?.limit === undefined ? {} : { scope: selection.limit }),
      },
    };
    if (!planWasSaved) {
      return legacy;
    }
    const resolved = resolveTaskPlan(legacy, plan.tasks);
    if (!resolved.ok) {
      throw new Error(resolved.message);
    }
    return proposeTaskPlan(
      resolved.value.run,
      resolved.value.drafts,
      (id) => `exec-${id}`,
      FIXTURE_NOW,
    );
  });
  return started;
}
