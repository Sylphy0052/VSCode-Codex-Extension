import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Antigravityの詳細の「担当CLIの交代」の欄（Issue #2428）。配布物と同じ手順でbundleし、JSDOMの上で動かす。 */
const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../../src/webview/missionControl/main.tsx')],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
}).outputFiles[0]?.text;

const tick = async (ms = 60): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

type Posted = Record<string, unknown>;

const tabRow = (patch: object = {}) => ({
  key: 'session:antigravity:w1:a1',
  provider: 'antigravity',
  isCurrentWindow: true,
  windowId: 'w1',
  threadId: 'a1',
  repoKey: '/w/app',
  title: 'タブの会話',
  cwdLabel: 'app',
  cwdFull: '/w/app',
  activity: 'idle',
  model: 'm-1',
  mode: 'default',
  tab: {
    models: [
      { id: 'm-1', label: 'Model One' },
      { id: 'm-2', label: 'Model Two' },
    ],
    modes: [
      { id: 'default', label: '既定' },
      { id: 'plan', label: '計画' },
    ],
    queued: 0,
    isStopping: false,
    hasInterrupt: false,
    acceptsImages: true,
    turnsRevision: 0,
  },
  ...patch,
});
const connectionRow = {
  ...tabRow(),
  key: 'session:antigravity:w1:c1',
  threadId: 'c1',
  title: '接続の会話',
  mode: undefined,
  tab: undefined,
};

async function openList(options: { browser?: boolean; connected?: boolean } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    url: 'https://mc.test/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;
  const globals = window as unknown as Record<string, unknown>;
  const posted: Posted[] = [];
  globals['acquireVsCodeApi'] = () => ({
    postMessage: (m: Posted) => posted.push(m),
    getState: () => undefined,
    setState: () => undefined,
  });
  if (options.browser === true) globals['__missionControlBrowser'] = true;
  window.eval(bundle ?? '');
  const deliver = async (data: unknown): Promise<void> => {
    window.dispatchEvent(new window.MessageEvent('message', { data }));
    await tick();
  };
  const show = (...antigravitySessions: object[]): Promise<void> =>
    deliver({
      type: 'snapshot',
      snapshot: {
        now: 1_000,
        windowId: 'w1',
        repos: [{ key: '/w/app', label: 'app' }],
        sessions: [],
        antigravitySessions,
        stallMs: 300_000,
        pending: [],
      },
    });
  await tick();
  await show(tabRow(), connectionRow);
  if (options.connected !== false)
    await deliver({
      type: 'conversations',
      version: 1,
      seq: 0,
      entries: [
        {
          key: 'conversation-key',
          target: {
            provider: 'antigravity',
            sessionId: 'c1',
            windowId: 'w1',
            rootId: '/w/app',
            accountRef: 'account',
            environmentId: 'local',
            generation: 1,
          },
          revision: 1,
          capabilities: {},
        },
      ],
      selected: undefined,
      subscribed: true,
      pendingIds: [],
      output: '',
    });
  const row = (title: string): HTMLElement => {
    const found = [...document.querySelectorAll<HTMLElement>('[data-row]')].find((r) =>
      r.textContent?.includes(title),
    );
    if (found === undefined) throw new Error(`${title}の行が無い`);
    return found;
  };
  const select = async (title: string): Promise<void> => {
    row(title).click();
    await tick();
  };
  const detail = (): HTMLElement | null => document.querySelector('.antigravity-detail');
  const button = (text: string): HTMLButtonElement | undefined =>
    [...(detail()?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === text);
  const click = async (text: string): Promise<void> => {
    const found = button(text);
    if (found === undefined) throw new Error(`${text}のボタンが無い`);
    found.click();
    await tick();
  };
  const field = (label: string): HTMLSelectElement | null =>
    document.querySelector(`select[aria-label="Antigravityの${label}"]`);
  const choose = async (label: string, value: string): Promise<void> => {
    const found = field(label);
    if (found === null) throw new Error(`${label}の選択欄が無い`);
    found.value = value;
    found.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
  };
  const input = (): HTMLTextAreaElement =>
    document.querySelector('[aria-label="Antigravityへの指示"]') as HTMLTextAreaElement;
  const type = async (text: string): Promise<void> => {
    input().value = text;
    input().dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
  };
  const sent = (): Posted[] => posted.filter((m) => m.type === 'antigravityControl');
  const reply = (patch: object): Promise<void> =>
    deliver({ type: 'reply', seq: sent().at(-1)?.seq, ...patch });
  return {
    document,
    posted,
    show,
    row,
    select,
    detail,
    button,
    click,
    field,
    choose,
    input,
    type,
    sent,
    reply,
    deliver,
  };
}

describe('Antigravityの詳細の担当CLIの交代の欄（Issue #2428）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const panel = (d: Awaited<ReturnType<typeof openList>>) =>
    d.document.querySelector('section[aria-label="担当CLIの交代"]');

  it('VS Codeの画面では詳細に欄を出し、ボタンで状態の確認を会話の宛先付きで頼む', async () => {
    const d = await openList();
    await d.select('タブの会話');
    expect(panel(d)).not.toBeNull();
    expect(d.detail()?.contains(panel(d))).toBe(true);
    const button = [...(panel(d)?.querySelectorAll('button') ?? [])].find(
      (b) => b.textContent?.trim() === '担当CLIの交代を確認',
    );
    expect(button).toBeDefined();
    button!.click();
    await tick();
    expect(d.posted.filter((m) => m.type === 'takeover')).toEqual([
      expect.objectContaining({
        windowId: 'w1',
        provider: 'antigravity',
        threadId: 'a1',
        request: { op: 'status' },
      }),
    ]);
  });

  it('ブラウザー版では詳細を開いても欄を出さない', async () => {
    const d = await openList({ browser: true });
    await d.select('タブの会話');
    expect(d.detail()).not.toBeNull();
    expect(panel(d)).toBeNull();
    expect(d.posted.filter((m) => m.type === 'takeover')).toEqual([]);
  });
});
