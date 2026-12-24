import { describe, expect, it, vi } from 'vitest';
import { Automation, restoreHandoffSettings } from '../../src/antigravity/automation';
import { readAutoHandoffBoundaryAction } from '../../src/config';

vi.mock('../../src/config', () => ({
  readAutoHandoffBoundaryAction: vi.fn(() => 'start'),
  readAutoHandoffOnHandoffPrompt: () => true,
  readAutoHandoffSoftThresholdPercent: () => 40,
  readAutoHandoffThresholdPercent: () => 20,
  readWorkflowsConfig: () => ({ stallRepeatCount: 4 }),
  readChatLoopEngineeringConfig: () => undefined,
}));

function setup() {
  const sent: string[] = [];
  const post = vi.fn();
  const auto = new Automation(async (text) => {
    sent.push(text);
    auto.begin(text, true);
  }, post);
  const reply = (text: string, active = true) =>
    auto.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }, active);
  const usage = (used: number, size = 100) =>
    auto.update({ sessionUpdate: 'usage_update', used, size }, true);
  return { auto, sent, reply, usage, post };
}

const plan = { initialPrompt: '初回', continuePrompt: '続き', maxIterations: 2 };
const block = '# 継続\nschema: handoff/v1\nhandoff_id: test-2377\n作業を続ける';
const fenced = ['````text', block, '````'].join('\n');

describe('Antigravityのループ', () => {
  it('一時停止中は待ち、再開時だけ次を送る。残量が少なくても上限で終わる', () => {
    const { auto, sent, usage, reply } = setup();
    auto.start(plan);
    auto.loop.pause();
    usage(91);
    reply('結果1');
    expect(auto.finish(true, true)).toBeUndefined();
    expect(sent).toEqual(['初回']);
    auto.loop.resume();
    expect(sent).toEqual(['初回', '続き']);
    reply('結果2');
    expect(auto.finish(true, true)).toBeUndefined();
    expect(auto.loop.getStatus().stopReason).toBe('maxReached');
  });

  it('今回の応答末尾にある終了宣言を分割通知から復元する', () => {
    const { auto, sent, reply } = setup();
    auto.start({ ...plan, condition: '完了' });
    reply('結果\n<<LOOP_');
    reply('DONE>>');
    auto.finish(true, true);
    expect(sent).toHaveLength(1);
    expect(auto.loop.getStatus().stopReason).toBe('done');
  });

  it.each(['manual', 'failed', 'interrupted', 'tool'])('%sの後に自動送信しない', (reason) => {
    const { auto, sent, reply, usage } = setup();
    auto.start(plan);
    usage(95);
    if (reason === 'manual') auto.loop.stop('manual');
    if (reason === 'interrupted') auto.interrupt();
    if (reason === 'tool')
      auto.update({ sessionUpdate: 'tool_call_update', status: 'failed' }, true);
    reply('結果');
    expect(auto.finish(reason !== 'failed', true)).toBeUndefined();
    expect(auto.loop.running).toBe(false);
    expect(sent).toHaveLength(1);
  });
});

const CHILD_CALL = '0a1b2c3d-1111-4222-8333-444455556666:call_1';

it.each([
  ['子', CHILD_CALL, true],
  ['親', 'call_1', false],
])('%sの操作が失敗した後に、続きと待機指示を送れるか', (_, toolCallId, canContinue) => {
  const { auto, sent, reply } = setup();
  auto.start(plan);
  auto.begin('初回', true);
  auto.update({ sessionUpdate: 'tool_call', toolCallId, status: 'in_progress' }, true);
  auto.update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' }, true);
  reply('結果');
  auto.finish(true, true);
  expect(auto.loop.running).toBe(canContinue);
  expect(sent).toEqual(canContinue ? ['初回', '続き'] : ['初回']);
  expect(auto.canSendQueued).toBe(canContinue);
});

