import { describe, expect, it } from 'vitest';
import type { ModelInfo } from '../../src/codex/modelCatalog';
import {
  EFFORT_LADDER,
  MODEL_LADDERS,
  applyCorrections,
  isProfileChange,
  levelFor,
  resolveProfile,
  tierFor,
  type TaskAssessment,
} from '../../src/view/handoffRouter';

function model(slug: string, efforts: readonly string[]): ModelInfo {
  return {
    slug,
    displayName: slug,
    description: undefined,
    defaultEffort: undefined,
    supportsEffort: efforts.length > 0,
    efforts: efforts.map((effort) => ({ effort, description: undefined })),
  };
}

const FIVE = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Codex側のカタログを模した一覧（GPT-6-Luna < GPT-6.1-Sol）。 */
function codexModels(): ModelInfo[] {
  return [model('gpt-6-luna', FIVE), model('gpt-6.1-sol', FIVE)];
}

/** Claude Code側のカタログを模した一覧（Sonnet < Opus）。 */
function claudeModels(): ModelInfo[] {
  return [model('haiku', []), model('sonnet', FIVE), model('opus', FIVE)];
}

function assess(over: Partial<TaskAssessment> = {}): TaskAssessment {
  return {
    taskType: 'implementation',
    difficulty: 0,
    scope: 0,
    ambiguity: 0,
    risk: 0,
    autonomy: 0,
    confidence: 0.9,
    reasons: [],
    switchSafe: true,
    switchReason: '',
    handoffSuggested: false,
    handoffSuggestReason: '',
    awaitingUserAnswer: false,
    awaitingUserAnswerReason: '',
    ...over,
  };
}

const current = { model: 'gpt-6.1-sol', effort: 'high' };
const noFailure = { turnFailed: false };

type Profile = { model: string; effort: string };

function resolveCodex(
  assessment: TaskAssessment,
  models: ModelInfo[] = codexModels(),
  from: Profile = current,
  fallback?: readonly string[],
) {
  return resolveProfile('codex', assessment, noFailure, models, from, 'balanced', fallback);
}

function resolveClaude(assessment: TaskAssessment, from: Profile) {
  return resolveProfile('claude', assessment, noFailure, claudeModels(), from, 'balanced');
}

describe('段の定義', () => {
  it('系統は軽い順で、haikuを含めない', () => {
    expect(MODEL_LADDERS.claude).toEqual(['sonnet', 'opus', 'fable']);
    expect(MODEL_LADDERS.codex).toEqual(['luna', 'terra', 'sol', 'astra']);
  });

  it('effortは4段でmaxを含めない', () => {
    expect([...EFFORT_LADDER]).toEqual(['low', 'medium', 'high', 'xhigh']);
  });
});

describe('modelはscope+ambiguity+risk+autonomyで決まる', () => {
  it('軽い・重いの2段は合計2以下と3以上で分かれる（autoModelが使う）', () => {
    expect(tierFor(assess({ scope: 1, ambiguity: 1 })).tier).toBe(0);
    expect(tierFor(assess({ scope: 1, ambiguity: 1, risk: 1 })).tier).toBe(1);
    expect(tierFor(assess({ scope: 2, ambiguity: 2, risk: 2, autonomy: 2 })).tier).toBe(1);
  });

  it('引き継ぎ先の4段は合計0 / 1〜2 / 3〜6 / 7〜8で分かれる', () => {
    const levels = [
      assess(),
      assess({ scope: 1 }),
      assess({ scope: 1, ambiguity: 1 }),
      assess({ scope: 1, ambiguity: 1, risk: 1 }),
      assess({ scope: 2, ambiguity: 2, risk: 2 }),
      assess({ scope: 2, ambiguity: 2, risk: 2, autonomy: 1 }),
      assess({ scope: 2, ambiguity: 2, risk: 2, autonomy: 2 }),
    ].map((assessment) => levelFor(assessment).level);
    expect(levels).toEqual([1, 2, 2, 3, 3, 4, 4]);
  });

  it('difficultyが高くてもmodelは上がらない（Sonnet/xhigh を表現できる）', () => {
    const resolved = resolveClaude(assess({ difficulty: 2 }), { model: 'opus', effort: 'high' });
    expect(resolved).toMatchObject({ model: 'sonnet', effort: 'xhigh' });
  });

  it('広く曖昧でもdifficultyが低ければ Opus/medium になりうる', () => {
    const resolved = resolveClaude(assess({ difficulty: 0, scope: 2, ambiguity: 1, autonomy: 1 }), {
      model: 'sonnet',
      effort: 'high',
    });
    expect(resolved).toMatchObject({ model: 'opus', effort: 'medium' });
  });
});

