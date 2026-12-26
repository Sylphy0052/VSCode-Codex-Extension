import { describe, expect, it } from 'vitest';
import {
  GATE_OPTION_ASK_USER,
  GATE_OPTION_PROCEED,
  GATE_OPTION_RETRY,
  GATE_OPTION_SEND_BACK,
  MAX_REVIEW_ROUNDS,
  buildGateQuestion,
  escalateJudgingGatesOnReload,
  findStageGate,
  gateChoiceFromAnswer,
  isRepeatedFailure,
  markGateAwaitingOrchestrator,
  orchestratorGateScope,
  reviewGateDetail,
} from '../../src/orchestrator/taskRunGates';
import { buildStagePrompt } from '../../src/orchestrator/taskStagePrompts';
import {
  getTask,
  type ReviewLedgerState,
  type StageGate,
  type StageReviewResult,
  type TaskRun,
} from '../../src/orchestrator/taskRunState';
import {
  FIXTURE_NOW,
  haltedTask,
  makeRun,
  resolvedRetryGate,
  reviewResult,
  reviewedTask,
  withOpenGate,
} from '../helpers/taskRunFixture';

/** Issue #1717: 関門の問い（`buildGateQuestion`）と、再読み込み時の関門の扱い。 */

function gateOf(run: TaskRun, taskId: string, gateId: string): StageGate {
  const gate = findStageGate(run, taskId, gateId);
  if (gate === undefined) {
    throw new Error(`関門が無い: ${gateId}`);
  }
  return gate;
}

