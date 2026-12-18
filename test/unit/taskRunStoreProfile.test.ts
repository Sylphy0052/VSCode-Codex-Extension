import { describe, expect, it } from 'vitest';
import { TaskRunStore } from '../../src/orchestrator/taskRunStore';
import type { MementoLike } from '../../src/util/memento';
import { FIXTURE_NOW, makeRun } from '../helpers/taskRunFixture';

function createMemento(): MementoLike {
  const data = new Map<string, unknown>();
  return {
    get: <T>(key: string, defaultValue: T): T =>
      data.has(key) ? (data.get(key) as T) : defaultValue,
    update: (key: string, value: unknown) => {
      data.set(key, value);
      return Promise.resolve();
    },
  };
}

describe('TaskRunStore.countUnfinishedWithProfile（Issue #2427）', () => {
  it('そのプロファイルを使う、終わっていないrun（中断中を含む）だけを数える', async () => {
    const store = new TaskRunStore(createMemento());
    await store.update('r1', () => ({ ...makeRun([]), runId: 'r1', profileId: 'p1' }));
    await store.update('r2', () => ({
      ...makeRun([]),
      runId: 'r2',
      profileId: 'p1',
      suspendedAt: FIXTURE_NOW.toISOString(),
    }));
    await store.update('r3', () => ({
      ...makeRun([]),
      runId: 'r3',
      profileId: 'p1',
      finishedAt: FIXTURE_NOW.toISOString(),
    }));
    await store.update('r4', () => ({ ...makeRun([]), runId: 'r4', profileId: 'p2' }));
    await store.update('r5', () => ({ ...makeRun([]), runId: 'r5' }));

    expect(store.countUnfinishedWithProfile('p1')).toBe(2);
    expect(store.countUnfinishedWithProfile('p2')).toBe(1);
    expect(store.countUnfinishedWithProfile('none')).toBe(0);
  });
});
