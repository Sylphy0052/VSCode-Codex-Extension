import { seedLegacyRoadmapRun } from '../helpers/legacyRoadmapRun';
import { describe, expect, it, vi, type Mock } from 'vitest';
import {
  TaskRunController,
  type TaskRunControllerDeps,
} from '../../src/orchestrator/taskRunController';
import { findOpenGate, openStageGate, resolveStageGate } from '../../src/orchestrator/taskRunGates';
import type { IssueReader } from '../../src/orchestrator/taskRunRoadmapForge';
import {
  decideStageStart,
  listStagesAwaitingDecision,
} from '../../src/orchestrator/taskRunScheduler';
import {
  checkStartConditions,
  extractIssueStartConditions,
  extractRoadmapStartConditions,
  PERMANENT_START_CONDITION_READ_FAILURE,
  START_CONDITION_READ_RETRY_DELAYS_MS,
} from '../../src/orchestrator/taskRunStartCondition';
import { answerStageQuestion } from '../../src/orchestrator/taskRunQuestions';
import {
  getTask,
  haltStage,
  isTaskDone,
  listTasks,
  requestStageResume,
  type TaskRun,
} from '../../src/orchestrator/taskRunState';
import { TaskRunStore } from '../../src/orchestrator/taskRunStore';
import type { MementoLike } from '../../src/util/memento';
import { buildTaskRunKanban } from '../../src/view/taskRunKanbanModel';
import { FIXTURE_NOW } from '../helpers/taskRunFixture';

/** 着手条件の関門（Issue #2222）。 */

describe('extractIssueStartConditions', () => {
  it('行頭の「着手条件」を拾う（#2181の形）', () => {
    const body = '## 依存\n\n#2180\n\n着手条件: 段階19の記録が4週間分以上溜まっていること\n';
    expect(extractIssueStartConditions(body)).toEqual([
      '着手条件: 段階19の記録が4週間分以上溜まっていること',
    ]);
  });

  it('「着手条件」で始まる見出しの節を、見出しと最初の段落で拾う（#1381の形）', () => {
    const body = [
      '## 目的',
      '',
      '目的の文',
      '',
      '## 着手条件（満たすまで着手しない）',
      '',
      '事例を記録してから',
      '着手する。',
      '',
      '1. 事例1',
      '',
      '## 背景',
    ].join('\n');
    expect(extractIssueStartConditions(body)).toEqual([
      '着手条件（満たすまで着手しない）: 事例を記録してから 着手する。',
    ]);
  });

  it('太字の行頭と、括弧の補足を挟んだラベルも拾う', () => {
    expect(extractIssueStartConditions('**着手条件**: データが溜まったら')).toEqual([
      '着手条件: データが溜まったら',
    ]);
    expect(extractIssueStartConditions('着手条件（満たすまで着手しない）：要望が出たら')).toEqual([
      '着手条件（満たすまで着手しない）：要望が出たら',
    ]);
  });

  it('行の途中の言及・用語の箇条書き・途中に含む見出し・コードブロックは拾わない（#2222の下書きの形）', () => {
    const body = [
      '**何が変わるか**: 本文かロードマップに着手条件 (「データが溜まったら」など) が書かれたIssueは止まる。',
      '| 検出規則 | 行頭が「着手条件」で始まる行 |',
      '## P2 runの範囲と着手条件を守らせる',
      '- 着手条件: 「データが溜まったら」など、満たすまで着手しないと決めた条件',
      '着手条件を待つIssueはチェックリストに載せない。',
      '```',
      '着手条件: コードの中',
      '```',
    ].join('\n');
    expect(extractIssueStartConditions(body)).toEqual([]);
  });
});

describe('extractRoadmapStartConditions', () => {
  const roadmap = [
    '着手条件を待つIssueはチェックリストにも載せない（原因は#2218で調べ、#2221・#2222で直す）。',
    '',
    '## P2 runの範囲と着手条件を守らせる',
    '',
    '- [ ] #2222 P2: feat: 着手条件つきのIssueはrunで実装前に止める',
    '',
    '## 着手条件待ち（runの対象外）',
    '',
    '- #1998 P3: 待ちを見直す',
    '  - 条件: 記録が複数回分溜まったら',
    '- #1324 P3: ツールを減らす',
    '',
    '## メモ',
    '',
    '- #19980 別の番号',
  ].join('\n');

  it('「着手条件」で始まる見出しの節にある子の行を、直下の字下げした行と合わせて拾う', () => {
    expect(extractRoadmapStartConditions(roadmap, 1998)).toEqual([
      '着手条件待ち（runの対象外）: - #1998 P3: 待ちを見直す - 条件: 記録が複数回分溜まったら',
    ]);
  });

  it('「着手条件」を途中に含む見出しの節の子も、「着手条件を…」で始まる説明の文に並ぶ番号も拾わない（#1457の形）', () => {
    expect(extractRoadmapStartConditions(roadmap, 2222)).toEqual([]);
  });

  it('番号の前方一致（#1998と#19980）を取り違えない', () => {
    expect(extractRoadmapStartConditions(roadmap, 19980)).toEqual([]);
  });
});

