import { describe, expect, it, vi } from 'vitest';

import { MAX_REMEMBERED_SENDS, SendLog } from '../../src/antigravity/listControl';
import {
  parseAntigravityControl,
  runAntigravityCapabilities,
  runAntigravityControl,
} from '../../src/view/antigravityControl';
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
    expect(parseAntigravityControl({ ...send, type: 'x', extra: ['a'] })).toEqual(send);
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
    expect(accepted).toHaveBeenCalledWith(
      expect.objectContaining({ sendMode: 'interrupt' }),
      expect.any(Function),
    );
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

  it('照合を渡さない受け口では、引用の印がある本文を断る（Issue #2716）', async () => {
    const delivered = vi.fn();
    const reply = await runAntigravityControl(
      { ...send, text: '[[ref:x@1]] 題名\n本文\n[[/ref:x]]' },
      (request, prepareSend) => {
        if (request.action === 'send') delivered(prepareSend(request.text));
        return Promise.resolve({ outcome: 'sent', isRepeat: false });
      },
      { info: vi.fn(), warn: vi.fn() },
    );
    expect(reply).toMatchObject({ ok: false });
    expect(delivered).not.toHaveBeenCalled();
  });

  it('モデルの自動選択の設定と解除を受け、形の正しくない値は断る（Issue #2426）', () => {
    const change = (value: unknown) =>
      parseAntigravityControl({ ...target, action: 'changeSetting', setting: 'autoModel', value });
    const request = { light: 'lite', heavy: 'pro', amount: 1 };
    expect(change({ ...request, extra: 'x' })).toEqual({
      ...target,
      action: 'changeSetting',
      setting: 'autoModel',
      value: request,
    });
    expect(change(null)).toMatchObject({ setting: 'autoModel', value: null });
    for (const value of [undefined, 'lite', { ...request, amount: 0 }, { ...request, light: '' }])
      expect(typeof change(value)).toBe('string');
  });

  it('自動圧縮のしきい値と解除を受け、1〜99の整数でない値は断る（Issue #2720）', () => {
    const change = (value: unknown) =>
      parseAntigravityControl({
        ...target,
        action: 'changeSetting',
        setting: 'compactThreshold',
        value,
      });
    for (const value of [1, 99, null])
      expect(change(value)).toEqual({
        ...target,
        action: 'changeSetting',
        setting: 'compactThreshold',
        value,
      });
    for (const value of [0, 100, 50.5, '50', undefined, NaN])
      expect(typeof change(value)).toBe('string');
  });

  it('追加するリポジトリの一覧を受け、形の正しくない値は断る（Issue #2420）', () => {
    const change = (value: unknown) =>
      parseAntigravityControl({ ...target, action: 'changeSetting', setting: 'roots', value });
    expect(change([{ path: '/r', access: 'read', extra: 1 }])).toEqual({
      ...target,
      action: 'changeSetting',
      setting: 'roots',
      value: [{ path: '/r', access: 'read' }],
    });
    expect(change([])).toMatchObject({ setting: 'roots', value: [] });
    for (const value of [undefined, null, '/r', [{ path: '/r', access: 'rw' }], [{ path: '' }]])
      expect(typeof change(value)).toBe('string');
  });

  it('添付は名前と中身だけを受け、枚数・大きさ・形が正しくなければ送信ごと断る（Issue #2717）', () => {
    const image = { name: 'a.png', dataUrl: 'data:image/png;base64,AAAA' };
    const parse = (attachments: unknown) => parseAntigravityControl({ ...send, attachments });
    expect(parse([{ ...image, file: { path: '/w/a.png' } }])).toEqual({
      ...send,
      attachments: [image],
    });
    const tooLarge = { ...image, dataUrl: `data:image/png;base64,${'A'.repeat(7_200_000)}` };
    for (const value of [null, [], ['a'], [{ name: 'a' }], Array(6).fill(image), [tooLarge]])
      expect(parse(value)).toContain('添付');
  });

  it('ブラウザーからは、実行モードの変更と対象外の操作を断る', () => {
    const isAllowed = (patch: object) =>
      checkWebMessage({ type: 'antigravityControl', seq: 1, ...target, ...patch }).allowed;
    expect(isAllowed({ action: 'reveal' })).toBe(true);
    expect(isAllowed({ action: 'interrupt' })).toBe(true);
    expect(isAllowed(send)).toBe(true);
    // 添付付きの送信も、Claude Code・Codexの`sendWithAttachments`と同じく許す（Issue #2717）
    expect(
      isAllowed({ ...send, attachments: [{ name: 'a', dataUrl: 'data:image/png;base64,AAAA' }] }),
    ).toBe(true);
    expect(isAllowed({ action: 'changeSetting', setting: 'model', value: 'm' })).toBe(true);
    expect(isAllowed({ action: 'changeSetting', setting: 'autoModel', value: null })).toBe(true);
    expect(isAllowed({ action: 'changeSetting', setting: 'compactThreshold', value: 50 })).toBe(
      true,
    );
    expect(isAllowed({ action: 'changeSetting', setting: 'mode', value: 'plan' })).toBe(false);
    expect(isAllowed({ action: 'changeSetting', setting: 'roots', value: [] })).toBe(false);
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

describe('Antigravityの会話のスキル・MCPの照会（Issue #2404）', () => {
  const view = {
    launch: { ok: true as const, phase: 'launch' as const, items: [], warnings: [] },
    runtime: {
      ok: true as const,
      phase: 'runtime' as const,
      items: [
        { kind: 'skill' as const, origin: 'user', name: 'review\nx', state: 'available' as const },
      ],
      warnings: [],
    },
    capturedAt: 1,
  };

  it('会話と作業フォルダーだけをタブへ渡し、名前を整えた一覧を返す', async () => {
    const port = vi.fn().mockResolvedValue(view);
    const reply = await runAntigravityCapabilities({ ...target, action: 'x' }, port, {
      warn: vi.fn(),
    });
    expect(port).toHaveBeenCalledWith(target);
    expect(reply.ok).toBe(true);
    const runtime = reply.ok ? reply.capabilities.runtime : undefined;
    expect(runtime?.ok && runtime.items[0]?.name).toBe('review x');
  });

  it.each([{ threadId: '' }, { threadId: 'a\nb' }, { cwd: '' }, { cwd: 1 }])(
    '会話や作業フォルダーの指定が不正(%o)なら、タブへ渡さず断る',
    async (patch) => {
      const port = vi.fn();
      const reply = await runAntigravityCapabilities({ ...target, ...patch }, port, {
        warn: vi.fn(),
      });
      expect(reply).toEqual({ ok: false, error: '操作の指定が正しくありません' });
      expect(port).not.toHaveBeenCalled();
    },
  );

  it('タブが見つからないなどで断られたら、理由を添えて失敗を返し、ログに残す', async () => {
    const port = vi.fn().mockRejectedValue(new Error('この会話のタブが見つかりません。'));
    const log = { warn: vi.fn() };
    const reply = await runAntigravityCapabilities(target, port, log);
    expect(reply).toEqual({
      ok: false,
      error: '使えるスキル・ツールを取り寄せられませんでした: この会話のタブが見つかりません。',
    });
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('ブラウザー版からの照会も受ける', () => {
    expect(checkWebMessage({ type: 'antigravityCapabilities', seq: 1, ...target }).allowed).toBe(
      true,
    );
  });
});
