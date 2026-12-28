import { describe, expect, it } from 'vitest';
import {
  buildIntegrationReviewContract,
  buildSemanticReviewContract,
} from '../../src/orchestrator/reviewContracts';

describe('独立レビューの指示と完了条件（Issue #2340）', () => {
  it('統合差分レビューは、受入条件を完了条件だけに入れ、ゴールと対象外は指示に残す', () => {
    const { prompt, done } = buildIntegrationReviewContract({
      name: '保存',
      goal: '保存が終わる',
      acceptance: ['読み戻せる', '失敗を表示する'],
      nonGoals: ['設定の移行'],
    });
    expect(done).toBe('読み戻せる\n失敗を表示する');
    expect(prompt).not.toContain('読み戻せる');
    expect(prompt).not.toContain('失敗を表示する');
    expect(prompt).toContain('全体ゴール: 保存が終わる');
    expect(prompt).toContain('対象外: 設定の移行');
  });

  it('受入条件が無ければゴールが完了条件になり、指示には繰り返さない', () => {
    const { prompt, done } = buildIntegrationReviewContract({ name: '保存', goal: '保存が終わる' });
    expect(done).toBe('保存が終わる');
    expect(prompt).not.toContain('保存が終わる');
  });

  it('意味レビューは、完了条件を指示に繰り返さず、検証の条件は残す', () => {
    const task = {
      prompt: '直す',
      done: '読み戻せる',
      verify: {
        commands: ['npm test'],
        files: ['a.ts'],
        diff: ['b.ts'],
        semantic: true,
        revertCheck: false,
        baseline: [],
      },
    };
    const { prompt, done } = buildSemanticReviewContract(task, false);
    expect(done).toBe('読み戻せる');
    expect(prompt).not.toContain('読み戻せる');
    expect(prompt.split('\n')).toEqual([
      '直す',
      '',
      '検証コマンド（実行して確認）: npm test',
      '存在必須: a.ts',
      '変更必須: b.ts',
    ]);
    expect(buildSemanticReviewContract(task, true).prompt).toContain('実行済み');
  });
});