describe('Antigravityの自動引き継ぎ', () => {
  it('残量が閾値なら依頼と回答だけを渡し、思考やツール出力を除く', () => {
    const { auto, reply, usage } = setup();
    auto.begin('利用者の依頼', false);
    usage(80);
    auto.update({ sessionUpdate: 'agent_thought_chunk', content: { text: '思考' } }, true);
    auto.update({ sessionUpdate: 'tool_call_update', title: '道具' }, true);
    reply('応答結果');
    const next = auto.finish(true, true);
    expect(next?.text).toContain('利用者の依頼');
    expect(next?.text).toContain('応答結果');
    expect(next?.text).not.toMatch(/思考|道具/u);
  });

  it.each([
    ['閾値以下', 85, 1],
    ['余裕あり', 50, 0],
  ])('残量が%sで質問が未回答なら、見送りを知らせるのは閾値以下のときだけ', (_name, used, times) => {
    const { auto, reply, usage, post } = setup();
    auto.begin('依頼', false);
    usage(used);
    reply('続けますか？');
    expect(auto.finish(true, true)).toBeUndefined();
    const notices = post.mock.calls.filter(([e]) => JSON.stringify(e).includes('回答待ちのため'));
    expect(notices).toHaveLength(times);
  });

  it.each([
    ['全部残っている4往復', 4, '答', undefined],
    ['外した往復がある5往復', 5, '答', '最初の1往復と直近の3往復だけを検索しました'],
    ['長い発言だけを省いた2往復', 2, 'あ'.repeat(6001), '長い発言は、途中を省いて検索しました'],
    [
      '両方ある5往復',
      5,
      'あ'.repeat(6001),
      '最初の1往復と直近の3往復だけを検索しました（長い発言は途中を省いています）',
    ],
  ])('控えに無い発言の説明: %s（Issue #2787）', (_name, turns, answer, expected) => {
    const { auto, reply } = setup();
    for (let i = 1; i <= turns; i++) {
      auto.begin(`依頼${String(i)}`, false);
      reply(answer);
      auto.finish(true, false);
    }
    expect(auto.historyScope()).toBe(expected);
    const text = auto.recentHistory();
    expect(text).toContain('依頼1');
    expect(text).toContain(`依頼${String(turns)}`);
    expect(text.includes('依頼2')).toBe(turns !== 5);
  });

  it('圧縮のターンでは引き継がず、前のやり取りと引き継ぎの提案を残す（Issue #2720）', () => {
    const { auto, reply, usage } = setup();
    auto.begin('依頼', false);
    usage(50);
    reply(fenced);
    auto.finish(true, false);
    auto.beginCompaction();
    usage(95);
    reply('圧縮の本文');
    expect(auto.finish(true, true)).toBeUndefined();
    expect(auto.recentHistory()).toContain('依頼');
    expect(auto.recentHistory()).not.toContain('圧縮の本文');
    expect(auto.manualHandoff().text).toBe(block);
  });

  it('読み直した会話の圧縮の依頼は、引き継ぐやり取りに数えない（Issue #2720）', () => {
    const { auto } = setup();
    const replay = (sessionUpdate: string, text: string) =>
      auto.update({ sessionUpdate, content: { type: 'text', text } }, false, true);
    for (const n of [1, 2, 3, 4]) {
      replay('user_message_chunk', `依頼${String(n)}`);
      replay('agent_message_chunk', `応答${String(n)}`);
      replay('user_message_chunk', '/compact');
      replay('agent_message_chunk', '圧縮に失敗');
    }
    const { text } = auto.manualHandoff();
    for (const n of [1, 2, 3, 4]) expect(text).toContain(`依頼${String(n)}`);
    expect(text).not.toContain('/compact');
  });

  it('前回の残量と履歴の残量では引き継がない', () => {
    const { auto, reply, usage } = setup();
    auto.begin('最初', false);
    usage(95);
    reply('結果');
    auto.finish(true, false);
    auto.begin('今回', false);
    auto.update({ sessionUpdate: 'usage_update', used: 99, size: 100 }, false, true);
    reply('結果');
    expect(auto.finish(true, true)).toBeUndefined();
  });

  it('準備中に設定を変更して元に戻しても、以前の引き継ぎは失効する', () => {
    const { auto, reply, usage } = setup();
    auto.begin('依頼', false);
    usage(95);
    reply('結果');
    const pending = auto.finish(true, true);
    expect(pending?.isCurrent()).toBe(true);
    auto.invalidateHandoff();
    auto.invalidateHandoff();
    expect(pending?.isCurrent()).toBe(false);
  });

  it('引き継ぎ文の本文を取り出し、提案設定を尊重する', () => {
    const { auto, reply } = setup();
    vi.mocked(readAutoHandoffBoundaryAction).mockReturnValueOnce('offer');
    auto.begin('引き継いで', false);
    reply(fenced);
    expect(auto.finish(true, true)).toMatchObject({ text: block, confirm: true });
  });

  it.each([
    '無効',
    '失敗',
    '割り込み',
    '転送直後',
    '履歴',
    '回答待ち',
    '質問の後に説明',
    '残量不明',
    '余裕あり',
  ])('%sでは引き継がない', (reason) => {
    const { auto, reply, usage } = setup();
    auto.begin('依頼', reason === '転送直後');
    usage(reason === '余裕あり' ? 79 : 85, reason === '残量不明' ? 0 : 100);
    if (reason === '割り込み') auto.interrupt();
    const answers: Record<string, string> = {
      回答待ち: '続けますか？',
      質問の後に説明: '進めてよいか？\n\n- 推奨: 進める。',
    };
    reply(answers[reason] ?? '応答', reason !== '履歴');
    expect(auto.finish(reason !== '失敗', reason !== '無効')).toBeUndefined();
  });
});

