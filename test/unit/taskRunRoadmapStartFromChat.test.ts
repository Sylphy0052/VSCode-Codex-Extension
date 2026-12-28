import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoadmapRunStartDeps } from '../../src/view/taskRunRoadmapStart';
import { makeRun, makeTask } from '../helpers/taskRunFixture';

/**
 * `startRoadmapRunFromChat`（Issue #2070）の分岐。外部のforge・CLIは差し替え、
 * 返す`accepted`と`reason`、Controllerへ渡す値を確かめる。同じ差し替えで、コマンドからの開始
 * （`startRoadmapRunCommand`）が題をどう渡すかも確かめる（Issue #2345）。
 */

const h = vi.hoisted(() => ({
  detect: vi.fn(),
  importRoadmap: vi.fn(),
  listIssues: vi.fn(),
}));

vi.mock('../../src/config', () => ({
  readWorkflowsConfig: () => ({ roadmapIssueLabel: 'roadmap' }),
}));
vi.mock('../../src/orchestrator/roadmapRunForge', () => ({
  detectRoadmapForgeHost: h.detect,
}));
vi.mock('../../src/orchestrator/roadmapImport', () => ({
  importRoadmap: h.importRoadmap,
}));
vi.mock('../../src/orchestrator/roadmap', () => ({
  createCliIssueListPort: () => ({ listIssues: h.listIssues }),
}));

import { validateTaskRunTitleInput } from '../../src/orchestrator/taskRunState';
import {
  START_CONDITIONS_DEFERRED_NOTE,
  startRoadmapRunCommand,
  startRoadmapRunFromChat,
} from '../../src/view/taskRunRoadmapStart';

function makeDeps(overrides: Record<string, unknown> = {}) {
  const controller = {
    findRoadmapRun: vi.fn(() => undefined as { runId: string; suspendedAt?: number } | undefined),
    startRoadmapRun: vi.fn(async () => ({ ok: true, runId: 'r1', reused: false })),
    syncRoadmap: vi.fn(async () => ({ ok: true })),
    setGoal: vi.fn(async () => ({ ok: true, message: 'ok' })),
    find: vi.fn(() => undefined as unknown),
    checkStartConditionsInScope: vi.fn(async () => ({ ok: true, message: '' })),
    ...overrides,
  };
  const deps = {
    controller,
    git: vi.fn(),
    cli: vi.fn(),
    log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
    askSettings: vi.fn(),
    resumeRun: vi.fn(async () => ({ ok: true })),
    showRun: vi.fn(),
  };
  return { deps: deps as unknown as RoadmapRunStartDeps, controller, raw: deps };
}

const input = { folder: '/w', engine: 'codex' as const, issueNumber: undefined, maxParallel: 2 };

const validImport = {
  kind: 'imported',
  body: '',
  children: [],
  plan: { kind: 'valid', nodes: [], content: ['x'] },
};

beforeEach(() => {
  vi.clearAllMocks();
  h.detect.mockResolvedValue('github');
  h.importRoadmap.mockResolvedValue(validImport);
  h.listIssues.mockResolvedValue([{ number: 7, title: 'RM', labels: ['Roadmap'] }]);
});

