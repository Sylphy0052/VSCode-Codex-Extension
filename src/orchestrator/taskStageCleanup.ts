import { cleanupMergedBranch, type CleanupMergedBranchDeps } from './mergeLanes';
import { mergeRetention, RETENTION_APPROVAL_REQUIRED } from './taskMergeRetention';
import type { OrchestratedTask } from './taskRunState';

/**
 * オーケストレータモード（Issue #1505）のタスク後片付け。
 *
 * `cleanupAfterMerge`はmergeCleanupの工程が終わったあとの後片付け。工程セッションはmergeと
 * リモートブランチの削除までを行い、worktree・ローカルのブランチ・メインのworking treeは
 * Controllerが片付ける（セッションが自分の作業ディレクトリを消さないように）。
 */

export type StageCleanupDeps = CleanupMergedBranchDeps;

export type StageCleanupResult =
  | { ok: true; warnings: readonly string[] }
  | { ok: false; message: string; warnings: readonly string[] };

export async function cleanupAfterMerge(
  deps: StageCleanupDeps,
  request: { repoRoot: string; runId: string; task: OrchestratedTask },
): Promise<StageCleanupResult> {
  const { repoRoot, runId, task } = request;
  const retention = mergeRetention(runId, task);
  if (retention === 'awaitingApproval') {
    return { ok: false, message: RETENTION_APPROVAL_REQUIRED, warnings: [] };
  }
  const warnings: string[] = [];
  if (retention === 'default') {
    const cleaned = await cleanupMergedBranch(deps, {
      repoRoot,
      runId,
      worktreeTaskId: task.taskId,
      branch: task.branch,
      worktreePath: task.worktreePath,
      // 工程セッションが消し損ねていても、mergeを確かめた後なので消してよい
      deleteRemoteBranch: true,
    });
    if (!cleaned.ok) {
      return cleaned;
    }
    warnings.push(...cleaned.warnings);
  }
  // `--prune`は付けない（resolveRoadmapBaseCommitと同じ理由）
  const fetched = await deps.git.run(['fetch', 'origin'], repoRoot);
  if (fetched.code !== 0) {
    warnings.push(`git fetch originに失敗しました: ${fetched.stderr.trim()}`);
  } else {
    const pulled = await deps.git.run(['pull', '--ff-only'], repoRoot);
    if (pulled.code !== 0) {
      warnings.push(
        `メインのworking treeをgit pull --ff-onlyで進められませんでした: ${pulled.stderr.trim()}`,
      );
    }
  }
  return { ok: true, warnings };
}
