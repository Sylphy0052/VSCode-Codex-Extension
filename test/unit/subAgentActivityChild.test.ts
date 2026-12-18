import { describe, expect, it } from 'vitest';
import type { ChatItem } from '../../src/appserver/chatState';
import { isToolTurnKind } from '../../src/provider/childHistory';
import { childRefsOf } from '../../src/view/chatManagerBase';

/** Codexの`subAgentActivity`を子の一覧へ載せる（Issue #2438）。 */

function activity(status: string | undefined, id = 'sa_1'): ChatItem {
  return {
    id,
    kind: 'subAgentActivity',
    text: 'エージェントスレッド: child_1',
    detail: 'worker',
    status,
    turnId: undefined,
    diffs: [],
    agents: [{ threadId: 'child_1', status }],
  };
}

describe('subAgentActivityの子の印', () => {
  it.each([
    ['started', 'running'],
    ['completed', 'completed'],
    ['interrupted', 'stopped'],
  ])('%sは%sになる', (kind, expected) => {
    expect(childRefsOf(activity(kind))).toEqual([
      { id: 'child_1', eventId: 'sa_1', root: true, status: expected },
    ]);
  });

  it('interactedは状態を持たせず、直前の状態を変えない', () => {
    const refs = childRefsOf(activity('interacted'));
    expect(refs).toEqual([{ id: 'child_1', eventId: 'sa_1', root: true }]);
    expect(refs?.[0]).not.toHaveProperty('status');
  });

  it('子のIDが無ければ載せない', () => {
    expect(childRefsOf({ ...activity('started'), agents: [] })).toBeUndefined();
  });

  it('実行時間の集計の対象（ツール扱い）にはしない', () => {
    expect(isToolTurnKind(activity('started'))).toBe(false);
    expect(isToolTurnKind({ kind: 'commandExecution' })).toBe(true);
  });
});
