import { describe, expect, it, vi } from 'vitest';

import { MAX_REMEMBERED_SENDS, SendLog } from '../../src/antigravity/listControl';
import { parseAntigravityControl, runAntigravityControl } from '../../src/view/antigravityControl';
import { checkWebMessage } from '../../src/view/missionControlWebPolicy';

const target = { threadId: 'conversation-1', cwd: '/w/app' };
const send = {
  ...target,
  action: 'send',
  text: '秘密の指示',
  model: 'm',
  mode: 'default',
  operationId: 'op',
};

describe('一覧からのAntigravityの操作の受け口（Issue #2654）', () => {
  it('対応する操作だけを、余計な項目を落として受ける', () => {
    expect(parseAntigravityControl({ ...send, type: 'x', attachments: ['a'] })).toEqual(send);
    expect(parseAntigravityControl({ ...target, action: 'interrupt', text: 'x' })).toEqual({
      ...target,
      action: 'interrupt',
    });
  });

  it.each(['fork', 'rename', 'handoff', 'rewind', 'clear', 'approvalDecision', 'open', undefined])(
    '対象外の操作%sは断り、タブの処理を呼ばない',
    async (action) => {
      const control = vi.fn();
      const log = { info: vi.fn(), warn: vi.fn() };
      const reply = await runAntigravityControl({ ...send, action }, control, log);
      expect(reply).toEqual({ ok: false, error: 'Antigravityの会話では使えない操作です' });
      expect(control).not.toHaveBeenCalled();
    },
  );

  it.each([
    { threadId: '' },
    { threadId: 'a\nb' },
    { cwd: undefined },
    { text: ' ' },
    { model: undefined },
    { mode: 1 },
    { operationId: '' },
    { operationId: 'x'.repeat(257) },
  ])('形の正しくない送信を断る: %j', (patch) => {
    expect(typeof parseAntigravityControl({ ...send, ...patch })).toBe('string');
  });

  it.each([{ setting: 'approvalLevel', value: 'x' }, { setting: 'model', value: '' }, {}])(
    '形の正しくない設定の変更を断る: %j',
    (patch) => {
      expect(typeof parseAntigravityControl({ ...target, action: 'changeSetting', ...patch })).toBe(
        'string',
      );
    },
  );

  it('次の1件の送り方は割り込みだけを残し、待機は既定として落とし、知らない値は断る（Issue #2400）', () => {
    expect(parseAntigravityControl({ ...send, sendMode: 'interrupt' })).toEqual({
      ...send,
      sendMode: 'interrupt',
    });
    expect(parseAntigravityControl({ ...send, sendMode: 'wait' })).toEqual(send);
    expect(typeof parseAntigravityControl({ ...send, sendMode: 'steer' })).toBe('string');
    expect(typeof parseAntigravityControl({ ...send, sendMode: true })).toBe('string');
  });

  it('割り込みを受けたら、止まってから送ると返す（Issue #2400）', async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const accepted = vi.fn(async () => ({ outcome: 'interrupting' as const, isRepeat: false }));
    await expect(
      runAntigravityControl({ ...send, sendMode: 'interrupt' }, accepted, log),
    ).resolves.toEqual({
      ok: true,
      message: '応答を止めています。止まったら、この指示を次の1件として送ります',
    });
    expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ sendMode: 'interrupt' }));
  });

  it('結果を返し、本文を含めずにログへ1行残す', async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const accepted = vi.fn(async () => ({ outcome: 'queued' as const, isRepeat: false }));
    await expect(runAntigravityControl(send, accepted, log)).resolves.toEqual({
      ok: true,
      message: '応答中のため、待ち行列へ入れました',
    });
    const refused = async () => Promise.reject(new Error('停止の処理中です'));
    await expect(runAntigravityControl(send, refused, log)).resolves.toEqual({
      ok: false,
      error: '停止の処理中です',
    });
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([log.info.mock.calls, log.warn.mock.calls])).not.toContain('秘密の指示');
  });

  it('ブラウザーからは、実行モードの変更と対象外の操作を断る', () => {
    const isAllowed = (patch: object) =>
      checkWebMessage({ type: 'antigravityControl', seq: 1, ...target, ...patch }).allowed;
    expect(isAllowed({ action: 'reveal' })).toBe(true);
    expect(isAllowed({ action: 'interrupt' })).toBe(true);
    expect(isAllowed(send)).toBe(true);
    expect(isAllowed({ action: 'changeSetting', setting: 'model', value: 'm' })).toBe(true);
    expect(isAllowed({ action: 'changeSetting', setting: 'mode', value: 'plan' })).toBe(false);
    expect(isAllowed({ action: 'changeSetting', value: 'auto' })).toBe(false);
    expect(isAllowed({ action: 'fork' })).toBe(false);
    expect(isAllowed({})).toBe(false);
  });

  it('送信の控えは上限を超えたら、結果の決まった古いものから捨てる', async () => {
    const log = new SendLog();
    const run = vi.fn(async () => 'sent' as const);
    log.once('pending', () => new Promise(() => undefined));
    for (let i = 0; i <= MAX_REMEMBERED_SENDS; i += 1) log.once(String(i), run);
    await Promise.resolve();
    await Promise.resolve();
    expect(log.once('pending', run).isRepeat).toBe(true);
    expect(log.once(String(MAX_REMEMBERED_SENDS), run).isRepeat).toBe(true);
    // 未確定の1件を残すので、結果の決まった古いものを2件捨てる
    expect(log.once('2', run).isRepeat).toBe(true);
    expect(log.once('1', run).isRepeat).toBe(false);
  });
});
