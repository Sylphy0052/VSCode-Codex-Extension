import { describe, expect, it, vi } from 'vitest';
import {
  RoundtableSession,
  type RoundtableDeps,
  type RoundtableNotice,
} from '../../src/view/missionControlRoundtable';
import type { RoundtablePort } from '../../src/roundtable/roundtable';

const request = (discussionId = 'rt-1') => ({
  discussionId,
  topic: '設計の方針',
  participants: [
    { id: 'a', provider: 'claude', label: 'A', share: 'summary' },
    { id: 'b', provider: 'codex', label: 'B', share: 'statements' },
  ],
  chair: 'a',
  roundLimit: 1,
  sendLimit: 6,
});

function setup(overrides: Partial<RoundtableDeps> = {}, ask?: RoundtablePort['ask']) {
  const notices: RoundtableNotice[] = [];
  const port: RoundtablePort = {
    ask: ask ?? (async () => ({ ok: true, text: '提案: 案Aで進める' })),
  };
  const deps: RoundtableDeps = {
    readSettings: () => ({ sendLimit: 12, timeoutMs: 1000 }),
    confirm: vi.fn(async () => true),
    createPort: () => port,
    ...overrides,
  };
  const session = new RoundtableSession(deps, (n) => notices.push(n));
  return { session, notices, deps };
}

const settled = () => new Promise((r) => setTimeout(r, 20));

const waitForAbort: RoundtablePort['ask'] = (_p, _prompt, signal) =>
  new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve({ ok: false, reason: 'cancelled' }));
  });

describe('RoundtableSession（Issue #2418）', () => {
  it('不正な要求は理由を返し、同意も求めない', async () => {
    const { session, deps } = setup();
    const result = await session.start({ ...request(), topic: '' });
    expect(result.ok).toBe(false);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(session.running).toBe(false);
  });

  it('設定の送信回数の上限を超える要求は拒否する', async () => {
    const { session } = setup({ readSettings: () => ({ sendLimit: 3, timeoutMs: 1000 }) });
    const result = await session.start(request());
    expect(result).toMatchObject({ ok: false });
  });

  it('同意されなければ何も送らない', async () => {
    const ask = vi.fn(async () => ({ ok: true as const, text: 'x' }));
    const { session, notices } = setup({ confirm: async () => false }, ask);
    const result = await session.start(request());
    expect(result.ok).toBe(false);
    await settled();
    expect(ask).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
    expect(session.running).toBe(false);
  });

  it('同意後に進め、記録を逐次通知して終わったら空く', async () => {
    const { session, notices } = setup();
    expect(await session.start(request())).toEqual({ ok: true });
    await settled();
    expect(notices.at(-1)).toMatchObject({ discussionId: 'rt-1', record: { status: 'done' } });
    expect(session.running).toBe(false);
  });

  it('進行中は2件目を始めない', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const { session } = setup({}, async () => {
      await gate;
      return { ok: true, text: '提案: x' };
    });
    expect(await session.start(request('rt-1'))).toEqual({ ok: true });
    expect((await session.start(request('rt-2'))).ok).toBe(false);
    release();
    await settled();
  });

  it('取消でAbortSignalを立て、終了理由が取消になる', async () => {
    const { session, notices } = setup({}, waitForAbort);
    await session.start(request());
    expect(session.cancel('other')).toBe(false);
    expect(session.cancel('rt-1')).toBe(true);
    await settled();
    expect(notices.at(-1)).toMatchObject({ record: { status: 'done', endedBy: 'cancelled' } });
    expect(session.cancel('rt-1')).toBe(false);
  });

  it('破棄で進行中の議論を止める', async () => {
    const { session, notices } = setup({}, waitForAbort);
    await session.start(request());
    session.dispose();
    await settled();
    expect(notices.at(-1)).toMatchObject({ record: { endedBy: 'cancelled' } });
  });

  it('同意の確認が例外でも空いた状態に戻る', async () => {
    const { session } = setup({
      confirm: async () => {
        throw new Error('x');
      },
    });
    expect((await session.start(request())).ok).toBe(false);
    expect(session.running).toBe(false);
  });
});
