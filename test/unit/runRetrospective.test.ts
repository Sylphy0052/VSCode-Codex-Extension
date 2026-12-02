import { promises as fs, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunMetrics } from '../../src/orchestrator/runMetrics';
import type { LessonRecord } from '../../src/orchestrator/runNotes';
import type { RemainingRecord } from '../../src/orchestrator/runRemaining';
import {
  buildProposal,
  combineWeeklyUsage,
  compareVersions,
  evaluateImprovement,
  findBlockingTombstone,
  improvementKey,
  metricValue,
  readAllRunMetrics,
  renderProposalBody,
  renderProposalTitle,
  RunRetrospective,
  selectTargetMetric,
  SELF_IMPROVE_RUN_TITLE_PREFIX,
  type ImprovementSpec,
  type MergeState,
  type RetrospectiveForge,
  type RunRetrospectiveDeps,
} from '../../src/orchestrator/runRetrospective';
import {
  normalizeRetrospectiveSources,
  normalizeRunKind,
  taskRunSummary,
  type RunSummary,
  type TaskRunSummary,
} from '../../src/orchestrator/runSummary';
import { withFileLock } from '../../src/orchestrator/selfImproveBudget';
import {
  findProtectedTouches,
  parseProtectedPaths,
  SELF_IMPROVE_LABEL,
  selfImproveMergeDenial,
} from '../../src/orchestrator/selfImproveGuard';
import { TASK_METRIC_TEMPLATES } from '../../src/orchestrator/retrospectiveMetrics/taskMetricTemplates';
import { createTaskRun } from '../../src/orchestrator/taskRunState';
import { makeRun, makeTask } from '../helpers/taskRunFixture';

const LESSON_ID = '11111111-2222-4333-8444-555555555555';
const DAY = 24 * 60 * 60_000;
const T0 = Date.parse('2026-11-01T00:00:00.000Z');

function metrics(
  runId: string,
  startMs: number,
  version: string,
  sendBacks: number,
  promptHash = 'p1',
): RunMetrics {
  return {
    schemaVersion: 1,
    kind: 'task',
    runId,
    startedAt: new Date(startMs).toISOString(),
    finishedAt: new Date(startMs + 60_000).toISOString(),
    childIssues: 1,
    sendBacks,
    autoRetries: 0,
    maxReached: 0,
    questions: 0,
    optimizeTrials: 0,
    gatesResolved: { reflex: 0, orchestrator: 0, user: 0 },
    msPerChildIssue: 60_000,
    keys: {
      extensionVersion: version,
      promptHash,
      limitsHash: 'l1',
      pluginHash: undefined,
      pluginCommits: {},
    },
  };
}

/** ワークフローのrunの指標（Issue #2122）。 */
function workflowMetrics(
  runId: string,
  startMs: number,
  version: string,
  tally: { nodes: number; retries?: number; failedNodes?: number; msPerNode?: number },
  pluginHash: string | undefined = 'g1',
): RunMetrics {
  return {
    ...metrics(runId, startMs, version, 0),
    kind: 'workflow',
    childIssues: 0,
    msPerChildIssue: undefined,
    workflow: {
      nodes: tally.nodes,
      failedNodes: tally.failedNodes ?? 0,
      retries: tally.retries ?? 0,
      reloadResumes: 0,
      msPerNode: tally.msPerNode,
    },
    keys: {
      extensionVersion: version,
      promptHash: 'wp1',
      limitsHash: 'wl1',
      pluginHash,
      pluginCommits: {},
    },
  };
}

function lesson(runId: string, source: LessonRecord['source'] = 'repoArtifact'): LessonRecord {
  return {
    v: 1,
    kind: 'lesson',
    id: LESSON_ID,
    recordedAt: '2026-11-15T00:00:00.000Z',
    runId,
    runKind: 'taskRun',
    observation: '差し戻しの原因が受入基準の読み落とし',
    evidence: ['T1のreviewで差し戻し'],
    instruction: '受入基準を先に読む',
    ...(source === undefined ? {} : { source }),
  };
}

interface FakeForge extends RetrospectiveForge {
  created: { title: string; body: string; labels: readonly string[] }[];
  protectedPaths: string[];
  merge: MergeState;
}

function fakeForge(): FakeForge {
  const forge: FakeForge = {
    created: [],
    protectedPaths: ['src/orchestrator/taskRunGates.ts'],
    merge: { state: 'open' },
    isGithub: async () => true,
    repoInfo: async () => ({ nameWithOwner: 'owner/repo', visibility: 'public' }),
    listSelfImproveIssueNumbers: async () => [],
    findIssueByKey: async (_root, key) => {
      const i = forge.created.findIndex((c) => c.body.includes(`\`${key}\``));
      return i < 0 ? undefined : 100 + i;
    },
    ensureLabel: async () => undefined,
    createIssue: async (_root, issue) => {
      forge.created.push(issue);
      return { ok: true, issueNumber: 100 + forge.created.length - 1 };
    },
    readMergeState: async () => forge.merge,
    readProtectedPaths: async () => forge.protectedPaths,
    readIssueInfo: async () => ({ open: true, labels: ['self-improve'], title: 't' }),
  };
  return forge;
}