/** Issue #2822: 通過しなかった理由を、指摘と未実測の場面に分けて書く。 */
describe('reviewGateDetail', () => {
  const ledgerOf = (
    unsettledSceneCount: number,
    openFindingCount: number,
    unsettledScenes: readonly { id: string; text: string; evidence?: string }[] = [],
  ): ReviewLedgerState => ({
    kind: 'parsed',
    digest: {
      genuineSceneCount: 8,
      unsettledSceneCount,
      unsettledScenes,
      openFindingCount,
      filled: false,
    },
  });
  const scene = { id: 'S3', text: 'Reloadの後\nに再開する' };

  it('指摘が無く未実測の場面だけが残れば、指摘が残っているとは書かず場面を並べる', () => {
    expect(reviewGateDetail({ ...reviewResult(false, []), ledger: ledgerOf(2, 0, [scene]) })).toBe(
      '直していない指摘は無いが、未実測の場面が2件残っている\n- レビューの説明: レビュー結果\n' +
        '- 未実測の場面: S3 Reloadの後 に再開する\n- 未実測の場面: ほか1件',
    );
  });

  it('指摘と未実測の場面の両方が残れば、両方を書く', () => {
    expect(
      reviewGateDetail({ ...reviewResult(false, ['表記の揺れ']), ledger: ledgerOf(1, 0, [scene]) }),
    ).toBe(
      '直していない指摘が1件、未実測の場面が1件残っている\n' +
        '- 未実測の場面: S3 Reloadの後 に再開する\n- 表記の揺れ',
    );
  });

  it('指摘だけが残れば、指摘が残っていることを書く', () => {
    expect(
      reviewGateDetail({ ...reviewResult(false, ['mediumの指摘']), ledger: ledgerOf(0, 1) }),
    ).toBe('high・mediumの指摘が残っている\n- mediumの指摘');
  });

  it('台帳にだけ未対応の指摘があれば、その件数を書く', () => {
    expect(reviewGateDetail({ ...reviewResult(false, []), ledger: ledgerOf(0, 2) })).toBe(
      '台帳に未対応の指摘が2件残っている（指摘の内容はレビューの要約にある）',
    );
    expect(reviewGateDetail({ ...reviewResult(false, []), ledger: ledgerOf(1, 2, [scene]) })).toBe(
      '台帳に未対応の指摘が2件、未実測の場面が1件残っている（指摘の内容はレビューの要約にある）\n' +
        '- 未実測の場面: S3 Reloadの後 に再開する',
    );
  });

  it.each<[string, ReviewLedgerState | undefined]>([
    ['台帳が無い', { kind: 'none' }],
    ['台帳を集計していない', undefined],
  ])('%sうえに指摘も無ければ、理由が報告されていないと書く', (_label, ledger) => {
    const review = reviewResult(false, []);
    expect(reviewGateDetail(ledger === undefined ? review : { ...review, ledger })).toBe(
      'レビューは通過していないが、残った指摘も未実測の場面も報告されていない',
    );
  });

  it('不具合の指摘が無ければ、要約の台帳より前の文と、場面の根拠を上限で切って載せる（Issue #2885）', () => {
    const review = {
      ...reviewResult(false, []),
      summary: `効果が\n基準に届かない${'あ'.repeat(400)}\n対象: 基準1\n場面:\n  S1 x`,
      ledger: ledgerOf(1, 0, [{ ...scene, evidence: '実機が\n無い' }]),
    };
    const lines = reviewGateDetail(review).split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/^- レビューの説明: 効果が 基準に届かないあ+…$/);
    expect(lines[1]).toHaveLength('- レビューの説明: '.length + 301);
    expect(lines[2]).toBe('- 未実測の場面: S3 Reloadの後 に再開する / 根拠: 実機が 無い');
  });

  it('不具合の指摘が残れば、レビューの説明と場面の根拠は載せない', () => {
    const ledger = ledgerOf(1, 0, [{ ...scene, evidence: '実機が無い' }]);
    const detail = reviewGateDetail({ ...reviewResult(false, ['指摘']), ledger });
    expect(detail).not.toContain('レビューの説明');
    expect(detail).not.toContain('根拠');
  });

  it('差し戻しの上限に達した後は、レビューの説明と場面の根拠を載せない（Issue #2885）', () => {
    const review = {
      ...reviewResult(false, []),
      summary: '実機が無い',
      ledger: ledgerOf(1, 0, [{ ...scene, evidence: '実機が無い' }]),
    };
    expect(reviewGateDetail(review)).toContain('実機が無い');
    expect(reviewGateDetail(review, true)).not.toContain('実機が無い');
  });

  it('場面と根拠が上限まで長くても、Reflexの審査で受け付ける2000文字に収まる', () => {
    const long = Array.from({ length: 5 }, (_, i) => ({
      id: `S${String(i)}`.padEnd(20, 'x'),
      text: 'い'.repeat(201),
      evidence: 'う'.repeat(151),
    }));
    const review = { ...reviewResult(false, []), summary: 'あ'.repeat(999) };
    expect(
      reviewGateDetail({ ...review, ledger: ledgerOf(9, 0, long) }).length,
    ).toBeLessThanOrEqual(2000);
  });

  it('長い指摘が多くても、未実測の場面を先に出す。場面の文と指摘の件数には上限がある', () => {
    const lines = reviewGateDetail({
      ...reviewResult(
        false,
        Array.from({ length: 21 }, () => 'あ'.repeat(400)),
      ),
      ledger: ledgerOf(1, 0, [{ id: 'S1', text: 'い'.repeat(150) }]),
    }).split('\n');
    expect(lines).toHaveLength(23);
    expect(lines[0]).toBe('直していない指摘が21件、未実測の場面が1件残っている');
    expect(lines[1]).toBe(`- 未実測の場面: S1 ${'い'.repeat(100)}…`);
    expect(lines[21]).toBe(`- ${'あ'.repeat(300)}…`);
    expect(lines[22]).toBe('（ほか1件）');
  });

  it.each([0, 1])(
    '通過して軽い指摘だけが残れば、未実測の場面が%i件でもこれまでと同じ文にする',
    (unsettled) => {
      const ledger = ledgerOf(unsettled, 1, unsettled > 0 ? [scene] : []);
      expect(reviewGateDetail({ ...reviewResult(true, ['lowの指摘']), ledger })).toBe(
        'high・mediumの指摘は残っていない\n- lowの指摘',
      );
    },
  );
});