it('再開した会話の最初の依頼も引き継ぐが、古い引き継ぎ文では発火しない', () => {
  const { auto, reply, usage } = setup();
  auto.update(
    { sessionUpdate: 'user_message_chunk', content: { text: '最初の目的' } },
    false,
    true,
  );
  auto.update({ sessionUpdate: 'agent_message_chunk', content: { text: fenced } }, false, true);
  auto.begin('次の依頼', false);
  reply('進行中');
  expect(auto.finish(true, true)).toBeUndefined();
  auto.begin('続き', false);
  reply('進行中');
  usage(90);
  expect(auto.finish(true, true)?.text).toContain('最初の目的');
});

function settings() {
  const choice = (id: string) => ({ id, name: id, description: '' });
  return {
    sessionId: 'new',
    model: 'a',
    mode: 'default',
    models: [choice('a'), choice('b')],
    modes: [choice('default'), choice('plan')],
  };
}

it('引き継ぎ元と異なるモデルとモードを送信前に復元する', async () => {
  const state = settings();
  const request = vi.fn().mockResolvedValue({});
  const target = { model: 'b', mode: 'plan' };
  await restoreHandoffSettings({ request }, state, target);
  expect(request.mock.calls).toEqual([
    ['session/set_model', { sessionId: 'new', modelId: 'b' }],
    ['session/set_mode', { sessionId: 'new', modeId: 'plan' }],
  ]);
  expect(state).toMatchObject(target);
});

it('未対応のモードや設定失敗で代替モデルに切り替えない', async () => {
  const state = settings();
  const request = vi.fn().mockRejectedValue(new Error('unavailable'));
  await expect(
    restoreHandoffSettings({ request }, state, { model: 'b', mode: 'x' }),
  ).rejects.toThrow('利用できません');
  expect(request).not.toHaveBeenCalled();
  await expect(
    restoreHandoffSettings({ request }, state, { model: 'b', mode: 'plan' }),
  ).rejects.toThrow('unavailable');
  expect(request).toHaveBeenCalledOnce();
  expect(state.model).toBe('a');
});

it('自動がオフでも手動で抜粋を確認でき、新規送信後は古い確認を使えない', () => {
  const { auto, reply } = setup();
  expect(() => auto.manualHandoff()).toThrow('引き継ぐ会話がありません');
  auto.begin('依頼', false);
  reply('結果');
  expect(auto.finish(true, false)).toBeUndefined();
  const manual = auto.manualHandoff();
  expect(manual.confirm).toBe(true);
  expect(manual.text).toContain('依頼');
  expect(manual.text).toContain('結果');
  // Antigravityは依頼の範囲を照合しないため、終わっていたら止まるよう文で頼む（Issue #2735）
  expect(manual.text).toContain('止まってください');
  expect(manual.isCurrent()).toBe(true);
  auto.begin('別件', false);
  expect(manual.isCurrent()).toBe(false);
  reply(fenced);
  auto.finish(true, false);
  expect(auto.manualHandoff().text).toBe(block);
});