describe('純関数', () => {
  it('版を数として比べる', () => {
    expect(compareVersions('2026.1115.22', '2026.1115.3')).toBeGreaterThan(0);
    expect(compareVersions('2026.1115.3', '2026.1115.3')).toBe(0);
    expect(compareVersions('unknown', '2026.1.1')).toBeUndefined();
  });

  it('出典が外部由来の教訓からは改善案を作らない', () => {
    const current = metrics('r', T0, '1.0.0', 1);
    expect(
      buildProposal({ runId: 'r', lessons: [lesson('r', 'external')], current, history: [] }),
    ).toBeUndefined();
    expect(
      buildProposal({ runId: 'r', lessons: [lesson('other')], current, history: [] }),
    ).toBeUndefined();
    const p = buildProposal({ runId: 'r', lessons: [lesson('r')], current, history: [] });
    expect(p?.spec).toMatchObject({ metric: 'sendBacks', minRuns: 5, thresholdPct: 20 });
    expect(p?.spec.files).toEqual(['src/orchestrator/taskStagePrompts.ts']);
  });

  it('昇格できる教訓が無いtask runは、悪化した指標の固定文を加える案を作る（Issue #2246）', () => {
    const history = [1, 2, 3, 4, 5].map((i) => metrics(`h${i}`, T0 + i * DAY, '1.0.0', 0));
    const at = (runId: string, sendBacks: number, ls: LessonRecord[] = []) =>
      buildProposal({
        runId,
        lessons: ls,
        current: metrics(runId, T0 + 9 * DAY, '1.0.0', sendBacks),
        history,
      });
    const p = at('r1', 1, [lesson('r1', 'external')]);
    expect(p?.source).toBe('metricTemplate');
    expect(p?.promoted).toBe(TASK_METRIC_TEMPLATES.sendBacks);
    expect(p?.spec).toMatchObject({
      target: 'metricTemplate:src/orchestrator/taskStagePrompts.ts',
      files: ['src/orchestrator/taskStagePrompts.ts'],
      metric: 'sendBacks',
      evidence: ['metricTemplate:sendBacks:v1'],
      thresholdPct: 20,
      minRuns: 5,
    });
    // 別のrunでも同じ指標・版なら冪等キーが同じ
    expect(at('r2', 2)?.spec.key).toBe(p?.spec.key);
    // 悪化していなければ作らない（先頭の指標へ退避しない）
    expect(at('r3', 0)).toBeUndefined();
    // 昇格できる教訓があれば、そちらを優先する
    expect(at('r4', 1, [lesson('r4')])?.source).toBe('lesson');
    // task以外の種別では作らない
    expect(
      buildProposal({
        runId: 'r5',
        lessons: [],
        current: metrics('r5', T0 + 9 * DAY, '1.0.0', 1),
        history,
        kind: 'workflow',
      }),
    ).toBeUndefined();
  });

  it('固定文の案の題名・本文は教訓idも手元の記録も参照せず、根拠節は指標名と計算値だけ（Issue #2246）', () => {
    const history = [1, 2, 3, 4, 5].map((i) => metrics(`h${i}`, T0 + i * DAY, '1.0.0', 0));
    const proposal = buildProposal({
      runId: 'r1',
      lessons: [],
      current: metrics('r1', T0 + 9 * DAY, '1.0.0', 1),
      history,
    });
    if (proposal === undefined) {
      throw new Error('改善案が無い');
    }
    const body = renderProposalBody({
      proposal,
      kind: 'improvement',
      protectedTouches: [],
      runId: 'r1',
      openRemaining: 0,
      visibility: 'public',
      ownRepo: 'owner/repo',
    });
    expect(body).toContain(`> ${TASK_METRIC_TEMPLATES.sendBacks}`);
    const evidence = body?.split('## 根拠')[1]?.split('## 改善の内容')[0] ?? '';
    expect(evidence).toContain('差し戻し（子Issueあたり）');
    expect(evidence).toContain('今回のrunの値: 1.000');
    expect(evidence).toContain('過去のrunの平均: 0.000（5本）');
    expect(evidence).toContain('`metricTemplate:sendBacks:v1`');
    expect(body).not.toContain(LESSON_ID);
    expect(body).not.toContain('run-notes');
    expect(body).toContain(`\`${proposal.spec.key}\``);
    expect(renderProposalTitle(proposal, 'improvement')).toBe(
      '自己改善: 差し戻し（子Issueあたり）の悪化に対し、工程プロンプトの定型文へ固定文を加える',
    );
    // 宛先の公開範囲が分からなければ起票しない
    expect(
      renderProposalBody({
        proposal,
        kind: 'improvement',
        protectedTouches: [],
        runId: 'r1',
        openRemaining: 0,
        visibility: 'unknown',
        ownRepo: 'owner/repo',
      }),
    ).toBeUndefined();
  });

  it('改善案の昇格先はrun種別で決まる（Issue #2121）', () => {
    const current = metrics('r', T0, '1.0.0', 1);
    const at = (kind: 'workflow' | 'chat') =>
      buildProposal({ runId: 'r', lessons: [lesson('r')], current, history: [], kind })?.spec;
    expect(at('workflow')).toMatchObject({
      target: 'promoteLesson:src/orchestrator/workflowPrompts.ts',
      files: ['src/orchestrator/workflowPrompts.ts'],
    });
    expect(at('chat')?.files).toEqual(['src/chat/chatPrompts.ts']);
  });

  it('ワークフローの指標はノードあたりに均し、ノード0件のrunは比べない（Issue #2122）', () => {
    const empty = workflowMetrics('w0', T0, '1.0.0', { nodes: 0, retries: 3 });
    expect(metricValue(empty, 'nodeRetries')).toBeUndefined();
    expect(metricValue(empty, 'msPerNode')).toBeUndefined();
    const m = workflowMetrics('w1', T0, '1.0.0', {
      nodes: 4,
      retries: 2,
      failedNodes: 1,
      msPerNode: 1000,
    });
    expect(metricValue(m, 'nodeRetries')).toBe(0.5);
    expect(metricValue(m, 'failedNodes')).toBe(0.25);
    expect(metricValue(m, 'msPerNode')).toBe(1000);
    // task用の指標はワークフローの記録では値が出ない
    expect(metricValue(m, 'sendBacks')).toBeUndefined();
    // taskの記録ではワークフロー用の指標は値が出ない
    expect(metricValue(metrics('t', T0, '1.0.0', 1), 'nodeRetries')).toBeUndefined();
  });

  it('ワークフローのrunはワークフロー用の指標から狙う指標を選ぶ（Issue #2122）', () => {
    const history = [1, 2].map((i) =>
      workflowMetrics(`h${i}`, T0 + i * DAY, '1.0.0', { nodes: 4, failedNodes: 0 }),
    );
    const worse = workflowMetrics('w', T0 + 3 * DAY, '1.0.0', { nodes: 4, failedNodes: 2 });
    expect(selectTargetMetric(worse, history, 'workflow')).toBe('failedNodes');
    // 悪くなった指標が無ければ再試行を狙う。ノード0件の履歴とは比べない
    const empty = workflowMetrics('e', T0, '1.0.0', { nodes: 0, failedNodes: 0 });
    expect(selectTargetMetric(empty, history, 'workflow')).toBe('nodeRetries');
    expect(selectTargetMetric(worse, [empty], 'workflow')).toBe('nodeRetries');
  });

  it('改善Issueの本文は昇格先の種別に合った文言にする（Issue #2122）', () => {
    const proposal = buildProposal({
      runId: 'w',
      lessons: [lesson('w')],
      current: workflowMetrics('w', T0, '1.0.0', { nodes: 2 }),
      history: [],
      kind: 'workflow',
    });
    expect(proposal).toBeDefined();
    if (proposal === undefined) {
      return;
    }
    const body = renderProposalBody({
      proposal,
      kind: 'improvement',
      protectedTouches: [],
      runId: 'w',
      openRemaining: 0,
      visibility: 'public',
      ownRepo: 'Owner/Repo',
    });
    expect(body).toContain(
      '`src/orchestrator/workflowPrompts.ts`のワークフローのノードへ渡す定型文へ次の定型文を加える',
    );
    expect(body).not.toContain('工程プロンプトへ');
  });

  it('ワークフローの改善は、ワークフローのrunだけを同じ群（pluginのハッシュを含む）で評価する（Issue #2122）', () => {
    const wfSpec: ImprovementSpec = {
      v: 1,
      key: 'si-w',
      target: 't',
      files: [],
      metric: 'nodeRetries',
      expected: 'decrease',
      thresholdPct: 20,
      minAbsDelta: 0.2,
      minRuns: 3,
      evidence: [LESSON_ID],
    };
    const merged = T0 + 10 * DAY;
    const wfBefore = [1, 2, 3].map((i) =>
      workflowMetrics(`b${i}`, T0 + i * DAY, '1.0.0', { nodes: 2, retries: 0 }),
    );
    const wfAfter = [1, 2].map((i) =>
      workflowMetrics(`a${i}`, merged + i * DAY, '1.0.1', { nodes: 2, retries: 2 }),
    );
    // pluginのハッシュが違うrunと、taskのrunは改善後の3本目として数えない
    const otherPlugin = workflowMetrics('p', merged + 3 * DAY, '1.0.1', { nodes: 2 }, 'g2');
    const task = metrics('t', merged + 4 * DAY, '1.0.1', 0);
    const record = {
      spec: wfSpec,
      mergedAt: merged,
      version: '1.0.1',
      runKind: 'workflow' as const,
    };
    expect(evaluateImprovement(record, [...wfBefore, ...wfAfter, otherPlugin, task])).toEqual({
      kind: 'hold',
      have: 2,
      need: 3,
    });
    const third = workflowMetrics('a3', merged + 5 * DAY, '1.0.1', { nodes: 2, retries: 2 });
    expect(evaluateImprovement(record, [...wfBefore, ...wfAfter, third]).kind).toBe('worsened');
  });

  const spec: ImprovementSpec = {
    v: 1,
    key: 'si-x',
    target: 't',
    files: [],
    metric: 'sendBacks',
    expected: 'decrease',
    thresholdPct: 20,
    minAbsDelta: 0.2,
    minRuns: 5,
    evidence: [LESSON_ID],
  };
  const mergedAt = T0 + 10 * DAY;
  const before = [1, 2, 3, 4, 5].map((i) => metrics(`b${i}`, T0 + i * DAY, '1.0.0', 0));

  it('最小run数に満たないうちは保留する', () => {
    const after = [1, 2, 3, 4].map((i) => metrics(`a${i}`, mergedAt + i * DAY, '1.0.1', 1));
    expect(
      evaluateImprovement({ spec, mergedAt, version: '1.0.1' }, [...before, ...after]),
    ).toEqual({ kind: 'hold', have: 4, need: 5 });
  });

  it('プロンプトのハッシュが違うrunは評価に使わない', () => {
    const after = [1, 2, 3, 4].map((i) => metrics(`a${i}`, mergedAt + i * DAY, '1.0.1', 1));
    const other = metrics('x', mergedAt + 9 * DAY, '1.0.1', 1, 'p2');
    expect(
      evaluateImprovement({ spec, mergedAt, version: '1.0.1' }, [...before, ...after, other]).kind,
    ).toBe('hold');
  });

  it('閾値を超えて増えたら悪化、そうでなければ維持', () => {
    const worse = [1, 2, 3, 4, 5].map((i) => metrics(`a${i}`, mergedAt + i * DAY, '1.0.1', 1));
    expect(
      evaluateImprovement({ spec, mergedAt, version: '1.0.1' }, [...before, ...worse]).kind,
    ).toBe('worsened');
    const same = [1, 2, 3, 4, 5].map((i) => metrics(`a${i}`, mergedAt + i * DAY, '1.0.1', 0));
    expect(
      evaluateImprovement({ spec, mergedAt, version: '1.0.1' }, [...before, ...same]).kind,
    ).toBe('kept');
  });

  it('種別の違うrunは評価の母集団に混ぜない（Issue #2120）', () => {
    const after = [1, 2, 3, 4].map((i) => metrics(`a${i}`, mergedAt + i * DAY, '1.0.1', 1));
    const workflow = [5, 6].map((i) => ({
      ...metrics(`w${i}`, mergedAt + i * DAY, '1.0.1', 9),
      kind: 'workflow' as const,
    }));
    const workflowBefore = { ...metrics('wb', T0, '1.0.0', 0), kind: 'workflow' as const };
    // taskの改善の評価には、workflowのrunを改善後の5本目として数えない
    expect(
      evaluateImprovement({ spec, mergedAt, version: '1.0.1' }, [
        ...before,
        ...after,
        ...workflow,
        workflowBefore,
      ]),
    ).toEqual({ kind: 'hold', have: 4, need: 5 });
    // runKindがtaskの記録も、runKindの無い記録と同じに評価する
    expect(
      evaluateImprovement({ spec, mergedAt, version: '1.0.1', runKind: 'task' }, [
        ...before,
        ...after,
        ...workflow,
      ]),
    ).toEqual({ kind: 'hold', have: 4, need: 5 });
    // workflowの改善はworkflowのrunだけで評価する（taskの改善前のrunは比べる相手にしない）
    expect(
      evaluateImprovement(
        { spec: { ...spec, minRuns: 2 }, mergedAt, version: '1.0.1', runKind: 'workflow' },
        [...before, ...after, ...workflow, workflowBefore],
      ),
    ).toEqual({ kind: 'worsened', before: 0, after: 9 });
  });

  it('使ったengineのうち1つでも週次使用率が閾値以上なら、その値で止める', () => {
    const config = { maxPerWeek: 3, weeklyUsageThresholdPct: 80 };
    expect(combineWeeklyUsage([10, 85], config)).toBe(85);
    expect(combineWeeklyUsage([undefined, 90], config)).toBe(90);
    expect(combineWeeklyUsage([10, 30], config)).toBe(30);
    expect(combineWeeklyUsage([10, undefined], config)).toBeUndefined();
    expect(combineWeeklyUsage([], config)).toBeUndefined();
  });

  it('振り返る種別の設定と保存された種別を読む', () => {
    expect(normalizeRetrospectiveSources(undefined)).toEqual(['task']);
    expect(normalizeRetrospectiveSources('task')).toEqual(['task']);
    expect(normalizeRetrospectiveSources(['chat', 'x', 'chat', 1, 'workflow'])).toEqual([
      'chat',
      'workflow',
    ]);
    expect(normalizeRetrospectiveSources([])).toEqual([]);
    expect(normalizeRunKind(undefined)).toBe('task');
    expect(normalizeRunKind('chat')).toBe('chat');
    expect(normalizeRunKind('other')).toBeUndefined();
  });

  it('task runから振り返りの入力を作る', () => {
    const base = createTaskRun({
      workspaceRoot: '/repo',
      engine: 'codex',
      maxParallel: 1,
      runId: 'r',
      now: new Date(T0),
      title: 't',
    });
    const withTasks = makeRun([
      makeTask('T1', 'implement', 'running', { issueNumber: 5 }),
      makeTask('T2', 'implement', 'running', { existingIssueNumber: 7 }),
      makeTask('T3', 'implement', 'running', { issueNumber: 5 }),
    ]);
    expect(taskRunSummary(base)).toEqual({
      kind: 'task',
      runId: 'r',
      workspaceRoot: '/repo',
      engines: ['codex'],
      startedAt: new Date(T0).toISOString(),
      finishedAt: undefined,
      title: 't',
      issueNumbers: [],
    });
    expect(taskRunSummary(withTasks).issueNumbers).toEqual([5, 7]);
  });

  it('指標の計算・保存・振り返りの入力のファイルは保護パスに入り、自己改善のPRが変えると拒否される', () => {
    const patterns = parseProtectedPaths(
      readFileSync(
        path.join(__dirname, '..', '..', '.github', 'self-improve-protected-paths'),
        'utf8',
      ),
    );
    const files = [
      'src/orchestrator/runMetrics.ts',
      'src/orchestrator/runMetricsStore.ts',
      'src/orchestrator/runSummary.ts',
      'src/orchestrator/retrospectiveMetrics/workflowMetrics.ts',
    ];
    expect(findProtectedTouches(files, patterns)).toEqual(files);
    expect(selfImproveMergeDenial([SELF_IMPROVE_LABEL], files, patterns)).toBeDefined();
  });

  it('墓標と同じ対象・指標で新しい根拠が無ければ拒否する', () => {
    const tomb = {
      target: 't',
      metric: 'sendBacks' as const,
      evidence: [LESSON_ID],
      improvementIssue: 1,
      revertIssue: 2,
      at: 0,
    };
    expect(findBlockingTombstone([tomb], spec)).toBe(tomb);
    expect(findBlockingTombstone([tomb], { ...spec, evidence: [LESSON_ID, 'new'] })).toBe(
      undefined,
    );
    expect(findBlockingTombstone([tomb], { ...spec, metric: 'questions' })).toBe(undefined);
  });
});