describe('buildGateQuestion', () => {
  it('レビューが通過した関門は「進める」を選択肢に入れて推奨にする', () => {
    const task = reviewedTask('T1', reviewResult(true, ['lowの指摘']), { reviewRounds: 1 });
    const run = withOpenGate(makeRun([task]), 'T1', 'g1', 'reviewFindings', '残った指摘');
    const question = buildGateQuestion(task, gateOf(run, 'T1', 'g1'));
    expect(question).toEqual({
      question: 'T1のレビューの後に残った点がある。次にどうするか。',
      reason:
        'レビューを終えたが、直していない指摘か未実測の場面が残った。実装への差し戻しはこれまで1回（上限3回）。' +
        '差し戻すと同じPRへ追加の修正をしてからレビューし直す。',
      options: [GATE_OPTION_SEND_BACK, GATE_OPTION_PROCEED, GATE_OPTION_ASK_USER],
      recommended: GATE_OPTION_PROCEED,
      evidence: 'レビューの結果:\n残った指摘',
    });
  });

  it('レビューが通過しなかった関門は差し戻しを推奨にし、「進める」も選べる（Issue #1711・#1771）', () => {
    const task = reviewedTask('T1', reviewResult(false, ['mediumの指摘']));
    const run = withOpenGate(makeRun([task]), 'T1', 'g1', 'reviewFindings');
    const question = buildGateQuestion(task, gateOf(run, 'T1', 'g1'));
    expect(question.options).toEqual([
      GATE_OPTION_SEND_BACK,
      GATE_OPTION_PROCEED,
      GATE_OPTION_ASK_USER,
    ]);
    expect(question.recommended).toBe(GATE_OPTION_SEND_BACK);
    expect(question.reason).toContain('これまで0回');
  });

  describe('不具合の指摘が無い不合格（Issue #2885）', () => {
    const digest = {
      genuineSceneCount: 1,
      unsettledSceneCount: 1,
      unsettledScenes: [{ id: 'S1', text: '場面' }],
      openFindingCount: 0,
      filled: false,
    };
    const ask = (review: Partial<StageReviewResult>, reviewRounds = 0) => {
      const result = { ...reviewResult(false, []), ledger: { kind: 'parsed', digest }, ...review };
      const task = reviewedTask('T1', result as StageReviewResult, { reviewRounds });
      const run = withOpenGate(makeRun([task]), 'T1', 'g1', 'reviewFindings');
      const gate = gateOf(run, 'T1', 'g1');
      return { q: buildGateQuestion(task, gate), scope: orchestratorGateScope(task, gate) };
    };

    it('推奨を付けず、選び方の基準と、ユーザーに上げる3つの場合を示す', () => {
      const { q, scope } = ask({});
      expect(q.recommended).toBeUndefined();
      expect(q.reason).not.toContain('直していない指摘か未実測の場面が残った');
      expect(q.options).toEqual([GATE_OPTION_SEND_BACK, GATE_OPTION_PROCEED, GATE_OPTION_ASK_USER]);
      for (const text of [q.reason, scope]) {
        expect(text).toContain('確認を工程の環境で実行できるなら差し戻す');
        expect(text).toContain('セキュリティ・データの消失・取り消せない操作に関わるとき');
      }
    });

    it.each<[string, Partial<StageReviewResult>]>([
      ['指摘が残る', { remainingFindings: ['不具合'] }],
      ['台帳を読めない', { ledger: { kind: 'none' } }],
      [
        '台帳に未対応の指摘が残る',
        { ledger: { kind: 'parsed', digest: { ...digest, openFindingCount: 1 } } },
      ],
    ])('%s不合格は、差し戻しを推奨のままにする', (_label, review) => {
      const { q } = ask(review);
      expect(q.recommended).toBe(GATE_OPTION_SEND_BACK);
      expect(q.reason).not.toContain('選び方');
    });

    it('差し戻しの上限に達した後は、差し戻しを選ばせず、ユーザーに上げるのを推奨にする', () => {
      const { q } = ask({}, MAX_REVIEW_ROUNDS);
      expect(q.recommended).toBe(GATE_OPTION_ASK_USER);
      expect(q.options).toEqual([GATE_OPTION_PROCEED, GATE_OPTION_ASK_USER]);
      expect(q.reason).not.toContain('選び方');
    });
  });

  it('工程の失敗の関門はやり直すかユーザーに上げるかを聞き、推奨を付けない', () => {
    const task = haltedTask('T1');
    const run = withOpenGate(makeRun([task]), 'T1', 'g1', 'stageFailed', 'テストが落ちた');
    const question = buildGateQuestion(task, gateOf(run, 'T1', 'g1'));
    expect(question).toEqual({
      question: 'T1の「実装とPR作成」が止まった。次にどうするか。',
      reason:
        '工程が失敗または要対応で止まった。自動のやり直しはこれまで0回（上限3回）。' +
        '一時的な失敗ならやり直し、同じ原因で繰り返しそうならユーザーに上げる。',
      options: [GATE_OPTION_RETRY, GATE_OPTION_ASK_USER],
      recommended: undefined,
      evidence: '止まった理由: テストが落ちた',
    });
  });

  it('自動のやり直しの回数はReflexとオーケストレーターの分だけ数える', () => {
    const task = haltedTask('T1', {
      gates: [
        resolvedRetryGate('old1', 'implement', 'reflex'),
        resolvedRetryGate('old2', 'implement', 'orchestrator'),
        resolvedRetryGate('old3', 'implement', 'user'),
        resolvedRetryGate('old4', 'review', 'reflex'),
      ],
    });
    const run = withOpenGate(makeRun([task]), 'T1', 'g1', 'stageFailed');
    const opened = getTask(run, 'T1');
    if (opened === undefined) {
      throw new Error('タスクが無い');
    }
    expect(buildGateQuestion(opened, gateOf(run, 'T1', 'g1')).reason).toContain('これまで2回');
  });

  it('同じ工程の過去の失敗内容をevidenceへ足す', () => {
    const task = haltedTask('T1', {
      gates: [{ ...resolvedRetryGate('old1', 'implement', 'reflex'), detail: '型エラーで落ちた' }],
    });
    const run = withOpenGate(makeRun([task]), 'T1', 'g1', 'stageFailed', 'テストが落ちた');
    const opened = getTask(run, 'T1');
    if (opened === undefined) {
      throw new Error('タスクが無い');
    }
    const { evidence } = buildGateQuestion(opened, gateOf(run, 'T1', 'g1'));
    expect(evidence).toContain('止まった理由: テストが落ちた');
    expect(evidence).toContain('この工程の過去の失敗:\n- 型エラーで落ちた');
  });
});

