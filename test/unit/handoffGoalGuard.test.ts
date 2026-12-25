import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REFLEX_STATE_LIMIT } from '../../src/reflex/reflexJudge';
import { initialChatState, type ChatItem, type ChatState } from '../../src/appserver/chatState';
import {
  decideHandoffGoal,
  finalMessageSinceLastInstruction,
  handoffGoalWaitInterrupted,
  passesHandoffGoalGuard,
  renderHandoffGoalState,
  type HandoffGoalGuardInput,
} from '../../src/view/handoffGoalGuard';
import { sendRecordedAutoPrompt } from '../../src/view/handoffLineage';
import { REFLEX_TIMEOUT, reflexAnswers, reflexStub, type ReflexStub } from '../helpers/reflexStub';

/**
 * 自動引き継ぎの直前に、残りの作業が利用者の依頼の中にあるかを確かめる（Issue #2735）。
 */

const item = (kind: ChatItem['kind'], text: string): ChatItem => ({
  id: `${kind}-${text}`,
  kind,
  text,
  detail: '',
  status: undefined,
  turnId: undefined,
  diffs: [],
});

const stateOf = (overrides: Partial<ChatState> = {}): ChatState => ({
  ...initialChatState,
  autoHandoff: true,
  turnCompletionSeq: 1,
  items: [item('userMessage', '一覧画面を作って'), item('agentMessage', '半分まで作りました')],
  ...overrides,
});

const said = (text: string, before?: string) => ({ text, before });

describe('decideHandoffGoal', () => {
  it.each([
    [{ 続き: 0.5, 完了: 0.5, 逸脱: 0 }, undefined],
    [{ 続き: 0.49, 完了: 0.3, 逸脱: 0.21 }, 'done'],
    [{ 続き: 0.4, 完了: 0.2, 逸脱: 0.4 }, 'drifted'],
    [{}, 'done'],
  ])('%oなら%s', (probabilities, expected) => {
    expect(decideHandoffGoal(probabilities)).toBe(expected);
  });
});

describe('renderHandoffGoalState', () => {
  const base = { incomplete: false, openingMessage: undefined, finalMessage: '最終応答' };

  it('最初の依頼とその後の指示を、最終応答まで古い順に並べる', () => {
    const texts = ['最初の依頼', '指示A', '指示B', '指示C', '指示D', '指示E'];
    const text = renderHandoffGoalState({ ...base, utterances: texts.map((t) => said(t)) })!;
    const order = [...texts, '最終応答'].map((t) => text.lastIndexOf(t));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[0]).toBeGreaterThan(0);
  });

  it('指示が長く続いても最初の依頼と新しい指示を残し、判定の上限に収める', () => {
    const long = (name: string) => said(`${name}${'あ'.repeat(3000)}${name}の制約`);
    const text = renderHandoffGoalState({
      ...base,
      incomplete: true,
      openingMessage: 'い'.repeat(5000),
      // 新しい側の短い指示が、合計の上限いっぱいまで入る並び
      utterances: [...['最初', '古い', '中間', '最新'].map(long), said('か'.repeat(490))],
      finalMessage: 'う'.repeat(20_000),
      loopRequest: 'え'.repeat(5000),
      nextPrompt: 'お'.repeat(5000),
    })!;
    // 範囲を決める制約は長い依頼の末尾に書かれることがある
    expect(text).toContain('最初の制約');
    expect(text).toContain('最新の制約');
    expect(text).not.toContain('古いの制約');
    expect([...text].length).toBeLessThanOrEqual(REFLEX_STATE_LIMIT);
  });

  it('短い返答にだけ、直前の応答を添える', () => {
    const text = renderHandoffGoalState({
      ...base,
      utterances: [said('依頼'), said('はい', '保存も直しますか'), said('長'.repeat(61), '別の話')],
    });
    expect(text).toContain('保存も直しますか');
    expect(text).not.toContain('別の話');
  });

  it('長い最終応答は、次の作業が書かれる末尾を残す', () => {
    const text = renderHandoffGoalState({
      ...base,
      utterances: [said('依頼')],
      finalMessage: `冒頭${'あ'.repeat(9000)}次は検証`,
    });
    expect(text).toContain('次は検証');
    expect(text).not.toContain('冒頭');
  });

  it('人の発話が無ければ、人の依頼ではないと断って最初の発言を使う', () => {
    const text = renderHandoffGoalState({ ...base, utterances: [], openingMessage: '工程の指示' });
    expect(text).toContain('工程の指示');
    expect(text).toContain('人の依頼の記録が無い');
  });

  it('依頼に当たるものが無ければ組み立てない', () => {
    expect(renderHandoffGoalState({ ...base, utterances: [] })).toBeUndefined();
  });

  it('世代の欠落と、引き継ぎ先へ渡す指示を載せる', () => {
    const text = renderHandoffGoalState({
      ...base,
      incomplete: true,
      utterances: [said('依頼')],
      nextPrompt: '次: #10を実装',
    });
    expect(text).toContain('記録が欠けている');
    expect(text).toContain('次: #10を実装');
  });

  it('引き継ぎ文を貼って始めた会話では、後の短い返答だけを最初の依頼にしない', () => {
    const material = {
      ...base,
      openingMessage: '# 継続 作業: 一覧画面の実装',
      utterances: [said('続けて')],
    };
    expect(renderHandoffGoalState({ ...material, incomplete: true })).toContain('一覧画面の実装');
    expect(renderHandoffGoalState({ ...material, incomplete: false })).not.toContain(
      '一覧画面の実装',
    );
  });

  it('人の発話が無くても、動いているループの設定があれば依頼として使う', () => {
    const text = renderHandoffGoalState({ ...base, utterances: [], loopRequest: '目的: 全話' });
    expect(text).toContain('目的: 全話');
  });
});

