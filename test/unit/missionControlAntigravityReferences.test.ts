import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/log';
import { SendLog } from '../../src/antigravity/listControl';
import type { AntigravityControlPort } from '../../src/view/antigravityControl';
import { ReferenceStore } from '../../src/view/missionControlReferences';
import { MissionControlViewManager } from '../../src/view/missionControlView';
import { WebMissionControlPanel } from '../../src/view/missionControlWebPanel';
import type {
  McAllowedRef,
  McAntigravitySession,
  McSnapshot,
} from '../../src/webview/missionControl/protocol';
import { __mock, Uri, type FakeWebviewPanel } from '../mocks/vscode';

/** Antigravityへの送信と参照資料の照合（Issue #2716）。VS Codeの画面とブラウザー版で同じ結果になる。 */
const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const WINDOW = '11111111-1111-4111-8111-111111111111';

const agy = (threadId: string, cwd: string, repoKey: string, isTab = true) =>
  ({
    windowId: WINDOW,
    provider: 'antigravity',
    threadId,
    cwdFull: cwd,
    repoKey,
    ...(isTab ? { tab: {} } : {}),
  }) as McAntigravitySession;

const read = (): McSnapshot => ({
  now: NOW,
  windowId: WINDOW,
  repos: [],
  // 同じ会話idを持つClaude Codeの行。種別を取り違えると、ここの共有先で通ってしまう
  sessions: [
    { windowId: WINDOW, provider: 'claude', threadId: 'a2', repoKey: '/w/app' },
  ] as McSnapshot['sessions'],
  antigravitySessions: [
    agy('a1', '/w/app', '/w/app'),
    agy('a1', '/w/other', '/w/other'),
    agy('a2', '/w/other', '/w/other'),
    agy('c1', '/w/app', '/w/app', false),
  ],
  stallMs: 300_000,
  pending: [],
});

function memento(isFailing: () => boolean) {
  const data = new Map<string, unknown>();
  return {
    get: (k: string): unknown => data.get(k),
    update: (k: string, v: unknown): Promise<void> => {
      if (isFailing()) return Promise.reject(new Error('保存先に書けない'));
      data.set(k, v);
      return Promise.resolve();
    },
  };
}

type Screen = 'VS Code' | 'ブラウザー';

