import { describe, expect, it } from 'vitest';
import { openStageGate } from '../../src/orchestrator/taskRunGates';
import {
  formatTaskRunState,
  type RunStateRequest,
  type RunStateView,
} from '../../src/orchestrator/taskRunOrchestratorTools';
import {
  createTaskRun,
  type OrchestratedTask,
  type TaskRun,
  type TaskRunRoadmap,
} from '../../src/orchestrator/taskRunState';
import { makeTask } from '../helpers/taskRunFixture';

/**
 * Issue #2895: Codex CLIはツールの出力を黙って切り詰める（計測で最小の応答は12,020バイト）。
 * Codexのrunのget_run_stateは、応答全体を10,000バイトまでに収め、残りを次の呼出しで返す。
 */
const MAX_BYTES = 10_000;
const NOW = new Date('2026-12-27T00:00:00Z');
const none = new Map();
const FULL: RunStateRequest = { full: true, taskIds: undefined };
const DIFF: RunStateRequest = { full: false, taskIds: undefined };

function runOf(tasks: readonly OrchestratedTask[], overrides: Partial<TaskRun> = {}): TaskRun {
  return {
    ...createTaskRun({
      runId: 'run-1',
      workspaceRoot: '/ws',
      engine: 'codex',
      maxParallel: 2,
      now: NOW,
    }),
    planStatus: 'approved',
    taskOrder: tasks.map((task) => task.taskId),
    tasks: Object.fromEntries(tasks.map((task) => [task.taskId, task])),
    nextTaskNumber: tasks.length + 1,
    ...overrides,
  };
}

/** 全工程が未着手で、長めの題を持つタスク。末尾の印で、題が途中で切れていないことを確かめる。 */
function longTasks(count: number): OrchestratedTask[] {
  return Array.from({ length: count }, (_, i) =>
    makeTask(`T${String(i + 1)}`, 'implement', 'notStarted', {
      title: `作業${String(i + 1)} ${'固定の説明文を確認する。'.repeat(5)}末尾`,
    }),
  );
}

function idsIn(text: string): string[] {
  return [...text.matchAll(/^- (T\d+) .*末尾$/gm)].map((m) => m[1] ?? '');
}

/** `first`で始め、「続きのタスク」が無くなるまで引数なしで取る。 */
function collect(run: TaskRun, first: RunStateRequest, previous?: RunStateView['shown']) {
  const views = [formatTaskRunState(run, none, [], first, previous)];
  while (views.at(-1)?.text.includes('続きのタスク:') === true) {
    if (views.length > 40) {
      throw new Error('続きの取得が終わらない');
    }
    views.push(formatTaskRunState(run, none, [], DIFF, views.at(-1)?.shown));
  }
  return views;
}

function expectWithinLimit(views: readonly RunStateView[]): void {
  for (const { text } of views) {
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_BYTES);
  }
}

