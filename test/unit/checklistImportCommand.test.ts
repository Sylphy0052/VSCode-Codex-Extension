import { describe, expect, it, vi } from 'vitest';
import type { ProposePlanResult } from '../../src/orchestrator/taskRunController';
import { createTaskRun, TASK_STAGES, type TaskRun } from '../../src/orchestrator/taskRunState';

/** 未着手のタスクの最小の形（`listTasks`・`hasStarted`が読む分だけ）。 */
function withTasks(run: TaskRun, ids: readonly string[]): TaskRun {
  const stages = Object.fromEntries(TASK_STAGES.map((s) => [s, { status: 'notStarted' }]));
  return {
    ...run,
    tasks: Object.fromEntries(
      ids.map((id) => [id, { taskId: id, stages }]),
    ) as unknown as TaskRun['tasks'],
    taskOrder: [...ids],
  };
}
import {
  runChecklistImport,
  type ChecklistDocument,
  type ChecklistImportDeps,
  type ChecklistImportUi,
} from '../../src/view/checklistImportCommand';

const TEXT = '# 計画\n- [ ] A\n  - [x] A1\n- [ ] B\n';

function doc(text = TEXT): ChecklistDocument {
  return { uri: 'file:///w/plan.md', text, sourceLabel: 'plan.md', folder: '/w' };
}

function harness(options: { propose?: ProposePlanResult; updateFails?: boolean } = {}) {
  const saved = new Map<string, unknown>();
  const runs = new Map<string, TaskRun>();
  let seq = 0;
  const deps = {
    state: {
      get: <T>(key: string): T | undefined => saved.get(key) as T | undefined,
      update: vi.fn((key: string, value: unknown) => {
        if (options.updateFails === true) return Promise.reject(new Error('書けない'));
        saved.set(key, value);
        return Promise.resolve();
      }),
    },
    find: (runId: string) => runs.get(runId),
    startRun: vi.fn((input: { workspaceRoot: string }) => {
      const runId = `run-${String(++seq)}`;
      runs.set(
        runId,
        createTaskRun({
          workspaceRoot: input.workspaceRoot,
          engine: 'codex',
          maxParallel: 1,
          runId,
          now: new Date(0),
        }),
      );
      return Promise.resolve({ ok: true as const, runId, reused: false });
    }),
    proposePlan: vi.fn((runId: string, raw: unknown, _options?: unknown) => {
      if (options.propose !== undefined) return Promise.resolve(options.propose);
      const tasks = (raw as { tasks: { id: string }[] }).tasks;
      const run = runs.get(runId)!;
      let next = run.taskOrder.length + 1;
      const assigned = new Map(
        tasks.filter((t) => t.id.startsWith('C')).map((t) => [t.id, `T${String(next++)}`]),
      );
      runs.set(
        runId,
        withTasks(
          run,
          tasks.map((t) => assigned.get(t.id) ?? t.id),
        ),
      );
      return Promise.resolve({ ok: true as const, message: '', assigned });
    }),
    askSettings: vi.fn(() =>
      Promise.resolve({ engine: 'claude' as const, maxParallel: 2, title: 'チェックリスト' }),
    ),
    showKanban: vi.fn(),
    pickFolder: vi.fn(() => Promise.resolve('/w')),
  } satisfies ChecklistImportDeps;
  const ui = {
    pickSection: vi.fn((sections: readonly { sectionId: string }[]) =>
      Promise.resolve(sections[0]),
    ),
    askAmbiguous: vi.fn(() => Promise.resolve<string | undefined>('new')),
    confirm: vi.fn(() => Promise.resolve(true)),
    info: vi.fn(),
    error: vi.fn(),
  };
  return { deps, ui: ui as unknown as ChecklistImportUi & typeof ui, runs };
}

