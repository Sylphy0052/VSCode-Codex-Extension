import { describe, expect, it } from 'vitest';
import { AgyCompaction, findCompactProblem } from '../../src/antigravity/compaction';

const usage = (used: number, size = 1000) => ({ sessionUpdate: 'usage_update', used, size });
const idle = { busy: false, handoffStarted: false };
const done = { stopReason: 'end_turn', usage: { totalTokens: 10 } };

/** しきい値50%で、使用率60%のターンが終わり、圧縮を頼んだ会話。 */
function requested(): AgyCompaction {
  const compaction = new AgyCompaction();
  compaction.setThreshold(50);
  compaction.noteUpdate(usage(600));
  expect(compaction.request(idle)).toContain('60%');
  return compaction;
}

describe('Antigravityの自動圧縮のしきい値（Issue #2720）', () => {
  it('圧縮のコマンドが届いていない版と、まだ一覧が届いていない間は、理由を返す', () => {
    expect(findCompactProblem(['model', 'compact'])).toBeUndefined();
    expect(findCompactProblem(['model'])).toContain('対応していない');
    expect(findCompactProblem(undefined)).toContain('届いていない');
  });

  it('指定が無ければ頼まず、使用率だけを見せる', () => {
    const compaction = new AgyCompaction();
    compaction.noteUpdate(usage(990));
    expect(compaction.request(idle)).toBeUndefined();
    expect(compaction.view()).toMatchObject({
      thresholdPercent: undefined,
      usedPercent: 99,
      effective: 'default',
    });
  });

  it('しきい値と同じ使用率から頼み、届かなければ頼まない', () => {
    const compaction = new AgyCompaction();
    compaction.setThreshold(50);
    expect(compaction.request(idle)).toBeUndefined();
    compaction.noteUpdate(usage(490));
    expect(compaction.request(idle)).toBeUndefined();
    compaction.noteUpdate(usage(500));
    expect(compaction.request(idle)).toBeDefined();
  });

  it('続けて送る指示や引き継ぎがある間は頼まず、次のターンの終わりに頼む', () => {
    const compaction = new AgyCompaction();
    compaction.setThreshold(50);
    compaction.noteUpdate(usage(600));
    expect(compaction.request({ busy: true, handoffStarted: false })).toBeUndefined();
    expect(compaction.request({ busy: false, handoffStarted: true })).toBeUndefined();
    expect(compaction.running).toBe(false);
    expect(compaction.request(idle)).toBeDefined();
  });

  it('同じ使用量が届き直しても頼み直さず、下がってからまた越えたら1回だけ頼む', () => {
    const compaction = requested();
    expect(compaction.settle(done)).toBeUndefined();
    expect(compaction.running).toBe(false);
    compaction.noteUpdate(usage(600));
    expect(compaction.request(idle)).toBeUndefined();
    compaction.noteUpdate(usage(300));
    expect(compaction.request(idle)).toBeUndefined();
    compaction.noteUpdate(usage(700));
    expect(compaction.request(idle)).toBeDefined();
    compaction.settle(done);
    expect(compaction.request(idle)).toBeUndefined();
  });

  it('応答に使用量が付かなければ失敗とし、届いた本文を理由に残して頼み直さない', () => {
    const compaction = requested();
    for (const text of ['context summarization: ', 'HTTP 500'])
      compaction.noteUpdate({ sessionUpdate: 'agent_message_chunk', content: { text } });
    expect(compaction.settle({ stopReason: 'end_turn' })).toBe('context summarization: HTTP 500');
    expect(compaction.view().lastFailure).toBe('context summarization: HTTP 500');
    expect(compaction.running).toBe(false);
    expect(compaction.request(idle)).toBeUndefined();
  });

  it('理由が無い失敗と、途中で止めた圧縮も、失敗として残す', () => {
    const silent = requested();
    expect(silent.settle({ stopReason: 'end_turn' })).toContain('届きませんでした');
    const stopped = requested();
    expect(stopped.settle({ ...done, stopReason: 'cancelled' })).toContain('途中で止まりました');
    expect(stopped.view().lastFailure).toBeDefined();
  });

  it('長い理由は切り詰める', () => {
    expect(requested().fail('x'.repeat(5000)).length).toBeLessThan(400);
  });

  it('既定へ戻すと頼まなくなり、失敗の表示も消える', () => {
    const compaction = requested();
    compaction.fail('理由');
    compaction.setThreshold(undefined);
    expect(compaction.view()).toMatchObject({
      thresholdPercent: undefined,
      lastFailure: undefined,
    });
    compaction.noteUpdate(usage(900));
    expect(compaction.request(idle)).toBeUndefined();
  });
});
