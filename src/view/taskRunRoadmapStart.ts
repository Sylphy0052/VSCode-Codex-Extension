import * as vscode from 'vscode';
import { readWorkflowsConfig } from '../config';
import type { Logger } from '../log';
import { nodeForgeFileSystem, type CliCommandRunner } from '../orchestrator/forge';
import { createCliIssueListPort } from '../orchestrator/roadmap';
import { importRoadmap, type RoadmapChild } from '../orchestrator/roadmapImport';
import { hashRoadmapPlanSectionContent } from '../orchestrator/roadmapPlanHash';
import { detectRoadmapForgeHost } from '../orchestrator/roadmapRunForge';
import type { ControllerResult, TaskRunController } from '../orchestrator/taskRunController';
import { extractRoadmapGoal } from '../orchestrator/taskRunGoal';
import { taskIssueNumber } from '../orchestrator/taskRunRoadmap';
import { listOutOfScopeBlockers } from '../orchestrator/taskRunScheduler';
import {
  fitTaskRunTitleInput,
  isTaskDone,
  listTasks,
  listTasksInScope,
  setTaskRunScope,
  TASK_RUN_TITLE_MAX_LENGTH,
  type TaskRun,
  type TaskRunEngine,
  type TaskRunGoal,
} from '../orchestrator/taskRunState';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import { redactCredentials } from '../secondOpinion/redact';
import type { GitCommandRunner } from '../orchestrator/worktree';

/**
 * ロードマップIssueからオーケストレータモードのrunを始める（Issue #1623）。コマンドパレットの
 * 「オーケストレータモードを開始」とワークフローViewのロードマップ欄から呼ぶ。
 */

const ISSUE_TITLE_MAX_LENGTH = 200;
const PLAN_ERRORS_SHOWN = 3;
const PLAN_ERROR_MAX_LENGTH = 200;
const ENTER_NUMBER = 'enter-number';

export interface RunSettings {
  engine: TaskRunEngine;
  maxParallel: number;
  title: string;
}

export interface RoadmapRunStartDeps {
  controller: TaskRunController;
  git: GitCommandRunner;
  cli: CliCommandRunner;
  log: Logger;
  /** CLI・並列上限・名前を尋ねる。取り消されたら`undefined`。 */
  askSettings(defaultTitle: string): Promise<RunSettings | undefined>;
  /** 中断中のrunを再開してKanbanとOrchestratorへ出す。 */
  resumeRun(runId: string): Promise<ControllerResult>;
  showRun(runId: string): void;
  /** Claudeのプロファイルが登録済みか（Issue #2427）。無ければprofile指定は受けない。 */
  claudeProfileExists?(id: string): Promise<boolean>;
}

interface PickedRoadmap {
  issueNumber: number;
  /** 外部由来。表示前に`sanitizeInlineText`を通す。 */
  title: string | undefined;
}

