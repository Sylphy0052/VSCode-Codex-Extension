import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CandidateView,
  ComparisonView,
} from '../../src/webview/missionControl/candidateProtocol';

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

const candidate = (id: string, overrides: Partial<CandidateView> = {}): CandidateView => ({
  id,
  label: `案${id}`,
  provider: 'claude',
  model: '',
  state: 'stopped',
  needsReply: false,
  cwd: `/w/app/wt${id}`,
  threadId: `t${id}`,
  startedAt: 0,
  stoppedAt: 120_000,
  verifying: false,
  ...overrides,
});

const comparison = (overrides: Partial<ComparisonView> = {}): ComparisonView => ({
  id: 'c1',
  prompt: '直して',
  root: '/w/app',
  base: 'a'.repeat(40),
  createdAt: 0,
  parallel: 2,
  command: 'npm test',
  paused: false,
  candidates: [candidate('1'), candidate('2', { provider: 'codex' })],
  ...overrides,
});

type Posted = Record<string, unknown> & { request: Record<string, unknown> };

async function boot(initial: ComparisonView[]) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    url: 'https://mc.test/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;
  const posted: Posted[] = [];
  (window as unknown as Record<string, unknown>)['acquireVsCodeApi'] = () => ({
    postMessage: (m: Posted) => posted.push(m),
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
  await tick();
  const find = (text: string): HTMLButtonElement => {
    const found = [...document.querySelectorAll('button')].find(
      (button) => (button.getAttribute('aria-label') ?? button.textContent?.trim()) === text,
    );
    if (found === undefined) throw new Error(`ボタンが無い: ${text}`);
    return found;
  };
  const click = async (text: string): Promise<void> => {
    find(text).click();
    await tick();
  };
  const sent = (kind: string): Posted[] =>
    posted.filter((m) => m.type === 'candidates' && m.request.kind === kind);
  const reply = async (kind: string, body: Record<string, unknown>): Promise<void> => {
    const last = sent(kind).at(-1);
    if (last === undefined) throw new Error(`要求が無い: ${kind}`);
    deliver({ type: 'reply', seq: last.seq, ...body });
    await tick();
  };
  const answer = (kind: string, comparisons: ComparisonView[], extra = {}): Promise<void> =>
    reply(kind, { ok: true, candidates: { comparisons, ...extra } });
  await click('複数案');
  await answer('list', initial);
  const text = (): string => document.querySelector('.candidate-box')?.textContent ?? '';
  return { window, document, posted, deliver, find, click, sent, reply, answer, text };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('複数案の画面（Issue #2439）', () => {
  it('課題と案を決めて始め、作った比較を表示する', async () => {
    const ui = await boot([]);
    const options = ui.posted.find((m) => m.type === 'launchOptions');
    ui.deliver({
      type: 'reply',
      seq: options?.seq,
      ok: true,
      repos: [{ path: '/w/app', key: 'app', label: 'app', source: 'recent' }],
    });
    await tick();
    expect(ui.find('案を作る…').disabled).toBe(true);
    const textarea = ui.document.querySelector<HTMLTextAreaElement>('.candidate-form textarea')!;
    textarea.value = '直して';
    textarea.dispatchEvent(new ui.window.Event('input', { bubbles: true }));
    await tick();
    await ui.click('案を足す');
    await ui.click('案3を外す');
    ui.document
      .querySelector('.candidate-form')!
      .dispatchEvent(new ui.window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    expect(ui.sent('start').map((m) => m.request)).toMatchObject([
      {
        cwd: '/w/app',
        prompt: '直して',
        parallel: 2,
        candidates: [{ provider: 'claude' }, { provider: 'codex' }],
      },
    ]);
    await ui.answer('start', [comparison()], { startedId: 'c1', message: '始めました' });
    expect(ui.text()).toContain('始めました');
    expect(ui.document.querySelectorAll('.candidate-scroll tbody tr')).toHaveLength(2);
  });

  it('案のCLIにAntigravityを選び、モデルの候補を聞いて、実行モードを付けて始める', async () => {
    const ui = await boot([]);
    const options = ui.posted.find((m) => m.type === 'launchOptions');
    ui.deliver({
      type: 'reply',
      seq: options?.seq,
      ok: true,
      repos: [{ path: '/w/app', key: 'app', label: 'app', source: 'recent' }],
    });
    await tick();
    const textarea = ui.document.querySelector<HTMLTextAreaElement>('.candidate-form textarea')!;
    textarea.value = '直して';
    textarea.dispatchEvent(new ui.window.Event('input', { bubbles: true }));
    await tick();
    await ui.click('Antigravity');
    // Antigravityを選んだときだけ、そのフォルダーのモデルの候補を聞く
    expect(ui.posted.filter((m) => m.type === 'antigravityModels')).toMatchObject([
      { cwd: '/w/app' },
    ]);
    // 通常のCLIに戻すと、Antigravityの欄は消え、選び直せる
    const pickCli = async (name: string): Promise<void> => {
      [...ui.document.querySelectorAll<HTMLButtonElement>('[aria-label="案1のCLI"] button')]
        .find((button) => button.textContent === name)!
        .click();
      await tick();
    };
    await pickCli('Claude');
    expect(ui.document.querySelector('select[aria-label="Antigravityの実行モード"]')).toBeNull();
    await pickCli('Antigravity');
    const mode = ui.document.querySelector<HTMLSelectElement>(
      'select[aria-label="Antigravityの実行モード"]',
    )!;
    mode.value = 'plan';
    mode.dispatchEvent(new ui.window.Event('change', { bubbles: true }));
    await tick();
    ui.document
      .querySelector('.candidate-form')!
      .dispatchEvent(new ui.window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    expect(ui.sent('start').map((m) => m.request)).toMatchObject([
      {
        candidates: [
          { provider: 'antigravity', settings: { mode: 'plan' } },
          { provider: 'codex' },
        ],
      },
    ]);
  });

  it('Antigravityの案は承認待ちと費用を「不明」と示し、他のCLIの「待っていない」とは分ける', async () => {
    const ui = await boot([
      comparison({
        candidates: [
          candidate('1', {
            provider: 'antigravity',
            state: 'running',
            needsReply: undefined,
            stoppedAt: undefined,
          }),
          candidate('2', { state: 'running', needsReply: false, stoppedAt: undefined }),
          candidate('3', {
            provider: 'codex',
            state: 'running',
            needsReply: true,
            stoppedAt: undefined,
          }),
        ],
      }),
    ]);
    const [agy, claude, codex] = [
      ...ui.document.querySelectorAll('.candidate-scroll tbody tr'),
    ].map((row) => row.textContent ?? '');
    expect(agy).toContain('Antigravity');
    expect(agy).toContain('実行中（承認・回答待ちかは不明）');
    expect(agy).toContain('費用: 不明');
    expect(claude).toContain('実行中');
    expect(claude).not.toContain('不明');
    expect(codex).toContain('承認・回答待ち');
  });

  it('止まった案の差分を1回だけ自動で読み、結果を案ごとに並べる', async () => {
    const item = comparison({
      candidates: [
        candidate('1', {
          tokens: 1200,
          costUsd: 0.5,
          changes: {
            count: 1,
            added: 3,
            deleted: 1,
            files: [{ path: 'a.ts', added: 3, deleted: 1 }],
          },
          verdict: { outcome: 'pass', stale: false, durationMs: 1, output: '' },
        }),
        candidate('2', {
          verdict: { outcome: 'fail', exitCode: 2, stale: true, durationMs: 1, output: 'NG' },
        }),
      ],
    });
    const ui = await boot([item]);
    expect(ui.sent('inspect')).toHaveLength(1);
    await ui.answer('inspect', [item]);
    await tick(2_100);
    await ui.answer('list', [item]);
    expect(ui.sent('inspect')).toHaveLength(1);
    const [one, two] = [...ui.document.querySelectorAll('.candidate-scroll tbody tr')].map(
      (row) => row.textContent ?? '',
    );
    expect(one).toContain('1ファイル +3 −1');
    expect(one).toContain('合格');
    expect(one).toContain('1,200 tokens');
    expect(one).toContain('2分');
    expect(two).toContain('不合格（終了コード2）・変更前の内容');
    expect(two).toContain('記録なし');
  });

  it('準備で見せた案と印で適用し、当てられない案は適用させない', async () => {
    const ui = await boot([comparison()]);
    const preparation = {
      candidateId: '2',
      token: 'k',
      diff: 'diff --git a/a b/a\n@@ -1 +1 @@\n-x\n+y\n',
      truncated: false,
      changes: { count: 1, added: 1, deleted: 1, files: [] },
      warnings: ['適用先に未コミットの変更があります。'],
    };
    await ui.click('案2の適用を準備');
    expect(ui.sent('prepare').at(-1)?.request).toMatchObject({ id: 'c1', candidateId: '2' });
    await ui.answer('prepare', [comparison()], {
      preparation: { ...preparation, blocked: '同じ行が違います' },
    });
    expect(ui.text()).toContain('同じ行が違います');
    expect(ui.find('この案を適用…').disabled).toBe(true);
    await ui.click('案2の適用を準備');
    await ui.answer('prepare', [comparison()], { preparation });
    expect(ui.text()).toContain('適用先に未コミットの変更があります。');
    expect(ui.text()).toContain('+y');
    await ui.click('この案を適用…');
    expect(ui.sent('apply').at(-1)?.request).toEqual({
      kind: 'apply',
      id: 'c1',
      candidateId: '2',
      token: 'k',
    });
    await ui.reply('apply', { ok: false, error: '適用先が変わりました' });
    expect(ui.text()).toContain('適用先が変わりました');
    expect(() => ui.find('この案を適用…')).toThrow();
  });

  it('動いている案は適用の準備をさせず、読み込み直した後は続けるかを選ばせる', async () => {
    const ui = await boot([
      comparison({
        paused: true,
        candidates: [
          candidate('1', { state: 'running', needsReply: true, stoppedAt: undefined }),
          candidate('2', { state: 'waiting', cwd: undefined, threadId: undefined }),
        ],
      }),
    ]);
    expect(ui.text()).toContain('承認・回答待ち');
    expect(ui.find('案1の適用を準備').disabled).toBe(true);
    expect(ui.find('案2の会話を見る').disabled).toBe(true);
    expect(ui.find('受入を確認…').disabled).toBe(true);
    await ui.click('続ける');
    expect(ui.sent('resume').at(-1)?.request).toEqual({ kind: 'resume', id: 'c1' });
  });

  it('受入の確認中は適用と差分の読み直しを止め、途中で止められる', async () => {
    const ui = await boot([
      comparison({ candidates: ['1', '2'].map((id) => candidate(id, { verifying: true })) }),
    ]);
    expect(ui.find('案1の適用を準備').disabled).toBe(true);
    expect(ui.find('差分を読み直す').disabled).toBe(true);
    await ui.click('受入の確認を止める');
    expect(ui.sent('stopVerify').at(-1)?.request).toEqual({ kind: 'stopVerify', id: 'c1' });
  });
});