describe('buildStagePrompt の前回までの失敗', () => {
  const ref = { taskId: 'T1', executionId: 'e1', stage: 'implement', attemptId: 'a1' } as const;

  it('同じ工程の過去の失敗を載せ、失敗が無ければ節を出さない', () => {
    const failed = haltedTask('T1', {
      gates: [{ ...resolvedRetryGate('old1', 'implement', 'reflex'), detail: '型エラーで落ちた' }],
    });
    const withFailure = buildStagePrompt(
      { task: failed, ref, instruction: undefined, cwd: '/w' },
      'nonce',
    );
    expect(withFailure).toContain('前回までの失敗');
    expect(withFailure).toContain('型エラーで落ちた');
    const clean = buildStagePrompt(
      { task: haltedTask('T1'), ref, instruction: undefined, cwd: '/w' },
      'nonce',
    );
    expect(clean).not.toContain('前回までの失敗');
  });
});

describe('buildStagePrompt の差し戻し', () => {
  it('指摘が無く未実測の場面だけで差し戻されたら、その場面を実装の工程へ渡す（Issue #2822）', () => {
    const task = reviewedTask(
      'T1',
      {
        ...reviewResult(false, []),
        ledger: {
          kind: 'parsed',
          digest: {
            genuineSceneCount: 3,
            unsettledSceneCount: 2,
            unsettledScenes: [{ id: 'S2', text: '再読み込みの後に再開する' }],
            openFindingCount: 0,
            filled: false,
          },
        },
      },
      { pullRequest: { number: 7, url: 'https://example.com/pull/7' } },
    );
    const ref = {
      executionId: 'run-1',
      taskId: 'T1',
      stage: 'implement',
      attemptId: 'a1',
    } as const;
    const prompt = buildStagePrompt({ task, ref, instruction: undefined, cwd: '/w' }, 'nonce');
    expect(prompt).toContain('前回のレビューで未実測のまま残った場面:');
    expect(prompt).toContain('- S2 再読み込みの後に再開する\n- ほか1件');
    expect(prompt).not.toContain('前回のレビューで残った指摘:');
  });

  it.each([
    ['台帳より前の文だけを渡す', '速度が基準に届かない\n対象: 基準9\nS1 x', '速度が基準に届かない'],
    ['理由が無ければ、書かれていないと渡す', '対象: 基準9\nS1 x', '（書かれていない）'],
  ])('不具合の無い不合格の差し戻しは、理由として%s（Issue #2885）', (_label, summary, expected) => {
    const digest = {
      genuineSceneCount: 1,
      unsettledSceneCount: 0,
      unsettledScenes: [],
      openFindingCount: 0,
      filled: true,
    };
    const review: StageReviewResult = {
      ...reviewResult(false, []),
      summary,
      ledger: { kind: 'parsed', digest },
    };
    const ref = {
      executionId: 'run-1',
      taskId: 'T1',
      stage: 'implement',
      attemptId: 'a1',
    } as const;
    const task = reviewedTask('T1', review);
    const prompt = buildStagePrompt({ task, ref, instruction: undefined, cwd: '/w' }, 'nonce');
    const block = prompt.split('前回のレビューが通過しなかった理由')[1] ?? '';
    expect(block).toContain(expected);
    expect(prompt).not.toContain('基準9');
  });
});

