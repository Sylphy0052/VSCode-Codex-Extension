import { describe, expect, it, vi } from 'vitest';
import {
  TaskRunController,
  type TaskRunControllerDeps,
} from '../../src/orchestrator/taskRunController';
import { findOpenGate } from '../../src/orchestrator/taskRunGates';
import type { IssueReader } from '../../src/orchestrator/taskRunRoadmapForge';
import {
  decideStageStart,
  listStagesAwaitingDecision,
} from '../../src/orchestrator/taskRunScheduler';
import {
  extractIssueStartConditions,
  extractRoadmapStartConditions,
} from '../../src/orchestrator/taskRunStartCondition';
import { isTaskDone, listTasks, type TaskRun } from '../../src/orchestrator/taskRunState';
import { TaskRunStore } from '../../src/orchestrator/taskRunStore';
import type { MementoLike } from '../../src/util/memento';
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

function setup(bodies: Record<number, string | undefined>): {
  controller: TaskRunController;
  store: TaskRunStore;
  readIssue: ReturnType<typeof vi.fn>;
} {
  const store = new TaskRunStore(memento());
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
  const started = await h.controller.startRoadmapRun({ ...input, ...extra });
  if (!started.ok) {
    throw new Error(started.message);
  }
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

  it('範囲外のタスクには立てず、範囲を広げて入ったときに立てる（Issue #2221の範囲との組合せ）', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h, { scope: [103] });
    expect(findOpenGate(taskOf(runOf(h, runId), 101))).toBeUndefined();
    expect(h.readIssue).not.toHaveBeenCalledWith('/repo', 101);
    expect((await h.controller.setRoadmapScope(runId, [101, 103])).ok).toBe(true);
    expect(findOpenGate(taskOf(runOf(h, runId), 101))?.kind).toBe('startCondition');
  });

  it('関門が開いている間は「やり直す」で迂回できない', async () => {
    const h = setup(BODIES);
    const runId = await startApproved(h);
    const task = taskOf(runOf(h, runId), 101);
    expect((await h.controller.retryStage(runId, task.taskId)).ok).toBe(false);
    expect(findOpenGate(taskOf(runOf(h, runId), 101))?.kind).toBe('startCondition');
  });
});
