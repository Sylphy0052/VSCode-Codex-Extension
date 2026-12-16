import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/log';
import { MissionControlArtifacts } from '../../src/view/missionControlArtifacts';
import { MissionControlViewManager } from '../../src/view/missionControlView';
import type { McSnapshot } from '../../src/webview/missionControl/protocol';
import { __mock, commands, Uri, type FakeWebviewPanel } from '../mocks/vscode';

const log: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};
const windowId = '11111111-1111-4111-8111-111111111111';
const snapshot: McSnapshot = {
  now: 0,
  windowId,
  repos: [],
  sessions: [],
  stallMs: 300_000,
  pending: [],
};

let root: string;
beforeEach(async () => {
  __mock.reset();
  root = await mkdtemp(join(tmpdir(), 'mc-artifacts-view-'));
  await writeFile(join(root, 'a.md'), '# a');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function setup(selected: { revision: number; windowId: string } | undefined) {
  const control = vi.fn();
  const host = { gitScreen: { controller: { cancel: vi.fn() }, resolve: () => ({ cwd: root }) } };
  const view = new MissionControlViewManager(
    () => snapshot,
    control,
    Uri.file('/ext') as never,
    log,
    undefined,
    host as never,
  );
  view.show();
  const panel = __mock.lastCreatedPanel() as FakeWebviewPanel;
  panel.webview.simulateMessage({ type: 'ready' });
  const watch = {};
  vi.spyOn(view.conversations, 'gitSelection').mockImplementation((key) =>
    selected && key === 'k'
      ? {
          watch,
          output: '',
          revision: selected.revision,
          target: { windowId: selected.windowId } as never,
        }
      : undefined,
  );
  return { panel, control };
}

const replies = (panel: FakeWebviewPanel) =>
  panel.webview.sent.filter((m) => (m as { type: string }).type === 'reply');

describe('artifacts要求（Issue #2421）', () => {
  it('検証を通れば一覧を返し、会話への実行要求は呼ばない', async () => {
    const { panel, control } = setup({ revision: 3, windowId });
    const spy = vi.spyOn(commands, 'executeCommand');
    panel.webview.simulateMessage({
      type: 'artifacts',
      seq: 1,
      conversationKey: 'k',
      expectedRevision: 3,
      request: { op: 'list' },
    });
    await vi.waitFor(() => expect(replies(panel)).toHaveLength(1));
    expect(replies(panel)[0]).toMatchObject({ seq: 1, ok: true, artifact: { kind: 'list' } });
    expect(control).not.toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([
    ['版が違う', { revision: 4, windowId }, 'k', 3],
    ['別のウィンドウ', { revision: 3, windowId: 'other' }, 'k', 3],
    ['別の会話', { revision: 3, windowId }, 'zzz', 3],
  ])('%sなら拒否する', async (_name, selected, key, revision) => {
    const { panel, control } = setup(selected);
    panel.webview.simulateMessage({
      type: 'artifacts',
      seq: 2,
      conversationKey: key,
      expectedRevision: revision,
      request: { op: 'list' },
    });
    await vi.waitFor(() => expect(replies(panel)).toHaveLength(1));
    expect(replies(panel)[0]).toMatchObject({ seq: 2, ok: false });
    expect(control).not.toHaveBeenCalled();
  });

  it('画面の再読込（ready）で開いた成果物の購読を解除する', () => {
    const spy = vi.spyOn(MissionControlArtifacts.prototype, 'disposeAll');
    const { panel } = setup({ revision: 3, windowId });
    spy.mockClear();
    panel.webview.simulateMessage({ type: 'ready' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('seqが数値でない要求は無視する', async () => {
    const { panel } = setup({ revision: 3, windowId });
    panel.webview.simulateMessage({
      type: 'artifacts',
      seq: 'x',
      conversationKey: 'k',
      request: {},
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(replies(panel)).toHaveLength(0);
  });
});
