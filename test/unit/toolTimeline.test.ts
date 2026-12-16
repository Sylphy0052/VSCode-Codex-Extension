import { describe, expect, it } from 'vitest';

import {
  MAX_TRACKED_TOOL_CALLS,
  ToolTimeline,
  type ToolTimelineState,
} from '../../src/chat/toolTimeline';

type Item = ToolTimelineState['items'][number];
type Approval = ToolTimelineState['approvals'][number];
type Prompt = ToolTimelineState['prompts'][number];

const state = (
  items: Item[],
  approvals: Approval[] = [],
  prompts: Prompt[] = [],
): ToolTimelineState => ({ items, approvals, prompts });

describe('ToolTimeline', () => {
  it('実行中から終了への変化と承認待ちを記録する', () => {
    const t = new ToolTimeline();
    t.observe(state([]), 0);
    t.observe(state([{ id: 'c1', kind: 'commandExecution', status: 'inProgress' }]), 0);
    t.observe(
      state(
        [{ id: 'c1', kind: 'commandExecution', status: 'inProgress' }],
        [{ requestId: 1, itemId: undefined, toolItemId: 'c1' }],
      ),
      2000,
    );
    t.observe(state([{ id: 'c1', kind: 'commandExecution', status: 'inProgress' }]), 5000);
    t.observe(state([{ id: 'c1', kind: 'commandExecution', status: 'completed' }]), 10_000);
    const r = t.timingFor('c1', 10_000);
    expect(r?.activeMs).toBe(7000);
    expect(r?.waitingMs).toBe(3000);
    expect(r?.partial).toBe(false);
  });

  it('Claude Codeの running も実行中とみなす', () => {
    const t = new ToolTimeline();
    t.observe(state([]), 0);
    t.observe(state([{ id: 'c1', kind: 'commandExecution', status: 'running' }]), 1000);
    t.observe(state([{ id: 'c1', kind: 'commandExecution', status: 'exit 0' }]), 4000);
    expect(t.timingFor('c1', 4000)?.activeMs).toBe(3000);
  });

  it('初回の観測で既に実行中・終了済みの項目は記録しない', () => {
    const t = new ToolTimeline();
    t.observe(
      state([
        { id: 'old', kind: 'commandExecution', status: 'inProgress' },
        { id: 'done', kind: 'commandExecution', status: 'completed' },
      ]),
      0,
    );
    t.observe(state([{ id: 'old', kind: 'commandExecution', status: 'completed' }]), 1000);
    expect(t.timingFor('old', 1000)).toBeUndefined();
    expect(t.timingFor('done', 1000)).toBeUndefined();
  });

  it('結び付く手掛かりが無い待機は、実行中が1つだけならそれへ帰属させる', () => {
    const t = new ToolTimeline();
    t.observe(state([]), 0);
    t.observe(state([{ id: 'c1', kind: 'commandExecution', status: 'running' }]), 0);
    t.observe(
      state(
        [{ id: 'c1', kind: 'commandExecution', status: 'running' }],
        [],
        [{ requestId: 'q', blocking: true }],
      ),
      1000,
    );
    t.observe(state([{ id: 'c1', kind: 'commandExecution', status: 'running' }]), 3000);
    t.observe(state([{ id: 'c1', kind: 'commandExecution', status: 'completed' }]), 5000);
    expect(t.timingFor('c1', 5000)?.waitingMs).toBe(2000);
    expect(t.summary(5000).unattributedWaitingMs).toBe(0);
  });

  it('実行中が2つ以上なら帰属不明の待機として数える', () => {
    const t = new ToolTimeline();
    t.observe(state([]), 0);
    const running = [
      { id: 'a', kind: 'commandExecution', status: 'inProgress' },
      { id: 'b', kind: 'commandExecution', status: 'inProgress' },
    ];
    t.observe(state(running), 0);
    t.observe(state(running, [{ requestId: 7, itemId: undefined }]), 1000);
    t.observe(state(running), 4000);
    expect(t.timingFor('a', 4000)?.waitingMs).toBe(0);
    expect(t.summary(4000).unattributedWaitingMs).toBe(3000);
  });

  it('ファイル変更の承認は既存の itemId で結び付ける', () => {
    const t = new ToolTimeline();
    t.observe(state([]), 0);
    const running = [
      { id: 'f1', kind: 'commandExecution', status: 'inProgress' },
      { id: 'c2', kind: 'commandExecution', status: 'inProgress' },
    ];
    t.observe(state(running), 0);
    t.observe(state(running, [{ requestId: 2, itemId: 'f1' }]), 1000);
    t.observe(state(running), 2500);
    expect(t.timingFor('f1', 2500)?.waitingMs).toBe(1500);
  });

  it('ブロックしない質問は待機に数えない', () => {
    const t = new ToolTimeline();
    t.observe(state([]), 0);
    t.observe(state([{ id: 'c1', kind: 'commandExecution', status: 'running' }]), 0);
    t.observe(
      state(
        [{ id: 'c1', kind: 'commandExecution', status: 'running' }],
        [],
        [{ requestId: 'q', blocking: false }],
      ),
      1000,
    );
    t.observe(state([{ id: 'c1', kind: 'commandExecution', status: 'completed' }]), 3000);
    expect(t.timingFor('c1', 3000)?.waitingMs).toBe(0);
  });

  it('終了を見ないまま項目が消えたら未確定', () => {
    const t = new ToolTimeline();
    t.observe(state([]), 0);
    t.observe(state([{ id: 'c1', kind: 'commandExecution', status: 'running' }]), 0);
    t.observe(state([]), 1000);
    const r = t.timingFor('c1', 1000);
    expect(r?.activeMs).toBeUndefined();
    expect(r?.partial).toBe(true);
  });

  it('上限を超えたら古い呼び出しから捨てる', () => {
    const t = new ToolTimeline();
    t.observe(state([]), 0);
    for (let i = 0; i <= MAX_TRACKED_TOOL_CALLS; i += 1) {
      t.observe(state([{ id: `c${i}`, kind: 'commandExecution', status: 'running' }]), i);
    }
    expect(t.timingFor('c0', 0)).toBeUndefined();
    expect(t.timingFor(`c${MAX_TRACKED_TOOL_CALLS}`, 0)).toBeDefined();
  });

  it('集計は経過時間と延べ時間を分ける', () => {
    const t = new ToolTimeline();
    t.observe(state([]), 0);
    t.observe(state([{ id: 'a', kind: 'commandExecution', status: 'running' }]), 0);
    t.observe(
      state([
        { id: 'a', kind: 'commandExecution', status: 'running' },
        { id: 'b', kind: 'commandExecution', status: 'running' },
      ]),
      2000,
    );
    t.observe(
      state([
        { id: 'a', kind: 'commandExecution', status: 'completed' },
        { id: 'b', kind: 'commandExecution', status: 'running' },
      ]),
      6000,
    );
    t.observe(
      state([
        { id: 'a', kind: 'commandExecution', status: 'completed' },
        { id: 'b', kind: 'commandExecution', status: 'completed' },
      ]),
      8000,
    );
    const s = t.summary(8000);
    expect(s.elapsedMs).toBe(8000);
    expect(s.totalMs).toBe(12_000);
  });
});

