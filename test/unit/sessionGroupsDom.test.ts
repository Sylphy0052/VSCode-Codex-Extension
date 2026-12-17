import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SessionGroupStore } from '../../src/view/missionControlGroups';
import type { McHistoryItem, McSessionGroupInput } from '../../src/webview/missionControl/protocol';
import { joinGroup, moveRef } from '../../src/webview/missionControl/sessionGroupRefs';

// 会話のグループ（Issue #2398）の画面側。履歴ダイアログだけをbundleしてJSDOMの上で動かし、
// ホスト側は本物のストアで受ける（新しく足せる参照は直前に渡した履歴の一覧に限る）
const bundle = buildSync({
  stdin: {
    contents: [
      "import { h, render } from 'preact';",
      "import { HistoryDialog } from './lifecycle';",
      'window.__mount = (bridge) => {',
      "  const root = document.getElementById('root');",
      '  render(null, root);',
      '  render(h(HistoryDialog, { bridge, onClose() {}, onOpened() {}, onShowHandoffs() {} }), root);',
      '};',
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '../../src/webview/missionControl'),
    loader: 'tsx',
  },
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
}).outputFiles[0]?.text;

interface Win {
  __mount(bridge: unknown): void;
}

function item(provider: McHistoryItem['provider'], threadId: string, title: string): McHistoryItem {
  return {
    provider,
    threadId,
    title,
    repoKey: provider,
    repoLabel: `repo-${provider}`,
    cwdFull: `/${provider}`,
    updatedAt: 1,
    archived: false,
  };
}

const CLAUDE = item('claude', 'same', '同じ題名');
const CODEX = item('codex', 'same', '同じ題名');
const AGY = item('antigravity', 'x', 'Antigravityの会話');

/** 拡張ホストの代わり。globalStateは`values`で、作り直すと再起動に当たる。 */
function host(values: Map<string, unknown>, history: McHistoryItem[]) {
  const store = new SessionGroupStore({
    get: (key) => values.get(key),
    update: async (key, value) => {
      values.set(key, JSON.parse(JSON.stringify(value)) as unknown);
    },
  });
  const known = new Set(history.map((h) => `${h.provider}:${h.threadId}`));
  const sent = vi.fn();
  const listing = () => ({ ok: true, groups: store.list() });
  const reply = (change: Awaited<ReturnType<SessionGroupStore['save']>>) =>
    change.ok
      ? { ...listing(), savedGroup: change.saved }
      : { ok: false, error: 'error' in change ? change.error : '競合', groups: store.list() };
  return {
    store,
    sent,
    bridge: {
      history: async () => ({ ok: true, history, historyOmitted: 0 }),
      historySearch: sent,
      openSession: sent,
      historyOpen: sent,
      groups: async () => listing(),
      groupSave: async (group: McSessionGroupInput) =>
        reply(await store.save(group, (ref) => known.has(ref))),
      groupDelete: async ({ id, revision }: { id: string; revision: number }) =>
        reply(await store.remove(id, revision)),
    },
  };
}

