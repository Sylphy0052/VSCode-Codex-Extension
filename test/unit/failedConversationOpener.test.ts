import { describe, expect, it, vi } from 'vitest';
import {
  EXPIRED_CONVERSATION_REASON,
  openFailedConversation,
  type ConversationOpenerHost,
} from '../../src/view/failedConversationOpener';

function host(overrides: Partial<ConversationOpenerHost> = {}): ConversationOpenerHost {
  return {
    revealSession: vi.fn(() => false),
    resolveRecord: vi.fn(() => Promise.resolve('/records/s2.jsonl')),
    openThread: vi.fn(() => Promise.resolve()),
    ...overrides,
  };
}

const target = { provider: 'claude', sessionId: 's2', title: 'T1 実装 2回目', cwd: '/w' } as const;

describe('openFailedConversation (Issue #2413)', () => {
  it('reveals an open tab without reading the record', async () => {
    const claude = host({ revealSession: vi.fn(() => true) });
    const codex = host();
    expect(await openFailedConversation({ claude, codex }, target)).toBeUndefined();
    expect(claude.resolveRecord).not.toHaveBeenCalled();
    expect(claude.openThread).not.toHaveBeenCalled();
    expect(codex.revealSession).not.toHaveBeenCalled();
  });

  it('opens a closed conversation of the same CLI from its record', async () => {
    const claude = host();
    const codex = host();
    expect(await openFailedConversation({ claude, codex }, target)).toBeUndefined();
    expect(claude.openThread).toHaveBeenCalledWith('s2', 'T1 実装 2回目', '/w');
    expect(codex.openThread).not.toHaveBeenCalled();
  });

  it('uses the Codex host for a codex run', async () => {
    const claude = host();
    const codex = host();
    await openFailedConversation({ claude, codex }, { ...target, provider: 'codex' });
    expect(codex.openThread).toHaveBeenCalledWith('s2', 'T1 実装 2回目', '/w');
    expect(claude.revealSession).not.toHaveBeenCalled();
  });

  it('reports an expired record and opens nothing', async () => {
    const claude = host({ resolveRecord: vi.fn(() => Promise.resolve(undefined)) });
    const codex = host();
    expect(await openFailedConversation({ claude, codex }, target)).toBe(
      EXPIRED_CONVERSATION_REASON,
    );
    expect(claude.openThread).not.toHaveBeenCalled();
  });

  it('turns open and lookup errors into reasons', async () => {
    const codex = host();
    const busy = host({
      openThread: vi.fn(() => Promise.reject(new Error('共通画面で購読中の会話です'))),
    });
    const log = vi.fn();
    expect(await openFailedConversation({ claude: busy, codex }, target, log)).toBe(
      '会話を開けませんでした',
    );
    expect(log).toHaveBeenCalledWith(expect.stringContaining('共通画面で購読中の会話です'));
    const broken = host({ resolveRecord: vi.fn(() => Promise.reject(new Error('EACCES'))) });
    expect(await openFailedConversation({ claude: broken, codex }, target)).toBe(
      '会話の記録を確かめられませんでした',
    );
  });

  it('does not leak the exception message to the caller when revealSession throws', async () => {
    const claude = host({
      revealSession: vi.fn(() => {
        throw new Error('/home/x/内部パス');
      }),
    });
    const log = vi.fn();
    const result = await openFailedConversation({ claude, codex: host() }, target, log);
    expect(result).toBe('会話を開けませんでした');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('/home/x/内部パス'));
    expect(claude.openThread).not.toHaveBeenCalled();
  });

  it('refuses a malformed session id without opening anything', async () => {
    const claude = host();
    for (const sessionId of ['', 'a b', '../x', 'x\ny', 'a'.repeat(201)]) {
      const result = await openFailedConversation(
        { claude, codex: host() },
        { ...target, sessionId },
      );
      expect(result).toBe('会話のidの形式が正しくないため開きません');
    }
    expect(claude.revealSession).not.toHaveBeenCalled();
    expect(claude.openThread).not.toHaveBeenCalled();
  });

  it('accepts UUID session ids used by Claude Code and Codex', async () => {
    const claude = host();
    const sessionId = '0199a3b2-7c4d-7e8f-9a0b-1c2d3e4f5a6b';
    expect(
      await openFailedConversation({ claude, codex: host() }, { ...target, sessionId }),
    ).toBeUndefined();
    expect(claude.openThread).toHaveBeenCalledWith(sessionId, 'T1 実装 2回目', '/w');
  });
});