describe('startRoadmapRunFromChat', () => {
  it('originがforgeでなければ拒否する', async () => {
    h.detect.mockResolvedValue(undefined);
    const { deps } = makeDeps();
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r.accepted).toBe(false);
  });

  it('ラベル付きが1本ならそれで始める', async () => {
    const { deps, controller, raw } = makeDeps();
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r).toMatchObject({ accepted: true, runId: 'r1', reused: false });
    expect(controller.startRoadmapRun).toHaveBeenCalledWith(
      expect.objectContaining({ roadmapIssueNumber: 7, maxParallel: 2, engine: 'codex' }),
    );
    expect(raw.showRun).toHaveBeenCalledWith('r1');
  });

  it('ロードマップの題の認証情報は、長さで切る前に伏せて保存する（Issue #2345）', async () => {
    const credential = `ghp_${'a1B2'.repeat(9)}`;
    const title = `${'長'.repeat(60)} ${credential}`;
    h.listIssues.mockResolvedValue([{ number: 7, title, labels: ['Roadmap'] }]);
    const { deps, controller } = makeDeps();
    await startRoadmapRunFromChat(deps, input);
    const passed = JSON.stringify(controller.startRoadmapRun.mock.calls[0]);
    expect(passed).toContain('<MASKED>');
    expect(passed).not.toContain('ghp_');
  });

  it('計画区画が不正ならrunを作らず検証エラーを返す（Issue #2221）', async () => {
    h.importRoadmap.mockResolvedValue({
      ...validImport,
      plan: { kind: 'invalid', errors: ['子Issue#3が計画にありません'] },
    });
    const { deps, controller } = makeDeps();
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r.accepted).toBe(false);
    expect(r.reason).toContain('子Issue#3が計画にありません');
    expect(controller.startRoadmapRun).not.toHaveBeenCalled();
  });

  const twoChildren = {
    ...validImport,
    children: [
      { issueNumber: 11, title: 'a', checked: false },
      { issueNumber: 12, title: 'b', checked: false },
    ],
  };

  it('着手対象がなければ理由を返して盤面を開かない（#2307）', async () => {
    h.importRoadmap.mockResolvedValue(twoChildren);
    const message = '対象の子Issueはすべて完了済みのため、着手対象がありません。';
    const { deps, raw } = makeDeps({
      startRoadmapRun: vi.fn().mockResolvedValue({ ok: false, message }),
    });
    expect(await startRoadmapRunFromChat(deps, { ...input, issueNumbers: [11, 12] })).toEqual({
      accepted: false,
      reason: message,
    });
    expect(raw.showRun).not.toHaveBeenCalled();
  });

  it('範囲をControllerへ渡す（Issue #2221）', async () => {
    h.importRoadmap.mockResolvedValue(twoChildren);
    const { deps, controller } = makeDeps({ find: vi.fn(() => undefined) });
    const r = await startRoadmapRunFromChat(deps, { ...input, issueNumbers: [11] });
    expect(r.accepted).toBe(true);
    expect(controller.startRoadmapRun).toHaveBeenCalledWith(
      expect.objectContaining({ scope: [11] }),
    );
  });

  it.each([false, true])(
    '#2308: 同じIssue集合なら指定順が違っても既存runを開く（起動時競合=%s）',
    async (raced) => {
      h.importRoadmap.mockResolvedValue(twoChildren);
      const roadmap = { selection: { limit: [11, 12] } };
      const existing = { runId: 'r1', roadmap };
      const setRoadmapScope = vi.fn(async () => ({ ok: false, message: '上限は変更できません' }));
      const { deps } = makeDeps({
        findRoadmapRun: vi.fn(() => (raced ? undefined : existing)),
        startRoadmapRun: vi.fn(async () => ({ ok: true, runId: 'r1', reused: true })),
        find: vi.fn(() => existing),
        setRoadmapScope,
      });
      const result = await startRoadmapRunFromChat(deps, { ...input, issueNumbers: [12, 11] });
      expect(result).toMatchObject({ accepted: true, runId: 'r1', reused: true });
      expect(setRoadmapScope).not.toHaveBeenCalled();
    },
  );

  it('チェックリストに無い番号があれば起動しない（Issue #2221）', async () => {
    h.importRoadmap.mockResolvedValue(twoChildren);
    const { deps, controller } = makeDeps();
    const r = await startRoadmapRunFromChat(deps, { ...input, issueNumbers: [11, 99] });
    expect(r.accepted).toBe(false);
    expect(r.reason).toContain('#99');
    expect(controller.startRoadmapRun).not.toHaveBeenCalled();
  });

  it('既存runは再開より先に範囲を置き換え、範囲外の依存待ちを返す（Issue #2221）', async () => {
    h.importRoadmap.mockResolvedValue(twoChildren);
    const outside = makeTask('T1', 'implement', 'notStarted', { existingIssueNumber: 12 });
    const blocked = makeTask('T2', 'implement', 'notStarted', {
      existingIssueNumber: 11,
      dependsOn: ['T1'],
    });
    const base = makeRun([outside, blocked]);
    const notStarted = (task: typeof outside): typeof outside => ({
      ...task,
      stages: {
        ...task.stages,
        issuePlan: { ...task.stages.issuePlan, status: 'skipped' },
        issueCreate: { ...task.stages.issueCreate, status: 'skipped' },
      },
    });
    const run = {
      ...base,
      tasks: { T1: notStarted(outside), T2: notStarted(blocked) },
      roadmap: { issueNumber: 7, title: 'RM', scope: [11], snapshot: {} },
    };
    const setRoadmapScope = vi.fn(async () => ({ ok: true, message: '' }));
    const { deps, raw } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'r1', suspendedAt: 1 })),
      setRoadmapScope,
      find: vi.fn(() => run),
    });
    const r = await startRoadmapRunFromChat(deps, { ...input, issueNumbers: [11] });
    expect(setRoadmapScope).toHaveBeenCalledWith('r1', [11]);
    expect(setRoadmapScope.mock.invocationCallOrder[0]).toBeLessThan(
      raw.resumeRun.mock.invocationCallOrder[0] ?? 0,
    );
    expect(r.reason).toContain('runの範囲は#11です');
    expect(r.reason).toContain('#11は範囲外の未完了の#12に依存するため始まりません');
    expect(r.reason).toContain('範囲を広げるには');
  });

  it('既存runでissueNumbersを省くと範囲を保ち、範囲と広げ方を返す（Issue #2221）', async () => {
    h.importRoadmap.mockResolvedValue(twoChildren);
    const run = {
      ...makeRun([]),
      roadmap: { issueNumber: 7, title: 'RM', scope: [11], snapshot: {} },
    };
    const setRoadmapScope = vi.fn(async () => ({ ok: true, message: '' }));
    const { deps } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'r1', roadmap: run.roadmap })),
      setRoadmapScope,
      find: vi.fn(() => run),
    });
    const r = await startRoadmapRunFromChat(deps, input);
    expect(setRoadmapScope).not.toHaveBeenCalled();
    expect(r.accepted).toBe(true);
    expect(r.reason).toContain('runの範囲は#11です');
    expect(r.reason).toContain('issueNumbersを省くと今の範囲のまま');
  });

  const threeChildren = {
    ...validImport,
    children: [
      { issueNumber: 11, title: 'a', checked: false },
      { issueNumber: 12, title: 'b', checked: false },
      { issueNumber: 13, title: 'c', checked: false },
    ],
  };

  /** #11（未完了）と#12（完了）のタスクを持ち、#13のタスクが無い既存run。 */
  function runWithoutTaskFor13(scope: number[]) {
    // 前の工程を飛ばした（着手していない）既存Issueのタスクにする。着手済みは範囲に関係なく範囲内
    const base = makeTask('T1', 'implement', 'notStarted', { existingIssueNumber: 11 });
    const open = {
      ...base,
      stages: {
        ...base.stages,
        issuePlan: { ...base.stages.issuePlan, status: 'skipped' as const, attempts: [] },
        issueCreate: { ...base.stages.issueCreate, status: 'skipped' as const, attempts: [] },
      },
    };
    const done = makeTask('T2', 'mergeCleanup', 'done', { existingIssueNumber: 12 });
    return {
      ...makeRun([open, done]),
      roadmap: { issueNumber: 7, title: 'RM', scope, snapshot: {} },
    };
  }

  it('runのタスクに無い範囲の番号を応答に出して受け付ける（Issue #2226 再現手順4）', async () => {
    h.importRoadmap.mockResolvedValue(threeChildren);
    const run = runWithoutTaskFor13([11, 13]);
    const setRoadmapScope = vi.fn(async () => ({ ok: true, message: '' }));
    const { deps } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'r1', roadmap: run.roadmap })),
      setRoadmapScope,
      find: vi.fn(() => run),
    });
    const r = await startRoadmapRunFromChat(deps, { ...input, issueNumbers: [11, 13] });
    expect(r.accepted).toBe(true);
    expect(setRoadmapScope).toHaveBeenCalledWith('r1', [11, 13]);
    expect(r.reason).toContain('#13はrunにタスクが無いため始まりません');
  });

  it('タスクの無い番号だけなら受け付けず、範囲を置き換えない（Issue #2226 再現手順4）', async () => {
    h.importRoadmap.mockResolvedValue(threeChildren);
    const run = runWithoutTaskFor13([11]);
    const setRoadmapScope = vi.fn(async () => ({ ok: true, message: '' }));
    const { deps, raw } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'r1', roadmap: run.roadmap })),
      setRoadmapScope,
      find: vi.fn(() => run),
    });
    const r = await startRoadmapRunFromChat(deps, { ...input, issueNumbers: [13] });
    expect(r.accepted).toBe(false);
    expect(r.reason).toContain('始められるタスクが無い');
    expect(r.reason).toContain('runにタスクが無い番号: #13');
    expect(setRoadmapScope).not.toHaveBeenCalled();
    expect(raw.resumeRun).not.toHaveBeenCalled();
  });

  it('完了したタスクの番号だけでも受け付けない（runを終わらせない。Issue #2226）', async () => {
    h.importRoadmap.mockResolvedValue(threeChildren);
    const run = runWithoutTaskFor13([11]);
    const setRoadmapScope = vi.fn(async () => ({ ok: true, message: '' }));
    const { deps } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'r1', roadmap: run.roadmap })),
      setRoadmapScope,
      find: vi.fn(() => run),
    });
    const r = await startRoadmapRunFromChat(deps, { ...input, issueNumbers: [12] });
    expect(r.accepted).toBe(false);
    expect(setRoadmapScope).not.toHaveBeenCalled();
  });

  it('タスク0件のrunは、runが終わるとは書かずに理由を返す（Issue #2226）', async () => {
    h.importRoadmap.mockResolvedValue(threeChildren);
    const run = { ...runWithoutTaskFor13([11]), taskOrder: [], tasks: {} };
    const setRoadmapScope = vi.fn(async () => ({ ok: true, message: '' }));
    const { deps } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'r1', roadmap: run.roadmap })),
      setRoadmapScope,
      find: vi.fn(() => run),
    });
    const r = await startRoadmapRunFromChat(deps, { ...input, issueNumbers: [11] });
    expect(r.accepted).toBe(false);
    expect(r.reason).toContain('runにまだタスクが無い');
    expect(r.reason).not.toContain('runが終わります');
    expect(setRoadmapScope).not.toHaveBeenCalled();
  });

  it('範囲を省いて動いている既存runを使い直すと、読み直しより先に着手条件を確かめる（Issue #2226）', async () => {
    const { deps, controller } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'old' })),
    });
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r.accepted).toBe(true);
    expect(controller.checkStartConditionsInScope).toHaveBeenCalledWith('old');
    expect(controller.checkStartConditionsInScope.mock.invocationCallOrder[0]).toBeLessThan(
      controller.syncRoadmap.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('別のウィンドウが専有権を持つと、着手条件を未確認のまま読み直しと表示まで通す（Issue #2231）', async () => {
    const { deps, controller } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'old' })),
      checkStartConditionsInScope: vi.fn(async () => ({
        ok: true,
        message: '別のウィンドウで実行中',
        deferred: true,
      })),
    });
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r).toMatchObject({ accepted: true, runId: 'old' });
    expect(r.reason).toContain(START_CONDITIONS_DEFERRED_NOTE);
    expect(controller.syncRoadmap).toHaveBeenCalled();
  });

  it('着手条件を確かめられなければ受け付けない（Issue #2226）', async () => {
    const { deps, controller } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'old' })),
      checkStartConditionsInScope: vi.fn(async () => ({ ok: false, message: '専有権が無い' })),
    });
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r).toMatchObject({ accepted: false, runId: 'old' });
    expect(r.reason).toContain('専有権が無い');
    expect(controller.syncRoadmap).not.toHaveBeenCalled();
  });

  it('範囲を置き換えられなければ再開しない（Issue #2221）', async () => {
    h.importRoadmap.mockResolvedValue(twoChildren);
    const { deps, raw } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'r1', suspendedAt: 1 })),
      setRoadmapScope: vi.fn(async () => ({ ok: false, message: '別のrunが扱っている' })),
    });
    const r = await startRoadmapRunFromChat(deps, { ...input, issueNumbers: [11] });
    expect(r).toMatchObject({ accepted: false, reason: '別のrunが扱っている' });
    expect(raw.resumeRun).not.toHaveBeenCalled();
  });

  it('一覧が取れず番号も無ければ拒否する', async () => {
    h.listIssues.mockResolvedValue(undefined);
    const { deps } = makeDeps();
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r.accepted).toBe(false);
    expect(r.reason).toContain('一覧を取得できません');
  });

  it('候補が0本なら拒否する', async () => {
    h.listIssues.mockResolvedValue([{ number: 1, title: 't', labels: ['bug'] }]);
    const { deps } = makeDeps();
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r.reason).toContain('見つかりません');
  });

  it('候補が複数なら番号の指定を求める', async () => {
    h.listIssues.mockResolvedValue([
      { number: 1, title: 'a', labels: ['roadmap'] },
      { number: 2, title: 'b', labels: ['roadmap'] },
    ]);
    const { deps } = makeDeps();
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r.accepted).toBe(false);
    expect(r.reason).toContain('2本');
    expect(r.reason).toContain('#1 a');
  });

  it('番号指定なら一覧に無くても始める', async () => {
    h.listIssues.mockResolvedValue(undefined);
    const { deps, controller } = makeDeps();
    const r = await startRoadmapRunFromChat(deps, { ...input, issueNumber: 9 });
    expect(r.accepted).toBe(true);
    expect(controller.startRoadmapRun).toHaveBeenCalledWith(
      expect.objectContaining({ roadmapIssueNumber: 9, roadmapTitle: 'ロードマップIssue #9' }),
    );
  });

  it('読み込み失敗は拒否する', async () => {
    h.importRoadmap.mockResolvedValue({ kind: 'failed', message: 'boom' });
    const { deps } = makeDeps();
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r).toMatchObject({ accepted: false, reason: 'boom' });
  });

  it('run作成失敗は警告して拒否する', async () => {
    const { deps, raw } = makeDeps({
      startRoadmapRun: vi.fn(async () => ({ ok: false, message: 'ng' })),
    });
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r).toMatchObject({ accepted: false, reason: 'ng' });
    expect(raw.log.warn).toHaveBeenCalled();
  });

  describe('profileId（Issue #2427）', () => {
    const claudeInput = { ...input, engine: 'claude' as const, profileId: 'p1' };

    it('登録済みなら、新しいrunへprofileIdを渡す', async () => {
      const { deps, controller, raw } = makeDeps();
      (raw as { claudeProfileExists?: unknown }).claudeProfileExists = vi.fn(async () => true);
      const r = await startRoadmapRunFromChat(deps, claudeInput);
      expect(r.accepted).toBe(true);
      expect(controller.startRoadmapRun).toHaveBeenCalledWith(
        expect.objectContaining({ profileId: 'p1' }),
      );
    });

    it('指定が無ければprofileIdを渡さない', async () => {
      const { deps, controller } = makeDeps();
      await startRoadmapRunFromChat(deps, input);
      expect(controller.startRoadmapRun).toHaveBeenCalledWith(
        expect.not.objectContaining({ profileId: expect.anything() }),
      );
    });

    it('未登録・確認手段なしなら、runを作らず断る', async () => {
      const { deps, controller, raw } = makeDeps();
      expect(await startRoadmapRunFromChat(deps, claudeInput)).toMatchObject({ accepted: false });
      (raw as { claudeProfileExists?: unknown }).claudeProfileExists = vi.fn(async () => false);
      expect(await startRoadmapRunFromChat(deps, claudeInput)).toMatchObject({ accepted: false });
      expect(controller.startRoadmapRun).not.toHaveBeenCalled();
    });

    it('既存runのプロファイルと食い違えば断り、同じなら読み直す', async () => {
      const { deps, controller, raw } = makeDeps({
        findRoadmapRun: vi.fn(() => ({ runId: 'old', profileId: 'other' })),
      });
      (raw as { claudeProfileExists?: unknown }).claudeProfileExists = vi.fn(async () => true);
      expect(await startRoadmapRunFromChat(deps, claudeInput)).toMatchObject({
        accepted: false,
        runId: 'old',
      });
      expect(controller.syncRoadmap).not.toHaveBeenCalled();

      const same = makeDeps({ findRoadmapRun: vi.fn(() => ({ runId: 'old', profileId: 'p1' })) });
      (same.raw as { claudeProfileExists?: unknown }).claudeProfileExists = vi.fn(async () => true);
      expect(await startRoadmapRunFromChat(same.deps, claudeInput)).toMatchObject({
        accepted: true,
        reused: true,
      });
    });

    it('既存runがプロファイル付きで入力が未指定なら断り、IDを示す。未指定どうしは読み直す', async () => {
      const bound = makeDeps({ findRoadmapRun: vi.fn(() => ({ runId: 'old', profileId: 'p9' })) });
      const result = await startRoadmapRunFromChat(bound.deps, input);
      expect(result).toMatchObject({ accepted: false, runId: 'old' });
      expect(result.reason).toContain('ID: p9');
      expect(bound.controller.syncRoadmap).not.toHaveBeenCalled();

      const plain = makeDeps({ findRoadmapRun: vi.fn(() => ({ runId: 'old' })) });
      expect(await startRoadmapRunFromChat(plain.deps, input)).toMatchObject({
        accepted: true,
        reused: true,
      });
    });
  });

  it('既存runがあれば読み直させる', async () => {
    const { deps, controller, raw } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'old' })),
    });
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r).toMatchObject({ accepted: true, runId: 'old', reused: true });
    expect(controller.syncRoadmap).toHaveBeenCalledWith('old');
    expect(raw.resumeRun).not.toHaveBeenCalled();
  });

  it('中断中の既存runは再開してから読み直す', async () => {
    const { deps, raw } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'old', suspendedAt: 1 })),
    });
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r.accepted).toBe(true);
    expect(raw.resumeRun).toHaveBeenCalledWith('old');
    expect(r.reason).toContain('再開し');
  });

  it('再開に失敗したら拒否する', async () => {
    const { deps, raw } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'old', suspendedAt: 1 })),
    });
    raw.resumeRun.mockResolvedValue({ ok: false, message: 'no' } as never);
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r).toMatchObject({ accepted: false, runId: 'old' });
  });

  it('読み直しに失敗しても既存runを示して拒否する', async () => {
    const { deps } = makeDeps({
      findRoadmapRun: vi.fn(() => ({ runId: 'old' })),
      syncRoadmap: vi.fn(async () => ({ ok: false, message: 'sync' })),
    });
    const r = await startRoadmapRunFromChat(deps, input);
    expect(r).toMatchObject({ accepted: false, reused: true, runId: 'old' });
    expect(r.reason).toContain('sync');
  });

  describe('runの目的（Issue #2193）', () => {
    const goal = {
      objective: '起動が速くなる',
      completionCriteria: '起動が1秒以内',
      source: 'start' as const,
    };

    it('渡したgoalをrunの作成へ渡す', async () => {
      h.importRoadmap.mockResolvedValue({
        ...validImport,
        body: '## 目的\n本文の目的\n## 完了条件\n本文の条件',
      });
      const { deps, controller } = makeDeps();
      const r = await startRoadmapRunFromChat(deps, { ...input, goal });
      expect(r).toMatchObject({ accepted: true, goalApplied: true });
      expect(controller.startRoadmapRun).toHaveBeenCalledWith(expect.objectContaining({ goal }));
    });

    it('goalを渡さなければロードマップ本文の節から取る', async () => {
      h.importRoadmap.mockResolvedValue({
        ...validImport,
        body: '# RM\n## 目的\n- 本文の目的\n## 完了条件\n- 本文の条件\n## 子Issue\n- [ ] #1',
      });
      const { deps, controller } = makeDeps();
      const r = await startRoadmapRunFromChat(deps, input);
      expect(r.goalApplied).toBeUndefined();
      expect(controller.startRoadmapRun).toHaveBeenCalledWith(
        expect.objectContaining({
          goal: { objective: '本文の目的', completionCriteria: '本文の条件', source: 'roadmap' },
        }),
      );
    });

    it('goalも本文の節も無ければgoalを置かない（固定文を入れない）', async () => {
      h.importRoadmap.mockResolvedValue({ ...validImport, body: '# RM\n- [ ] #1 子' });
      const { deps, controller } = makeDeps();
      await startRoadmapRunFromChat(deps, input);
      expect(controller.startRoadmapRun).toHaveBeenCalledWith(
        expect.objectContaining({ goal: undefined }),
      );
    });

    it('既存runへgoalを渡すと、起動の理由を添えて目的を直す', async () => {
      const { deps, controller } = makeDeps({
        findRoadmapRun: vi.fn(() => ({ runId: 'old' })),
      });
      const r = await startRoadmapRunFromChat(deps, { ...input, goal, goalReason: '利用者の依頼' });
      expect(r).toMatchObject({ accepted: true, runId: 'old', reused: true, goalApplied: true });
      expect(controller.setGoal).toHaveBeenCalledWith(
        'old',
        goal,
        expect.stringContaining('利用者の依頼'),
      );
    });

    it('既存runの目的を直せなければ理由へ添え、runの扱いは変えない', async () => {
      const { deps } = makeDeps({
        findRoadmapRun: vi.fn(() => ({ runId: 'old' })),
        setGoal: vi.fn(async () => ({ ok: false, message: '専有権なし' })),
      });
      const r = await startRoadmapRunFromChat(deps, { ...input, goal });
      expect(r).toMatchObject({ accepted: true, goalApplied: false });
      expect(r.reason).toContain('専有権なし');
    });
  });
});

