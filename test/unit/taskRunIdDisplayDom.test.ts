import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/log';
import type { TaskRun } from '../../src/orchestrator/taskRunState';
import { buildMcRuns } from '../../src/view/missionControlRuns';
import { buildTaskRunKanban } from '../../src/view/taskRunKanbanModel';
import {
  TaskRunKanbanViewManager,
  type TaskRunKanbanViewDeps,
} from '../../src/view/taskRunKanbanView';
import { makeRun } from '../helpers/taskRunFixture';
import { __mock } from '../mocks/vscode';

/** 表示名の短縮IDと照合できるよう、詳細に完全なrunIdが出ること（Issue #2345）。 */

const RUN_ID = '1a2b3c4d-1111-4111-8111-111111111111';
const ROOT = '/tmp/ws';

const run: TaskRun = {
  ...makeRun([]),
  runId: RUN_ID,
  roadmap: {
    issueNumber: 1457,
    title: '改善のロードマップ',
    snapshot: {
      children: [],
      plan: undefined,
      planSectionHash: undefined,
      readAt: '2026-12-28T00:00:00.000Z',
    },
  },
};

/** Mission Controlを、配布物と同じ変換でまとめる。時間がかかるため、テストの制限時間の外で1回だけ行う。 */
const missionControlScript =
  buildSync({
    entryPoints: [path.resolve(__dirname, '../../src/webview/missionControl/main.tsx')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    jsxImportSource: 'preact',
  }).outputFiles[0]?.text ?? '';

const logger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};

/** webviewのHTMLを読み込み、拡張ホストからのメッセージを届けられるようにする。 */
function load(html: string) {
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'https://webview.test/',
    pretendToBeVisual: true,
    beforeParse: (window) => {
      // jsdomに無い
      window.ResizeObserver = class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      };
      (window as unknown as Record<string, unknown>)['acquireVsCodeApi'] = () => ({
        postMessage: () => undefined,
        getState: () => undefined,
        setState: () => undefined,
      });
    },
  });
  const { window } = dom;
  return {
    window,
    document: window.document,
    deliver: (data: unknown) =>
      window.dispatchEvent(new window.MessageEvent('message', { data: structuredClone(data) })),
  };
}

describe('完全なrunIdの表示', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    __mock.reset();
  });

  it('Kanban: 選んだrunの短縮IDと完全なIDを出す', () => {
    const create = vi.spyOn(vscode.window, 'createWebviewPanel');
    const board = buildTaskRunKanban([run], RUN_ID, [ROOT]);
    const view = new TaskRunKanbanViewManager({
      controller: {
        board: () => board,
        find: () => run,
        leaseStatus: () => Promise.resolve(undefined),
      },
      orchestrator: { status: () => undefined },
      log: logger,
    } as unknown as TaskRunKanbanViewDeps);
    view.show(RUN_ID);
    const panel = create.mock.results[0]?.value as vscode.WebviewPanel;
    const { document, deliver } = load(panel.webview.html);

    deliver({ type: 'board', board });

    const option = document.querySelector('select[aria-label="表示するrun"] option');
    expect(option?.textContent).toContain('#1457 1a2b3c4d');
    const labels = [...document.querySelectorAll('span.status')].map((e) => e.textContent);
    expect(labels).toContain(`ID ${RUN_ID}`);
  });

  it('Mission Control: 選んだrunの詳細に完全なIDを出す', async () => {
    const { window, document, deliver } = load(
      '<!DOCTYPE html><html><body><div id="root"></div></body></html>',
    );
    window.eval(missionControlScript);
    const board = buildTaskRunKanban([run], RUN_ID, [ROOT]);
    const details = new Map([[RUN_ID, board.run!]]);
    const runs = buildMcRuns(board.runs, details, [ROOT], 8, new Set());

    // 購読はマウント後に始まるため、画面に出るまで送り直す
    await vi.waitFor(() => {
      deliver({
        type: 'snapshot',
        snapshot: {
          now: 0,
          windowId: 'w1',
          repos: [],
          sessions: [],
          stallMs: 300_000,
          pending: [],
          runs,
        },
      });
      expect(document.querySelector('button[title="Runs（t）"]')).not.toBeNull();
    });
    document.querySelector<HTMLElement>('button[title="Runs（t）"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('.run-row')).not.toBeNull());
    document.querySelector<HTMLElement>('.run-row')!.click();

    await vi.waitFor(() => {
      const detail = document.querySelector('section[aria-label="runの詳細"]');
      expect(detail?.querySelector('h2')?.textContent).toContain('#1457 1a2b3c4d');
      expect(detail?.textContent).toContain(`ID ${RUN_ID}`);
    });
  });
});
