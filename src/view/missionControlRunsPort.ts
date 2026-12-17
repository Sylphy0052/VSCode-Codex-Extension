import * as fs from 'node:fs';
import { buildRequirementCoverage } from './missionControlRequirements';
import * as vscode from 'vscode';
import { readWorkflowsConfig } from '../config';
import type { Logger } from '../log';
import type { CliCommandRunner } from '../orchestrator/forge';
import { createCliIssueListPort } from '../orchestrator/roadmap';
import { extractRoadmapChildren } from '../orchestrator/roadmapImport';
import type { TaskRunController } from '../orchestrator/taskRunController';
import type { TaskRunOrchestrator } from '../orchestrator/taskRunOrchestrator';
import { locateFailure } from '../orchestrator/failureLocator';
import {
  getTask,
  MAX_TASK_RUN_PARALLEL,
  TASK_RUN_TITLE_MAX_LENGTH,
  type TaskRun,
  type TaskRunEngine,
  type TaskStage,
} from '../orchestrator/taskRunState';
import { STAGE_LABELS } from '../orchestrator/taskStagePrompts';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import { createForgeReader } from './missionControlForge';
import type { GitCommandRunner } from '../orchestrator/worktree';
import type {
  McIssueItem,
  McIssueListing,
  McIssueStartRequest,
  McRoadmapOrder,
  McRequirementCoverage,
  McRunOp,
  McRunTaskOp,
} from '../webview/missionControl/protocol';
import { buildMcRuns, type McRunsPort } from './missionControlRuns';
import type { TaskRunKanbanRun } from './taskRunKanbanModel';
import { currentWorkspaceFolders, type TaskRunKanbanViewManager } from './taskRunKanbanView';
import { startRoadmapRunFromChat, type RoadmapRunStartDeps } from './taskRunRoadmapStart';

const ISSUE_TITLE_MAX_LENGTH = 200;
const MESSAGE_MAX_LENGTH = 300;

/** 開けなかった理由に、保存済みの失敗理由を添える（Issue #2413）。外部由来の文は1行にして切り詰める。 */
function withSavedReason(reason: string, saved: string | undefined): string {
  const head = sanitizeInlineText(reason, MESSAGE_MAX_LENGTH);
  return saved === undefined
    ? head
    : `${head}。保存済みの失敗理由: ${sanitizeInlineText(saved, MESSAGE_MAX_LENGTH)}`;
}

export interface McRunsPortDeps {
  controller: TaskRunController;
  view: TaskRunKanbanViewManager;
  orchestrator: Pick<TaskRunOrchestrator, 'open'>;
  git: GitCommandRunner;
  cli: CliCommandRunner;
  log: Logger;
  /** runの切替（`agent.taskRun.switch`で選んだときと同じ）。 */
  switchToRun(runId: string): void;
  /** `start_roadmap_orchestrator`と同じ起動に渡す口。 */
  roadmapStartDeps(engine: TaskRunEngine): RoadmapRunStartDeps;
  /** 新しいrunの並列上限（`agent.taskRun.maxParallelPerFolder`）。 */
  defaultMaxParallel(): number;
  /**
   * 工程の会話を開く（Issue #2413）。開いていれば前面へ出し、閉じていれば履歴から開く。指示は
   * 送らない。開けなければ理由の文。渡さなければ失敗した会話を開く操作を出さない。
   */
  openFailedConversation?(target: FailedConversationTarget): Promise<string | undefined>;
}

/** 失敗した実行回の会話（Issue #2413）。 */
export interface FailedConversationTarget {
  provider: TaskRunEngine;
  sessionId: string;
  title: string;
  /** 工程の作業場所（worktree）。無ければrunのワークスペース。 */
  cwd: string;
}

/** パスが今もあるか。拡張ホストを止めないよう非同期で確かめる。 */
async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Mission ControlのRunsタブ（Issue #2150）からの操作を、Kanban・コマンドと同じ関数へ渡す。
 * 引数の形は`missionControlView.ts`が`missionControlRuns.ts`の関数で確かめてから呼ぶ。
 */
