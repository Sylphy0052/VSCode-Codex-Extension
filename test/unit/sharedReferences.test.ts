import { describe, expect, it } from 'vitest';
import {
  applyCitations,
  describeRemoved,
  hasCitationMarker,
  referenceDenial,
  shareReference,
  type ReferenceTarget,
} from '../../src/provider/sharedReferences';
import type { McSharedReference } from '../../src/webview/missionControl/protocol';

const NOW = 1_000_000;
const CLAUDE: ReferenceTarget = { provider: 'claude', threadId: 't1', repoKey: '/repo' };
const CODEX_SAME_REPO: ReferenceTarget = { provider: 'codex', threadId: 'x9', repoKey: '/repo' };
const CODEX_SAME_ID: ReferenceTarget = { provider: 'codex', threadId: 't1', repoKey: '/other' };

function ref(over: Partial<McSharedReference> = {}): McSharedReference {
  return {
    id: 'r1',
    title: '設計メモ',
    body: '本文1\n/slash 行\n',
    source: { kind: 'manual', label: 'メモ' },
    allowed: [{ kind: 'conversation', provider: 'claude', threadId: 't1' }],
    expiresAt: NOW + 1000,
    revision: 2,
    updatedAt: NOW,
    uses: [],
    ...over,
  };
}

const cite = (r: McSharedReference, target: ReferenceTarget = CLAUDE): string => {
  const shared = shareReference(r, r.revision, target, NOW);
  if (!shared.ok) throw new Error(JSON.stringify(shared));
  return shared.citation;
};

describe('referenceDenial', () => {
  it('会話の共有はCLIと会話IDの組で照合する（同じIDの別CLIには届かない）', () => {
    const r = ref();
    expect(referenceDenial(r, CLAUDE, NOW)).toBeUndefined();
    expect(referenceDenial(r, CODEX_SAME_ID, NOW)).toBe('notAllowed');
  });

  it('プロジェクトの共有は、同じリポジトリの会話ならCLIを問わず使える', () => {
    const r = ref({ allowed: [{ kind: 'project', repoKey: '/repo' }] });
    expect(referenceDenial(r, CLAUDE, NOW)).toBeUndefined();
    expect(referenceDenial(r, CODEX_SAME_REPO, NOW)).toBeUndefined();
    expect(referenceDenial(r, CODEX_SAME_ID, NOW)).toBe('notAllowed');
    expect(referenceDenial(r, { provider: 'claude', threadId: 'z' }, NOW)).toBe('notAllowed');
  });

  it('取消は期限より先に判定し、期限は失効時刻ちょうどで切れる', () => {
    expect(referenceDenial(ref({ revokedAt: 5 }), CLAUDE, NOW)).toBe('revoked');
    expect(referenceDenial(ref({ expiresAt: NOW }), CLAUDE, NOW)).toBe('expired');
    expect(referenceDenial(ref({ allowed: [] }), CLAUDE, NOW)).toBe('notAllowed');
  });
});

describe('shareReference', () => {
  it('境界行で囲んだ引用を返す（本文の末尾に改行を補う）', () => {
    const r = ref({ body: 'a\nb' });
    expect(shareReference(r, 2, CLAUDE, NOW)).toEqual({
      ok: true,
      citation: '[[ref:r1@2]] 設計メモ\na\nb\n[[/ref:r1]]\n',
      source: 'メモ',
      revoked: false,
    });
  });

  it('版が違えば挿入しない。共有先の外・取消は理由を返す', () => {
    expect(shareReference(ref(), 1, CLAUDE, NOW)).toEqual({ ok: false, reason: 'stale' });
    expect(shareReference(ref(), 2, CODEX_SAME_ID, NOW)).toEqual({
      ok: false,
      reason: 'notAllowed',
      revoked: false,
    });
    expect(shareReference(ref({ revokedAt: 1 }), 2, CLAUDE, NOW)).toMatchObject({
      revoked: true,
    });
  });
});

