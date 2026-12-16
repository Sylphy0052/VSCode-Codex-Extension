import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { ArtifactStates } from '../../src/webview/missionControl/artifactStates';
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

describe('成果物パネル（Issue #2421）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('一覧から隣で開き、更新通知で再読込を出し、パスは送らない', async () => {
    const { window, posted, deliver } = boot();
    await tick();
    deliver({
      type: 'snapshot',
      snapshot: {
        now: 0,
        windowId: 'w1',
        repos: [],
        sessions: [],
        stallMs: 300_000,
        pending: [],
      },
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
    const doc = window.document;
    const button = (label: string) =>
      [...doc.querySelectorAll<HTMLButtonElement>('[aria-label="成果物プレビュー"] button')].find(
        (b) => b.textContent === label,
      );
    button('成果物を隣で開く')?.click();
    await tick();
    const listRequest = posted.find((m) => m.type === 'artifacts');
    expect(listRequest).toMatchObject({
      conversationKey: 'a',
      expectedRevision: 1,
      request: { op: 'list' },
    });
    deliver({
      type: 'reply',
      seq: listRequest?.seq,
      ok: true,
      artifact: {
        kind: 'list',
        list: {
          snapshot: 'snap',
          entries: [{ path: 'docs/a.md', kind: 'markdown', sources: [] }],
          notes: [],
        },
      },
    });
    await tick();
    expect(doc.body.textContent).toContain('docs/a.md');
    button('隣で開く')?.click();
    await tick();
    const openRequest = posted.filter((m) => m.type === 'artifacts').at(-1);
    expect(openRequest).toMatchObject({ request: { op: 'open', snapshot: 'snap', index: 0 } });
    expect(JSON.stringify(openRequest)).not.toContain('docs/a.md');
    deliver({
      type: 'reply',
      seq: openRequest?.seq,
      ok: true,
      artifact: { kind: 'opened', editorRef: 'ref1', path: 'docs/a.md', mode: 'standard' },
    });
    await tick();
    expect(button('再読込')).toBeUndefined();
    deliver({
      type: 'artifactUpdate',
      update: { editorRef: 'ref1', path: 'docs/a.md', state: 'stale' },
    });
    await tick();
    expect(doc.body.textContent).toContain('更新があります');
    button('再読込')?.click();
    await tick();
    expect(posted.filter((m) => m.type === 'artifacts').at(-1)).toMatchObject({
      request: { op: 'reload', editorRef: 'ref1' },
    });
    const reloadRequest = posted.filter((m) => m.type === 'artifacts').at(-1);
    deliver({
      type: 'reply',
      seq: reloadRequest?.seq,
      ok: true,
      artifact: {
        kind: 'unavailable',
        path: 'docs/a.md',
        reason: 'このプレビューはすでに閉じられています。',
        stale: true,
        closed: true,
      },
    });
    await tick();
    expect(doc.body.textContent).not.toContain('開いた成果物');
  });

  it('閉じた通知で一覧から外し、読めない理由はそのまま出す', async () => {
    const states = new ArtifactStates();
    states.opened.add({ editorRef: 'r', conversationKey: 'a', path: 'x.md', mode: 'standard' });
    states.set({ editorRef: 'r', path: 'x.md', state: 'unreadable', reason: '理由' });
    expect(states.get('r')?.reason).toBe('理由');
    states.set({ editorRef: 'r', path: 'x.md', state: 'closed' });
    expect(states.get('r')).toBeUndefined();
    expect(states.opened.forConversation('a')).toEqual([]);
  });

  it('回復の通知でバナーを消し、理由付きで閉じた説明を残す', () => {
    const states = new ArtifactStates();
    states.opened.add({ editorRef: 'r', conversationKey: 'a', path: 'x.md', mode: 'standard' });
    states.set({ editorRef: 'r', path: 'x.md', state: 'missing', reason: '消えた' });
    states.set({ editorRef: 'r', path: 'x.md', state: 'ok' });
    expect(states.get('r')).toBeUndefined();
    expect(states.opened.forConversation('a')).toHaveLength(1);
    states.set({ editorRef: 'r', path: 'x.md', state: 'closed', reason: '閉じました' });
    expect(states.notice).toBe('閉じました');
    expect(states.opened.forConversation('a')).toEqual([]);
  });
});