export async function startRoadmapRunCommand(
  deps: RoadmapRunStartDeps,
  folder: string,
  issueNumber: number | undefined,
): Promise<void> {
  const host = await detectRoadmapForgeHost({ git: deps.git, cli: deps.cli }, folder);
  if (host === undefined) {
    showError('originがGitHub/GitLabのリポジトリではないため、ロードマップIssueを読めません');
    return;
  }
  const roadmap = await pickRoadmapIssue(deps, folder, issueNumber);
  if (roadmap === undefined) {
    return;
  }
  const existing = deps.controller.findRoadmapRun(folder, roadmap.issueNumber);
  if (existing !== undefined) {
    await openExistingRun(deps, existing.runId, existing.suspendedAt !== undefined);
    return;
  }
  const imported = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `ロードマップIssue #${String(roadmap.issueNumber)}を読んでいます…`,
    },
    () =>
      importRoadmap(
        { cli: deps.cli, fs: nodeForgeFileSystem },
        { host, cwd: folder, roadmapIssueNumber: roadmap.issueNumber },
      ),
  );
  if (imported.kind === 'failed') {
    showError(imported.message);
    return;
  }
  if (imported.plan.kind === 'invalid') {
    showError(
      `ロードマップの計画区画を直してから起動してください（${formatPlanErrors(imported.plan.errors)}）`,
    );
    return;
  }
  const roadmapTitle = roadmapRunTitle(roadmap);
  // 伏せ字で伸びた題や上限を超える題でも、初期値のまま確定できる長さにして渡す
  const settings = await deps.askSettings(fitTaskRunTitleInput(roadmapTitle));
  if (settings === undefined) {
    return;
  }
  const outcome = await deps.controller.startRoadmapRun({
    workspaceRoot: folder,
    ...settings,
    roadmapIssueNumber: roadmap.issueNumber,
    roadmapTitle,
    children: imported.children,
    planNodes: imported.plan.kind === 'valid' ? imported.plan.nodes : undefined,
    planSectionHash:
      imported.plan.kind === 'valid'
        ? hashRoadmapPlanSectionContent(imported.plan.content)
        : undefined,
    // 目的はロードマップ本文の「目的」「完了条件」の節から取る。節が無ければ置かない（Issue #2193）
    goal: extractRoadmapGoal(imported.body, roadmapTitle),
  });
  if (!outcome.ok) {
    deps.log.warn(`[task run] ${outcome.message}`);
    showError(outcome.message);
    return;
  }
  if (outcome.reused) {
    void vscode.window.showInformationMessage(
      'このロードマップIssueのrunがあるため、それを開きます（選んだCLI・並列上限・名前は使いません）',
    );
  }
  deps.showRun(outcome.runId);
}

/** `start_roadmap_orchestrator`が呼び出し元チャットから渡す値（Issue #2070）。 */
export interface RoadmapRunFromChatInput {
  /** 呼び出し元チャットのワークスペースフォルダ。 */
  folder: string;
  /** 呼び出し元チャットのengine。 */
  engine: TaskRunEngine;
  /** 省略時はroadmapラベルのopenなIssueが1本のときだけそれを使う。 */
  issueNumber: number | undefined;
  /**
   * このrunで着手する子Issue（Issue #2221）。`parseIssueNumbersInput`で確かめた値。省略すると
   * 新しいrunは全子Issue、既存のrunは前回の範囲のまま。
   */
  issueNumbers?: readonly number[] | undefined;
  /**
   * runの会話を開くClaudeのプロファイルID（Issue #2427）。呼び出し側がID形式を確かめた値。
   * 省略すると既定のアカウント。既存runを読み直すときに食い違えば断る。
   */
  profileId?: string | undefined;
  /** 並列上限。`agent.taskRun.maxParallelPerFolder`を呼び出し側が丸めて渡す。 */
  maxParallel: number;
  /**
   * runの目的（Issue #2193）。`parseGoalInput`で均した値。省略時はロードマップ本文の節から取る。
   * 既存のrunを読み直すときは、そのrunの目的を`goalReason`の理由で直す。
   */
  goal?: TaskRunGoal | undefined;
  /** 既存runの目的を直すときの理由（起動の理由）。均した値。 */
  goalReason?: string | undefined;
}

export interface RoadmapRunFromChatResult {
  accepted: boolean;
  reason: string;
  runId?: string | undefined;
  reused?: boolean | undefined;
  /** 渡されたgoalをrunに記録したら`true`（Issue #2193）。渡されていなければ省く。 */
  goalApplied?: boolean | undefined;
}

const CANDIDATES_SHOWN = 5;

/** 専有権が無くて着手条件の確認を後回しにしたときに、応答の先頭へ足す文（Issue #2231）。 */
export const START_CONDITIONS_DEFERRED_NOTE =
  '別のウィンドウが専有権を持つため、着手条件はまだ確かめていません（このウィンドウが専有権を取って工程を始める前に確かめます）。';

