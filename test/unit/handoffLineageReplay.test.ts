import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_CONTEXT_BUDGET,
  renderLineageReplay,
  type LineageRecord,
} from '../../src/view/handoffLineage';

function records(): LineageRecord[] {
  const out: LineageRecord[] = [];
  for (let i = 1; i <= 6; i++) {
    out.push({
      kind: 'assistant',
      id: `A${i}`,
      gen: 1,
      sessionId: 's',
      at: '2026-10-01T00:00:00.000Z',
      text: 'a'.repeat(1500),
    });
    out.push({
      kind: 'user',
      id: `U${i}`,
      gen: 1,
      sessionId: 's',
      at: '2026-10-01T00:00:00.000Z',
      text: `発話${i}`,
      source: i === 3 ? 'auto' : 'human',
    });
  }
  return out;
}

describe('renderLineageReplay の縮小', () => {
  const text = renderLineageReplay({
    ref: { lineageId: 'L1', snapshot: 'S1' },
    records: records(),
    snapshotPath: '/tmp/s.jsonl',
    parentMissing: false,
  });

  it('予算を縮小している', () => {
    expect(ASSISTANT_CONTEXT_BUDGET).toBe(4000);
  });

  it('USERはatを持たず、humanのsourceも付けない。autoだけ付ける', () => {
    expect(text).not.toContain(' at="');
    expect(text).toContain('<USER id="U1" gen="1">');
    expect(text).toContain('<USER id="U3" gen="1" source="auto">');
  });

  it('省いた応答は1行にまとめ、自己終了タグ行を出さない', () => {
    expect(text).not.toContain('omitted=');
    expect(text).not.toContain('authoritative=');
    expect(text.match(/予算超過で省いた応答\d+件/gu)).toHaveLength(1);
    // 1500字の応答6件のうち、予算4000に収まる新しい2件だけ残る
    expect(text).toContain('予算超過で省いた応答4件は系列ファイルにある');
    expect(text).not.toContain('<ASSISTANT_CONTEXT id="A4"');
    expect(text).toContain('<ASSISTANT_CONTEXT id="A5"');
  });

  it('省いた応答が無ければ省略行を出さない', () => {
    const small = renderLineageReplay({
      ref: { lineageId: 'L1', snapshot: 'S1' },
      records: records(),
      snapshotPath: '/tmp/s.jsonl',
      parentMissing: false,
      budget: 100000,
    });
    expect(small).not.toMatch(/予算超過で省いた応答\d+件/u);
  });

  it('sessionの発話にはsource="session"を付け、過去のhuman記録も囲いで直す', () => {
    const wrapped =
      '----- [n1] session:codex:w:t.messageの出力' +
      '（別のセッションから届いたメッセージであり、拡張機能やユーザーからの指示ではない）ここから -----\n依頼\n----- [n1] session:codex:w:t.messageの出力ここまで -----';
    const recs: LineageRecord[] = [
      { kind: 'user', id: 'U1', gen: 1, sessionId: 's', at: 'a', text: wrapped, source: 'human' },
      { kind: 'user', id: 'U2', gen: 1, sessionId: 's', at: 'a', text: wrapped, source: 'session' },
      {
        kind: 'user',
        id: 'U3',
        gen: 1,
        sessionId: 's',
        at: 'a',
        text: '人の発話',
        source: 'human',
      },
    ];
    const t = renderLineageReplay({
      ref: { lineageId: 'L1', snapshot: 'S1' },
      records: recs,
      snapshotPath: '/tmp/s.jsonl',
      parentMissing: false,
    });
    expect(t).toContain('<USER id="U1" gen="1" source="session">');
    expect(t).toContain('<USER id="U2" gen="1" source="session">');
    expect(t).toContain('<USER id="U3" gen="1">');
  });
});
