import { describe, expect, it, vi } from 'vitest';
import type { ReviewDraftSnapshot } from '../../src/forge/reviewDraft';
import {
  runReviewDraftFlow,
  type ReviewDraftFlowDeps,
  type ReviewDraftProvider,
} from '../../src/forge/reviewDraftFlow';

const REPO = 'https://github.com/o/r';
const V1 = '1'.repeat(40);
const V2 = '2'.repeat(40);

function snapshotAt(headSha: string, line: string): ReviewDraftSnapshot {
  return {
    host: 'github',
    repoId: REPO,
    prNumber: 12,
    headSha,
    hunks: [
      {
        id: 'hunk:a.ts:0',
        path: 'a.ts',
        header: '@@ -1 +1 @@',
        newStart: 1,
        newEnd: 1,
        text: `+${line}`,
      },
      {
        id: 'hunk:b.ts:0',
        path: 'b.ts',
        header: '@@ -1 +1 @@',
        newStart: 1,
        newEnd: 1,
        text: '+選ばない行',
      },
    ],
    comments: [
      {
        id: 'comment:9',
        author: 'alice',
        body: '指摘の本文',
        path: 'a.ts',
        line: 1,
        url: `${REPO}/pull/12#discussion_r9`,
      },
    ],
  };
}

function deps(overrides: Partial<ReviewDraftFlowDeps> = {}): ReviewDraftFlowDeps & {
  open: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
} {
  const open = vi.fn((_provider: ReviewDraftProvider, _draft: string) => Promise.resolve(true));
  const warn = vi.fn();
  return {
    fetchSnapshot: () => Promise.resolve({ ok: true, snapshot: snapshotAt(V1, '古い行') }),
    fetchHead: () => Promise.resolve({ ok: true, repoId: REPO, prNumber: 12, headSha: V1 }),
    pickItems: () => Promise.resolve(['hunk:a.ts:0', 'comment:9']),
    pickProvider: () => Promise.resolve('claude'),
    confirm: () => Promise.resolve(true),
    askReselect: () => Promise.resolve(false),
    ...overrides,
    open,
    warn,
  };
}

