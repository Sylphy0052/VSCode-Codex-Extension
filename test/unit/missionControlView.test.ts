import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/log';
import { readMissionControlStallMs } from '../../src/view/missionControlLauncher';
import { SessionGroupStore } from '../../src/view/missionControlGroups';
import { TemplateStore } from '../../src/view/missionControlTemplates';
import { MissionControlViewManager } from '../../src/view/missionControlView';
import { OTHER_WINDOW_GIT } from '../../src/webview/missionControl/gitProtocol';
import type { McSnapshot } from '../../src/webview/missionControl/protocol';
import { __mock, commands, env, Uri, window, type FakeWebviewPanel } from '../mocks/vscode';

const log: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};

function snapshot(pendingCount: number): McSnapshot {
  return {
    now: 0,
    windowId: '11111111-1111-4111-8111-111111111111',
    repos: [],
    sessions: [],
    stallMs: 300_000,
    pending: Array.from({ length: pendingCount }, (_, i) => ({
      id: `p${String(i)}`,
      kind: 'toolApproval' as const,
      windowId: '11111111-1111-4111-8111-111111111111',
      threadId: 't',
      provider: 'codex' as const,
      isCurrentWindow: true,
      repoKey: 'r',
      title: 'x',
      summary: '',
      createdAt: 0,
      answer: 'decision' as const,
    })),
  };
}

function open(read: () => McSnapshot, control = vi.fn()) {
  const view = new MissionControlViewManager(read, control, Uri.file('/ext') as never, log);
  view.show();
  const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
  return { view, panel, control };
}

