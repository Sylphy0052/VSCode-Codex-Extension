import { beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeDefaultEffort } from '../../src/claude/types';
import type { ModelInfo } from '../../src/codex/modelCatalog';
import { runReflexJson } from '../../src/reflex/reflexCli';
import type { SessionModelSettings } from '../../src/sessionModelSettings';
import {
  decideTaskProfile,
  isCliCommand,
  judgeTaskProfile,
  profileFromCommand,
  type TaskProfileReading,
} from '../../src/view/taskProfile';
import { TaskProfileRunner, type TaskProfileHost } from '../../src/view/taskProfileRunner';

// 判定は実CLIを起動するため、起動だけ差し替える。応答の読み取りは本物を通す
vi.mock('../../src/reflex/reflexCli', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/reflex/reflexCli')>()),
  runReflexJson: vi.fn(),
}));

const MOVES = [
  '進行中の作業を続けさせる・状況を尋ねる・確認に答えるだけで、新しい作業は始まらない',
  '決まった案や計画を、実行に移す',
  '終わった作業や出てきた結果に、不具合・修正・やり直しを求める',
  '新しい依頼を出す、または次の課題へ移る',
];
const LEVELS = [
  '定型・機械的な作業で、迷う所が無い',
  '範囲と進め方が決まっていて、順に進めればできる',
  '設計・構成・原因の調査・方針の比較など、考えて決めることが要る',
  '特に難しい。広い範囲の作り直しや、手がかりの乏しい原因の調査、取り返しのつかない判断など、最上位のモデルが要る',
];
const DEPTHS = ['medium', 'high', 'xhigh'];

const CONTINUE = [1, 0, 0, 0];
const FIX = [0, 0, 1, 0];
const reading = (over: Partial<TaskProfileReading> = {}): TaskProfileReading => ({
  moves: FIX,
  levels: [0, 0, 1, 0],
  depths: [0, 1, 0],
  ...over,
});
const deps = {
  provider: 'claude' as const,
  conversationInference: 'cloud' as const,
  executable: 'claude',
};

/** 軽量モデルの応答を決める。`before`は、応答が届く前に起きること。 */
function answer(over: Partial<TaskProfileReading> = {}, before: () => void = () => undefined) {
  const { moves, levels, depths } = reading(over);
  const entry = (id: string, labels: string[], values: readonly number[] | undefined) =>
    values === undefined
      ? []
      : [{ id, probs: Object.fromEntries(labels.map((label, i) => [label, values[i]])) }];
  const text = JSON.stringify({
    answers: [
      ...entry('q1', MOVES, moves),
      ...entry('q2', LEVELS, levels),
      ...entry('q3', DEPTHS, depths),
    ],
  });
  vi.mocked(runReflexJson).mockImplementation(async (_deps, _prompt, _label, parse) => {
    before();
    return parse(text);
  });
}

beforeEach(() => {
  vi.mocked(runReflexJson).mockReset();
});

describe('decideTaskProfile（Issue #2844）', () => {
  it.each([
    ['0.49なら続き', [0.51, 0.2, 0.19, 0.1], 'continue'],
    ['0.5なら変わり目', [0.5, 0.2, 0.2, 0.1], 'boundary'],
  ])('続き以外の確率の合計が%s', (_name, moves, kind) => {
    expect(decideTaskProfile(reading({ moves }), false).kind).toBe(kind);
  });

  it('会話の最初は、続きの確率が高くても、動きが読めなくても変わり目にする', () => {
    expect(decideTaskProfile(reading({ moves: CONTINUE }), true).kind).toBe('boundary');
    expect(decideTaskProfile(reading({ moves: undefined }), true).kind).toBe('boundary');
  });

  it.each([
    ['特に難しいが0.5なら4段目', [0, 0.5, 0, 0.5], false, 4],
    ['特に難しいが0.49なら3段目', [0, 0.51, 0, 0.49], false, 3],
    ['上の2段の合計が0.4なら3段目', [0.6, 0, 0.3, 0.1], false, 3],
    ['上の2段の合計が0.39で、定型が0.5以上なら1段目', [0.61, 0, 0.29, 0.1], false, 1],
    ['定型が0.5なら1段目', [0.5, 0.5, 0, 0], false, 1],
    ['定型が0.49なら2段目', [0.49, 0.51, 0, 0], false, 2],
    ['会話の最初は、上の2段の合計が0.15なら3段目', [0.85, 0, 0.1, 0.05], true, 3],
    ['会話の最初でも、上の2段の合計が0.14なら上げない', [0.86, 0, 0.1, 0.04], true, 1],
    ['途中では、上の2段の合計が0.15でも上げない', [0.85, 0, 0.1, 0.05], false, 1],
  ])('%s', (_name, levels, isStart, level) => {
    expect(decideTaskProfile(reading({ levels }), isStart)).toMatchObject({ level });
  });

  it.each([
    [[0.51, 0.49, 0], 'medium'],
    [[0.5, 0.5, 0], 'high'],
    [[0, 0.51, 0.49], 'high'],
    [[0, 0.5, 0.5], 'xhigh'],
  ])('深さ%jは%s', (depths, effort) => {
    expect(decideTaskProfile(reading({ depths }), false)).toMatchObject({ effort });
  });

  it('決めるのに要る答えが欠けていれば読めない扱いにし、続きなら残りの答えは要らない', () => {
    expect(decideTaskProfile(reading({ moves: undefined }), false).kind).toBe('unreadable');
    expect(decideTaskProfile(reading({ levels: undefined }), false).kind).toBe('unreadable');
    expect(decideTaskProfile(reading({ depths: undefined }), true).kind).toBe('unreadable');
    expect(
      decideTaskProfile({ moves: CONTINUE, levels: undefined, depths: undefined }, false).kind,
    ).toBe('continue');
  });
});