describe('isRepeatedFailure', () => {
  it('直前の失敗と原因が同じなら真（数字・空白の違いは無視）、違えば偽', () => {
    const base = { ...resolvedRetryGate('old1', 'implement', 'reflex'), detail: 'timeout 30 s' };
    const task = haltedTask('T1', { gates: [base] });
    const same = withOpenGate(makeRun([task]), 'T1', 'g1', 'stageFailed', 'Timeout  45 s');
    const sameTask = getTask(same, 'T1');
    const other = withOpenGate(makeRun([task]), 'T1', 'g2', 'stageFailed', '別の原因');
    const otherTask = getTask(other, 'T1');
    if (sameTask === undefined || otherTask === undefined) {
      throw new Error('タスクが無い');
    }
    expect(isRepeatedFailure(sameTask, gateOf(same, 'T1', 'g1'))).toBe(true);
    expect(isRepeatedFailure(otherTask, gateOf(other, 'T1', 'g2'))).toBe(false);
  });
});

describe('gateChoiceFromAnswer', () => {
  it.each([
    ['reviewFindings', GATE_OPTION_SEND_BACK, 'sendBack'],
    ['reviewFindings', GATE_OPTION_PROCEED, 'proceed'],
    ['reviewFindings', GATE_OPTION_RETRY, undefined],
    ['reviewFindings', GATE_OPTION_ASK_USER, undefined],
    ['stageFailed', GATE_OPTION_RETRY, 'retry'],
    ['stageFailed', GATE_OPTION_SEND_BACK, undefined],
    ['stageFailed', GATE_OPTION_PROCEED, undefined],
    ['stageFailed', GATE_OPTION_ASK_USER, undefined],
    ['stageFailed', '未知の選択肢', undefined],
  ] as const)('%sで「%s」は%s', (kind, answer, expected) => {
    expect(gateChoiceFromAnswer(kind, answer)).toBe(expected);
  });
});

describe('escalateJudgingGatesOnReload', () => {
  it('判定中の関門をユーザーの判断待ちにする', () => {
    const run = withOpenGate(makeRun([haltedTask('T1')]), 'T1', 'g1', 'stageFailed');
    const next = escalateJudgingGatesOnReload(run, FIXTURE_NOW);
    expect(gateOf(next, 'T1', 'g1')).toMatchObject({
      status: 'awaitingUser',
      reflexSummary: '再読み込みでReflexの判定が途切れた',
    });
  });

  it('オーケストレーターの判断待ちの関門は、要約へ理由を足してユーザーの判断待ちにする', () => {
    const opened = withOpenGate(
      makeRun([reviewedTask('T1', reviewResult(true, ['lowの指摘']))]),
      'T1',
      'g1',
      'reviewFindings',
    );
    const run = markGateAwaitingOrchestrator(
      opened,
      'T1',
      'g1',
      '回答者判定: オーケストレーター',
      FIXTURE_NOW,
    );
    expect(gateOf(run, 'T1', 'g1').status).toBe('awaitingOrchestrator');
    const next = escalateJudgingGatesOnReload(run, FIXTURE_NOW);
    expect(gateOf(next, 'T1', 'g1')).toMatchObject({
      status: 'awaitingUser',
      reflexSummary:
        '回答者判定: オーケストレーター\n再読み込みでオーケストレーターの判断が途切れた',
    });
    expect(getTask(next, 'T1')?.attention).toBe('awaitingUser');
  });

  it('ユーザーの判断待ち・決着済みの関門と関門の無いタスクはそのまま', () => {
    const awaitingUser = withOpenGate(
      makeRun([
        haltedTask('T1', { gates: [resolvedRetryGate('old', 'implement', 'reflex')] }),
        haltedTask('T2'),
      ]),
      'T1',
      'g1',
      'stageFailed',
    );
    const escalated = escalateJudgingGatesOnReload(awaitingUser, FIXTURE_NOW);
    // 1回目で判断待ちになった関門は、2回目では変わらない
    expect(escalateJudgingGatesOnReload(escalated, FIXTURE_NOW)).toBe(escalated);
    expect(gateOf(escalated, 'T1', 'old').status).toBe('resolved');
    expect(getTask(escalated, 'T2')).toBe(getTask(awaitingUser, 'T2'));
  });

  it('複数のタスクの関門をまとめて扱う', () => {
    let run = makeRun([haltedTask('T1'), haltedTask('T2')]);
    run = withOpenGate(run, 'T1', 'g1', 'stageFailed');
    run = withOpenGate(run, 'T2', 'g2', 'stageFailed');
    const next = escalateJudgingGatesOnReload(run, FIXTURE_NOW);
    expect(gateOf(next, 'T1', 'g1').status).toBe('awaitingUser');
    expect(gateOf(next, 'T2', 'g2').status).toBe('awaitingUser');
  });
});
