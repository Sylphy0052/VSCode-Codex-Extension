import { describe, expect, it, vi } from 'vitest';
import { initialChatState, type ChatItem, type ChatState } from '../../src/appserver/chatState';
import type { ReflexJudgeDeps } from '../../src/reflex/reflexJudge';
import {
  judgeOrdinaryChatCloseHint,
  ordinaryChatCloseHintMaterial,
} from '../../src/view/ordinaryChatCloseHint';

function item(kind: string, id: string, fields: Partial<ChatItem> = {}): ChatItem {
  return {
    id,
    kind,
    text: '',
    detail: '',
    status: undefined,
    turnId: 'current',
    diffs: [],
    ...fields,
  };
}

const request = item('userMessage', 'request', { text: '変更を実装して' });
const reply = item('agentMessage', 'reply', { text: '変更を実装しました。' });
const completedPlan = item('plan', 'plan:current', { planCompleted: true, text: '変更を実装する' });

function stateWith(...items: ChatItem[]): ChatState {
  return { ...initialChatState, items };
}

describe('ordinaryChatCloseHintMaterial', () => {
  it('Codexの現在ターンで完了した計画を採用し、最終応答だけや以前の計画では判定しない', () => {
    expect(
      ordinaryChatCloseHintMaterial(stateWith(request, completedPlan, reply), 'codex'),
    ).toContain('"completedPlan":"変更を実装する"');
    expect(ordinaryChatCloseHintMaterial(stateWith(request, reply), 'codex')).toBeUndefined();
    expect(
      ordinaryChatCloseHintMaterial(
        stateWith({ ...completedPlan, id: 'plan:previous', turnId: 'previous' }, request, reply),
        'codex',
      ),
    ).toBeUndefined();
  });

  it.each([
    { kind: 'commandExecution', status: 'exit 1' },
    { kind: 'commandExecution', status: 'completed' },
    { kind: 'mcpToolCall', status: undefined },
  ])('結果の成功が未確認ならCodexの完了計画があっても抑止する（$kind / $status）', (tool) => {
    const state = stateWith(request, completedPlan, item(tool.kind, 'tool', tool), reply);
    expect(ordinaryChatCloseHintMaterial(state, 'codex')).toBeUndefined();
  });

  it('Claude Codeでは現在ターンの全完了TODOを採用し、以前のTODOでは判定しない', () => {
    const todos = [{ content: '実装', activeForm: '実装中', status: 'completed' }];
    const previous = { ...request, id: 'previous', turnId: undefined };
    const state = {
      ...stateWith(
        previous,
        request,
        item('commandExecution', 'tool', { status: 'completed' }),
        reply,
      ),
      todos,
      todoHistory: [{ todos, turnIndex: 1 }],
    };
    expect(ordinaryChatCloseHintMaterial(state, 'claude')).toContain('"completedPlan":["実装"]');
    expect(
      ordinaryChatCloseHintMaterial({ ...state, todoHistory: [{ todos, turnIndex: 0 }] }, 'claude'),
    ).toBeUndefined();
  });

  it('利用者の完了報告を照合する際に、直近2ターンより古い会話の本文を渡さない', () => {
    const state = stateWith(
      item('userMessage', 'old-request', { text: '以前の依頼本文', turnId: 'old' }),
      item('agentMessage', 'old-reply', { text: '以前の応答本文', turnId: 'old' }),
      item('userMessage', 'previous-request', { text: '残作業は？', turnId: 'previous' }),
      item('agentMessage', 'previous-reply', {
        text: '実機確認が残っています。',
        turnId: 'previous',
      }),
      { ...request, text: '実機確認もした' },
      { ...reply, text: '残作業はすべて完了しました。' },
    );
    const material = ordinaryChatCloseHintMaterial(state, 'codex');
    expect(material).toContain('"hasEarlierMessages":true');
    expect(material).toContain('"userMentionedCompletion":true');
    expect(material).toContain('実機確認が残っています。');
    expect(material).not.toContain('以前の依頼本文');
    expect(material).not.toContain('以前の応答本文');
  });
});

describe('judgeOrdinaryChatCloseHint', () => {
  it.each([
    [0.9, true],
    [0.6, false],
    [0.1, false],
  ])('完了確率%sを表示基準0.7と照合する', async (probability, expected) => {
    const deps: ReflexJudgeDeps = {
      provider: 'codex',
      conversationInference: 'cloud',
      executable: 'codex',
      logWarn: vi.fn(),
      run: async () => ({
        ok: true,
        text: JSON.stringify({
          answers: [
            {
              id: 'q1',
              probs: { 残作業なし: probability, 未完了または確認できない: 1 - probability },
            },
          ],
        }),
      }),
    };
    await expect(judgeOrdinaryChatCloseHint(deps, '{}', 0.7)).resolves.toBe(expected);
  });
});
