import { describe, expect, it, vi } from 'vitest';
import {
  askAntigravity,
  consentDetail,
  createRoundtablePort,
  type AntigravityDeps,
} from '../../src/roundtable/transport';
import type { Participant, RoundtableRequest } from '../../src/roundtable/roundtable';

type Events = Parameters<NonNullable<AntigravityDeps['create']>>[2];

function fakeAcp(behavior: {
  prompt?: (events: Events) => Promise<Record<string, unknown>>;
  sessionId?: string;
}) {
  const calls: string[] = [];
  let events!: Events;
  const acp = {
    initialize: vi.fn(async () => ({})),
    request: vi.fn(async (method: string) => {
      calls.push(method);
      if (method === 'session/new') return { sessionId: behavior.sessionId ?? 's1' };
      return (behavior.prompt ?? (async () => ({ stopReason: 'end_turn' })))(events);
    }),
    cancel: vi.fn(),
    dispose: vi.fn(),
  };
  const deps: AntigravityDeps = {
    executable: () => '/bin/agy',
    create: (_f, _c, e) => {
      events = e;
      return acp as never;
    },
  };
  return { acp, deps, calls, events: () => events };
}

const chunk = (text: string, sessionId = 's1') => ({
  sessionId,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
});

describe('askAntigravity', () => {
  it('新しい会話で1回だけ送り、応答本文を集めて閉じる', async () => {
    const fake = fakeAcp({
      prompt: async (events) => {
        events.update(chunk('立場: 賛成\n'));
        events.update(chunk('別の会話', 'other'));
        events.update(chunk('理由'));
        return { stopReason: 'end_turn' };
      },
    });
    const result = await askAntigravity(
      '問い',
      '/w',
      1000,
      new AbortController().signal,
      fake.deps,
    );
    expect(result).toEqual({ ok: true, text: '立場: 賛成\n理由' });
    expect(fake.calls).toEqual(['session/new', 'session/prompt']);
    expect(fake.acp.request).toHaveBeenCalledWith('session/new', { cwd: '/w', mcpServers: [] });
    expect(fake.acp.dispose).toHaveBeenCalledOnce();
  });

  it('許可要求を拒否する', async () => {
    const fake = fakeAcp({});
    await askAntigravity('問い', '/w', 1000, new AbortController().signal, fake.deps);
    await expect(fake.events().permission({}, 1)).resolves.toBeUndefined();
  });

  it('時間切れなら会話を止めて閉じる', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeAcp({ prompt: () => new Promise(() => {}) });
      const pending = askAntigravity('問い', '/w', 1000, new AbortController().signal, fake.deps);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(pending).resolves.toEqual({ ok: false, reason: 'timeout' });
      expect(fake.acp.cancel).toHaveBeenCalledWith('s1');
      expect(fake.acp.dispose).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('取り消したら会話を止める', async () => {
    const controller = new AbortController();
    const fake = fakeAcp({
      prompt: () => {
        controller.abort();
        return new Promise(() => {});
      },
    });
    const result = await askAntigravity('問い', '/w', 1000, controller.signal, fake.deps);
    expect(result).toEqual({ ok: false, reason: 'cancelled' });
    expect(fake.acp.cancel).toHaveBeenCalledWith('s1');
  });

  it('応答が空、または起動できなければ失敗にする', async () => {
    const empty = fakeAcp({});
    await expect(
      askAntigravity('問い', '/w', 1000, new AbortController().signal, empty.deps),
    ).resolves.toEqual({ ok: false, reason: 'failed' });
    await expect(
      askAntigravity('問い', '/w', 1000, new AbortController().signal, {
        executable: () => {
          throw new Error('missing');
        },
      }),
    ).resolves.toEqual({ ok: false, reason: 'failed' });
  });
});

describe('createRoundtablePort', () => {
  const claude: Participant = { id: 'c', provider: 'claude', label: 'C', share: 'summary' };
  const agy: Participant = { id: 'a', provider: 'antigravity', label: 'A', share: 'summary' };

  it('Claude Code・Codexはheadless実行へ、Antigravityは単発のACPへ送る', async () => {
    const headless = vi.fn(async () => ({ ok: true as const, text: 'ok' }));
    const antigravity = vi.fn(async () => ({ ok: true as const, text: 'agy' }));
    const port = createRoundtablePort({ cwd: '/w', timeoutMs: 5000, headless, antigravity });
    const signal = new AbortController().signal;
    await expect(port.ask({ ...claude, model: 'sonnet' }, 'p', signal)).resolves.toEqual({
      ok: true,
      text: 'ok',
    });
    expect(headless).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'claude', model: 'sonnet', timeoutMs: 5000, signal }),
      'p',
    );
    await expect(port.ask(agy, 'p', signal)).resolves.toEqual({ ok: true, text: 'agy' });
    expect(antigravity).toHaveBeenCalledWith('p', '/w', 5000, signal);
  });

  it('headlessの失敗を時間切れと失敗に分け、取消は取消にする', async () => {
    const controller = new AbortController();
    const headless = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: 'timeout' })
      .mockResolvedValueOnce({ ok: false, reason: 'process-error' })
      .mockImplementationOnce(async () => {
        controller.abort();
        return { ok: false, reason: 'process-error' };
      });
    const port = createRoundtablePort({ cwd: '/w', timeoutMs: 5000, headless });
    await expect(port.ask(claude, 'p', controller.signal)).resolves.toMatchObject({
      reason: 'timeout',
    });
    await expect(port.ask(claude, 'p', controller.signal)).resolves.toMatchObject({
      reason: 'failed',
    });
    await expect(port.ask(claude, 'p', controller.signal)).resolves.toMatchObject({
      reason: 'cancelled',
    });
  });
});

