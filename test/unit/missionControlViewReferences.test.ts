import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/log';
import { ReferenceStore } from '../../src/view/missionControlReferences';
import { MissionControlViewManager } from '../../src/view/missionControlView';
import type { McSnapshot } from '../../src/webview/missionControl/protocol';
import { __mock, Uri, type FakeWebviewPanel } from '../mocks/vscode';

const log: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const WINDOW = '11111111-1111-4111-8111-111111111111';

function session(threadId: string): McSnapshot['sessions'][number] {
  return {
    windowId: WINDOW,
    provider: 'claude',
    threadId,
    repoKey: 'r',
  } as McSnapshot['sessions'][number];
}

const read = (): McSnapshot => ({
  now: NOW,
  windowId: WINDOW,
  repos: [],
  sessions: [session('t1'), session('t2')],
  stallMs: 300_000,
  pending: [],
});

function memento() {
  const data = new Map<string, unknown>();
  return {
    get: (k: string): unknown => data.get(k),
    update: (k: string, v: unknown): Promise<void> => {
      data.set(k, v);
      return Promise.resolve();
    },
  };
}

function setup(control = vi.fn(() => Promise.resolve({ ok: true }))) {
  const store = new ReferenceStore(memento(), () => NOW);
  const view = new MissionControlViewManager(
    read,
    control,
    Uri.file('/ext') as never,
    log,
    undefined,
    undefined,
    { references: store } as never,
  );
  view.show();
  const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
  panel.webview.simulateMessage({ type: 'ready' });
  const sentOf = (type: string, seq: number): Record<string, unknown> | undefined =>
    panel.webview.sent.find((m) => {
      const r = m as { type?: string; seq?: number };
      return r.type === type && r.seq === seq;
    }) as Record<string, unknown> | undefined;
  const ask = async (seq: number, message: Record<string, unknown>) => {
    panel.webview.simulateMessage({ ...message, seq });
    await vi.waitFor(() => expect(sentOf('reply', seq)).toBeDefined());
    return sentOf('reply', seq) ?? {};
  };
  const send = async (seq: number, threadId: string, text: string) => {
    panel.webview.simulateMessage({
      type: 'control',
      seq,
      windowId: WINDOW,
      provider: 'claude',
      threadId,
      action: 'send',
      text,
    });
    await vi.waitFor(() => expect(sentOf('controlResult', seq)).toBeDefined());
    return sentOf('controlResult', seq) ?? {};
  };
  return { view, panel, store, control, ask, send };
}

/** t1の会話だけに共有した資料を1件保存し、そのidを返す。 */
async function saveForT1(store: ReferenceStore): Promise<string> {
  const saved = await store.save({
    title: '設計メモ',
    body: '本文',
    source: { kind: 'manual', label: 'メモ' },
    allowed: [{ kind: 'conversation', provider: 'claude', threadId: 't1' }],
    expiresAt: NOW + DAY,
  });
  if (!saved.ok) throw new Error('保存に失敗した');
  const id = store.list()[0]?.id;
  if (id === undefined) throw new Error('保存した資料が無い');
  return id;
}

const at = (threadId: string) => ({ windowId: WINDOW, provider: 'claude', threadId });