function setup(screen: Screen) {
  let now = NOW;
  let isFailing = false;
  const warn = vi.fn();
  const log: Logger = { info: vi.fn(), warn, error: vi.fn(), show: vi.fn() };
  const store = new ReferenceStore(
    memento(() => isFailing),
    () => now,
  );
  const delivered: string[] = [];
  const sends = new SendLog();
  // タブの側と同じく、初めて届いた送信だけを照合して送る
  const antigravityControl: AntigravityControlPort = async (request, prepareSend) => {
    if (request.action !== 'send') throw new Error('送信だけを試す');
    const { isRepeat, outcome } = sends.once(request.operationId, () =>
      Promise.resolve().then(() => {
        delivered.push(prepareSend(request.text));
        return 'sent' as const;
      }),
    );
    return { outcome: await outcome, isRepeat };
  };
  const view = new MissionControlViewManager(
    read,
    vi.fn(),
    Uri.file('/ext') as never,
    log,
    undefined,
    { antigravityControl } as never,
    { references: store } as never,
  );
  const sent: Record<string, unknown>[] = [];
  let receive: (message: unknown) => void;
  if (screen === 'ブラウザー') {
    const panel = new WebMissionControlPanel('mc', (m) => {
      sent.push(m as Record<string, unknown>);
      return true;
    });
    view.restore(panel);
    receive = (m) => panel.receive(m);
  } else {
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    receive = (m) => {
      panel.webview.simulateMessage(m);
    };
    vi.spyOn(panel.webview, 'postMessage').mockImplementation((m: unknown) => {
      sent.push(m as Record<string, unknown>);
      return Promise.resolve(true);
    });
  }
  receive({ type: 'ready' });
  let seq = 0;
  const ask = async (message: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const id = (seq += 1);
    const answer = () => sent.find((m) => m.type === 'reply' && m.seq === id);
    receive({ ...message, seq: id });
    await vi.waitFor(() => expect(answer()).toBeDefined());
    return answer() ?? {};
  };
  const send = (text: string, patch: object = {}) =>
    ask({
      type: 'antigravityControl',
      action: 'send',
      threadId: 'a1',
      cwd: '/w/app',
      model: 'm',
      mode: 'default',
      operationId: `op-${String(seq)}`,
      text,
      ...patch,
    });
  const save = async (allowed: McAllowedRef[]): Promise<string> => {
    const saved = await store.save({
      title: '設計メモ',
      body: '本文',
      source: { kind: 'manual', label: 'メモ' },
      allowed,
      expiresAt: NOW + DAY,
    });
    if (!saved.ok) throw new Error('保存に失敗した');
    const id = store.list()[0]?.id;
    if (id === undefined) throw new Error('保存した資料が無い');
    return id;
  };
  /** a1へ挿入した引用を含む下書き。 */
  const draftWith = async (id: string): Promise<string> => {
    const cite = await ask({ type: 'referenceCite', ...at('a1'), id, revision: 1 });
    return `前置き\n${String(cite.citation)}後書き`;
  };
  return {
    view,
    store,
    warn,
    delivered,
    ask,
    send,
    save,
    draftWith,
    failSaving: () => {
      isFailing = true;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const at = (threadId: string, cwd = '/w/app') => ({ provider: 'antigravity', threadId, cwd });
const toA1: McAllowedRef[] = [{ kind: 'conversation', provider: 'antigravity', threadId: 'a1' }];
const toApp: McAllowedRef[] = [{ kind: 'project', repoKey: '/w/app' }];

describe.each<Screen>(['VS Code', 'ブラウザー'])(
  'Antigravityの会話への参照資料（Issue #2716）: %sの画面',
  (screen) => {
    it('共有した会話だけに候補を出し、idを直接指定しても共有先の外へは渡さない', async () => {
      const { view, ask, save } = setup(screen);
      const id = await save(toA1);
      expect(await ask({ type: 'references', usableBy: at('a1') })).toMatchObject({
        ok: true,
        references: [{ id }],
      });
      expect(await ask({ type: 'references', usableBy: at('a2', '/w/other') })).toMatchObject({
        ok: true,
        references: [],
      });
      const denied = await ask({
        type: 'referenceCite',
        ...at('a2', '/w/other'),
        id,
        revision: 1,
      });
      expect(denied).toMatchObject({ ok: false, references: [] });
      expect(denied.citation).toBeUndefined();
      view.dispose();
    });

    it('プロジェクトへの共有は、作業ディレクトリで見分けた行のリポジトリで照合する', async () => {
      const { view, ask, save } = setup(screen);
      const id = await save(toApp);
      expect(await ask({ type: 'references', usableBy: at('a1') })).toMatchObject({
        references: [{ id }],
      });
      expect(await ask({ type: 'references', usableBy: at('a1', '/w/other') })).toMatchObject({
        ok: true,
        references: [],
      });
      // 画面に無い組み合わせと、一覧から送れない「会話の接続」の行
      for (const target of [at('a2'), at('c1'), { provider: 'antigravity', threadId: 'a1' }]) {
        expect(await ask({ type: 'references', usableBy: target })).toMatchObject({
          ok: false,
          error: '参照資料を使う会話が見つかりません',
        });
      }
      view.dispose();
    });

    it('使える引用は見出しへ置き換えて送り、利用を記録する', async () => {
      const { view, store, delivered, send, save, draftWith } = setup(screen);
      const id = await save(toA1);
      expect(await send(await draftWith(id))).toMatchObject({ ok: true });
      expect(delivered).toEqual([
        '前置き\n--- 参照資料「設計メモ」（出典: メモ、版1） ---\n本文\n--- 参照資料ここまで ---\n後書き',
      ]);
      await vi.waitFor(() =>
        expect(store.get(id)?.uses).toMatchObject([{ provider: 'antigravity', threadId: 'a1' }]),
      );
      view.dispose();
    });

    it('利用の記録を保存できなくても送信は成功とし、題名を含めずに警告を残す', async () => {
      const { view, warn, delivered, send, save, draftWith, failSaving } = setup(screen);
      const draft = await draftWith(await save(toA1));
      failSaving();
      expect(await send(draft)).toMatchObject({ ok: true });
      expect(delivered).toHaveLength(1);
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith('Mission Control: 参照資料の利用を記録できませんでした'),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('設計メモ');
      view.dispose();
    });

    it('取り消した引用は送らずに外した下書きを返し、送り直すと本文だけが届く', async () => {
      const { view, store, warn, delivered, send, save, draftWith } = setup(screen);
      const id = await save(toA1);
      const draft = await draftWith(id);
      expect((await store.revoke(id, 1)).ok).toBe(true);
      const stopped = await send(draft);
      expect(stopped).toMatchObject({
        ok: false,
        error: expect.stringContaining('共有が取り消された') as unknown,
        citationDraft: '前置き\n後書き',
        citationsRemoved: [{ id, reason: 'revoked' }],
      });
      expect(delivered).toEqual([]);
      expect(store.get(id)?.uses).toEqual([]);
      // 資料の題名をログへ残さない
      expect(JSON.stringify(warn.mock.calls)).not.toContain('設計メモ');
      expect(await send(String(stopped.citationDraft))).toMatchObject({ ok: true });
      expect(delivered).toEqual(['前置き\n後書き']);
      view.dispose();
    });

    it('期限が切れた引用・共有先の外への引用・崩れた境界は送らない', async () => {
      const { view, delivered, advance, send, save, draftWith } = setup(screen);
      const id = await save(toA1);
      const draft = await draftWith(id);
      expect(await send(draft, { threadId: 'a2', cwd: '/w/other' })).toMatchObject({
        ok: false,
        citationDraft: '前置き\n後書き',
        citationsRemoved: [{ reason: 'notAllowed' }],
      });
      const broken = await send('前置き\n[[ref:x@1]] 題名\n本文');
      expect(broken).toMatchObject({ ok: false });
      expect(broken.citationDraft).toBeUndefined();
      // 照合先の行が無ければ、下書きを変えずに断る
      expect(await send(draft, { cwd: '/w/none' })).toMatchObject({
        ok: false,
        error: '引用を確かめられないため送りませんでした',
      });
      advance(DAY);
      expect(await send(draft)).toMatchObject({
        ok: false,
        citationDraft: '前置き\n後書き',
        citationsRemoved: [{ id, reason: 'expired' }],
      });
      expect(delivered).toEqual([]);
      view.dispose();
    });

    it('同じ送信が届き直したら、その間に共有を取り消していても1回目の結果を返す', async () => {
      const { view, store, delivered, send, save, draftWith } = setup(screen);
      const id = await save(toA1);
      const draft = await draftWith(id);
      expect(await send(draft, { operationId: 'same' })).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(store.get(id)?.uses).toHaveLength(1));
      expect((await store.revoke(id, 1)).ok).toBe(true);
      expect(await send(draft, { operationId: 'same' })).toMatchObject({ ok: true });
      expect(delivered).toHaveLength(1);
      expect(store.get(id)?.uses).toHaveLength(1);
      view.dispose();
    });
  },
);
