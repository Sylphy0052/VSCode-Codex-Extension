import { describe, expect, it, vi } from 'vitest';
import type { AnswererQuestion, AnswererVerdict } from '../../src/reflex/answererJudge';
import type {
  RoadmapAskArgs,
  RoadmapQuestionVerdict,
} from '../../src/orchestrator/roadmapQuestionMcp';
import {
  GATE_OPTION_ASK_USER,
  GATE_OPTION_PROCEED,
  GATE_OPTION_RETRY,
  GATE_OPTION_SEND_BACK,
  findStageGate,
  resolveStageGate,
  reviewGateDetail,
  type GateJudgeQuestion,
} from '../../src/orchestrator/taskRunGates';
import { TaskRunMergeKeys } from '../../src/orchestrator/taskRunMergeKey';
import { addStageQuestion, findStageQuestion } from '../../src/orchestrator/taskRunQuestions';
import type {
  StageQuestion,
  StageReviewResult,
  TaskRun,
  TaskRunEngine,
} from '../../src/orchestrator/taskRunState';
import { TaskStageRunner, type TaskStageRunnerDeps } from '../../src/orchestrator/taskStageRunner';
import {
  FIXTURE_NOW,
  haltedTask,
  makeRun,
  resolvedRetryGate,
  reviewResult,
  reviewedTask,
  withOpenGate,
} from '../helpers/taskRunFixture';

/**
 * Issue #1717: 工程の関門（`judgeGate`）と質問（`routeQuestion`）の振り分け。どちらも
 * `TaskStageRunner`のprivateメソッドのため、判定の口（`judgeGate`・`judgeQuestion`・
 * `judgeAnswerer`）をモックにして直接呼ぶ。`reflexEnabled`は工程セッションのタブの値で、
 * 判定の口へそのまま渡る（Issue #1727）。
 */

type GateJudge = (
  engine: TaskRunEngine,
  question: GateJudgeQuestion,
  reflexEnabled: boolean | undefined,
) => Promise<RoadmapQuestionVerdict>;
type QuestionJudge = (
  engine: TaskRunEngine,
  question: StageQuestion,
  reflexEnabled: boolean | undefined,
) => Promise<RoadmapQuestionVerdict>;
type AnswererJudge = (
  runId: string,
  engine: TaskRunEngine,
  question: AnswererQuestion,
  reflexEnabled: boolean | undefined,
) => Promise<AnswererVerdict>;

interface Judges {
  judgeGate?: GateJudge;
  judgeQuestion?: QuestionJudge;
  judgeAnswerer?: AnswererJudge;
  runNotes?: { recordRemaining: ReturnType<typeof vi.fn> };
  onWarning?: ReturnType<typeof vi.fn>;
}

/** privateメソッドを呼ぶための型。 */
interface RunnerInternals {
  judgeGate(
    runId: string,
    taskId: string,
    gateId: string,
    reflexEnabled: boolean | undefined,
  ): Promise<void>;
  routeQuestion(entry: unknown, question: StageQuestion, args: RoadmapAskArgs): Promise<void>;
  deliverAnswer(entry: unknown, question: StageQuestion): Promise<void>;
}

function setup(initial: TaskRun, judges: Judges) {
  let current: TaskRun | undefined = initial;
  const store = {
    find: (runId: string) => (current?.runId === runId ? current : undefined),
    update: async (_runId: string, fn: (run: TaskRun | undefined) => TaskRun) => {
      current = fn(current);
      return current;
    },
  };
  const deps = {
    store,
    now: () => FIXTURE_NOW,
    mergeKeys: new TaskRunMergeKeys(),
    ...judges,
  } as unknown as TaskStageRunnerDeps;
  const runner = new TaskStageRunner(deps);
  return {
    internals: runner as unknown as RunnerInternals,
    update: (fn: (run: TaskRun) => TaskRun) =>
      store.update('run-1', (r) => {
        if (r === undefined) {
          throw new Error('runが無い');
        }
        return fn(r);
      }),
    run: () => {
      if (current === undefined) {
        throw new Error('runが無い');
      }
      return current;
    },
  };
}