describe('MissionControlViewManager 参照資料（Issue #2416）', () => {
  it('一覧と挿入は会話の共有先で絞り、古い版・共有先の外・画面に無い会話は断る', async () => {
    const { view, store, ask } = setup();
    const id = await saveForT1(store);

    expect(await ask(1, { type: 'references', usableBy: at('t1') })).toMatchObject({
      ok: true,
      references: [{ id }],
    });
    expect(await ask(2, { type: 'references', usableBy: at('t2') })).toMatchObject({
      ok: true,
      references: [],
    });
    // 会話を指定しない一覧は全件（VS Codeの画面の管理用）
    expect(await ask(3, { type: 'references' })).toMatchObject({ ok: true, references: [{ id }] });

    const cite = await ask(4, { type: 'referenceCite', ...at('t1'), id, revision: 1 });
    expect(cite).toMatchObject({ ok: true });
    expect(cite.citation).toBe(`[[ref:${id}@1]] 設計メモ\n本文\n[[/ref:${id}]]\n`);

    expect(await ask(5, { type: 'referenceCite', ...at('t2'), id, revision: 1 })).toMatchObject({
      ok: false,
      error: expect.stringContaining('この会話では使えない') as unknown,
      references: [],
    });
    expect(await ask(6, { type: 'referenceCite', ...at('t1'), id, revision: 2 })).toMatchObject({
      ok: false,
      error: expect.stringContaining('保存し直されました') as unknown,
    });
    expect(
      await ask(7, { type: 'referenceCite', ...at('t1'), id: 'nope', revision: 1 }),
    ).toMatchObject({ ok: false, error: '参照資料は削除されました' });
    expect(await ask(8, { type: 'referenceCite', ...at('t9'), id, revision: 1 })).toMatchObject({
      ok: false,
      error: '参照資料を使う会話が見つかりません',
    });
    view.dispose();
  });

  it('会話を指定した取消は、応答の一覧と競合の中身をその会話で使える資料に絞る', async () => {
    const { view, store, ask } = setup();
    const id = await saveForT1(store);
    // t2からは使えない資料を取り消すと、一覧はt2で使える分（空）だけを返す
    expect(
      await ask(1, { type: 'referenceRevoke', id, revision: 1, usableBy: at('t2') }),
    ).toMatchObject({ ok: true, references: [] });
    // 古い版での取消は、会話を指定していれば保存済みの中身を返さない
    const stale = await ask(2, { type: 'referenceRevoke', id, revision: 1, usableBy: at('t1') });
    expect(stale).toMatchObject({ ok: false, references: [] });
    expect(stale.referenceConflict).toBeUndefined();
    // 会話を指定しない（VS Codeの画面の管理用）なら全件と保存済みの中身を返す
    const full = await ask(3, { type: 'referenceRevoke', id, revision: 1 });
    expect(full).toMatchObject({ ok: false, references: [{ id }], referenceConflict: { id } });
    expect(await ask(4, { type: 'references', usableBy: at('t9') })).toMatchObject({
      ok: false,
      error: '参照資料を使う会話が見つかりません',
    });
    view.dispose();
  });

  it('送信: 使える引用は見出しへ置き換えて送り、利用を記録する', async () => {
    const { view, store, control, ask, send } = setup();
    const id = await saveForT1(store);
    const cite = await ask(1, { type: 'referenceCite', ...at('t1'), id, revision: 1 });
    const text = `前置き\n${String(cite.citation)}後書き`;

    expect(await send(2, 't1', text)).toMatchObject({ ok: true });
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(
      { windowId: WINDOW, provider: 'claude', threadId: 't1' },
      {
        kind: 'send',
        text: '前置き\n--- 参照資料「設計メモ」（出典: メモ、版1） ---\n本文\n--- 参照資料ここまで ---\n後書き',
        fromUser: true,
      },
    );
    await vi.waitFor(() =>
      expect(store.get(id)?.uses).toMatchObject([{ provider: 'claude', threadId: 't1' }]),
    );
    view.dispose();
  });

  it('送信: 共有先の外・取消済みの引用は送らずに外した下書きを返し、崩れた境界は止める', async () => {
    const { view, store, control, ask, send } = setup();
    const id = await saveForT1(store);
    const cite = await ask(1, { type: 'referenceCite', ...at('t1'), id, revision: 1 });
    const text = `前置き\n${String(cite.citation)}後書き`;

    // 共有先の外の会話へ送ろうとした
    expect(await send(2, 't2', text)).toMatchObject({
      ok: false,
      citationDraft: '前置き\n後書き',
      citationsRemoved: [{ id, title: '設計メモ' }],
    });
    // 挿入した後に共有を取り消した
    const revoked = await store.revoke(id, 1);
    expect(revoked.ok).toBe(true);
    expect(await send(3, 't1', text)).toMatchObject({
      ok: false,
      citationDraft: '前置き\n後書き',
      citationsRemoved: [{ id, reason: 'revoked' }],
    });
    // 閉じの行が崩れている
    expect(await send(4, 't1', `[[ref:${id}@1]] 設計メモ\n本文\n[[/ref:${id}]] x`)).toMatchObject({
      ok: false,
      error: expect.stringContaining('送信を止めました') as unknown,
    });
    expect(control).not.toHaveBeenCalled();
    // 境界行の無い本文は照合せずに送る
    expect(await send(5, 't2', '普通の本文')).toMatchObject({ ok: true });
    expect(control).toHaveBeenCalledTimes(1);
    view.dispose();
  });

  it('指示欄を通らない自由記述（質問への回答）に引用があれば送らない', async () => {
    const { view, panel, control, store, ask } = setup();
    const id = await saveForT1(store);
    const cite = await ask(1, { type: 'referenceCite', ...at('t1'), id, revision: 1 });
    panel.webview.simulateMessage({
      type: 'control',
      seq: 2,
      ...at('t1'),
      action: 'answerQuestion',
      pendingRequestId: 'p',
      answers: { q: [String(cite.citation)] },
    });
    await vi.waitFor(() =>
      expect(panel.webview.sent).toContainEqual(
        expect.objectContaining({ type: 'controlResult', seq: 2, ok: false }),
      ),
    );
    expect(control).not.toHaveBeenCalled();
    view.dispose();
  });

  it('保存先を渡していない画面では、参照資料の操作も引用入りの送信も断る', async () => {
    const control = vi.fn(() => Promise.resolve({ ok: true }));
    const view = new MissionControlViewManager(read, control, Uri.file('/ext') as never, log);
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    panel.webview.simulateMessage({ type: 'references', seq: 1 });
    await vi.waitFor(() =>
      expect(panel.webview.sent.at(-1)).toMatchObject({ type: 'reply', seq: 1, ok: false }),
    );
    panel.webview.simulateMessage({
      type: 'control',
      seq: 2,
      ...at('t1'),
      action: 'send',
      text: '[[ref:a@1]] x\ny\n[[/ref:a]]',
    });
    await vi.waitFor(() =>
      expect(panel.webview.sent.at(-1)).toMatchObject({
        type: 'controlResult',
        seq: 2,
        ok: false,
        error: '引用を確かめられないため送りませんでした',
      }),
    );
    expect(control).not.toHaveBeenCalled();
    view.dispose();
  });
});