function memento(): MementoLike {
  const map = new Map<string, unknown>();
  return {
    get: (key: string, fallback?: unknown) => (map.has(key) ? map.get(key) : fallback),
    update: (key: string, value: unknown) => {
      map.set(key, value);
      return Promise.resolve();
    },
  } as unknown as MementoLike;
}

const ROADMAP = 100;

function setup(bodies: Record<number, string | undefined>): ReturnType<typeof setupWith> {
  return setupWith(memento(), bodies);
}

function setupWith(
  mem: MementoLike,
  bodies: Record<number, string | undefined>,
): {
  controller: TaskRunController;
  store: TaskRunStore;
  readIssue: Mock<IssueReader>;
} {
  const store = new TaskRunStore(mem);
  let seq = 0;
  const readIssue = vi.fn<IssueReader>((_root, n) => {
    const body = bodies[n];
    return Promise.resolve(
      body === undefined
        ? { kind: 'failed', message: '取得できない' }
        : { kind: 'read', issue: { title: `#${String(n)}`, state: 'OPEN', body } },
    );
  });
  const controller = new TaskRunController({
    store,
    runner: {
      pump: vi.fn().mockResolvedValue(undefined),
      stopStage: vi.fn().mockResolvedValue(true),
    } as never,
    modelCatalog: () => ({ models: [], fallbackEfforts: [] }),
    recommendStageSettings: () => Promise.resolve(undefined),
    observation: {
      fetchIssueState: () => Promise.resolve('open'),
      fetchPullRequestState: () => Promise.resolve('open'),
    } as unknown as TaskRunControllerDeps['observation'],
    pathExists: () => Promise.resolve(true),
    log: () => undefined,
    now: () => FIXTURE_NOW,
    newId: () => `id-${String((seq += 1))}`,
    planAutoApprove: () => undefined,
    readIssue,
    // 本文の取得の試し直しは待たずに回す（Issue #2231）
    startConditionReadRetry: { sleep: () => Promise.resolve() },
  });
  return { controller, store, readIssue };
}

/** #101（着手条件あり）→ #102（#101に依存）、#103（条件なし）。 */
const input = {
  workspaceRoot: '/repo',
  engine: 'claude' as const,
  maxParallel: 2,
  roadmapIssueNumber: ROADMAP,
  roadmapTitle: 'RM',
  children: [
    { issueNumber: 101, title: '子1', checked: false },
    { issueNumber: 102, title: '子2', checked: false },
    { issueNumber: 103, title: '子3', checked: false },
  ],
  planNodes: [
    { issueNumber: 101, dependsOn: [], wave: undefined },
    { issueNumber: 102, dependsOn: [101], wave: undefined },
    { issueNumber: 103, dependsOn: [], wave: undefined },
  ],
  planSectionHash: 'h',
};

const BODIES: Record<number, string | undefined> = {
  [ROADMAP]: '## P2\n\n- [ ] #101\n- [ ] #102\n- [ ] #103\n',
  101: '## 目的\n\n本文\n\n着手条件: データが溜まったら\n',
  102: '本文',
  103: '本文',
};

function taskOf(run: TaskRun, issueNumber: number): ReturnType<typeof listTasks>[number] {
  const task = listTasks(run).find((t) => t.existingIssueNumber === issueNumber);
  if (task === undefined) {
    throw new Error(`#${String(issueNumber)}のタスクが無い`);
  }
  return task;
}

async function startApproved(
  h: ReturnType<typeof setup>,
  extra: Partial<typeof input> & { scope?: number[] } = {},
): Promise<string> {
  const started = await seedLegacyRoadmapRun(h.controller, { ...input, ...extra });
  if (!started.ok) {
    throw new Error(started.message);
  }
  await h.controller.checkStartConditionsInScope(started.runId);
  await h.controller.approvePlan(started.runId, undefined, 'human');
  return started.runId;
}

function runOf(h: ReturnType<typeof setup>, runId: string): TaskRun {
  const run = h.store.find(runId);
  if (run === undefined) {
    throw new Error('runが無い');
  }
  return run;
}

