import { describe, expect, it, vi } from 'vitest';
import type { RoadmapAskArgs } from '../../src/orchestrator/roadmapQuestionMcp';
import type { StageQuestionVerdict } from '../../src/orchestrator/stageQuestionJudge';
import type { StageReconsiderContext } from '../../src/orchestrator/stageQuestionReconsider';
import { TaskRunMergeKeys } from '../../src/orchestrator/taskRunMergeKey';
import { addStageQuestion, findStageQuestion } from '../../src/orchestrator/taskRunQuestions';
import type { StageQuestion, TaskRun, TaskRunEngine } from '../../src/orchestrator/taskRunState';
import { TaskStageRunner, type TaskStageRunnerDeps } from '../../src/orchestrator/taskStageRunner';
import type { AnswererQuestion, AnswererVerdict } from '../../src/reflex/answererJudge';
import { FIXTURE_NOW, haltedTask, makeRun } from '../helpers/taskRunFixture';

/**
 * Issue #2237: 工程の質問を目的・taskの範囲・却下した案で照らし、外れていれば答えずに考え直させる。
 * 判定の口をモックにして、`routeQuestion`（private）を直接呼ぶ。
 */

type QuestionJudge = (
  engine: TaskRunEngine,
  question: StageQuestion,
  reflexEnabled: boolean | undefined,
  reconsider?: StageReconsiderContext,
) => Promise<StageQuestionVerdict>;
type AnswererJudge = (
  runId: string,
  engine: TaskRunEngine,
  question: AnswererQuestion,
  reflexEnabled: boolean | undefined,
) => Promise<AnswererVerdict>;

interface RunnerInternals {
  routeQuestion(entry: unknown, question: StageQuestion, args: RoadmapAskArgs): Promise<void>;
  deliverAnswer(entry: unknown, question: StageQuestion): Promise<void>;
}

const ASK: RoadmapAskArgs = {
  question: 'サーバーを増設するか、画像を圧縮するか',
  reason: '速くする方法が2通りある',
  options: ['サーバーを増設する', '画像を圧縮する'],
  recommended: undefined,
  blocking: true,
  evidence: undefined,
  escalation: [],
};

const GOAL = {
  objective: 'ログイン画面の表示を速くする',
  completionCriteria: '初回表示が1秒以内',
  source: 'start' as const,
};

const RECONSIDER: StageQuestionVerdict = {
  kind: 'reconsider',
  perspectives: ['goal'],
  summary: '再考させる 0.85',
};

function setup(
  options: { goal?: boolean },
  judges: { judgeQuestion?: QuestionJudge; judgeAnswerer?: AnswererJudge },
) {
  const task = haltedTask('T1');
  const ref = {
    taskId: 'T1',
    executionId: task.executionId,
    stage: 'implement' as const,
    attemptId: 'a1',
  };
  let current: TaskRun | undefined = {
    ...makeRun([task]),
    ...(options.goal === false ? {} : { goal: GOAL }),
  };
  const store = {
    find: (runId: string) => (current?.runId === runId ? current : undefined),
    update: async (_runId: string, fn: (run: TaskRun | undefined) => TaskRun) => {
      current = fn(current);
      return current;
    },
  };
  const logInfo = vi.fn<(message: string) => void>();
  const runner = new TaskStageRunner({
    store,
    now: () => FIXTURE_NOW,
    mergeKeys: new TaskRunMergeKeys(),
    logInfo,
    ...judges,
  } as unknown as TaskStageRunnerDeps);
  const internals = runner as unknown as RunnerInternals;
  const deliverAnswer = vi.spyOn(internals, 'deliverAnswer').mockResolvedValue(undefined);
  const entry = { runId: 'run-1', ref, session: { reflexEnabled: () => true } };
  let n = 0;
  /** 同じ実行回から質問を1件出し、振り分ける。 */
  const ask = async (args: RoadmapAskArgs): Promise<StageQuestion | undefined> => {
    n += 1;
    const questionId = `q${String(n)}`;
    current = addStageQuestion(current!, ref, questionId, args, FIXTURE_NOW);
    const question = findStageQuestion(current, 'T1', questionId)!;
    await internals.routeQuestion(entry, question, args);
    return findStageQuestion(current, 'T1', questionId);
  };
  return { ask, deliverAnswer, logInfo };
}