describe('ToolTimeline の記録対象', () => {
  it('ツールでない項目は記録せず、待機の帰属先にもしない', () => {
    const t = new ToolTimeline((item) => item.kind === 'commandExecution');
    t.observe(state([]), 0);
    const items = [
      { id: 'm1', kind: 'agentMessage', status: 'inProgress' },
      { id: 'c1', kind: 'commandExecution', status: 'inProgress' },
    ];
    t.observe(state(items), 0);
    t.observe(state(items, [{ requestId: 1, itemId: undefined }]), 1000);
    t.observe(state(items), 3000);
    expect(t.timingFor('m1', 3000)).toBeUndefined();
    expect(t.timingFor('c1', 3000)?.waitingMs).toBe(2000);
  });
});

describe('ToolTimeline の帰属と記録の整理', () => {
  const cmd = (id: string, status: string) => ({ id, kind: 'commandExecution', status });

  it('手掛かりの呼び出しを記録していなければ、別の実行中へ付けず帰属不明にする', () => {
    const t = new ToolTimeline();
    t.observe(state([cmd('old', 'inProgress')]), 0);
    t.observe(state([cmd('old', 'inProgress'), cmd('c1', 'inProgress')]), 0);
    t.observe(
      state(
        [cmd('old', 'inProgress'), cmd('c1', 'inProgress')],
        [{ requestId: 1, itemId: undefined, toolItemId: 'old' }],
      ),
      1000,
    );
    t.observe(state([cmd('old', 'inProgress'), cmd('c1', 'inProgress')]), 3000);
    expect(t.timingFor('c1', 3000)?.waitingMs).toBe(0);
    expect(t.summary(3000).unattributedWaitingMs).toBe(2000);
  });

  it('上限で捨てた呼び出しに終わりだけの記録を作り直さない', () => {
    const t = new ToolTimeline();
    t.observe(state([]), 0);
    t.observe(state([cmd('c0', 'inProgress')]), 0);
    t.observe(
      state([cmd('c0', 'inProgress')], [{ requestId: 1, itemId: undefined, toolItemId: 'c0' }]),
      1,
    );
    for (let i = 1; i <= MAX_TRACKED_TOOL_CALLS; i += 1) {
      t.observe(
        state(
          [cmd(`c${i}`, 'inProgress')],
          [{ requestId: 1, itemId: undefined, toolItemId: 'c0' }],
        ),
        i + 1,
      );
    }
    expect(t.timingFor('c0', 0)).toBeUndefined();
    t.observe(state([]), 1000);
    expect(t.timingFor('c0', 1000)).toBeUndefined();
    expect(t.timingFor('c1', 1000)).toBeDefined();
  });

  it('同じidが別の呼び出しに使い回されたら前の記録を捨てる', () => {
    const t = new ToolTimeline();
    t.observe(state([]), 0);
    t.observe(state([cmd('c1', 'inProgress')]), 0);
    t.observe(state([cmd('c1', 'completed')]), 5000);
    t.observe(state([]), 6000);
    t.observe(state([cmd('c1', 'inProgress')]), 7000);
    t.observe(state([cmd('c1', 'completed')]), 8000);
    expect(t.timingFor('c1', 8000)?.activeMs).toBe(1000);
  });

  it('項目の配列が前回と同じ参照なら走査を省いても待機は見る', () => {
    const t = new ToolTimeline();
    t.observe(state([]), 0);
    const items = [cmd('c1', 'inProgress')];
    t.observe(state(items), 0);
    t.observe(state(items, [{ requestId: 1, itemId: undefined }]), 1000);
    t.observe(state(items), 4000);
    expect(t.timingFor('c1', 4000)?.waitingMs).toBe(3000);
  });
});