/**
 * チャットのモデルからロードマップのrunを起動する（Issue #2070）。QuickPickやInputBoxは出さない。
 * 同じIssueのrunが既にあれば新しく作らず、中断中なら再開してからロードマップを読み直させる。
 * 初回計画をKanbanで承認する。新しく作るときは、計画区画が
 * 検証に落ちると起動しない（Issue #2221）。
 */
export async function startRoadmapRunFromChat(
  deps: RoadmapRunStartDeps,
  input: RoadmapRunFromChatInput,
): Promise<RoadmapRunFromChatResult> {
  const { folder } = input;
  // 削除済みのプロファイルでCLIを起動すると、CLIが空の設定ディレクトリを作り直す。先に確かめる
  if (input.profileId !== undefined) {
    if (
      deps.claudeProfileExists === undefined ||
      !(await deps.claudeProfileExists(input.profileId))
    ) {
      return { accepted: false, reason: '指定のプロファイルは登録されていません' };
    }
  }
  const host = await detectRoadmapForgeHost({ git: deps.git, cli: deps.cli }, folder);
  if (host === undefined) {
    return {
      accepted: false,
      reason: 'originがGitHub/GitLabのリポジトリではないため、ロードマップIssueを読めません',
    };
  }
  const picked = await resolveRoadmapIssueForChat(deps, folder, input.issueNumber);
  if (!('issueNumber' in picked)) {
    return { accepted: false, reason: picked.reason };
  }
  const existing = deps.controller.findRoadmapRun(folder, picked.issueNumber);
  if (existing !== undefined) {
    if (existing.profileId !== input.profileId) {
      // 保存済みのrunの値はIDの形式を確かめていないので、文言へ入れる前に無害化する
      const [runLabel, retry] =
        existing.profileId === undefined
          ? ['既定のアカウント', 'profileを省いて']
          : [`プロファイル（ID: ${sanitizeInlineText(existing.profileId, 64)}）`, '同じprofileで'];
      return {
        accepted: false,
        runId: existing.runId,
        reason:
          `既存のrunは${runLabel}で動いています。runのアカウントは変えられません。` +
          `${retry}呼び直してください（続きを別のアカウントでやるなら新しいrunで計画してください）`,
      };
    }
    const selection = existing.roadmap?.selection;
    if (
      selection !== undefined &&
      input.issueNumbers !== undefined &&
      !matchesIssueLimit(selection.limit, input.issueNumbers)
    ) {
      return {
        accepted: false,
        runId: existing.runId,
        reason: '既存runの起動時の上限は変更できません。続きは新しいrunで計画してください',
      };
    }
    let startConditionsDeferred = false;
    // 再開した途端に範囲外の工程が始まらないよう、範囲は再開より先に置き換える（Issue #2221）
    if (input.issueNumbers !== undefined && selection === undefined) {
      const imported = await importRoadmap(
        { cli: deps.cli, fs: nodeForgeFileSystem },
        { host, cwd: folder, roadmapIssueNumber: picked.issueNumber },
      );
      if (imported.kind === 'failed') {
        return {
          accepted: false,
          runId: existing.runId,
          reason: sanitizeInlineText(imported.message, PLAN_ERROR_MAX_LENGTH),
        };
      }
      const problem =
        findScopeProblem(input.issueNumbers, imported.children) ??
        findRunScopeProblem(deps.controller.find(existing.runId), input.issueNumbers) ??
        (await replaceRunScope(deps, existing.runId, input.issueNumbers));
      if (problem !== undefined) {
        return { accepted: false, runId: existing.runId, reason: problem };
      }
    } else if (existing.suspendedAt === undefined) {
      // 範囲を省いて使い直すときも、範囲内の未確認のタスクの着手条件を確かめる（Issue #2226）。
      // 中断中のrunは再開（`resumeRun`）が同じ確認をする。専有権が無ければ確認を後回しにして
      // 読み直しと表示まで通す（Issue #2231）
      const checked = await deps.controller.checkStartConditionsInScope(existing.runId);
      startConditionsDeferred = checked.ok && checked.deferred === true;
      if (!checked.ok) {
        deps.log.warn(`[task run] ${checked.message}`);
        return {
          accepted: false,
          runId: existing.runId,
          reason: `着手条件を確かめられませんでした: ${sanitizeInlineText(checked.message, PLAN_ERROR_MAX_LENGTH)}`,
        };
      }
    }
    const reloaded = await reloadExistingRun(
      deps,
      existing.runId,
      existing.suspendedAt !== undefined,
    );
    const applied =
      input.goal === undefined
        ? reloaded
        : await applyGoalToExistingRun(deps, existing.runId, input, reloaded);
    const result =
      startConditionsDeferred && applied.accepted
        ? { ...applied, reason: `${START_CONDITIONS_DEFERRED_NOTE}${applied.reason}` }
        : applied;
    return input.issueNumbers === undefined && existing.roadmap?.scope === undefined
      ? result
      : withScopeNote(deps, existing.runId, result);
  }
  const imported = await importRoadmap(
    { cli: deps.cli, fs: nodeForgeFileSystem },
    { host, cwd: folder, roadmapIssueNumber: picked.issueNumber },
  );
  if (imported.kind === 'failed') {
    return { accepted: false, reason: sanitizeInlineText(imported.message, PLAN_ERROR_MAX_LENGTH) };
  }
  const scopeProblem =
    input.issueNumbers === undefined
      ? undefined
      : findScopeProblem(input.issueNumbers, imported.children);
  if (scopeProblem !== undefined) {
    return { accepted: false, reason: scopeProblem };
  }
  // 区画が壊れた状態で始めると全子Issueが依存なしになるため、起動を止める（Issue #2221）
  if (imported.plan.kind === 'invalid') {
    return {
      accepted: false,
      reason:
        'ロードマップの計画区画が検証に落ちたため起動しません。区画を直してから呼び直してください' +
        `（${formatPlanErrors(imported.plan.errors)}）`,
    };
  }
  const roadmapTitle = roadmapRunTitle(picked);
  const outcome = await deps.controller.startRoadmapRun({
    workspaceRoot: folder,
    engine: input.engine,
    maxParallel: input.maxParallel,
    title: sanitizeInlineText(roadmapTitle, TASK_RUN_TITLE_MAX_LENGTH),
    roadmapIssueNumber: picked.issueNumber,
    roadmapTitle,
    children: imported.children,
    planNodes: imported.plan.kind === 'valid' ? imported.plan.nodes : undefined,
    planSectionHash:
      imported.plan.kind === 'valid'
        ? hashRoadmapPlanSectionContent(imported.plan.content)
        : undefined,
    // 引数のgoalを優先し、無ければロードマップ本文の節から取る。どちらも無ければ置かない（Issue #2193）
    goal: input.goal ?? extractRoadmapGoal(imported.body, roadmapTitle),
    scope: input.issueNumbers,
    ...(input.profileId === undefined ? {} : { profileId: input.profileId }),
  });
  if (!outcome.ok) {
    deps.log.warn(`[task run] ${outcome.message}`);
    return { accepted: false, reason: sanitizeInlineText(outcome.message, PLAN_ERROR_MAX_LENGTH) };
  }
  deps.showRun(outcome.runId);
  // 待ち行列で先にできていたrunが別のプロファイルなら、会話を別のアカウントで開かせない
  if (
    outcome.reused &&
    input.profileId !== undefined &&
    deps.controller.find(outcome.runId)?.profileId !== input.profileId
  ) {
    return {
      accepted: false,
      runId: outcome.runId,
      reason: '同じIssueのrunが別のプロファイルで先に始まっています。profileは変えられません',
    };
  }
  // 起動の待ち行列で同じIssueのrunが先にできていたら、渡された範囲と目的はそのrunへ適用する
  if (
    outcome.reused &&
    input.issueNumbers !== undefined &&
    !matchesIssueLimit(
      deps.controller.find(outcome.runId)?.roadmap?.selection?.limit,
      input.issueNumbers,
    )
  ) {
    const problem = await replaceRunScope(deps, outcome.runId, input.issueNumbers);
    if (problem !== undefined) {
      return { accepted: false, runId: outcome.runId, reason: problem };
    }
  }
  const started: RoadmapRunFromChatResult = {
    accepted: true,
    runId: outcome.runId,
    reused: outcome.reused,
    ...(input.goal === undefined ? {} : { goalApplied: !outcome.reused }),
    reason:
      `ロードマップIssue #${String(picked.issueNumber)}のrunを始めました。初回計画で今回の成果と対象を提案し、` +
      '利用者がKanbanで承認すると工程が進みます。このターンは終えてください',
  };
  const result =
    outcome.reused && input.goal !== undefined
      ? await applyGoalToExistingRun(deps, outcome.runId, input, {
          accepted: true,
          runId: outcome.runId,
          reused: true,
          reason: '既存のrunがあるため、新しいrunは作りませんでした。このターンは終えてください',
        })
      : started;
  return input.issueNumbers === undefined ? result : withScopeNote(deps, outcome.runId, result);
}