export function createMcRunsPort(deps: McRunsPortDeps): McRunsPort {
  const { controller, view, log } = deps;
  // 会話だけの更新で全runの履歴を走査し直さない。Controllerの状態は遷移ごとに置き換わる。
  const requirements = new WeakMap<TaskRun, McRequirementCoverage>();
  // ブラウザーからの連打で`gh` / `glab`を起動し続けないよう、同じ要求の結果を少しの間使い回す
  const forge = createForgeReader(deps);
  const failure = (result: { ok: boolean; message: string }): string | undefined =>
    result.ok ? undefined : result.message;

  const runOp = async (op: McRunOp, runId: string): Promise<string | undefined> => {
    if (controller.find(runId) === undefined) {
      return 'runが見つかりません';
    }
    switch (op) {
      case 'switch':
        deps.switchToRun(runId);
        return undefined;
      case 'pause':
        return failure(await controller.setHalted(runId, true));
      case 'unpause':
        return failure(await controller.setHalted(runId, false));
      case 'suspend':
        return view.suspendRun(runId);
      case 'resume':
        return view.resumeRun(runId);
      case 'finish':
        return view.finishRun(runId);
      default:
        return '操作が正しくありません';
    }
  };

  const taskOp = async (
    op: McRunTaskOp,
    runId: string,
    taskId: string,
  ): Promise<string | undefined> => {
    if (controller.find(runId) === undefined) {
      return 'runが見つかりません';
    }
    return op === 'stop' ? view.stopTaskStage(runId, taskId) : view.retryTaskStage(runId, taskId);
  };

  const openFailedConversation = deps.openFailedConversation;
  const openFailure =
    openFailedConversation === undefined
      ? undefined
      : async (
          runId: string,
          taskId: string,
          stage: TaskStage,
          attempt: number,
        ): Promise<string | undefined> => {
          const run = controller.find(runId);
          if (run === undefined) {
            return 'runが見つかりません';
          }
          const located = locateFailure(run, taskId, stage, attempt);
          if (!located.ok) {
            return withSavedReason(located.reason, located.errorRef?.reason);
          }
          const task = getTask(run, taskId);
          const label = `${taskId} ${STAGE_LABELS[stage]} ${String(attempt)}回目`;
          // worktreeが消えていたらrunのワークスペースで開く
          const worktree = task?.worktreePath;
          const cwd =
            worktree !== undefined && (await pathExists(worktree)) ? worktree : run.workspaceRoot;
          const error = await openFailedConversation({
            provider: located.provider,
            sessionId: located.sessionRef,
            title: label,
            cwd,
          }).catch((e: unknown) => {
            log.warn(
              `Mission Control: ${runId}の${label}の会話を開けませんでした: ${e instanceof Error ? e.message : String(e)}`,
            );
            return '会話を開けませんでした';
          });
          if (error === undefined) {
            log.info(
              `Mission Control: ${runId}の${label}の失敗した会話を開きました（${located.provider} ${located.sessionRef}）`,
            );
            return undefined;
          }
          // 開けなかったら保存済みの失敗理由だけを示し、別の実行回（最新など）へは移らない
          return withSavedReason(error, located.errorRef.reason);
        };

  const listIssues = async (folder: string): Promise<McIssueListing | string> => {
    const { roadmapIssueLabel } = readWorkflowsConfig();
    const raw = await createCliIssueListPort(deps.git, deps.cli).listIssues(folder);
    if (raw === undefined) {
      return 'Issueの一覧を取得できませんでした（originがGitHub/GitLabか、gh・glabの認証を確認してください）';
    }
    const wanted = roadmapIssueLabel.toLowerCase();
    const issues = raw.map((issue): McIssueItem & { body: string | undefined } => ({
      number: issue.number,
      title: sanitizeInlineText(issue.title, ISSUE_TITLE_MAX_LENGTH),
      roadmap: (issue.labels ?? []).some((label) => label.toLowerCase() === wanted),
      body: issue.body,
    }));
    const roadmaps = issues
      .filter((issue) => issue.roadmap)
      .map((issue): McRoadmapOrder => ({
        number: issue.number,
        title: issue.title,
        children:
          issue.body === undefined
            ? []
            : extractRoadmapChildren(issue.body).children.map((child) => ({
                number: child.issueNumber,
                title: sanitizeInlineText(child.title, ISSUE_TITLE_MAX_LENGTH),
                checked: child.checked,
              })),
      }));
    return {
      folder,
      roadmaps,
      issues: issues.map(({ number, title, roadmap }) => ({ number, title, roadmap })),
    };
  };

  // `start_roadmap_orchestrator`（`agent.taskRun.startRoadmapFromChat`）と同じ関数で起動する
  const startRoadmap = async (
    request: McIssueStartRequest,
    issueNumber: number,
    maxParallel: number,
  ): Promise<{ ok: boolean; message: string }> => {
    const roadmap = `roadmap #${String(issueNumber)}`;
    const result = await startRoadmapRunFromChat(deps.roadmapStartDeps(request.engine), {
      folder: request.folder,
      engine: request.engine,
      issueNumber,
      maxParallel,
    });
    if (!result.accepted) {
      return {
        ok: false,
        message: `${roadmap}: ${sanitizeInlineText(result.reason, MESSAGE_MAX_LENGTH)}`,
      };
    }
    return {
      ok: true,
      message:
        result.reused === true
          ? `${roadmap}の既存のrunを開きました`
          : `${roadmap}でrunを始めました（計画の承認待ち）`,
    };
  };

  // `agent.taskRun.start`の自由な指示から始めるrunと同じ関数（`startRun`→Kanban→Orchestrator）で
  // 起動し、選んだIssue番号を最初の指示文として渡す
  const startFreeRun = async (
    request: McIssueStartRequest,
    maxParallel: number,
  ): Promise<{ ok: boolean; message: string }> => {
    const list = request.issueNumbers.map((n) => `#${String(n)}`).join(', ');
    const outcome = await controller.startRun({
      workspaceRoot: request.folder,
      engine: request.engine,
      maxParallel,
      title: sanitizeInlineText(`Issue ${list}`, TASK_RUN_TITLE_MAX_LENGTH),
      // 同じフォルダで動いているrunがあっても、選んだIssueのrunを別に始める
      parallel: true,
    });
    if (!outcome.ok) {
      log.warn(`[task run] Mission Controlからの起動に失敗: ${outcome.message}`);
      return { ok: false, message: outcome.message };
    }
    view.show(outcome.runId);
    const opened = await deps.orchestrator.open(
      outcome.runId,
      false,
      `Issue ${list}を実装してください（Mission ControlでIssueを選んで始めたrun）。` +
        '各Issueをget_issueで読み、既存のIssueのタスク（existingIssueNumber）にした計画をpropose_planで提案してください。',
    );
    if (!opened) {
      return {
        ok: false,
        message: `Issue ${list}でrunは始めましたが、Orchestratorを開けませんでした。Kanbanから開き直してください`,
      };
    }
    return { ok: true, message: `Issue ${list}でrunを始めました` };
  };

  const startFromIssues = async (
    request: McIssueStartRequest,
  ): Promise<{ ok: boolean; message: string }> => {
    const maxParallel = Math.min(deps.defaultMaxParallel(), MAX_TASK_RUN_PARALLEL);
    const results: { ok: boolean; message: string }[] = [];
    // roadmapは1本ずつ起動する（前の起動が終わってから次へ進む）
    for (const issueNumber of request.roadmapIssueNumbers) {
      results.push(await startRoadmap(request, issueNumber, maxParallel));
    }
    if (request.issueNumbers.length > 0) {
      results.push(await startFreeRun(request, maxParallel));
    }
    return {
      ok: results.every((r) => r.ok),
      message: results.map((r) => r.message).join(' / '),
    };
  };

  return {
    snapshot: (currentFolders) => {
      const { runs } = controller.board(undefined, currentFolders);
      const details = new Map<string, TaskRunKanbanRun>();
      for (const summary of runs) {
        if (summary.finished) {
          continue;
        }
        const run = controller.board(summary.runId, currentFolders).run;
        if (run?.runId === summary.runId) {
          details.set(summary.runId, run);
        }
      }
      const held = runs.map((r) => r.runId).filter((id) => controller.isReloadHoldUnsaved(id));
      const snapshot = buildMcRuns(
        runs,
        details,
        currentWorkspaceFolders(),
        MAX_TASK_RUN_PARALLEL,
        new Set(held),
      );
      for (const row of snapshot.runs) {
        const run = controller.find(row.runId);
        if (run && run.runId === row.runId && run.taskOrder.length) {
          row.requirements = requirements.get(run) ?? buildRequirementCoverage(run);
          requirements.set(run, row.requirements);
        }
      }
      return snapshot;
    },
    onDidChange: (listener) => controller.onTransition(() => listener()),
    runOp,
    taskOp,
    ...(openFailure === undefined ? {} : { openFailure }),
    setMaxParallel: async (runId, maxParallel) =>
      failure(await controller.setMaxParallel(runId, maxParallel)),
    start: async () => {
      await vscode.commands.executeCommand('agent.taskRun.start');
      return undefined;
    },
    listIssues,
    listForge: (folder) => forge.listForge(folder),
    issueBody: (folder, issue) => forge.readIssueBody(folder, issue),
    startFromIssues,
  };
}