function boot() {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  dom.window.eval(bundle ?? '');
  const window = dom.window as unknown as Win & Window & typeof globalThis;
  const doc = dom.window.document;
  const button = (text: string): HTMLButtonElement => {
    const found = [...doc.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
    if (found === undefined) throw new Error(`ボタン「${text}」が無い`);
    return found;
  };
  const type = (label: string, value: string): void => {
    const input = doc.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    if (input === null) throw new Error(`入力欄「${label}」が無い`);
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  const selectGroup = (name: string): void => {
    const select = doc.querySelector<HTMLSelectElement>('select[aria-label="グループで絞る"]');
    const option = [...(select?.options ?? [])].find((o) => o.textContent?.startsWith(name));
    if (select === null || option === undefined)
      throw new Error(`グループ「${name}」が無い: ${select?.outerHTML ?? doc.body.innerHTML}`);
    select.value = option.value;
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const rows = (): string[] =>
    [...doc.querySelectorAll('.history-list .row')].map(
      (row) => row.querySelector('.row-sub')?.textContent?.split(' · ')[0] ?? '',
    );
  const members = (): string[] =>
    [...doc.querySelectorAll('.history-group-members li')].map((li) => li.textContent ?? '');
  return { window, doc, button, type, selectGroup, rows, members };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
};

describe('joinGroup・moveRef（Issue #2398）', () => {
  it('保存順に突き合わせ、一覧に無い参照を利用不可として残す', () => {
    const joined = joinGroup({ refs: ['codex:same', 'claude:gone', 'claude:same'] }, [
      CLAUDE,
      CODEX,
    ]);
    expect(joined.members.map((m) => [m.ref, m.item?.provider])).toEqual([
      ['codex:same', 'codex'],
      ['claude:gone', undefined],
      ['claude:same', 'claude'],
    ]);
    expect(joined.missing).toEqual(['claude:gone']);
  });

  it('範囲外へは動かさない', () => {
    expect(moveRef(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c']);
    expect(moveRef(['a', 'b'], 0, -1)).toEqual(['a', 'b']);
  });
});

describe('HistoryDialogの会話グループ（Issue #2398）', () => {
  it('3つのCLIの会話を束ね、再起動後も順序と所属が残り、除外しても履歴は残る', async () => {
    const values = new Map<string, unknown>();
    const first = host(values, [CLAUDE, CODEX, AGY]);
    const ui = boot();
    ui.window.__mount(first.bridge);
    await settle();
    // 選んだ順にグループへ入る
    for (const label of ['「Antigravityの会話」を選ぶ', '「同じ題名」を選ぶ']) {
      for (const box of ui.doc.querySelectorAll<HTMLInputElement>(`input[aria-label="${label}"]`)) {
        box.click();
      }
    }
    await settle();
    ui.type('新しいグループの名前', '横断の調査');
    await settle();
    ui.button('選んだ3件でグループを作る').click();
    await settle();
    expect(first.store.list()[0]?.refs).toEqual(['antigravity:x', 'claude:same', 'codex:same']);
    // 作ったグループで絞られ、保存順に並ぶ
    expect(ui.rows()).toEqual(['repo-antigravity', 'repo-claude', 'repo-codex']);
    // 並べ替え
    ui.doc
      .querySelector<HTMLButtonElement>('.history-group-members button[aria-label="下へ"]')!
      .click();
    await settle();
    expect(first.store.list()[0]?.refs).toEqual(['claude:same', 'antigravity:x', 'codex:same']);

    // 再起動: ストアと画面を作り直す。Antigravityの会話は一覧に出ない（未接続）
    const second = host(values, [CLAUDE, CODEX]);
    const reopened = boot();
    reopened.window.__mount(second.bridge);
    await settle();
    reopened.selectGroup('横断の調査');
    await settle();
    expect(reopened.rows()).toEqual(['repo-claude', 'repo-codex']);
    expect(reopened.members()[1]).toContain('利用不可');
    // 同じ題名の別CLIの会話（Codex）だけを外す。利用不可の参照と他の所属は残る
    const codexRow = reopened.members().findIndex((m) => m.startsWith('Codex'));
    const codexItem = reopened.doc.querySelectorAll('.history-group-members li')[codexRow];
    [...(codexItem?.querySelectorAll('button') ?? [])]
      .find((b) => b.textContent === '外す')!
      .click();
    await settle();
    expect(second.store.list()[0]?.refs).toEqual(['claude:same', 'antigravity:x']);
    expect(reopened.rows()).toEqual(['repo-claude']);
    // グループを外すと、Codexの会話は履歴に残っている
    reopened.selectGroup('グループで絞らない');
    await settle();
    expect(reopened.rows()).toContain('repo-codex');
    // どのCLIにも送っていない
    expect(first.sent).not.toHaveBeenCalled();
    expect(second.sent).not.toHaveBeenCalled();
  });

  it('名前を変えて削除しても、履歴の一覧は変わらない', async () => {
    const values = new Map<string, unknown>();
    const h = host(values, [CLAUDE, CODEX]);
    await h.store.save({ name: 'A', refs: ['claude:same'] }, () => true);
    const ui = boot();
    ui.window.__mount(h.bridge);
    await settle();
    ui.selectGroup('A');
    await settle();
    ui.button('名前を変える').click();
    await settle();
    ui.type('グループの名前', 'B');
    await settle();
    ui.button('名前を保存').click();
    await settle();
    expect(h.store.list()[0]).toMatchObject({ name: 'B', revision: 2 });
    ui.button('グループを削除').click();
    await settle();
    expect(h.store.list()).toEqual([]);
    expect(ui.rows()).toEqual(['repo-claude', 'repo-codex']);
    expect(ui.doc.body.textContent).toContain('履歴は残っています');
  });

  it('別の画面で変えられたら最新を出し、削除されていたら絞り込みを外す', async () => {
    const values = new Map<string, unknown>();
    const h = host(values, [CLAUDE, CODEX]);
    await h.store.save({ name: 'A', refs: ['claude:same', 'codex:same'] }, () => true);
    const ui = boot();
    ui.window.__mount(h.bridge);
    await settle();
    ui.selectGroup('A');
    await settle();
    const [g] = h.store.list();
    if (g === undefined) throw new Error('グループが無い');
    // 別の画面で名前が変わった後に、古い版のまま並べ替える
    await h.store.save({ id: g.id, revision: 1, name: 'A2', refs: g.refs }, () => true);
    ui.doc.querySelector<HTMLButtonElement>('button[aria-label="下へ"]')?.click();
    await settle();
    expect(ui.doc.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(ui.doc.querySelector('.history-group-members')?.getAttribute('aria-label')).toBe(
      '「A2」の会話',
    );
    expect(h.store.list()[0]).toMatchObject({ name: 'A2', refs: g.refs });
    // 別の画面で削除された後に外すと、絞り込みが外れて一覧が全件に戻る
    await h.store.remove(g.id, 2);
    ui.button('外す').click();
    await settle();
    expect(ui.doc.querySelector('.history-group-members')).toBeNull();
    expect(
      ui.doc.querySelector<HTMLSelectElement>('select[aria-label="グループで絞る"]')?.value,
    ).toBe('');
    expect(ui.rows()).toEqual(['repo-claude', 'repo-codex']);
  });

  it('保存が失敗しても入力は残り、グループを切り替えると入力が閉じる', async () => {
    const values = new Map<string, unknown>();
    const h = host(values, [CLAUDE, CODEX]);
    await h.store.save({ name: 'A', refs: ['claude:same', 'codex:same'] }, () => true);
    await h.store.save({ name: 'Z', refs: ['claude:same'] }, () => true);
    h.bridge.groupSave = () => Promise.reject(new Error('timeout'));
    const ui = boot();
    ui.window.__mount(h.bridge);
    await settle();
    ui.selectGroup('A');
    await settle();
    ui.button('名前を変える').click();
    await settle();
    ui.type('グループの名前', 'B');
    await settle();
    ui.button('名前を保存').click();
    await settle();
    expect(ui.doc.querySelector('[role="alert"]')?.textContent).toBe(
      'グループを保存できませんでした',
    );
    const input = ui.doc.querySelector<HTMLInputElement>('input[aria-label="グループの名前"]');
    expect(input?.value).toBe('B');
    expect(input?.disabled).toBe(false);
    expect(h.store.list()[0]).toMatchObject({ name: 'A', revision: 1 });
    ui.selectGroup('Z');
    await settle();
    expect(ui.doc.querySelector('input[aria-label="グループの名前"]')).toBeNull();
  });

  it('一覧が上限で切られているときは、利用不可の理由にそれを書く', async () => {
    const values = new Map<string, unknown>();
    const h = host(values, [CLAUDE]);
    await h.store.save({ name: 'A', refs: ['claude:same', 'codex:gone'] }, () => true);
    h.bridge.history = async () => ({ ok: true, history: [CLAUDE], historyOmitted: 5 });
    const ui = boot();
    ui.window.__mount(h.bridge);
    await settle();
    ui.selectGroup('A');
    await settle();
    expect(ui.doc.body.textContent).toContain('一覧は件数の上限で切られているため');
  });

  it('保存の返事を待つ間は操作を止める', async () => {
    const values = new Map<string, unknown>();
    const h = host(values, [CLAUDE, CODEX]);
    await h.store.save({ name: 'A', refs: ['claude:same', 'codex:same'] }, () => true);
    let release: () => void = () => undefined;
    const save = h.bridge.groupSave;
    h.bridge.groupSave = async (group) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return save(group);
    };
    const ui = boot();
    ui.window.__mount(h.bridge);
    await settle();
    ui.selectGroup('A');
    await settle();
    ui.doc.querySelector<HTMLButtonElement>('button[aria-label="下へ"]')?.click();
    await settle();
    const select = ui.doc.querySelector<HTMLSelectElement>('select[aria-label="グループで絞る"]');
    expect(select?.disabled).toBe(true);
    expect(ui.button('外す').disabled).toBe(true);
    release();
    await settle();
    expect(select?.disabled).toBe(false);
    expect(h.store.list()[0]?.refs).toEqual(['codex:same', 'claude:same']);
  });
});