function matchesIssueLimit(limit: readonly number[] | undefined, issueNumbers: readonly number[]) {
  const requested = new Set(issueNumbers);
  return (
    limit !== undefined && limit.length === requested.size && limit.every((n) => requested.has(n))
  );
}

/** 範囲にチェックリストに無い番号があれば、起動しない理由を返す（Issue #2221）。 */
function findScopeProblem(
  issueNumbers: readonly number[],
  children: readonly RoadmapChild[],
): string | undefined {
  const known = new Set(children.map((c) => c.issueNumber));
  const missing = issueNumbers.filter((n) => !known.has(n));
  return missing.length === 0
    ? undefined
    : `issueNumbersにロードマップのチェックリストに無い番号があるため起動しません: ${formatIssueNumbers(missing)}`;
}

/** 範囲の番号のうち、runにタスクが無いもの（runが作ったIssueのタスクを含めて照らす。Issue #2226）。 */
function findTasklessIssueNumbers(run: TaskRun, issueNumbers: readonly number[]): number[] {
  const known = new Set(listTasks(run).map(taskIssueNumber));
  return issueNumbers.filter((n) => !known.has(n));
}

/**
 * 既存runの範囲をこの番号へ置き換えると、範囲内に始められる（終わっていない）タスクが1件も残らないなら
 * 受け付けない理由を返す（Issue #2226）。進めるものの無い範囲にしない（承認済みのrunは、範囲内が
 * すべて完了なら置き換えで終わる）。
 */