describe('着手条件の関門（Controller経由）', () => {
  it('取り込みで、本文に着手条件があるIssueのタスクだけに関門が立ち、start_stageも自動開始も始めない', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const run = runOf(h, runId);
    const gate = findOpenGate(taskOf(run, 101));
    expect(gate?.kind).toBe('startCondition');
    expect(gate?.status).toBe('awaitingUser');
    expect(gate?.detail).toContain('着手条件: データが溜まったら');
    expect(findOpenGate(taskOf(run, 103))).toBeUndefined();
    const t101 = taskOf(run, 101).taskId;
    expect(decideStageStart(run, t101, 'implement')).toMatchObject({
      ok: false,
      reason: 'gatePending',
    });
    const awaiting = listStagesAwaitingDecision(run).map((s) => s.taskId);
    expect(awaiting).not.toContain(t101);
    expect(awaiting).toContain(taskOf(run, 103).taskId);
  });

  it('本文を取得できなければ関門を立てる側に倒す', async () => {
    const h = setup({ ...BODIES, 103: undefined });
    const runId = await startApproved(h);
    const gate = findOpenGate(taskOf(runOf(h, runId), 103));
    expect(gate?.kind).toBe('startCondition');
    expect(gate?.detail).toContain('取得できず');
  });

  describe('本文の取得の試し直し（Issue #2231）', () => {
    /** ロードマップIssueの本文の取得を、先頭から`failures`回だけ失敗させる。 */
    function failRoadmapReads(h: ReturnType<typeof setup>, failures: number): void {
      const base = h.readIssue.getMockImplementation() as IssueReader;
      let left = failures;
      h.readIssue.mockImplementation((root, n) => {
        if (n === ROADMAP && left > 0) {
          left -= 1;
          return Promise.resolve({ kind: 'failed', message: '一時的に取得できない' });
        }
        return base(root, n);
      });
    }

    const roadmapReads = (h: ReturnType<typeof setup>): number =>
      h.readIssue.mock.calls.filter(([, n]) => n === ROADMAP).length;

    it('ロードマップ本文の取得が1回失敗しても、試し直しで読めれば取得失敗の関門は立たない', async () => {
      const h = setup(BODIES);
      failRoadmapReads(h, 1);
      const runId = await startApproved(h);
      const run = runOf(h, runId);
      expect(findOpenGate(taskOf(run, 102))).toBeUndefined();
      expect(findOpenGate(taskOf(run, 103))).toBeUndefined();
      const gate = findOpenGate(taskOf(run, 101));
      expect(gate?.detail).toContain('着手条件: データが溜まったら');
      expect(gate?.startConditionUnreadable).toBeUndefined();
      // 計画を置くときの確認で失敗1回と試し直し1回、承認時の確認で1回
      expect(roadmapReads(h)).toBe(3);
    });

    it('試し直しを使い切ると、今までどおり範囲内のタスクに取得失敗の関門が立つ', async () => {
      const h = setup(BODIES);
      failRoadmapReads(h, Number.POSITIVE_INFINITY);
      const runId = await startApproved(h);
      const gate = findOpenGate(taskOf(runOf(h, runId), 103));
      expect(gate?.kind).toBe('startCondition');
      expect(gate?.detail).toContain(`ロードマップIssue #${String(ROADMAP)}の本文`);
      // 計画を置くときと承認時の確認で、それぞれ1回目と既定の間隔（2回分）の試し直し
      expect(roadmapReads(h)).toBe(2 * (1 + START_CONDITION_READ_RETRY_DELAYS_MS.length));
    });

    it('間隔をあけて試し直し、例外も失敗として試し直す', async () => {
      const sleep = vi.fn((_ms: number) => Promise.resolve());
      let calls = 0;
      const checks = await checkStartConditions(
        (n) => {
          if (n !== 7) {
            return Promise.resolve('本文');
          }
          calls += 1;
          return calls === 1
            ? Promise.reject(new Error('gh: not ready'))
            : Promise.resolve(calls === 2 ? undefined : '着手条件: 後で');
        },
        [7],
        undefined,
        { sleep },
      );
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([
        START_CONDITION_READ_RETRY_DELAYS_MS[0],
        START_CONDITION_READ_RETRY_DELAYS_MS[1],
      ]);
      expect(checks.get(7)).toEqual({ conditions: ['着手条件: 後で'], unreadable: [] });
    });
  });

  describe('本文の取得の試し直しの巡回（Issue #2233）', () => {
    it('失敗した複数件の試し直しを1巡にまとめ、待ちの合計が間隔の和を超えない', async () => {
      const sleep = vi.fn((_ms: number) => Promise.resolve());
      const reads = new Map<number, number>();
      const issues = Array.from({ length: 20 }, (_, i) => 200 + i);
      const checks = await checkStartConditions(
        (n) => {
          reads.set(n, (reads.get(n) ?? 0) + 1);
          return Promise.resolve(undefined);
        },
        issues,
        ROADMAP,
        { sleep },
      );
      const total = START_CONDITION_READ_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([...START_CONDITION_READ_RETRY_DELAYS_MS]);
      expect(sleep.mock.calls.reduce((sum, [ms]) => sum + ms, 0)).toBe(total);
      // ロードマップを含む全件を、1回目と試し直しの回数だけ読む
      expect([...reads.values()]).toEqual(
        Array.from(
          { length: issues.length + 1 },
          () => 1 + START_CONDITION_READ_RETRY_DELAYS_MS.length,
        ),
      );
      expect(checks.get(200)?.unreadable).toEqual([
        'Issue #200の本文',
        `ロードマップIssue #${String(ROADMAP)}の本文`,
      ]);
    });

    it('読めた分は読み直さず、失敗した分だけを読み直す', async () => {
      const sleep = vi.fn((_ms: number) => Promise.resolve());
      const reads: number[] = [];
      let failedOnce = false;
      const checks = await checkStartConditions(
        (n) => {
          reads.push(n);
          if (n === 2 && !failedOnce) {
            failedOnce = true;
            return Promise.resolve(undefined);
          }
          return Promise.resolve('本文');
        },
        [1, 2, 3],
        undefined,
        { sleep },
      );
      expect(reads.sort()).toEqual([1, 2, 2, 3]);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(checks.get(2)).toEqual({ conditions: [], unreadable: [] });
    });

    it('試し直しても変わらない失敗は待たずに読めなかったとする', async () => {
      const sleep = vi.fn((_ms: number) => Promise.resolve());
      const read = vi.fn(() => Promise.resolve(PERMANENT_START_CONDITION_READ_FAILURE));
      const checks = await checkStartConditions(read, [1, 2], ROADMAP, { sleep });
      expect(sleep).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledTimes(3);
      expect(checks.get(1)?.unreadable).toHaveLength(2);
    });

    it('中止されたら待ちを止め、それ以上読み直さない', async () => {
      const abort = new AbortController();
      const read = vi.fn(() => Promise.resolve(undefined));
      // 実物の待ち（既定の間隔）を中止で止める
      const pending = checkStartConditions(read, [1], undefined, { signal: abort.signal });
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      const started = Date.now();
      abort.abort();
      const checks = await pending;
      expect(Date.now() - started).toBeLessThan(START_CONDITION_READ_RETRY_DELAYS_MS[0] ?? 0);
      expect(read).toHaveBeenCalledTimes(1);
      expect(checks.get(1)?.unreadable).toEqual(['Issue #1の本文']);
    });

    it('originがforgeでないrunでは、Controller経由でも試し直さない', async () => {
      const h = setup(BODIES);
      h.readIssue.mockImplementation(() =>
        Promise.resolve({ kind: 'failed', message: 'forgeでない', permanent: true }),
      );
      const runId = await startApproved(h);
      // 計画を置くときと承認時の確認で、ロードマップを1回ずつだけ読む
      expect(h.readIssue.mock.calls.filter(([, n]) => n === ROADMAP)).toHaveLength(2);
      expect(findOpenGate(taskOf(runOf(h, runId), 103))?.kind).toBe('startCondition');
    });
  });

  it('ロードマップの「着手条件」節に載った子にも関門が立つ', async () => {
    const h = setup({
      ...BODIES,
      [ROADMAP]: '## P2\n\n- [ ] #102\n- [ ] #103\n\n## 着手条件待ち\n\n- [ ] #101 条件はここ\n',
      101: '本文',
    });
    const runId = await startApproved(h);
    expect(findOpenGate(taskOf(runOf(h, runId), 101))?.detail).toContain('着手条件待ち');
  });

  it('Orchestratorは決着できず、人の「満たした」で始められる状態に戻る', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const task = taskOf(runOf(h, runId), 101);
    const gateId = findOpenGate(task)?.gateId ?? '';
    const byOrchestrator = await h.controller.resolveGate(
      runId,
      task.taskId,
      gateId,
      'proceed',
      'orchestrator',
      { summary: 'Reflexの承認' },
    );
    expect(byOrchestrator.ok).toBe(false);
    const byReview = await h.controller.resolveGateByReview(
      runId,
      task.taskId,
      gateId,
      'proceed',
      undefined,
    );
    expect('decided' in byReview).toBe(false);
    const byUser = await h.controller.resolveGate(runId, task.taskId, gateId, 'proceed');
    expect(byUser.ok).toBe(true);
    const after = runOf(h, runId);
    expect(findOpenGate(taskOf(after, 101))).toBeUndefined();
    expect(after.startConditionsMet).toEqual([101]);
    expect(listStagesAwaitingDecision(after).map((s) => s.taskId)).toContain(task.taskId);
  });

  it('人の「今回は外す」で未着手のタスクを完了にし、依存するタスクに同じ種類の関門を立てる', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const task = taskOf(runOf(h, runId), 101);
    const gateId = findOpenGate(task)?.gateId ?? '';
    const closed = await h.controller.resolveGate(
      runId,
      task.taskId,
      gateId,
      'close',
      'user',
      undefined,
      '今回は外す',
    );
    expect(closed.ok).toBe(true);
    const after = runOf(h, runId);
    expect(isTaskDone(taskOf(after, 101))).toBe(true);
    expect(taskOf(after, 101).closedWithoutMerge?.reason).toBe('今回は外す');
    const dependent = taskOf(after, 102);
    expect(findOpenGate(dependent)?.kind).toBe('startCondition');
    expect(findOpenGate(dependent)?.detail).toContain('今回は外した');
    expect(decideStageStart(after, dependent.taskId, 'implement')).toMatchObject({
      reason: 'gatePending',
    });
  });

  it('同じrunで「満たした」と決着させたIssueには、計画を出し直しても立て直さない', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const task = taskOf(runOf(h, runId), 101);
    await h.controller.resolveGate(runId, task.taskId, findOpenGate(task)?.gateId ?? '', 'proceed');
    const plan = listTasks(runOf(h, runId)).map((t) => ({
      id: t.taskId,
      title: `${t.title}（改）`,
      summary: t.summary,
      acceptanceCriteria: [...t.acceptanceCriteria],
      dependsOn: [...t.dependsOn],
      existingIssueNumber: t.existingIssueNumber,
    }));
    expect((await h.controller.proposePlan(runId, { tasks: plan })).ok).toBe(true);
    expect(findOpenGate(taskOf(runOf(h, runId), 101))).toBeUndefined();
  });

  it('計画を出し直して足した既存Issueのタスクにも関門が立つ', async () => {
    const h = setup({ ...BODIES, 104: '着手条件: 後で' });
    const runId = await startApproved(h);
    const plan = [
      ...listTasks(runOf(h, runId)).map((t) => ({
        id: t.taskId,
        title: t.title,
        summary: t.summary,
        acceptanceCriteria: [...t.acceptanceCriteria],
        dependsOn: [...t.dependsOn],
        existingIssueNumber: t.existingIssueNumber,
      })),
      {
        id: 'new104',
        title: '足したタスク',
        summary: '概要',
        acceptanceCriteria: ['基準'],
        dependsOn: [],
        existingIssueNumber: 104,
      },
    ];
    const result = await h.controller.proposePlan(runId, { tasks: plan });
    expect(result.ok).toBe(true);
    expect(result.message).toContain('着手条件の関門');
    expect(findOpenGate(taskOf(runOf(h, runId), 104))?.kind).toBe('startCondition');
  });

  it('着手条件の確認はIssueの本文だけを読み、コメントは取りに行かない（Issue #2673）', async () => {
    const h = setup(BODIES);
    await startApproved(h, { scope: [103] });
    expect(h.readIssue).toHaveBeenCalled();
    expect(h.readIssue.mock.calls.every(([, , options]) => options?.comments !== true)).toBe(true);
  });

  it('範囲外のタスクには立てず、範囲を広げて入ったときに立てる（Issue #2221の範囲との組合せ）', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h, { scope: [103] });
    expect(findOpenGate(taskOf(runOf(h, runId), 101))).toBeUndefined();
    expect(h.readIssue).not.toHaveBeenCalledWith('/repo', 101);
    expect((await h.controller.setRoadmapScope(runId, [101, 103])).ok).toBe(true);
    expect(findOpenGate(taskOf(runOf(h, runId), 101))?.kind).toBe('startCondition');
  });

  function planOf(run: TaskRun): {
    id: string;
    title: string;
    summary: string;
    acceptanceCriteria: string[];
    dependsOn: string[];
    existingIssueNumber: number | undefined;
  }[] {
    return listTasks(run).map((t) => ({
      id: t.taskId,
      title: t.title,
      summary: t.summary,
      acceptanceCriteria: [...t.acceptanceCriteria],
      dependsOn: [...t.dependsOn],
      existingIssueNumber: t.existingIssueNumber,
    }));
  }

  it('関門が開いたタスクを別のtaskIdで出し直しても、同じIssueに関門が立つ', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const t101 = taskOf(runOf(h, runId), 101).taskId;
    const plan = planOf(runOf(h, runId)).map((t) =>
      t.id === t101
        ? { ...t, id: 'again101' }
        : { ...t, dependsOn: t.dependsOn.map((d) => (d === t101 ? 'again101' : d)) },
    );
    expect((await h.controller.proposePlan(runId, { tasks: plan })).ok).toBe(true);
    expect(findOpenGate(taskOf(runOf(h, runId), 101))?.kind).toBe('startCondition');
  });

  it('「今回は外す」で閉じたタスクを外し、同じIssueを別のtaskIdで出し直しても関門が立つ', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const task = taskOf(runOf(h, runId), 101);
    const gateId = findOpenGate(task)?.gateId ?? '';
    await h.controller.resolveGate(runId, task.taskId, gateId, 'close', 'user', undefined, '外す');
    const plan = planOf(runOf(h, runId)).map((t) =>
      t.id === task.taskId ? { ...t, id: 'again101' } : { ...t, dependsOn: [] },
    );
    expect((await h.controller.proposePlan(runId, { tasks: plan })).ok).toBe(true);
    const again = taskOf(runOf(h, runId), 101);
    expect(again.taskId).not.toBe(task.taskId);
    expect(findOpenGate(again)?.kind).toBe('startCondition');
  });

  it('「今回は外す」で閉じたタスクに依存するタスクを出し直しで足しても関門が立つ', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const task = taskOf(runOf(h, runId), 101);
    const gateId = findOpenGate(task)?.gateId ?? '';
    await h.controller.resolveGate(runId, task.taskId, gateId, 'close', 'user', undefined, '外す');
    const t102 = taskOf(runOf(h, runId), 102);
    const plan = planOf(runOf(h, runId)).map((t) =>
      t.id === t102.taskId ? { ...t, id: 'again102' } : t,
    );
    expect((await h.controller.proposePlan(runId, { tasks: plan })).ok).toBe(true);
    await h.controller.approvePlan(runId, undefined, 'human');
    const run = runOf(h, runId);
    const again = taskOf(run, 102);
    expect(again.taskId).not.toBe(t102.taskId);
    expect(again.dependsOn).toEqual([task.taskId]);
    expect(findOpenGate(again)?.kind).toBe('startCondition');
    expect(decideStageStart(run, again.taskId, 'implement')).toMatchObject({
      reason: 'gatePending',
    });
  });

  it('依存先を外した関門を人が「満たした」と決着させたタスクには、計画を出し直しても立て直さない', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const task = taskOf(runOf(h, runId), 101);
    const gateId = findOpenGate(task)?.gateId ?? '';
    await h.controller.resolveGate(runId, task.taskId, gateId, 'close', 'user', undefined, '外す');
    const dependent = taskOf(runOf(h, runId), 102);
    const depGate = findOpenGate(dependent)?.gateId ?? '';
    expect((await h.controller.resolveGate(runId, dependent.taskId, depGate, 'proceed')).ok).toBe(
      true,
    );
    const plan = planOf(runOf(h, runId)).map((t) => ({ ...t, title: `${t.title}（改）` }));
    expect((await h.controller.proposePlan(runId, { tasks: plan })).ok).toBe(true);
    expect(findOpenGate(taskOf(runOf(h, runId), 102))).toBeUndefined();
  });

  function startStageCall(taskId: string): Parameters<TaskRunController['startStage']>[1] {
    return {
      tool: 'start_stage',
      taskId,
      stage: 'implement',
      model: 'm',
      effort: '',
      reason: '始める',
      instruction: undefined,
    };
  }

  it('Orchestratorのstart_stageは関門の開いたタスクで拒まれ、関門の無いタスクでは受け付けられる', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const run = runOf(h, runId);
    const gated = await h.controller.startStage(runId, startStageCall(taskOf(run, 101).taskId));
    expect(gated.ok).toBe(false);
    const free = await h.controller.startStage(runId, startStageCall(taskOf(run, 103).taskId));
    expect(free.ok).toBe(true);
  });

  it('Reflexとして直接決着させても状態は変わらない', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const run = runOf(h, runId);
    const task = taskOf(run, 101);
    const gateId = findOpenGate(task)?.gateId ?? '';
    for (const by of ['reflex', 'orchestrator'] as const) {
      expect(
        resolveStageGate(run, task.taskId, gateId, { choice: 'proceed', by }, FIXTURE_NOW),
      ).toBe(run);
      expect(
        resolveStageGate(
          run,
          task.taskId,
          gateId,
          { choice: 'close', by, closeReason: '外す' },
          FIXTURE_NOW,
        ),
      ).toBe(run);
    }
  });

  it('runの中断・再開と、拡張の再起動後の復元でも関門は残り、工程は始まらない', async () => {
    const mem = memento();
    const first = setupWith(mem, BODIES);
    const runId = await startApproved(first);
    expect((await first.controller.suspendRun(runId)).ok).toBe(true);
    expect((await first.controller.resumeRun(runId)).ok).toBe(true);
    const t101 = taskOf(runOf(first, runId), 101).taskId;
    expect(findOpenGate(taskOf(runOf(first, runId), 101))?.kind).toBe('startCondition');
    const second = setupWith(mem, BODIES);
    await second.controller.restore();
    const restored = runOf(second, runId);
    expect(findOpenGate(taskOf(restored, 101))?.kind).toBe('startCondition');
    expect(decideStageStart(restored, t101, 'implement')).toMatchObject({ reason: 'gatePending' });
    expect((await second.controller.startStage(runId, startStageCall(t101))).ok).toBe(false);
  });

  it('runの開始後にIssue本文へ足された着手条件は、計画を出し直したときに関門になる', async () => {
    const bodies: Record<number, string | undefined> = { ...BODIES };
    const h = setup(bodies);
    const runId = await startApproved(h);
    expect(findOpenGate(taskOf(runOf(h, runId), 103))).toBeUndefined();
    bodies[103] = '本文\n\n着手条件: 後から足した';
    expect((await h.controller.proposePlan(runId, { tasks: planOf(runOf(h, runId)) })).ok).toBe(
      true,
    );
    expect(findOpenGate(taskOf(runOf(h, runId), 103))?.detail).toContain('後から足した');
  });

  it('質問への回答と一時停止からの再開の遷移は、関門の開いた未着手のタスクを動かさない', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const run = runOf(h, runId);
    const t101 = taskOf(run, 101).taskId;
    for (const by of ['user', 'orchestrator', 'reflex'] as const) {
      expect(answerStageQuestion(run, t101, 'q-1', { by, text: '満たした' }, FIXTURE_NOW)).toBe(
        run,
      );
    }
    const resumed = requestStageResume(run, t101, FIXTURE_NOW);
    expect(getTask(resumed, t101)?.pause).toBeUndefined();
    expect(findOpenGate(taskOf(resumed, 101))?.kind).toBe('startCondition');
    expect(decideStageStart(resumed, t101, 'implement')).toMatchObject({ reason: 'gatePending' });
  });

  it('Kanbanのカードに条件の文と「満たした」「今回は外す」が出る', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const run = runOf(h, runId);
    const board = buildTaskRunKanban([run], runId, ['/repo']);
    const card = Object.values(board.run?.columns ?? {})
      .flat()
      .find((c) => c.taskId === taskOf(run, 101).taskId);
    expect(card?.gate?.kind).toBe('startCondition');
    expect(card?.gate?.detail).toContain('着手条件: データが溜まったら');
    expect(card?.gate?.choices).toEqual([
      { choice: 'proceed', label: '満たした（進める）' },
      { choice: 'close', label: '今回は外す' },
    ]);
  });

  it('関門が開いている間は「やり直す」で迂回できない', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const task = taskOf(runOf(h, runId), 101);
    expect((await h.controller.retryStage(runId, task.taskId)).ok).toBe(false);
    expect(findOpenGate(taskOf(runOf(h, runId), 101))?.kind).toBe('startCondition');
  });

  it('依存先を外したとき別の関門が開いていても、その決着後に着手条件の関門が立つ（Issue #2226 再現手順1）', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const t102 = taskOf(runOf(h, runId), 102).taskId;
    // #102の工程が失敗して`stageFailed`の関門で止まっている
    await h.store.update(runId, (r) =>
      openStageGate(
        haltStage(r ?? runOf(h, runId), t102, 'failed', '失敗', FIXTURE_NOW),
        t102,
        { gateId: 'failed-102', kind: 'stageFailed', detail: '失敗' },
        FIXTURE_NOW,
      ),
    );
    const t101 = taskOf(runOf(h, runId), 101);
    const gateId = findOpenGate(t101)?.gateId ?? '';
    await h.controller.resolveGate(runId, t101.taskId, gateId, 'close', 'user', undefined, '外す');
    expect(findOpenGate(taskOf(runOf(h, runId), 102))?.kind).toBe('stageFailed');
    const retried = await h.controller.resolveGate(runId, t102, 'failed-102', 'retry');
    expect(retried.ok).toBe(true);
    const after = runOf(h, runId);
    const gate = findOpenGate(taskOf(after, 102));
    expect(gate?.kind).toBe('startCondition');
    expect(gate?.detail).toContain('今回は外した');
    expect(listStagesAwaitingDecision(after).map((s) => s.taskId)).not.toContain(t102);
    expect((await h.controller.startStage(runId, startStageCall(t102))).ok).toBe(false);
  });

  it('外した依存先は、関門を経ずに「実装とPR作成」を始めようとしても未完了として拒まれる（Issue #2226）', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const t101 = taskOf(runOf(h, runId), 101);
    const gateId = findOpenGate(t101)?.gateId ?? '';
    await h.controller.resolveGate(runId, t101.taskId, gateId, 'close', 'user', undefined, '外す');
    const dependent = taskOf(runOf(h, runId), 102);
    // 関門が立たない経路が今後増えた場合を、関門を取り除いて再現する
    const withoutGate: TaskRun = {
      ...runOf(h, runId),
      tasks: {
        ...runOf(h, runId).tasks,
        [dependent.taskId]: { ...dependent, gates: [], attention: 'none' },
      },
    };
    expect(decideStageStart(withoutGate, dependent.taskId, 'implement')).toMatchObject({
      ok: false,
      reason: 'dependenciesUnmet',
    });
    // 人が依存先を外した関門で「満たした」を選べば、外した依存先は完了として扱う
    const depGate = findOpenGate(dependent)?.gateId ?? '';
    expect((await h.controller.resolveGate(runId, dependent.taskId, depGate, 'proceed')).ok).toBe(
      true,
    );
    expect(decideStageStart(runOf(h, runId), dependent.taskId, 'implement')).toEqual({ ok: true });
  });

  /** #103が、着手条件のある#101と#102に依存する。 */
  const twoDependencies = {
    planNodes: [
      { issueNumber: 101, dependsOn: [], wave: undefined },
      { issueNumber: 102, dependsOn: [], wave: undefined },
      { issueNumber: 103, dependsOn: [101, 102], wave: undefined },
    ],
  };

  async function decide(
    h: ReturnType<typeof setup>,
    runId: string,
    issueNumber: number,
    choice: 'proceed' | 'close',
  ): Promise<boolean> {
    const task = taskOf(runOf(h, runId), issueNumber);
    const gateId = findOpenGate(task)?.gateId ?? '';
    const result = await h.controller.resolveGate(
      runId,
      task.taskId,
      gateId,
      choice,
      'user',
      undefined,
      choice === 'close' ? '外す' : undefined,
    );
    return result.ok;
  }

  it('「満たした」は関門が扱った依存先にだけ効き、後で外した依存先には立て直す（Issue #2226）', async () => {
    const h = setup({ ...BODIES, 102: '着手条件: 後で' });
    const runId = await startApproved(h, twoDependencies);
    expect(await decide(h, runId, 101, 'close')).toBe(true);
    const first = taskOf(runOf(h, runId), 101).taskId;
    expect(findOpenGate(taskOf(runOf(h, runId), 103))?.excludedDependencies).toEqual([first]);
    expect(await decide(h, runId, 103, 'proceed')).toBe(true);
    expect(await decide(h, runId, 102, 'close')).toBe(true);
    const second = taskOf(runOf(h, runId), 102).taskId;
    expect(findOpenGate(taskOf(runOf(h, runId), 103))?.excludedDependencies).toEqual([second]);
  });

  /** #102（自前の条件あり）が#101を外した直後の関門を、#2226より前の版の形へ置き換えたrun。 */
  async function legacyCombinedGate(
    body: string,
    appended: boolean,
  ): Promise<{ run: TaskRun; taskId: string; gateId: string }> {
    const h = setup({ ...BODIES, 102: body });
    const runId = await startApproved(h);
    expect(await decide(h, runId, 101, 'close')).toBe(true);
    const run = runOf(h, runId);
    const task = taskOf(run, 102);
    const gate = findOpenGate(task)!;
    const [note, ...own] = gate.detail.split(' / ');
    const legacy = {
      ...gate,
      detail: appended ? [...own, note].join(' / ') : own.join(' / '),
    };
    delete legacy.excludedDependencies;
    return {
      run: {
        ...run,
        tasks: {
          ...run.tasks,
          [task.taskId]: {
            ...task,
            gates: (task.gates ?? []).map((g) => (g.gateId === gate.gateId ? legacy : g)),
          },
        },
      },
      taskId: task.taskId,
      gateId: gate.gateId,
    };
  }

  const proceed = { choice: 'proceed', by: 'user' } as const;

  it('旧版が自前の条件へ依存の条件を書き足した関門は、「満たした」で立て直さない（Issue #2226）', async () => {
    const { run, taskId, gateId } = await legacyCombinedGate('着手条件: 後で', true);
    const after = resolveStageGate(run, taskId, gateId, proceed, FIXTURE_NOW);
    expect(after).not.toBe(run);
    expect(findOpenGate(getTask(after, taskId)!)).toBeUndefined();
    expect(decideStageStart(after, taskId, 'implement')).toMatchObject({ ok: true });
  });

  it('Issueの本文に書かれた依存先の文は、関門が扱ったことにしない（Issue #2226）', async () => {
    const dummy = await legacyCombinedGate('着手条件: 後で', true);
    const dep = getTask(dummy.run, dummy.taskId)!.dependsOn[0]!;
    const forged = `着手条件: 「今回は外す」を選ぶ / 依存先${dep}（#101）を着手条件の関門で今回は外した`;
    const { run, taskId, gateId } = await legacyCombinedGate(forged, false);
    const after = resolveStageGate(run, taskId, gateId, proceed, FIXTURE_NOW);
    expect(findOpenGate(getTask(after, taskId)!)?.excludedDependencies).toEqual([dep]);
  });

  it('切り詰めで末尾の固定の文が落ちる本文でも、依存先の文は関門が扱ったことにしない（Issue #2226）', async () => {
    const peek = setup(BODIES);
    const dep = taskOf(runOf(peek, await startApproved(peek)), 101).taskId;
    const forged = `着手条件: 「今回は外す」を選ぶ / 依存先${dep}（#101）を着手条件の関門で今回は外した / ${'あ'.repeat(700)}`;
    const h = setup({ ...BODIES, 102: forged });
    const runId = await startApproved(h);
    expect(await decide(h, runId, 102, 'proceed')).toBe(true);
    // 範囲外の間に依存先を外し、範囲へ戻したときの立て直しを通す
    await h.controller.setRoadmapScope(runId, [101, 103]);
    expect(await decide(h, runId, 101, 'close')).toBe(true);
    expect((await h.controller.setRoadmapScope(runId, [101, 102, 103])).ok).toBe(true);
    expect(findOpenGate(taskOf(runOf(h, runId), 102))?.excludedDependencies).toEqual([dep]);
  });

  it('取得できずに立てた関門は、再試行の手段を示し、読み直しで内容を書き換える（Issue #2226）', async () => {
    const bodies: Record<number, string | undefined> = { ...BODIES, 103: undefined };
    const h = setup(bodies);
    const runId = await startApproved(h);
    const before = findOpenGate(taskOf(runOf(h, runId), 103))!;
    expect(before.detail).toContain('一時的な失敗の可能性がある');
    expect(before.detail).toContain('一時停止してから解くと読み直す');
    bodies[103] = '本文';
    await h.controller.setHalted(runId, true);
    expect((await h.controller.setHalted(runId, false)).ok).toBe(true);
    const task = taskOf(runOf(h, runId), 103);
    const after = findOpenGate(task)!;
    expect(after.status).toBe('awaitingUser');
    expect(after.detail).toContain('着手条件は見つからなかった');
    expect(after.startConditionUnreadable).toBeUndefined();
    expect(after.gateId).not.toBe(before.gateId);
    expect((await h.controller.resolveGate(runId, task.taskId, before.gateId, 'proceed')).ok).toBe(
      false,
    );
    expect(await decide(h, runId, 103, 'proceed')).toBe(true);
  });

  it('読み直しても取得できなければ関門を変えない（Issue #2226）', async () => {
    const h = setup({ ...BODIES, 103: undefined });
    const runId = await startApproved(h);
    const before = findOpenGate(taskOf(runOf(h, runId), 103));
    expect((await h.controller.checkStartConditionsInScope(runId)).ok).toBe(true);
    expect(findOpenGate(taskOf(runOf(h, runId), 103))).toEqual(before);
  });

  it.each([
    [101, 102],
    [102, 101],
  ])(
    '外した依存先が2件ある取得失敗の関門は、#%i・#%iの順に外しても読み直しで識別子を変えない（Issue #2226）',
    async (first, second) => {
      const h = setup({ ...BODIES, 102: '着手条件: 後で', 103: undefined });
      const runId = await startApproved(h, twoDependencies);
      expect(await decide(h, runId, first, 'close')).toBe(true);
      expect(await decide(h, runId, second, 'close')).toBe(true);
      const before = findOpenGate(taskOf(runOf(h, runId), 103))!;
      expect(before.detail.indexOf('#101）')).toBeLessThan(before.detail.indexOf('#102）'));
      expect((await h.controller.checkStartConditionsInScope(runId)).ok).toBe(true);
      expect(findOpenGate(taskOf(runOf(h, runId), 103))).toEqual(before);
    },
  );
});
