import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

import type { WebGptDiscussionToolArgs } from '../../src/orchestrator/messaging';
import {
  WebGptToolRequests,
  type PreparedWebGptDiscussion,
} from '../../src/view/webGptDiscussionFromTool';
import type { CompleteWebGptDiscussionValues } from '../../src/view/webGptDiscussionCommand';

// 共通のモックに無い、信頼済みワークスペースの判定と打ち切りの部品を足す
vi.mock('vscode', async () => {
  const base = await vi.importActual<typeof import('../mocks/vscode')>('../mocks/vscode');
  return {
    ...base,
    workspace: { ...base.workspace, isTrusted: true },
    CancellationTokenSource: class {
      token = {
        isCancellationRequested: false,
        onCancellationRequested: () => ({ dispose: () => undefined }),
      };
      cancel(): void {
        this.token.isCancellationRequested = true;
      }
      dispose(): void {}
    },
  };
});

const GRACE_MS = 10_000;

interface Panel {
  open: boolean;
  idle: boolean;
  listeners: Set<() => void>;
}

function args(over: Partial<WebGptDiscussionToolArgs> = {}): WebGptDiscussionToolArgs {
  return { topic: '議題', urls: undefined, maxSends: 3, ...over };
}

function setUp(enabled = true, title = '会話') {
  const panel: Panel = { open: true, idle: false, listeners: new Set() };
  const start = vi.fn(async (_panel: Panel, _request: PreparedWebGptDiscussion) => undefined);
  const prepare = vi.fn(
    async (values: CompleteWebGptDiscussionValues): Promise<PreparedWebGptDiscussion> => ({
      endpoint: 'http://127.0.0.1:9222',
      topic: values.topic,
      urls: [...values.urls],
      maxSends: values.maxSends,
    }),
  );
  // 従来の入力欄。利用者がキャンセルした扱いにする
  const prompt = vi.fn(async () => undefined);
  const requests = new WebGptToolRequests<Panel>(
    {
      title: () => title,
      isOpen: (entry) => entry.open,
      isIdle: (entry) => entry.idle,
      unavailableReason: () => undefined,
      onStateChanged: (entry, listener) => {
        entry.listeners.add(listener);
        return () => entry.listeners.delete(listener);
      },
      start,
    },
    prompt,
    60_000,
    {
      isEnabled: () => enabled,
      prepare,
      graceMs: GRACE_MS,
    },
  );
  const setIdle = async (idle: boolean): Promise<void> => {
    panel.idle = idle;
    for (const listener of [...panel.listeners]) listener();
    await vi.advanceTimersByTimeAsync(1);
  };
  return { panel, start, prompt, prepare, requests, setIdle };
}