describe('TaskStageRunner.routeQuestion の再考（Issue #2237）', () => {
  it('選択肢のある質問: Reflexが「再考させる」なら、外れた観点と目的を回答文にして既存の経路で返し、ログに残す', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>(async () => RECONSIDER);
    const judgeAnswerer = vi.fn<AnswererJudge>();
    const t = setup({}, { judgeQuestion, judgeAnswerer });
    const question = await t.ask(ASK);
    expect(judgeQuestion.mock.calls[0]?.[3]?.perspectives).toEqual(['goal', 'scope']);
    expect(judgeAnswerer).not.toHaveBeenCalled();
    expect(question).toMatchObject({ status: 'answeredByReflex', reconsidered: ['goal'] });
    expect(question?.answer).toContain('runの目的に合わない');
    expect(question?.answer).toContain('目的: ログイン画面の表示を速くする');
    expect(t.deliverAnswer).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ questionId: 'q1', reconsidered: ['goal'] }),
    );
    expect(t.logInfo).toHaveBeenCalledWith(expect.stringContaining('[質問の再考] 経路=reflex'));
    expect(t.logInfo).toHaveBeenCalledWith(expect.stringContaining('観点=目的'));
    expect(t.logInfo).toHaveBeenCalledWith(expect.stringContaining('再考させた件数=1'));
  });

  it('選択肢の無い質問: 回答者判定へ照らす材料を渡し、「再考させる」なら同じく返す', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>();
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
      kind: 'reconsider',
      perspectives: ['scope'],
      summary: '再考させる 0.90',
    }));
    const t = setup({}, { judgeQuestion, judgeAnswerer });
    const question = await t.ask({ ...ASK, options: [] });
    expect(judgeQuestion).not.toHaveBeenCalled();
    expect(judgeAnswerer.mock.calls[0]?.[2].reconsider?.perspectives).toEqual(['goal', 'scope']);
    expect(question).toMatchObject({ status: 'answeredByReflex', reconsidered: ['scope'] });
    expect(question?.answer).toContain('taskの範囲を越えている');
    expect(t.deliverAnswer).toHaveBeenCalledTimes(1);
    expect(t.logInfo).toHaveBeenCalledWith(expect.stringContaining('経路=answerer'));
  });

  it('同じ実行回の2回目の質問は照らさず、従来の判定になる', async () => {
    const judgeQuestion = vi
      .fn<QuestionJudge>()
      .mockResolvedValueOnce(RECONSIDER)
      .mockResolvedValueOnce({ kind: 'answer', answer: '画像を圧縮する', summary: '0.90' });
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
      kind: 'user',
      summary: undefined,
    }));
    const t = setup({}, { judgeQuestion, judgeAnswerer });
    await t.ask(ASK);
    const second = await t.ask(ASK);
    expect(judgeQuestion.mock.calls[1]?.[3]).toBeUndefined();
    expect(second).toMatchObject({ status: 'answeredByReflex', answer: '画像を圧縮する' });
    expect(second?.reconsidered).toBeUndefined();
    // 選択肢の無い質問も同じ実行回なら照らさない
    await t.ask({ ...ASK, options: [] });
    expect(judgeAnswerer.mock.calls[0]?.[2].reconsider).toBeUndefined();
  });

  it('Reflexで照らした質問は、人へ回すときの回答者判定で照らし直さない', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>(async () => ({ kind: 'human', summary: '0.40' }));
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
      kind: 'user',
      summary: undefined,
    }));
    const t = setup({}, { judgeQuestion, judgeAnswerer });
    const question = await t.ask(ASK);
    expect(judgeQuestion.mock.calls[0]?.[3]).toBeDefined();
    expect(judgeAnswerer.mock.calls[0]?.[2].reconsider).toBeUndefined();
    expect(question?.status).toBe('awaitingUser');
  });

  it('目的も台帳も無いrunでは照らさない', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>(async () => ({ kind: 'human', summary: '0.40' }));
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
      kind: 'user',
      summary: undefined,
    }));
    const t = setup({ goal: false }, { judgeQuestion, judgeAnswerer });
    await t.ask(ASK);
    expect(judgeQuestion.mock.calls[0]?.[3]).toBeUndefined();
    expect(judgeAnswerer.mock.calls[0]?.[2].reconsider).toBeUndefined();
  });

  it('同じ実行回で2件の質問が並行して判定されても、再考させるのは1件まで', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>(async () => RECONSIDER);
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
      kind: 'user',
      summary: undefined,
    }));
    const t = setup({}, { judgeQuestion, judgeAnswerer });
    const [first, second] = await Promise.all([t.ask(ASK), t.ask(ASK)]);
    const reconsidered = [first, second].filter((q) => q?.reconsidered !== undefined);
    expect(reconsidered).toHaveLength(1);
    expect(t.deliverAnswer).toHaveBeenCalledTimes(1);
    // 上限で再考させなかった質問は、判定中のまま残さず人の判断へ回す
    expect([first, second].map((q) => q?.status).sort()).toEqual([
      'answeredByReflex',
      'awaitingUser',
    ]);
  });

  it('Reflexが例外を投げたら人の判断へ回し、回答者判定には照らす材料を渡さない', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>(async () => {
      throw new Error('boom');
    });
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
      kind: 'user',
      summary: undefined,
    }));
    const t = setup({}, { judgeQuestion, judgeAnswerer });
    const question = await t.ask(ASK);
    expect(judgeQuestion.mock.calls[0]?.[3]).toBeDefined();
    expect(judgeAnswerer.mock.calls[0]?.[2].reconsider).toBeUndefined();
    expect(question?.status).toBe('awaitingUser');
    expect(question?.reconsidered).toBeUndefined();
    expect(t.deliverAnswer).not.toHaveBeenCalled();
  });

  it('blocking=falseの質問は照らさない', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>(async () => ({ kind: 'human', summary: '0.40' }));
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
      kind: 'user',
      summary: undefined,
    }));
    const t = setup({}, { judgeQuestion, judgeAnswerer });
    await t.ask({ ...ASK, blocking: false });
    expect(judgeQuestion.mock.calls[0]?.[3]).toBeUndefined();
    expect(judgeAnswerer.mock.calls[0]?.[2].reconsider).toBeUndefined();
  });

  it('secrets・破壊的操作の危険語を含む質問は従来どおり判定せず人へ回す', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>();
    const judgeAnswerer = vi.fn<AnswererJudge>();
    const t = setup({}, { judgeQuestion, judgeAnswerer });
    const question = await t.ask({ ...ASK, question: 'mainへforce pushしてよいか' });
    expect(judgeQuestion).not.toHaveBeenCalled();
    expect(judgeAnswerer).not.toHaveBeenCalled();
    expect(question?.status).toBe('awaitingUser');
  });
});