describe('judgeTaskProfile（Issue #2844）', () => {
  it('指示と直前の応答の末尾1,500字だけを渡し、答えを並び順の確率で返す', async () => {
    answer({ moves: [0.1, 0.2, 0.3, 0.4], levels: [0.4, 0.3, 0.2, 0.1], depths: [0.2, 0.3, 0.5] });
    const result = await judgeTaskProfile(deps, {
      text: 'ここを修正して',
      lastAnswer: `先頭${'後'.repeat(1_500)}`,
    });
    const rounded = (values: readonly number[] | undefined) => values?.map((v) => v.toFixed(2));
    expect(rounded(result?.moves)).toEqual(['0.10', '0.20', '0.30', '0.40']);
    expect(rounded(result?.levels)).toEqual(['0.40', '0.30', '0.20', '0.10']);
    expect(rounded(result?.depths)).toEqual(['0.20', '0.30', '0.50']);
    const prompt = vi.mocked(runReflexJson).mock.calls[0]![1];
    expect(prompt).toContain('ここを修正して');
    expect(prompt).toContain('後'.repeat(1_500));
    expect(prompt).not.toContain('先頭後');
  });

  it('順番待ちを含めて20秒で中断し、失敗は`undefined`にする', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.mocked(runReflexJson).mockResolvedValue(undefined);
    expect(await judgeTaskProfile(deps, { text: 'x', lastAnswer: undefined })).toBeUndefined();
    expect(timeout).toHaveBeenCalledWith(20_000);
    expect(vi.mocked(runReflexJson).mock.calls[0]![0]).toMatchObject({
      priority: 'human',
      signal: timeout.mock.results[0]!.value,
    });
    timeout.mockRestore();
  });
});

describe('コマンドの見分け（Issue #2844）', () => {
  it('CLIの組み込みコマンドだけを対象外にする', () => {
    for (const text of ['/compact', '/model opus', ' /effort high', '/context']) {
      expect(isCliCommand(text)).toBe(true);
    }
    for (const text of ['/review 12', '/gitlab-develop 3', '/models', '続けて', 'a /compact']) {
      expect(isCliCommand(text)).toBe(false);
    }
  });

  it('値を付けた/modelと/effortだけを、手での変更とみなす', () => {
    expect(profileFromCommand('/model opus')).toEqual({ model: 'opus' });
    expect(profileFromCommand(' /effort high')).toEqual({ effort: 'high' });
    expect(profileFromCommand('/model default')).toEqual({ model: '' });
    expect(profileFromCommand('/effort auto')).toEqual({ effort: '' });
    expect(profileFromCommand('/model')).toBeUndefined();
    expect(profileFromCommand('/compact')).toBeUndefined();
  });
});

it.each([
  ['claude-opus-5-6', 'medium'],
  ['claude-opus-5-5-20261001', 'medium'],
  ['claude-sonnet-5-4', 'high'],
  ['claude-opus-4-7', 'xhigh'],
  ['claude-opus-4-20250514', 'high'],
  ['claude-fable-5-2', 'medium'],
  ['claude-fable-5', 'high'],
])('%sの既定のeffortは%s', (model, effort) => {
  expect(claudeDefaultEffort(model)).toBe(effort);
});

