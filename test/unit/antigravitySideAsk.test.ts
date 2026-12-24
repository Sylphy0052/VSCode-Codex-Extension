import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  runSideAsk,
  SIDE_ASK_MAX_ANSWER,
  type SideAskAcp,
  type SideAskEvents,
} from '../../src/antigravity/sideAsk';

type Fields = Record<string, unknown>;

interface FakeOptions {
  caps?: Fields;
  forkedId?: string;
  chunks?: string[];
  hangPrompt?: boolean;
}

function fake(options: FakeOptions = {}) {
  const calls: { method: string; params: Fields }[] = [];
  let events: SideAskEvents | undefined;
  let disposed = 0;
  let rejectPending: ((error: Error) => void) | undefined;
  const acp: SideAskAcp = {
    initialize: async () => options.caps ?? { sessionCapabilities: { fork: {} } },
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === 'session/fork') return { sessionId: options.forkedId ?? 'forked' };
      if (options.hangPrompt) {
        return new Promise<Fields>((_resolve, reject) => {
          rejectPending = reject;
        });
      }
      for (const text of options.chunks ?? []) {
        events?.update({
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        });
      }
      return {};
    },
    dispose: () => {
      disposed += 1;
      rejectPending?.(new Error('接続を閉じました。'));
    },
  };
  return {
    calls,
    disposed: () => disposed,
    events: () => events,
    create: (e: SideAskEvents) => {
      events = e;
      return acp;
    },
  };
}

function run(
  f: ReturnType<typeof fake>,
  over: {
    signal?: AbortSignal;
    timeoutMs?: number;
    additionalDirectories?: Fields;
    onForked?: (id: string) => Promise<void>;
  } = {},
) {
  return runSideAsk({
    sourceId: 'src',
    cwd: '/work',
    text: '問い',
    signal: over.signal ?? new AbortController().signal,
    timeoutMs: over.timeoutMs ?? 5000,
    additionalDirectories: over.additionalDirectories ?? {},
    onForked: over.onForked ?? (async () => undefined),
    create: f.create,
    describeError: (e) => (e instanceof Error ? e.message : String(e)),
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('runSideAsk', () => {
  it('複製して問い、複製側の回答を返して接続を破棄する', async () => {
    const f = fake({ chunks: ['こん', 'にちは'] });
    const result = await run(f);
    expect(result).toEqual({ ok: true, text: 'こんにちは' });
    expect(f.calls[0]).toEqual({
      method: 'session/fork',
      params: { cwd: '/work', mcpServers: [], sessionId: 'src' },
    });
    expect(f.calls[1]?.params.sessionId).toBe('forked');
    expect(f.disposed()).toBeGreaterThan(0);
  });

  it('追加フォルダーを付けて複製し、複製先のIDを知らせ終えてから問う（Issue #2776）', async () => {
    const f = fake({ chunks: ['回答'] });
    const methodsAtNotice: string[][] = [];
    const onForked = vi.fn(async (_id: string) => {
      await Promise.resolve();
      methodsAtNotice.push(f.calls.map(({ method }) => method));
    });
    const additionalDirectories = { additionalDirectories: ['/ro'] };
    await expect(run(f, { additionalDirectories, onForked })).resolves.toMatchObject({ ok: true });
    expect(f.calls[0]?.params).toMatchObject({ sessionId: 'src', additionalDirectories: ['/ro'] });
    expect(onForked).toHaveBeenCalledWith('forked');
    expect(methodsAtNotice).toEqual([['session/fork']]);
  });

  it('複製先を記録できなければ問わずに失敗で返す（Issue #2776）', async () => {
    const f = fake({ chunks: ['回答'] });
    const onForked = () => Promise.reject(new Error('記録できません'));
    await expect(run(f, { onForked })).resolves.toEqual({ ok: false, error: '記録できません' });
    expect(f.calls.map(({ method }) => method)).toEqual(['session/fork']);
    expect(f.disposed()).toBeGreaterThan(0);
  });

  it('forkに対応しなければ未対応', async () => {
    const f = fake({ caps: { sessionCapabilities: {} } });
    expect(await run(f)).toMatchObject({ ok: false, unsupported: true });
    expect(f.calls).toEqual([]);
  });

  it('複製のidが元と同じなら失敗', async () => {
    const f = fake({ forkedId: 'src' });
    expect(await run(f)).toMatchObject({ ok: false });
    expect(f.calls.some((c) => c.method === 'session/prompt')).toBe(false);
  });

  it('回答が空なら失敗', async () => {
    expect(await run(fake({ chunks: ['  '] }))).toEqual({ ok: false, error: '回答が空でした。' });
  });

  it('開始前に取り消されていれば何も起動しない', async () => {
    const controller = new AbortController();
    controller.abort();
    const f = fake();
    expect(await run(f, { signal: controller.signal })).toEqual({
      ok: false,
      error: '取り消されました。',
    });
    expect(f.calls).toEqual([]);
  });

  it('時間切れは「時間切れ」を返し、接続を破棄する', async () => {
    vi.useFakeTimers();
    const f = fake({ hangPrompt: true });
    const pending = run(f, { timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await pending).toEqual({ ok: false, error: '時間切れ' });
    expect(f.disposed()).toBeGreaterThan(0);
  });

  it('回答は6000文字で切る', async () => {
    const f = fake({ chunks: ['あ'.repeat(4000), 'い'.repeat(4000)] });
    const result = await run(f);
    expect(result.ok && result.text.length).toBe(SIDE_ASK_MAX_ANSWER);
  });

  it('複製以外の会話の出力は拾わず、権限要求は取消（undefined）で返す', async () => {
    const f = fake({ chunks: ['本物'] });
    const pending = run(f);
    await pending;
    const events = f.events();
    expect(await events?.permission({}, 1)).toBeUndefined();
    const other = fake({ chunks: [] });
    const p2 = run(other);
    other.events()?.update({
      sessionId: 'unrelated',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '混入' } },
    });
    expect(await p2).toEqual({ ok: false, error: '回答が空でした。' });
  });
});
