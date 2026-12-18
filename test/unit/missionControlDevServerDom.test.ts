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
  const section = () => window.document.querySelector('[aria-label="開発サーバー"]');
  const click = async (label: string) => {
    const found = [...(section()?.querySelectorAll('button') ?? [])].find(
      (b) => b.textContent === label,
    );
    if (!found) throw new Error(`ボタンが無い: ${label}`);
    found.click();
    await tick();
  };
  const lastRequest = () => posted.filter((m) => m.type === 'devServers').at(-1);
  const replyTo = async (seq: unknown, devServers: unknown) => {
    deliver({ type: 'reply', seq, ok: true, devServers });
    await tick();
  };
  const reply = (devServers: unknown) => replyTo(lastRequest()?.seq, devServers);
  const count = () => posted.filter((m) => m.type === 'devServers').length;
  const portValue = () => section()?.querySelector('input')?.value;
  const text = () => section()?.textContent ?? '';
  return { click, count, lastRequest, portValue, reply, replyTo, text };
}

const server = (over: Record<string, unknown> = {}) => ({
  id: 'id-1',
  script: 'dev',
  command: 'PORT=3001 npm run dev',
  port: 3001,
  state: 'starting',
  log: '',
  owner: 'この会話',
  canStop: true,
  ...over,
});
const viewOf = (servers: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  kind: 'view',
  view: { place: '/w/a', scripts: [{ name: 'dev', command: 'vite' }], servers },
  ...extra,
});

describe('開発サーバーの欄（Issue #2430）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('使用中なら提案された番号を入れ、起動・状態の取り直し・停止まで進む', async () => {
    const { click, count, lastRequest, reply, text, portValue } = await boot();
    await click('開発サーバーを確認');
    expect(lastRequest()).toMatchObject({ conversationKey: 'a', request: { op: 'list' } });
    await reply(viewOf());
    await click('起動');
    expect(lastRequest()?.request).toEqual({ op: 'start', script: 'dev', port: 3000 });
    await reply(viewOf([], { message: 'ポート3000は使用中', suggestedPort: 3001 }));
    expect(text()).toContain('ポート3000は使用中');
    expect(portValue()).toBe('3001');
    await click('起動');
    expect(lastRequest()?.request).toEqual({ op: 'start', script: 'dev', port: 3001 });
    await reply(viewOf([server()]));
    expect(text()).toContain('準備中');

    const before = count();
    await vi.advanceTimersByTimeAsync(2100);
    expect(count()).toBe(before + 1);
    expect(lastRequest()?.request).toEqual({ op: 'list' });
    await reply(
      viewOf([server({ state: 'running', url: 'http://localhost:3001/', log: 'ready' })]),
    );
    expect(text()).toContain('稼働中 · dev · http://localhost:3001/');
    expect(text()).toContain('ready');

    await click('停止');
    expect(lastRequest()?.request).toEqual({ op: 'stop', id: 'id-1' });
    await reply(viewOf([server({ state: 'ended', canStop: false })]));
    const after = count();
    await vi.advanceTimersByTimeAsync(10_000);
    // 終わったものだけなら取り直さない
    expect(count()).toBe(after);
    await expect(click('停止')).rejects.toThrow('ボタンが無い');
  });

  it('止められないサーバーには停止を出さず、閉じたら取り直しをやめる', async () => {
    const { click, count, reply, text } = await boot();
    await click('開発サーバーを確認');
    await reply(viewOf([server({ canStop: false, owner: 'claudeの会話（l）' })]));
    expect(text()).toContain('claudeの会話（l）');
    await expect(click('停止')).rejects.toThrow('ボタンが無い');
    await click('閉じる');
    const before = count();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(count()).toBe(before);
  });

  it('取り直しに失敗したら理由を出して続け、操作の後に届いた古い応答は使わない', async () => {
    const { click, lastRequest, reply, replyTo, text } = await boot();
    await click('開発サーバーを確認');
    await reply(viewOf([server()]));
    await vi.advanceTimersByTimeAsync(2100);
    await reply({ kind: 'unavailable', reason: '処理中です' });
    expect(text()).toContain('状態を更新できません: 処理中です');
    await vi.advanceTimersByTimeAsync(2100);
    const poll = lastRequest()?.seq;
    await click('停止');
    await reply(viewOf([server({ state: 'stopping', canStop: false })]));
    await replyTo(poll, viewOf([server()]));
    expect(text()).toContain('停止中');
    expect(text()).not.toContain('状態を更新できません');
  });
});