it('復元した会話も手動で引き継げる', () => {
  const { auto } = setup();
  auto.update({ sessionUpdate: 'user_message_chunk', content: { text: '元の依頼' } }, false, true);
  auto.update({ sessionUpdate: 'agent_message_chunk', content: { text: '結果' } }, false, true);
  expect(auto.manualHandoff().text).toContain('元の依頼');
});

it.each(['通常', '割り込み', 'ツール失敗', '質問'])(
  '%sの直後に待機指示を送れるか判定する',
  (scenario) => {
    const { auto, reply } = setup();
    auto.begin('依頼', false);
    if (scenario === '割り込み') auto.interrupt();
    if (scenario === 'ツール失敗')
      auto.update({ sessionUpdate: 'tool_call', status: 'failed' }, true);
    reply(scenario === '質問' ? '続けますか？' : '完了');
    auto.finish(true, false);
    expect(auto.canSendQueued).toBe(scenario === '通常');
  },
);

it('ゴールの判定先が未承認なら開始せず、承認後は判定結果で終了する', async () => {
  const { auto, sent, reply } = setup();
  const input = { ...plan, goal: { purpose: '目的', acceptanceCriteria: '条件' } };
  expect(() => auto.start(input)).toThrow('判定先');
  expect(sent).toEqual([]);
  const evaluate = vi.fn().mockResolvedValue({
    verdict: 'achieved',
    reason: '達成',
    evidence: [],
    gaps: [],
    nextFocus: '',
  });
  auto.start(input, { options: { evaluate }, advisor: undefined });
  reply('達成の証拠');
  auto.finish(true, true);
  await vi.waitFor(() => expect(auto.loop.getStatus().stopReason).toBe('done'));
  expect(evaluate).toHaveBeenCalledTimes(1);
  expect(evaluate.mock.calls[0]![0].goal).toEqual(input.goal);
  expect(sent).toEqual(['初回']);
});

it('ゴールループの判定に現在のターンのコマンド結果を重複なく渡す', async () => {
  const { auto, reply } = setup();
  const evaluate = vi.fn().mockResolvedValue({
    verdict: 'achieved',
    reason: '確認',
    evidence: [],
    gaps: [],
    nextFocus: '',
  });
  auto.start(
    { ...plan, goal: { purpose: '出力', acceptanceCriteria: 'ORANGE' } },
    { options: { evaluate }, advisor: undefined },
  );
  const event = {
    sessionUpdate: 'tool_call_update',
    name: 'run_command',
    kind: 'execute',
    status: 'completed',
    toolCallId: 'cmd',
    rawInput: { CommandLine: 'printf ORANGE' },
    rawOutput: { exit_code: 0, output: 'ORANGE' },
  };
  auto.update({ ...event, toolCallId: 'replayed' }, true, true);
  auto.update({ ...event, toolCallId: 'idle' }, false);
  auto.update({ ...event, toolCallId: 'textOnly', rawOutput: { output: 'exit 0' } }, true);
  auto.update({ ...event, toolCallId: 'tool', name: 'other' }, true);
  auto.update(event, true);
  auto.update(event, true);
  auto.update({ ...event, toolCallId: 'bad', rawOutput: { exit_code: 1, output: 'error' } }, true);
  reply('作業報告');
  auto.finish(true, true);
  await vi.waitFor(() => expect(auto.loop.getStatus().stopReason).toBe('done'));
  expect(evaluate.mock.calls[0]![0].evidence).toEqual([
    expect.objectContaining({ source: 'printf ORANGE', status: 'pass', detail: 'exit 0\nORANGE' }),
    expect.objectContaining({ status: 'fail', detail: 'exit 1\nerror' }),
    expect.objectContaining({ status: 'unknown', kind: 'worker-report' }),
  ]);
  auto.start(
    { ...plan, goal: { purpose: 'もう一度', acceptanceCriteria: 'ORANGE' } },
    { options: { evaluate }, advisor: undefined },
  );
  reply('再試行');
  auto.finish(true, true);
  await vi.waitFor(() => expect(auto.loop.getStatus().stopReason).toBe('done'));
  expect(evaluate.mock.calls[1]![0].evidence).toEqual([
    expect.objectContaining({ status: 'unknown' }),
  ]);
});