describe('WebGptToolRequestsの確認の省略（Issue #2732）', () => {
  let modal: ReturnType<typeof vi.spyOn>;
  let cancelCountdown: () => void;
  let countdowns: number;

  beforeEach(() => {
    vi.useFakeTimers();
    cancelCountdown = () => undefined;
    countdowns = 0;
    modal = vi
      .spyOn(vscode.window, 'showWarningMessage')
      .mockResolvedValue('Chromeへ接続して入力欄で確認する' as never);
    // 通知のボタンは押さない
    vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined as never);
    vi.spyOn(vscode.window, 'withProgress').mockImplementation(((
      _options: unknown,
      task: (progress: unknown, token: unknown) => Promise<unknown>,
    ) => {
      countdowns += 1;
      return task(
        { report: () => undefined },
        {
          isCancellationRequested: false,
          onCancellationRequested: (listener: () => void) => {
            cancelCountdown = listener;
            return { dispose: () => undefined };
          },
        },
      );
    }) as never);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('議題と送信上限があれば確認を出さず、応答の終了から猶予の後に1回だけ始める', async () => {
    const { panel, start, prompt, requests, setIdle } = setUp();

    expect((await requests.request(panel, args())).accepted).toBe(true);
    expect(modal).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();

    // 応答中は何秒たっても始まらず、猶予も減らない
    await vi.advanceTimersByTimeAsync(GRACE_MS * 3);
    expect(countdowns).toBe(0);

    await setIdle(true);
    await vi.advanceTimersByTimeAsync(GRACE_MS - 100);
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]?.[1]).toMatchObject({ topic: '議題', urls: [], maxSends: 3 });
    expect(requests.has(panel)).toBe(false);
  });

  it('指定した会話URLをそのまま使う', async () => {
    const { panel, start, requests, setIdle } = setUp();
    const url = 'https://chatgpt.com/c/abc-123';

    await requests.request(panel, args({ urls: [url] }));
    await setIdle(true);
    await vi.advanceTimersByTimeAsync(GRACE_MS + 10);

    expect(start.mock.calls[0]?.[1].urls).toEqual([url]);
  });

  it('猶予の間に取り消すと始めず、次の依頼を受け付けられる', async () => {
    const { panel, start, requests, setIdle } = setUp();

    await requests.request(panel, args());
    await setIdle(true);
    cancelCountdown();
    await vi.advanceTimersByTimeAsync(GRACE_MS * 2);

    expect(start).not.toHaveBeenCalled();
    expect(requests.has(panel)).toBe(false);
  });

  it('猶予の間に会話を閉じると始めない', async () => {
    const { panel, start, requests, setIdle } = setUp();

    await requests.request(panel, args());
    await setIdle(true);
    panel.open = false;
    requests.cancel(panel);
    await vi.advanceTimersByTimeAsync(GRACE_MS * 2);

    expect(start).not.toHaveBeenCalled();
    expect(requests.has(panel)).toBe(false);
  });

  it('猶予の間に別の発言が送られたら、その応答が終わってから始める', async () => {
    const { panel, start, requests, setIdle } = setUp();

    await requests.request(panel, args());
    await setIdle(true);
    await setIdle(false);
    await vi.advanceTimersByTimeAsync(GRACE_MS * 2);
    expect(start).not.toHaveBeenCalled();

    await setIdle(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(countdowns).toBe(1);
  });

  it.each([
    ['議題が無い', true, args({ topic: undefined })],
    ['議題が空白だけの', true, args({ topic: ' \n' })],
    ['送信上限が無い', true, args({ maxSends: undefined })],
    ['設定がオフの', false, args()],
  ])('%s場合は従来の確認を出す', async (_name, enabled, given) => {
    const { panel, start, prompt, requests } = setUp(enabled);

    const result = await requests.request(panel, given);

    expect(modal).toHaveBeenCalledTimes(1);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(result.accepted).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    ['ChatGPT以外のURL', args({ urls: ['https://example.com/c/abc'] })],
    ['範囲外の送信上限', args({ maxSends: 11 })],
    ['長すぎる議題', args({ topic: 'あ'.repeat(2001) })],
  ])('%sは確認を省く場合も断る', async (_name, given) => {
    const { panel, start, requests, setIdle } = setUp();

    expect((await requests.request(panel, given)).accepted).toBe(false);
    await setIdle(true);
    await vi.advanceTimersByTimeAsync(GRACE_MS * 2);
    expect(start).not.toHaveBeenCalled();
  });

  it('議論を始めた会話は、利用者が次に発言するまで確認を省かない', async () => {
    const { panel, prompt, requests } = setUp();

    requests.noteDiscussionStarted(panel);
    expect((await requests.request(panel, args())).accepted).toBe(false);
    expect(modal).toHaveBeenCalledTimes(1);
    expect(prompt).toHaveBeenCalledTimes(1);

    requests.noteSend(panel, true);
    expect((await requests.request(panel, args())).accepted).toBe(true);
    expect(modal).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['議論を始めた会話', true, false],
    ['議論をしていない会話', false, true],
  ])('%sから引き継いだ先で確認を省くか（Issue #2858）', async (_name, discussed, accepted) => {
    const { panel, requests } = setUp();
    const from: Panel = { open: true, idle: true, listeners: new Set() };
    if (discussed) requests.noteDiscussionStarted(from);

    requests.inheritDiscussionStarted(from, panel);
    expect((await requests.request(panel, args())).accepted).toBe(accepted);
    if (accepted) return;

    requests.noteSend(panel, true);
    expect((await requests.request(panel, args())).accepted).toBe(true);
  });

  it('別の会話で議論を始めても、この会話の確認は省く', async () => {
    const { panel, requests } = setUp();

    requests.noteDiscussionStarted({ open: true, idle: true, listeners: new Set() });

    expect((await requests.request(panel, args())).accepted).toBe(true);
    expect(modal).not.toHaveBeenCalled();
  });

  it('応答中に受付の通知から取り消すと始めない', async () => {
    const { panel, start, requests, setIdle } = setUp();
    vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce('取り消す' as never);

    await requests.request(panel, args());
    await vi.advanceTimersByTimeAsync(1);
    expect(requests.has(panel)).toBe(false);
    await setIdle(true);
    await vi.advanceTimersByTimeAsync(GRACE_MS * 2);

    expect(countdowns).toBe(0);
    expect(start).not.toHaveBeenCalled();
  });

  it('開始待ちと猶予の間は2件目を断り、始めるのは1件目だけ', async () => {
    const { panel, start, requests, setIdle } = setUp();

    await requests.request(panel, args({ topic: '1件目' }));
    expect((await requests.request(panel, args({ topic: '2件目' }))).accepted).toBe(false);
    await setIdle(true);
    expect((await requests.request(panel, args({ topic: '3件目' }))).accepted).toBe(false);
    await vi.advanceTimersByTimeAsync(GRACE_MS * 2);

    expect(start.mock.calls.map(([, request]) => request.topic)).toEqual(['1件目']);
  });

  it('猶予の間に信頼が外れたら始めない', async () => {
    const { panel, start, requests, setIdle } = setUp();
    const workspace = vscode.workspace as { isTrusted: boolean };

    await requests.request(panel, args());
    await setIdle(true);
    workspace.isTrusted = false;
    try {
      await vi.advanceTimersByTimeAsync(GRACE_MS * 2);
    } finally {
      workspace.isTrusted = true;
    }

    expect(start).not.toHaveBeenCalled();
    expect(requests.has(panel)).toBe(false);
  });

  it('Chromeへの接続に失敗したら理由を返し、次の依頼を受け付けられる', async () => {
    const { panel, prepare, requests } = setUp();
    prepare.mockRejectedValueOnce(new Error('接続できません'));

    expect(await requests.request(panel, args())).toEqual({
      accepted: false,
      reason: '接続できません',
    });
    expect((await requests.request(panel, args())).accepted).toBe(true);
  });

  it('猶予の通知を出せなければ始めず、次の依頼を受け付けられる', async () => {
    const { panel, start, requests, setIdle } = setUp();
    vi.mocked(vscode.window.withProgress).mockRejectedValueOnce(new Error('表示できません'));

    await requests.request(panel, args());
    await setIdle(true);
    await vi.advanceTimersByTimeAsync(GRACE_MS * 2);

    expect(start).not.toHaveBeenCalled();
    expect(requests.has(panel)).toBe(false);
  });

  it('会話名と議題のリンクの書式を通知で無効にする', async () => {
    const link = '[表示](command:example)';
    const { panel, requests, setIdle } = setUp(true, link);
    const messages: string[] = [];
    vi.mocked(vscode.window.withProgress).mockImplementationOnce(((
      options: { title: string },
      task: (progress: unknown, token: unknown) => Promise<unknown>,
    ) => {
      messages.push(options.title);
      return task(
        { report: ({ message }: { message: string }) => messages.push(message) },
        { onCancellationRequested: () => ({ dispose: () => undefined }) },
      );
    }) as never);

    await requests.request(panel, args({ topic: link }));
    messages.push(String(vi.mocked(vscode.window.showInformationMessage).mock.calls[0]?.[0]));
    await setIdle(true);

    expect(messages).toHaveLength(3);
    for (const message of messages) {
      expect(message).toContain('表示');
      expect(message).not.toContain('](');
    }
  });
});