describe('TaskProfileRunner（Issue #2844）', () => {
  const model = (slug: string): ModelInfo => ({
    slug,
    displayName: slug === 'opus' ? 'Opus' : slug,
    description: undefined,
    defaultEffort: undefined,
    supportsEffort: true,
    efforts: ['low', 'medium', 'high', 'xhigh'].map((effort) => ({
      effort,
      description: undefined,
    })),
  });

  function setup(over: Partial<TaskProfileHost> = {}, stateOver: Record<string, unknown> = {}) {
    let settings: SessionModelSettings = { model: 'sonnet', effort: 'medium' };
    const state = {
      busy: false,
      items: [
        { kind: 'userMessage', text: '前の指示' },
        { kind: 'agentMessage', text: '直前の応答' },
      ],
      ...stateOver,
    };
    const undo = vi.fn(async () => undefined);
    const notes: string[] = [];
    const logs: string[] = [];
    const flags = { picked: false };
    const switchProfile = vi.fn(async (next: SessionModelSettings) => {
      settings = next;
      return undo;
    });
    const runner = new TaskProfileRunner({
      provider: 'claude',
      applies: () => true,
      isPickedByHand: () => flags.picked,
      state: () => state as never,
      current: () => settings,
      models: () => [model('sonnet'), model('opus')],
      fallbackEfforts: undefined,
      preset: () => 'balanced',
      judgeDeps: (signal) => ({ ...deps, signal }),
      switchProfile,
      note: (text) => notes.push(text),
      log: (text) => logs.push(text),
      warn: () => undefined,
      ...over,
    });
    const prepare = (text = 'ここを修正して', signal = new AbortController().signal) =>
      runner.prepare(text, 0, signal);
    return { flags, logs, notes, prepare, runner, state, switchProfile, undo };
  }

  it('変わり目なら切り替え、案内とログを1行ずつ出す。ログに本文は書かない', async () => {
    answer();
    const { logs, notes, prepare, switchProfile } = setup();
    expect((await prepare()).kind).toBe('send');
    expect(switchProfile).toHaveBeenCalledWith({ model: 'opus', effort: 'high' });
    expect(notes).toEqual([
      '変わり目と判定 → Opus / high（結果への修正の注文・考えて決めることが要る）',
    ]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('決定=opus/high 元=sonnet/medium');
    expect(logs[0]).not.toMatch(/ここを修正して|直前の応答/);
  });

  it('続きなら変えず、案内も出さない', async () => {
    answer({ moves: CONTINUE });
    const { notes, prepare, switchProfile } = setup();
    expect((await prepare('続けて')).kind).toBe('send');
    expect(switchProfile).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
  });

  it('変わり目でも、今と同じ値なら切り替えない', async () => {
    answer({ levels: [0, 1, 0, 0], depths: [1, 0, 0] });
    const { notes, prepare, switchProfile } = setup();
    await prepare();
    expect(switchProfile).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
  });

  it('設定が既定でも、観測したmodelとeffortが決めた値と同じなら切り替えない', async () => {
    answer();
    const { prepare, switchProfile } = setup(
      { current: () => ({ model: '', effort: '' }) },
      { observedModel: { model: 'claude-opus-5-6', effort: 'high', source: 'messageStart' } },
    );
    await prepare();
    expect(switchProfile).not.toHaveBeenCalled();
  });

  it('設定が既定で、modelをまだ観測していなければ、決めた値へ切り替える', async () => {
    answer();
    const { prepare, switchProfile } = setup(
      { current: () => ({ model: '', effort: '' }) },
      { items: [] },
    );
    await prepare();
    expect(switchProfile).toHaveBeenCalledWith({ model: 'opus', effort: 'high' });
  });

  it('手で選んだ完全なIDが決めた系統と同じなら、IDを残してeffortだけ変える', async () => {
    answer();
    const { prepare, switchProfile } = setup({
      current: () => ({ model: 'claude-opus-5-5', effort: 'medium' }),
    });
    await prepare();
    expect(switchProfile).toHaveBeenCalledWith({ model: 'claude-opus-5-5', effort: 'high' });
  });

  it('今の文脈が切り替え先に収まらなければ、modelは変えずeffortだけ変える', async () => {
    answer({ levels: [0, 1, 0, 0], depths: [0, 0, 1] });
    const { notes, prepare, switchProfile } = setup(
      { current: () => ({ model: 'opus[1m]', effort: 'high' }) },
      { context: { usedTokens: 300_000, modelWindow: 1_000_000 } },
    );
    await prepare();
    expect(switchProfile).toHaveBeenCalledWith({ model: 'opus[1m]', effort: 'xhigh' });
    expect(notes[0]).toContain('収まらない');
  });

  it.each<[string, () => void, Partial<TaskProfileHost>]>([
    ['時間切れか読めない応答', () => vi.mocked(runReflexJson).mockResolvedValue(undefined), {}],
    ['一部の答えだけ読めない応答', () => answer({ levels: undefined }), {}],
    ['モデルの一覧に無いこと', () => answer(), { models: () => [model('haiku')] }],
    [
      '切り替えの失敗',
      () => answer(),
      { switchProfile: () => Promise.reject(new Error('断られた')) },
    ],
  ])('%sがあれば、今の設定で送ることを1行で知らせる', async (_name, arrange, over) => {
    arrange();
    const { notes, prepare } = setup(over);
    expect((await prepare()).kind).toBe('send');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('今のモデルとeffortで送ります');
  });

  it('判定を待つ間に取り消されたら送らない', async () => {
    const cancel = new AbortController();
    answer({}, () => cancel.abort());
    const { prepare, switchProfile } = setup();
    expect((await prepare('x', cancel.signal)).kind).toBe('stop');
    expect(switchProfile).not.toHaveBeenCalled();
  });

  it.each(['busy', 'picked'] as const)(
    '判定を待つ間に応答が始まるか手で変えられたら、切り替えずに送る（%s）',
    async (change) => {
      const { flags, notes, prepare, state, switchProfile } = setup();
      answer({}, () => {
        if (change === 'busy') state.busy = true;
        else flags.picked = true;
      });
      expect((await prepare()).kind).toBe('send');
      expect(switchProfile).not.toHaveBeenCalled();
      expect(notes).toEqual([]);
    },
  );

  it('切り替えを待つ間に取り消されたら、元へ戻して送らない', async () => {
    answer();
    const cancel = new AbortController();
    const { prepare, switchProfile, undo } = setup();
    switchProfile.mockImplementation(async () => {
      cancel.abort();
      return undo;
    });
    expect((await prepare('x', cancel.signal)).kind).toBe('stop');
    expect(undo).toHaveBeenCalledTimes(1);
  });

  it('切り替えを待つ間に応答が始まったら、元へ戻して送る', async () => {
    answer();
    const { notes, prepare, state, switchProfile, undo } = setup();
    switchProfile.mockImplementation(async () => {
      state.busy = true;
      return undo;
    });
    expect((await prepare()).kind).toBe('send');
    expect(undo).toHaveBeenCalledTimes(1);
    expect(notes).toEqual([]);
  });

  it('自動で切り替えた後に手で変えたら、手で直されたことを1回だけログに残す', async () => {
    answer();
    const { logs, prepare, runner } = setup();
    await prepare();
    runner.changedByHand({ model: 'sonnet', effort: 'medium' });
    runner.changedByHand({ model: 'sonnet', effort: 'high' });
    expect(logs.filter((line) => line.includes('手で直された=はい'))).toHaveLength(1);
    expect(logs.at(-1)).toContain('決定=opus/high');
  });

  it('/modelを直接打った後の変わり目では、設定値と同じでも切り替え直す', async () => {
    answer({ levels: [0, 1, 0, 0], depths: [1, 0, 0] });
    const { prepare, runner, switchProfile } = setup();
    runner.changedByCommand();
    await prepare();
    expect(switchProfile).toHaveBeenCalledWith({ model: 'sonnet', effort: 'medium' });
  });

  it('応答中・組み込みコマンド・対象外の会話・手で変えた直後では判定しない', () => {
    expect(setup({}, { busy: true }).runner.wants('指示')).toBe(false);
    expect(setup().runner.wants('/compact')).toBe(false);
    expect(setup({ applies: () => false }).runner.wants('指示')).toBe(false);
    const { flags, runner } = setup();
    expect(runner.wants('指示')).toBe(true);
    flags.picked = true;
    expect(runner.wants('指示')).toBe(false);
  });
});
