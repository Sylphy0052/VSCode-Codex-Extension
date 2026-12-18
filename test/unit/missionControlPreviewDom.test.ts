import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../../src/webview/missionControl/main.tsx')],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
}).outputFiles[0]?.text;

const tick = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(60);
};

async function boot() {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    url: 'https://mc.test/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const posted: Array<Record<string, unknown>> = [];
  (window as unknown as Record<string, unknown>)['acquireVsCodeApi'] = () => ({
    postMessage: (m: Record<string, unknown>) => posted.push(m),
    getState: () => undefined,
    setState: () => undefined,
  });
  window.eval(bundle ?? '');
  const deliver = (data: unknown): void => {
    window.dispatchEvent(new window.MessageEvent('message', { data }));
  };
  await tick();
  deliver({
    type: 'snapshot',
    snapshot: { now: 0, windowId: 'w1', repos: [], sessions: [], stallMs: 300_000, pending: [] },
  });
  deliver({
    type: 'conversations',
    version: 1,
    seq: 0,
    entries: [
      {
        key: 'a',
        target: {
          provider: 'codex',
          sessionId: 's',
          windowId: 'w1',
          rootId: '/w/a',
          accountRef: 'account',
          environmentId: 'local',
          generation: 1,
        },
        revision: 1,
        capabilities: {},
      },
    ],
    selected: 'a',
    subscribed: true,
  });
  await tick();
  const section = () => window.document.querySelector('[aria-label="プレビュー用ポート"]');
  const click = async (label: string) => {
    const found = [...(section()?.querySelectorAll('button') ?? [])].find(
      (b) => b.textContent === label,
    );
    if (!found) throw new Error(`ボタンが無い: ${label}`);
    found.click();
    await tick();
  };
  const lastRequest = () => posted.filter((m) => m.type === 'previews').at(-1);
  const reply = async (portPreview: unknown) => {
    deliver({ type: 'reply', seq: lastRequest()?.seq, ok: true, portPreview });
    await tick();
  };
  const text = () => section()?.textContent ?? '';
  return { click, lastRequest, reply, text };
}

const item = (port: number, opened: boolean) => ({
  port,
  uri: `http://localhost:${String(port)}/`,
  verified: true,
  opened,
});
const listOf = (...entries: unknown[]) => ({
  snapshot: 'snap',
  owner: undefined,
  environmentId: 'local',
  entries,
  notes: [],
});

describe('プレビューを開く（Issue #2431）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('1操作で開き、開いていた画面へ戻ったときはそう伝える', async () => {
    const { click, lastRequest, reply, text } = await boot();
    await click('プレビューを開く');
    expect(lastRequest()).toMatchObject({
      conversationKey: 'a',
      expectedRevision: 1,
      request: { op: 'preview' },
    });
    await reply({ kind: 'opened', uri: 'http://localhost:5173/', reused: false });
    expect(text()).toContain('http://localhost:5173/ を開きました。');
    await click('プレビューを開く');
    await reply({ kind: 'opened', uri: 'http://localhost:5173/', reused: true });
    expect(text()).toContain('http://localhost:5173/ の画面へ戻りました。');
  });

  it('候補が複数なら一覧を出し、選んだ番号だけを送って、開いた印を付け直す', async () => {
    const { click, lastRequest, reply, text } = await boot();
    await click('プレビューを開く');
    await reply({
      kind: 'choose',
      reason: '候補が複数あります。',
      list: listOf(item(5173, true), item(3000, false)),
    });
    expect(text()).toContain('候補が複数あります。');
    expect(text()).toContain('開いている画面へ戻る');
    await click('隣で開く');
    expect(lastRequest()).toMatchObject({ request: { op: 'open', snapshot: 'snap', index: 1 } });
    await reply({ kind: 'opened', uri: 'http://localhost:3000/', reused: false });
    expect(lastRequest()).toMatchObject({ request: { op: 'list' } });
    await reply({ kind: 'list', list: listOf(item(5173, true), item(3000, true)) });
    expect(text()).not.toContain('隣で開く');
    expect(text()).toContain('http://localhost:3000/ を開きました。');
  });

  it('開けなかった理由を出す', async () => {
    const { click, reply, text } = await boot();
    await click('プレビューを開く');
    await reply({ kind: 'unavailable', reason: '開くのを取りやめました。', stale: false });
    expect(text()).toContain('開くのを取りやめました。');
  });
});
