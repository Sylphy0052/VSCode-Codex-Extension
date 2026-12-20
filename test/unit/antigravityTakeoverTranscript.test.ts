import { describe, expect, it } from 'vitest';
import {
  APPROVAL_KIND,
  TOOL_KIND,
  TakeoverTranscript,
} from '../../src/antigravity/takeoverTranscript';

const text = (sessionUpdate: string, value: string) => ({
  sessionUpdate,
  content: { type: 'text', text: value },
});
const brief = (t: TakeoverTranscript) => t.items().map((i) => [i.kind, i.text]);

describe('交代の控え（Issue #2428）', () => {
  it('同じ話者の続きの断片は1つの発言にまとめ、話者が替われば分ける', () => {
    const t = new TakeoverTranscript();
    t.update(text('user_message_chunk', 'こん'));
    t.update(text('user_message_chunk', 'にちは'));
    t.update(text('agent_message_chunk', 'は'));
    t.update(text('agent_message_chunk', 'い'));
    expect(brief(t)).toEqual([
      ['userMessage', 'こんにちは'],
      ['agentMessage', 'はい'],
    ]);
  });

  it('テキストでない内容と空の断片は控えない', () => {
    const t = new TakeoverTranscript();
    t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'image' } });
    t.update(text('agent_message_chunk', ''));
    t.update({ sessionUpdate: 'plan' });
    expect(t.items()).toEqual([]);
  });

  it('ツールは1回だけ控え、挟まれたら発言を分ける', () => {
    const t = new TakeoverTranscript();
    t.update(text('agent_message_chunk', 'a'));
    t.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: '読む' });
    t.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', title: '読む' });
    t.update(text('agent_message_chunk', 'b'));
    expect(brief(t)).toEqual([
      ['agentMessage', 'a'],
      [TOOL_KIND, '読む'],
      ['agentMessage', 'b'],
    ]);
  });

  it('IDの無いツールの更新は、そのたびに控える', () => {
    const t = new TakeoverTranscript();
    t.update({ sessionUpdate: 'tool_call', title: 'x' });
    t.update({ sessionUpdate: 'tool_call', title: 'x' });
    expect(t.items().filter((i) => i.kind === TOOL_KIND)).toHaveLength(2);
  });

  it('送った指示と承認の要求を控え、承認の後の断片は新しい発言になる', () => {
    const t = new TakeoverTranscript();
    t.sent('指示');
    t.update(text('user_message_chunk', '続き'));
    t.approval('書き込み');
    t.update(text('user_message_chunk', 'また'));
    expect(brief(t)).toEqual([
      ['userMessage', '指示続き'],
      [APPROVAL_KIND, '書き込み'],
      ['userMessage', 'また'],
    ]);
  });

  it('控えは順番のIDを持ち、表示用の余分な値を持たない', () => {
    const t = new TakeoverTranscript();
    t.sent('a');
    t.approval('b');
    expect(t.items()).toEqual([
      {
        id: '0',
        kind: 'userMessage',
        text: 'a',
        detail: '',
        status: undefined,
        turnId: undefined,
        diffs: [],
      },
      {
        id: '1',
        kind: APPROVAL_KIND,
        text: 'b',
        detail: '',
        status: undefined,
        turnId: undefined,
        diffs: [],
      },
    ]);
  });

  it('1項目は20000文字までで、溢れた分は捨てる', () => {
    const t = new TakeoverTranscript();
    t.sent('x'.repeat(20_001));
    t.update(text('agent_message_chunk', 'y'.repeat(15_000)));
    t.update(text('agent_message_chunk', 'y'.repeat(15_000)));
    const [a, b] = t.items();
    expect(a?.text).toHaveLength(20_000);
    expect(b?.text).toHaveLength(20_000);
  });

  it('400件を超えても、最初の指示と直近の399件を残す', () => {
    const t = new TakeoverTranscript();
    t.sent('最初');
    for (let i = 1; i <= 450; i += 1) t.approval(`a${String(i)}`);
    const items = t.items();
    expect(items).toHaveLength(400);
    expect(items[0]?.text).toBe('最初');
    expect(items[1]?.text).toBe('a52');
    expect(items.at(-1)?.text).toBe('a450');
  });
});
