import { describe, expect, it } from 'vitest';
import { LineageBanners, type LineageBannerView } from '../../src/view/lineageBanner';
import type { LineageOrigin } from '../../src/view/lineageOrigin';
import { lineageTargetOf } from '../../src/view/missionControlView';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

function setup(read: (sessionId: string) => Promise<LineageOrigin | undefined>) {
  const asked: string[] = [];
  const posted: (LineageBannerView | null)[] = [];
  const banners = new LineageBanners<object>(
    (id) => {
      asked.push(id);
      return read(id);
    },
    (_, view) => posted.push(view),
  );
  return { banners, asked, posted, entry: {} };
}

describe('会話の上部の帯（Issue #2742）', () => {
  it('同じ会話の間は1回だけ読み、前のセッションがあるときだけ送る', async () => {
    const child = setup(async () => ({ parent: 'p', kind: 'handoff', generation: 3 }));
    for (let i = 0; i < 3; i += 1) child.banners.observe(child.entry, 'a');
    await flush();
    child.banners.observe(child.entry, 'a');
    expect(child.asked).toEqual(['a']);
    // 前のセッションの会話IDは画面へ渡さない
    expect(child.posted).toEqual([{ kind: 'handoff', generation: 3 }]);

    const first = setup(async () => undefined);
    first.banners.observe(first.entry, 'a');
    await flush();
    expect(first.posted).toEqual([]);
  });

  it('会話が替わったら帯を消し、新しい会話の分を出す', async () => {
    const s = setup(async (id) => (id === 'a' ? { parent: 'p', kind: 'fork' } : undefined));
    s.banners.observe(s.entry, 'a');
    await flush();
    s.banners.observe(s.entry, undefined);
    s.banners.observe(s.entry, 'b');
    await flush();
    expect(s.posted).toEqual([{ kind: 'fork', generation: undefined }, null]);
  });

  it('開いた後につながりが書かれたら読み直して出す', async () => {
    let written = false;
    const s = setup(async () => (written ? { parent: 'p', kind: 'handoff' } : undefined));
    s.banners.observe(s.entry, 'a');
    await flush();
    written = true;
    s.banners.reload(s.entry);
    await flush();
    expect(s.posted).toEqual([{ kind: 'handoff', generation: undefined }]);
    // 画面を作り直したら、読み直さずに同じ内容を送る
    s.banners.resend(s.entry, 'a');
    expect(s.posted).toHaveLength(2);
    expect(s.asked).toHaveLength(2);
  });

  it('状態の変化が届いていない会話も、画面の準備ができたら読んで出す', async () => {
    const s = setup(async () => ({ parent: 'p', kind: 'handoff' }));
    s.banners.resend(s.entry, 'a');
    await flush();
    expect(s.posted.at(-1)).toEqual({ kind: 'handoff', generation: undefined });
    expect(s.asked).toEqual(['a']);
  });

  it('遅れて届いた前の会話の結果を、今の会話へ出さない', async () => {
    const waiting = new Map<string, (origin: LineageOrigin | undefined) => void>();
    const s = setup((id) => new Promise((resolve) => waiting.set(id, resolve)));
    s.banners.observe(s.entry, 'a');
    s.banners.observe(s.entry, 'b');
    waiting.get('b')?.(undefined);
    waiting.get('a')?.({ parent: 'p', kind: 'handoff' });
    await flush();
    expect(s.posted).toEqual([]);
  });
});

describe('年表の行き先の引数（Issue #2742）', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  it('CLIの会話の参照と行き先がそろったものだけ受け取る', () => {
    expect(lineageTargetOf({ ref: `codex:${id}`, focus: 'parent', extra: 1 })).toEqual({
      ref: `codex:${id}`,
      focus: 'parent',
    });
    for (const bad of [
      undefined,
      'claude',
      { ref: `claude:${id}` },
      { ref: `claude:${id}`, focus: 'other' },
      { ref: `antigravity:${id}`, focus: 'parent' },
      { ref: 'claude:../../etc/passwd', focus: 'parent' },
      { ref: id, focus: 'current' },
    ]) {
      expect(lineageTargetOf(bad)).toBeUndefined();
    }
  });
});
