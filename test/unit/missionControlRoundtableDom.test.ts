import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McSnapshot } from '../../src/webview/missionControl/protocol';

/** 議論の画面（Issue #2418）を、配布物と同じ手順でbundleしてJSDOMの上で動かす。 */
const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../../src/webview/missionControl/main.tsx')],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
}).outputFiles[0]?.text;

function boot() {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    url: 'https://mc.test/',
    pretendToBeVisual: true,
  });
  const window = dom.window;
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
  return { window, posted, deliver };
}

const tick = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(60);
};

const snapshot: McSnapshot = {
  now: 1_000,
  windowId: 'w1',
  repos: [],
  sessions: [],
  stallMs: 300_000,
  pending: [],
};

function record(overrides: Record<string, unknown> = {}) {
  return {
    discussionId: 'x',
    topic: '議題',
    participants: [
      { id: 'p1', provider: 'claude', label: '<b>甲</b>', share: 'summary' },
      { id: 'p2', provider: 'codex', label: '乙', share: 'summary' },
    ],
    roundLimit: 2,
    statements: [
      { round: 1, seq: 1, from: 'p1', stance: 'proposal', text: '<img src=x onerror=alert(1)>案A' },
      { round: 1, seq: 2, from: 'p2', stance: 'object', text: '案Aは危ない' },
    ],
    summaries: [
      {
        round: 1,
        chair: 'p1',
        issues: ['論点1'],
        agreements: [],
        dissents: ['乙は反対'],
        open: [],
        done: true,
        readable: true,
      },
    ],
    agreements: [{ round: 1, text: '合意X', supporters: ['p1'], objectors: ['p2'], absent: [] }],
    dissents: [{ round: 1, from: 'p2', text: '少数の意見' }],
    openQuestions: ['未決のこと'],
    left: [],
    sends: { used: 3, limit: 12 },
    status: 'done',
    endedBy: 'sendLimit',
    ...overrides,
  };
}

describe('議論の画面（Issue #2418）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const button = (doc: Document, label: string) =>
    [...doc.querySelectorAll('button')].find((b) => b.textContent === label);

  async function open() {
    const ctx = boot();
    await tick();
    ctx.deliver({ type: 'snapshot', snapshot });
    await tick();
    button(ctx.window.document, '議論')?.click();
    await tick();
    return ctx;
  }

  async function started() {
    const ctx = await open();
    button(ctx.window.document, '議論を始める')?.click();
    await tick();
    const start = ctx.posted.find((m) => m.type === 'roundtableStart');
    const id = (start?.request as { discussionId: string }).discussionId;
    ctx.deliver({ type: 'reply', seq: start?.seq, ok: true });
    return { ...ctx, start, id };
  }

  it('入力から開始メッセージを送る', async () => {
    const { window, posted } = await open();
    const doc = window.document;
    const topic = doc.querySelector<HTMLTextAreaElement>('textarea[aria-label="議題"]');
    expect(topic).not.toBeNull();
    if (topic) {
      topic.value = '方針を決める';
      topic.dispatchEvent(new window.Event('input', { bubbles: true }));
    }
    const model = doc.querySelector<HTMLInputElement>('input[aria-label="参加者2のモデル"]');
    if (model) {
      model.value = 'gpt-x';
      model.dispatchEvent(new window.Event('input', { bubbles: true }));
    }
    await tick();
    button(doc, '議論を始める')?.click();
    await tick();
    const start = posted.find((m) => m.type === 'roundtableStart');
    expect(start).toBeDefined();
    const req = start?.request as Record<string, unknown>;
    expect(req.topic).toBe('方針を決める');
    expect(req.chair).toBe('rotate');
    expect(req.roundLimit).toBe(2);
    expect(req.participants).toMatchObject([
      { provider: 'claude', label: 'Claude Code', share: 'summary' },
      { provider: 'codex', model: 'gpt-x' },
    ]);
  });

  it('記録を発言元の表示名つきで描画し、HTMLとして解釈しない', async () => {
    const { window, deliver, id } = await started();
    deliver({ type: 'roundtableUpdate', discussionId: id, record: record({ discussionId: id }) });
    await tick();
    const result = window.document.querySelector('.roundtable-result');
    const text = result?.textContent ?? '';
    expect(text).toContain('<b>甲</b>（提案）');
    expect(text).toContain('案Aは危ない');
    expect(text).toContain('少数の意見');
    expect(text).toContain('未決のこと');
    expect(text).toContain('賛成: <b>甲</b>');
    expect(text).toContain('反論: 乙');
    expect(text).toContain('送信回数 3 / 12');
    expect(text).toContain('終了: 送信回数の上限');
    expect(result?.querySelector('img, b')).toBeNull();
  });

  it('進行中は取消を押せて、取消メッセージを送る', async () => {
    const { window, posted, deliver, id } = await started();
    deliver({
      type: 'roundtableUpdate',
      discussionId: id,
      record: record({ discussionId: id, status: 'running', endedBy: undefined }),
    });
    await tick();
    const cancel = button(window.document, '取消');
    expect(cancel).toBeDefined();
    cancel?.click();
    await tick();
    expect(posted.find((m) => m.type === 'roundtableCancel')).toMatchObject({ discussionId: id });
  });

  it('ホストが拒否したら理由を出す', async () => {
    const { window, posted, deliver } = await open();
    const doc = window.document;
    button(doc, '議論を始める')?.click();
    await tick();
    const start = posted.find((m) => m.type === 'roundtableStart');
    deliver({ type: 'reply', seq: start?.seq, ok: false, error: '議題は入力してください。' });
    await tick();
    expect(doc.querySelector('[role="alert"]')?.textContent).toContain('議題は');
  });
});
