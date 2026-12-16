import { describe, expect, it, vi } from 'vitest';
import { haltStage, type TaskRun } from '../../src/orchestrator/taskRunState';
import {
  createMcRunsPort,
  type FailedConversationTarget,
  type McRunsPortDeps,
} from '../../src/view/missionControlRunsPort';
import { FIXTURE_NOW, makeRun, runningTask } from '../helpers/taskRunFixture';

function portOf(
  run: TaskRun | undefined,
  openFailedConversation: (target: FailedConversationTarget) => Promise<string | undefined>,
) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() };
  const deps = {
    controller: { find: () => run },
    log,
    openFailedConversation,
  } as unknown as McRunsPortDeps;
  return { port: createMcRunsPort(deps), log };
}

function failedRun(overrides = {}): TaskRun {
  const base = makeRun([runningTask('T1', 'implement', 's1', overrides)]);
  return haltStage(base, 'T1', 'failed', '保存済みの理由', FIXTURE_NOW, { callId: 'item-1' });
}

describe('createMcRunsPort の openFailure（Issue #2413）', () => {
  it('開く処理がrejectしたら、保存済みの失敗理由を添えた失敗を返し、詳細はログだけに出す', async () => {
    const { port, log } = portOf(failedRun(), () => Promise.reject(new Error('/内部/パス')));
    const result = await port.openFailure?.('run-1', 'T1', 'implement', 1);
    expect(result).toBe('会話を開けませんでした。保存済みの失敗理由: 保存済みの理由');
    expect(result).not.toContain('/内部/パス');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('/内部/パス'));
  });

  it('runが無ければ理由を返し、開かない', async () => {
    const open = vi.fn(() => Promise.resolve(undefined));
    const { port } = portOf(undefined, open);
    expect(await port.openFailure?.('run-1', 'T1', 'implement', 1)).toBe('runが見つかりません');
    expect(open).not.toHaveBeenCalled();
  });

  it('失敗した実行回が無ければ理由を返し、開かない', async () => {
    const open = vi.fn(() => Promise.resolve(undefined));
    const { port } = portOf(makeRun([runningTask('T1', 'implement', 's1')]), open);
    expect(await port.openFailure?.('run-1', 'T1', 'implement', 1)).toBe(
      '指定した実行回は失敗していません',
    );
    expect(open).not.toHaveBeenCalled();
  });

  it('worktreeが無ければrunのワークスペースをcwdにして開く', async () => {
    const open = vi.fn((_target: FailedConversationTarget) => Promise.resolve(undefined));
    const run = failedRun({ worktreePath: '/存在しない/worktree' });
    const { port } = portOf(run, open);
    expect(await port.openFailure?.('run-1', 'T1', 'implement', 1)).toBeUndefined();
    expect(open.mock.calls[0]?.[0]).toMatchObject({ sessionId: 's1', cwd: run.workspaceRoot });
  });

  it('worktreeが残っていればworktreeをcwdにして開く', async () => {
    const open = vi.fn((_target: FailedConversationTarget) => Promise.resolve(undefined));
    const run = failedRun({ worktreePath: __dirname });
    const { port } = portOf(run, open);
    expect(await port.openFailure?.('run-1', 'T1', 'implement', 1)).toBeUndefined();
    expect(open.mock.calls[0]?.[0]).toMatchObject({ sessionId: 's1', cwd: __dirname });
  });
});