function findRunScopeProblem(
  run: TaskRun | undefined,
  issueNumbers: readonly number[],
): string | undefined {
  if (
    run === undefined ||
    listTasksInScope(setTaskRunScope(run, issueNumbers)).some((t) => !isTaskDone(t))
  ) {
    return undefined;
  }
  if (listTasks(run).length === 0) {
    return (
      'runにまだタスクが無い（計画の前、または初期計画の失敗）ため、範囲を置き換えません。' +
      'issueNumbersを省いて呼び直すと既存のrunを読み直します。範囲は計画にタスクが入ってから指定してください'
    );
  }
  const taskless = findTasklessIssueNumbers(run, issueNumbers);
  return (
    'issueNumbersの範囲に始められるタスクが無いため、範囲を置き換えません' +
    (taskless.length === 0
      ? '。'
      : `。runにタスクが無い番号: ${formatIssueNumbers(taskless)}。` +
        'runの開始後にチェックリストへ足した子Issueは、issueNumbersを省いて呼び直すと' +
        'ロードマップの読み直しでOrchestratorへ届き、計画に足されてから範囲に入れられます')
  );
}

/** 既存runの範囲を置き換える。できなければ理由を返す。 */
async function replaceRunScope(
  deps: RoadmapRunStartDeps,
  runId: string,
  issueNumbers: readonly number[],
): Promise<string | undefined> {
  const replaced = await deps.controller.setRoadmapScope(runId, issueNumbers);
  if (replaced.ok) {
    return undefined;
  }
  deps.log.warn(`[task run] ${replaced.message}`);
  return sanitizeInlineText(replaced.message, PLAN_ERROR_MAX_LENGTH);
}

