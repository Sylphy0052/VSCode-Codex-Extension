import { describe, expect, it } from 'vitest';
import type { ModelInfo } from '../../src/codex/modelCatalog';
import {
  isCostPreset,
  resolveProfile,
  selectProfile,
  type CostPreset,
  type EffortName,
  type ModelLevel,
  type TaskAssessment,
} from '../../src/view/handoffRouter';

/**
 * 段・コスト方針・モデル一覧からmodel / effortを決める規則（Issue #1214、#2843）。
 */

const FIVE = ['low', 'medium', 'high', 'xhigh', 'max'];

function model(slug: string, efforts: readonly string[] = FIVE): ModelInfo {
  return {
    slug,
    displayName: slug,
    description: undefined,
    defaultEffort: undefined,
    supportsEffort: efforts.length > 0,
    efforts: efforts.map((effort) => ({ effort, description: undefined })),
  };
}

const CLAUDE = [model('haiku', []), model('sonnet'), model('opus'), model('fable')];
const CODEX = [
  model('gpt-6-luna'),
  model('gpt-6.1-terra'),
  model('gpt-6.2-sol'),
  model('gpt-6.3-astra'),
];
const current = { model: 'current-model', effort: 'medium' };

function select(
  provider: 'claude' | 'codex',
  level: ModelLevel,
  preset: CostPreset,
  models: readonly ModelInfo[] = provider === 'claude' ? CLAUDE : CODEX,
  effort: EffortName = 'high',
  minEffort?: EffortName,
) {
  return selectProfile({
    provider,
    level,
    effort,
    preset,
    models,
    current,
    ...(minEffort === undefined ? {} : { minEffort }),
  });
}

const LEVELS = [1, 2, 3, 4] as const;

describe('段とコスト方針からモデルを決める', () => {
  it.each([
    ['claude', 'low', ['sonnet', 'sonnet', 'sonnet', 'opus']],
    ['claude', 'balanced', ['sonnet', 'sonnet', 'opus', 'opus']],
    ['claude', 'full', ['opus', 'opus', 'fable', 'fable']],
    ['codex', 'low', ['gpt-6-luna', 'gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol']],
    ['codex', 'balanced', ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra']],
    ['codex', 'full', ['gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.3-astra']],
  ] as const)('%s / %s', (provider, preset, expected) => {
    expect(LEVELS.map((level) => select(provider, level, preset).model)).toEqual(expected);
  });

  it('同じ系統は版の数値が最大のものを選ぶ（6.10は6.9より新しい）', () => {
    const models = [model('gpt-6.9-sol'), model('gpt-6.10-sol'), model('gpt-6-sol')];
    expect(select('codex', 3, 'balanced', models).model).toBe('gpt-6.10-sol');
  });

  it('求めた系統が一覧に無ければ、1つ下を順に探す', () => {
    const noFable = CLAUDE.filter((m) => m.slug !== 'fable');
    expect(select('claude', 3, 'full', noFable).model).toBe('opus');
    const onlyLuna = [model('gpt-6-luna')];
    const resolved = select('codex', 4, 'balanced', onlyLuna);
    expect(resolved.model).toBe('gpt-6-luna');
    expect(resolved.notes).toContain('astraが一覧に無いためlunaを使う');
  });

  it('下にも無ければ今のモデルを変えない', () => {
    expect(select('codex', 1, 'balanced', [model('gpt-6.3-astra')]).model).toBe(current.model);
    expect(select('claude', 3, 'balanced', []).model).toBe(current.model);
  });
});

describe('effortはコスト方針で1段動く', () => {
  it.each([
    ['low', ['low', 'low', 'medium', 'high']],
    ['balanced', ['low', 'medium', 'high', 'xhigh']],
    ['full', ['medium', 'high', 'xhigh', 'xhigh']],
  ] as const)('%s は端で止まる', (preset, expected) => {
    const inputs = ['low', 'medium', 'high', 'xhigh'] as const;
    const results = inputs.map((effort) => select('claude', 3, preset, CLAUDE, effort).effort);
    expect(results).toEqual(expected);
  });

  it('最低線は方針で動かした後に当てる', () => {
    expect(select('claude', 3, 'low', CLAUDE, 'medium', 'high').effort).toBe('high');
  });

  it('モデルに無いeffortは下の値へ丸める', () => {
    const models = [model('opus', ['low', 'medium', 'high'])];
    expect(select('claude', 3, 'balanced', models, 'xhigh').effort).toBe('high');
  });
});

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

const noFailure = { turnFailed: false };
/** scope + ambiguity + risk + autonomy = 8（4段目）。 */
const heaviest = assess({ difficulty: 2, scope: 2, ambiguity: 2, risk: 2, autonomy: 2 });

describe('見立てからの解決（Issue #1214）', () => {
  it('low はmodelとeffortを1段下げる', () => {
    const resolved = resolveProfile('claude', heaviest, noFailure, CLAUDE, current, 'low');
    expect(resolved).toMatchObject({ model: 'opus', effort: 'high' });
    expect(resolved.reasons).toContain('コスト方針=low: effortをhighにする');
  });

  it('low でも原因調査のeffortはhighを下回らない', () => {
    const resolved = resolveProfile(
      'claude',
      assess({ taskType: 'debugging' }),
      noFailure,
      CLAUDE,
      current,
      'low',
    );
    expect(resolved).toMatchObject({ model: 'sonnet', effort: 'high' });
  });

  it('balanced は方針による理由を足さない', () => {
    const resolved = resolveProfile('codex', heaviest, noFailure, CODEX, current, 'balanced');
    expect(resolved).toMatchObject({ model: 'gpt-6.3-astra', effort: 'xhigh' });
    expect(resolved.reasons.filter((r) => r.startsWith('コスト方針='))).toEqual([]);
  });

  it('isCostPreset は列挙した値だけを受け付ける', () => {
    expect(isCostPreset('low')).toBe(true);
    expect(isCostPreset('balanced')).toBe(true);
    expect(isCostPreset('full')).toBe(true);
    expect(isCostPreset('max')).toBe(false);
    expect(isCostPreset(undefined)).toBe(false);
  });
});
