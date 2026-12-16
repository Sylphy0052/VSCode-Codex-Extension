import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { checkWebControl } from '../../src/view/missionControlWeb';
import { CITATION_ELSEWHERE_ERROR } from '../../src/provider/sharedReferences';

const session = {
  windowId: '11111111-1111-4111-8111-111111111111',
  provider: 'claude' as const,
  threadId: 't1',
  handoffKept: undefined,
};
const id = createHash('sha256')
  .update(JSON.stringify([session.windowId, session.provider, session.threadId]))
  .digest('hex');

describe('checkWebControl（旧WebUIの操作の確認）', () => {
  it('参照資料の引用を含む本文は、共有先を照合できないので送らない（Issue #2416）', () => {
    expect(
      checkWebControl({ id, action: 'send', text: '前置き\n[[ref:a@1]] 資料\n本文\n[[/ref:a]]' }, [
        session,
      ]),
    ).toEqual({ ok: false, error: CITATION_ELSEWHERE_ERROR });
  });

  it('境界行の無い本文は送り先と操作を返し、知らない会話・空の本文は断る', () => {
    expect(checkWebControl({ id, action: 'send', text: 'こんにちは' }, [session])).toMatchObject({
      target: { threadId: 't1' },
      action: { kind: 'send', text: 'こんにちは' },
    });
    expect(checkWebControl({ id: 'x', action: 'send', text: 'a' }, [session])).toMatchObject({
      ok: false,
    });
    expect(checkWebControl({ id, action: 'send', text: '  ' }, [session])).toMatchObject({
      ok: false,
    });
    expect(checkWebControl(null, [session])).toMatchObject({ ok: false });
  });
});