describe('finalMessageSinceLastInstruction', () => {
  it('最後の指示より後の応答だけを返す', () => {
    const items = [
      item('userMessage', '依頼'),
      item('agentMessage', '古い応答'),
      item('userMessage', '次の指示'),
      item('agentMessage', '途中経過'),
      item('agentMessage', '結果'),
    ];
    expect(finalMessageSinceLastInstruction({ items })).toBe('途中経過\n\n結果');
    expect(finalMessageSinceLastInstruction({ items: items.slice(0, 3) })).toBe('');
  });

  it.each(['hookFeedback', 'peerMessage'])(
    '%sでは区切らず、前後の応答をつなげて返す（Issue #2833）',
    (kind) => {
      const items = [
        item('userMessage', '依頼'),
        item('agentMessage', '結果'),
        item(kind, '根拠を添えて'),
        item('agentMessage', '根拠'),
      ];
      expect(finalMessageSinceLastInstruction({ items })).toBe('結果\n\n根拠');
    },
  );
});

describe('handoffGoalWaitInterrupted', () => {
  const check = (
    state: Partial<ChatState>,
    options: { disposed?: boolean; continuesByItself?: boolean; hasUserSent?: boolean } = {},
  ): boolean =>
    handoffGoalWaitInterrupted({
      disposed: options.disposed ?? false,
      continuesByItself: options.continuesByItself ?? false,
      hasUserSent: options.hasUserSent ?? false,
      startedSeq: 1,
      state: stateOf(state),
    });

  it('何も変わらなければ続ける', () => {
    expect(check({})).toBe(false);
  });

  it('タブを閉じたか、自動引き継ぎをOFFにしたら取りやめる', () => {
    expect(check({}, { disposed: true })).toBe(true);
    expect(check({ autoHandoff: false })).toBe(true);
  });

  it.each([{ busy: true }, { turnCompletionSeq: 2 }])(
    '%oは、利用者が次を送った会話なら取りやめ、自動で続く会話なら続ける',
    (state) => {
      expect(check(state)).toBe(true);
      expect(check(state, { continuesByItself: true })).toBe(false);
    },
  );

  it('利用者が指示を送ったら、まだ応答中でなくても、自動で続く会話でも取りやめる（Issue #2858）', () => {
    expect(check({}, { hasUserSent: true })).toBe(true);
    expect(check({}, { hasUserSent: true, continuesByItself: true })).toBe(true);
  });

  it('自動で続く会話でも、承認か質問が残れば取りやめる', () => {
    const waiting = [{}] as never;
    expect(check({ approvals: waiting }, { continuesByItself: true })).toBe(true);
    expect(check({ prompts: waiting }, { continuesByItself: true })).toBe(true);
  });
});

