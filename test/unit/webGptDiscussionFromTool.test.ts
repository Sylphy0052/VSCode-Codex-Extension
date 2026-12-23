import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

import type { WebGptDiscussionToolArgs } from '../../src/orchestrator/messaging';
import {
  WebGptToolRequests,
  type PreparedWebGptDiscussion,
} from '../../src/view/webGptDiscussionFromTool';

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

function setUp(enabled = true) {
  const panel: Panel = { open: true, idle: false, listeners: new Set() };
  const start = vi.fn(async (_panel: Panel, _request: PreparedWebGptDiscussion) => undefined);
  // 従来の入力欄。利用者がキャンセルした扱いにする
  const prompt = vi.fn(async () => undefined);
  const requests = new WebGptToolRequests<Panel>(
    {
      title: () => '会話',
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
      prepare: async (values) => ({
        endpoint: 'http://127.0.0.1:9222',
        topic: values.topic,
        urls: [...values.urls],
        maxSends: values.maxSends,
      }),
      graceMs: GRACE_MS,
    },
  );
  const setIdle = async (idle: boolean): Promise<void> => {
    panel.idle = idle;
    for (const listener of [...panel.listeners]) listener();
    await vi.advanceTimersByTimeAsync(1);
  };
  return { panel, start, prompt, requests, setIdle };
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
});
