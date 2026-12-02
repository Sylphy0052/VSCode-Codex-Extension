import { describe, expect, it } from 'vitest';

import { hashStagePrompts, stagePromptHashInput } from '../../src/orchestrator/runMetricsStore';

/**
 * 工程プロンプトのハッシュの期待値（Issue #2245）。
 *
 * `taskStagePrompts.ts`の雛形を変えるとここが落ちる。雛形を意図して変えたときは、同じPRで
 * 下の値を新しい値へ更新する。runの評価群の鍵（`promptHash`）が変わり、改善後の群に別の雛形のrunが
 * 混ざらなくなる。値が変わらないのに雛形を変えた場合は、変えた分岐を`stagePromptHashInput`の固定の
 * 入力が通っていない（#2221の初回implementの文がこれで鍵に効かなかった）。
 */
const EXPECTED_STAGE_PROMPT_HASH =
  'cc7f86b247ed04902f3266f917d88ad0f09be0bf7ceb5571ff9fa13727ce0824';

describe('hashStagePrompts', () => {
  it('雛形のハッシュが期待値と一致する', () => {
    expect(hashStagePrompts()).toBe(EXPECTED_STAGE_PROMPT_HASH);
  });

  it('どの工程も組めている（組めない工程の代わりの文が入っていない）', () => {
    expect(stagePromptHashInput()).not.toContain('unbuildable:');
  });

  it.each([
    ['初回のimplement', 'を入れたPRを作る。'],
    ['差し戻しのimplement', 'レビューで指摘が残ったため差し戻された。'],
    ['前回のレビューで残った指摘（implement）', '前回のレビューで残った指摘:'],
    ['review（前回の結果あり）', 'previousReviewSummary'],
    ['review（前回の残った指摘あり）', 'previousRemainingFindings'],
    ['runの目的と完了条件', 'runの目的と完了条件:'],
    ['前回までの失敗', '前回までの失敗'],
    ['Orchestratorからの追加の指示', 'Orchestratorからの追加の指示:'],
  ])('ハッシュの入力が%sの分岐を通る', (_name, text) => {
    expect(stagePromptHashInput()).toContain(text);
  });
});
