import { describe, expect, it } from 'vitest';
import { LineageBanners, type LineageOriginReader } from '../../src/view/lineageBanner';
import type { LineageOrigin } from '../../src/view/lineageOrigin';
import { lineageTargetOf } from '../../src/view/missionControlView';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

function setup(read: LineageOriginReader) {
  const asked: string[] = [];
  const posted: (LineageOrigin | null)[] = [];
  const banners = new LineageBanners<object>(
    (id, onOrigin) => {
      asked.push(id);
      return read(id, onOrigin);
    },
    (_, view) => posted.push(view),
  );
  return { banners, asked, posted, entry: {} };
}

describe('会話の上部の帯（Issue #2742）', () => {
  it('同じ会話の間は1回だけ読み、前のセッションがあるときだけ送る', async () => {
    const child = setup(async () => ({ kind: 'handoff', generation: 3 }));
    for (let i = 0; i < 3; i += 1) child.banners.observe(child.entry, 'a');
    await flush();
    child.banners.observe(child.entry, 'a');
    expect(child.asked).toEqual(['a']);
    expect(child.posted).toEqual([{ kind: 'handoff', generation: 3 }]);

    const first = setup(async () => undefined);
    first.banners.observe(first.entry, 'a');
    await flush();
    expect(first.posted).toEqual([]);
  });

  it('題名を待つ間も帯を先に出し、待つ間に会話が替わったら消す', async () => {
    const waiting = new Map<string, (view: LineageOrigin) => void>();
    const s = setup((id, onOrigin) => {
      onOrigin?.({ kind: 'handoff' }, 'p');
      return new Promise((resolve) => waiting.set(id, resolve));
    });
    s.banners.observe(s.entry, 'a');
    await flush();
    expect(s.posted).toEqual([{ kind: 'handoff' }]);
    const full: LineageOrigin = { kind: 'handoff', parentTitle: '前の題名' };
    waiting.get('a')?.(full);
    await flush();
    expect(s.posted).toEqual([{ kind: 'handoff' }, full]);
    // 読み直しの間は、出ている題名を消さない
    s.banners.reload(s.entry);
    await flush();
    expect(s.posted).toHaveLength(2);

    const moved = setup((_id, onOrigin) => {
      onOrigin?.({ kind: 'fork' }, 'p');
      return new Promise(() => undefined);
    });
    moved.banners.observe(moved.entry, 'a');
    moved.banners.observe(moved.entry, undefined);
    expect(moved.posted).toEqual([{ kind: 'fork' }, null]);
  });

  it('読み直しで題名を読めなければ、出ている帯を残し、次に準備ができたときに読み直す', async () => {
    const full: LineageOrigin = { kind: 'handoff', parentTitle: '前の題名' };
    let broken = false;
    const s = setup(async (_id, onOrigin) => {
      onOrigin?.({ kind: 'handoff' }, 'p');
      if (broken) throw new Error('読めない');
      return full;
    });
    s.banners.observe(s.entry, 'a');
    await flush();
    broken = true;
    s.banners.reload(s.entry);
    await flush();
    expect(s.posted.at(-1)).toEqual(full);
    broken = false;
    s.banners.resend(s.entry, 'a');
    await flush();
    expect(s.asked).toHaveLength(3);
    expect(s.posted.at(-1)).toEqual(full);
  });

  it('読み直しで題名だけ読めなければ、新しいつながりを出し、題名は前と同じ会話のときだけ残す', async () => {
    const reread = async (parent: string): Promise<LineageOrigin | null | undefined> => {
      let again = false;
      const s = setup(async (_id, onOrigin) => {
        if (!again) {
          onOrigin?.({ kind: 'handoff' }, 'p');
          return { kind: 'handoff', parentTitle: '前の題名' };
        }
        onOrigin?.({ kind: 'handoff', generation: 4 }, parent);
        throw new Error('読めない');
      });
      s.banners.observe(s.entry, 'a');
      await flush();
      again = true;
      s.banners.reload(s.entry);
      await flush();
      return s.posted.at(-1);
    };
    expect(await reread('p')).toEqual({
      kind: 'handoff',
      generation: 4,
      parentTitle: '前の題名',
    });
    expect(await reread('q')).toEqual({ kind: 'handoff', generation: 4 });
  });

  it('会話が替わったら帯を消し、新しい会話の分を出す', async () => {
    const s = setup(async (id) => (id === 'a' ? { kind: 'fork' } : undefined));
    s.banners.observe(s.entry, 'a');
    await flush();
    s.banners.observe(s.entry, undefined);
    s.banners.observe(s.entry, 'b');
    await flush();
    expect(s.posted).toEqual([{ kind: 'fork' }, null]);
  });

  it('開いた後につながりが書かれたら読み直して出す', async () => {
    let written = false;
    const s = setup(async () => (written ? { kind: 'handoff' } : undefined));
    s.banners.observe(s.entry, 'a');
    await flush();
    written = true;
    s.banners.reload(s.entry);
    await flush();
    expect(s.posted).toEqual([{ kind: 'handoff' }]);
    // 画面を作り直したら、読み直さずに同じ内容を送る
    s.banners.resend(s.entry, 'a');
    expect(s.posted).toHaveLength(2);
    expect(s.asked).toHaveLength(2);
  });

  it('状態の変化が届いていない会話も、画面の準備ができたら読んで出す', async () => {
    const s = setup(async () => ({ kind: 'handoff' }));
    s.banners.resend(s.entry, 'a');
    await flush();
    expect(s.posted.at(-1)).toEqual({ kind: 'handoff' });
    expect(s.asked).toEqual(['a']);
  });

  it('読み取りに失敗した会話は、次に画面の準備ができたときに読み直す', async () => {
    let broken = true;
    const s = setup(async () => {
      if (broken) throw new Error('EIO');
      return { kind: 'handoff' };
    });
    s.banners.observe(s.entry, 'a');
    await flush();
    // 応答中に細かく届く状態の変化では読み直さない
    s.banners.observe(s.entry, 'a');
    expect(s.asked).toEqual(['a']);
    broken = false;
    s.banners.resend(s.entry, 'a');
    await flush();
    expect(s.asked).toEqual(['a', 'a']);
    expect(s.posted.at(-1)).toEqual({ kind: 'handoff' });
  });

  it('同じ会話の読み直しが重なっても、後から始めた読み取りの結果を残す', async () => {
    const waiting: ((origin: LineageOrigin | undefined) => void)[] = [];
    const s = setup(() => new Promise((resolve) => waiting.push(resolve)));
    s.banners.observe(s.entry, 'a');
    s.banners.reload(s.entry);
    waiting[1]?.({ kind: 'handoff', generation: 2 });
    await flush();
    waiting[0]?.(undefined);
    await flush();
    expect(s.posted).toEqual([{ kind: 'handoff', generation: 2 }]);
  });

  it('遅れて届いた前の会話の結果を、今の会話へ出さない', async () => {
    const waiting = new Map<string, (origin: LineageOrigin | undefined) => void>();
    const s = setup((id) => new Promise((resolve) => waiting.set(id, resolve)));
    s.banners.observe(s.entry, 'a');
    s.banners.observe(s.entry, 'b');
    waiting.get('b')?.(undefined);
    waiting.get('a')?.({ kind: 'handoff' });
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
