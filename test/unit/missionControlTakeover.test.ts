import { describe, expect, it, vi } from 'vitest';
import { readUncommittedChanges, runTakeoverRequest } from '../../src/view/missionControlTakeover';

const ref = { provider: 'claude', sessionId: 'a' } as const;
const summary = { goal: '目的', progress: '', remaining: '', changes: '' };

function setup() {
  const takeovers = {
    status: vi.fn(() => ({ state: 'idle' as const, outcome: undefined })),
    draft: vi.fn(async () => ({ id: 'd', summary })),
    transfer: vi.fn(
      (): { review: { id: string; summary: typeof summary } } | { done: Promise<void> } => ({
        done: new Promise(() => undefined),
      }),
    ),
    cancel: vi.fn(() => false),
    recheck: vi.fn(async () => false),
    release: vi.fn(),
  };
  const identify = vi.fn(() => ({
    displayName: undefined,
    rootLabel: 'WSL',
    verified: false,
    verifiedAt: undefined,
  }));
  const run = (request: unknown) => runTakeoverRequest({ takeovers, identify }, ref, '/w', request);
  return { identify, run, takeovers };
}

describe('Mission Controlからの担当CLIの交代（Issue #2428）', () => {
  it('交代先は今と違うCLIだけを、実行先とアカウント付きで出す', async () => {
    const { run } = setup();
    expect(await run({ op: 'status' })).toEqual({
      kind: 'view',
      view: {
        place: '/w',
        destinations: [
          { provider: 'codex', label: 'Codex', where: 'WSL · アカウント未確認' },
          { provider: 'antigravity', label: 'Antigravity', where: 'WSL · アカウント未確認' },
        ],
        state: 'idle',
        outcome: undefined,
      },
    });
  });

  it('交代は終わりを待たずに返し、画面の作業場所は使わない', async () => {
    const { run, takeovers } = setup();
    const result = await run({
      op: 'transfer',
      draftId: 'd',
      destination: 'codex',
      summary: { ...summary, extra: 'x' },
      cwd: '/other',
    });
    expect(result).toMatchObject({ kind: 'view', view: { place: '/w' } });
    expect(takeovers.transfer).toHaveBeenCalledWith(ref, 'd', 'codex', summary);
  });

  it('伏せ字で変わった文面は、下書きとして返して再承認を求める', async () => {
    const { run, takeovers } = setup();
    const review = { id: 'd', summary: { ...summary, goal: '伏せた目的' } };
    takeovers.transfer.mockReturnValue({ review });
    expect(
      await run({ op: 'transfer', draftId: 'd', destination: 'codex', summary }),
    ).toMatchObject({ draft: review, message: expect.stringContaining('もう一度') });
  });

  it('停止を確かめられないままなら、その旨を返す', async () => {
    const { run, takeovers } = setup();
    expect(await run({ op: 'recheck' })).toMatchObject({
      message: expect.stringContaining('まだ確かめられません'),
    });
    takeovers.recheck.mockResolvedValue(true);
    expect(await run({ op: 'recheck' })).toMatchObject({ message: undefined });
  });

  it('形の崩れた要求では何もしない', async () => {
    const { run, takeovers } = setup();
    const transfer = { op: 'transfer', draftId: 'd', destination: 'codex', summary };
    for (const bad of [
      null,
      {},
      { op: 'x' },
      { ...transfer, draftId: 1 },
      { ...transfer, destination: 'gemini' },
      { ...transfer, summary: { ...summary, goal: '' } },
    ])
      await expect(run(bad)).rejects.toThrow();
    expect(takeovers.transfer).not.toHaveBeenCalled();
  });

  it('変更の一覧はgitの2つの出力をつなぎ、失敗は例外にする', async () => {
    const outputs = [' M a.ts\n', ' a.ts | 2 +-\n'];
    const git = {
      run: vi.fn(async () => ({ code: 0, stdout: outputs.shift() ?? '', stderr: '' })),
    };
    expect(await readUncommittedChanges(git, '/w')).toBe(' M a.ts\n\n a.ts | 2 +-');
    git.run.mockResolvedValue({ code: 1, stdout: '', stderr: 'x' });
    await expect(readUncommittedChanges(git, '/w')).rejects.toThrow('読み取れません');
  });
});