describe('MissionControlViewManager（Issue #2136）', () => {
  it('表示の切り替わりと、背面で作り直された画面へ、見えているかを知らせる（Issue #2336）', () => {
    const { panel } = open(() => snapshot(0));
    const told = (): unknown[] =>
      panel.webview.sent.filter((m) => (m as { type: string }).type === 'visibility');
    panel.webview.simulateMessage({ type: 'ready' });
    panel.simulateVisibilityChange(true);
    expect(told()).toEqual([]);

    const hidden = { type: 'visibility', visible: false };
    panel.simulateVisibilityChange(false);
    expect(told()).toEqual([hidden]);
    panel.webview.simulateMessage({ type: 'ready' });
    expect(told()).toEqual([hidden, hidden]);
    panel.simulateVisibilityChange(true);
    expect(told()).toEqual([hidden, hidden, { type: 'visibility', visible: true }]);
  });

  it('年表の行き先は画面の準備ができてから1回だけ送り、開いていればすぐ送る（Issue #2742）', () => {
    const view = new MissionControlViewManager(
      () => snapshot(0),
      vi.fn(),
      Uri.file('/ext') as never,
      log,
    );
    view.show({ ref: 'claude:first', focus: 'parent' });
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    const opened = (): unknown[] =>
      panel.webview.sent.filter((m) => (m as { type: string }).type === 'openLineage');
    expect(opened()).toEqual([]);
    panel.webview.simulateMessage({ type: 'ready' });
    const first = { type: 'openLineage', ref: 'claude:first', focus: 'parent' };
    expect(opened()).toEqual([first]);
    // 画面を読み直しても、行き先の無い表示でも、前の行き先は開き直さない
    panel.webview.simulateMessage({ type: 'ready' });
    view.show();
    expect(opened()).toEqual([first]);
    view.show({ ref: 'codex:second', focus: 'current' });
    expect(opened()).toEqual([
      first,
      { type: 'openLineage', ref: 'codex:second', focus: 'current' },
    ]);
    view.dispose();
  });

  it('再読込前の履歴の応答は同じseqでも返さず、不正な操作は渡さない', async () => {
    const resetOpenings = vi.fn();
    const openSession = vi.fn(
      async () => ({ kind: 'history', status: 'unknown', text: '旧画面' }) as const,
    );
    const view = new MissionControlViewManager(
      () => snapshot(0),
      vi.fn(),
      Uri.file('/ext') as never,
      log,
      undefined,
      undefined,
      {
        lifecycle: async () => ({ cancelled: true }),
        history: async () => [],
        historyOpen: async () => undefined,
        resetOpenings,
        openSession,
      },
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    const message = {
      type: 'openSession',
      seq: 1,
      windowId: 'w',
      sessionId: 's',
      generation: 2,
      mode: 'history',
    };
    panel.webview.simulateMessage(message);
    panel.webview.simulateMessage({ type: 'ready' });
    panel.webview.simulateMessage({ ...message, mode: 'send' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(resetOpenings).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith('w', 's', 2, 'history');
    expect(panel.webview.sent.filter((m) => (m as { type: string }).type === 'reply')).toEqual([
      { type: 'reply', seq: 1, ok: false, error: '会話の指定が正しくありません' },
    ]);
    view.dispose();
  });

  it('historySearch: 検索の指定を確かめてから渡し、再読込前の応答は返さない（Issue #2397）', async () => {
    const result = {
      generation: 1,
      stale: false,
      hits: [],
      skipped: [],
      scanned: 0,
      total: 0,
      partial: false,
    };
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const historySearch = vi.fn(async (_q: string, _c: number | undefined, generation: number) => {
      if (generation === 9) await gate;
      return { ...result, generation };
    });
    const view = new MissionControlViewManager(
      () => snapshot(0),
      vi.fn(),
      Uri.file('/ext') as never,
      log,
      undefined,
      undefined,
      {
        lifecycle: async () => ({ cancelled: true }),
        history: async () => [],
        historyOpen: async () => undefined,
        historySearch,
      },
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    const send = (seq: number, extra: Record<string, unknown>) =>
      panel.webview.simulateMessage({ type: 'historySearch', seq, ...extra });
    // 再読込の前に始めた検索は、応答が後から来ても返さない
    send(7, { query: 'needle', generation: 9 });
    panel.webview.simulateMessage({ type: 'ready' });
    send(1, { query: 'needle', generation: 1 });
    send(2, { query: '   ', generation: 1 });
    send(3, { query: 'x'.repeat(201), generation: 1 });
    send(4, { query: 'needle', cursor: 1.5, generation: 1 });
    send(5, { query: 'needle', generation: '1' });
    send(6, { query: 'needle', cursor: 3, generation: 2 });
    release();
    await vi.waitFor(() => expect(historySearch).toHaveBeenCalledTimes(3));
    await new Promise((resolve) => setImmediate(resolve));
    expect(historySearch).toHaveBeenCalledWith('needle', undefined, 1);
    expect(historySearch).toHaveBeenCalledWith('needle', 3, 2);
    const replies = panel.webview.sent.filter((m) => (m as { type: string }).type === 'reply');
    const bySeq = new Map(replies.map((m) => [(m as { seq: number }).seq, m]));
    expect([...bySeq.keys()].sort()).toEqual([1, 2, 3, 4, 5, 6]);
    for (const seq of [2, 3, 4, 5]) {
      expect(bySeq.get(seq)).toEqual({
        type: 'reply',
        seq,
        ok: false,
        error: '検索の指定が正しくありません',
      });
    }
    expect(bySeq.get(6)).toMatchObject({ ok: true, historySearch: { generation: 2 } });
    view.dispose();
  });

  it('groups: 履歴の一覧にある会話だけを新しく足し、どのCLIにも送らない（Issue #2398）', async () => {
    const values = new Map<string, unknown>();
    const groups = new SessionGroupStore({
      get: (key) => values.get(key),
      update: async (key, value) => {
        values.set(key, value);
      },
    });
    const control = vi.fn();
    const lifecycle = vi.fn(async () => ({ cancelled: true }) as const);
    const item = (provider: 'claude' | 'codex' | 'antigravity', threadId: string) => ({
      provider,
      threadId,
      title: 'same',
      repoKey: 'r',
      repoLabel: 'r',
      cwdFull: '/r',
      updatedAt: 0,
      archived: false,
    });
    const view = new MissionControlViewManager(
      () => snapshot(0),
      control,
      Uri.file('/ext') as never,
      log,
      undefined,
      undefined,
      {
        lifecycle,
        history: async () => [item('claude', 'a'), item('codex', 'a'), item('antigravity', 'x')],
        historyOpen: async () => undefined,
        groups,
      },
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    const replies = () =>
      new Map(
        panel.webview.sent
          .filter((m) => (m as { type: string }).type === 'reply')
          .map((m) => [(m as { seq: number }).seq, m as Record<string, unknown>]),
      );
    const refs = ['antigravity:x', 'claude:a', 'codex:a'];
    // 履歴を取り寄せる前は、どの参照も足せない
    panel.webview.simulateMessage({ type: 'groupSave', seq: 1, group: { name: 'G', refs } });
    await vi.waitFor(() => expect(replies().get(1)).toMatchObject({ ok: false }));
    panel.webview.simulateMessage({ type: 'history', seq: 2 });
    await vi.waitFor(() => expect(replies().get(2)).toMatchObject({ ok: true }));
    panel.webview.simulateMessage({ type: 'groupSave', seq: 3, group: { name: 'G', refs } });
    await vi.waitFor(() => expect(replies().get(3)).toMatchObject({ ok: true }));
    const saved = replies().get(3)?.savedGroup as { id: string; revision: number };
    expect(replies().get(3)?.groups).toEqual([expect.objectContaining({ name: 'G', refs })]);
    panel.webview.simulateMessage({
      type: 'groupSave',
      seq: 4,
      group: { id: saved.id, revision: saved.revision, name: 'G', refs: [...refs, 'codex:zzz'] },
    });
    panel.webview.simulateMessage({ type: 'groupSave', seq: 5, group: { name: '', refs } });
    await vi.waitFor(() => expect(replies().get(5)).toBeDefined());
    expect(replies().get(4)).toMatchObject({ ok: false });
    expect(replies().get(5)).toMatchObject({ ok: false, error: 'グループの名前を入れてください' });
    // 古い版での削除は競合として断り、保存されている方を返す
    panel.webview.simulateMessage({ type: 'groupDelete', seq: 6, id: saved.id, revision: 9 });
    await vi.waitFor(() => expect(replies().get(6)).toBeDefined());
    expect(replies().get(6)).toMatchObject({ ok: false, groupConflict: { id: saved.id } });
    panel.webview.simulateMessage({ type: 'groupDelete', seq: 7, id: saved.id, revision: 1 });
    await vi.waitFor(() => expect(replies().get(7)).toMatchObject({ ok: true, groups: [] }));
    // 新しい版の拡張が保存した値は、空の一覧に見せずに理由を返す
    values.set('agent.missionControl.sessionGroups', { version: 2, groups: [] });
    panel.webview.simulateMessage({ type: 'groups', seq: 8 });
    await vi.waitFor(() => expect(replies().get(8)).toBeDefined());
    expect(replies().get(8)).toMatchObject({ ok: false });
    expect(replies().get(8)?.groups).toBeUndefined();
    panel.webview.simulateMessage({ type: 'groupSave', seq: 9, group: { name: 'N', refs } });
    await vi.waitFor(() => expect(replies().get(9)).toBeDefined());
    expect(replies().get(9)).toMatchObject({ ok: false });
    expect(values.get('agent.missionControl.sessionGroups')).toEqual({ version: 2, groups: [] });
    expect(control).not.toHaveBeenCalled();
    expect(lifecycle).not.toHaveBeenCalled();
    view.dispose();
  });

  it('historyLineage: 直前の履歴の一覧とつながり記録から系列を返し、どのCLIにも送らない（Issue #2399）', async () => {
    const control = vi.fn();
    const lifecycle = vi.fn(async () => ({ cancelled: true }) as const);
    const relations = vi.fn(async (id: string) =>
      id === 'a'
        ? {
            parents: [],
            children: [{ kind: 'handoff' as const, peer: 'b', provider: 'claude' as const }],
          }
        : { parents: [], children: [] },
    );
    const row = (provider: 'claude' | 'codex', threadId: string, forkedFrom?: string) => ({
      provider,
      threadId,
      title: 't',
      repoKey: 'r',
      repoLabel: 'r',
      cwdFull: '/r',
      updatedAt: 0,
      archived: false,
      ...(forkedFrom === undefined ? {} : { forkedFrom }),
    });
    const view = new MissionControlViewManager(
      () => snapshot(0),
      control,
      Uri.file('/ext') as never,
      log,
      undefined,
      undefined,
      {
        lifecycle,
        history: async () => [row('claude', 'a'), row('codex', 'f', 'g'), row('codex', 'g')],
        historyOpen: async () => undefined,
        relations,
      },
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    const reply = (seq: number) =>
      panel.webview.sent.find(
        (m) => (m as { type: string }).type === 'reply' && (m as { seq: number }).seq === seq,
      ) as Record<string, unknown> | undefined;
    panel.webview.simulateMessage({ type: 'history', seq: 1 });
    await vi.waitFor(() => expect(reply(1)).toMatchObject({ ok: true }));
    panel.webview.simulateMessage({ type: 'historyLineage', seq: 2, ref: 'claude:a' });
    panel.webview.simulateMessage({ type: 'historyLineage', seq: 3, ref: 'codex:f' });
    panel.webview.simulateMessage({ type: 'historyLineage', seq: 4, ref: 42 });
    await vi.waitFor(() => expect(reply(4)).toBeDefined());
    await vi.waitFor(() => expect(reply(3)).toBeDefined());
    expect(reply(2)).toMatchObject({
      ok: true,
      lineage: {
        edges: [{ parent: 'claude:a', child: 'claude:b', kind: 'handoff' }],
        truncated: false,
      },
    });
    expect(reply(3)).toMatchObject({
      ok: true,
      lineage: { edges: [{ parent: 'codex:g', child: 'codex:f', kind: 'fork' }] },
    });
    expect(reply(4)).toMatchObject({ ok: false });
    // 同じ会話の要求が重なったら、つながり記録の読み取りを共有する
    relations.mockClear();
    panel.webview.simulateMessage({ type: 'historyLineage', seq: 5, ref: 'claude:a' });
    panel.webview.simulateMessage({ type: 'historyLineage', seq: 6, ref: 'claude:a' });
    await vi.waitFor(() => expect(reply(6)).toBeDefined());
    await vi.waitFor(() => expect(reply(5)).toBeDefined());
    expect(reply(6)).toMatchObject({ ok: true, lineage: reply(5)?.['lineage'] });
    expect(relations.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    expect(control).not.toHaveBeenCalled();
    expect(lifecycle).not.toHaveBeenCalled();
    view.dispose();
  });

  it('historyLineage: Antigravityの系列だけ、CLIの記録から分岐元を補う（Issue #2721）', async () => {
    const row = (provider: 'claude' | 'antigravity', threadId: string) => ({
      provider,
      threadId,
      title: 't',
      repoKey: 'r',
      repoLabel: 'r',
      cwdFull: '/r',
      updatedAt: 0,
      archived: false,
    });
    const antigravityForks = vi.fn(async () => ({
      // gとその親は一覧に無い
      parentOf: new Map([
        ['c', 'p'],
        ['p', 'g'],
        ['g', 'root'],
      ]),
      unread: true,
    }));
    const view = new MissionControlViewManager(
      () => snapshot(0),
      vi.fn(),
      Uri.file('/ext') as never,
      log,
      undefined,
      undefined,
      {
        lifecycle: vi.fn(async () => ({ cancelled: true }) as const),
        history: async () => [
          row('antigravity', 'p'),
          row('antigravity', 'c'),
          row('claude', 'c'),
          row('claude', 'p'),
        ],
        historyOpen: async () => undefined,
        antigravityForks,
      },
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    const reply = (seq: number) =>
      panel.webview.sent.find(
        (m) => (m as { type: string }).type === 'reply' && (m as { seq: number }).seq === seq,
      );
    panel.webview.simulateMessage({ type: 'history', seq: 1 });
    await vi.waitFor(() => expect(reply(1)).toMatchObject({ ok: true }));
    panel.webview.simulateMessage({ type: 'historyLineage', seq: 2, ref: 'claude:c' });
    await vi.waitFor(() => expect(reply(2)).toMatchObject({ ok: true, lineage: { edges: [] } }));
    expect(antigravityForks).not.toHaveBeenCalled();
    panel.webview.simulateMessage({ type: 'historyLineage', seq: 3, ref: 'antigravity:p' });
    await vi.waitFor(() =>
      expect(reply(3)).toMatchObject({
        ok: true,
        lineage: {
          edges: [
            { parent: 'antigravity:g', child: 'antigravity:p', kind: 'fork' },
            { parent: 'antigravity:p', child: 'antigravity:c', kind: 'fork' },
            { parent: 'antigravity:root', child: 'antigravity:g', kind: 'fork' },
          ],
          forksUnread: true,
        },
      }),
    );
    expect(antigravityForks).toHaveBeenCalledWith(['p', 'p', 'c']);
    view.dispose();
  });

  it('lineageEntries・lineageDetail: 履歴の題名を添えて項目を返し、形の合わない要求は断る（Issue #2742）', async () => {
    const transcript = vi.fn(async () => ({
      items: [{ role: 'user' as const, at: undefined, text: '元の依頼', auto: false }],
      parent: undefined,
      lastAnswer: '最後の応答',
    }));
    const item = {
      provider: 'claude' as const,
      threadId: 'a',
      title: '題名',
      repoKey: 'r',
      repoLabel: 'r',
      cwdFull: '/r',
      updatedAt: 0,
      archived: false,
    };
    const view = new MissionControlViewManager(
      () => snapshot(0),
      vi.fn(),
      Uri.file('/ext') as never,
      log,
      undefined,
      undefined,
      {
        lifecycle: async () => ({ cancelled: true }) as const,
        history: async () => [item],
        historyOpen: async () => undefined,
        relations: async () => ({ parents: [], children: [] }),
        lineageSources: {
          notes: async () => ({ entries: [], unreadable: new Set() }),
          readNote: async () => undefined,
          snapshot: async () => undefined,
          transcript,
          report: async () => undefined,
        },
      },
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    const call = async (seq: number, message: object) => {
      panel.webview.simulateMessage({ ...message, seq });
      const found = () =>
        panel.webview.sent.find(
          (m) => (m as { type: string }).type === 'reply' && (m as { seq: number }).seq === seq,
        );
      await vi.waitFor(() => expect(found()).toBeDefined());
      return found();
    };
    await call(1, { type: 'history' });
    expect(await call(2, { type: 'lineageEntries', refs: ['claude:a', 'claude:b'] })).toMatchObject(
      {
        ok: true,
        lineageEntries: [
          { ref: 'claude:a', request: { text: '題名', source: 'title' } },
          { ref: 'claude:b' },
        ],
      },
    );
    // 行の項目では会話記録を読まない
    expect(transcript).not.toHaveBeenCalled();
    expect(await call(3, { type: 'lineageDetail', ref: 'claude:a' })).toMatchObject({
      ok: true,
      lineageEntries: [
        {
          request: { text: '元の依頼', source: 'transcript' },
          answer: { text: '最後の応答', source: 'transcript' },
        },
      ],
    });
    const tooMany = Array.from({ length: 1000 }, (_, i) => `claude:${i}`);
    for (const [seq, message] of [
      [4, { type: 'lineageEntries', refs: 'claude:a' }],
      [5, { type: 'lineageEntries', refs: [1] }],
      [6, { type: 'lineageEntries', refs: tooMany }],
      [7, { type: 'lineageDetail', ref: 42 }],
    ] as const) {
      expect(await call(seq, message)).toMatchObject({ ok: false });
    }

    // 同じ会話の詳細を重ねて要求しても、会話記録は1回だけ読む。終わった後の要求では読み直す
    transcript.mockClear();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const said = await transcript();
    transcript.mockClear();
    transcript.mockImplementation(async () => {
      await gate;
      return said;
    });
    const both = [8, 9].map((seq) => call(seq, { type: 'lineageDetail', ref: 'claude:a' }));
    await vi.waitFor(() => expect(transcript).toHaveBeenCalled());
    release();
    expect(await Promise.all(both)).toMatchObject([{ ok: true }, { ok: true }]);
    expect(transcript).toHaveBeenCalledTimes(1);
    await call(10, { type: 'lineageDetail', ref: 'claude:a' });
    expect(transcript).toHaveBeenCalledTimes(2);

    // 画面を作り直すと番号が振り直されるので、前の画面が頼んだ応答は返さない
    let finish = (): void => undefined;
    const held = new Promise<void>((resolve) => (finish = resolve));
    transcript.mockImplementation(async () => {
      await held;
      return said;
    });
    panel.webview.simulateMessage({ type: 'lineageDetail', seq: 11, ref: 'claude:a' });
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledTimes(3));
    panel.webview.simulateMessage({ type: 'ready' });
    finish();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      panel.webview.sent.some(
        (m) => (m as { type: string }).type === 'reply' && (m as { seq: number }).seq === 11,
      ),
    ).toBe(false);
    view.dispose();
  });

  it('copyRef: 確かめた宛先からセッションidを組み立ててコピーし、形の合わない宛先は断る（Issue #2138）', async () => {
    const { panel } = open(() => snapshot(0));
    env.clipboard.written.length = 0;
    panel.webview.simulateMessage({
      type: 'copyRef',
      seq: 3,
      windowId: '22222222-2222-4222-8222-222222222222',
      provider: 'claude',
      threadId: 't9',
    });
    await vi.waitFor(() =>
      expect(panel.webview.sent.at(-1)).toMatchObject({ type: 'reply', seq: 3, ok: true }),
    );
    expect(env.clipboard.written).toEqual([
      'session:claude:22222222-2222-4222-8222-222222222222:t9',
    ]);
    panel.webview.simulateMessage({
      type: 'copyRef',
      seq: 4,
      windowId: '22222222-2222-4222-8222-222222222222',
      provider: 'x',
      threadId: 't9',
    });
    expect(panel.webview.sent.at(-1)).toMatchObject({ type: 'reply', seq: 4, ok: false });
    expect(env.clipboard.written).toHaveLength(1);
  });

  it('runCommand: 許可リストのコマンドだけを実行し、宛先はスナップショットのセッションに限る（Issue #2161）', async () => {
    const windowId = '11111111-1111-4111-8111-111111111111';
    const base = snapshot(0);
    const read = (): McSnapshot => ({
      ...base,
      sessions: [
        { windowId, provider: 'claude', threadId: 't1' } as McSnapshot['sessions'][number],
      ],
    });
    const { panel } = open(read);
    panel.webview.simulateMessage({ type: 'ready' });
    const spy = vi.spyOn(commands, 'executeCommand');
    try {
      panel.webview.simulateMessage({ type: 'runCommand', seq: 10, command: 'codex.showUsage' });
      await vi.waitFor(() =>
        expect(panel.webview.sent.at(-1)).toMatchObject({ type: 'reply', seq: 10, ok: true }),
      );
      expect(spy).toHaveBeenLastCalledWith('codex.showUsage');

      panel.webview.simulateMessage({
        type: 'runCommand',
        seq: 11,
        command: 'agent.forgeHub',
        windowId,
        provider: 'claude',
        threadId: 't1',
      });
      await vi.waitFor(() =>
        expect(panel.webview.sent.at(-1)).toMatchObject({ type: 'reply', seq: 11, ok: true }),
      );
      expect(spy).toHaveBeenLastCalledWith('agent.forgeHub', 'claude');

      spy.mockClear();
      const rejected: Record<string, unknown>[] = [
        { command: 'codex.deleteSession' },
        { command: 'workbench.action.terminal.new' },
        { command: 'codex.showUsage', args: ['x'] },
        { command: 'agent.forgeHub', windowId, provider: 'claude', threadId: 'unknown' },
        { command: 42 },
      ];
      rejected.forEach((extra, i) => {
        panel.webview.simulateMessage({ type: 'runCommand', seq: 20 + i, ...extra });
        expect(panel.webview.sent.at(-1)).toMatchObject({ type: 'reply', seq: 20 + i, ok: false });
      });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('タブ名に件数を出し、CSPはdefault-src noneとnonce付きの1ファイルだけ', () => {
    const { panel } = open(() => snapshot(2));
    expect(panel.viewType).toBe('agent.missionControl');
    expect(panel.title).toBe('MC (2)');
    const html = panel.webview.html;
    expect(html).toContain("default-src 'none'");
    const nonce = /script-src 'nonce-([^']+)'/u.exec(html)?.[1];
    expect(nonce).toBeDefined();
    expect(html).toContain(`<script nonce="${String(nonce)}" src="/ext/dist/missionControl.js">`);
    expect(html.match(/<script/gu)).toHaveLength(1);
  });

  it('readyに一覧を返し、件数の変化をタブ名へ反映する', () => {
    let count = 1;
    const { view, panel } = open(() => snapshot(count));
    panel.webview.simulateMessage({ type: 'ready' });
    expect(panel.webview.sent.at(-1)).toMatchObject({ type: 'snapshot' });
    count = 4;
    vi.useFakeTimers();
    view.refresh();
    vi.advanceTimersByTime(300);
    vi.useRealTimers();
    expect(panel.title).toBe('MC (4)');
  });

  it('操作は形を確かめてから渡し、結果を同じseqで返す', async () => {
    const control = vi.fn(() => Promise.resolve({ ok: true }));
    const { panel } = open(() => snapshot(0), control);
    panel.webview.simulateMessage({
      type: 'control',
      seq: 7,
      windowId: '22222222-2222-4222-8222-222222222222',
      provider: 'claude',
      threadId: 't',
      action: 'approvalDecision',
      approvalRequestId: '1',
      decision: 'accept',
    });
    // 知らない決定は渡さない
    panel.webview.simulateMessage({
      type: 'control',
      seq: 8,
      windowId: '22222222-2222-4222-8222-222222222222',
      provider: 'claude',
      threadId: 't',
      action: 'approvalDecision',
      approvalRequestId: '1',
      decision: 'acceptForSession',
    });
    await vi.waitFor(() =>
      expect(panel.webview.sent).toContainEqual(
        expect.objectContaining({ type: 'controlResult', seq: 7, ok: true }),
      ),
    );
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(
      { windowId: '22222222-2222-4222-8222-222222222222', provider: 'claude', threadId: 't' },
      { kind: 'approvalDecision', approvalRequestId: '1', decision: 'accept' },
    );
  });

  describe('ライブtail（Issue #2137の3）', () => {
    const okTurns = () => Promise.resolve({ ok: true, turns: [] });
    const liveCount = (panel: FakeWebviewPanel) =>
      panel.webview.sent.filter((m) => (m as { type?: string }).type === 'liveTurns').length;

    it('他ウィンドウのセッションは選択中・表示中だけ取り直し、隠す・外す・閉じると止まる', async () => {
      vi.useFakeTimers();
      try {
        const control = vi.fn(okTurns);
        const { view, panel } = open(() => snapshot(0), control);
        panel.webview.simulateMessage({ type: 'ready' });
        panel.webview.simulateMessage({
          type: 'watch',
          target: {
            windowId: '22222222-2222-4222-8222-222222222222',
            provider: 'codex',
            threadId: 't',
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(control).toHaveBeenCalledTimes(1);
        expect(control).toHaveBeenLastCalledWith(
          { windowId: '22222222-2222-4222-8222-222222222222', provider: 'codex', threadId: 't' },
          { kind: 'recentTurns', limit: 20 },
        );
        await vi.advanceTimersByTimeAsync(4_000);
        expect(control).toHaveBeenCalledTimes(3);
        expect(liveCount(panel)).toBe(3);

        // 背面へ回ると止まり、表へ戻ると再開する
        panel.simulateVisibilityChange(false);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(control).toHaveBeenCalledTimes(3);
        panel.simulateVisibilityChange(true);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(control).toHaveBeenCalledTimes(5);

        // 選択を外すと止まる
        panel.webview.simulateMessage({ type: 'watch', target: undefined });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(control).toHaveBeenCalledTimes(5);

        // 閉じると止まり、タイマーも残らない
        panel.webview.simulateMessage({
          type: 'watch',
          target: {
            windowId: '22222222-2222-4222-8222-222222222222',
            provider: 'codex',
            threadId: 't',
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        const before = control.mock.calls.length;
        view.dispose();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(control).toHaveBeenCalledTimes(before);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('自ウィンドウのセッションは間隔で取り直さず、状態の変化ごとに送る', async () => {
      vi.useFakeTimers();
      try {
        const control = vi.fn(okTurns);
        const { view, panel } = open(() => snapshot(0), control);
        panel.webview.simulateMessage({ type: 'ready' });
        panel.webview.simulateMessage({
          type: 'watch',
          target: {
            windowId: '11111111-1111-4111-8111-111111111111',
            provider: 'codex',
            threadId: 't',
          },
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(control).toHaveBeenCalledTimes(1);
        view.refresh();
        await vi.advanceTimersByTimeAsync(300);
        expect(control).toHaveBeenCalledTimes(2);
        view.dispose();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('webviewからの起動の要求は形を確かめ、不正ならlauncherへ渡さずに理由を返す', async () => {
    const launch = vi.fn();
    const launcher = { options: vi.fn(), pickFolder: vi.fn(), launch };
    const view = new MissionControlViewManager(
      () => snapshot(0),
      vi.fn(),
      Uri.file('/ext') as never,
      log,
      launcher,
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    for (const [seq, bad] of [
      [1, { cwd: 'relative/dir', provider: 'codex', prompt: '', worktree: false }],
      [2, { cwd: '/a\nb', provider: 'codex', prompt: '', worktree: false }],
      [3, { cwd: '/repo', provider: 'gpt', prompt: '', worktree: false }],
      [4, { cwd: '/repo', provider: 'codex', prompt: 1, worktree: false }],
      [5, { cwd: '/repo', provider: 'codex', prompt: '', worktree: 'yes' }],
    ] as const) {
      panel.webview.simulateMessage({ type: 'launch', seq, ...bad });
    }
    await vi.waitFor(() =>
      expect(
        panel.webview.sent.filter((m) => (m as { type?: string }).type === 'reply'),
      ).toHaveLength(5),
    );
    expect(launch).not.toHaveBeenCalled();
    for (const m of panel.webview.sent.filter((x) => (x as { type?: string }).type === 'reply')) {
      expect(m).toMatchObject({ ok: false });
    }
    view.dispose();
  });

  describe('Antigravityの起動（Issue #2653）', () => {
    const request = { provider: 'antigravity', cwd: '/repo', prompt: '依頼', worktree: false };
    const send = async (launcher: object, message: object): Promise<unknown> => {
      const view = new MissionControlViewManager(
        () => snapshot(0),
        vi.fn(),
        Uri.file('/ext') as never,
        log,
        { options: vi.fn(), pickFolder: vi.fn(), launch: vi.fn(), ...launcher } as never,
      );
      view.show();
      const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
      const reply = () => panel.webview.sent.find((m) => (m as { type?: string }).type === 'reply');
      panel.webview.simulateMessage({ seq: 1, ...message });
      await vi.waitFor(() => expect(reply()).toBeDefined());
      view.dispose();
      return reply();
    };

    it('ほかのCLIの起動へは渡さず、開いた会話のIDか、始められない理由を返す', async () => {
      const launch = vi.fn();
      const launchAntigravity = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, cwd: '/wt', threadId: 's' })
        .mockResolvedValueOnce({ ok: false, error: '接続できない' });
      const launcher = { launch, launchAntigravity };
      const message = { type: 'launch', ...request };
      expect(await send(launcher, message)).toMatchObject({ ok: true, cwd: '/wt', threadId: 's' });
      expect(await send(launcher, message)).toMatchObject({ ok: false, error: '接続できない' });
      expect(launchAntigravity).toHaveBeenCalledWith(request);
      expect(launch).not.toHaveBeenCalled();
    });

    it('プリセットのプレビューと、起動の口が無い画面では始めない', async () => {
      const launchAntigravity = vi.fn();
      expect(
        await send({ launchAntigravity }, { type: 'previewPreset', ...request }),
      ).toMatchObject({ ok: false, error: expect.stringContaining('プリセット') });
      expect(launchAntigravity).not.toHaveBeenCalled();
      expect(await send({}, { type: 'launch', ...request })).toMatchObject({ ok: false });
    });

    it('モデルの候補か、取得できない理由を返し、フォルダーの無い要求は断る', async () => {
      const antigravityModels = vi
        .fn()
        .mockResolvedValueOnce({ models: [{ id: 'm', label: 'M' }], notice: '注意' })
        .mockResolvedValueOnce({ error: 'CLIが無い' });
      const message = { type: 'antigravityModels', cwd: '/repo' };
      expect(await send({ antigravityModels }, message)).toMatchObject({
        ok: true,
        antigravityModels: [{ id: 'm', label: 'M' }],
        message: '注意',
      });
      expect(await send({ antigravityModels }, message)).toMatchObject({
        ok: false,
        error: 'CLIが無い',
      });
      expect(await send({ antigravityModels }, { ...message, cwd: 1 })).toMatchObject({
        ok: false,
      });
      expect(antigravityModels).toHaveBeenCalledTimes(2);
    });
  });

  it('一覧からのAntigravityの操作は専用の入口だけへ渡し、ほかのCLIの操作へは渡さない（Issue #2654）', async () => {
    const control = vi.fn();
    const antigravityControl = vi.fn(async () => ({ outcome: 'sent', isRepeat: false }));
    const view = new MissionControlViewManager(
      () => snapshot(0),
      control,
      Uri.file('/ext') as never,
      log,
      undefined,
      { antigravityControl } as never,
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    const target = { type: 'antigravityControl', threadId: 's', cwd: '/repo' };
    const send = { action: 'send', text: '指示', model: 'm', mode: '', operationId: 'op' };
    panel.webview.simulateMessage({ ...target, ...send, seq: 1 });
    panel.webview.simulateMessage({ ...target, action: 'fork', seq: 2 });
    panel.webview.simulateMessage({ ...target, provider: 'antigravity', ...send, type: 'control' });
    const replies = () =>
      panel.webview.sent.filter((m) => (m as { type?: string }).type === 'reply');
    await vi.waitFor(() => expect(replies()).toHaveLength(2));
    expect(replies()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ seq: 1, ok: true, message: '指示を送りました' }),
        expect.objectContaining({ seq: 2, ok: false }),
      ]),
    );
    expect(antigravityControl).toHaveBeenCalledTimes(1);
    // 2つ目は送信の直前に引用を照合する関数（Issue #2716）
    expect(antigravityControl).toHaveBeenCalledWith(
      { threadId: 's', cwd: '/repo', ...send },
      expect.any(Function),
    );
    expect(control).not.toHaveBeenCalled();
    view.dispose();
  });

  it('一覧からのAntigravityの子の全文は、会話と子を渡して読み、口が無ければ断る（Issue #2714）', async () => {
    const antigravityChild = vi.fn(async () => ({ ok: false, code: 'tooLarge' }));
    const replyOf = async (host: object): Promise<unknown> => {
      const view = new MissionControlViewManager(
        () => snapshot(0),
        vi.fn(),
        Uri.file('/ext') as never,
        log,
        undefined,
        host as never,
      );
      view.show();
      const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
      const request = { threadId: 's', cwd: '/repo', childId: 'c', limit: 50, seq: 1 };
      panel.webview.simulateMessage({ type: 'antigravityChildHistory', ...request });
      const reply = () => panel.webview.sent.find((m) => (m as { type?: string }).type === 'reply');
      await vi.waitFor(() => expect(reply()).toBeDefined());
      view.dispose();
      return reply();
    };
    expect(await replyOf({ antigravityChild })).toMatchObject({
      seq: 1,
      ok: true,
      childHistory: { ok: false, code: 'tooLarge', reason: expect.stringContaining('大きすぎる') },
    });
    expect(antigravityChild).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 's', cwd: '/repo', childId: 'c' }),
    );
    expect(await replyOf({})).toMatchObject({ seq: 1, ok: false });
  });

  it('usageHistory: 作業履歴から組んだ推移を返し、読めなければ理由を返す（Issue #2176）', async () => {
    const history = { since: 0, until: 1, days: ['2026-11-26'], series: [] };
    const load = vi.fn().mockResolvedValueOnce(history).mockRejectedValueOnce(new Error('EIO'));
    const view = new MissionControlViewManager(
      () => snapshot(0),
      vi.fn(),
      Uri.file('/ext') as never,
      log,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      load,
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    panel.webview.simulateMessage({ type: 'usageHistory', seq: 1 });
    await vi.waitFor(() =>
      expect(panel.webview.sent.at(-1)).toMatchObject({
        type: 'reply',
        seq: 1,
        ok: true,
        usageHistory: history,
      }),
    );
    panel.webview.simulateMessage({ type: 'usageHistory', seq: 2 });
    await vi.waitFor(() =>
      expect(panel.webview.sent.at(-1)).toMatchObject({
        type: 'reply',
        seq: 2,
        ok: false,
        error: '作業履歴を読めませんでした',
      }),
    );
    view.dispose();
    // 読み出しを渡していない画面では断る
    const { view: plain, panel: plainPanel } = open(() => snapshot(0));
    plainPanel.webview.simulateMessage({ type: 'usageHistory', seq: 3 });
    expect(plainPanel.webview.sent.at(-1)).toMatchObject({ type: 'reply', seq: 3, ok: false });
    plain.dispose();
  });

  it('tokenHistory: 不正な期間・タイムゾーンは読まずに断り、正しければ集計を返す（Issue #2432）', async () => {
    const loaded = { buckets: [], models: [], missing: 0 };
    const load = vi.fn().mockResolvedValueOnce(loaded).mockRejectedValueOnce(new Error('EIO'));
    const view = new MissionControlViewManager(
      () => snapshot(0),
      vi.fn(),
      Uri.file('/ext') as never,
      log,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      load,
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    const base = { type: 'tokenHistory', from: '2026-12-01', to: '2026-12-18', timeZone: 'UTC' };
    const invalid: Array<Record<string, unknown>> = [
      { ...base, from: '2026-13-01' },
      { ...base, to: 'yesterday' },
      { ...base, timeZone: 'Mars/Olympus' },
      { ...base, from: undefined },
      { ...base, from: '2026-12-19' },
      { ...base, from: '1000-01-01' },
      { ...base, from: '2016-12-10' },
      { ...base, modelId: 'x'.repeat(201) },
      { ...base, modelId: 5 },
    ];
    for (const [i, m] of invalid.entries()) {
      panel.webview.simulateMessage({ ...m, seq: 10 + i });
      expect(panel.webview.sent.at(-1)).toMatchObject({ type: 'reply', seq: 10 + i, ok: false });
    }
    expect(load).not.toHaveBeenCalled();

    panel.webview.simulateMessage({ ...base, modelId: 'm1', seq: 1 });
    await vi.waitFor(() =>
      expect(panel.webview.sent.at(-1)).toMatchObject({
        type: 'reply',
        seq: 1,
        ok: true,
        tokenHistory: loaded,
      }),
    );
    expect(load).toHaveBeenCalledWith({
      from: '2026-12-01',
      to: '2026-12-18',
      timeZone: 'UTC',
      modelId: 'm1',
    });
    // ちょうど3660日は通る（この呼び出しは読み出しの失敗を返す2回目）
    panel.webview.simulateMessage({ ...base, from: '2016-12-11', seq: 2 });
    await vi.waitFor(() =>
      expect(panel.webview.sent.at(-1)).toMatchObject({
        type: 'reply',
        seq: 2,
        ok: false,
        error: '利用量の履歴を読めませんでした',
      }),
    );
    view.dispose();
    // 集計を渡していない画面では断る
    const { view: plain, panel: plainPanel } = open(() => snapshot(0));
    plainPanel.webview.simulateMessage({ ...base, seq: 3 });
    expect(plainPanel.webview.sent.at(-1)).toMatchObject({ type: 'reply', seq: 3, ok: false });
    plain.dispose();
  });

  it('usageForecast: 読み出した予測を返し、読めなければ理由を返す。渡していない画面では断る（Issue #2440）', async () => {
    const loaded = { items: [], omitted: { active: 0, ended: 0 } };
    const load = vi.fn().mockResolvedValueOnce(loaded).mockRejectedValueOnce(new Error('EIO'));
    const view = new MissionControlViewManager(
      () => snapshot(0),
      vi.fn(),
      Uri.file('/ext') as never,
      log,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      load,
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    panel.webview.simulateMessage({ type: 'usageForecast', seq: 1 });
    await vi.waitFor(() =>
      expect(panel.webview.sent.at(-1)).toMatchObject({
        type: 'reply',
        seq: 1,
        ok: true,
        usageForecast: loaded,
      }),
    );
    panel.webview.simulateMessage({ type: 'usageForecast', seq: 2 });
    await vi.waitFor(() =>
      expect(panel.webview.sent.at(-1)).toMatchObject({
        type: 'reply',
        seq: 2,
        ok: false,
        error: '終了時の予測を読めませんでした',
      }),
    );
    // seqが無い要求には返さない
    const before = panel.webview.sent.length;
    panel.webview.simulateMessage({ type: 'usageForecast' });
    expect(panel.webview.sent.length).toBe(before);
    view.dispose();
    const { view: plain, panel: plainPanel } = open(() => snapshot(0));
    plainPanel.webview.simulateMessage({ type: 'usageForecast', seq: 3 });
    expect(plainPanel.webview.sent.at(-1)).toMatchObject({ type: 'reply', seq: 3, ok: false });
    plain.dispose();
  });

  it('定型文: 画面の会話のrepoKeyだけをプロジェクト用に使い、版の競合は保存済みの方を返す（Issue #2415）', async () => {
    const data = new Map<string, unknown>();
    const memento = {
      get: (k: string): unknown => data.get(k),
      update: (k: string, v: unknown): Promise<void> => {
        data.set(k, v);
        return Promise.resolve();
      },
    };
    const base = snapshot(0);
    const read = (): McSnapshot => ({
      ...base,
      sessions: [
        {
          windowId: base.windowId,
          provider: 'claude',
          threadId: 't1',
          repoKey: 'r',
        } as McSnapshot['sessions'][number],
      ],
    });
    const port = { templates: new TemplateStore(memento, () => 1) };
    const view = new MissionControlViewManager(
      read,
      vi.fn(),
      Uri.file('/ext') as never,
      log,
      undefined,
      undefined,
      port as never,
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    const replyOf = (seq: number): unknown =>
      panel.webview.sent.find((m) => {
        const r = m as { type?: string; seq?: number };
        return r.type === 'reply' && r.seq === seq;
      });
    panel.webview.simulateMessage({ type: 'ready' });
    const template = { title: 'a', body: '/x\n', scope: 'project' };
    panel.webview.simulateMessage({ type: 'templateSave', seq: 1, repoKey: 'r', template });
    await vi.waitFor(() =>
      expect(replyOf(1)).toMatchObject({
        ok: true,
        templateRepo: 'r',
        templates: [{ title: 'a', scope: 'project', revision: 1 }],
      }),
    );
    // 画面に無いrepoKeyは使えない（個人用だけになる）
    panel.webview.simulateMessage({ type: 'templateSave', seq: 2, repoKey: 'other', template });
    await vi.waitFor(() => expect(replyOf(2)).toMatchObject({ ok: false }));
    panel.webview.simulateMessage({ type: 'templates', seq: 3, repoKey: 'other' });
    await vi.waitFor(() =>
      expect(replyOf(3)).toMatchObject({
        ok: true,
        templateRepo: null,
        templates: [],
      }),
    );
    // 古い版での保存は、保存済みの方と一覧を添えて断る
    const reply = replyOf(1) as { templates: { id: string }[] };
    const id = reply.templates[0]?.id;
    for (const seq of [4, 5]) {
      panel.webview.simulateMessage({
        type: 'templateSave',
        seq,
        repoKey: 'r',
        template: { ...template, id, revision: 1, body: String(seq) },
      });
      await vi.waitFor(() => expect(replyOf(seq)).toBeDefined());
    }
    expect(replyOf(5)).toMatchObject({
      ok: false,
      templateConflict: { id, revision: 2, body: '4' },
      templateRepo: 'r',
    });
    view.dispose();
    // 保存先を渡していない画面では断る
    const { view: plain, panel: plainPanel } = open(() => snapshot(0));
    plainPanel.webview.simulateMessage({ type: 'templates', seq: 6, repoKey: 'r' });
    await vi.waitFor(() =>
      expect(plainPanel.webview.sent.at(-1)).toMatchObject({ type: 'reply', seq: 6, ok: false }),
    );
    plain.dispose();
  });

  it('停滞の設定は既定5分で、範囲外・数値でない値は既定へ丸める（Issue #2137の5）', () => {
    const cases: Array<[unknown, number]> = [
      [undefined, 300_000],
      [10, 600_000],
      [1, 60_000],
      [1440, 86_400_000],
      [0, 300_000],
      [1441, 300_000],
      ['10', 300_000],
      [Number.NaN, 300_000],
    ];
    try {
      for (const [value, expected] of cases) {
        __mock.setConfig(
          'agent',
          value === undefined ? {} : { missionControl: { stallMinutes: value } },
        );
        expect(readMissionControlStallMs()).toBe(expected);
      }
    } finally {
      __mock.setConfig('agent', {});
    }
  });

  it('Reload後の復元でパネルを引き取り、2枚目は持たない', () => {
    const { view, panel } = open(() => snapshot(0));
    const restored = { ...panel, disposed: false };
    const dispose = vi.fn();
    view.restore({ ...restored, dispose } as never);
    expect(dispose).toHaveBeenCalled();
    view.dispose();
    const fresh = new MissionControlViewManager(
      () => snapshot(1),
      vi.fn(),
      Uri.file('/ext') as never,
      log,
    );
    const panel2 = __mock.lastCreatedPanel() as FakeWebviewPanel;
    fresh.restore(panel2 as never);
    expect(panel2.webview.html).toContain('missionControl.js');
  });

  it('開発サーバーが稼働したら、同じポートを出している別の作業場所の画面を消す（Issue #2756）', async () => {
    const listeners = new Set<(port: number) => void>();
    const devServers = {
      onRunning: (listener: (port: number) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      cwdOn: () => Promise.resolve('/repo/b'),
    };
    const view = new MissionControlViewManager(
      () => snapshot(0),
      vi.fn(),
      Uri.file('/ext') as never,
      log,
      undefined,
      { devServers } as never,
    );
    const uri = 'http://localhost:5173/';
    const scope = {
      provider: 'codex',
      environmentId: 'local',
      rootId: '/repo/a',
      generation: 1,
      sessionId: 's',
    } as const;
    view['previewPages'].show({
      scope,
      port: 5173,
      uri,
      external: uri,
      place: '/repo/a',
      cwd: '/repo/a',
    });
    const preview = __mock.lastCreatedPanel() as FakeWebviewPanel;
    expect(preview.webview.html).toContain('<iframe');
    for (const listener of listeners) listener(5173);
    await vi.waitFor(() => expect(preview.webview.html).toContain('/repo/b'));
    expect(preview.webview.html).not.toContain('<iframe');
    view.dispose();
    expect(listeners.size).toBe(0);
  });

  it('previews: 会話を選べなければ理由を返し、形の崩れた要求には応答しない（Issue #2410）', async () => {
    const { view, panel } = open(() => snapshot(0));
    panel.webview.simulateMessage({
      type: 'previews',
      seq: 'x',
      conversationKey: 'k',
      expectedRevision: 0,
      request: { op: 'list' },
    });
    panel.webview.simulateMessage({
      type: 'previews',
      seq: 7,
      conversationKey: 'unknown',
      expectedRevision: 0,
      request: { op: 'list' },
    });
    await new Promise((resolve) => setImmediate(resolve));
    const replies = panel.webview.sent.filter((m) => (m as { type: string }).type === 'reply');
    expect(replies).toEqual([
      {
        type: 'reply',
        seq: 7,
        ok: false,
        error: 'このウィンドウで作業フォルダーの会話に接続してください。',
      },
    ]);
    view.dispose();
  });

  it('devServers: 会話を選べなければ理由を返し、形の崩れた要求には応答しない（Issue #2430）', async () => {
    const { view, panel } = open(() => snapshot(0));
    const request = { op: 'start', script: 'dev', port: 4000 };
    for (const seq of ['x', 7])
      panel.webview.simulateMessage({ type: 'devServers', seq, conversationKey: 'k', request });
    await new Promise((resolve) => setImmediate(resolve));
    const replies = panel.webview.sent.filter((m) => (m as { type: string }).type === 'reply');
    expect(replies).toMatchObject([{ seq: 7, ok: true, devServers: { kind: 'unavailable' } }]);
    view.dispose();
  });
});

describe('Gitと差分の他ウィンドウ拒否（Issue #2519）', () => {
  const here = '11111111-1111-4111-8111-111111111111';
  const there = '22222222-2222-4222-8222-222222222222';
  const replies = (panel: FakeWebviewPanel) =>
    panel.webview.sent.filter((m) => (m as { type: string }).type === 'reply');

  function openWithHost() {
    const reviewDiff = vi.fn(async () => ({ diff: '+x\n' }));
    const view = new MissionControlViewManager(
      () => snapshot(0),
      // 会話の様子の取り寄せ（watchの後に走る）
      vi.fn(async () => ({ ok: false })),
      Uri.file('/ext') as never,
      log,
      undefined,
      { reviewDiff } as never,
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    panel.webview.simulateMessage({ type: 'ready' });
    return { view, panel, reviewDiff };
  }

  it('このウィンドウの会話の差分はホストへ求めて返し、他ウィンドウは理由を返す', async () => {
    const { view, panel, reviewDiff } = openWithHost();
    const target = { provider: 'codex', threadId: 't' };
    panel.webview.simulateMessage({
      type: 'reviewDiff',
      seq: 1,
      path: 'a',
      windowId: here,
      ...target,
    });
    panel.webview.simulateMessage({
      type: 'reviewDiff',
      seq: 2,
      path: 'a',
      windowId: there,
      ...target,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(reviewDiff).toHaveBeenCalledTimes(1);
    expect(reviewDiff).toHaveBeenCalledWith({ windowId: here, ...target }, 'a');
    expect(replies(panel)).toEqual(
      expect.arrayContaining([
        { type: 'reply', seq: 1, ok: true, diff: '+x\n' },
        { type: 'reply', seq: 2, ok: false, error: OTHER_WINDOW_GIT },
      ]),
    );
    view.dispose();
  });

  it('差分の取得が例外で失敗したら、読めなかったと返す', async () => {
    const { view, panel, reviewDiff } = openWithHost();
    reviewDiff.mockRejectedValueOnce(new Error('boom'));
    panel.webview.simulateMessage({
      type: 'reviewDiff',
      seq: 4,
      path: 'a',
      windowId: here,
      provider: 'codex',
      threadId: 't',
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(replies(panel)).toContainEqual({
      type: 'reply',
      seq: 4,
      ok: false,
      error: '差分を読めませんでした',
    });
    view.dispose();
  });

  it('他ウィンドウの会話のGitは、選び直しでなく理由を返す', async () => {
    const { view, panel } = openWithHost();
    const target = { windowId: there, provider: 'codex', threadId: 't' };
    panel.webview.simulateMessage({ type: 'watch', target, sessionDetail: true });
    panel.webview.simulateMessage({
      type: 'gitChange',
      seq: 3,
      ...target,
      request: { action: 'read' },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(replies(panel)).toContainEqual({
      type: 'reply',
      seq: 3,
      ok: false,
      error: OTHER_WINDOW_GIT,
    });
    view.dispose();
  });

  it('takeover: 詳細で開いた会話の、解決できた作業フォルダーでだけ動く（Issue #2428）', async () => {
    const takeovers = {
      status: vi.fn(() => ({ state: 'idle' as const, outcome: undefined })),
      draft: vi.fn(),
      transfer: vi.fn(),
      cancel: vi.fn(),
      recheck: vi.fn(),
      release: vi.fn(),
    };
    let cwd: string | undefined = '/w/r';
    const view = new MissionControlViewManager(
      () => snapshot(0),
      vi.fn(async () => ({ ok: false })),
      Uri.file('/ext') as never,
      log,
      undefined,
      {
        gitScreen: {
          controller: { cancel: () => undefined },
          resolve: () => cwd && { cwd, session: {} },
        },
        takeover: {
          takeovers,
          identify: () => ({ displayName: undefined, rootLabel: 'WSL' }),
        },
      } as never,
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    panel.webview.simulateMessage({ type: 'ready' });
    const target = { windowId: here, provider: 'codex', threadId: 't' };
    const ask = async (seq: unknown, to: Record<string, unknown>) => {
      panel.webview.simulateMessage({ type: 'takeover', seq, ...to, request: { op: 'status' } });
      await new Promise((resolve) => setImmediate(resolve));
      return (replies(panel) as Array<Record<string, unknown>>).find((m) => m.seq === seq);
    };
    const unavailable = { ok: true, takeover: { kind: 'unavailable' } };
    expect(await ask(1, target)).toMatchObject(unavailable);
    panel.webview.simulateMessage({ type: 'watch', target, sessionDetail: true });
    expect(await ask(2, target)).toMatchObject({
      takeover: {
        kind: 'view',
        view: {
          place: '/w/r',
          destinations: [{ provider: 'claude' }, { provider: 'antigravity' }],
        },
      },
    });
    expect(takeovers.status).toHaveBeenCalledWith({ provider: 'codex', sessionId: 't' });
    expect(await ask(3, { ...target, threadId: 'x' })).toMatchObject(unavailable);
    expect(await ask('4', target)).toBeUndefined();
    cwd = undefined;
    expect(await ask(5, target)).toMatchObject(unavailable);
    expect(takeovers.status).toHaveBeenCalledTimes(1);
    view.dispose();
  });

  it('candidates: 管理部が無い画面と読み取れない要求は理由を返す（Issue #2439）', async () => {
    const list = vi.fn(() => []);
    const open = (launcher: unknown) => {
      const view = new MissionControlViewManager(
        () => snapshot(0),
        vi.fn(async () => ({ ok: false })),
        Uri.file('/ext') as never,
        log,
        launcher as never,
      );
      view.show();
      const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
      panel.webview.simulateMessage({ type: 'ready' });
      return { view, panel };
    };
    const ask = async (panel: FakeWebviewPanel, seq: unknown, request: unknown) => {
      panel.webview.simulateMessage({ type: 'candidates', seq, request });
      await new Promise((resolve) => setImmediate(resolve));
      return (replies(panel) as Array<Record<string, unknown>>).find((m) => m.seq === seq);
    };
    const without = open({});
    expect(await ask(without.panel, 1, { kind: 'list' })).toMatchObject({ ok: false });
    without.view.dispose();
    const { view, panel } = open({ candidates: { list } });
    expect(await ask(panel, 2, { kind: 'list' })).toMatchObject({
      ok: true,
      candidates: { comparisons: [] },
    });
    expect(await ask(panel, 3, { kind: 'apply', id: 'x' })).toMatchObject({
      ok: false,
      error: '複数案の操作を読み取れませんでした。',
    });
    expect(await ask(panel, '4', { kind: 'list' })).toBeUndefined();
    view.dispose();
  });

  it('restore: 詳細で開いた会話でだけ動き、読み取れない要求と失敗は理由を返す（Issue #2429）', async () => {
    const restorer = {
      list: vi.fn(() => [{ messageId: 'm1', text: '発言', edits: 2 }]),
      preview: vi.fn(),
      apply: vi.fn(async () => {
        throw new Error('確かめ直してください');
      }),
    };
    let cwd: string | undefined = '/w/r';
    const view = new MissionControlViewManager(
      () => snapshot(0),
      vi.fn(async () => ({ ok: false })),
      Uri.file('/ext') as never,
      log,
      undefined,
      {
        gitScreen: {
          controller: { cancel: () => undefined },
          resolve: () => cwd && { cwd, session: {} },
        },
        restorer,
      } as never,
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    panel.webview.simulateMessage({ type: 'ready' });
    const target = { windowId: here, provider: 'codex', threadId: 't' };
    const ref = { provider: 'codex', sessionId: 't' };
    const ask = async (seq: unknown, to: Record<string, unknown>, request: unknown) => {
      panel.webview.simulateMessage({ type: 'restore', seq, ...to, request });
      await new Promise((resolve) => setImmediate(resolve));
      return (replies(panel) as Array<Record<string, unknown>>).find((m) => m.seq === seq);
    };
    const unavailable = { ok: true, restore: { kind: 'unavailable' } };
    const list = { op: 'list' };
    expect(await ask(1, target, list)).toMatchObject(unavailable);
    panel.webview.simulateMessage({ type: 'watch', target, sessionDetail: true });
    expect(await ask(2, target, list)).toMatchObject({
      ok: true,
      restore: { kind: 'list', points: [{ messageId: 'm1', text: '発言', edits: 2 }] },
    });
    expect(restorer.list).toHaveBeenCalledWith(ref);
    expect(await ask(3, { ...target, threadId: 'x' }, list)).toMatchObject(unavailable);
    expect(await ask('4', target, list)).toBeUndefined();
    // 画面から戻すファイルやハッシュは受けない。番号の無い実行は読み取れない要求として断る
    expect(await ask(5, target, { op: 'apply', files: ['/etc/passwd'] })).toMatchObject({
      ok: false,
      error: '復元の操作を読み取れませんでした。',
    });
    expect(restorer.apply).not.toHaveBeenCalled();
    expect(await ask(6, target, { op: 'apply', previewId: 'p1' })).toMatchObject({
      ok: false,
      error: '確かめ直してください',
    });
    expect(restorer.apply).toHaveBeenCalledWith(ref, 'p1', expect.anything());
    cwd = undefined;
    expect(await ask(7, target, list)).toMatchObject(unavailable);
    expect(restorer.list).toHaveBeenCalledTimes(1);
    view.dispose();
  });

  describe('restore: 失敗の通知（Issue #2338）', () => {
    const target = { windowId: here, provider: 'codex', threadId: 't' };
    let late: ((message: string) => void) | undefined;
    const start = async (hide = false, reason = '戻せない') => {
      vi.useFakeTimers();
      const restorer = {
        list: vi.fn(),
        preview: vi.fn(),
        apply: vi.fn(async (_ref, _id, report?: { lateFailure?(message: string): void }) => {
          late = report?.lateFailure;
          throw new Error(reason);
        }),
      };
      const view = new MissionControlViewManager(
        () => snapshot(0),
        vi.fn(async () => ({ ok: false })),
        Uri.file('/ext') as never,
        log,
        undefined,
        {
          gitScreen: {
            controller: { cancel: () => undefined },
            resolve: () => ({ cwd: '/w/r', session: {} }),
          },
          restorer,
        } as never,
      );
      const errors = vi.spyOn(window, 'showErrorMessage');
      errors.mockClear();
      view.show();
      const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
      panel.webview.simulateMessage({ type: 'ready' });
      panel.webview.simulateMessage({ type: 'watch', target, sessionDetail: true });
      panel.webview.simulateMessage({
        type: 'restore',
        seq: 1,
        ...target,
        request: { op: 'apply', previewId: 'p1' },
      });
      if (hide) panel.simulateVisibilityChange(false);
      await vi.advanceTimersByTimeAsync(0);
      return { view, panel, errors };
    };
    afterEach(() => {
      vi.useRealTimers();
    });

    it('画面が表示したと答えたら通知しない', async () => {
      const { view, panel, errors } = await start();
      panel.webview.simulateMessage({ type: 'restoreShown', previewId: 'p1' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(errors).not.toHaveBeenCalled();
      view.dispose();
    });

    it('答えが無いか別の番号なら、1回だけ通知する', async () => {
      const { view, panel, errors } = await start();
      panel.webview.simulateMessage({ type: 'restoreShown', previewId: 'other' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(errors.mock.calls).toEqual([['戻せない']]);
      view.dispose();
    });

    it('画面が裏に回ったままなら、表示したと答えても通知する', async () => {
      const { view, panel, errors } = await start(true);
      panel.webview.simulateMessage({ type: 'restoreShown', previewId: 'p1' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(errors.mock.calls).toEqual([['戻せない']]);
      view.dispose();
    });

    it('失敗した瞬間だけ裏に回り、すぐ戻って表示したなら通知しない', async () => {
      const { view, panel, errors } = await start(true);
      // 答えと再表示が少し遅れても待つ
      await vi.advanceTimersByTimeAsync(2_000);
      expect(errors).not.toHaveBeenCalled();
      panel.webview.simulateMessage({ type: 'restoreShown', previewId: 'p1' });
      panel.simulateVisibilityChange(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(errors).not.toHaveBeenCalled();
      view.dispose();
    });

    it('答えを待つ間に画面を閉じても通知する', async () => {
      const { view, panel, errors } = await start();
      panel.dispose();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(errors.mock.calls).toEqual([['戻せない']]);
      view.dispose();
    });

    it('表示したと答えた画面を閉じて開き直したら通知する', async () => {
      const { view, panel, errors } = await start();
      panel.webview.simulateMessage({ type: 'restoreShown', previewId: 'p1' });
      panel.dispose();
      view.show();
      expect(__mock.lastCreatedPanel()).not.toBe(panel);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(errors.mock.calls).toEqual([['戻せない']]);
      view.dispose();
    });

    it('失敗の文に入ったコマンドのリンクは、通知で押せない形にする', async () => {
      const { view, errors } = await start(false, '内容が変わりました: [a](command:x).txt');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(errors.mock.calls).toEqual([['内容が変わりました: [a] (command:x).txt']]);
      view.dispose();
    });

    it('後から届いた起動の失敗を、宛先を付けて画面へ送る', async () => {
      const { view, panel } = await start();
      late?.('起動できない');
      expect(panel.webview.sent).toContainEqual({
        type: 'restoreFailed',
        provider: 'codex',
        threadId: 't',
        message: '起動できない',
      });
      view.dispose();
    });
  });

  it('forgeListing・forgeIssueBody: 開いていないフォルダー・数でない番号・未対応のportは理由を返す（Issue #2519）', async () => {
    __mock.setWorkspaceFolder('/w/r');
    const listForge = vi.fn(async () => ({
      folder: '/w/r',
      host: 'github' as const,
      issues: [],
      pulls: [],
    }));
    const issueBody = vi.fn(async (_folder: string, issue: number) =>
      Number.isSafeInteger(issue) ? { body: '本文' } : 'Issueの番号が正しくありません',
    );
    let port: Record<string, unknown> = { listForge, issueBody };
    const view = new MissionControlViewManager(
      () => snapshot(0),
      vi.fn(),
      Uri.file('/ext') as never,
      log,
      undefined,
      undefined,
      undefined,
      () => port as never,
    );
    view.show();
    const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
    const replies = () =>
      panel.webview.sent.filter((m) => (m as { type?: string }).type === 'reply') as Array<
        Record<string, unknown>
      >;
    const ask = async (message: Record<string, unknown>) => {
      const before = replies().length;
      panel.webview.simulateMessage(message);
      await vi.waitFor(() => expect(replies().length).toBe(before + 1));
      return replies().at(-1);
    };
    expect(await ask({ type: 'forgeListing', seq: 1, folder: '/etc' })).toMatchObject({
      ok: false,
      error: '開いているワークスペースフォルダを選んでください',
    });
    expect(await ask({ type: 'forgeIssueBody', seq: 2, folder: '/etc', number: 1 })).toMatchObject({
      ok: false,
    });
    expect(listForge).not.toHaveBeenCalled();
    expect(await ask({ type: 'forgeListing', seq: 3, folder: '/w/r' })).toMatchObject({
      ok: true,
      forge: { host: 'github' },
    });
    expect(
      await ask({ type: 'forgeIssueBody', seq: 4, folder: '/w/r', number: '1' }),
    ).toMatchObject({ ok: false, error: 'Issueの番号が正しくありません' });
    expect(issueBody).toHaveBeenLastCalledWith('/w/r', Number.NaN);
    expect(await ask({ type: 'forgeIssueBody', seq: 5, folder: '/w/r', number: 3 })).toMatchObject({
      ok: true,
      issueBody: '本文',
    });
    port = {};
    expect(await ask({ type: 'forgeListing', seq: 6, folder: '/w/r' })).toMatchObject({
      ok: false,
      error: 'Issue・PR/MRの一覧はこの画面では使えません',
    });
    expect(await ask({ type: 'forgeIssueBody', seq: 7, folder: '/w/r', number: 3 })).toMatchObject({
      ok: false,
      error: 'Issueの本文はこの画面では使えません',
    });
    view.dispose();
  });
});
