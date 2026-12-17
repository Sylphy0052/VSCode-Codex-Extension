import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { McRequirementLink, McRun } from '../../src/webview/missionControl/protocol';

// run詳細の「変更前後の比較」（Issue #2425）。部品だけをbundleしてJSDOMの上で動かす
const bundle = buildSync({
  stdin: {
    contents: [
      "import { h, render } from 'preact';",
      "import { EvidenceCompare } from './requirements';",
      "window.__mount = (props) => render(h(EvidenceCompare, props), document.getElementById('root'));",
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

type Status = McRequirementLink['status'];

function run(
  runId: string,
  startedAt: string,
  statuses: Record<string, Status>,
  extra: Partial<McRun> = {},
): McRun {
  return {
    runId,
    label: runId,
    startedAt,
    state: 'finished',
    workspaceRoot: '/w',
    engine: 'claude',
    requirements: {
      coverage: Object.entries(statuses).map(([id, status]) => ({
        requirementId: id,
        specRevision: 1,
        text: id,
        criterionDigest: 'c-' + id,
        links: [
          {
            taskId: 'T1',
            status,
            records: [],
            inputDigest: 'i1',
            engine: 'claude',
            ...(status === '合格' || status === '不合格' ? { model: 'opus', effort: 'high' } : {}),
          },
        ],
      })),
      missing: [],
      history: [],
      tasks: [],
    },
    ...extra,
  } as unknown as McRun;
}

function boot(current: McRun, runs: McRun[]) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    url: 'https://mc.test/',
  });
  const window = dom.window;
  window.eval(bundle ?? '');
  const selected: string[] = [];
  (window as unknown as { __mount(props: unknown): void }).__mount({
    current,
    runs,
    onSelect: (id: string) => selected.push(id),
  });
  const doc = window.document;
  const pick = (value: string): void => {
    const select = doc.querySelector('select');
    if (!select) throw new Error('select');
    select.value = value;
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const items = (): string[] =>
    [...doc.querySelectorAll('section > ul > li strong')].map((e) => e.textContent ?? '');
  return { window, doc, selected, pick, items };
}

const current = run('now', '2026-12-17T10:00', {
  R1: '不合格',
  R2: '合格',
  R3: '合格',
  R4: '合格',
});
const before = run('old', '2026-12-17T09:00', { R1: '合格', R2: '不合格', R3: '合格' });

describe('EvidenceCompare（Issue #2425）', () => {
  it('候補は同じ作業場所の終了済みで、今より前に始まったrunだけ', () => {
    const runs = [
      current,
      before,
      run('running', '2026-12-17T08:00', { R1: '合格' }, { state: 'running' }),
      run('later', '2026-12-17T11:00', { R1: '合格' }),
      run('other', '2026-12-17T08:00', { R1: '合格' }, { workspaceRoot: '/x' }),
    ];
    const { doc } = boot(current, runs);
    const options = [...doc.querySelectorAll('option')].map((o) => o.value);
    expect(options).toEqual(['', 'old']);
  });

  it('悪化を先頭に並べ、比較不能は別の節にまとめて件数に入れない', async () => {
    const { doc, pick, items } = boot(current, [current, before]);
    pick('old');
    await Promise.resolve();
    expect(items()).toEqual(['R1', 'R2', 'R3']);
    expect(doc.body.textContent).toContain('悪化 1 · 改善 1 · 不変 1');
    expect(doc.querySelector('details summary')?.textContent).toBe('比較不能（1件）');
    expect(doc.querySelector('details li strong')?.textContent).toBe('R4');
  });

  it('「悪化だけ」で絞り、悪化が無ければそう書く。開くボタンは比べる前のrunを選ぶ', async () => {
    const { window, doc, selected, pick, items } = boot(current, [current, before]);
    pick('old');
    await Promise.resolve();
    const only = doc.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!only) throw new Error('checkbox');
    only.checked = true;
    only.dispatchEvent(new window.Event('change', { bubbles: true }));
    await Promise.resolve();
    expect(items()).toEqual(['R1']);
    doc.querySelector<HTMLButtonElement>('section > ul > li button')?.click();
    expect(selected).toEqual(['old']);

    const calm = run('calm', '2026-12-17T09:30', { R1: '不合格', R2: '合格', R3: '合格' });
    const second = boot(current, [current, calm]);
    second.pick('calm');
    await Promise.resolve();
    const box = second.doc.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!box) throw new Error('checkbox');
    box.checked = true;
    box.dispatchEvent(new second.window.Event('change', { bubbles: true }));
    await Promise.resolve();
    expect(second.doc.querySelector('p.empty')?.textContent).toBe('悪化した要件はありません。');
  });

  it('PR番号は合否を決めた実行回の記録から出す', async () => {
    const after = run('now2', '2026-12-17T10:00', { R1: '不合格' });
    const link = after.requirements?.coverage[0]?.links[0];
    if (!link) throw new Error('fixture');
    const record = (attemptId: string, pullRequestNumber: number) => ({
      stage: 'review' as const,
      attemptId,
      changeRef: 'x',
      pullRequestNumber,
      result: '不合格',
      evidence: '根拠',
    });
    link.decidedAttemptId = 'a1';
    link.records = [record('a1', 7), record('a2', 8)];
    const { doc, pick } = boot(after, [after, before]);
    pick('old');
    await Promise.resolve();
    const text = doc.querySelector('section > ul > li')?.textContent ?? '';
    expect(text).toContain('PR #7');
    expect(text).not.toContain('PR #8');
  });
});