describe('consentDetail', () => {
  it('送信先と最大送信回数を示す', () => {
    const request: RoundtableRequest = {
      discussionId: 'd',
      topic: 't',
      participants: [
        { id: 'c', provider: 'claude', label: 'C', share: 'summary', model: 'sonnet' },
        { id: 'a', provider: 'antigravity', label: 'A', share: 'summary' },
      ],
      chair: 'rotate',
      roundLimit: 2,
      sendLimit: 4,
    };
    const detail = consentDetail(request, { sendLimit: 12, timeoutMs: 120_000 });
    expect(detail).toContain('C（Claude Code、sonnet）');
    expect(detail).toContain('A（Antigravity）');
    expect(detail).toContain('最大4回');
    expect(detail).toContain('120秒');
  });

  it('表示名が製品名と同じなら、かっこ内の製品名を省く', () => {
    const request: RoundtableRequest = {
      discussionId: 'd',
      topic: 't',
      participants: [
        { id: 'c', provider: 'claude', label: 'Claude Code', share: 'summary' },
        { id: 'x', provider: 'codex', label: 'Codex', share: 'summary', model: 'gpt-5' },
      ],
      chair: 'rotate',
      roundLimit: 2,
      sendLimit: 4,
    };
    const lines = consentDetail(request, { sendLimit: 12, timeoutMs: 120_000 }).split('\n');
    expect(lines).toContain('・Claude Code');
    expect(lines).toContain('・Codex（gpt-5）');
  });
});

describe('askAntigravity の後片付け', () => {
  it('cancelが投げても時間切れとして返し、閉じる', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeAcp({ prompt: () => new Promise(() => {}) });
      fake.acp.cancel.mockImplementation(() => {
        throw new Error('stdin closed');
      });
      const pending = askAntigravity('問い', '/w', 1000, new AbortController().signal, fake.deps);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(pending).resolves.toEqual({ ok: false, reason: 'timeout' });
      expect(fake.acp.dispose).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('作業フォルダーが無ければ起動しない', async () => {
    const create = vi.fn();
    const result = await askAntigravity('問い', '', 1000, new AbortController().signal, {
      executable: () => '/bin/agy',
      create,
    });
    expect(result).toEqual({ ok: false, reason: 'failed' });
    expect(create).not.toHaveBeenCalled();
  });

  it('会話を作る前の通知は応答に混ぜない', async () => {
    const fake = fakeAcp({
      prompt: async (events) => {
        events.update(chunk('理由'));
        return { stopReason: 'end_turn' };
      },
    });
    const original = fake.deps.create!;
    fake.deps.create = (f, c, e) => {
      const acp = original(f, c, e);
      e.update(chunk('前の会話の本文', ''));
      return acp;
    };
    const result = await askAntigravity(
      '問い',
      '/w',
      1000,
      new AbortController().signal,
      fake.deps,
    );
    expect(result).toEqual({ ok: true, text: '理由' });
  });
});
