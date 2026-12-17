import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseNoteDockConfig,
  parseNoteDockListing,
  parseNoteDockNote,
  type NoteDockRaw,
  type NoteDockRequest,
} from '../../src/webview/missionControl/noteDock';
import { withBrowserOperations } from '../../src/webview/missionControl/browserBridge';
import type { Bridge } from '../../src/webview/missionControl/bridge';

// ブラウザー版MCのNoteDock欄（Issue #2519）。部品だけをbundleしてJSDOMの上で動かす
const bundle = buildSync({
  stdin: {
    contents: [
      "import { h, render } from 'preact';",
      "import { NoteDockDialog } from './noteDockView';",
      "window.__mount = (fetch) => render(h(NoteDockDialog, { fetch, onClose: () => {} }), document.getElementById('root'));",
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

const stamp = '2026-12-17T00:00:00.000Z';
const note = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  title: 'note ' + String(id),
  project: 'A',
  updated: stamp,
  url: 'https://notedock.example/notes/' + String(id),
  ...extra,
});

function boot(answer: (request: NoteDockRequest) => NoteDockRaw | Promise<NoteDockRaw>) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    url: 'https://mc.test/',
    pretendToBeVisual: true,
  });
  const window = dom.window;
  window.eval(bundle ?? '');
  const requests: NoteDockRequest[] = [];
  (window as unknown as { __mount(fetch: unknown): void }).__mount((request: NoteDockRequest) => {
    requests.push(request);
    return Promise.resolve(answer(request));
  });
  const doc = window.document;
  const buttons = (label: string) =>
    [...doc.querySelectorAll('button')].filter((b) => b.textContent === label);
  return { window, doc, requests, buttons };
}

const tick = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(20);
};

describe('NoteDockDialog（Issue #2519）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('接続先が未設定なら案内だけを出し、一覧を取りに行かない', async () => {
    const { doc, requests } = boot(() => ({ ok: true, data: { enabled: false, projects: {} } }));
    await tick();
    expect(doc.body.textContent).toContain('agent.missionControl.noteDockApiUrl');
    expect(requests.map((r) => r.kind)).toEqual(['config']);
  });

  it('一覧を出し、プロジェクトと検索語で取り直す', async () => {
    const { window, doc, requests } = boot((request) =>
      request.kind === 'config'
        ? { ok: true, data: { enabled: true, projects: { B: 8, A: 7 } } }
        : { ok: true, data: { items: [note(1), note(2)], guest: true, limit: 100 } },
    );
    await tick();
    const select = doc.querySelector('select');
    expect([...(select?.options ?? [])].map((o) => o.textContent)).toEqual([
      '全プロジェクト',
      'A',
      'B',
    ]);
    expect(doc.querySelectorAll('.forge-item')).toHaveLength(2);
    expect(doc.body.textContent).toContain('100件まで');
    expect(doc.body.textContent).toContain('ゲストとして');
    expect(doc.querySelector('a')?.getAttribute('rel')).toBe('noopener noreferrer');

    select!.value = '8';
    select!.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
    const input = doc.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.value = '  設計  ';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
    doc.querySelector('form')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    expect(requests.filter((r) => r.kind === 'list')).toEqual([
      { kind: 'list', project: null, query: '' },
      { kind: 'list', project: 8, query: '' },
      { kind: 'list', project: 8, query: '設計' },
    ]);
    expect(doc.body.textContent).toContain('「設計」の検索結果');
  });

  it('本文はテキストとして出し、HTMLとして解釈しない。失敗は文言で出す', async () => {
    const { doc, buttons } = boot((request) => {
      if (request.kind === 'config') return { ok: true, data: { enabled: true, projects: {} } };
      if (request.kind === 'list') return { ok: true, data: { items: [note(1), note(2)] } };
      return request.id === 1
        ? {
            ok: true,
            data: { ...note(1), body: '<img src=x onerror="alert(1)"># 見出し', truncated: true },
          }
        : { ok: true, data: { error: '未登録のプロジェクト' } };
    });
    await tick();
    buttons('本文')[0]?.click();
    await tick();
    const pre = doc.querySelector('pre');
    expect(pre?.textContent).toBe('<img src=x onerror="alert(1)"># 見出し');
    expect(doc.querySelector('img')).toBeNull();
    expect(doc.body.textContent).toContain('途中までを表示');
    // 別のノートを開くと前の本文は閉じる
    buttons('本文')[0]?.click();
    await tick();
    expect(doc.querySelector('pre')).toBeNull();
    expect(doc.body.textContent).toContain('未登録のプロジェクト');
  });

  it('遅れて届いた前のノートの本文は捨て、再読み込みで本文を閉じて設定と一覧を取り直す', async () => {
    let releaseFirst: (raw: NoteDockRaw) => void = () => undefined;
    let projects: Record<string, number> = { A: 7 };
    const { window, doc, requests, buttons } = boot((request) => {
      if (request.kind === 'config') return { ok: true, data: { enabled: true, projects } };
      if (request.kind === 'list') return { ok: true, data: { items: [note(1), note(2)] } };
      if (request.id === 1) return new Promise<NoteDockRaw>((r) => (releaseFirst = r));
      return { ok: true, data: { ...note(2), body: '二つ目' } };
    });
    await tick();
    buttons('本文')[0]?.click();
    await tick();
    buttons('本文')[0]?.click(); // 1つ目は取り寄せ中のまま、2つ目を開く
    await tick();
    releaseFirst({ ok: true, data: { ...note(1), body: '一つ目' } });
    await tick();
    expect(doc.querySelector('pre')?.textContent).toBe('二つ目');

    // 選んでいたプロジェクトが設定から消えたら、全プロジェクトで取り直す
    const select = doc.querySelector('select')!;
    select.value = '7';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
    projects = { B: 8 };
    requests.length = 0;
    buttons('再読み込み')[0]?.click();
    await tick();
    expect(doc.querySelector('pre')).toBeNull();
    expect(requests.map((r) => r.kind)).toContain('config');
    expect(requests.filter((r) => r.kind === 'list').at(-1)).toEqual({
      kind: 'list',
      project: null,
      query: '',
    });
    expect(requests.some((r) => r.kind === 'list' && r.project === 7)).toBe(false);
    expect(doc.querySelector('select')?.value).toBe('');
  });

  it('一覧の失敗はサーバーの文言を出す', async () => {
    const { doc } = boot((request) =>
      request.kind === 'config'
        ? { ok: true, data: { enabled: true, projects: {} } }
        : { ok: true, data: { error: '認証情報と閲覧権限を確認してください' } },
    );
    await tick();
    expect(doc.querySelector('.error')?.textContent).toBe('認証情報と閲覧権限を確認してください');
  });
});

