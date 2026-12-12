import { describe, expect, it, vi } from 'vitest';
import { SessionOpenings, type SessionEndpoint } from '../../src/view/sessionOpening';

function endpoint(provider: SessionEndpoint['provider']): SessionEndpoint {
  return {
    provider,
    threadId: 'same',
    cwd: '/work',
    title: 'same',
    process: { pid: 123 },
    session: {},
    request: 'turn',
    history: () => provider + 'の履歴',
    reveal: vi.fn(),
  };
}

describe.each(['claude', 'codex', 'antigravity'] as const)('%sの履歴と復帰', (provider) => {
  function setup() {
    const original = endpoint(provider);
    const other = endpoint(provider === 'codex' ? 'claude' : 'codex');
    const terminals = [original, other];
    const resume = vi.fn(async (_item: unknown): Promise<string | undefined> => undefined);
    const sessions = new SessionOpenings(
      'window',
      () => terminals,
      async () => '記録',
      resume,
    );
    const row = () => sessions.list([]).find((i) => i.provider === provider)!.opening!;
    return { original, other, terminals, resume, sessions, row };
  }

  it('復帰を繰り返しても表示だけで、同じIDの別CLIへ渡さない', async () => {
    const { original, other, sessions, row, resume } = setup();
    const { generation, status } = row();
    expect(status).toBe('running');
    for (let i = 0; i < 2; i++)
      expect(await sessions.openSession('window', 'same', generation, 'terminal')).toEqual({
        kind: 'terminal',
      });
    expect(original.reveal).toHaveBeenCalledTimes(2);
    expect(await sessions.openSession('other', 'same', generation, 'terminal')).toEqual({
      kind: 'unknown',
    });
    expect(await sessions.openSession('window', 'another', generation, 'terminal')).toEqual({
      kind: 'unknown',
    });
    expect(other.reveal).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it('表示直前の終了とPID再利用では元の履歴を返す', async () => {
    const { original, terminals, sessions, row, resume } = setup();
    const { generation } = row();
    sessions.ended(original);
    terminals.shift();
    expect(await sessions.openSession('window', 'same', generation, 'terminal')).toMatchObject({
      kind: 'history',
      status: 'ended',
      text: provider + 'の履歴',
    });
    const replacement = endpoint(provider);
    terminals.push(replacement);
    expect(await sessions.openSession('window', 'same', generation, 'terminal')).toMatchObject({
      kind: 'history',
      text: provider + 'の履歴',
    });
    expect(replacement.reveal).not.toHaveBeenCalled();
    expect(original.reveal).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it('プロセスだけが終了した場合もタブに残る履歴を読む', async () => {
    const { original, sessions, row, resume } = setup();
    const { generation } = row();
    original.process = undefined;
    original.ended = true;
    expect(await sessions.openSession('window', 'same', generation, 'terminal')).toEqual({
      kind: 'history',
      status: 'ended',
      text: provider + 'の履歴',
    });
    expect(row().status).toBe('ended');
    expect(original.reveal).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it('同じタブでも処理交代と接続断を検出し、再送しない', async () => {
    const { original, sessions, row, resume } = setup();
    const { generation } = row();
    original.request = 'next';
    expect(await sessions.openSession('window', 'same', generation, 'terminal')).toMatchObject({
      kind: 'history',
    });
    original.request = 'turn';
    original.process = { pid: 123 };
    expect(await sessions.openSession('window', 'same', generation, 'terminal')).toMatchObject({
      kind: 'history',
    });
    original.process = undefined;
    const unknown = row();
    expect(unknown).toMatchObject({ status: 'unknown', resumable: false });
    expect(await sessions.openSession('window', 'same', unknown.generation, 'resume')).toEqual({
      kind: 'unknown',
    });
    expect(original.reveal).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it('再読込しても過去の要求を拒否し、明示した再開だけを一度行う', async () => {
    const { original, terminals, sessions, row, resume } = setup();
    sessions.ended(original);
    terminals.shift();
    const first = row();
    expect(first.status).toBe('ended');
    expect(await sessions.openSession('window', 'same', first.generation, 'history')).toMatchObject(
      { kind: 'history', text: provider + 'の履歴' },
    );
    const second = row();
    expect(await sessions.openSession('window', 'same', first.generation, 'resume')).toEqual({
      kind: 'unknown',
    });
    expect(resume).not.toHaveBeenCalled();
    const pending = sessions.openSession('window', 'same', second.generation, 'resume');
    const duplicate = sessions.openSession('window', 'same', second.generation, 'resume');
    const reload = sessions.openSession('window', 'same', row().generation, 'resume');
    expect(await pending).toEqual({ kind: 'resumable' });
    expect(await duplicate).toEqual({ kind: 'unknown' });
    expect(await reload).toEqual({ kind: 'unknown' });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume.mock.calls[0]?.[0]).not.toHaveProperty('text');
  });
});