describe('補正', () => {
  it('security_review は risk=2', () => {
    const { assessment, notes } = applyCorrections(
      assess({ taskType: 'security_review', risk: 0 }),
      noFailure,
    );
    expect(assessment.risk).toBe(2);
    expect(notes).toContain('security_review: risk=2');
  });

  it('debugging は difficulty=2', () => {
    const { assessment } = applyCorrections(assess({ taskType: 'debugging' }), noFailure);
    expect(assessment.difficulty).toBe(2);
  });

  it('spec / planning は ambiguity を1以上にする', () => {
    expect(applyCorrections(assess({ taskType: 'spec' }), noFailure).assessment.ambiguity).toBe(1);
    expect(
      applyCorrections(assess({ taskType: 'planning', ambiguity: 2 }), noFailure).assessment
        .ambiguity,
    ).toBe(2);
  });

  it('直前のターンが失敗していれば difficulty を1段上げる（上限2）', () => {
    const raised = applyCorrections(assess({ difficulty: 1 }), { turnFailed: true });
    expect(raised.assessment.difficulty).toBe(2);
    expect(raised.notes).toContain('previous attempt failed: difficulty=2');

    const capped = applyCorrections(assess({ difficulty: 2 }), { turnFailed: true });
    expect(capped.assessment.difficulty).toBe(2);
    expect(capped.notes).toHaveLength(0);
  });

  it('補正は元の見立てを書き換えない', () => {
    const original = assess({ taskType: 'security_review', risk: 0 });
    applyCorrections(original, noFailure);
    expect(original.risk).toBe(0);
  });
});

describe('resolveProfile: Codexのカタログ', () => {
  it('局所・明確・定型 → GPT-6-Luna / medium', () => {
    expect(resolveCodex(assess())).toMatchObject({ model: 'gpt-6-luna', effort: 'medium' });
  });

  it('terraが無い一覧では、2段目はlunaへ下げる', () => {
    expect(resolveCodex(assess({ difficulty: 1, scope: 1 }))).toMatchObject({
      model: 'gpt-6-luna',
      effort: 'high',
    });
  });

  it('astraが無い一覧では、4段目はSolを使う', () => {
    expect(
      resolveCodex(assess({ difficulty: 2, scope: 2, ambiguity: 2, risk: 2, autonomy: 2 })),
    ).toMatchObject({ model: 'gpt-6.1-sol', effort: 'xhigh' });
  });

  it('理由に見立ての内訳と補正を残す', () => {
    const resolved = resolveProfile(
      'codex',
      assess({ taskType: 'debugging' }),
      { turnFailed: true },
      codexModels(),
      current,
      'balanced',
    );
    expect(resolved.reasons[0]).toContain('debugging difficulty=2');
    expect(resolved.reasons).toContain('debugging: difficulty=2');
  });
});

describe('resolveProfile: カタログが揃わないとき', () => {
  it('段のモデルも下の系統もカタログに無ければ、引き継ぎ元のモデルを据え置く', () => {
    const onlyTop = [model('gpt-6.1-sol', FIVE)];
    expect(resolveCodex(assess(), onlyTop).model).toBe(current.model);
    expect(resolveCodex(assess({ scope: 2, ambiguity: 2, risk: 2 }), onlyTop).model).toBe(
      'gpt-6.1-sol',
    );
  });

  it('effort非対応のモデルにはeffortを渡さない', () => {
    const models = [model('sonnet', [])];
    expect(
      resolveProfile(
        'claude',
        assess({ difficulty: 2 }),
        noFailure,
        models,
        { model: 'sonnet', effort: '' },
        'balanced',
      ),
    ).toMatchObject({ model: 'sonnet', effort: '' });
  });

  it('カタログのeffortが一部しか無ければ、下の値へ丸める', () => {
    const models = [model('gpt-6.1-sol', ['low', 'medium'])];
    expect(resolveCodex(assess({ difficulty: 2 }), models).effort).toBe('medium');
  });

  it('カタログのeffortが並びに無い値だけなら未指定にする', () => {
    const models = [model('gpt-6.1-sol', ['max'])];
    expect(resolveCodex(assess(), models).effort).toBe('');
  });

  it('カタログが空ならfallbackのeffort一覧から選び、モデルは据え置く', () => {
    const resolved = resolveCodex(assess({ difficulty: 1 }), [], current, FIVE);
    expect(resolved.model).toBe(current.model);
    expect(resolved.effort).toBe('high');
  });
});

describe('isProfileChange（Issue #1090）', () => {
  it('モデルが変われば「変わった」', () => {
    expect(
      isProfileChange({ model: 'sonnet', effort: 'medium' }, { model: 'opus', effort: 'medium' }),
    ).toBe(true);
  });

  it('effortの1段差では「変わった」にしない', () => {
    expect(
      isProfileChange({ model: 'opus', effort: 'high' }, { model: 'opus', effort: 'xhigh' }),
    ).toBe(false);
  });

  it('effortが2段動いても「変わっていない」（Issue #1752）', () => {
    expect(
      isProfileChange({ model: 'opus', effort: 'xhigh' }, { model: 'opus', effort: 'medium' }),
    ).toBe(false);
  });

  it('effortが未指定・ladder外なら比較材料が無いので「変わっていない」', () => {
    expect(isProfileChange({ model: 'opus', effort: '' }, { model: 'opus', effort: 'xhigh' })).toBe(
      false,
    );
    expect(
      isProfileChange({ model: 'opus', effort: 'low' }, { model: 'opus', effort: 'xhigh' }),
    ).toBe(false);
  });
});