describe('startRoadmapRunCommand（Issue #2345）', () => {
  /** 名前の入力欄を、初期値のまま確定したことにする。 */
  const confirmDefaultTitle = (defaultTitle: string) =>
    Promise.resolve({ engine: 'codex' as const, maxParallel: 2, title: defaultTitle });

  it('ロードマップの題の認証情報は、長さで切る前に伏せて、名前の初期値と保存する題に使う', async () => {
    const credential = `ghp_${'a1B2'.repeat(9)}`;
    const title = `${'長'.repeat(60)} ${credential}`;
    h.listIssues.mockResolvedValue([{ number: 7, title, labels: ['Roadmap'] }]);
    const { deps, controller, raw } = makeDeps();
    raw.askSettings.mockImplementation(confirmDefaultTitle);

    await startRoadmapRunCommand(deps, '/w', 7);

    const defaultTitle = raw.askSettings.mock.calls[0]?.[0] as string;
    expect(defaultTitle).toContain('<MASKED>');
    expect(defaultTitle).not.toContain('ghp_');
    const passed = JSON.stringify(controller.startRoadmapRun.mock.calls[0]);
    expect(passed).toContain('<MASKED>');
    expect(passed).not.toContain('ghp_');
  });

  it('伏せ字で上限を超えた題でも、名前の初期値はそのまま確定できる', async () => {
    // 元は79文字。URLのパスワードを伏せると85文字になる
    const title = `${'長'.repeat(54)} https://u:pw@example.com`;
    h.listIssues.mockResolvedValue([{ number: 7, title, labels: ['Roadmap'] }]);
    const { deps, controller, raw } = makeDeps();
    raw.askSettings.mockImplementation(confirmDefaultTitle);

    await startRoadmapRunCommand(deps, '/w', 7);

    const defaultTitle = raw.askSettings.mock.calls[0]?.[0] as string;
    expect(defaultTitle).toContain('<MASKED>');
    expect(defaultTitle).not.toContain(':pw@');
    expect(validateTaskRunTitleInput(defaultTitle)).toBeUndefined();
    expect(controller.startRoadmapRun).toHaveBeenCalledTimes(1);
  });
});