describe('NoteDockの応答の検証（Issue #2519）', () => {
  it('設定は正の整数IDのプロジェクトだけを名前順に残す', () => {
    expect(
      parseNoteDockConfig({
        ok: true,
        data: { enabled: true, projects: { b: 2, a: 1, bad: 0, str: '3' } },
      }),
    ).toEqual({
      ok: true,
      value: {
        enabled: true,
        projects: [
          { name: 'a', id: 1 },
          { name: 'b', id: 2 },
        ],
      },
    });
    expect(parseNoteDockConfig({ ok: true, data: { enabled: 'yes' } }).ok).toBe(false);
    expect(parseNoteDockConfig({ ok: false, error: 'x' })).toEqual({ ok: false, error: 'x' });
  });

  it('一覧は形の崩れた項目があれば全体を失敗にし、http(s)以外のURLは捨てる', () => {
    const listing = parseNoteDockListing({
      ok: true,
      data: { items: [note(1, { url: 'javascript:alert(1)' })], limit: 100 },
    });
    expect(listing).toMatchObject({ ok: true, value: { guest: false, limit: 100 } });
    expect(listing.ok && listing.value.items[0]?.url).toBeUndefined();
    expect(parseNoteDockListing({ ok: true, data: { items: [{ id: -1 }] } })).toEqual({
      ok: false,
      error: 'NoteDockの応答の形式を確認してください',
    });
  });

  it('本文は文字列のときだけ受け取る', () => {
    expect(parseNoteDockNote({ ok: true, data: { ...note(1), body: 1 } }).ok).toBe(false);
    expect(parseNoteDockNote({ ok: true, data: { ...note(1), body: '' } })).toMatchObject({
      ok: true,
      value: { body: '', truncated: false },
    });
  });
});

describe('withBrowserOperations().noteDock（Issue #2519）', () => {
  const bridgeWith = (fetcher: unknown) =>
    withBrowserOperations(
      {} as Bridge,
      { defaultView: { __missionControlNoteDock: fetcher } } as unknown as Document,
      {} as Navigator,
    );

  it('補助スクリプトの結果を成功と失敗の形にそろえる', async () => {
    const ok = bridgeWith(() => Promise.resolve({ ok: true, data: { enabled: false } }));
    await expect(ok.noteDock?.({ kind: 'config' })).resolves.toEqual({
      ok: true,
      data: { enabled: false },
    });
    const failed = bridgeWith(() => Promise.resolve({ ok: false, error: '接続し直して' }));
    await expect(failed.noteDock?.({ kind: 'config' })).resolves.toEqual({
      ok: false,
      error: '接続し直して',
    });
    for (const fetcher of [undefined, () => Promise.reject(new Error('x')), () => null]) {
      await expect(bridgeWith(fetcher).noteDock?.({ kind: 'config' })).resolves.toEqual({
        ok: false,
        error: 'NoteDockを読み込めませんでした',
      });
    }
  });
});