/** 範囲を持つrunの結果の理由へ、範囲と、範囲外の依存先を待って始まらないIssueを添える。 */
function withScopeNote(
  deps: RoadmapRunStartDeps,
  runId: string,
  result: RoadmapRunFromChatResult,
): RoadmapRunFromChatResult {
  const run = deps.controller.find(runId);
  if (run?.roadmap?.selection !== undefined) {
    const { scope, selection } = run.roadmap;
    if (scope !== undefined) {
      return {
        ...result,
        reason: `Kanbanで承認した範囲は${formatIssueNumbers(scope)}です。${result.reason}`,
      };
    }
    const scopeNote =
      selection.limit === undefined
        ? ''
        : `起動時の上限は${formatIssueNumbers(selection.limit)}です。`;
    return { ...result, reason: scopeNote + result.reason };
  }
  const scope = run?.roadmap?.scope;
  if (run === undefined || scope === undefined) {
    return result;
  }
  if (!result.accepted) {
    // 範囲を置き換えた後に再開・読み直しで失敗しても、範囲の変更は残っていることを伝える
    return { ...result, reason: `runの範囲は${formatIssueNumbers(scope)}です。${result.reason}` };
  }
  const label = (task: Parameters<typeof taskIssueNumber>[0]): string => {
    const n = taskIssueNumber(task);
    return n === undefined ? task.taskId : `#${String(n)}`;
  };
  const blocked = listOutOfScopeBlockers(run).map(
    ({ task, blockers }) =>
      `${label(task)}は範囲外の未完了の${blockers.map(label).join(', ')}に依存するため始まりません。`,
  );
  // 範囲に入れてもタスクが無ければ何も始まらないので、黙らずに伝える（Issue #2226）
  const taskless = findTasklessIssueNumbers(run, scope);
  const tasklessNote =
    taskless.length === 0
      ? ''
      : `${formatIssueNumbers(taskless)}はrunにタスクが無いため始まりません` +
        '（ロードマップの読み直しで計画に足されると範囲内として始まります）。';
  return {
    ...result,
    reason:
      `runの範囲は${formatIssueNumbers(scope)}です。${tasklessNote}${blocked.join('')}` +
      '範囲を広げるには、同じロードマップでissueNumbersに広げた範囲を入れて呼び直します' +
      '（issueNumbersを省くと今の範囲のままです）。' +
      result.reason,
  };
}

function formatIssueNumbers(issueNumbers: readonly number[]): string {
  return issueNumbers.map((n) => `#${String(n)}`).join(', ');
}

function formatPlanErrors(errors: readonly string[]): string {
  return errors
    .slice(0, PLAN_ERRORS_SHOWN)
    .map((e) => sanitizeInlineText(e, PLAN_ERROR_MAX_LENGTH))
    .join(' / ');
}

/**
 * 既存runへ渡されたgoalを、起動の理由を添えて記録する（Issue #2193）。読み直しに失敗していても
 * runはあるので記録する。記録に失敗したら結果の理由へ添える（runの扱いは変えない）。
 */
async function applyGoalToExistingRun(
  deps: RoadmapRunStartDeps,
  runId: string,
  input: RoadmapRunFromChatInput,
  reloaded: RoadmapRunFromChatResult,
): Promise<RoadmapRunFromChatResult> {
  if (input.goal === undefined || reloaded.runId === undefined) {
    return reloaded;
  }
  const reason =
    input.goalReason === undefined || input.goalReason.trim() === ''
      ? 'start_roadmap_orchestratorで目的が渡された'
      : `start_roadmap_orchestratorで目的が渡された（${input.goalReason}）`;
  const set = await deps.controller.setGoal(runId, input.goal, reason);
  if (!set.ok) {
    deps.log.warn(`[task run] ${set.message}`);
    return {
      ...reloaded,
      goalApplied: false,
      reason: `渡された目的は記録できませんでした（${sanitizeInlineText(set.message, PLAN_ERROR_MAX_LENGTH)}）。${reloaded.reason}`,
    };
  }
  return { ...reloaded, goalApplied: true, reason: `runの目的を直しました。${reloaded.reason}` };
}

