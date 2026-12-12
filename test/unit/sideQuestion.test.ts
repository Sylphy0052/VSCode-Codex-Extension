import { describe, expect, it } from 'vitest';
import { buildSideQuestionForkParams } from '../../src/codex/sideQuestion';

describe('buildSideQuestionForkParams', () => {
  it('一時分岐では応答の履歴を省く（lastTurnIdは指定しない）', () => {
    expect(buildSideQuestionForkParams('th-1')).toEqual({
      threadId: 'th-1',
      ephemeral: true,
      excludeTurns: true,
    });
  });
});