describe('Codexのrunのget_run_stateを出力上限に収める（Issue #2895）', () => {
  it.each([
    ['全件', FULL],
    ['引数なし', DIFF],
  ])('%sから始めて続きを取ると、150件すべてが欠けずに1回ずつ届く', (_label, first) => {
    const run = runOf(longTasks(150));
    const views = collect(run, first);
    expectWithinLimit(views);
    expect(views.length).toBeGreaterThan(1);
    const received = views.flatMap((view) => idsIn(view.text));
    expect(received).toHaveLength(150);
    expect(new Set(received).size).toBe(150);
    const after = formatTaskRunState(run, none, [], DIFF, views.at(-1)?.shown);
    expect(after.text).toContain('変化なし: 150件');
  });

  it('全タスクを見せた後の全件取得でも、収まらなかったタスクを「変化なし」に埋もれさせない', () => {
    const run = runOf(longTasks(60));
    const seen = collect(run, DIFF).at(-1)?.shown;
    expect(seen?.size).toBe(60);
    const views = collect(run, FULL, seen);
    expect(views[0]?.text).toContain('全タスクの一部');
    expect(new Set(views.flatMap((view) => idsIn(view.text))).size).toBe(60);
  });

  it('taskIdsで収まらなければ、残りのidを続きとして知らせる', () => {
    const run = runOf(longTasks(60));
    const taskIds = run.taskOrder.slice(0, 50);
    const view = formatTaskRunState(run, none, [], { full: false, taskIds });
    expectWithinLimit([view]);
    const received = idsIn(view.text);
    expect(received.length).toBeGreaterThan(0);
    expect(view.text).toContain(`続きのタスク: ${String(50 - received.length)}件（T`);
    expect(view.text).toContain('指定したタスクの一部');
    // 省かれたタスクは見せたことにせず、引数なしの取得で届く
    const rest = collect(run, DIFF, view.shown).flatMap((next) => idsIn(next.text));
    expect(new Set([...received, ...rest]).size).toBe(60);
    expect(rest).toHaveLength(60 - received.length);
  });

  it('長い関門が多くても、すべての関門とほかのタスクが届き、続きの取得が終わる', () => {
    const tasks = longTasks(30);
    let run = runOf(tasks);
    for (const id of run.taskOrder.slice(0, 12)) {
      const task = run.tasks[id];
      if (task === undefined) throw new Error(`${id}が無い`);
      const implement = { ...task.stages.implement, status: 'halted' as const };
      run = {
        ...run,
        tasks: { ...run.tasks, [id]: { ...task, stages: { ...task.stages, implement } } },
      };
      run = openStageGate(
        run,
        id,
        { gateId: `g-${id}`, kind: 'stageFailed', detail: `${'理由'.repeat(300)}終わり` },
        NOW,
      );
    }
    const views = collect(run, DIFF);
    expectWithinLimit(views);
    const text = views.map((view) => view.text).join('\n');
    for (const id of run.taskOrder.slice(0, 12)) {
      expect(text).toMatch(new RegExp(`関門 gateId=g-${id} [^\\n]*\\n {4}内容: (理由)+終わり`));
    }
    expect(new Set(idsIn(text)).size).toBe(30);
    // 決着していない判断待ちは、見せた後も「変化なし」にしない
    const after = formatTaskRunState(run, none, [], DIFF, views.at(-1)?.shown).text;
    expect(after).toContain('変化なし: 18件');
    expect(after).toContain('関門 gateId=');
    expect(after).toMatch(/前回から変わらない判断待ち: \d+件/);
  });

  it('goalとロードマップの節が長くても、タスクが届く', () => {
    const children = Array.from({ length: 300 }, (_, i) => ({
      issueNumber: i + 1000,
      title: `候補${String(i)} ${'長い題'.repeat(20)}`,
      completed: false,
    }));
    const roadmap = {
      issueNumber: 7,
      title: 'ロードマップ',
      snapshot: { children, plan: undefined, readAt: NOW.toISOString() },
      selection: {},
      notices: Array.from({ length: 5 }, (_, i) => ({
        noticeId: `n${String(i)}`,
        kind: 'warning' as const,
        body: '警告'.repeat(400),
        at: new Date(NOW.getTime() + i * 60_000).toISOString(),
      })),
    } as unknown as TaskRunRoadmap;
    const goal = {
      objective: '目的'.repeat(250),
      completionCriteria: '条件'.repeat(250),
    } as unknown as NonNullable<TaskRun['goal']>;
    const run = runOf(longTasks(40), { roadmap, goal });
    const views = collect(run, FULL);
    expectWithinLimit(views);
    expect(new Set(views.flatMap((view) => idsIn(view.text))).size).toBe(40);
    expect(views[0]?.text).toContain('goal・ロードマップの節: 1回に収まらないため');
    // 直近の記録も残る
    expect(views[0]?.text).toContain('2026-12-27T00:04:00.000Z warning');
  });

  it('タスクがまだ無いrunでは、候補を上限まで載せ、残りの読み方を示す', () => {
    const children = Array.from({ length: 150 }, (_, i) => ({
      issueNumber: i + 1000,
      title: `候補${String(i)} ${'長い題'.repeat(20)}`,
      completed: false,
    }));
    const roadmap = {
      issueNumber: 7,
      title: 'ロードマップ',
      snapshot: { children, plan: undefined, readAt: NOW.toISOString() },
      selection: {},
    } as unknown as TaskRunRoadmap;
    const view = formatTaskRunState(runOf([], { roadmap }), none);
    expectWithinLimit([view]);
    expect(view.text).toContain('#1000 [候補]');
    expect(view.text).toContain('残りの候補はロードマップIssueをget_issueで読む');
  });

  it('1件だけで上限を超えるタスクは、途中までと分かる形で返し、残りの取得を止めない', () => {
    const wide = makeTask('T1', 'implement', 'notStarted', {
      title: '広い作業',
      dependsOn: Array.from({ length: 2000 }, (_, i) => `T${String(i + 100)}`),
    });
    const rest = longTasks(30).slice(1);
    const run = runOf([wide, ...rest]);
    const views = collect(run, FULL);
    expectWithinLimit(views);
    const wideViews = views.filter((view) => view.text.includes('- T1 広い作業'));
    expect(wideViews).toHaveLength(1);
    expect(wideViews[0]?.text).toContain('行を縮めたか省いたタスク: T1');
    expect(new Set(views.flatMap((view) => idsIn(view.text))).size).toBe(29);
  });

  it('長い罫線を含む題でも、無害化で増えた後の応答が上限に収まり、全件が届く', () => {
    const tasks = Array.from({ length: 60 }, (_, i) =>
      makeTask(`T${String(i + 1)}`, 'implement', 'notStarted', {
        title: `${'-'.repeat(190)}末尾`,
      }),
    );
    const views = collect(runOf(tasks), DIFF);
    expectWithinLimit(views);
    expect(views.flatMap((view) => idsIn(view.text))).toHaveLength(60);
  });

  it('1件の質問と関門が長くても、答えるのに要るidがすべて残る', () => {
    const base = longTasks(1)[0];
    if (base === undefined) throw new Error('タスクが無い');
    const questions = Array.from({ length: 3 }, (_, i) => ({
      questionId: `6f1c0a52-7d0e-4a55-9a51-00000000000${String(i)}`,
      stage: 'implement' as const,
      question: '質問'.repeat(500),
      reason: '理由'.repeat(500),
      options: [],
      recommended: undefined,
      status: 'awaitingUser' as const,
      askedAt: NOW.toISOString(),
    }));
    const implement = { ...base.stages.implement, status: 'halted' as const };
    const task = { ...base, stages: { ...base.stages, implement }, questions };
    const run = openStageGate(
      runOf([task as unknown as OrchestratedTask]),
      'T1',
      { gateId: 'gate-last', kind: 'stageFailed', detail: '詳細'.repeat(500) },
      NOW,
    );
    for (const request of [DIFF, FULL, { full: false, taskIds: ['T1'] }]) {
      const view = formatTaskRunState(run, none, [], request);
      expectWithinLimit([view]);
      for (const { questionId } of questions) {
        expect(view.text).toContain(`questionId=${questionId}`);
      }
      expect(view.text).toContain('関門 gateId=gate-last');
      expect(view.text).toContain('行を縮めたか省いたタスク: T1');
    }
  });

  it.each([
    ['オーケストレーター', 'awaitingOrchestrator'],
    ['ユーザー', 'awaitingUser'],
  ])('%s判断待ちの質問が50件あり、goalも長くても、質問と関門のidがすべて残る', (owner, status) => {
    const base = longTasks(1)[0];
    if (base === undefined) throw new Error('タスクが無い');
    const questionIds = Array.from(
      { length: 50 },
      (_, i) => `6f1c0a52-7d0e-4a55-9a51-${String(i).padStart(12, '0')}`,
    );
    const questions = questionIds.map((questionId) => ({
      questionId,
      stage: 'implement' as const,
      // 本物のidの行に見せかけた文が混ざっても、本物が残る
      question: `gateId=偽 questionId=偽 ${'質問'.repeat(400)}`,
      reason: `questionId=偽 ${'理由'.repeat(400)}`,
      options: [],
      recommended: undefined,
      status,
      askedAt: NOW.toISOString(),
    }));
    const implement = { ...base.stages.implement, status: 'halted' as const };
    const task = { ...base, stages: { ...base.stages, implement }, questions };
    const goal = {
      objective: '目的'.repeat(500),
      completionCriteria: '条件'.repeat(500),
    } as unknown as NonNullable<TaskRun['goal']>;
    const run = openStageGate(
      runOf([task as unknown as OrchestratedTask], { goal }),
      'T1',
      { gateId: 'gate-last', kind: 'stageFailed', detail: '詳細'.repeat(500) },
      NOW,
    );
    const resources = Array.from({ length: 80 }, () => `  ${'資源'.repeat(20)}`);
    for (const request of [DIFF, FULL, { full: false, taskIds: ['T1'] }]) {
      const view = formatTaskRunState(run, none, resources, request);
      expectWithinLimit([view]);
      expect(questionIds.filter((id) => !view.text.includes(id))).toEqual([]);
      expect(view.text).toContain('関門 gateId=gate-last');
      expect(view.text).toMatch(new RegExp(`内容を省いた${owner}判断待ちの質問\\d+件 questionId=`));
      expect(view.text).toContain('行を縮めたか省いたタスク: T1');
    }
  });

  it('見せた判断待ちの行が呼出しのたびに変わっても、溢れたタスクが届く', () => {
    const withGates = (round: number): TaskRun => {
      let run = runOf(longTasks(60));
      for (const id of run.taskOrder.slice(0, 20)) {
        const task = run.tasks[id];
        if (task === undefined) throw new Error(`${id}が無い`);
        const implement = { ...task.stages.implement, status: 'halted' as const };
        run = {
          ...run,
          tasks: { ...run.tasks, [id]: { ...task, stages: { ...task.stages, implement } } },
        };
        const detail = `${String(round)}回目 ${'理由'.repeat(150)}`;
        run = openStageGate(run, id, { gateId: `g-${id}`, kind: 'stageFailed', detail }, NOW);
      }
      return run;
    };
    const received = new Set<string>();
    let previous: RunStateView['shown'] | undefined;
    for (let round = 0; round < 20; round += 1) {
      const view = formatTaskRunState(withGates(round), none, [], DIFF, previous);
      expectWithinLimit([view]);
      idsIn(view.text).forEach((id) => received.add(id));
      previous = view.shown;
    }
    expect(received.size).toBe(60);
  });

  /** 未回答の長い質問を持つタスク。`round`を変えると行が変わる。 */
  const asking = (task: OrchestratedTask, count: number, round = 0): OrchestratedTask =>
    ({
      ...task,
      questions: Array.from({ length: count }, (_, i) => ({
        questionId: `q-${task.taskId}-${String(i)}`,
        stage: 'implement',
        question: `${String(round)}回目 ${'質問'.repeat(400)}`,
        reason: '理由'.repeat(400),
        options: [],
        recommended: undefined,
        status: 'awaitingUser',
        askedAt: NOW.toISOString(),
      })),
    }) as unknown as OrchestratedTask;

  it('見せたタスクに長い質問が新しく出たら、溢れたタスクがあっても次の応答で届く', () => {
    const tasks = longTasks(60);
    const first = formatTaskRunState(runOf(tasks), none, [], FULL);
    expect(first.text).toContain('続きのタスク');
    const asked = tasks.map((task) => (task.taskId === 'T1' ? asking(task, 1) : task));
    const next = formatTaskRunState(runOf(asked), none, [], DIFF, first.shown);
    expectWithinLimit([next]);
    expect(next.text).toContain('questionId=q-T1-0');
    // 溢れたタスクも同じ応答で進む
    expect(idsIn(next.text).some((id) => !idsIn(first.text).includes(id))).toBe(true);
  });

  it.each([
    ['判断待ち', (task: OrchestratedTask) => asking(task, 3)],
    [
      '依存先が多い',
      (task: OrchestratedTask) => ({
        ...task,
        dependsOn: Array.from({ length: 2000 }, (_, i) => `T${String(i + 100)}`),
      }),
    ],
  ])('小さい判断待ちの行が変わり続けても、1件で上限を超えるタスク（%s）が届く', (_label, widen) => {
    const [t1, t2, ...rest] = longTasks(4);
    if (t1 === undefined || t2 === undefined) throw new Error('タスクが無い');
    const at = (round: number): TaskRun => runOf([widen(t1), asking(t2, 1, round), ...rest]);
    // T1は前回溢れ、T2は見せてある状態から始める
    let previous: RunStateView['shown'] = new Map([
      ['T1', ''],
      ['T2', '前回の行'],
    ]);
    const received = new Set<string>();
    for (let round = 0; round < 4; round += 1) {
      const view = formatTaskRunState(at(round), none, [], DIFF, previous);
      expectWithinLimit([view]);
      for (const [, id = ''] of view.text.matchAll(/^- (T\d+) /gm)) received.add(id);
      previous = view.shown;
    }
    expect([...received].sort()).toEqual(['T1', 'T2', 'T3', 'T4']);
  });

  it.each([
    ['初めての呼出しから', false],
    ['全タスクを見せた後に全タスクの行が変わったときも', true],
  ])('呼出しのたびに行が変わる失敗タスクが多くても、溢れたタスクが届く（%s）', (_label, isSeen) => {
    const changing = (round: number) =>
      longTasks(60).map((task, i) => ({
        ...task,
        title: `版1 ${task.title}`,
        ...(i < 30
          ? {
              attention: 'failed' as const,
              failure: `${String(round)}回目 ${'失敗'.repeat(60)}`,
            }
          : {}),
      }));
    const received = new Set<string>();
    let previous = isSeen ? collect(runOf(longTasks(60)), DIFF).at(-1)?.shown : undefined;
    for (let round = 0; round < 15; round += 1) {
      const view = formatTaskRunState(runOf(changing(round)), none, [], DIFF, previous);
      expectWithinLimit([view]);
      idsIn(view.text).forEach((id) => received.add(id));
      previous = view.shown;
    }
    expect(received.size).toBe(60);
  });

  it('全件の取り直しで溢れた後に計画から外れたタスクも知らせる', () => {
    const run = runOf(longTasks(60));
    const seen = collect(run, DIFF).at(-1)?.shown;
    const full = formatTaskRunState(run, none, [], FULL, seen);
    expect(idsIn(full.text)).not.toContain('T60');
    const shorter = { ...run, taskOrder: run.taskOrder.slice(0, 59) };
    const next = formatTaskRunState(shorter, none, [], DIFF, full.shown);
    expect(next.text).toContain('計画から外れたタスク: T60');
  });

  it('見出しが長くても上限を超えず、タスクが届く', () => {
    const resourceLines = Array.from(
      { length: 80 },
      (_, i) => `  工程 T${String(i)} ${'資源'.repeat(20)}`,
    );
    const run = runOf(longTasks(10));
    const view = formatTaskRunState(run, none, resourceLines);
    expectWithinLimit([view]);
    expect(view.text).toContain('見出しの残りは1回の応答に収まらないため省いた');
    expect(idsIn(view.text).length).toBeGreaterThan(0);
  });

  it('Claude Codeのrunは、これまでどおり全件を1回で返す', () => {
    const view = formatTaskRunState(runOf(longTasks(150), { engine: 'claude' }), none, [], FULL);
    expect(idsIn(view.text)).toHaveLength(150);
    expect(view.text).not.toContain('続きのタスク');
  });

  it('Claude Codeのrunで50,000文字を超えたときの表示と記録は変えない', () => {
    const run = runOf(longTasks(400), { engine: 'claude' });
    const first = formatTaskRunState(run, none, [], FULL);
    const omittedCount = 400 - idsIn(first.text).length;
    expect(omittedCount).toBeGreaterThan(0);
    expect(first.text).toContain(
      `本文の上限（50000文字）で省いたタスク: ${String(omittedCount)}件`,
    );
    expect(first.text).toContain('表示: 全タスク（full: true。');
    const allShown = new Map(run.taskOrder.map((id) => [id, '見せた行']));
    const again = formatTaskRunState(run, none, [], FULL, allShown);
    expect(again.shown.get('T400')).toBe('見せた行');
  });

  it('Claude Codeのrunでは、計画から外れたタスクを知らせる順も変えない', () => {
    const run = runOf(longTasks(3), { engine: 'claude' });
    const seen = formatTaskRunState(run, none, [], FULL).shown;
    const [t1, ...rest] = longTasks(3);
    if (t1 === undefined) throw new Error('タスクが無い');
    const changed = runOf([{ ...t1, title: '変えた題' }, ...rest], { engine: 'claude' });
    const { shown } = formatTaskRunState(changed, none, [], DIFF, seen);
    const shorter = { ...changed, taskOrder: ['T3'] };
    expect(formatTaskRunState(shorter, none, [], DIFF, shown).text).toContain(
      '計画から外れたタスク: T1, T2',
    );
  });
});