// ---------------------------------------------------------------------------
// 関門
// ---------------------------------------------------------------------------

function stageFailedRun(): TaskRun {
  return withOpenGate(makeRun([haltedTask('T1')]), 'T1', 'g1', 'stageFailed', 'テストが落ちた');
}

function reviewGateRun(passed: boolean): TaskRun {
  return withOpenGate(
    makeRun([reviewedTask('T1', reviewResult(passed, ['残った指摘']))]),
    'T1',
    'g1',
    'reviewFindings',
  );
}

const answer = (label: string, summary = `${label} 0.90`): RoadmapQuestionVerdict => ({
  kind: 'answer',
  answer: label,
  summary,
});

describe('TaskStageRunner.judgeGate', () => {
  it('判定の口が無ければユーザーの判断待ちにする', async () => {
    const t = setup(stageFailedRun(), {});
    await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
    expect(findStageGate(t.run(), 'T1', 'g1')).toMatchObject({
      status: 'awaitingUser',
      reflexSummary: undefined,
    });
  });

  it('やり直しの判定なら、Reflexの決着として工程を未着手へ戻す', async () => {
    const judgeGate = vi.fn<GateJudge>(async () => answer(GATE_OPTION_RETRY));
    const judgeAnswerer = vi.fn<AnswererJudge>();
    const t = setup(stageFailedRun(), { judgeGate, judgeAnswerer });
    await t.internals.judgeGate('run-1', 'T1', 'g1', true);
    expect(judgeGate).toHaveBeenCalledWith(
      'claude',
      expect.objectContaining({ options: [GATE_OPTION_RETRY, GATE_OPTION_ASK_USER] }),
      true,
    );
    expect(findStageGate(t.run(), 'T1', 'g1')).toMatchObject({
      status: 'resolved',
      reflexSummary: `${GATE_OPTION_RETRY} 0.90`,
      resolution: { choice: 'retry', by: 'reflex' },
    });
    expect(t.run().tasks['T1']?.stages.implement.status).toBe('notStarted');
    expect(judgeAnswerer).not.toHaveBeenCalled();
  });

  it('レビューが通過した関門で「進める」の判定なら決着させる', async () => {
    const judgeGate = vi.fn<GateJudge>(async () => answer(GATE_OPTION_PROCEED));
    const t = setup(reviewGateRun(true), { judgeGate });
    await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
    expect(findStageGate(t.run(), 'T1', 'g1')).toMatchObject({
      status: 'resolved',
      resolution: { choice: 'proceed', by: 'reflex' },
    });
  });

  it('差し戻しの判定なら実装とレビューを未着手へ戻す', async () => {
    const judgeGate = vi.fn<GateJudge>(async () => answer(GATE_OPTION_SEND_BACK));
    const t = setup(reviewGateRun(false), { judgeGate });
    await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
    expect(findStageGate(t.run(), 'T1', 'g1')?.resolution).toMatchObject({
      choice: 'sendBack',
      by: 'reflex',
    });
    expect(t.run().tasks['T1']?.stages.implement.status).toBe('notStarted');
    expect(t.run().tasks['T1']?.stages.review.status).toBe('notStarted');
  });

  describe('不具合の指摘が無い不合格の残件（Issue #2885）', () => {
    const review = (findings: string[], evidence = '実機が要る', count = 1): StageReviewResult => ({
      ...reviewResult(false, findings),
      summary: `実機が無い\n対象: 基準1\n  S1 再接続 | 種別: 本来の場面 | 状態: 未確認 | 根拠: ${evidence}`,
      ledger: {
        kind: 'parsed',
        digest: {
          genuineSceneCount: count,
          unsettledSceneCount: count,
          unsettledScenes: [{ id: 'S1', text: '再接続', evidence }],
          openFindingCount: 0,
          filled: false,
        },
      },
    });
    const openRun = (result: StageReviewResult) =>
      withOpenGate(
        makeRun([reviewedTask('T1', result)]),
        'T1',
        'g1',
        'reviewFindings',
        reviewGateDetail(result),
      );
    const judged = async (label: string, result = review([])) => {
      const runNotes = { recordRemaining: vi.fn(async () => ({ ok: true as const })) };
      const judgeGate = vi.fn<GateJudge>(async () => answer(label));
      const t = setup(openRun(result), { judgeGate, runNotes });
      await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
      return { t, runNotes };
    };
    const textsOf = (runNotes: { recordRemaining: ReturnType<typeof vi.fn> }) =>
      (runNotes.recordRemaining.mock.calls[0]?.[1] as { text: string }[]).map((r) => r.text);

    it('「進める」で決着したら、確認できていない場面と理由を残件へ積む', async () => {
      const { t, runNotes } = await judged(GATE_OPTION_PROCEED);
      expect(findStageGate(t.run(), 'T1', 'g1')?.resolution?.choice).toBe('proceed');
      expect(runNotes.recordRemaining).toHaveBeenCalledTimes(1);
      const call = runNotes.recordRemaining.mock.calls[0] as unknown as [
        string,
        { text: string }[],
      ];
      expect(call[1].map((r) => r.text)).toEqual([
        '未確認のまま進んだ場面: S1 再接続（根拠: 実機が要る）',
        '不合格のまま進んだレビューの理由: 実機が無い',
      ]);
      expect(call[1][0]).toMatchObject({ runId: 'run-1', source: 'reviewFinding', taskId: 'T1' });
    });

    it('差し戻したときは積まない', async () => {
      const { t, runNotes } = await judged(GATE_OPTION_SEND_BACK);
      expect(findStageGate(t.run(), 'T1', 'g1')?.status).toBe('resolved');
      expect(runNotes.recordRemaining).not.toHaveBeenCalled();
    });

    it('不具合の指摘が残る不合格で進んだときも場面を積み、内容の無い場面は件数で残す', async () => {
      const { runNotes } = await judged(GATE_OPTION_PROCEED, review(['指摘'], '実機が要る', 3));
      expect(textsOf(runNotes)).toEqual([
        '未確認のまま進んだ場面: S1 再接続（根拠: 実機が要る）',
        '未確認のまま進んだ場面: ほか2件',
        '不合格のまま進んだレビューの理由: 実機が無い',
      ]);
    });

    const withSummary = (summary: string): StageReviewResult => ({ ...review([]), summary });
    const long = 'あ'.repeat(900);
    it.each([
      ['根拠に取り返しのつかない操作の語がある', review([], 'テーブルを削除する移行を試せない')],
      ['理由に語がある', withSummary('テーブルを削除する\n対象: 1\nS1 x')],
      ['場面の文の、詳細では切れる所に語がある', withSummary(`対象: 1\nS1 ${long}テーブルを削除`)],
      ['箇条書きの場面の文に語がある', withSummary(`対象: 1\n- S1 ${long}テーブルを削除`)],
      [
        '折り返した根拠に語がある',
        withSummary('対象: 1\nS1 x | 根拠: 次の行\n  テーブルを削除する'),
      ],
      ['伏せ字にすると消える語がある', withSummary('pwd="テーブルを削除する"\n対象: 1\nS1 x')],
      ['内容が渡っていない場面がある', review([], '実機が要る', 2)],
    ])('%sなら、「進める」の判定でも決着させず人へ回す', async (_label, result) => {
      const { t, runNotes } = await judged(GATE_OPTION_PROCEED, result);
      const gate = findStageGate(t.run(), 'T1', 'g1');
      expect(gate?.status).toBe('awaitingUser');
      expect(gate?.reflexSummary).toContain('自動では進めない');
      expect(runNotes.recordRemaining).not.toHaveBeenCalled();
    });

    it.each([
      [
        '決着済みの場面',
        '理由\n対象: 1\nS1 x\nS2 テーブルを削除 | 種別: 本来の場面 | 状態: 実測済み',
      ],
      ['要約の、判定に渡さない所', `${long}テーブルを削除\n対象: 1\nS1 x`],
    ])('%sにだけ取り返しのつかない操作の語があるなら、自動で進む', async (_label, summary) => {
      const { t } = await judged(GATE_OPTION_PROCEED, withSummary(summary));
      expect(findStageGate(t.run(), 'T1', 'g1')?.resolution?.by).toBe('reflex');
    });

    it('自動では進めない未確認は、回答者判定がOrchestratorに任せれば、Orchestratorの判断待ちにする', async () => {
      const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
        kind: 'orchestrator',
        summary: '決めてよい',
      }));
      const t = setup(openRun(review([], '実機が要る', 2)), {
        judgeGate: vi.fn<GateJudge>(async () => answer(GATE_OPTION_PROCEED)),
        judgeAnswerer,
      });
      await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
      expect(findStageGate(t.run(), 'T1', 'g1')?.status).toBe('awaitingOrchestrator');
      expect(judgeAnswerer.mock.calls[0]?.[2].evidence).toContain('自動では進めない');
    });

    it('自動では進めない未確認があっても、差し戻しの判定は決着させる', async () => {
      const { t } = await judged(GATE_OPTION_SEND_BACK, review([], 'テーブルを削除する'));
      expect(findStageGate(t.run(), 'T1', 'g1')?.resolution?.choice).toBe('sendBack');
    });

    it('判定の間に人が先に「進める」で決着させたら、判定の側では積まない', async () => {
      const runNotes = { recordRemaining: vi.fn(async () => ({ ok: true as const })) };
      const t = setup(openRun(review([])), {
        judgeGate: vi.fn<GateJudge>(async () => {
          await t.update((r) =>
            resolveStageGate(r, 'T1', 'g1', { choice: 'proceed', by: 'user' }, FIXTURE_NOW),
          );
          return answer(GATE_OPTION_PROCEED);
        }),
        runNotes,
      });
      await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
      expect(findStageGate(t.run(), 'T1', 'g1')?.resolution?.by).toBe('user');
      expect(runNotes.recordRemaining).not.toHaveBeenCalled();
    });

    it.each([
      ['例外になっても', () => Promise.reject(new Error('lock'))],
      ['書き込めなくても', () => Promise.resolve({ ok: false, message: '書けない' })],
    ])('残件の記録が%s、決着はそのままで警告だけを出す', async (_label, record) => {
      const onWarning = vi.fn();
      const t = setup(openRun(review([])), {
        judgeGate: vi.fn<GateJudge>(async () => answer(GATE_OPTION_PROCEED)),
        runNotes: { recordRemaining: vi.fn(record) },
        onWarning,
      });
      await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
      await vi.waitFor(() => expect(onWarning).toHaveBeenCalledTimes(1));
      expect(findStageGate(t.run(), 'T1', 'g1')?.status).toBe('resolved');
    });
  });

  it('レビューが通過しなかった関門でも「進める」の判定なら決着させる（Issue #1771）', async () => {
    const judgeGate = vi.fn<GateJudge>(async () => answer(GATE_OPTION_PROCEED));
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
      kind: 'orchestrator',
      summary: '決めてよい',
    }));
    const t = setup(reviewGateRun(false), { judgeGate, judgeAnswerer });
    await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
    expect(judgeGate.mock.calls[0]?.[1].options).toContain(GATE_OPTION_PROCEED);
    expect(findStageGate(t.run(), 'T1', 'g1')).toMatchObject({
      status: 'resolved',
      resolution: { choice: 'proceed', by: 'reflex' },
    });
    expect(judgeAnswerer).not.toHaveBeenCalled();
  });

  it.each([
    [
      '人へ回す判定',
      async (): Promise<RoadmapQuestionVerdict> => ({ kind: 'human', summary: '確信度不足' }),
    ],
    ['「ユーザーに判断を上げる」の判定', async () => answer(GATE_OPTION_ASK_USER)],
    [
      '判定の失敗',
      async (): Promise<RoadmapQuestionVerdict> => {
        throw new Error('timeout');
      },
    ],
  ])(
    'レビューが通過しなかった関門は、%sなら回答者判定にかけ、オーケストレーターが決めてよければその判断待ちにする（Issue #1763・#1771）',
    async (_label, verdict) => {
      const judgeGate = vi.fn<GateJudge>(verdict);
      const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
        kind: 'orchestrator',
        summary: '決めてよい',
      }));
      const t = setup(reviewGateRun(false), { judgeGate, judgeAnswerer });
      await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
      expect(judgeAnswerer).toHaveBeenCalledTimes(1);
      expect(judgeAnswerer.mock.calls[0]?.[2].evidence).toContain(
        'オーケストレーターは実装への差し戻しのほか、残った点を承知で進めることも選べる',
      );
      expect(findStageGate(t.run(), 'T1', 'g1')?.status).toBe('awaitingOrchestrator');
    },
  );

  it('関門の種類に合わない選択肢の判定は決着させず、回答者判定にかける', async () => {
    const judgeGate = vi.fn<GateJudge>(async () => answer(GATE_OPTION_SEND_BACK));
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({ kind: 'user', summary: undefined }));
    const t = setup(stageFailedRun(), { judgeGate, judgeAnswerer });
    await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
    expect(judgeAnswerer).toHaveBeenCalledTimes(1);
    expect(findStageGate(t.run(), 'T1', 'g1')).toMatchObject({
      status: 'awaitingUser',
      reflexSummary: `${GATE_OPTION_SEND_BACK} 0.90`,
    });
  });

  it('「ユーザーに判断を上げる」で回答者判定がオーケストレーターならその判断待ちにする', async () => {
    const judgeGate = vi.fn<GateJudge>(async () => answer(GATE_OPTION_ASK_USER, '上げる 0.70'));
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
      kind: 'orchestrator',
      summary: '決めてよい 0.90',
    }));
    const t = setup(stageFailedRun(), { judgeGate, judgeAnswerer });
    await t.internals.judgeGate('run-1', 'T1', 'g1', false);
    expect(judgeAnswerer).toHaveBeenCalledWith(
      'run-1',
      'claude',
      expect.objectContaining({
        source: 'stageSession',
        options: [GATE_OPTION_RETRY, GATE_OPTION_ASK_USER],
        evidence: '止まった理由: テストが落ちた\nReflexの選択肢判定: 上げる 0.70',
      }),
      false,
    );
    expect(findStageGate(t.run(), 'T1', 'g1')).toMatchObject({
      status: 'awaitingOrchestrator',
      reflexSummary: '上げる 0.70\n回答者判定: 決めてよい 0.90',
    });
  });

  describe('同じ原因の2回目の失敗', () => {
    function repeatedRun(priorDetail: string): TaskRun {
      const prior = { ...resolvedRetryGate('old1', 'implement', 'reflex'), detail: priorDetail };
      return withOpenGate(
        makeRun([haltedTask('T1', { gates: [prior] })]),
        'T1',
        'g1',
        'stageFailed',
        'テストが落ちた',
      );
    }

    it('Reflexにやり直しを選ばせず、回答者判定へ回してオーケストレーターの判断待ちにする', async () => {
      const judgeGate = vi.fn<GateJudge>(async () => answer(GATE_OPTION_RETRY));
      const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
        kind: 'orchestrator',
        summary: '決めてよい',
      }));
      const t = setup(repeatedRun('テストが落ちた'), { judgeGate, judgeAnswerer });
      await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
      expect(judgeGate).not.toHaveBeenCalled();
      expect(judgeAnswerer).toHaveBeenCalledTimes(1);
      expect(findStageGate(t.run(), 'T1', 'g1')).toMatchObject({ status: 'awaitingOrchestrator' });
    });

    it('前回と原因が違えば従来どおりReflexがやり直しを選べる', async () => {
      const judgeGate = vi.fn<GateJudge>(async () => answer(GATE_OPTION_RETRY));
      const t = setup(repeatedRun('別の原因'), { judgeGate });
      await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
      expect(judgeGate).toHaveBeenCalledTimes(1);
      expect(findStageGate(t.run(), 'T1', 'g1')).toMatchObject({
        status: 'resolved',
        resolution: { choice: 'retry', by: 'reflex' },
      });
    });
  });

  it('回答者判定がユーザーなら、判定の要約を足してユーザーの判断待ちにする', async () => {
    const judgeGate = vi.fn<GateJudge>(async () => ({ kind: 'human', summary: '確信度不足' }));
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
      kind: 'user',
      summary: 'ユーザー 0.80',
    }));
    const t = setup(stageFailedRun(), { judgeGate, judgeAnswerer });
    await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
    expect(findStageGate(t.run(), 'T1', 'g1')).toMatchObject({
      status: 'awaitingUser',
      reflexSummary: '確信度不足\n回答者判定: ユーザー 0.80',
    });
  });

  it('判定が例外を投げたら失敗を要約に残し、回答者判定にかける', async () => {
    const judgeGate = vi.fn<GateJudge>(async () => {
      throw new Error('timeout');
    });
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({ kind: 'user', summary: undefined }));
    const t = setup(stageFailedRun(), { judgeGate, judgeAnswerer });
    await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
    expect(judgeAnswerer).toHaveBeenCalledTimes(1);
    expect(findStageGate(t.run(), 'T1', 'g1')).toMatchObject({
      status: 'awaitingUser',
      reflexSummary: 'Reflexの判定に失敗: timeout',
    });
  });

  it('回答者判定が例外を投げたらユーザーの判断待ちにする', async () => {
    const judgeGate = vi.fn<GateJudge>(async () => ({ kind: 'human', summary: undefined }));
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => {
      throw new Error('boom');
    });
    const t = setup(stageFailedRun(), { judgeGate, judgeAnswerer });
    await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
    expect(findStageGate(t.run(), 'T1', 'g1')).toMatchObject({
      status: 'awaitingUser',
      reflexSummary: '回答者判定: 回答者判定に失敗: boom',
    });
  });

  it('判定中でない関門は判定しない', async () => {
    const judgeGate = vi.fn<GateJudge>(async () => answer(GATE_OPTION_RETRY));
    const t = setup(stageFailedRun(), { judgeGate });
    await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
    await t.internals.judgeGate('run-1', 'T1', 'g1', undefined);
    await t.internals.judgeGate('run-1', 'T1', 'missing', undefined);
    await t.internals.judgeGate('run-x', 'T1', 'g1', undefined);
    expect(judgeGate).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// 質問
// ---------------------------------------------------------------------------

const ASK: RoadmapAskArgs = {
  question: 'どちらの案で進めるか',
  reason: '仕様が2通りに読める',
  options: ['案A', '案B'],
  recommended: '案A',
  blocking: true,
  evidence: '設計メモ',
  escalation: [],
};

function questionRun(
  args: RoadmapAskArgs,
  reflexEnabled: boolean | undefined,
): { run: TaskRun; question: StageQuestion; entry: unknown } {
  const task = haltedTask('T1');
  const ref = {
    taskId: 'T1',
    executionId: task.executionId,
    stage: 'implement' as const,
    attemptId: 'a1',
  };
  const run = addStageQuestion(makeRun([task]), ref, 'q1', args, FIXTURE_NOW);
  const question = findStageQuestion(run, 'T1', 'q1');
  if (question === undefined) {
    throw new Error('質問を足せなかった');
  }
  return {
    run,
    question,
    entry: { runId: 'run-1', ref, session: { reflexEnabled: () => reflexEnabled } },
  };
}

/** `reflexEnabled`は工程セッションのタブの上書き（Issue #1727）。 */
function setupQuestion(
  args: RoadmapAskArgs,
  judges: Judges,
  tab: { reflexEnabled: boolean | undefined } = { reflexEnabled: true },
) {
  const { run, question, entry } = questionRun(args, tab.reflexEnabled);
  const t = setup(run, judges);
  const deliverAnswer = vi.spyOn(t.internals, 'deliverAnswer').mockResolvedValue(undefined);
  return {
    ...t,
    deliverAnswer,
    route: () => t.internals.routeQuestion(entry, question, args),
    question: () => findStageQuestion(t.run(), 'T1', 'q1'),
  };
}

describe('TaskStageRunner.routeQuestion', () => {
  it('判定の答えで回答し、工程セッションへ届ける。推奨はReflexへ渡さない（Issue #1712）', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>(async () => answer('案B'));
    const judgeAnswerer = vi.fn<AnswererJudge>();
    const t = setupQuestion(ASK, { judgeQuestion, judgeAnswerer });
    await t.route();
    expect(judgeQuestion).toHaveBeenCalledWith(
      'claude',
      expect.objectContaining({ recommended: undefined }),
      true,
      // 目的も台帳も無いrunでは照らす材料を渡さない（Issue #2237）
      undefined,
    );
    expect(t.question()).toMatchObject({
      status: 'answeredByReflex',
      answer: '案B',
      reflexSummary: '案B 0.90',
    });
    expect(t.deliverAnswer).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ answer: '案B' }),
    );
    expect(judgeAnswerer).not.toHaveBeenCalled();
  });

  it('secrets・破壊的操作のescalationの付いた質問はReflexにも回答者判定にもかけずにユーザーへ回す', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>();
    const judgeAnswerer = vi.fn<AnswererJudge>();
    const t = setupQuestion({ ...ASK, escalation: ['secrets'] }, { judgeQuestion, judgeAnswerer });
    await t.route();
    expect(judgeQuestion).not.toHaveBeenCalled();
    expect(judgeAnswerer).not.toHaveBeenCalled();
    expect(t.question()).toMatchObject({
      status: 'awaitingUser',
      reflexSummary: 'ユーザーが決めるescalationが付いているためReflexを通さなかった（secrets）',
    });
  });

  it('それ以外のescalationの付いた質問はReflexにかけず、回答者判定にかける', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>();
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
      kind: 'orchestrator',
      summary: '決めてよい',
    }));
    const t = setupQuestion(
      { ...ASK, escalation: ['specConflict'] },
      { judgeQuestion, judgeAnswerer },
    );
    await t.route();
    expect(judgeQuestion).not.toHaveBeenCalled();
    expect(judgeAnswerer).toHaveBeenCalledTimes(1);
    expect(t.question()).toMatchObject({ status: 'awaitingOrchestrator' });
  });

  it('secrets・破壊的操作の危険語を含む質問はescalationが無くてもユーザーへ回し、理由を残す（Issue #1712・#1771）', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>();
    const judgeAnswerer = vi.fn<AnswererJudge>();
    const t = setupQuestion(
      { ...ASK, options: ['案A', 'mainへforce pushする'] },
      { judgeQuestion, judgeAnswerer },
    );
    await t.route();
    expect(judgeQuestion).not.toHaveBeenCalled();
    expect(judgeAnswerer).not.toHaveBeenCalled();
    expect(t.question()).toMatchObject({
      status: 'awaitingUser',
      reflexSummary:
        'secretsか破壊的操作に関わる語を含むためReflexを通さなかった（リモートへの強制push）',
    });
  });

  it('選択肢の無い質問はReflexにかけず、回答者判定がオーケストレーターならその判断待ちにする', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>();
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
      kind: 'orchestrator',
      summary: '決めてよい',
    }));
    const t = setupQuestion(
      { ...ASK, options: [], recommended: undefined },
      { judgeQuestion, judgeAnswerer },
    );
    await t.route();
    expect(judgeQuestion).not.toHaveBeenCalled();
    expect(judgeAnswerer).toHaveBeenCalledWith(
      'run-1',
      'claude',
      expect.objectContaining({ source: 'stageSession', evidence: '設計メモ' }),
      true,
    );
    expect(t.question()).toMatchObject({
      status: 'awaitingOrchestrator',
      reflexSummary: '回答者判定: 決めてよい',
    });
  });

  it('判定の口が無ければ回答者判定にかける', async () => {
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({ kind: 'user', summary: undefined }));
    const t = setupQuestion(ASK, { judgeAnswerer });
    await t.route();
    expect(judgeAnswerer).toHaveBeenCalledTimes(1);
    expect(t.question()).toMatchObject({ status: 'awaitingUser', reflexSummary: undefined });
  });

  it('人へ回す判定なら、要約を材料に足して回答者判定にかける', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>(async () => ({
      kind: 'human',
      summary: '質問1: 案A 0.60',
    }));
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
      kind: 'user',
      summary: 'ユーザー 0.85',
    }));
    const t = setupQuestion(ASK, { judgeQuestion, judgeAnswerer });
    await t.route();
    expect(judgeAnswerer.mock.calls[0]?.[2].evidence).toBe(
      '設計メモ\nReflexの選択肢判定: 質問1: 案A 0.60',
    );
    expect(t.question()).toMatchObject({
      status: 'awaitingUser',
      reflexSummary: '質問1: 案A 0.60\n回答者判定: ユーザー 0.85',
    });
    expect(t.deliverAnswer).not.toHaveBeenCalled();
  });

  it('判定が例外を投げたら失敗を要約に残し、回答者判定にかける', async () => {
    const judgeQuestion = vi.fn<QuestionJudge>(async () => {
      throw new Error('timeout');
    });
    const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({ kind: 'user', summary: undefined }));
    const t = setupQuestion(ASK, { judgeQuestion, judgeAnswerer });
    await t.route();
    expect(judgeAnswerer).toHaveBeenCalledTimes(1);
    expect(t.question()).toMatchObject({
      status: 'awaitingUser',
      reflexSummary: 'Reflexの判定に失敗: timeout',
    });
  });

  it.each([false, undefined])(
    'タブの上書き（%s）を判定の口と回答者判定へそのまま渡す（Issue #1727）',
    async (reflexEnabled) => {
      const judgeQuestion = vi.fn<QuestionJudge>(async () => ({
        kind: 'human',
        summary: undefined,
      }));
      const judgeAnswerer = vi.fn<AnswererJudge>(async () => ({
        kind: 'user',
        summary: undefined,
      }));
      const t = setupQuestion(ASK, { judgeQuestion, judgeAnswerer }, { reflexEnabled });
      await t.route();
      expect(judgeQuestion.mock.calls[0]?.[2]).toBe(reflexEnabled);
      expect(judgeAnswerer.mock.calls[0]?.[3]).toBe(reflexEnabled);
    },
  );

  it('既に答えの出た質問へ判定の答えが遅れて届いても上書きしない', async () => {
    const judgeQuestion = vi
      .fn<QuestionJudge>()
      .mockResolvedValueOnce(answer('案B'))
      .mockResolvedValueOnce(answer('案A'));
    const t = setupQuestion(ASK, { judgeQuestion });
    await t.route();
    await t.route();
    expect(judgeQuestion).toHaveBeenCalledTimes(2);
    expect(t.deliverAnswer).toHaveBeenCalledTimes(1);
    expect(t.question()).toMatchObject({ status: 'answeredByReflex', answer: '案B' });
  });
});