describe('runReviewDraftFlow', () => {
  it.each<ReviewDraftProvider>(['claude', 'codex', 'antigravity'])(
    '%sの新しい会話へ、同じPRの選んだ範囲だけを入れる',
    async (provider) => {
      const d = deps({ pickProvider: () => Promise.resolve(provider) });
      const outcome = await runReviewDraftFlow(d);
      expect(outcome).toMatchObject({ kind: 'opened', provider });
      expect(d.open).toHaveBeenCalledTimes(1);
      const [calledProvider, draft] = d.open.mock.calls[0] as [ReviewDraftProvider, string];
      expect(calledProvider).toBe(provider);
      expect(draft).toContain('PR #12');
      expect(draft).toContain('+古い行');
      expect(draft).toContain('指摘の本文');
      expect(draft).not.toContain('選ばない行');
    },
  );

  it('確認に送信先と取り込む内容を出し、送信しないことを書く', async () => {
    const confirm = vi.fn(() => Promise.resolve(false));
    const d = deps({ confirm });
    const outcome = await runReviewDraftFlow(d);
    expect(outcome).toEqual({ kind: 'cancelled' });
    expect(d.open).not.toHaveBeenCalled();
    const [confirmation] = confirm.mock.calls[0] as unknown as [
      { message: string; detail: string },
    ];
    expect(confirmation.message).toContain(
      'Claude Codeの新しい会話の入力欄へ入れます。送信はしません。',
    );
    expect(confirmation.message).toContain('差分1件・指摘1件');
    expect(confirmation.detail).toContain('差分 a.ts L1-1');
    expect(confirmation.detail).toContain('指摘 @alice a.ts:1');
  });

  it('選んだ後にPRが更新されたら以前の行を送らず、選び直した内容だけを入れる', async () => {
    const snapshots = [snapshotAt(V1, '古い行'), snapshotAt(V2, '新しい行')];
    const heads = [V2, V2];
    const pickItems = vi.fn(() => Promise.resolve(['hunk:a.ts:0']));
    const askReselect = vi.fn((_message: string) => Promise.resolve(true));
    const pickProvider = vi.fn(() => Promise.resolve<ReviewDraftProvider>('codex'));
    const d = deps({
      fetchSnapshot: () =>
        Promise.resolve({ ok: true, snapshot: snapshots.shift() as ReviewDraftSnapshot }),
      fetchHead: () =>
        Promise.resolve({ ok: true, repoId: REPO, prNumber: 12, headSha: heads.shift() as string }),
      pickItems,
      askReselect,
      pickProvider,
    });
    const outcome = await runReviewDraftFlow(d);
    expect(outcome).toMatchObject({ kind: 'opened', provider: 'codex' });
    expect(askReselect).toHaveBeenCalledTimes(1);
    expect(askReselect.mock.calls[0]?.[0]).toContain('選び直して');
    expect(pickItems).toHaveBeenCalledTimes(2);
    // 送信先は選び直しの間で引き継ぐ
    expect(pickProvider).toHaveBeenCalledTimes(1);
    const draft = d.open.mock.calls[0]?.[1] as string;
    expect(draft).toContain('+新しい行');
    expect(draft).not.toContain('古い行');
    expect(draft).toContain(V2);
  });

  it('PRが更新されて選び直さなければ、何も入れない', async () => {
    const d = deps({
      fetchHead: () => Promise.resolve({ ok: true, repoId: REPO, prNumber: 12, headSha: V2 }),
    });
    expect(await runReviewDraftFlow(d)).toEqual({ kind: 'stale' });
    expect(d.open).not.toHaveBeenCalled();
  });

  it('先端を取り直せない（アクセス失効など）ときは入れずに知らせる', async () => {
    const d = deps({
      fetchHead: () => Promise.resolve({ ok: false, message: 'もう一度開いてください' }),
    });
    expect(await runReviewDraftFlow(d)).toMatchObject({ kind: 'failed' });
    expect(d.open).not.toHaveBeenCalled();
    expect(d.warn).toHaveBeenCalledWith('もう一度開いてください');
  });

  it('選択や送信先を取り消したら何もしない', async () => {
    expect(await runReviewDraftFlow(deps({ pickItems: () => Promise.resolve(undefined) }))).toEqual(
      {
        kind: 'cancelled',
      },
    );
    expect(await runReviewDraftFlow(deps({ pickItems: () => Promise.resolve([]) }))).toEqual({
      kind: 'cancelled',
    });
    const d = deps({ pickProvider: () => Promise.resolve(undefined) });
    expect(await runReviewDraftFlow(d)).toEqual({ kind: 'cancelled' });
    expect(d.open).not.toHaveBeenCalled();
  });

  it('入力欄へ入れられなかったら失敗として知らせる', async () => {
    const d = deps();
    d.open.mockResolvedValueOnce(false);
    expect(await runReviewDraftFlow(d)).toMatchObject({ kind: 'failed' });
    expect(d.warn).toHaveBeenCalledTimes(1);
  });

  it('PRの更新が続くときは上限で止める', async () => {
    let n = 0;
    const d = deps({
      fetchSnapshot: () => Promise.resolve({ ok: true, snapshot: snapshotAt(V1, '行') }),
      fetchHead: () => {
        n += 1;
        return Promise.resolve({ ok: true, repoId: REPO, prNumber: 12, headSha: V2 });
      },
      askReselect: () => Promise.resolve(true),
    });
    expect(await runReviewDraftFlow(d)).toMatchObject({ kind: 'failed' });
    expect(n).toBe(5);
    expect(d.open).not.toHaveBeenCalled();
  });

  it('選べる差分も指摘も無ければ、選択を出さずに知らせる', async () => {
    const pickItems = vi.fn(() => Promise.resolve(['hunk:a.ts:0']));
    const d = deps({
      fetchSnapshot: () =>
        Promise.resolve({
          ok: true,
          snapshot: { ...snapshotAt(V1, '行'), hunks: [], comments: [] },
        }),
      pickItems,
    });
    expect(await runReviewDraftFlow(d)).toMatchObject({ kind: 'failed' });
    expect(pickItems).not.toHaveBeenCalled();
    expect(d.warn).toHaveBeenCalledTimes(1);
  });

  it('途中の処理が例外を投げても、失敗として知らせる', async () => {
    const d = deps({ fetchHead: () => Promise.reject(new Error('spawn gh ENOENT')) });
    const outcome = await runReviewDraftFlow(d);
    expect(outcome).toMatchObject({ kind: 'failed' });
    if (outcome.kind === 'failed') expect(outcome.message).toContain('spawn gh ENOENT');
    expect(d.warn).toHaveBeenCalledTimes(1);
    expect(d.open).not.toHaveBeenCalled();
  });
});