/** 既存runを再開（中断中のとき）してロードマップを読み直させる。 */
async function reloadExistingRun(
  deps: RoadmapRunStartDeps,
  runId: string,
  suspended: boolean,
): Promise<RoadmapRunFromChatResult> {
  if (suspended) {
    const resumed = await deps.resumeRun(runId);
    if (!resumed.ok) {
      deps.log.warn(`[task run] ${resumed.message}`);
      return {
        accepted: false,
        runId,
        reason: `中断中のrunを再開できませんでした: ${sanitizeInlineText(resumed.message, PLAN_ERROR_MAX_LENGTH)}`,
      };
    }
  }
  const synced = await deps.controller.syncRoadmap(runId);
  deps.showRun(runId);
  const base = suspended ? '中断中のrunを再開し、' : '既存のrunがあるため、';
  if (!synced.ok) {
    deps.log.warn(`[task run] ${synced.message}`);
    return {
      accepted: false,
      runId,
      reused: true,
      reason:
        `${base}新しいrunは作りませんでした。ただしロードマップの読み直しに失敗しました: ` +
        sanitizeInlineText(synced.message, PLAN_ERROR_MAX_LENGTH),
    };
  }
  return {
    accepted: true,
    runId,
    reused: true,
    reason:
      `${base}新しいrunは作らずロードマップを読み直させました。` +
      '足した子Issueは差分としてOrchestratorへ届きます。このターンは終えてください',
  };
}

/** 番号があればそれ、無ければroadmapラベルのopenなIssueが1本のときだけそれを選ぶ。QuickPickは出さない。 */
async function resolveRoadmapIssueForChat(
  deps: RoadmapRunStartDeps,
  folder: string,
  issueNumber: number | undefined,
): Promise<PickedRoadmap | { reason: string }> {
  const { roadmapIssueLabel } = readWorkflowsConfig();
  const issues = await createCliIssueListPort(
    deps.git,
    deps.cli,
    issueNumber === undefined ? { label: roadmapIssueLabel } : undefined,
  ).listIssues(folder);
  if (issueNumber !== undefined) {
    const found = (issues ?? []).find((issue) => issue.number === issueNumber);
    return { issueNumber, title: found?.title };
  }
  if (issues === undefined) {
    return { reason: 'Issueの一覧を取得できませんでした。roadmapIssueNumberを指定してください' };
  }
  const wantedLabel = roadmapIssueLabel.toLowerCase();
  const candidates = issues.filter((issue) =>
    (issue.labels ?? []).some((label) => label.toLowerCase() === wantedLabel),
  );
  const [only] = candidates;
  if (candidates.length === 1 && only !== undefined) {
    return { issueNumber: only.number, title: only.title };
  }
  if (candidates.length === 0) {
    return {
      reason: `「${roadmapIssueLabel}」ラベルの付いたopenのIssueが見つかりません。roadmapIssueNumberを指定してください`,
    };
  }
  const list = candidates
    .slice(0, CANDIDATES_SHOWN)
    .map((c) => `#${String(c.number)} ${sanitizeInlineText(c.title, ISSUE_TITLE_MAX_LENGTH)}`)
    .join(' / ');
  return {
    reason: `ロードマップIssueの候補が${String(candidates.length)}本あります。roadmapIssueNumberを指定してください（${list}）`,
  };
}