describe('runChecklistImport', () => {
  it('新しいrunを作り、自動承認なしで計画を提案してKanbanだけを開く', async () => {
    const h = harness();
    await runChecklistImport(h.deps, doc(), h.ui);

    expect(h.deps.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceRoot: '/w', engine: 'claude', parallel: true }),
    );
    const [runId, raw, options] = h.deps.proposePlan.mock.calls[0]!;
    expect(runId).toBe('run-1');
    expect((raw as { tasks: { id: string }[] }).tasks.map((t) => t.id)).toEqual(['C1', 'C3']);
    expect(options).toEqual({ manualApproval: true });
    expect(h.deps.showKanban).toHaveBeenCalledWith('run-1');
    expect(h.ui.error).not.toHaveBeenCalled();
  });

  it('同じ文書を2回取り込んでも新しいrunや計画を作らない', async () => {
    const h = harness();
    await runChecklistImport(h.deps, doc(), h.ui);
    await runChecklistImport(h.deps, doc(), h.ui);

    expect(h.deps.startRun).toHaveBeenCalledTimes(1);
    expect(h.deps.proposePlan).toHaveBeenCalledTimes(1);
    expect(h.ui.info).toHaveBeenLastCalledWith(expect.stringContaining('変わった項目はありません'));
  });

  it('変更があれば同じrunへ、採番済みのtaskIdで再提案する', async () => {
    const h = harness();
    await runChecklistImport(h.deps, doc(), h.ui);
    await runChecklistImport(h.deps, doc(`${TEXT}- [ ] C\n`), h.ui);

    expect(h.deps.startRun).toHaveBeenCalledTimes(1);
    const [runId, raw] = h.deps.proposePlan.mock.calls[1]!;
    expect(runId).toBe('run-1');
    expect((raw as { tasks: { id: string }[] }).tasks.map((t) => t.id)).toEqual(['T1', 'T2', 'C4']);
  });

  it('提案を断られても作ったrunを覚え、次の取込で同じrunを使う', async () => {
    const h = harness({ propose: { ok: false, message: '専有権が無い' } });
    await runChecklistImport(h.deps, doc(), h.ui);
    expect(h.ui.error).toHaveBeenCalledWith(expect.stringContaining('専有権が無い'));

    await runChecklistImport(h.deps, doc(), h.ui);
    expect(h.deps.startRun).toHaveBeenCalledTimes(1);
    expect(h.deps.proposePlan.mock.calls[1]![0]).toBe('run-1');
  });

  it('同じrunへの再提案を断られても、登録済みのtaskIdを失わない', async () => {
    const h = harness();
    await runChecklistImport(h.deps, doc(), h.ui);
    h.deps.proposePlan.mockImplementationOnce(() =>
      Promise.resolve({ ok: false as const, message: '受け付けない' }),
    );
    await runChecklistImport(h.deps, doc(`${TEXT}- [ ] C\n`), h.ui);
    await runChecklistImport(h.deps, doc(`${TEXT}- [ ] C\n`), h.ui);

    const [, raw] = h.deps.proposePlan.mock.calls[2]!;
    expect((raw as { tasks: { id: string }[] }).tasks.map((t) => t.id)).toEqual(['T1', 'T2', 'C4']);
  });

  it('前回のrunが終わっていれば新しいrunへ取り込む', async () => {
    const h = harness();
    await runChecklistImport(h.deps, doc(), h.ui);
    h.runs.set('run-1', { ...h.runs.get('run-1')!, finishedAt: '2026-12-18T00:00:00.000Z' });
    await runChecklistImport(h.deps, doc(), h.ui);

    expect(h.deps.startRun).toHaveBeenCalledTimes(2);
    expect(h.deps.proposePlan.mock.calls[1]![0]).toBe('run-2');
  });

  it('プレビューで取り込まなければrunを作らない', async () => {
    const h = harness();
    h.ui.confirm.mockResolvedValue(false);
    await runChecklistImport(h.deps, doc(), h.ui);
    expect(h.deps.startRun).not.toHaveBeenCalled();
    expect(h.deps.proposePlan).not.toHaveBeenCalled();
  });

  it('取り込めない文書ではrunを作らない', async () => {
    const h = harness();
    await runChecklistImport(h.deps, doc('# 計画\n- [x] 済み\n'), h.ui);
    expect(h.ui.error).toHaveBeenCalledWith(expect.stringContaining('未完了のチェック項目が無い'));
    expect(h.deps.startRun).not.toHaveBeenCalled();
  });

  it('対応表を保存できなければ、その旨を知らせる', async () => {
    const h = harness({ updateFails: true });
    await runChecklistImport(h.deps, doc(), h.ui);
    expect(h.ui.info).toHaveBeenCalledWith(expect.stringContaining('対応表を保存できなかった'));
  });

  it('曖昧な項目は1件ずつ尋ね、やめれば何もしない', async () => {
    const h = harness();
    await runChecklistImport(h.deps, doc('# 計画\n- [ ] 同じ\n'), h.ui);
    h.ui.askAmbiguous.mockResolvedValue(undefined);
    await runChecklistImport(h.deps, doc('# 計画\n- [ ] 同じ\n- [ ] 同じ\n'), h.ui);

    expect(h.ui.askAmbiguous).toHaveBeenCalledTimes(1);
    expect(h.deps.proposePlan).toHaveBeenCalledTimes(1);
  });

  it('曖昧な項目に答えると、その対応で提案する', async () => {
    const h = harness();
    await runChecklistImport(h.deps, doc('# 計画\n- [ ] 同じ\n'), h.ui);
    h.ui.askAmbiguous.mockResolvedValueOnce('C1').mockResolvedValueOnce('new');
    await runChecklistImport(h.deps, doc('# 計画\n- [ ] 同じ\n- [ ] 同じ\n'), h.ui);

    // 1件目でC1を選べば、2件目は候補が残らず新しい項目になる
    expect(h.ui.askAmbiguous).toHaveBeenCalledTimes(1);
    const [, raw] = h.deps.proposePlan.mock.calls[1]!;
    expect((raw as { tasks: { id: string }[] }).tasks.map((t) => t.id)).toEqual(['T1', 'C2']);
  });
});
