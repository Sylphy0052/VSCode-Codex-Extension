import { describe, expect, it } from 'vitest';

import { parseDiscussToolArgs } from '../../src/orchestrator/messaging';

const base = {
  topic: '議題',
  participants: [{ to: 'session:codex:w:a' }, { to: 'session:claude:w:b', share: 'statements' }],
  chair: 'session:codex:w:a',
};

describe('parseDiscussToolArgs', () => {
  it('shareの既定はsummaryで、roundLimitは省略できる', () => {
    expect(parseDiscussToolArgs(base)).toEqual({
      ok: true,
      value: {
        topic: '議題',
        participants: [
          { to: 'session:codex:w:a', share: 'summary' },
          { to: 'session:claude:w:b', share: 'statements' },
        ],
        chair: 'session:codex:w:a',
        roundLimit: undefined,
      },
    });
  });

  it.each([
    ['topicが空', { topic: '  ' }],
    ['topicが文字列でない', { topic: 5 }],
    ['chairが空', { chair: '' }],
    ['participantsが配列でない', { participants: 'x' }],
    ['participantsにtoが無い', { participants: [{}] }],
    ['participantsの要素がオブジェクトでない', { participants: ['x'] }],
    ['shareが不正', { participants: [{ to: 'a', share: 'all' }] }],
    ['roundLimitが小数', { roundLimit: 1.5 }],
    ['roundLimitが文字列', { roundLimit: '2' }],
  ])('%sは拒否する', (_name, over) => {
    expect(parseDiscussToolArgs({ ...base, ...over }).ok).toBe(false);
  });
});