describe('passesHandoffGoalGuard', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'handoff-goal-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const answer = (続き: number, 完了: number, 逸脱: number) =>
    reflexAnswers({ probs: { 続き, 完了, 逸脱 } });

  async function transcript(name: string, messages: readonly string[]): Promise<string> {
    const path = join(dir, `${name}.jsonl`);
    const timestamp = new Date().toISOString();
    await writeFile(
      path,
      messages
        .map((content) => JSON.stringify({ type: 'user', timestamp, message: { content } }))
        .join('\n'),
    );
    return path;
  }

  async function run(
    stub: ReflexStub,
    overrides: Partial<HandoffGoalGuardInput> = {},
  ): Promise<{ passed: boolean; notes: string[] }> {
    const notes: string[] = [];
    const path = await transcript('default', ['一覧画面を作って']);
    const passed = await passesHandoffGoalGuard({
      provider: 'claude',
      storageDir: dir,
      sessionId: 's',
      trigger: { kind: 'compactBoundary' },
      nextPrompt: undefined,
      loopRequest: undefined,
      instructions: [],
      deps: stub.deps,
      resolveTranscriptPath: async () => path,
      getState: () => stateOf(),
      isDisposed: () => false,
      continuesByItself: () => false,
      hasUserSent: () => false,
      trace: { info: () => undefined, warn: () => undefined },
      note: (text) => void notes.push(text),
      ...overrides,
    });
    return { passed, notes };
  }

  it('依頼の続きなら通し、会話には何も出さない', async () => {
    const stub = reflexStub(answer(0.9, 0.05, 0.05));
    expect(await run(stub)).toEqual({ passed: true, notes: [] });
    expect(stub.prompts).toHaveLength(1);
    expect(stub.prompts[0]).toContain('一覧画面を作って');
    expect(stub.prompts[0]).toContain('半分まで作りました');
  });

  it('続きと答えが出ても、待つ間に利用者が指示を送っていれば通さない（Issue #2858）', async () => {
    let hasSent = false;
    const { passed, notes } = await run(reflexStub(answer(0.9, 0.05, 0.05)), {
      hasUserSent: () => hasSent,
      resolveTranscriptPath: async () => {
        hasSent = true;
        return transcript('sent', ['一覧画面を作って']);
      },
    });
    expect({ passed, notes }).toEqual({ passed: false, notes: [] });
  });

  it.each([
    ['完了', answer(0.1, 0.8, 0.1), '頼まれた作業が終わっている'],
    ['逸脱', answer(0.1, 0.1, 0.8), '頼まれた内容から外れている'],
    ['時間切れ', REFLEX_TIMEOUT, '確かめられなかった'],
    ['例外', new Error('起動できない'), '確かめられなかった'],
  ])('%sなら止め、理由と続け方を1回だけ出す', async (_name, outcome, reason) => {
    const { passed, notes } = await run(reflexStub(outcome));
    expect(passed).toBe(false);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(reason);
    expect(notes[0]).toContain('引き継ぎボタン');
  });

  it.each<[string, Partial<HandoffGoalGuardInput>]>([
    ['記録の置き場所', { storageDir: undefined }],
    ['会話の記録', { resolveTranscriptPath: async () => undefined }],
    ['読める会話の記録', { resolveTranscriptPath: async () => '/nonexistent/x.jsonl' }],
    ['最終応答', { getState: () => stateOf({ items: [item('userMessage', '依頼')] }) }],
    [
      '例外なく解決できる記録',
      { resolveTranscriptPath: () => Promise.reject(new Error('disk error')) },
    ],
  ])('%sが無ければ、判定へ送らずに止める', async (_name, overrides) => {
    const stub = reflexStub(answer(1, 0, 0));
    const { passed, notes } = await run(stub, overrides);
    expect(passed).toBe(false);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('確かめられなかった');
    expect(stub.prompts).toHaveLength(0);
  });

  it('画像だけの発言で始まった会話では、最初の依頼が残っていないと断る', async () => {
    const items = [
      item('userMessage', ''),
      item('agentMessage', '直しますか'),
      item('userMessage', '一覧画面を作って'),
      item('agentMessage', '半分まで作りました'),
    ];
    const stub = reflexStub(answer(0.9, 0.1, 0));
    await run(stub, { getState: () => stateOf({ items }) });
    expect(stub.prompts[0]).toContain('記録が欠けている');
  });

  it('自動送信した文は人の依頼に数えず、ループの設定を依頼として足す', async () => {
    await sendRecordedAutoPrompt(dir, 's', '次の話を自動で書いて', () => undefined);
    const path = await transcript('loop', ['第1話を書いて', '次の話を自動で書いて']);
    const stub = reflexStub(answer(0.9, 0.1, 0));
    await run(stub, {
      resolveTranscriptPath: async () => path,
      loopRequest: '終了条件: 20話完了',
    });
    expect(stub.prompts[0]).toContain('第1話を書いて');
    expect(stub.prompts[0]).not.toContain('次の話を自動で書いて');
    expect(stub.prompts[0]).toContain('終了条件: 20話完了');
  });

  it.each([
    ['続き', answer(0.9, 0.05, 0.05)],
    ['完了', answer(0.05, 0.9, 0.05)],
  ])(
    '判定が%sでも、待つ間に利用者が次を送っていれば、何も出さずに取りやめる',
    async (_, outcome) => {
      const getState = vi
        .fn<() => ChatState>()
        .mockReturnValueOnce(stateOf())
        .mockReturnValue(stateOf({ busy: true }));
      expect(await run(reflexStub(outcome), { getState })).toEqual({ passed: false, notes: [] });
    },
  );
});