describe('applyCitations', () => {
  const store =
    (...refs: McSharedReference[]) =>
    (id: string) =>
      refs.find((r) => r.id === id);

  it('境界行が無ければ照合しない', () => {
    expect(hasCitationMarker('普通の指示\n[ref] だけ')).toBe(false);
    expect(applyCitations('普通の指示', store(), CLAUDE, NOW)).toEqual({ kind: 'none' });
  });

  it('すべて使えれば境界行を見出しと区切りに置き換え、引用の版を返す', () => {
    const r = ref();
    const text = `前置き\n${cite(r)}後書き`;
    expect(applyCitations(text, store(r), CLAUDE, NOW)).toEqual({
      kind: 'ok',
      text: '前置き\n--- 参照資料「設計メモ」（出典: メモ、版2） ---\n本文1\n/slash 行\n--- 参照資料ここまで ---\n後書き',
      used: [{ id: 'r1', revision: 2 }],
    });
  });

  it('挿入後に共有を取り消すと、送らずにその引用だけを外した下書きを返す', () => {
    const a = ref();
    const b = ref({ id: 'r2', title: '別資料', body: 'B\n' });
    const text = `前\n${cite(a)}中\n${cite(b)}後`;
    const result = applyCitations(text, store({ ...a, revokedAt: NOW - 1 }, b), CLAUDE, NOW);
    expect(result).toEqual({
      kind: 'stripped',
      draft: `前\n中\n${cite(b)}後`,
      removed: [{ id: 'r1', title: '設計メモ', reason: 'revoked' }],
    });
  });

  it('下書きの作成後に期限が切れたら、その引用を送らず、ほかの本文を残す', () => {
    const r = ref();
    const text = `お願い\n${cite(r)}以上`;
    expect(applyCitations(text, store(r), CLAUDE, r.expiresAt)).toEqual({
      kind: 'stripped',
      draft: 'お願い\n以上',
      removed: [{ id: 'r1', title: '設計メモ', reason: 'expired' }],
    });
  });

  it('挿入した後に資料が保存し直されたら、古い版の引用は送らずに外す', () => {
    const r = ref();
    const text = `お願い\n${cite(r)}以上`;
    expect(applyCitations(text, store({ ...r, revision: 3 }), CLAUDE, NOW)).toEqual({
      kind: 'stripped',
      draft: 'お願い\n以上',
      removed: [{ id: 'r1', title: '設計メモ', reason: 'stale' }],
    });
  });

  it('別の会話（別のCLI）へ貼り付けた引用は、共有先の外として外す', () => {
    const r = ref();
    const result = applyCitations(cite(r), store(r), CODEX_SAME_ID, NOW);
    expect(result).toMatchObject({ kind: 'stripped', removed: [{ reason: 'notAllowed' }] });
  });

  it('削除済みの資料は境界行の題名で示して外す', () => {
    const text = cite(ref());
    expect(applyCitations(text, store(), CLAUDE, NOW)).toEqual({
      kind: 'stripped',
      draft: '',
      removed: [{ id: 'r1', title: '設計メモ', reason: 'missing' }],
    });
  });

  it('境界行が崩れていて範囲を切り分けられなければ、送らずに確かめてもらう', () => {
    const r = ref();
    const lookup = store(r);
    const whole = cite(r);
    const broken = [
      whole.replace('[[/ref:r1]]\n', ''),
      whole.replace('[[ref:r1@2]] 設計メモ\n', ''),
      whole.replace('[[/ref:r1]]', '[[/ref:r9]]'),
      whole.replace('[[ref:r1@2]]', ' [[ref:r1@2]]'),
      `${whole.replace('[[/ref:r1]]\n', '')}${whole}`,
      '[[ref:手で書いた]]',
    ];
    for (const text of broken) {
      expect(applyCitations(text, lookup, CLAUDE, NOW)).toMatchObject({ kind: 'broken' });
    }
  });

  it('CRLFの下書きも同じに扱う', () => {
    const r = ref();
    const text = cite(r).replace(/\n/gu, '\r\n');
    expect(applyCitations(text, store(r), CLAUDE, NOW)).toMatchObject({ kind: 'ok' });
  });
});

describe('describeRemoved', () => {
  it('外した資料と理由を1行で示す', () => {
    expect(
      describeRemoved([
        { id: 'a', title: 'A', reason: 'expired' },
        { id: 'b', title: 'B', reason: 'revoked' },
      ]),
    ).toContain('「A」（期限が切れた）、「B」（共有が取り消された）');
  });
});