async function openExistingRun(
  deps: RoadmapRunStartDeps,
  runId: string,
  suspended: boolean,
): Promise<void> {
  if (!suspended) {
    void vscode.window.showInformationMessage(
      'このロードマップIssueのrunが動いているため、それを開きます',
    );
    deps.showRun(runId);
    return;
  }
  const resumed = await deps.resumeRun(runId);
  if (!resumed.ok) {
    deps.log.warn(`[task run] ${resumed.message}`);
    showError(resumed.message);
    return;
  }
  void vscode.window.showInformationMessage(
    'このロードマップIssueの中断中のrunがあるため、それを再開しました',
  );
}

/**
 * ロードマップIssueを選ぶ。番号を渡されたらそのIssueにする（題は一覧から引く）。一覧を取れなければ
 * 番号の入力に切り替える。
 */
async function pickRoadmapIssue(
  deps: RoadmapRunStartDeps,
  folder: string,
  issueNumber: number | undefined,
): Promise<PickedRoadmap | undefined> {
  const { roadmapIssueLabel } = readWorkflowsConfig();
  // 選ぶときはラベルをCLI側でも絞る。一覧の上限の外にあるロードマップIssueを取りこぼさないため
  // （Issue #1701）。番号を渡されたときは題を引くだけなので、ラベルの無いIssueも引けるよう絞らない
  const issues = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'ロードマップIssueを取得しています…' },
    () =>
      createCliIssueListPort(
        deps.git,
        deps.cli,
        issueNumber === undefined ? { label: roadmapIssueLabel } : undefined,
      ).listIssues(folder),
  );
  const wantedLabel = roadmapIssueLabel.toLowerCase();
  const roadmapIssues = (issues ?? []).filter((issue) =>
    (issue.labels ?? []).some((label) => label.toLowerCase() === wantedLabel),
  );
  if (issueNumber !== undefined) {
    const found = (issues ?? []).find((issue) => issue.number === issueNumber);
    return { issueNumber, title: found?.title };
  }
  if (roadmapIssues.length === 0) {
    return askRoadmapIssueNumber(
      issues === undefined
        ? 'Issueの一覧を取得できませんでした'
        : `「${roadmapIssueLabel}」ラベルの付いたopenのIssueが見つかりません`,
    );
  }
  const items: (vscode.QuickPickItem & { issue?: PickedRoadmap; value?: string })[] = [
    ...roadmapIssues.map((issue) => ({
      label: `#${String(issue.number)} ${sanitizeInlineText(issue.title, ISSUE_TITLE_MAX_LENGTH)}`,
      issue: { issueNumber: issue.number, title: issue.title },
    })),
    { label: '番号を入力する', value: ENTER_NUMBER },
  ];
  const chosen = await vscode.window.showQuickPick(items, {
    title: 'オーケストレータモードで実行するロードマップIssue',
    ignoreFocusOut: true,
  });
  if (chosen === undefined) {
    return undefined;
  }
  return chosen.issue ?? askRoadmapIssueNumber(undefined);
}

async function askRoadmapIssueNumber(
  reason: string | undefined,
): Promise<PickedRoadmap | undefined> {
  const input = await vscode.window.showInputBox({
    title: 'ロードマップIssueの番号',
    prompt: reason === undefined ? '#は付けずに番号だけ入力します' : `${reason}。番号を入力します`,
    ignoreFocusOut: true,
    validateInput: (value) =>
      /^[1-9][0-9]{0,8}$/.test(value.trim()) ? undefined : '1以上の整数で入力してください',
  });
  return input === undefined ? undefined : { issueNumber: Number(input.trim()), title: undefined };
}

/** runに保存するロードマップの題。保存時に長さで切るため、その前に認証情報を伏せる（Issue #2345）。 */
function roadmapRunTitle(roadmap: PickedRoadmap): string {
  return roadmap.title === undefined
    ? `ロードマップIssue #${String(roadmap.issueNumber)}`
    : redactCredentials(roadmap.title).text;
}

function showError(message: string): void {
  void vscode.window.showErrorMessage(`オーケストレータモード: ${message}`);
}
