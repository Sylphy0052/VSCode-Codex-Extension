import { afterEach, describe, expect, it, vi } from 'vitest';

import { initialChatState } from '../../src/appserver/chatState';
import {
  toTrackedChatState,
  type ChatConversationTracker,
} from '../../src/chat/chatConversationTracker';
import {
  flushChatRetrospective,
  setupChatRetrospective,
} from '../../src/view/chatRetrospectiveSetup';

const { record } = vi.hoisted(() => ({ record: vi.fn<() => Promise<unknown>>() }));
vi.mock('../../src/chat/chatRetrospective', () => ({ createChatSegmentRecorder: () => record }));

afterEach(() => {
  vi.useRealTimers();
  record.mockReset();
});

/** 1ターン終えて、まだ区切られていない会話がある状態にする。 */
function setup() {
  let tracker: ChatConversationTracker | undefined;
  const log = vi.fn<(message: string) => void>();
  const disposable = setupChatRetrospective({
    hosts: [{ setConversationTracker: (t) => (tracker = t) }],
    retrospective: {} as never,
    runNotes: undefined,
    globalStorageDir: '/tmp/none',
    extensionVersion: '0',
    log,
  });
  const key = {};
  for (const state of [{ busy: false }, { busy: true }, { busy: false, turnCompletionSeq: 1 }]) {
    tracker?.observe(key, {
      engine: 'claude',
      cwd: '/ws',
      taskManaged: false,
      state: toTrackedChatState({ ...initialChatState, turnCompletionSeq: 0, ...state }),
    });
  }
  return { disposable, log };
}

describe('終了時に会話の記録を待つ（Issue #2892）', () => {
  it('途中の会話を区切り、記録が終わるまで待つ。後の破棄では二重に記録しない', async () => {
    let finish = (): void => undefined;
    record.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    const { disposable } = setup();
    let done = false;
    const flushing = flushChatRetrospective().then(() => (done = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(record).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);
    finish();
    await flushing;
    disposable.dispose();
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('記録が終わらなければ、上限の時間で諦める', async () => {
    vi.useFakeTimers();
    record.mockImplementation(() => new Promise(() => undefined));
    const { disposable } = setup();
    let done = false;
    void flushChatRetrospective().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(2_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    disposable.dispose();
  });

  it('記録の失敗はログに残して終了へ進み、破棄した後は何もしない', async () => {
    record.mockRejectedValue(new Error('書けない'));
    const { disposable, log } = setup();
    await flushChatRetrospective();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('書けない'));
    disposable.dispose();
    await flushChatRetrospective();
    expect(record).toHaveBeenCalledTimes(1);
  });
});