describe('RunRetrospective', () => {
  let dir: string;
  let forge: FakeForge;
  let usage: number | undefined;
  let now: number;
  let lessons: LessonRecord[];
  let logs: string[];

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'retro-'));
    forge = fakeForge();
    usage = 10;
    now = T0 + 30 * DAY;
    lessons = [];
    logs = [];
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const createdAt = (i: number) => {
    const c = forge.created[i];
    if (c === undefined) {
      throw new Error(`起票${String(i)}件目が無い`);
    }
    return c;
  };
  const metricsDir = () => path.join(dir, 'run-metrics');
  const stateDir = () => path.join(dir, 'self-improve');

  function retro(over: Partial<RunRetrospectiveDeps> = {}): RunRetrospective {
    return new RunRetrospective({
      stateDir: stateDir(),
      metricsDir: metricsDir(),
      runNotes: {
        listLessons: async () => lessons,
        listRemaining: async () => [] as RemainingRecord[],
      },
      forge,
      ownRepo: 'Owner/Repo',
      budgetConfig: () => ({ maxPerWeek: 3, weeklyUsageThresholdPct: 80 }),
      weeklyUsagePct: async () => usage,
      now: () => now,
      log: (m) => logs.push(m),
      ...over,
    });
  }

  async function writeMetrics(m: RunMetrics): Promise<void> {
    await fs.mkdir(metricsDir(), { recursive: true });
    await fs.writeFile(path.join(metricsDir(), `${m.runId}.json`), JSON.stringify(m));
  }

  function run(runId: string, title?: string): TaskRunSummary {
    return taskRunSummary(
      createTaskRun({
        workspaceRoot: '/repo',
        engine: 'claude',
        maxParallel: 1,
        runId,
        now: new Date(now),
        ...(title === undefined ? {} : { title }),
      }),
    );
  }

  async function finishedRun(runId: string): Promise<TaskRunSummary> {
    await writeMetrics(metrics(runId, now - DAY, '1.0.0', 1));
    lessons = [lesson(runId)];
    return run(runId);
  }

  it('予算内なら改善Issueを起票し、指標と閾値を事前登録する', async () => {
    await retro().onRunFinished(await finishedRun('r1'));
    expect(forge.created).toHaveLength(1);
    const issue = createdAt(0);
    expect(issue.labels).toEqual(['self-improve']);
    expect(issue.body).toContain('"metric":"sendBacks"');
    expect(issue.body).toContain('"thresholdPct":20');
    expect(issue.body).toContain('"minRuns":5');
    const key = improvementKey('promoteLesson:src/orchestrator/taskStagePrompts.ts', 'sendBacks', [
      LESSON_ID,
    ]);
    expect(issue.body).toContain(`\`${key}\``);
    const ledger = JSON.parse(await fs.readFile(path.join(stateDir(), 'budget.json'), 'utf8'));
    expect(ledger.entries).toHaveLength(1);
    // 同じ改善は二度起票しない
    await retro().onRunFinished(run('r1'));
    expect(forge.created).toHaveLength(1);
  });

  it('この拡張自身のリポジトリでないrunからは起票しない', async () => {
    forge.repoInfo = async () => ({ nameWithOwner: 'someone/else', visibility: 'public' });
    await retro().onRunFinished(await finishedRun('r1'));
    expect(forge.created).toHaveLength(0);
    expect(logs.join('\n')).toContain('この拡張自身のリポジトリでない');
  });

  it('保護パスに触れる案は調査Issueへ回る', async () => {
    forge.protectedPaths = ['src/orchestrator/taskStagePrompts.ts'];
    await retro().onRunFinished(await finishedRun('r1'));
    expect(forge.created).toHaveLength(1);
    expect(createdAt(0).labels).toEqual(['research']);
  });

  it('plugin向けの教訓はpluginのロードマップへ起票し、同期の状態を記録に残す', async () => {
    const created: string[] = [];
    let roadmap = '## READY\n- [ ] #1 a\n\n## DONE\n';
    const r = new RunRetrospective({
      stateDir: stateDir(),
      metricsDir: metricsDir(),
      runNotes: {
        listLessons: async () => [
          { ...lesson('r1'), instruction: 'skills/foo/SKILL.mdの手順を直す' },
        ],
        listRemaining: async () => [] as RemainingRecord[],
      },
      forge,
      plugin: () => ({
        repo: 'me/plugin',
        forge: {
          repoVisibility: async () => 'public',
          readRoadmap: async () => ({ issueNumber: 10, body: roadmap }),
          readResearch: async () => ({ issueNumber: 11, body: '## 提案\n' }),
          findIssueByKey: async () => undefined,
          createIssue: async (_r, issue) => {
            created.push(issue.title);
            return { ok: true, issueNumber: 50 };
          },
          createResearchIssue: async () => ({ ok: true, issueNumber: 11 }),
          updateIssueBody: async (_r, _n, body) => {
            roadmap = body;
            return true;
          },
          readHeadCommit: async () => 'abc',
        },
        installedCommit: async () => 'def',
      }),
      ownRepo: 'Owner/Repo',
      budgetConfig: () => ({ maxPerWeek: 3, weeklyUsageThresholdPct: 80 }),
      weeklyUsagePct: async () => usage,
      now: () => now,
      log: (m) => logs.push(m),
    });
    await r.onRunFinished(await finishedRun('r1'));
    expect(created).toHaveLength(1);
    expect(roadmap).toContain('#50');
    const log = await fs.readFile(path.join(stateDir(), 'retrospective-log.jsonl'), 'utf8');
    expect(log).toContain('"event":"pluginRoadmap"');
    expect(log).toContain('不一致');
  });

  it('週次使用率が閾値以上なら振り返りを止め、記録に残す', async () => {
    usage = 85;
    await retro().onRunFinished(await finishedRun('r1'));
    expect(forge.created).toHaveLength(0);
    const log = await fs.readFile(path.join(stateDir(), 'retrospective-log.jsonl'), 'utf8');
    expect(log).toContain('"event":"stopped"');
    expect(log).toContain('週次使用率85%');
  });

  it('週次使用率が分からないときは起票せず、理由を記録に残す', async () => {
    usage = undefined;
    await retro().onRunFinished(await finishedRun('r1'));
    expect(forge.created).toHaveLength(0);
    const log = await fs.readFile(path.join(stateDir(), 'retrospective-log.jsonl'), 'utf8');
    expect(log).toContain('"event":"stopped"');
    expect(log).toContain('週次使用率が分からない');
  });

  it('古いロックを同時に外そうとしても、同時に入るのは1プロセスだけ', async () => {
    // 起動を数msずらさないと、全員が同時に古さを見て修正前でも通る。修正前は最大3同時になる。
    let maxInside = 0;
    for (let round = 0; round < 20; round++) {
      const lock = path.join(dir, `race${round}.lock`);
      await fs.writeFile(lock, '1');
      const old = new Date(Date.now() - 60_000);
      await fs.utimes(lock, old, old);
      let inside = 0;
      const run = async (i: number) => {
        await new Promise((r) => setTimeout(r, i % 3));
        await withFileLock(
          lock,
          async () => {
            inside += 1;
            maxInside = Math.max(maxInside, inside);
            await new Promise((r) => setTimeout(r, 15));
            inside -= 1;
          },
          { staleMs: 30_000 },
        );
      };
      await Promise.all(Array.from({ length: 8 }, (_, i) => run(i)));
    }
    expect(maxInside).toBe(1);
  }, 60_000);

  it('自己改善のrunの終了時は改善案を出さない', async () => {
    await writeMetrics(metrics('r1', now - DAY, '1.0.0', 1));
    lessons = [lesson('r1')];
    await retro().onRunFinished(run('r1', `${SELF_IMPROVE_RUN_TITLE_PREFIX}5`));
    expect(forge.created).toHaveLength(0);
    expect(logs.join('\n')).toContain('自己改善のrunは振り返りで改善案を出さない');
  });

  it('ledgerが壊れていたら予算を0件へ戻さずに止める', async () => {
    await fs.mkdir(stateDir(), { recursive: true });
    await fs.writeFile(path.join(stateDir(), 'budget.json'), '{broken');
    await retro().onRunFinished(await finishedRun('r1'));
    expect(forge.created).toHaveLength(0);
    expect(logs.join('\n')).toContain('ledgerがJSONとして読めない');
  });

  it('悪化した改善はrevert Issueを1件だけ起票し、墓標で同じ再提案を拒否する', async () => {
    // 改善を起票（#100）
    await retro().onRunFinished(await finishedRun('r0'));
    expect(forge.created).toHaveLength(1);
    const mergedAt = now + DAY;
    forge.merge = {
      state: 'merged',
      mergedAt,
      version: '1.0.1',
      pullRequestNumber: 7,
      mergeCommit: 'abc',
    };
    // mergeしたのは#100だけ。後で出る固定文の案（Issue #2246）は未mergeのまま評価しない
    forge.readMergeState = async (_root, n) => (n === 100 ? forge.merge : { state: 'open' });
    // 改善前5本（0回）、改善後4本（1回）→ 保留
    for (const i of [1, 2, 3, 4, 5]) {
      await writeMetrics(metrics(`b${i}`, now - (10 - i) * DAY, '1.0.0', 0));
    }
    for (const i of [1, 2, 3, 4]) {
      await writeMetrics(metrics(`a${i}`, mergedAt + i * DAY, '1.0.1', 1));
    }
    now = mergedAt + 10 * DAY;
    lessons = [];
    await retro().onRunFinished(run('a4'));
    // 改善後のrunは差し戻しが増えているので、固定文の案（Issue #2246）は出てよい。教訓の昇格は増えない
    expect(forge.created.filter((c) => c.title.includes('教訓'))).toHaveLength(1);
    expect(logs.join('\n')).toContain('4/5本のため判定を保留する');
    // 5本目で悪化と判定 → revertを1件
    await writeMetrics(metrics('a5', mergedAt + 5 * DAY, '1.0.1', 1));
    await retro().onRunFinished(run('a5'));
    await retro().onRunFinished(run('a5'));
    const reverts = forge.created.filter((c) => c.title.includes('revert'));
    expect(reverts).toHaveLength(1);
    expect(reverts[0]?.labels).toEqual(['self-improve']);
    const state = JSON.parse(
      await fs.readFile(path.join(stateDir(), 'retrospective.json'), 'utf8'),
    );
    expect(state.tombstones).toHaveLength(1);
    expect(state.improvements[0].verdict).toBe('reverted');
    // 同じ教訓からの再提案は、冪等キーとは別に墓標で拒否される
    state.improvements = [];
    await fs.writeFile(path.join(stateDir(), 'retrospective.json'), JSON.stringify(state));
    forge.created = forge.created.filter((c) => c.title.includes('revert'));
    await writeMetrics(metrics('r9', now - DAY, '1.0.1', 0));
    lessons = [lesson('r9')];
    await retro().onRunFinished(run('r9'));
    expect(forge.created).toHaveLength(1);
    expect(logs.join('\n')).toContain('墓標');
  });

  it('悪化した指標の固定文を起票し、同じ指標の2回目は別のrunでも起票済み、revert後は墓標で拒む（Issue #2246）', async () => {
    for (const i of [1, 2, 3, 4, 5]) {
      await writeMetrics(metrics(`h${i}`, now - (10 - i) * DAY, '1.0.0', 0));
    }
    const worsenedRun = async (runId: string) => {
      await writeMetrics(metrics(runId, now - DAY, '1.0.0', 2));
      return run(runId);
    };
    // 昇格できる教訓は無い（外部由来だけ）
    lessons = [lesson('r1', 'external')];
    await retro().onRunFinished(await worsenedRun('r1'));
    expect(forge.created).toHaveLength(1);
    const issue = createdAt(0);
    expect(issue.labels).toEqual(['self-improve']);
    expect(issue.title).toContain('固定文');
    expect(issue.body).toContain(`> ${TASK_METRIC_TEMPLATES.sendBacks}`);
    expect(issue.body).not.toContain(LESSON_ID);
    const key = improvementKey('metricTemplate:src/orchestrator/taskStagePrompts.ts', 'sendBacks', [
      'metricTemplate:sendBacks:v1',
    ]);
    expect(issue.body).toContain(`\`${key}\``);
    const stateFile = path.join(stateDir(), 'retrospective.json');
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    expect(state.improvements[0].spec.evidence).toEqual(['metricTemplate:sendBacks:v1']);

    // 別のrunで同じ指標が悪化しても、手元の状態で起票済みとして扱う
    lessons = [];
    await retro().onRunFinished(await worsenedRun('r2'));
    expect(forge.created).toHaveLength(1);
    expect(logs.join('\n')).toContain(`同じ改善（${key}）を起票済み`);

    // 手元の状態が無い（別のclone）ときも、GitHubの冪等キーで起票済みとして扱う
    await fs.writeFile(stateFile, JSON.stringify({ ...state, improvements: [] }));
    await retro().onRunFinished(await worsenedRun('r3'));
    expect(forge.created).toHaveLength(1);
    expect(logs.join('\n')).toContain(`同じ改善（${key}）が#100で起票済み`);

    // revert後は、同じ指標・版の固定文を墓標で拒む
    const spec = state.improvements[0].spec as ImprovementSpec;
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        v: 1,
        improvements: [],
        tombstones: [
          {
            target: spec.target,
            metric: spec.metric,
            evidence: spec.evidence,
            improvementIssue: 100,
            revertIssue: 101,
            at: now,
          },
        ],
      }),
    );
    forge.created = [];
    await retro().onRunFinished(await worsenedRun('r4'));
    expect(forge.created).toHaveLength(0);
    expect(logs.join('\n')).toContain('#100をrevertした墓標と同じ対象・指標（sendBacks）');
  });

  it('評価中の改善があるときと週次使用率が高いときは着手しない', async () => {
    await retro().onRunFinished(await finishedRun('r0'));
    forge.merge = {
      state: 'merged',
      mergedAt: now,
      version: '1.0.1',
      pullRequestNumber: 7,
      mergeCommit: 'abc',
    };
    let started = 0;
    const start = async () => {
      started++;
      return { ok: true as const, runId: 'n', message: 'ok' };
    };
    const input = {
      workspaceRoot: '/repo',
      engine: 'claude' as const,
      issueNumber: 101,
      runsInFolder: () => [],
      start,
    };
    const evaluating = await retro().startSelfImprove(input);
    expect(evaluating.ok).toBe(false);
    expect(evaluating.message).toContain('評価中の自己改善（#100）');
    forge.merge = { state: 'closedWithoutMerge' };
    // 改善を記録し直さず、別の状態で試すため作り直す
    await fs.rm(stateDir(), { recursive: true, force: true });
    usage = 90;
    const busy = await retro().startSelfImprove(input);
    expect(busy.ok).toBe(false);
    expect(busy.message).toContain('週次使用率90%');
    usage = undefined;
    const unknown = await retro().startSelfImprove(input);
    expect(unknown.ok).toBe(false);
    expect(unknown.message).toContain('週次使用率が分からない');
    usage = 10;
    const serial = await retro().startSelfImprove({
      ...input,
      runsInFolder: () => [run('s', `${SELF_IMPROVE_RUN_TITLE_PREFIX}9`)],
    });
    expect(serial.ok).toBe(false);
    const ok = await retro().startSelfImprove(input);
    expect(ok.ok).toBe(true);
    expect(started).toBe(1);
  });

  it('kindの無い既存の指標ファイルはtaskとして読み、振り返りに使う', async () => {
    const legacy: Partial<RunMetrics> = metrics('r1', now - DAY, '1.0.0', 1);
    delete legacy.kind;
    await fs.mkdir(metricsDir(), { recursive: true });
    await fs.writeFile(path.join(metricsDir(), 'r1.json'), JSON.stringify(legacy));
    await writeMetrics({ ...metrics('w1', now - DAY, '1.0.0', 1), kind: 'workflow' });
    await fs.writeFile(
      path.join(metricsDir(), 'x1.json'),
      JSON.stringify({ ...legacy, runId: 'x1', kind: 'other' }),
    );
    const tasks = await readAllRunMetrics(metricsDir());
    expect(tasks.map((m) => [m.runId, m.kind])).toEqual([['r1', 'task']]);
    const workflows = await readAllRunMetrics(metricsDir(), 'workflow');
    expect(workflows.map((m) => m.runId)).toEqual(['w1']);
    lessons = [lesson('r1')];
    await retro().onRunFinished(run('r1'));
    expect(forge.created).toHaveLength(1);
    const state = JSON.parse(
      await fs.readFile(path.join(stateDir(), 'retrospective.json'), 'utf8'),
    );
    expect(state.improvements[0].runKind).toBe('task');
  });

  it('sourcesに無い種別のrunは振り返らず、理由を記録に残す', async () => {
    const workflow: RunSummary = {
      kind: 'workflow',
      runId: 'w1',
      workspaceRoot: '/repo',
      engines: ['claude'],
      startedAt: new Date(now - DAY).toISOString(),
      finishedAt: new Date(now).toISOString(),
    };
    await retro().onRunFinished(workflow);
    await retro({ sources: () => [] }).onRunFinished(await finishedRun('r1'));
    expect(forge.created).toHaveLength(0);
    const log = await fs.readFile(path.join(stateDir(), 'retrospective-log.jsonl'), 'utf8');
    expect(log).toContain('"event":"skipped"');
    expect(log).toContain('run種別workflowは設定agent.orchestrator.selfImprove.sourcesに無い');
    expect(log).toContain('run種別taskは設定agent.orchestrator.selfImprove.sourcesに無い');
  });

  it('workflowのrunは自己改善のrunとみなさず、同じ種別の指標だけを見る', async () => {
    let asked = 0;
    forge.listSelfImproveIssueNumbers = async () => {
      asked++;
      return [];
    };
    // taskの指標はあるが、workflowの指標は無い
    await writeMetrics(metrics('w1', now - DAY, '1.0.0', 1));
    lessons = [lesson('w1')];
    await retro({ sources: () => ['workflow'] }).onRunFinished({
      kind: 'workflow',
      runId: 'w1',
      workspaceRoot: '/repo',
      engines: ['claude'],
      startedAt: new Date(now - DAY).toISOString(),
      finishedAt: new Date(now).toISOString(),
    });
    expect(asked).toBe(0);
    expect(forge.created).toHaveLength(0);
    expect(logs.join('\n')).toContain('このrunの指標が記録されていない');
  });

  it('workflowのrunの改善Issueはワークフロー用定型文ファイルへの昇格になる（Issue #2122）', async () => {
    await writeMetrics(workflowMetrics('w1', now - DAY, '1.0.0', { nodes: 3, retries: 1 }));
    lessons = [lesson('w1')];
    await retro({ sources: () => ['task', 'workflow'] }).onRunFinished({
      kind: 'workflow',
      runId: 'w1',
      workspaceRoot: '/repo',
      engines: ['claude', 'codex'],
      startedAt: new Date(now - DAY).toISOString(),
      finishedAt: new Date(now).toISOString(),
    });
    expect(forge.created).toHaveLength(1);
    const issue = createdAt(0);
    expect(issue.labels).toEqual(['self-improve']);
    expect(issue.body).toContain(
      '`src/orchestrator/workflowPrompts.ts`のワークフローのノードへ渡す定型文へ',
    );
    expect(issue.body).toContain('"metric":"nodeRetries"');
    const state = JSON.parse(
      await fs.readFile(path.join(stateDir(), 'retrospective.json'), 'utf8'),
    );
    expect(state.improvements[0].runKind).toBe('workflow');
  });

  it('使ったengineのうち1つでも週次使用率が閾値以上なら振り返りを止める', async () => {
    const r = { ...(await finishedRun('r1')), engines: ['claude', 'codex'] as const };
    await retro({
      weeklyUsagePct: async (engine) => (engine === 'codex' ? 95 : 10),
    }).onRunFinished(r);
    expect(forge.created).toHaveLength(0);
    const log = await fs.readFile(path.join(stateDir(), 'retrospective-log.jsonl'), 'utf8');
    expect(log).toContain('"event":"stopped"');
    expect(log).toContain('週次使用率95%');
  });
});
