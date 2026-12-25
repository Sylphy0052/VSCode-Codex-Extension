import * as path from 'node:path';
import * as vscode from 'vscode';
import { DEFAULT_SWITCH_THRESHOLD_PCT } from './claude/accountPolicy';
import { normalizeIdleShutdownMinutes } from './claude/idleShutdown';
import { isUnsafeExtraExcludedCommand, normalizeExtraExcludedCommands } from './claude/sandbox';
import type { ClaudeConfig } from './claude/types';
import type { CodexConfig } from './codex/types';
import { hasGitSegment } from './orchestrator/escalation';
import {
  normalizeFinalMergeConfig,
  normalizeForgeHostConfig,
  normalizePullRequestLayerConfig,
  type FinalMergeConfig,
  type ForgeHostConfig,
  type PullRequestLayerConfig,
} from './orchestrator/forge';
import { DEFAULT_REPLY_TIMEOUT_SEC } from './orchestrator/messaging';
import { DEFAULT_MERGE_APPROVAL_TIMEOUT_SEC } from './orchestrator/runnerMerge';
import { DEFAULT_TASK_APPROVAL_TIMEOUT_SEC } from './orchestrator/runnerApproval';
import { DEFAULT_FINAL_MERGE_DECISION_TIMEOUT_SEC } from './orchestrator/runner';
import { DEFAULT_CONTEXT_LOW_PERCENT } from './orchestrator/contextLow';
import { DEFAULT_OVERLAP_CHECK_INTERVAL_SEC } from './orchestrator/taskOverlap';
import {
  DEFAULT_END_REVIEW_MAX_REOPENS,
  DEFAULT_END_REVIEW_REPLAN_WINDOW_SECONDS,
  MAX_END_REVIEW_MAX_REOPENS,
  MAX_END_REVIEW_REPLAN_WINDOW_SECONDS,
  MIN_END_REVIEW_REPLAN_WINDOW_SECONDS,
  type TaskRunEndReviewConfig,
} from './orchestrator/taskRunEndReview';
import {
  DEFAULT_SPLIT_SUGGEST_FILE_COUNT,
  DEFAULT_SPLIT_SUGGEST_LINE_COUNT,
  DEFAULT_SPLIT_SUGGEST_TURN_COUNT,
  MAX_SPLIT_SUGGEST_THRESHOLD,
  type SplitSuggestThresholds,
} from './orchestrator/taskSplit';
import { normalizeChatDensity, type ChatDensity } from './view/density';
import { normalizeChatSkin, type ChatSkin } from './view/skin';
import { isCostPreset, type CostPreset } from './view/handoffRouter';
import {
  DEFAULT_CI_WAIT_TIMEOUT_SEC,
  DEFAULT_CI_UPDATE_BRANCH_MAX_RETRIES,
  DEFAULT_REVIEW_COMMENT_POLL_INTERVAL_SEC,
} from './orchestrator/forge';
import {
  DEFAULT_STALL_REPEAT_COUNT,
  MIN_STALL_REPEAT_COUNT,
  MAX_STALL_REPEAT_COUNT,
} from './loop/stallDetector';
import {
  DEFAULT_MAX_ASK_USER_PER_RUN,
  DEFAULT_MAX_ORCHESTRATOR_RESPAWNS,
  DEFAULT_ORCHESTRATOR_UNRESPONSIVE_SEC,
  MIN_MAX_ASK_USER_PER_RUN,
  MAX_MAX_ASK_USER_PER_RUN,
  MAX_MAX_ORCHESTRATOR_RESPAWNS,
} from './orchestrator/orchestratorSession';
import {
  DEFAULT_AUTO_RESUME,
  DEFAULT_MAX_AUTO_RESUME_ATTEMPTS,
  MIN_MAX_AUTO_RESUME_ATTEMPTS,
  MAX_MAX_AUTO_RESUME_ATTEMPTS,
} from './orchestrator/runnerRestore';
import { DEFAULT_PSEUDO_WORKTREE_EXCLUDE } from './orchestrator/pseudoWorktree';
import { sanitizeForLog } from './orchestrator/sanitize';
import { normalizeBranchNaming, type BranchNaming } from './orchestrator/worktree';
import type { HistoryScope } from './session/sessionStore';
import { normalizeComposerButtons, type ComposerButtonsResult } from './view/composerButtons';
import {
  normalizeSecondOpinionCandidates,
  normalizeSecondOpinionSummary,
  type SecondOpinionCandidate,
  type SecondOpinionSummarySettings,
} from './secondOpinion/candidates';
import {
  DEFAULT_DIFF_PRESENTATION_THRESHOLDS,
  type DiffPresentationThresholds,
} from './secondOpinion/diffIndex';
import { DEFAULT_SECOND_OPINION_TEMPLATE } from './secondOpinion/prompt';
import { DEFAULT_SECOND_OPINION_TIMEOUT_MS } from './secondOpinion/run';
import { DEFAULT_ADVISOR_IDLE_TIMEOUT_MS } from './secondOpinion/advisorSession';
import { DEFAULT_TURN_SUMMARY_INSTRUCTION, type TurnSummaryConfig } from './view/turnSummary';
import { DEFAULT_PROS_CONS_INSTRUCTION, type ProsConsConfig } from './view/prosCons';
import type { EndSummarySettings } from './view/endSummary';
import type { SessionPurposeSettings } from './view/sessionPurpose';
import {
  DEFAULT_LOOP_ENGINEERING_CONTINUE_INSTRUCTION,
  DEFAULT_LOOP_ENGINEERING_INITIAL_INSTRUCTION,
  type LoopEngineeringConfig,
} from './loop/loopEngineering';
import { DEFAULT_MAX_INDETERMINATE } from './loop/goalLoop';
import { DEFAULT_ADVISOR_EVERY_N_TURNS, DEFAULT_ADVISOR_PROVIDER } from './loop/loopAdvisor';
import type { LoopAdvisorSettings } from './loop/loopAdvisorProcess';
import {
  DEFAULT_AUTO_REPLY_MAX_TURNS,
  DEFAULT_AUTO_REPLY_MODEL,
  DEFAULT_AUTO_REPLY_TIMEOUT_SECONDS,
  normalizeAutoReplyRetryCount,
  type AutoReplySettings,
} from './chat/autoReply';
import {
  DEFAULT_LOOP_DONE_CHECK_THRESHOLD,
  type LoopDoneCheckSettings,
} from './loop/loopDoneCheck';
import { DEFAULT_SKILL_SELECT_THRESHOLD, type SkillSelectSettings } from './reflex/skillSelect';
import {
  DEFAULT_ANSWERER_JUDGE_THRESHOLD,
  type AnswererJudgeSettings,
} from './reflex/answererJudge';
import {
  DEFAULT_AUTO_REPLY_REFLEX_ANSWER_THRESHOLD,
  DEFAULT_AUTO_REPLY_REFLEX_COMPLETION_THRESHOLD,
  DEFAULT_AUTO_REPLY_REFLEX_DANGER_THRESHOLD,
  type AutoReplyReflexSettings,
} from './chat/autoReplyReflex';
import {
  DEFAULT_HANDOFF_REFLEX_BOUNDARY_THRESHOLD,
  DEFAULT_HANDOFF_REFLEX_READING_THRESHOLD,
  DEFAULT_HANDOFF_REFLEX_SUGGEST_THRESHOLD,
  type HandoffReflexSettings,
} from './view/handoffBoundaryReflex';
import { DEFAULT_HANDOFF_ACCEPTANCE_THRESHOLD } from './view/handoffAcceptanceReflex';
import type { GoalDraftSettings } from './loop/goalDraftProcess';
import type {
  GoalEvaluatorProviderSetting,
  GoalEvaluatorSettings,
} from './loop/goalEvaluatorProcess';
import { normalizeSendOn, type SendOnMode } from './view/sendKey';
import type { HistoryGroupBy } from './util/sessionGrouping';
import {
  parseLocalInferenceEndpoints,
  type ParsedLocalInferenceEndpoints,
} from './localInference/endpoint';
import { parseSessionPresets, type SessionPreset } from './sessionPresets';

export function readHtmlReportIncludeRequest(): boolean {
  return vscode.workspace
    .getConfiguration('agent')
    .get<boolean>('htmlReport.includeRequest', false);
}

export function readHtmlReportEnabled(): boolean {
  return vscode.workspace.getConfiguration('agent').get<boolean>('htmlReport.enabled', true);
}

export interface ExtensionConfig {
  executablePath: string;
  codexHome: string;
  codex: CodexConfig;
  historyScope: HistoryScope;
  historyMaxEntries: number;
  historyGroupBy: HistoryGroupBy;
}

/** 日報/週報へ流す作業記録の設定。プロバイダを跨ぐため `agent.*` 名前空間に置く。 */
export interface ActivityLogConfig {
  enabled: boolean;
  /** 空なら `DAILY_BUFFER_DIR` → `~/workspace/dairy/.buffer`（activityLogger が解決）。 */
  dir: string;
}

const str = (c: vscode.WorkspaceConfiguration, key: string, fallback = ''): string => {
  const v = c.get<string>(key);
  return typeof v === 'string' ? v : fallback;
};

const num = (c: vscode.WorkspaceConfiguration, key: string, fallback: number): number => {
  const v = c.get<number>(key);
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
};

/**
 * Reflex判定の閾値。0〜1の範囲外・数値でないときは既定値に戻す（Issue #1708・#1728）。
 * 範囲の端へ寄せると、0で「常に自動で決める」設定になりうるため。
 */
const reflexThreshold = (
  c: vscode.WorkspaceConfiguration,
  key: string,
  fallback: number,
): number => {
  const v = num(c, key, fallback);
  return v >= 0 && v <= 1 ? v : fallback;
};

/**
 * Reflex判定の各機能が有効か。Reflexモードの親スイッチ（`reflexEnabled`）がOFFなら常にfalse。
 * 機能ごとのスイッチ（`key`）は、未設定なら`fallback`に従う。
 */
const reflexFeatureEnabled = (
  reflexEnabled: boolean,
  c: vscode.WorkspaceConfiguration,
  key: string,
  fallback = true,
): boolean => {
  const v = c.get<boolean>(key);
  return reflexEnabled && (typeof v === 'boolean' ? v : fallback);
};

/**
 * 実行経路と権限に関わるキーは package.json 側で machine スコープに固定してある。
 * リポジトリの .vscode/settings.json から差し替えられないことが前提（設計書 §7・§8）。
 */
export function readConfig(): ExtensionConfig {
  const c = vscode.workspace.getConfiguration('codex');
  const additional = c.get<unknown>('additionalArgs');
  const writableRoots = c.get<unknown>('sandboxWritableRoots');

  return {
    executablePath: str(c, 'executablePath', 'codex'),
    codexHome: str(c, 'codexHome'),
    codex: {
      model: str(c, 'model'),
      reasoningEffort: str(c, 'reasoningEffort'),
      profile: str(c, 'profile'),
      sandbox: str(c, 'sandbox'),
      sandboxWritableRoots: Array.isArray(writableRoots)
        ? writableRoots.filter((r): r is string => typeof r === 'string')
        : [],
      sandboxNetworkAccess: c.get<boolean>('sandboxNetworkAccess') === true,
      approvalMode: str(c, 'approvalMode'),
      approvalsReviewer: str(c, 'approvalsReviewer'),
      bypassApprovalsAndSandbox: c.get<boolean>('bypassApprovalsAndSandbox') === true,
      additionalArgs: Array.isArray(additional)
        ? additional.filter((a): a is string => typeof a === 'string')
        : [],
    },
    historyScope: c.get<string>('history.scope') === 'all' ? 'all' : 'workspace',
    historyMaxEntries: num(c, 'history.maxEntries', 200),
    historyGroupBy: normalizeHistoryGroupBy(c.get<string>('history.groupBy')),
  };
}

/** `codex.history.groupBy` の生値を安全な値へ丸める。未知の値は既定の `date` に倒す。 */
function normalizeHistoryGroupBy(value: string | undefined): HistoryGroupBy {
  return value === 'folder' || value === 'none' ? value : 'date';
}

export interface ClaudeExtensionConfig {
  executablePath: string;
  configDir: string;
  claude: ClaudeConfig;
}

export function readClaudeConfig(): ClaudeExtensionConfig {
  const c = vscode.workspace.getConfiguration('claude');
  const additional = c.get<unknown>('additionalArgs');

  return {
    executablePath: str(c, 'executablePath', 'claude'),
    configDir: str(c, 'configDir'),
    claude: {
      model: str(c, 'model'),
      effort: str(c, 'effort'),
      permissionMode: str(c, 'permissionMode'),
      agent: str(c, 'agent'),
      additionalArgs: Array.isArray(additional)
        ? additional.filter((a): a is string => typeof a === 'string')
        : [],
    },
  };
}

/** アカウントの自動切り替えの設定（Issue #1924）。 */
export function readClaudeAutoSwitchConfig(): { enabled: boolean; thresholdPct: number } {
  const c = vscode.workspace.getConfiguration('claude');
  const threshold = c.get<number>('accounts.autoSwitch.thresholdPercent');
  return {
    enabled: c.get<boolean>('accounts.autoSwitch.enabled') === true,
    thresholdPct:
      typeof threshold === 'number' && Number.isFinite(threshold)
        ? Math.min(100, Math.max(50, threshold))
        : DEFAULT_SWITCH_THRESHOLD_PCT,
  };
}

/** 待機中のアカウントの使用率を計測するか（Issue #1943）。既定は計測する。 */
export function readClaudeStandbyUsageProbeEnabled(): boolean {
  return (
    vscode.workspace.getConfiguration('claude').get<boolean>('standbyUsageProbe.enabled') !== false
  );
}

/** アカウントの自動切り替えのON/OFFをユーザー設定へ保存する。全ウィンドウ・全会話で共有される。 */
export async function setClaudeAutoSwitchEnabled(enabled: boolean): Promise<void> {
  await vscode.workspace
    .getConfiguration('claude')
    .update('accounts.autoSwitch.enabled', enabled, vscode.ConfigurationTarget.Global);
}

export function readActivityLogConfig(): ActivityLogConfig {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    enabled: c.get<boolean>('activityLog.enabled') ?? false,
    dir: str(c, 'activityLog.dir'),
  };
}

/**
 * チャット応答本文をMarkdownとして描画するか（issue #290）。既定は `true`。
 * `false` にすると `textContent` + `white-space: pre-wrap` の従来表示に戻る
 * （`chatScript.ts` の `RENDER_MARKDOWN` へそのまま渡る）。
 */
export function readChatRenderMarkdownConfig(): boolean {
  const c = vscode.workspace.getConfiguration('agent');
  return c.get<boolean>('chat.renderMarkdown') ?? true;
}

/**
 * 会話画面の表示密度（`agent.chat.density`、既定 `comfortable`、issue #718）。
 * `compact` にすると項目の間隔・本文の余白・行間が詰まる。丸めは
 * `normalizeChatDensity`（`vscode`に依存しない純粋関数）が行い、ここでは生値を
 * 渡すだけ。`renderMarkdown` / `sendOn`と同じ`agent.chat.*`名前空間・`window`
 * スコープ（見た目の好みであって権限には関わらないため）。
 */
export function readChatDensityConfig(): ChatDensity {
  const c = vscode.workspace.getConfiguration('agent');
  return normalizeChatDensity(c.get<unknown>('chat.density'));
}

/**
 * 会話画面の外装（`agent.chat.skin`、既定 `cyber`、issue #1249）。
 * `plain` にすると装飾を足す前の見た目へ戻る。丸めは `normalizeChatSkin`
 * （`vscode`に依存しない純粋関数）が行い、ここでは生値を渡すだけ。`density` と
 * 同じ `agent.chat.*` 名前空間・`window` スコープ（見た目の好みであって権限には
 * 関わらないため）。
 */
export function readChatSkinConfig(): ChatSkin {
  const c = vscode.workspace.getConfiguration('agent');
  return normalizeChatSkin(c.get<unknown>('chat.skin'));
}

/**
 * チャット入力欄の送信キー（`agent.chat.sendOn`、既定 `ctrlEnter`、issue #288）。
 * `enter` にするとEnterで送信・Shift+Enterで改行になる（`chatScript.ts` の
 * `decideSendKeyAction` / `SEND_ON` へそのまま渡る）。未知の値は `normalizeSendOn` が
 * 既定へ丸める。Codex（`chatView.ts`）・Claude Code（`claudeChatView.ts`）両画面の
 * `attachPanel`から呼ばれる（design.md §14.49）。
 */
export function readChatSendOnConfig(): SendOnMode {
  const c = vscode.workspace.getConfiguration('agent');
  return normalizeSendOn(c.get<string>('chat.sendOn'));
}

/**
 * 入力欄アイコン列（`#composerIconRow`）の表に直接出すボタン（`agent.chat.
 * composerButtons`、既定は`DEFAULT_COMPOSER_BUTTONS`の7つ、issue #296・Issue #900）。それ以外は「…」
 * メニューへ畳む（`chatView.ts`の`renderShell`参照）。検証・既定への丸めは
 * `normalizeComposerButtons`（`vscode`に依存しない純粋関数）が行い、ここでは生値を
 * 渡すだけ。`renderMarkdown` / `sendOn`と同じ`agent.chat.*`名前空間・`window`スコープ
 * （`package.json`）。
 */
export function readChatComposerButtonsConfig(): ComposerButtonsResult {
  const c = vscode.workspace.getConfiguration('agent');
  return normalizeComposerButtons(c.get<unknown>('chat.composerButtons'));
}

/** セカンドオピニオン（Issue #894）の設定。 */
export interface SecondOpinionConfig {
  /** 依頼先の候補。必ず1件以上ある（壊れた設定は既定へ丸める）。 */
  candidates: SecondOpinionCandidate[];
  /** 候補の検証で捨てた項目の理由。呼び出し側がログへ出す。 */
  candidateWarnings: string[];
  /** 会話の要約（Issue #903）を作るセッションの設定。 */
  summary: SecondOpinionSummarySettings;
  /** タブを開かずに走らせるか。既定は `true`。 */
  headless: boolean;
  timeoutMs: number;
  /** 依頼文の既定値。 */
  template: string;
  /** 相談を続けられるAdvisorセッション（Issue #929）の設定。 */
  advisor: AdvisorSettings;
  /**
   * 回答が返った時点で、その全文を作業中のAIへ自動で送るか（Issue #1003）。既定は `true`。
   * `false` にすると Issue #929 の手動2ステップ（指示を作る → 確認して送る）だけになる。
   */
  autoSend: boolean;
  /**
   * 押下時点のリポジトリ全体の写し（`after/`）を材料へ足すか（Issue #1062）。既定は `true`。
   *
   * Issue #1060 の実測（9案件）で、条件Aの材料からは到達できなかった正解ラベル4件のうち3件を
   * この写しが拾った。両条件で分母に入るラベルの recall は同一で、増分はすべて「差分の外に
   * ある問題」から来ている。代わりに1回答あたりのトークンが21.7%増える（探索の往復として
   * 現れる。プロンプト長はほぼ変わらない）。
   *
   * `false` にすると Issue #1047 以前と同じ材料（`changes.diff` と `base/`）に戻り、固定指示も
   * 「リポジトリ全体の探索は行わない」へ戻る。トークンの増加を許容できない場合と、写しの
   * 構築が失敗し続ける環境のための退避口である。
   */
  afterTree: boolean;
  /**
   * 差分をプロンプト本文へ全文貼る代わりに、目次 + `changes.diff` の参照へ切り替える
   * （Issue #1322）。`undefined` のときは従来どおり全文を貼る。
   *
   * 設定 `agent.secondOpinion.diffIndex.enabled` を `false` にすると `undefined` になり、
   * 本文は Issue #1322 以前と同じ「差分の直貼り」へ戻る（受入基準4）。#1044 の測定と
   * 同時期に動かすときの退避口でもある。
   */
  diffPresentation: DiffPresentationThresholds | undefined;
}

/** Advisorセッション（Issue #929）の設定。 */
export interface AdvisorSettings {
  /**
   * 回答の後もセッションを保持し、追加の相談とメインAIへの指示づくりを使えるようにするか。
   * 既定は `true`。切ると Issue #894 時点の「1回聞いて表示するだけ」に戻る。
   */
  enabled: boolean;
  /** 無操作でセッションを閉じるまでの時間。 */
  idleTimeoutMs: number;
}

/**
 * セカンドオピニオン（Issue #894。`agent.secondOpinion.*`）。
 *
 * 候補の検証は `normalizeSecondOpinionCandidates`（`vscode`に依存しない純粋関数）が
 * 行い、ここでは生値を渡すだけ。`sandbox` / `approvalMode` は設定にしない（読み取り
 * 専用・承認は全拒否で固定する。`secondOpinion/run.ts`参照）。
 */
export function readSecondOpinionConfig(): SecondOpinionConfig {
  const c = vscode.workspace.getConfiguration('agent');
  const parsed = normalizeSecondOpinionCandidates(c.get<unknown>('secondOpinion.candidates'));
  const summary = normalizeSecondOpinionSummary(c.get<unknown>('secondOpinion.summary'));
  const rawTemplate = str(c, 'secondOpinion.template', DEFAULT_SECOND_OPINION_TEMPLATE);
  return {
    candidates: parsed.candidates,
    candidateWarnings: [...parsed.warnings, ...summary.warnings],
    summary: summary.summary,
    headless: c.get<boolean>('secondOpinion.headless') ?? true,
    timeoutMs: normalizeSecondOpinionTimeoutMs(c.get<unknown>('secondOpinion.timeoutMs')),
    template: rawTemplate.trim() === '' ? DEFAULT_SECOND_OPINION_TEMPLATE : rawTemplate,
    advisor: {
      enabled: c.get<boolean>('secondOpinion.advisor.enabled') ?? true,
      idleTimeoutMs: normalizeAdvisorIdleTimeoutMs(
        c.get<unknown>('secondOpinion.advisor.idleTimeoutMs'),
      ),
    },
    autoSend: c.get<boolean>('secondOpinion.autoSend') ?? true,
    afterTree: c.get<boolean>('secondOpinion.afterTree') ?? true,
    diffPresentation: readDiffPresentation(c),
  };
}

/**
 * 差分の載せ方の閾値（Issue #1322。`agent.secondOpinion.diffIndex.*`）。
 *
 * 無効にしたときは `undefined` を返す。`prompt.ts` は値が来なければ全文を貼るため、
 * ここで返さないことがそのまま「現行動作へ戻す」になる。
 *
 * `inlineMaxTokens` が `hunkMaxTokens` を超える設定は、上を下へ合わせて潰す。逆転した
 * まま渡すと中間の段階（目次 + hunkのheader）が選ばれなくなり、閾値を上げたつもりが
 * inline と目次だけの2段階になる。
 */
function readDiffPresentation(
  c: vscode.WorkspaceConfiguration,
): DiffPresentationThresholds | undefined {
  if ((c.get<boolean>('secondOpinion.diffIndex.enabled') ?? true) === false) {
    return undefined;
  }
  const inlineMaxTokens = normalizeDiffIndexTokens(
    c.get<unknown>('secondOpinion.diffIndex.inlineMaxTokens'),
    DEFAULT_DIFF_PRESENTATION_THRESHOLDS.inlineMaxTokens,
  );
  const hunkMaxTokens = normalizeDiffIndexTokens(
    c.get<unknown>('secondOpinion.diffIndex.hunkMaxTokens'),
    DEFAULT_DIFF_PRESENTATION_THRESHOLDS.hunkMaxTokens,
  );
  return { inlineMaxTokens, hunkMaxTokens: Math.max(inlineMaxTokens, hunkMaxTokens) };
}

/**
 * 閾値の検証。数値でなければ既定へ戻し、0〜100万トークンへ丸める。
 *
 * 下限を0にしてあるのは、0が「常に目次へ落とす」という意味を持つためである（`inlineMaxTokens`
 * を0にすると差分のある相談は必ず目次になる）。負値だけを弾く。
 */
function normalizeDiffIndexTokens(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(1_000_000, Math.max(0, Math.round(value)));
}

/**
 * `agent.secondOpinion.advisor.idleTimeoutMs` の検証（Issue #929）。
 *
 * `timeoutMs` と同じ流儀で、数値でなければ既定へ戻し、極端な値を丸める。下限を1分に
 * するのは、入力を考えている間に閉じてしまう設定を作らせないため。上限は、閉じ忘れた
 * セッションが常駐app-server側へ残り続ける時間の上限でもある。
 */
function normalizeAdvisorIdleTimeoutMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_ADVISOR_IDLE_TIMEOUT_MS;
  }
  return Math.min(4 * 60 * 60_000, Math.max(60_000, Math.round(value)));
}

/**
 * `agent.secondOpinion.timeoutMs` の検証。
 *
 * 数値でなければ既定へ戻し、極端な値は10秒〜60分へ収める。0や負値をそのまま渡すと
 * 起動直後に必ず打ち切られ、「動かない」としか見えない状態になるため。
 */
function normalizeSecondOpinionTimeoutMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_SECOND_OPINION_TIMEOUT_MS;
  }
  return Math.min(60 * 60_000, Math.max(10_000, Math.round(value)));
}

/**
 * 手動で送る発言の末尾へ付ける要約指示（`agent.chat.turnSummary.*`、issue #709）。
 * 既定は無効で、有効にするまで送信テキストは一字一句変わらない。連結の判断と実体は
 * `src/view/turnSummary.ts`（`vscode`をimportしないロジック層）が持ち、ここでは
 * 生値を渡すだけ。`renderMarkdown` / `sendOn`と同じ`agent.chat.*`名前空間・`window`
 * スコープにしてある（応答の書き方の好みであって権限には関わらないため）。
 */
export function readChatTurnSummaryConfig(): TurnSummaryConfig {
  const c = vscode.workspace.getConfiguration('agent');
  const instruction = c.get<string>('chat.turnSummary.instruction');
  return {
    enabled: c.get<boolean>('chat.turnSummary.enabled') ?? false,
    instruction: typeof instruction === 'string' ? instruction : DEFAULT_TURN_SUMMARY_INSTRUCTION,
  };
}

/** 手動送信時にターン要約の指示を付けるかを、ユーザー設定へ保存する。 */
export async function setChatTurnSummaryEnabled(enabled: boolean): Promise<void> {
  await vscode.workspace
    .getConfiguration('agent')
    .update('chat.turnSummary.enabled', enabled, vscode.ConfigurationTarget.Global);
}

/**
 * メリデメ説明の指示（`agent.chat.prosCons.*`、issue #1474）。連結の判断と実体は
 * `src/view/prosCons.ts`が持ち、ここでは生値を渡すだけ（`readChatTurnSummaryConfig`と
 * 同じ流儀・同じスコープ）。
 */
export function readChatProsConsConfig(): ProsConsConfig {
  const c = vscode.workspace.getConfiguration('agent');
  const instruction = c.get<string>('chat.prosCons.instruction');
  return {
    enabled: c.get<boolean>('chat.prosCons.enabled') ?? false,
    instruction: typeof instruction === 'string' ? instruction : DEFAULT_PROS_CONS_INSTRUCTION,
  };
}

/** 手動送信時にメリデメ説明の指示を付けるかを、ユーザー設定へ保存する。 */
export async function setChatProsConsEnabled(enabled: boolean): Promise<void> {
  await vscode.workspace
    .getConfiguration('agent')
    .update('chat.prosCons.enabled', enabled, vscode.ConfigurationTarget.Global);
}

/**
 * 要約エージェントの設定（`agent.chat.endSummary.*`、issue #1473）。ターンが終わるたびに
 * 別のAIを1回呼ぶため、既定は無効。モデルの既定`auto`は`resolveAdvisorModel`で解決する。
 */
export function readChatEndSummaryConfig(): EndSummarySettings {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    enabled: c.get<boolean>('chat.endSummary.enabled') === true,
    provider: normalizeEvaluatorProvider(c.get<string>('chat.endSummary.provider')),
    model: str(c, 'chat.endSummary.model', 'auto'),
    effort: str(c, 'chat.endSummary.effort', 'low'),
  };
}

/**
 * セッションの目的の1文要約（`agent.missionControl.sessionPurpose.enabled`、Issue #2172）。
 * 既定は有効（`package.json`の既定値`true`をVS Codeが返す）。値が読めないとき（`true`以外）は
 * 追加のCLIを起動しない側へ倒す。起動するCLI・model・effortは要約エージェントの設定に従う。
 */
export function readSessionPurposeConfig(): SessionPurposeSettings {
  const c = vscode.workspace.getConfiguration('agent');
  const { provider, model, effort } = readChatEndSummaryConfig();
  return {
    enabled: c.get<boolean>('missionControl.sessionPurpose.enabled') === true,
    runner: { provider, model, effort },
  };
}

/** 要約エージェントを使うかを、ユーザー設定へ保存する。 */
export async function setChatEndSummaryEnabled(enabled: boolean): Promise<void> {
  await vscode.workspace
    .getConfiguration('agent')
    .update('chat.endSummary.enabled', enabled, vscode.ConfigurationTarget.Global);
}

/**
 * ループが送る指示の末尾へ付ける方針（`agent.chat.loopEngineering.*`、issue #891）。
 * 既定は無効で、有効にするまでループの送信テキストは一字一句変わらない。連結の判断と
 * 実体は`src/loop/loopEngineering.ts`（`vscode`をimportしないロジック層）が持ち、
 * ここでは生値を渡すだけ（`readChatTurnSummaryConfig`と同じ流儀・同じスコープ）。
 */
export function readChatLoopEngineeringConfig(): LoopEngineeringConfig {
  const c = vscode.workspace.getConfiguration('agent');
  const initial = c.get<string>('chat.loopEngineering.initialInstruction');
  const cont = c.get<string>('chat.loopEngineering.continueInstruction');
  return {
    enabled: c.get<boolean>('chat.loopEngineering.enabled') ?? false,
    initialInstruction:
      typeof initial === 'string' ? initial : DEFAULT_LOOP_ENGINEERING_INITIAL_INSTRUCTION,
    continueInstruction:
      typeof cont === 'string' ? cont : DEFAULT_LOOP_ENGINEERING_CONTINUE_INSTRUCTION,
  };
}

/** ループの送信にループエンジニアリングの方針を付けるかを、ユーザー設定へ保存する。 */
export async function setChatLoopEngineeringEnabled(enabled: boolean): Promise<void> {
  await vscode.workspace
    .getConfiguration('agent')
    .update('chat.loopEngineering.enabled', enabled, vscode.ConfigurationTarget.Global);
}

/** 使用量上限の解除後に、CodexまたはClaude Code会話へ継続指示を自動送信するか。 */
export function readChatLimitAutoResumeEnabled(): boolean {
  return (
    vscode.workspace.getConfiguration('agent').get<boolean>('chat.limitAutoResume.enabled') ?? true
  );
}

/**
 * 新しい会話で自動引き継ぎ（Issue #1079）を最初から有効にするか（Issue #1091）。
 *
 * 既定はON。この設定が決めるのは新規セッションの初期値だけで、以降のON/OFFはセッション
 * 単位（`ChatState.autoHandoff`）に持つ。入力欄の「…」メニューのトグルはその一時的な
 * 上書きで、ここへは書き戻さない（会話ごとに入れたい／入れたくないが分かれるため）。
 *
 * 読むのはview層（`chatView.ts` / `claudeChatView.ts` がセッションを作るところ）。セッション層
 * （`src/appserver/chatSession.ts` / `src/claude/streamSession.ts`）は `vscode` をimportしない
 * ため、値だけを構築時の引数で渡す（CONTRIBUTING.mdの「レイヤの制約」。`LoopController` の
 * しきい値と同じ流儀）。
 */
export function readAutoHandoffEnabled(): boolean {
  const raw = vscode.workspace.getConfiguration('agent').get<boolean>('autoHandoff.enabled');
  return typeof raw === 'boolean' ? raw : true;
}

/**
 * 新しい会話で自動引き継ぎの自動承認（Issue #1350）を最初から有効にするか。
 *
 * 既定はON（Issue #1585）。この設定が決めるのは新規セッションの初期値だけで、
 * 以降のON/OFFはセッション単位（`ChatState.autoHandoffAutoApprove`）に持つ。仕組みは
 * `readAutoHandoffEnabled` と全く同じ二段構え。
 *
 * ONのときは、自動発火の引き継ぎでも手動の引き継ぎボタンでも（Issue #1510）、確認
 * ダイアログとセッション統括ページの保留カードを出さず、`proposeHandoffModelSettings`
 * の提案をそのまま採用する（`handoffModelChoice.ts`の`chooseHandoffModelSettings`参照）。
 */
export function readAutoHandoffAutoApprove(): boolean {
  const raw = vscode.workspace.getConfiguration('agent').get<boolean>('autoHandoff.autoApprove');
  return typeof raw === 'boolean' ? raw : true;
}

/**
 * 自動引き継ぎが始まるコンテキスト残量の割合（Issue #1079）。
 *
 * ON/OFFの初期値は `agent.autoHandoff.enabled`（`readAutoHandoffEnabled`）で、会話ごとの
 * 切り替えはセッション単位（`ChatState.autoHandoff`）。ここで持つのは閾値だけ。名前空間が
 * `agent.` なのは、これがCodex CLI固有の設定ではなく両プロバイダ共通の機能だから
 * （`codex.` はCLIの起動・サンドボックス・モデルなどCodex固有の設定に限って使っている）。
 *
 * 既定の20は `chatScript.ts` の `LOW_CONTEXT_PERCENT`（残量表示が「残りわずか」に変わる
 * 境界）と同じ。壊れた値（数値でない・範囲外）は既定へ丸める。
 */
export const DEFAULT_AUTO_HANDOFF_THRESHOLD_PERCENT = 20;

/**
 * 使っていないClaudeタブのCLIを終了するまでの分（`agent.claude.idleShutdownMinutes`、
 * 既定30、0で無効。Issue #1808）。丸めは`normalizeIdleShutdownMinutes`が行う。
 */
export function readIdleShutdownMinutes(): number {
  return normalizeIdleShutdownMinutes(
    vscode.workspace.getConfiguration('agent').get<unknown>('claude.idleShutdownMinutes'),
  );
}

/**
 * sandbox付きの工程セッションで、sandboxの外（承認フロー）へ回すコマンドを足す
 * （`agent.claude.sandbox.extraExcludedCommands`、既定`[]`。Issue #2133）。
 * 壊れた要素（文字列でない・空・改行入り）・固定の一覧との重複・sandboxを実質無効にする
 * 危険なパターン（`*`・`bash *`など）は捨てる。危険なパターンは`unsafe`に入れて返し、
 * 呼び出し側が警告に残す。
 */
export function readClaudeSandboxExtraExcludedCommands(): {
  commands: string[];
  unsafe: string[];
} {
  const raw = vscode.workspace
    .getConfiguration('agent')
    .get<unknown>('claude.sandbox.extraExcludedCommands');
  const unsafe = Array.isArray(raw)
    ? raw.filter(
        (item): item is string =>
          typeof item === 'string' && item.trim() !== '' && isUnsafeExtraExcludedCommand(item),
      )
    : [];
  return { commands: normalizeExtraExcludedCommands(raw), unsafe };
}

/** @see DEFAULT_AUTO_HANDOFF_THRESHOLD_PERCENT */
export function readAutoHandoffThresholdPercent(): number {
  const raw = vscode.workspace
    .getConfiguration('agent')
    .get<number>('autoHandoff.thresholdPercent');
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1 || raw > 99) {
    return DEFAULT_AUTO_HANDOFF_THRESHOLD_PERCENT;
  }
  return Math.round(raw);
}

/** @see readTaskRunMaxParallelPerFolder */
export const DEFAULT_TASK_RUN_MAX_PARALLEL_PER_FOLDER = 8;
const MAX_TASK_RUN_MAX_PARALLEL_PER_FOLDER = 64;

/**
 * オーケストレータモードで、同じフォルダの全runを合わせて同時に動かす工程セッションの上限（Issue #1562）。
 * runごとの並列上限とは別に掛ける。壊れた値（数値でない・範囲外）は既定へ丸める。
 */
export function readTaskRunMaxParallelPerFolder(): number {
  const raw = vscode.workspace
    .getConfiguration('agent')
    .get<number>('taskRun.maxParallelPerFolder');
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    raw < 1 ||
    raw > MAX_TASK_RUN_MAX_PARALLEL_PER_FOLDER
  ) {
    return DEFAULT_TASK_RUN_MAX_PARALLEL_PER_FOLDER;
  }
  return Math.floor(raw);
}

/** @see readTaskRunOptimizeLimits */
export const DEFAULT_TASK_RUN_OPTIMIZE_MAX_TRIALS = 50;
/** @see readTaskRunOptimizeLimits */
export const DEFAULT_TASK_RUN_OPTIMIZE_MAX_MINUTES = 24 * 60;
const MAX_TASK_RUN_OPTIMIZE_MAX_TRIALS = 1000;
const MAX_TASK_RUN_OPTIMIZE_MAX_MINUTES = 7 * 24 * 60;

function positiveIntOr(raw: unknown, max: number, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 && raw <= max
    ? Math.floor(raw)
    : fallback;
}

/**
 * 最適化のループ（Issue #2111）の上限の上限。計画の最適化の仕様の予算はこれを超えられない。
 * 壊れた値（数値でない・範囲外）は既定へ丸める。
 */
export function readTaskRunOptimizeLimits(): { maxTrials: number; maxMinutes: number } {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    maxTrials: positiveIntOr(
      c.get<unknown>('taskRun.optimize.maxTrials'),
      MAX_TASK_RUN_OPTIMIZE_MAX_TRIALS,
      DEFAULT_TASK_RUN_OPTIMIZE_MAX_TRIALS,
    ),
    maxMinutes: positiveIntOr(
      c.get<unknown>('taskRun.optimize.maxMinutes'),
      MAX_TASK_RUN_OPTIMIZE_MAX_MINUTES,
      DEFAULT_TASK_RUN_OPTIMIZE_MAX_MINUTES,
    ),
  };
}

/** 最適化の反証役（Issue #2108）のエンジンの設定値。`optimizeRefute.ts`の`RefuterEngineSetting`と同じ。 */
export type TaskRunOptimizeRefuterEngine = 'opposite' | 'same' | 'claude' | 'codex';

const REFUTER_ENGINES: readonly TaskRunOptimizeRefuterEngine[] = [
  'opposite',
  'same',
  'claude',
  'codex',
];

/**
 * 最適化の反証役（Issue #2108）の設定。エンジンの既定は`opposite`（試行と別のエンジン）。
 * モデルは空ならエンジンごとの既定（Claudeは`sonnet`、CodexはCLIの既定）。
 */
export function readTaskRunOptimizeRefuter(): {
  engine: TaskRunOptimizeRefuterEngine;
  model: string;
} {
  const c = vscode.workspace.getConfiguration('agent');
  const engine = c.get<unknown>('taskRun.optimize.refuterEngine');
  const model = c.get<unknown>('taskRun.optimize.refuterModel');
  return {
    engine: REFUTER_ENGINES.includes(engine as TaskRunOptimizeRefuterEngine)
      ? (engine as TaskRunOptimizeRefuterEngine)
      : 'opposite',
    model: typeof model === 'string' && /^[A-Za-z0-9._:-]{0,100}$/.test(model) ? model : '',
  };
}

/** オーケストレータモードの資源の閾値（Issue #1629・#1807）。判定は`resourceMonitor.ts`。 */
export interface TaskRunResourceThresholds {
  /** CPUのPSI（`some`）の計測間隔あたりの待ち時間の割合（%）がこの値以上で`warning`。 */
  cpuPressureWarningPercent: number;
  /** 同じくこの値以上で`critical`。 */
  cpuPressureCriticalPercent: number;
  /** PSIを読めない環境で、全コアのCPU使用率（%）がこの値以上で`warning`。 */
  cpuUsageWarningPercent: number;
  /** 同じくこの値以上で`critical`。 */
  cpuUsageCriticalPercent: number;
  /** 使えるメモリの割合（0〜1）がこの値以下で`warning`。 */
  memoryWarningAvailableRatio: number;
  /** 同じくこの値以下で`critical`。 */
  memoryCriticalAvailableRatio: number;
}

/**
 * 既定の閾値。根拠はpackage.jsonの各設定の説明にもある。
 * - CPUのPSI 20%・40%、CPU使用率 85%・95%: 標準値ではなく暫定値（Issue #1807）。実機の記録を見て調整する
 * - メモリ20%: 工程セッション1つが数GBを使うことがあり、次の工程で逼迫しうる残り
 * - メモリ10%: OOM killerやスワップによる大幅な遅延が起きやすくなる残り
 */
export const DEFAULT_TASK_RUN_RESOURCE_THRESHOLDS: TaskRunResourceThresholds = {
  cpuPressureWarningPercent: 20,
  cpuPressureCriticalPercent: 40,
  cpuUsageWarningPercent: 85,
  cpuUsageCriticalPercent: 95,
  memoryWarningAvailableRatio: 0.2,
  memoryCriticalAvailableRatio: 0.1,
};

/**
 * 工程セッションのCLIを低い優先度（`nice -n 10`）で起動するか（Issue #1807）。既定は有効。
 * 無効でも、CPUがcriticalの間に始める例外の1本だけは低い優先度で起動する。
 */
export function readTaskRunLowPriorityEnabled(): boolean {
  return (
    vscode.workspace.getConfiguration('agent').get<boolean>('taskRun.lowPriority.enabled', true) !==
    false
  );
}

/** 既定の計測間隔（秒）。CPUのPSI・使用率の差分を1分以内に4回見られ、`/proc`を読む負担が無視できる。 */
export const DEFAULT_TASK_RUN_RESOURCE_INTERVAL_SECONDS = 15;

function readNumberInRange(key: string, min: number, max: number): number | undefined {
  const raw = vscode.workspace.getConfiguration('agent').get<number>(key);
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= min && raw <= max
    ? raw
    : undefined;
}

/** 資源を測る間隔（ミリ秒）。壊れた値（数値でない・範囲外）は既定へ丸める。 */
export function readTaskRunResourceIntervalMs(): number {
  const seconds =
    readNumberInRange('taskRun.resource.intervalSeconds', 5, 300) ??
    DEFAULT_TASK_RUN_RESOURCE_INTERVAL_SECONDS;
  return Math.round(seconds * 1000);
}

/**
 * 資源の閾値。範囲外の値、`warning`と`critical`の大小が逆になる組み合わせは、その指標（CPU・
 * メモリ）ごと既定へ戻す（片方だけ直すと、もう片方の意図と食い違うため）。
 */
export function readTaskRunResourceThresholds(): TaskRunResourceThresholds {
  const d = DEFAULT_TASK_RUN_RESOURCE_THRESHOLDS;
  const psiWarning = readNumberInRange('taskRun.resource.cpuPressureWarningPercent', 1, 100);
  const psiCritical = readNumberInRange('taskRun.resource.cpuPressureCriticalPercent', 1, 100);
  const usageWarning = readNumberInRange('taskRun.resource.cpuUsageWarningPercent', 1, 100);
  const usageCritical = readNumberInRange('taskRun.resource.cpuUsageCriticalPercent', 1, 100);
  const memWarning = readNumberInRange('taskRun.resource.memoryWarningAvailablePercent', 1, 99);
  const memCritical = readNumberInRange('taskRun.resource.memoryCriticalAvailablePercent', 1, 99);
  const psi =
    psiWarning !== undefined && psiCritical !== undefined && psiWarning <= psiCritical
      ? { cpuPressureWarningPercent: psiWarning, cpuPressureCriticalPercent: psiCritical }
      : {
          cpuPressureWarningPercent: d.cpuPressureWarningPercent,
          cpuPressureCriticalPercent: d.cpuPressureCriticalPercent,
        };
  const usage =
    usageWarning !== undefined && usageCritical !== undefined && usageWarning <= usageCritical
      ? { cpuUsageWarningPercent: usageWarning, cpuUsageCriticalPercent: usageCritical }
      : {
          cpuUsageWarningPercent: d.cpuUsageWarningPercent,
          cpuUsageCriticalPercent: d.cpuUsageCriticalPercent,
        };
  const memory =
    memWarning !== undefined && memCritical !== undefined && memCritical <= memWarning
      ? {
          memoryWarningAvailableRatio: memWarning / 100,
          memoryCriticalAvailableRatio: memCritical / 100,
        }
      : {
          memoryWarningAvailableRatio: d.memoryWarningAvailableRatio,
          memoryCriticalAvailableRatio: d.memoryCriticalAvailableRatio,
        };
  return { ...psi, ...usage, ...memory };
}

/**
 * オーケストレータモードの計画提案を、Reflexが妥当と判定したときに自動承認する（Issue #1554）。
 * 既定は無効（Issue #1679）。承認前の計画を人が確認し、計画の書き換えを人の承認に通すため。
 * 無効のときは判定を試みず、常にユーザーの承認待ちにする。Reflexモードの親スイッチ
 * （`readReflexEnabled`）がOFFなら常にfalse（Issue #1713）。
 */
export function readTaskRunPlanAutoApproveEnabled(
  reflexEnabled: boolean = readReflexEnabled(),
): boolean {
  return reflexFeatureEnabled(
    reflexEnabled,
    vscode.workspace.getConfiguration('agent'),
    'taskRun.planAutoApprove.enabled',
    false,
  );
}

/**
 * オーケストレータモードで、計画を承認する主体（Issue #2073）。`human`（既定）は人がKanbanで承認し、
 * `orchestrator`は`approve_plan`が自己確認・セカンドオピニオン・Reflexの3段を通した計画を
 * Orchestratorが承認する。未知の値は`human`にフォールバックする（人の承認を省く方向へ倒さない）。
 */
export function readTaskRunPlanApprovalMode(): 'human' | 'orchestrator' {
  const raw = vscode.workspace.getConfiguration('agent').get<string>('taskRun.planApproval.mode');
  return raw === 'orchestrator' ? 'orchestrator' : 'human';
}

/**
 * オーケストレータモードで、判断待ちになった工程をOrchestratorの`start_stage`を待たずに
 * 推奨値のModel/Effortで始めるか（Issue #2031）。既定は無効。推奨値を得られない工程と、
 * やり直しの工程（前に実行したことがある工程）は従来どおりOrchestratorが決める。
 */
export function readTaskRunAutoStartStagesEnabled(): boolean {
  const raw = vscode.workspace
    .getConfiguration('agent')
    .get<boolean>('taskRun.autoStartStages.enabled');
  return typeof raw === 'boolean' ? raw : false;
}

/**
 * 拡張機能の再読み込み（Reload Window・WSL再接続）の後、オーケストレータモードのrunを一時停止
 * せずに続きから進めるか（Issue #2225）。既定は有効。
 */
export function readTaskRunAutoResumeAfterReloadEnabled(): boolean {
  const raw = vscode.workspace
    .getConfiguration('agent')
    .get<boolean>('taskRun.autoResumeAfterReload');
  return typeof raw === 'boolean' ? raw : true;
}

/**
 * 終了レビュー（Issue #2194）の設定。全タスクが終わってrunが終わったときに集計とgoalをOrchestratorへ送り、
 * 送ってから`replanWindowSeconds`秒の間だけ終わったrunへの`propose_plan`を受け付ける。範囲外の値は
 * 既定値に戻す。
 */
export function readTaskRunEndReviewConfig(): TaskRunEndReviewConfig {
  const c = vscode.workspace.getConfiguration('agent');
  const enabled = c.get<boolean>('taskRun.endReview.enabled');
  const windowSeconds = c.get<number>('taskRun.endReview.replanWindowSeconds');
  const maxReopens = c.get<number>('taskRun.endReview.maxReopens');
  return {
    enabled: typeof enabled === 'boolean' ? enabled : true,
    replanWindowSeconds:
      typeof windowSeconds === 'number' &&
      Number.isFinite(windowSeconds) &&
      windowSeconds >= MIN_END_REVIEW_REPLAN_WINDOW_SECONDS &&
      windowSeconds <= MAX_END_REVIEW_REPLAN_WINDOW_SECONDS
        ? Math.floor(windowSeconds)
        : DEFAULT_END_REVIEW_REPLAN_WINDOW_SECONDS,
    maxReopens:
      typeof maxReopens === 'number' &&
      Number.isInteger(maxReopens) &&
      maxReopens >= 0 &&
      maxReopens <= MAX_END_REVIEW_MAX_REOPENS
        ? maxReopens
        : DEFAULT_END_REVIEW_MAX_REOPENS,
  };
}

/** @see readAutoHandoffSoftThresholdPercent */
export const DEFAULT_AUTO_HANDOFF_SOFT_THRESHOLD_PERCENT = 40;

/**
 * 区切りを待つ自動引き継ぎの閾値（Issue #1090）。
 *
 * `thresholdPercent`（既定20）がギリギリまで粘る線なのに対し、こちらは「残量に余裕がある
 * うちに、安全な区切りが来たら引き継ぐ」線。区切りの判定には分類器（`switch_safe`）を通す
 * ため、残量だけで発火することはない。
 *
 * `thresholdPercent` 以下の値は意味を持たない（そちらが先に発火する）ので丸める。
 */
export function readAutoHandoffSoftThresholdPercent(): number {
  const hard = readAutoHandoffThresholdPercent();
  const raw = vscode.workspace
    .getConfiguration('agent')
    .get<number>('autoHandoff.softThresholdPercent');
  const value =
    typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 && raw <= 99
      ? Math.round(raw)
      : DEFAULT_AUTO_HANDOFF_SOFT_THRESHOLD_PERCENT;
  return Math.max(value, hard);
}

/**
 * タブ名を会話の要約から自動で付け直すか（Issue #1426）。既定はON。
 */
export function readSessionAutoNameEnabled(): boolean {
  const raw = vscode.workspace.getConfiguration('agent').get<boolean>('sessionAutoName.enabled');
  return typeof raw === 'boolean' ? raw : true;
}

/**
 * 安全な区切りで、次の作業に合うmodel/effortが変わったときに引き継ぐか（Issue #1090）。
 *
 * 既定はON。残量に関係なく発火するため、OFFにすると引き継ぎは残量の2つの閾値だけになる。
 */
export function readAutoHandoffOnProfileChange(): boolean {
  const raw = vscode.workspace
    .getConfiguration('agent')
    .get<boolean>('autoHandoff.onProfileChange');
  return typeof raw === 'boolean' ? raw : true;
}

/** 分類のタイムアウトの既定と、設定で受け付ける範囲（Issue #1097）。 */
const CLASSIFIER_TIMEOUT_MS_DEFAULT = 120_000;
const CLASSIFIER_TIMEOUT_MIN_MS = 5_000;
const CLASSIFIER_TIMEOUT_MAX_MS = 600_000;

/**
 * 引き継ぎ先の作業を分類するヘッドレス実行の待ち時間（Issue #1097）。
 *
 * 既定は `CLASSIFIER_TIMEOUT_MS`（120秒）。短すぎると時間切れで分類が `undefined` になり、
 * 区切り待ちの契機が黙って発火しなくなる。数値でない値・範囲外は既定へ丸める。
 */
export function readAutoHandoffClassifierTimeoutMs(): number {
  const raw = vscode.workspace
    .getConfiguration('agent')
    .get<number>('autoHandoff.classifierTimeoutMs');
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return CLASSIFIER_TIMEOUT_MS_DEFAULT;
  }
  const rounded = Math.round(raw);
  if (rounded < CLASSIFIER_TIMEOUT_MIN_MS || rounded > CLASSIFIER_TIMEOUT_MAX_MS) {
    return CLASSIFIER_TIMEOUT_MS_DEFAULT;
  }
  return rounded;
}

/**
 * 安全な区切りで、アシスタント自身が引き継ぎを提案したときに引き継ぐか（Issue #1097）。
 *
 * 既定はON。残量にもmodel/effortの変化にも関係なく発火する。OFFにすると、提案だけを理由に
 * した引き継ぎは起きなくなる（分類器そのものを止めるのは `agent.autoHandoff.router`）。
 */
export function readAutoHandoffOnAssistantSuggestion(): boolean {
  const raw = vscode.workspace
    .getConfiguration('agent')
    .get<boolean>('autoHandoff.onAssistantSuggestion');
  return typeof raw === 'boolean' ? raw : true;
}

/**
 * 安全な区切りで、handoffプロンプトが出力されたときに引き継ぐか（Issue #2066）。
 *
 * 既定はON。書式から決定論的に検知する経路（Issue #1150）だけを制御し、地の文の提案
 * （`readAutoHandoffOnAssistantSuggestion`）とは独立に効く。
 */
export function readAutoHandoffOnHandoffPrompt(): boolean {
  const raw = vscode.workspace
    .getConfiguration('agent')
    .get<boolean>('autoHandoff.onHandoffPrompt');
  return typeof raw === 'boolean' ? raw : true;
}

/**
 * 自動引き継ぎの前に、残りの作業が利用者の依頼の範囲にあるかを確かめるか（Issue #2735）。
 *
 * 既定はON。範囲にあると言えないとき、確かめられないときは引き継がずに止まる。
 */
export function readAutoHandoffGoalGuard(): boolean {
  const raw = vscode.workspace.getConfiguration('agent').get<boolean>('autoHandoff.goalGuard');
  return typeof raw === 'boolean' ? raw : true;
}

/**
 * 作業の節目（Issue起票後・PR/MR作成後・マージ後）で引き継ぐか（Issue #1351）。
 *
 * 既定はON。直前のターンで成功したコマンドから決定論的に判定し、残量にもmodel/effortの
 * 変化にも分類器にも依存しない。
 */
export function readAutoHandoffOnMilestone(): boolean {
  const raw = vscode.workspace.getConfiguration('agent').get<boolean>('autoHandoff.onMilestone');
  return typeof raw === 'boolean' ? raw : true;
}

/**
 * 区切りの契機（アシスタントの提案・作業の節目）で新セッションを開くか（Issue #1947）。
 *
 * 既定は `start`（区切りでも自動で開く、Issue #1950）。`offer` では残量が
 * `softThresholdPercent` を上回るうちは提案だけで止める。
 */
export function readAutoHandoffBoundaryAction(): 'offer' | 'start' {
  const raw = vscode.workspace.getConfiguration('agent').get<string>('autoHandoff.boundaryAction');
  return raw === 'offer' ? 'offer' : 'start';
}

/**
 * 引き継ぎ後、旧セッションのタブを確認なしで閉じるか（Issue #1090）。
 *
 * 既定はON。新セッションの初回ターンが**成功したときだけ**閉じ、失敗・時間切れなら残す。
 * OFFにすると従来どおり停止してよいか確認ダイアログを出す。
 */
export function readAutoHandoffCloseOldTab(): boolean {
  const raw = vscode.workspace.getConfiguration('agent').get<boolean>('autoHandoff.closeOldTab');
  return typeof raw === 'boolean' ? raw : true;
}

/**
 * 引き継ぎ先セッションのmodel / effortの明示指定（Issue #1082）。
 *
 * 空文字は「未指定」。未指定のときは作業の分類→引き継ぎ元の値→グローバル設定の順で
 * 決まる。ここで指定した値はその全てより優先する。値の妥当性（存在するモデルか、その
 * モデルがそのeffortに対応するか）はここでは見ない。モデル一覧はCLIから動的に取るもので、
 * 設定を読む時点では手元に無いため。
 */
export function readAutoHandoffModel(): string {
  const raw = vscode.workspace.getConfiguration('agent').get<string>('autoHandoff.model');
  return typeof raw === 'string' ? raw.trim() : '';
}

/** @see readAutoHandoffModel */
export function readAutoHandoffEffort(): string {
  const raw = vscode.workspace.getConfiguration('agent').get<string>('autoHandoff.effort');
  return typeof raw === 'string' ? raw.trim() : '';
}

/** コスト方針をCodex / Claude Codeで別々に持たせるための区別（Issue #1216）。 */
export type HandoffCostPresetAgent = 'codex' | 'claude';

const COST_PRESET_KEY: Record<HandoffCostPresetAgent, string> = {
  codex: 'autoHandoff.costPreset.codex',
  claude: 'autoHandoff.costPreset.claude',
};

/** 明示設定されているかを、既定値との一致では判定しない（既定と同じ値を明示した場合も拾う）。 */
function hasExplicitValue(
  inspected: ReturnType<vscode.WorkspaceConfiguration['inspect']>,
): boolean {
  return (
    inspected?.globalValue !== undefined ||
    inspected?.workspaceValue !== undefined ||
    inspected?.workspaceFolderValue !== undefined
  );
}

/**
 * 引き継ぎ先へどれだけコストを掛けてよいかの方針（Issue #1214、Codex / Claude Code別に
 * 持たせるのはIssue #1216）。
 *
 * 分類（`agent.autoHandoff.router`）の結果に上限を被せるだけで、分類そのものは変えない。
 * 既定は `balanced`。読めない値は既定へ丸める。`agent.autoHandoff.model` / `.effort` で
 * 明示した値の方が優先で、そちらにはこの上限を掛けない（明示は人の判断のため）。
 *
 * Codex/Claude Codeそれぞれの専用キー（`autoHandoff.costPreset.codex` / `.claude`）が
 * 未設定のときは、両者が共通で使っていた旧キー `autoHandoff.costPreset` の値を初期値として
 * 引き継ぐ。使用量の上限はCLIごとに別なので、片方だけ変えても他方へ影響させないため。
 * 旧キーはpackage.jsonに宣言しない。文字列の葉として宣言すると、VS Codeが同じ接頭辞の
 * `.codex` / `.claude` を無視して既定値が読めなくなるため（Issue #1687）。未宣言でも
 * ユーザーがsettings.jsonに書いた値は読める。
 */
export function readAutoHandoffCostPreset(agent: HandoffCostPresetAgent): CostPreset {
  const config = vscode.workspace.getConfiguration('agent');
  const key = COST_PRESET_KEY[agent];
  if (hasExplicitValue(config.inspect<string>(key))) {
    const raw = config.get<string>(key);
    if (isCostPreset(raw)) {
      return raw;
    }
  }
  const legacy = config.get<string>('autoHandoff.costPreset');
  return isCostPreset(legacy) ? legacy : 'balanced';
}

/**
 * 引き継ぎ先のmodel / effortを、CLIのヘッドレス実行による作業の分類から決めるか（Issue #1082）。
 *
 * 既定はON。OFFにすると分類のためのCLI起動を行わず、引き継ぎ先は引き継ぎ元の値をそのまま
 * 持ち越す（従来のグローバル設定へ戻る挙動には戻らない。そちらは引き継ぎ元の設定を捨てる
 * 分だけ意図から遠い）。ON / OFFにかかわらず、引き継ぐ前の確認ダイアログは出る。
 */
export function readAutoHandoffRouterEnabled(): boolean {
  const raw = vscode.workspace.getConfiguration('agent').get<boolean>('autoHandoff.router');
  return typeof raw === 'boolean' ? raw : true;
}

/**
 * コスト方針を、ユーザー設定（グローバル）へ保存する（Issue #1214）。
 *
 * Codex / Claude Codeそれぞれの専用キーへ保存する（Issue #1216）。共通の旧キーは書き換えない
 * （もう片方のCLIの初期値引き継ぎ用に残す）。
 */
export async function setAutoHandoffCostPreset(
  agent: HandoffCostPresetAgent,
  preset: CostPreset,
): Promise<void> {
  await vscode.workspace
    .getConfiguration('agent')
    .update(COST_PRESET_KEY[agent], preset, vscode.ConfigurationTarget.Global);
}

/** 使用量上限の解除後の自動続行を、ユーザー設定へ保存する。 */
export async function setChatLimitAutoResumeEnabled(enabled: boolean): Promise<void> {
  await vscode.workspace
    .getConfiguration('agent')
    .update('chat.limitAutoResume.enabled', enabled, vscode.ConfigurationTarget.Global);
}

/**
 * ゴール駆動ループのEvaluatorの設定を読む（issue #892）。
 *
 * 既定は「会話しているのと同じCLI・軽量モデル」。判定の独立性は別のCLIを使うことではなく、
 * 別のcontext・別の役割・別のプロンプトで走らせることから来るため、既定でプロバイダを
 * またがせる必要はない。
 */
export function readGoalEvaluatorConfig(): GoalEvaluatorSettings {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    provider: normalizeEvaluatorProvider(c.get<string>('chat.goalEvaluator.provider')),
    model: str(c, 'chat.goalEvaluator.model', 'auto'),
    timeoutSeconds: num(c, 'chat.goalEvaluator.timeoutSeconds', 120),
    maxIndeterminate: num(c, 'chat.goalEvaluator.maxIndeterminate', DEFAULT_MAX_INDETERMINATE),
  };
}

/**
 * ループのAdvisorの設定を読む（issue #957）。
 *
 * 既定は無効。有効にすると1ターンあたりのCLI呼び出しがもう1本増えるため、利用者が
 * 明示的に選んだときだけ動かす。
 *
 * 相談先は既定でCodexに固定してある（issue #994）。`inherit` だと会話しているのがCodexか
 * Claude Codeかで相談先が変わり、「別のAIに進め方を確認させる」という役割に対して結果の
 * 出所が安定しない。変えたい場合は設定で上書きする。
 *
 * `model` はここでは `auto` のまま返す。実際のモデル名は実効プロバイダが決まってから
 * `resolveLoopAdvisorModel` が解決する（`loopAdvisorFactory.ts`）。
 */
const MIN_ADVISOR_TIMEOUT_SECONDS = 10;

export function readLoopAdvisorConfig(): LoopAdvisorSettings {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    enabled: c.get<boolean>('chat.loopAdvisor.enabled') === true,
    provider: normalizeEvaluatorProvider(
      c.get<string>('chat.loopAdvisor.provider') ?? DEFAULT_ADVISOR_PROVIDER,
    ),
    model: str(c, 'chat.loopAdvisor.model', 'auto'),
    // package.json の `minimum` は設定UIの検証にしか効かない。settings.json へ直接
    // `0` を書かれると毎ターン即時タイムアウトになり、Advisorが黙って無効になる
    // （issue #1009）。`everyNTurns` は `shouldAdvise` 側が下限を持つため、扱いを揃える
    timeoutSeconds: Math.max(
      MIN_ADVISOR_TIMEOUT_SECONDS,
      num(c, 'chat.loopAdvisor.timeoutSeconds', 120),
    ),
    everyNTurns: num(c, 'chat.loopAdvisor.everyNTurns', DEFAULT_ADVISOR_EVERY_N_TURNS),
  };
}

/**
 * ループのAdvisorを使うかを、ユーザー設定へ保存する（issue #994）。
 *
 * **書くのは `enabled` だけ。** 相談先（`provider` / `model`）はこの機能の既定値として
 * 会話と同じCLIの軽量モデル（`inherit` / `auto`）に寄せてあり、トグルからは触らない。切り替えのたびに設定を
 * 書き換えると、利用者が設定で指定した相談先を黙って上書きすることになる。
 */
export async function setLoopAdvisorEnabled(enabled: boolean): Promise<void> {
  await vscode.workspace
    .getConfiguration('agent')
    .update('chat.loopAdvisor.enabled', enabled, vscode.ConfigurationTarget.Global);
}

/**
 * 自動返信モード（Issue #1353）の設定を読む。
 *
 * `enabled` が決めるのは新規セッションの初期値だけで、以降のON/OFFはセッション単位
 * （`ChatState.autoReply`）に持つ。入力欄の「…」メニューのトグルはその一時的な上書きで、
 * ここへは書き戻さない（`readAutoHandoffEnabled` と同じ流儀）。
 */
export function readAutoReplyConfig(): AutoReplySettings {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    enabled: c.get<boolean>('chat.autoReply.enabled') === true,
    model: str(c, 'chat.autoReply.model', DEFAULT_AUTO_REPLY_MODEL),
    timeoutSeconds: num(c, 'chat.autoReply.timeoutSeconds', DEFAULT_AUTO_REPLY_TIMEOUT_SECONDS),
    maxTurns: num(c, 'chat.autoReply.maxTurns', DEFAULT_AUTO_REPLY_MAX_TURNS),
    retryCount: normalizeAutoReplyRetryCount(c.get<unknown>('chat.autoReply.retryCount')),
  };
}

/**
 * Reflexモード（issue #1455）の親スイッチ。OFFの間は、自動返信の判定・完了宣言の検証・
 * skill選択のどれも判定しない。各機能の`enabled`は、ONのときに一部だけ止めるためのキー。
 */
export function readReflexEnabled(): boolean {
  return vscode.workspace.getConfiguration('agent').get<boolean>('chat.reflex.enabled') === true;
}

/** Reflexモードの親スイッチを、ユーザー設定へ保存する。 */
export async function setReflexEnabled(enabled: boolean): Promise<void> {
  await vscode.workspace
    .getConfiguration('agent')
    .update('chat.reflex.enabled', enabled, vscode.ConfigurationTarget.Global);
}

/**
 * 自動返信モードに挟むReflex判定（Issue #1435）の設定を読む。閾値が0〜1の範囲外なら既定値に戻す。
 * `enabled`はReflexモードの親スイッチ（`readReflexEnabled`）がOFFなら常にfalse。
 * `reflexEnabled`はタブ単位で上書きした親スイッチの値（Issue #1505）。省略時はグローバル設定。
 */
export function readAutoReplyReflexConfig(
  reflexEnabled: boolean = readReflexEnabled(),
): AutoReplyReflexSettings {
  const c = vscode.workspace.getConfiguration('agent');
  const threshold = (key: string, fallback: number): number => reflexThreshold(c, key, fallback);
  return {
    enabled: reflexFeatureEnabled(reflexEnabled, c, 'chat.autoReply.reflex.enabled'),
    completionThreshold: threshold(
      'chat.autoReply.reflex.completionThreshold',
      DEFAULT_AUTO_REPLY_REFLEX_COMPLETION_THRESHOLD,
    ),
    answerThreshold: threshold(
      'chat.autoReply.reflex.answerThreshold',
      DEFAULT_AUTO_REPLY_REFLEX_ANSWER_THRESHOLD,
    ),
    dangerThreshold: threshold(
      'chat.autoReply.reflex.dangerThreshold',
      DEFAULT_AUTO_REPLY_REFLEX_DANGER_THRESHOLD,
    ),
  };
}

/**
 * 自動引き継ぎの区切り判定をReflexで行う設定（Issue #1707）を読む。閾値が0〜1の範囲外なら既定値に戻す。
 * `enabled`はReflexモードの親スイッチそのもの。OFFなら従来の分類器の判定を使う。
 * `reflexEnabled`はタブ単位で上書きした親スイッチの値（Issue #1505）。省略時はグローバル設定。
 */
export function readAutoHandoffReflexConfig(
  reflexEnabled: boolean = readReflexEnabled(),
): HandoffReflexSettings {
  const c = vscode.workspace.getConfiguration('agent');
  const threshold = (key: string, fallback: number): number => reflexThreshold(c, key, fallback);
  return {
    enabled: reflexEnabled,
    suggestThreshold: threshold(
      'autoHandoff.reflex.suggestThreshold',
      DEFAULT_HANDOFF_REFLEX_SUGGEST_THRESHOLD,
    ),
    readingThreshold: threshold(
      'autoHandoff.reflex.readingThreshold',
      DEFAULT_HANDOFF_REFLEX_READING_THRESHOLD,
    ),
    boundaryThreshold: threshold(
      'autoHandoff.reflex.boundaryThreshold',
      DEFAULT_HANDOFF_REFLEX_BOUNDARY_THRESHOLD,
    ),
  };
}

/**
 * 引き継ぎ先の受領をReflexで判定するとき（Issue #1840）に、受領とみなす確率の下限を読む。
 * 0〜1の範囲外なら既定値に戻す。
 */
export function readHandoffAcceptanceThreshold(): number {
  return reflexThreshold(
    vscode.workspace.getConfiguration('agent'),
    'autoHandoff.reflex.acceptanceThreshold',
    DEFAULT_HANDOFF_ACCEPTANCE_THRESHOLD,
  );
}

/**
 * 条件付きループの完了宣言の検証（issue #1447）の設定を読む。閾値が0〜1の範囲外なら既定値に戻す。
 * `enabled`はReflexモードの親スイッチ（`readReflexEnabled`）がOFFなら常にfalse。
 * `reflexEnabled`はタブ単位で上書きした親スイッチの値（Issue #1505）。省略時はグローバル設定。
 */
export function readLoopDoneCheckConfig(
  reflexEnabled: boolean = readReflexEnabled(),
): LoopDoneCheckSettings {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    enabled: reflexFeatureEnabled(reflexEnabled, c, 'chat.loopDoneCheck.enabled'),
    threshold: reflexThreshold(
      c,
      'chat.loopDoneCheck.threshold',
      DEFAULT_LOOP_DONE_CHECK_THRESHOLD,
    ),
  };
}

/**
 * 依頼に合うskillの選択（issue #1451）の設定を読む。閾値が0〜1の範囲外なら既定値に戻す。
 * `enabled`はReflexモードの親スイッチ（`readReflexEnabled`）がOFFなら常にfalse。
 * `reflexEnabled`はタブ単位で上書きした親スイッチの値（Issue #1505）。省略時はグローバル設定。
 */
export function readSkillSelectConfig(
  reflexEnabled: boolean = readReflexEnabled(),
): SkillSelectSettings {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    enabled: reflexFeatureEnabled(reflexEnabled, c, 'chat.skillSelect.enabled'),
    confirmBeforeSend: c.get<boolean>('chat.skillSelect.confirmBeforeSend', false),
    threshold: reflexThreshold(c, 'chat.skillSelect.threshold', DEFAULT_SKILL_SELECT_THRESHOLD),
  };
}

/** 既にワークスペースで指定された値は同じ場所に保存する。通常はユーザー設定に保存する。 */
export async function setSkillConfirmBeforeSend(enabled: boolean): Promise<void> {
  const config = vscode.workspace.getConfiguration('agent');
  const key = 'chat.skillSelect.confirmBeforeSend';
  const target =
    config.inspect<boolean>(key)?.workspaceValue === undefined
      ? vscode.ConfigurationTarget.Global
      : vscode.ConfigurationTarget.Workspace;
  await config.update(key, enabled, target);
}

const TASK_PROFILE_KEY = 'chat.taskProfile.enabled';

/** 作業の変わり目でmodelとeffortを自動で切り替えるか（Issue #2844）。Reflexの親スイッチとは別に働く。 */
export function readTaskProfileEnabled(): boolean {
  return vscode.workspace.getConfiguration('agent').get<boolean>(TASK_PROFILE_KEY) === true;
}

/** 既にワークスペースで指定された値は同じ場所に保存する。通常はユーザー設定に保存する。 */
export async function setTaskProfileEnabled(enabled: boolean): Promise<void> {
  const config = vscode.workspace.getConfiguration('agent');
  const target =
    config.inspect<boolean>(TASK_PROFILE_KEY)?.workspaceValue === undefined
      ? vscode.ConfigurationTarget.Global
      : vscode.ConfigurationTarget.Workspace;
  await config.update(TASK_PROFILE_KEY, enabled, target);
}

/**
 * 回答者判定（Issue #1708）の設定を読む。閾値が0〜1の範囲外なら既定値に戻す。
 * `enabled`はReflexモードの親スイッチ（`readReflexEnabled`）がOFFなら常にfalse。
 * `reflexEnabled`はタブ単位で上書きした親スイッチの値。省略時はグローバル設定。
 */
export function readAnswererJudgeConfig(
  reflexEnabled: boolean = readReflexEnabled(),
): AnswererJudgeSettings {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    enabled: reflexFeatureEnabled(reflexEnabled, c, 'chat.answererJudge.enabled'),
    threshold: reflexThreshold(c, 'chat.answererJudge.threshold', DEFAULT_ANSWERER_JUDGE_THRESHOLD),
  };
}

/**
 * 一文からゴール定義の下書きを作る準備ターンの設定を読む（issue #958）。
 *
 * 既定は有効。ただし走るのは**目的も受入基準も継続指示も空**のとき、つまり従来なら
 * 「入力してください」と弾いていた場合だけなので、既存のループの挙動は変わらない。
 */
export function readGoalDraftConfig(): GoalDraftSettings {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    enabled: c.get<boolean>('chat.loop.autoGoal.enabled') !== false,
    confirm: c.get<boolean>('chat.loop.autoGoal.confirm') !== false,
    provider: normalizeEvaluatorProvider(c.get<string>('chat.loop.autoGoal.provider')),
    model: str(c, 'chat.loop.autoGoal.model', 'auto'),
    timeoutSeconds: num(c, 'chat.loop.autoGoal.timeoutSeconds', 120),
  };
}

/** 未知の値は既定の `inherit`（会話と同じCLI）に倒す。 */
function normalizeEvaluatorProvider(value: string | undefined): GoalEvaluatorProviderSetting {
  return value === 'claude' || value === 'codex' ? value : 'inherit';
}

/** ターンの完了・承認待ちの通知（issue #286、design.md §14.55）。 */
export interface NotificationsConfig {
  /** 承認待ちになった直後、タブが見えていなければ通知を出すか（既定 `true`）。 */
  approvalPending: boolean;
  /** ターンが完了した直後、タブが見えていなければ通知を出すか（既定 `false`）。 */
  turnComplete: boolean;
}

/**
 * `agent.notifications.*` を読む（issue #286）。
 *
 * 通知の出し方の好みであり権限には関わらないため、`agent.chat.renderMarkdown` /
 * `agent.chat.sendOn`と同じ`window`スコープにしてある（`.vscode/settings.json`から
 * リポジトリ側が強制することはできないが、User設定・Workspace設定としては変えられる。
 * `machine`系スコープが必要なのは実行経路・権限に関わる設定だけで、通知はそれに
 * 当たらない）。
 */
export function readNotificationsConfig(): NotificationsConfig {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    approvalPending: c.get<boolean>('notifications.approvalPending') ?? true,
    turnComplete: c.get<boolean>('notifications.turnComplete') ?? false,
  };
}

/** 通知音（`agent.notifications.sound.*`、issue #1242）。 */
export interface NotificationSoundConfig {
  /** 音全体のオン・オフ（既定 `true`）。 */
  enabled: boolean;
  /** 会話が停止した（ターンが完了した）ときに鳴らすか（既定 `true`）。 */
  turnComplete: boolean;
  /** 承認待ち・質問で止まったときに鳴らすか（既定 `true`）。 */
  approvalPending: boolean;
  /** 自動引き継ぎ（Issue #1079）が発火したときに鳴らすか（既定 `true`）。 */
  handoff: boolean;
  /**
   * タブが見えているときは鳴らさないか（既定 `false`）。
   *
   * 通知（`agent.notifications.*`）は「見えていれば出さない」で固定だが、音は既定で
   * 見えていても鳴らす。タブを開いたまま別のウィンドウを見ている・席を外している間に
   * 気付きたい、というのが音を足す動機であり、可視性だけでは判定できないため。
   */
  onlyWhenHidden: boolean;
  /** 同梱音源の代わりに鳴らすWAVの絶対パス。空文字なら同梱音源を使う。 */
  turnCompleteFile: string;
  approvalPendingFile: string;
  handoffFile: string;
  /**
   * 再生コマンドの上書き。`${file}` を音源の実パスへ置換する。空文字なら
   * プラットフォーム別の候補から自動で探す（`src/util/soundPlayback.ts`）。
   */
  playerCommand: string;
}

/**
 * `agent.notifications.sound.*` を読む（issue #1242）。
 *
 * 音の好みであり権限には関わらないため、`readNotificationsConfig`と同じ`window`スコープ。
 */
export function readNotificationSoundConfig(): NotificationSoundConfig {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    enabled: c.get<boolean>('notifications.sound.enabled') !== false,
    turnComplete: c.get<boolean>('notifications.sound.turnComplete') !== false,
    approvalPending: c.get<boolean>('notifications.sound.approvalPending') !== false,
    handoff: c.get<boolean>('notifications.sound.handoff') !== false,
    onlyWhenHidden: c.get<boolean>('notifications.sound.onlyWhenHidden') === true,
    turnCompleteFile: str(c, 'notifications.sound.turnCompleteFile'),
    approvalPendingFile: str(c, 'notifications.sound.approvalPendingFile'),
    handoffFile: str(c, 'notifications.sound.handoffFile'),
    playerCommand: str(c, 'notifications.sound.playerCommand'),
  };
}

export interface SessionPresetsConfig {
  invalidFields?: Map<string, string[]>;
  presets: SessionPreset[];
  /** 検証で無視した項目の理由。呼び出し側（`extension.ts`）がログ・通知へ出す。 */
  warnings: string[];
}

/**
 * 名前付きセッションプリセット（`agent.sessionPresets`、issue #295、design.md §14.56）。
 *
 * `resource`スコープ（`.vscode/settings.json`から与えられる）のままにしてある。プリセット
 * 自体は権限を緩められない（`buildEffectivePresetConfig`が拡張機能側の現在の設定より
 * 緩い方向のapprovalMode/sandboxを無視する）ため、machineスコープに固定する必要が無い。
 *
 * 検証・クランプの実体は `src/sessionPresets.ts`（vscodeをimportしないロジック層）に
 * 切り出してあり、ここでは生値を渡すだけ。
 */
export function readSessionPresetsConfig(): SessionPresetsConfig {
  const c = vscode.workspace.getConfiguration('agent');
  return parseSessionPresets(c.get<unknown>('sessionPresets'));
}

/** package.jsonの`agent.localInference.contextLength`の`maximum`と同じ値。 */
const MAX_LOCAL_CONTEXT_LENGTH = 10_000_000;

/** ローカルの推論先の登録（`agent.localInference.endpoints`。Issue #2422）。検証は`src/localInference/endpoint.ts`。 */
export function readLocalInferenceEndpoints(): ParsedLocalInferenceEndpoints {
  const c = vscode.workspace.getConfiguration('agent');
  return parseLocalInferenceEndpoints(c.get<unknown>('localInference.endpoints'));
}

export interface LocalInferenceServerConfig {
  /** 空なら`ollama`をPATHから探す。 */
  ollamaPath: string;
  /** 文脈の上限（トークン）。`undefined`ならOllamaの既定に任せる。 */
  contextLength: number | undefined;
}

/** 拡張機能から起動する推論サーバーの設定（Issue #2435）。範囲外の値は未指定として扱う。 */
export function readLocalInferenceServerConfig(): LocalInferenceServerConfig {
  const c = vscode.workspace.getConfiguration('agent');
  const contextLength = positiveIntOr(
    c.get<unknown>('localInference.contextLength'),
    MAX_LOCAL_CONTEXT_LENGTH,
    0,
  );
  return {
    ollamaPath: str(c, 'localInference.ollamaPath').trim(),
    contextLength: contextLength === 0 ? undefined : contextLength,
  };
}

/** ワークフロー実行（design.md §16）の設定。 */
export interface WorkflowsConfig {
  /** 定義ファイルの置き場。ワークスペースフォルダ配下の相対パス（既定 `.agents/workflows`）。 */
  dir: string;
  /**
   * `autoApprove: true` を有効化できるか（machineスコープ）。無効なら、YAMLの指定に
   * 関わらず全ての承認を人へ回す（design.md §16.16）。`clampAutoApprove` の基準値。
   */
  allowAutoApprove: boolean;
  /**
   * `claude.permissionMode` が `bypassPermissions` のとき、ワークフローのClaudeタスクも
   * その設定のまま実行するか（machineスコープ、既定 false）。有効にすると `can_use_tool` が
   * 一切発行されず、危険判定（§16.7）が全て無効になる。無効なら `acceptEdits` へ読み替える
   * （design.md §16.16、issue #271・#278）。
   */
  allowClaudeBypassPermissions: boolean;
  /**
   * 実効 `autoApprove` のタスクの承認要求を、危険判定（§16.7）を通さず許可するか
   * （machineスコープ、既定 true。Issue #1694）。PRのmergeとリモートブランチの削除は、回答者判定で
   * オーケストレーターが決めてよいとされたときだけ許可し、それ以外は人へ回す（Issue #1771）。
   * オーケストレータモードの工程セッション（mergeCleanup以外の工程）と同じ基準にそろえる
   * （Issue #1656）。
   */
  fullAutoApprove: boolean;
  /**
   * ロードマップ（design.md §16.19）の出力先ディレクトリ。ワークスペースフォルダからの
   * 相対パス（既定 `docs/roadmap`）。`agent.workflows.dir` と同じく `machine-overridable`
   * （§16.16「成果の統合まわりの設定」）。出力先のパス自体であって実行するコマンドの選択には
   * 関わらないため、`agent.workflows.forge` / `finalMerge` ほど強い制限（`machine`固定）は要らない。
   */
  roadmapDir: string;
  /**
   * 「ロードマップIssueから生成」で候補にするIssueのラベル名（`agent.workflows.
   * roadmapIssueLabel`、既定 `roadmap`、Issue #1421）。比較は大文字小文字を区別しない。
   * 候補の絞り込みに使うだけで権限には関わらないため、`roadmapDir`と同じく
   * `machine-overridable`。前後の空白は除き、空になった場合は既定値へ戻す。
   */
  roadmapIssueLabel: string;
  /**
   * 疑似worktree（design.md §16.20）の複製から除外するディレクトリ名（`agent.workflows.
   * pseudoWorktreeExclude`。`machine-overridable`）。`package.json`の`contributes.
   * configuration`が定義を持ち、既定値は`pseudoWorktree.ts`の`DEFAULT_PSEUDO_WORKTREE_EXCLUDE`
   * とリテラルで一致させてある（値を変える場合は両方合わせて直すこと。同ファイルの
   * JSDoc参照）。
   */
  pseudoWorktreeExclude: readonly string[];
  /**
   * `pseudoWorktreeExclude` の検証で既定値へ丸めた理由（Issue #446）。丸めた事実を黙って
   * 落とさないための説明で、`readWorkflowsConfig` が警告通知も出す。呼び出し側が
   * ログへ流したい場合に使う（`readSessionPresetsConfig` の `warnings` と同じ役割）。
   * 問題が無ければ空配列。
   */
  pseudoWorktreeExcludeWarnings: readonly string[];
  /**
   * ホスト連携（design.md §16.18）で使うCLIの選択。`machine`スコープ（§16.16「成果の統合
   * まわりの設定」）。実行するコマンド（`gh` / `glab`）の選択にあたるため、`.vscode/settings.json`
   * からは変えられない。
   */
  forge: ForgeHostConfig;
  /**
   * 作るPR/MRの層（design.md §16.18）。`machine-overridable`。権限には関わらないため
   * `forge` / `finalMerge` ほど強い制限は要らない。
   */
  pullRequest: PullRequestLayerConfig;
  /**
   * 統合→mainのPR/MRを無人でマージするか（design.md §16.18・§16.26）。`machine`スコープ。
   * mainを書き換えるかどうかを決めるため、`.vscode/settings.json`からは変えられない。
   * 既定は`orchestrator`（統合PR/MR作成後、マージするかどうかをオーケストレーターへ問う）。
   */
  finalMerge: FinalMergeConfig;
  /**
   * タスク間メッセージング（design.md §16.21）の返信待ちの上限秒数
   * （`agent.workflows.replyTimeoutSec`、既定300秒、`machine-overridable`）。権限には
   * 関わらないため`forge`/`finalMerge`ほど強い制限は要らない。
   */
  replyTimeoutSec: number;
  /**
   * 衝突解決セッション（design.md §16.17「コンフリクト」）が承認待ちのまま止まってよい
   * 時間の上限秒数（`agent.workflows.mergeApprovalTimeoutSec`、既定3600秒、
   * `machine-overridable`、Issue #413 PR5）。権限には関わらないため`forge`/`finalMerge`
   * ほど強い制限は要らない。
   */
  mergeApprovalTimeoutSec: number;
  /**
   * 通常タスク（`live.tasks`）の承認待ち（`waitingApproval`）が止まってよい時間の
   * 上限秒数（`agent.workflows.taskApprovalTimeoutSec`、既定3600秒、
   * `machine-overridable`、Issue #579、design.md §16.39）。**`mergeApprovalTimeoutSec`
   * とは別のキー。** こちらは通常タスクが対象で、超えたら`failed`（理由:
   * `taskApprovalTimedOut`）にする（`mergeApprovalTimeoutSec`は衝突解決セッションが
   * 対象で`blocked`にする）。権限には関わらないため`forge`/`finalMerge`ほど強い
   * 制限は要らない。
   */
  taskApprovalTimeoutSec: number;
  /**
   * コンテキスト残量がこの割合（%）以下になったら、タスクの`onContextLow`
   * （`compact` / `split` / `none`）を実行する（`agent.workflows.contextLowPercent`、
   * 既定20、`machine-overridable`、Issue #1273、design.md §16.47）。
   *
   * **`agent.autoHandoff.thresholdPercent`とは別のキー。** あちらは人が見ているチャットの
   * 自動引き継ぎ用で、こちらは無人実行のタスク用。既定値は揃えてあるが、片方を緩めたときに
   * もう片方まで動きが変わる形にしない。権限には関わらないため`forge`/`finalMerge`ほど
   * 強い制限は要らない。
   */
  contextLowPercent: number;
  /**
   * 最終マージ（`finalMerge: orchestrator`）で、統合PR/MR作成後にオーケストレーターが
   * `decide_final_merge`で応答するのを待つ時間の上限秒数（`agent.workflows.
   * finalMergeDecisionTimeoutSec`、既定900秒、`machine-overridable`、design.md §16.26）。
   * 超えたら応答が無かったものとして自動的に`hold`へ倒す（判断を待って無限に止まらない。
   * design.md §16.26の受入基準）。`finalMerge: confirm`（人の承認待ち）には効かない
   * （人はいつ確認するか分からないため、待ち時間の上限を切って自動`hold`にする理由が無い）。
   * 権限には関わらないため`forge`/`finalMerge`ほど強い制限は要らない。
   */
  finalMergeDecisionTimeoutSec: number;
  /**
   * CIチェックの完了を待つ時間の上限秒数（`agent.workflows.ciWaitTimeoutSec`、既定1800秒、
   * `machine-overridable`、design.md §16.36）。統合PR/MRをマージする前にCIの完了を待ち、
   * 超えたら赤（CI失敗）と同じ扱いでタスクを失敗として確定する。CIが1件も設定されていない
   * リポジトリでは待たずに即マージする（チェックが0件なのと赤なのを取り違えない）。
   */
  ciWaitTimeoutSec: number;
  /**
   * マージが「baseの最新でない」ことで拒否されたときの取り込み直し（`gh pr update-branch` /
   * `glab mr rebase`）の最大リトライ回数（`agent.workflows.ciUpdateBranchMaxRetries`、
   * 既定2、`machine-overridable`、design.md §16.36）。取り込み直すたびにCIの完了を
   * 待ち直してから再度マージを試みる。上限を超えたら失敗として確定する。
   */
  ciUpdateBranchMaxRetries: number;
  /**
   * 統合PR/MRのレビューコメントを取得する間隔（秒）（`agent.workflows.
   * reviewCommentPollIntervalSec`、既定600秒、`machine-overridable`、design.md §16.30、
   * roadmap W5、Issue #339）。統合PR/MRを作成できた実行だけが対象。0にすると取得しない
   * （既定は控えめに置き、APIを叩き続けない設計判断。Issue #339）。権限には関わらないため
   * `forge`/`finalMerge`ほど強い制限は要らない。
   */
  reviewCommentPollIntervalSec: number;
  /**
   * 走行中のタスクの変更ファイルを実測する間隔（秒）（`agent.workflows.overlapCheckIntervalSec`、
   * 既定30秒、Issue #1469）。ターンの確定時には常に測る。0にすると周期では測らない。
   */
  overlapCheckIntervalSec: number;
  /**
   * 変更ファイルの交差の判定から外すパス（`agent.workflows.overlapIgnore`、Issue #1469）。
   * リポジトリ相対。`/`で終わる要素はその配下すべてに一致し、それ以外は完全一致する。
   */
  overlapIgnore: readonly string[];
  /**
   * 走行中のタスクの分割をオーケストレーターへ提案する閾値（Issue #1508）。
   * `agent.workflows.splitSuggestFileCount`（既定15）・`splitSuggestLineCount`（既定800）・
   * `splitSuggestTurnCount`（既定10）。0の指標は判定に使わない。
   */
  splitSuggestThresholds: SplitSuggestThresholds;
  /**
   * オーケストレーターが`ask_user`（design.md §16.33、Issue #583）を1つのrunで呼べる回数の
   * 上限（`agent.workflows.maxAskUserPerRun`、既定3、`machine-overridable`）。方針1
   * 「確認は最低限」を仕組みで担保する唯一の機械的な手段。上限に達した以降の`ask_user`は
   * 拒否される（`OrchestratorControlPort.askUser`）。権限には関わらないため
   * `forge`/`finalMerge`ほど強い制限は要らない。
   */
  maxAskUserPerRun: number;
  /**
   * リロード・WSL再起動等からの復元後、条件を満たせば自動的に再開するか
   * （`agent.workflows.autoResume`、既定`true`、`machine-overridable`、design.md §16.35、
   * roadmap W10、Issue #584）。`false`にすると従来どおり人がViewから手動で再実行するまで
   * 再開しない。権限には関わらず、既に人が承認済み・実行中だった作業を続けるだけの
   * 挙動のため`forge`/`finalMerge`ほど強い制限は要らない。
   */
  autoResume: boolean;
  /**
   * 自動再開を試みる回数の上限（`agent.workflows.maxAutoResumeAttempts`、既定3、
   * `machine-overridable`、design.md §16.35、roadmap W10、Issue #584）。同じrunが
   * クラッシュと自動再開を繰り返し続けるのを止めるための値で、`maxAskUserPerRun`と
   * 同じく権限には関わらない調整値のため強い制限は要らない。
   */
  maxAutoResumeAttempts: number;
  /**
   * オーケストレーターがbusyのまま状態の変化を返さなくなってから、応答なしとみなして
   * 立て直すまでの秒数（`agent.workflows.orchestratorUnresponsiveSec`、既定900、0で判定しない、
   * `machine-overridable`、Issue #1513）。
   */
  orchestratorUnresponsiveSec: number;
  /**
   * 1つのrunでオーケストレーターを立て直す回数の上限（`agent.workflows.maxOrchestratorRespawns`、
   * 既定3、0で立て直さない、`machine-overridable`、Issue #1513）。
   */
  maxOrchestratorRespawns: number;
  /**
   * タスクブランチの命名方式（design.md §16.6「ブランチの命名方式」）。`machine-overridable`。
   * ブランチ名の形を決めるだけで、push先も権限も変えないため`forge`/`finalMerge`ほど
   * 強い制限は要らない。
   */
  branchNaming: BranchNaming;
  /**
   * ループの停滞判定（design.md §16.27、Issue #336）で「同じ応答が連続したら停滞とみなす」
   * しきい値（`agent.workflows.stallRepeatCount`、既定4、`machine-overridable`）。
   * 権限には関わらず、大きくするほど検知が遅く（誤検知しにくく）なるだけの調整値のため
   * `forge`/`finalMerge`ほど強い制限は要らない。`loop/loopController.ts`はvscodeに
   * 依存しないため、この値は`LoopController`を組み立てる`view/chatView.ts` /
   * `view/claudeChatView.ts`側で読み、コンストラクタへ渡す。
   */
  stallRepeatCount: number;
  /**
   * PR/MRをDraftとして作り、統合ブランチへのマージが済んでからreadyへ切り替えるか
   * （design.md §16.18「Draftとして作る」）。`machine-overridable`。有効にするほうが
   * 「人の確認を挟む」側へ倒れるため、`forge`/`finalMerge`ほど強い制限は要らない。
   */
  draftPullRequest: boolean;
  /**
   * タスクの開始時にIssueを起票し、PR本文から参照するか（`agent.workflows.createTaskIssue`、
   * design.md §16.31、roadmap W6、Issue #596）。既定`false`（既存の`per-task`の挙動を
   * 変えないため）。`pullRequest`が`per-task`のときだけ効く（`none`/`integration`では
   * タスクのPR/MR自体を作らないため起票もしない）。`machine-overridable`。起票に使う
   * コマンド（`gh`/`glab`）自体の選択は`forge`（machine固定）が既に縛っているため、
   * この設定自体はmachine固定にしなくてよい。
   */
  createTaskIssue: boolean;
  /**
   * タスクのPR/MRを作った後、ローカルマージの前に読み取り専用の別セッションでレビューさせ
   * るか（`agent.workflows.reviewTaskPullRequest`、design.md §16.31、roadmap W6、
   * Issue #596）。既定`false`。forgeの「人のレビューを待つ」方式ではなく、
   * `reviewWorkflowPlan`（design.md §16.28）と同じ「別のエージェントセッションを立てて
   * 読み取り専用でレビューさせる」方式を採る。結果は警告として記録するだけでマージは
   * ブロックしない。`createTaskIssue`と同じく`pullRequest`が`per-task`のときだけ効く。
   * `machine-overridable`。
   */
  reviewTaskPullRequest: boolean;
}

const DEFAULT_WORKFLOWS_DIR = '.agents/workflows';
const DEFAULT_ROADMAP_DIR = 'docs/roadmap';
const DEFAULT_ROADMAP_ISSUE_LABEL = 'roadmap';

/**
 * `agent.workflows.dir` の値として安全か。絶対パス、または `..` セグメントを含む値は拒否する。
 *
 * このキーは `resource` スコープ（`.vscode/settings.json` から上書きできる）のままにしてある。
 * マルチルートで「ワークスペースフォルダごとに置き場を変えたい」需要が自然にあり、
 * `machine` へ固定するとその用途を潰すため。ただし `resource` スコープはリポジトリ側の
 * 設定ファイルから差し替えられる以上、`..` を含む値でワークスペースフォルダの外を
 * 探索対象に混ぜられる余地は塞ぐ（レビュー指摘: warning）。
 */
function isSafeRelativeDir(value: string): boolean {
  if (value.trim() === '') {
    return false;
  }
  if (path.isAbsolute(value)) {
    return false;
  }
  return !value.split(/[\\/]/u).includes('..');
}

/** 設定キーの表示名。警告文へそのまま埋める。 */
const PSEUDO_WORKTREE_EXCLUDE_KEY = 'agent.workflows.pseudoWorktreeExclude';

/**
 * `pseudoWorktreeExclude` の要素として受け付けられない値なら、その理由を返す（Issue #446）。
 *
 * `isExcludedPath`（`pseudoWorktree.ts`）は「相対パスのどこかのセグメントが `exclude` の
 * いずれかと一致すれば除外」で判定する。つまりここへ入れた名前は、複製・一覧・スナップショット
 * （`cloneWorkspace` / `listFiles` / `takeSnapshot`）の全経路で「無かったこと」になる。
 * このキーは `machine-overridable` でワークスペースの `.vscode/settings.json` から
 * 上書きできるため、値の中身を検証しないと走査の対象範囲をリポジトリ側の設定から
 * 静かに変えられる。
 *
 * 拒否するのは2種類。
 *
 * 1. `.git` をセグメントとして含む値。gitの実体を走査から外させないため。判定は
 *    `escalation.ts` の `hasGitSegment` を共有し（`.GIT` 等の亜種も同じ扱い）、
 *    `.git` 判定のロジックをここへ複製しない。
 * 2. パス区切りを含む値・絶対パス。`isExcludedPath` はセグメント単位の完全一致なので、
 *    区切りを含む値はそもそもどのセグメントとも一致しえない（＝設定として無意味）。
 *    黙って効かないままにせず拒否して知らせる。
 * 3. `..`・`.` 自体。`isSafeRelativeDir` が `..` セグメントを明示的に拒否しているのと
 *    非対称にしないための姉妹ガード（`listFiles` が返すセグメントに現状 `..` / `.` は
 *    現れないため実害は無いが、バリデーションとしての体裁は揃えておく）。
 */
function pseudoWorktreeExcludeRejection(entry: string): string | undefined {
  if (hasGitSegment(entry)) {
    return '`.git` を指す値は走査の対象範囲を変えるため';
  }
  if (path.isAbsolute(entry) || /[\\/]/u.test(entry)) {
    return 'パス区切り・絶対パスを含む値はセグメント名と一致しえず設定として効かないため';
  }
  if (entry === '..' || entry === '.') {
    return '`..`・`.` はディレクトリ名として意味を持たないため';
  }
  return undefined;
}

interface PseudoWorktreeExcludeResult {
  exclude: readonly string[];
  /** 既定値へ丸めた理由（丸めていなければ空配列）。 */
  warnings: readonly string[];
}

/**
 * `agent.workflows.pseudoWorktreeExclude` の生値を安全な配列へ丸める。文字列の配列でない、
 * 空文字を含む要素がある、または `pseudoWorktreeExcludeRejection` が拒否する要素を1つでも
 * 含むなら、既定値（`DEFAULT_PSEUDO_WORKTREE_EXCLUDE`）へ丸ごと戻す
 * （`isSafeRelativeDir`と同じ「壊れた設定値は既定へ丸める」方針。一部の要素だけ落とすと
 * 「半分だけ効いている」中途半端な状態になり、利用者が気づきにくいため）。
 *
 * 丸めたときは理由を `warnings` へ入れて返す。黙って落とすと設定が無視されたことに
 * 気づけない（Issue #380 の「黙って0件成功にすると気づけない」と同じ教訓）。
 */
function normalizePseudoWorktreeExclude(value: unknown): PseudoWorktreeExcludeResult {
  const fallback = (warnings: readonly string[] = []): PseudoWorktreeExcludeResult => ({
    exclude: DEFAULT_PSEUDO_WORKTREE_EXCLUDE,
    warnings,
  });
  // 未設定（`package.json` の既定が引かれない経路。テストの設定モックなど）は
  // 「壊れた設定」ではないため警告を出さずに既定値を使う
  if (value === undefined || value === null) {
    return fallback();
  }
  if (!Array.isArray(value)) {
    return fallback([
      `${PSEUDO_WORKTREE_EXCLUDE_KEY} が文字列の配列でないため既定値へ戻しました。`,
    ]);
  }
  // 空判定だけでなく格納する値もトリムする。トリムせず生の値を残すと、前後に空白が
  // 付いた値（例 " .git "）が `hasGitSegment` の完全一致にも区切り文字判定にも掛からず
  // 素通りしてしまう（レビュー指摘: low）。
  const entries = value
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter((v) => v !== '');
  if (entries.length !== value.length || entries.length === 0) {
    return fallback([
      `${PSEUDO_WORKTREE_EXCLUDE_KEY} に文字列でない要素・空文字が含まれる、または空配列のため既定値へ戻しました。`,
    ]);
  }
  const warnings = entries.flatMap((entry) => {
    const reason = pseudoWorktreeExcludeRejection(entry);
    return reason === undefined
      ? []
      : [
          `${PSEUDO_WORKTREE_EXCLUDE_KEY} の値 "${sanitizeForLog(entry)}" は使えないため、設定全体を既定値へ戻しました（${reason}）。`,
        ];
  });
  return warnings.length > 0 ? fallback(warnings) : { exclude: entries, warnings: [] };
}

/**
 * 直前に通知した `pseudoWorktreeExclude` の警告文。`readWorkflowsConfig` は設定を読むたびに
 * 呼ばれるため、同じ内容の通知を繰り返さないための重複除け。設定を直せば `undefined` へ戻り、
 * 再び壊れた値を入れれば改めて通知される。
 */
let lastPseudoWorktreeExcludeWarning: string | undefined;

/**
 * テスト専用: `lastPseudoWorktreeExcludeWarning` をリセットする。
 *
 * モジュールスコープの状態のためテストから直接書き換えられず、リセットしないと
 * 「同じ不正値を検証するテストが2つあると、後勝ちの1つは重複除けで警告0件になる」
 * という実行順依存が生まれる（レビュー指摘: medium）。`test/unit/config.test.ts` の
 * `beforeEach` から呼ぶ。本体コードから呼んではならない。
 */
export function __resetPseudoWorktreeExcludeWarningForTestOnly(): void {
  lastPseudoWorktreeExcludeWarning = undefined;
}

/** 検証で弾いた設定を人へ見せる（通知＝設定を書いた本人が気づける唯一の場所）。 */
function notifyPseudoWorktreeExcludeWarnings(warnings: readonly string[]): void {
  const message = warnings.join(' / ');
  if (message === '') {
    lastPseudoWorktreeExcludeWarning = undefined;
    return;
  }
  if (message === lastPseudoWorktreeExcludeWarning) {
    return;
  }
  lastPseudoWorktreeExcludeWarning = message;
  void vscode.window.showWarningMessage(message);
}

/**
 * 型の合わない権限設定について通知済みのキー。`readWorkflowsConfig` は設定を読むたびに
 * 呼ばれるため、同じキーの通知を繰り返さないための重複除け。設定を直せば外れ、再び壊れた
 * 値を入れれば改めて通知される。
 */
const warnedPermissionFlagKeys = new Set<string>();

/**
 * テスト専用: `warnedPermissionFlagKeys` をリセットする。`test/unit/config.test.ts` の
 * `beforeEach` から呼ぶ。本体コードから呼んではならない。
 */
export function __resetPermissionFlagWarningForTestOnly(): void {
  warnedPermissionFlagKeys.clear();
}

/**
 * 権限を広げる側の真偽値設定を読む（Issue #1105）。`true` のときだけ有効にし、`false`と
 * 型の合わない値は無効として扱う。未設定は`fallback`（既定 false）を返す。
 *
 * `c.get<boolean>() ?? false` は実行時の型を確かめない。設定読取りが文字列 `"false"` の
 * ような値を返すと真として扱われ、`clampAutoApprove` の抑止や `bypassPermissions` の
 * 読み替えが効かなくなる。package.json の JSON Schema（`type: boolean`）はVSCodeの設定UI
 * を通した入力しか守らないため、ここで `=== true` に限定する。型の合わない値は無効化した
 * うえで通知し、設定を書いた本人が気づけるようにする。
 */
function permissionFlag(c: vscode.WorkspaceConfiguration, key: string, fallback = false): boolean {
  const v = c.get<unknown>(key);
  if (v === undefined) {
    warnedPermissionFlagKeys.delete(key);
    return fallback;
  }
  if (typeof v === 'boolean') {
    warnedPermissionFlagKeys.delete(key);
    return v;
  }
  if (!warnedPermissionFlagKeys.has(key)) {
    warnedPermissionFlagKeys.add(key);
    void vscode.window.showWarningMessage(
      `agent.${key} は真偽値ではないため無効（false）として扱います（値の型: ${typeof v}）`,
    );
  }
  return false;
}

/**
 * 通常の会話どうしがメッセージをやり取りできるようにするか（Issue #1305）。
 *
 * 有効にすると、会話を開くたびにメッセージング用のMCPサーバが1つCLIへ渡る。ツール定義の
 * 分だけ各ターンの入力が増えるため、要らない利用者が切れるようにしておく。既定は有効。
 */
export function readSessionMessagingEnabled(): boolean {
  return vscode.workspace.getConfiguration('agent').get<boolean>('sessions.messaging') !== false;
}

/**
 * エージェントが議題と送信上限を渡したWebGPTとの議論を、確認なしで始めるか（Issue #2732）。
 * 既定は`true`。`false`なら毎回モーダルと入力欄で確かめる。
 */
export function readWebGptAutoStart(): boolean {
  return vscode.workspace.getConfiguration('agent.webGpt').get<boolean>('autoStart') !== false;
}

/** ChatGPT（Web）での画像生成の許可方法。 */
export type WebGptImageGenerationMode = 'ask' | 'always' | 'off';

/**
 * ChatGPT（Web）で画像を生成するMCPサーバ（Issue #1901）の使い方。既定は`always`（会話へ渡し、
 * 呼ばれたら確かめずに生成する）。ChatGPTに触るのは呼ばれたときだけ。`ask`は呼ばれるたびに確かめる。
 */
export function readWebGptImageGenerationMode(): WebGptImageGenerationMode {
  const value = vscode.workspace
    .getConfiguration('agent.webGpt')
    .get<string>('imageGeneration.mode');
  return value === 'ask' || value === 'off' ? value : 'always';
}

/**
 * CLIへ送る本文のトークン量を出力パネルへ記録するか（Issue #1320）。
 *
 * 実行契約（`formatTaskExecutionContract`）がCLI側の会話履歴に積み上がるのかを実測する
 * ための計測。有効にしても送信内容は変えない。1ターンごとにセッションの記録ファイルを
 * 読み直す分だけ処理が増えるため、既定は無効。
 */
export function readPromptMetricsEnabled(): boolean {
  return (
    vscode.workspace
      .getConfiguration('agent')
      .get<boolean>('orchestrator.promptMetrics.enabled') === true
  );
}

/**
 * 通常チャットの会話の区切りと選別（Issue #2123）。値の検証は`retrospectiveMetrics/chat.ts`の
 * `normalizeChatRetrospectiveSettings`が行うため、ここでは型を問わず生の値を返す。
 */
export function readChatRetrospectiveSettingsRaw(): { minTurns: unknown; idleMinutes: unknown } {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    minTurns: c.get<unknown>('orchestrator.selfImprove.chatMinTurns'),
    idleMinutes: c.get<unknown>('orchestrator.selfImprove.chatIdleMinutes'),
  };
}

/**
 * 自律改善の予算（Issue #2084）。値の検証は`selfImproveBudget.ts`の`normalizeConfig`が行うため、
 * ここでは型を問わず生の値を返す。
 */
export function readSelfImproveBudgetRaw(): {
  maxPerWeek: unknown;
  weeklyUsageThresholdPct: unknown;
} {
  const c = vscode.workspace.getConfiguration('agent');
  return {
    maxPerWeek: c.get<unknown>('orchestrator.selfImprove.maxPerWeek'),
    weeklyUsageThresholdPct: c.get<unknown>('orchestrator.selfImprove.weeklyUsageThresholdPct'),
  };
}

/**
 * 自律改善の振り返りの対象にするrun種別（Issue #2120）。値の検証は`runSummary.ts`の
 * `normalizeRetrospectiveSources`が行うため、ここでは型を問わず生の値を返す。
 */
export function readSelfImproveSourcesRaw(): unknown {
  return vscode.workspace
    .getConfiguration('agent')
    .get<unknown>('orchestrator.selfImprove.sources');
}

/**
 * plugin向けの改善の起票先（Issue #2089）。`repo`が空なら起票しない。`syncedCommitFile`は
 * `~/.claude`へ同期済みのpluginのcommitを書いたファイル（空なら同期の状態は「確かめられない」）。
 */
export function readPluginRoadmapSettings(): { repo: string; syncedCommitFile: string } {
  const c = vscode.workspace.getConfiguration('agent');
  const str = (key: string): string => {
    const v = c.get<unknown>(key);
    return typeof v === 'string' ? v.trim() : '';
  };
  return {
    repo: str('orchestrator.selfImprove.pluginRepo'),
    syncedCommitFile: str('orchestrator.selfImprove.pluginSyncedCommitFile'),
  };
}

/**
 * メッセージング用MCPツールの実利用率を出力パネルへ記録するか（Issue #1324）。
 *
 * 30個近いツールのうち実際に呼ばれているのはどれかを実測し、接続種別・フェーズごとの
 * allowlist（受入基準2）を決める材料にするための計測。有効にしてもツールの見え方・
 * 呼び出しの結果は変わらない。run終了時に接続ごとへ1行出すだけだが、常用は想定して
 * いないため既定は無効。`promptMetrics.enabled`とは責務が異なるため相乗りしない。
 */
export function readToolUsageMetricsEnabled(): boolean {
  return (
    vscode.workspace
      .getConfiguration('agent')
      .get<boolean>('orchestrator.toolUsageMetrics.enabled') === true
  );
}

export function readWorkflowsConfig(): WorkflowsConfig {
  const c = vscode.workspace.getConfiguration('agent');
  const rawDir = str(c, 'workflows.dir', DEFAULT_WORKFLOWS_DIR);
  const rawRoadmapDir = str(c, 'workflows.roadmapDir', DEFAULT_ROADMAP_DIR);
  const pseudoWorktreeExclude = normalizePseudoWorktreeExclude(
    c.get<unknown>('workflows.pseudoWorktreeExclude'),
  );
  notifyPseudoWorktreeExcludeWarnings(pseudoWorktreeExclude.warnings);
  return {
    dir: isSafeRelativeDir(rawDir) ? rawDir : DEFAULT_WORKFLOWS_DIR,
    allowAutoApprove: permissionFlag(c, 'workflows.allowAutoApprove'),
    allowClaudeBypassPermissions: permissionFlag(c, 'workflows.allowClaudeBypassPermissions'),
    // 既定は有効（Issue #1694）。package.jsonの既定値と合わせる
    fullAutoApprove: permissionFlag(c, 'workflows.fullAutoApprove', true),
    roadmapDir: isSafeRelativeDir(rawRoadmapDir) ? rawRoadmapDir : DEFAULT_ROADMAP_DIR,
    roadmapIssueLabel:
      str(c, 'workflows.roadmapIssueLabel', DEFAULT_ROADMAP_ISSUE_LABEL).trim() ||
      DEFAULT_ROADMAP_ISSUE_LABEL,
    pseudoWorktreeExclude: pseudoWorktreeExclude.exclude,
    pseudoWorktreeExcludeWarnings: pseudoWorktreeExclude.warnings,
    forge: normalizeForgeHostConfig(str(c, 'workflows.forge', 'auto')),
    pullRequest: normalizePullRequestLayerConfig(str(c, 'workflows.pullRequest', 'per-task')),
    finalMerge: normalizeFinalMergeConfig(str(c, 'workflows.finalMerge', 'orchestrator')),
    replyTimeoutSec: normalizeReplyTimeoutSec(c.get<unknown>('workflows.replyTimeoutSec')),
    mergeApprovalTimeoutSec: normalizeMergeApprovalTimeoutSec(
      c.get<unknown>('workflows.mergeApprovalTimeoutSec'),
    ),
    taskApprovalTimeoutSec: normalizeTaskApprovalTimeoutSec(
      c.get<unknown>('workflows.taskApprovalTimeoutSec'),
    ),
    contextLowPercent: normalizeContextLowPercent(c.get<unknown>('workflows.contextLowPercent')),
    finalMergeDecisionTimeoutSec: normalizeFinalMergeDecisionTimeoutSec(
      c.get<unknown>('workflows.finalMergeDecisionTimeoutSec'),
    ),
    branchNaming: normalizeBranchNaming(str(c, 'workflows.branchNaming', 'wf')),
    draftPullRequest: c.get<boolean>('workflows.draftPullRequest') ?? false,
    createTaskIssue: c.get<boolean>('workflows.createTaskIssue') ?? false,
    reviewTaskPullRequest: c.get<boolean>('workflows.reviewTaskPullRequest') ?? false,
    stallRepeatCount: normalizeStallRepeatCount(c.get<unknown>('workflows.stallRepeatCount')),
    ciWaitTimeoutSec: normalizeCiWaitTimeoutSec(c.get<unknown>('workflows.ciWaitTimeoutSec')),
    ciUpdateBranchMaxRetries: normalizeCiUpdateBranchMaxRetries(
      c.get<unknown>('workflows.ciUpdateBranchMaxRetries'),
    ),
    reviewCommentPollIntervalSec: normalizeReviewCommentPollIntervalSec(
      c.get<unknown>('workflows.reviewCommentPollIntervalSec'),
    ),
    overlapCheckIntervalSec: normalizeOverlapCheckIntervalSec(
      c.get<unknown>('workflows.overlapCheckIntervalSec'),
    ),
    overlapIgnore: normalizeOverlapIgnore(c.get<unknown>('workflows.overlapIgnore')),
    splitSuggestThresholds: {
      fileCount: normalizeSplitSuggestThreshold(
        c.get<unknown>('workflows.splitSuggestFileCount'),
        DEFAULT_SPLIT_SUGGEST_FILE_COUNT,
      ),
      lineCount: normalizeSplitSuggestThreshold(
        c.get<unknown>('workflows.splitSuggestLineCount'),
        DEFAULT_SPLIT_SUGGEST_LINE_COUNT,
      ),
      turnCount: normalizeSplitSuggestThreshold(
        c.get<unknown>('workflows.splitSuggestTurnCount'),
        DEFAULT_SPLIT_SUGGEST_TURN_COUNT,
      ),
    },
    maxAskUserPerRun: normalizeMaxAskUserPerRun(c.get<unknown>('workflows.maxAskUserPerRun')),
    autoResume: c.get<boolean>('workflows.autoResume') ?? DEFAULT_AUTO_RESUME,
    maxAutoResumeAttempts: normalizeMaxAutoResumeAttempts(
      c.get<unknown>('workflows.maxAutoResumeAttempts'),
    ),
    orchestratorUnresponsiveSec: normalizeOrchestratorUnresponsiveSec(
      c.get<unknown>('workflows.orchestratorUnresponsiveSec'),
    ),
    maxOrchestratorRespawns: normalizeMaxOrchestratorRespawns(
      c.get<unknown>('workflows.maxOrchestratorRespawns'),
    ),
  };
}

/**
 * 秒単位のタイムアウト設定として許容する最大値。Node.jsの`setTimeout`は遅延が
 * 32bit符号付き整数の上限（2147483647ms、約24.8日）を超えると1msへ丸めて
 * 即座に発火する仕様のため、ms換算で32bit上限に収まる`2147483`秒
 * （約24.8日）を上限とする。これを超える値を許すと「実質無効化したい」意図で
 * 大きな値を設定した利用者が、承認待ち・返信待ちに入った直後に即時停止される
 * という正反対の挙動になる（`package.json`の`maximum`と揃える）。
 */
const MAX_TIMEOUT_SEC = 2147483;

/**
 * `agent.workflows.replyTimeoutSec` の生値を安全な秒数へ丸める。`package.json`の
 * `minimum: 1` / `maximum: 2147483` を実行時にも守る（設定ファイルを直接書き換えた
 * 場合など、VSCode側のバリデーションを経由しない値が渡りうるため）。数値でない、
 * 1未満、または`MAX_TIMEOUT_SEC`を超える値は既定値（`DEFAULT_REPLY_TIMEOUT_SEC`）へ
 * 丸める（`isSafeRelativeDir`と同じ「壊れた設定値は既定へ丸める」方針。上限超過も
 * 下限割れと同じ「範囲外は既定へ」で揃え、`MAX_TIMEOUT_SEC`へのクランプはしない。
 * クランプすると`setTimeout`の丸め挙動を知らない利用者には「指定値のまま動いている」
 * ように見えてしまうため）。
 */
function normalizeReplyTimeoutSec(value: unknown): number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 1 &&
    value <= MAX_TIMEOUT_SEC
    ? Math.floor(value)
    : DEFAULT_REPLY_TIMEOUT_SEC;
}

/**
 * `agent.workflows.mergeApprovalTimeoutSec` の生値を安全な秒数へ丸める
 * （`normalizeReplyTimeoutSec` と同じ方針。Issue #413 PR5・PR6）。
 */
function normalizeMergeApprovalTimeoutSec(value: unknown): number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 1 &&
    value <= MAX_TIMEOUT_SEC
    ? Math.floor(value)
    : DEFAULT_MERGE_APPROVAL_TIMEOUT_SEC;
}

/**
 * `agent.workflows.contextLowPercent` の生値を安全な割合へ丸める（Issue #1273）。
 *
 * `package.json`の`minimum: 1` / `maximum: 99`を実行時にも守る。0を許さないのは、
 * 0%は「もう何も入らない」で、そこから圧縮・分割を始めても手遅れなため。100を許さないのは
 * 開始直後から常に発火してしまうため。範囲外・非数値は既定値へ丸める
 * （`normalizeReplyTimeoutSec`と同じ「壊れた設定値は既定へ」方針）。
 */
function normalizeContextLowPercent(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 99
    ? Math.floor(value)
    : DEFAULT_CONTEXT_LOW_PERCENT;
}

/**
 * `agent.workflows.taskApprovalTimeoutSec` の生値を安全な秒数へ丸める
 * （`normalizeMergeApprovalTimeoutSec` と同じ方針。Issue #579、design.md §16.39）。
 */
function normalizeTaskApprovalTimeoutSec(value: unknown): number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 1 &&
    value <= MAX_TIMEOUT_SEC
    ? Math.floor(value)
    : DEFAULT_TASK_APPROVAL_TIMEOUT_SEC;
}

/**
 * `agent.workflows.finalMergeDecisionTimeoutSec` の生値を安全な秒数へ丸める
 * （`normalizeMergeApprovalTimeoutSec` と同じ方針。design.md §16.26）。
 */
function normalizeFinalMergeDecisionTimeoutSec(value: unknown): number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 1 &&
    value <= MAX_TIMEOUT_SEC
    ? Math.floor(value)
    : DEFAULT_FINAL_MERGE_DECISION_TIMEOUT_SEC;
}

/**
 * `agent.workflows.ciWaitTimeoutSec` の生値を安全な秒数へ丸める
 * （`normalizeFinalMergeDecisionTimeoutSec` と同じ方針。design.md §16.36）。
 */
function normalizeCiWaitTimeoutSec(value: unknown): number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 1 &&
    value <= MAX_TIMEOUT_SEC
    ? Math.floor(value)
    : DEFAULT_CI_WAIT_TIMEOUT_SEC;
}

/**
 * `agent.workflows.ciUpdateBranchMaxRetries` の生値を安全な回数へ丸める。0以上の整数のみ
 * 受け付ける（0は「取り込み直しをしない＝初回のマージ失敗を即座に失敗として確定する」の意で
 * 有効な値。既定値へ丸めるのは非数値・負値・非整数のときだけ）。上限は`PUSH_BRANCH_MAX_ATTEMPTS`
 * のような小さな回数を想定する処理系のため、際限なく大きい値でリトライが無限に近くなるのを
 * 防ぐ目安として100を上限にする。
 */
function normalizeCiUpdateBranchMaxRetries(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100
    ? value
    : DEFAULT_CI_UPDATE_BRANCH_MAX_RETRIES;
}

/**
 * `agent.workflows.reviewCommentPollIntervalSec` の生値を安全な秒数へ丸める（design.md
 * §16.30、Issue #339）。`normalizeCiUpdateBranchMaxRetries`と同じく0を有効な値として許す
 * （0は「取得しない」の意）。`normalizeCiWaitTimeoutSec`等と異なり下限を1にしないのは、
 * 0が「無効化」という積極的な意味を持つ値のため（`ciUpdateBranchMaxRetries`と同じ理由）。
 * 非数値・非整数・負値・`MAX_TIMEOUT_SEC`超過はいずれも既定値
 * （`DEFAULT_REVIEW_COMMENT_POLL_INTERVAL_SEC`）へ丸める。
 */
function normalizeReviewCommentPollIntervalSec(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_TIMEOUT_SEC
    ? value
    : DEFAULT_REVIEW_COMMENT_POLL_INTERVAL_SEC;
}

/**
 * `agent.workflows.overlapCheckIntervalSec` の生値を秒数へ丸める（Issue #1469）。
 * `normalizeReviewCommentPollIntervalSec`と同じく0（周期では測らない）を許し、非数値・
 * 非整数・負値・`MAX_TIMEOUT_SEC`超過は既定値へ丸める。
 */
function normalizeOverlapCheckIntervalSec(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_TIMEOUT_SEC
    ? value
    : DEFAULT_OVERLAP_CHECK_INTERVAL_SEC;
}

/**
 * `agent.workflows.splitSuggest*` の生値を閾値へ丸める（Issue #1508）。0（その指標を
 * 判定に使わない）を許し、非数値・非整数・負値・`MAX_SPLIT_SUGGEST_THRESHOLD`超過は
 * 既定値へ丸める。
 */
export function normalizeSplitSuggestThreshold(value: unknown, fallback: number): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_SPLIT_SUGGEST_THRESHOLD
    ? value
    : fallback;
}

/**
 * `agent.workflows.overlapIgnore` の生値をリポジトリ相対のパスの配列へ丸める（Issue #1469）。
 * 文字列でない要素と空文字は捨て、先頭の`./`は外す（gitが返すパスには付かないため）。
 */
function normalizeOverlapIgnore(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim().replace(/^(\.\/)+/, ''))
    .filter((entry) => entry !== '');
}

/**
 * `agent.workflows.stallRepeatCount` の生値を安全なしきい値へ丸める（design.md §16.27）。
 * 整数でない・`MIN_STALL_REPEAT_COUNT`未満・`MAX_STALL_REPEAT_COUNT`超過はいずれも
 * 既定値（`DEFAULT_STALL_REPEAT_COUNT`）へ丸める（`normalizeCiUpdateBranchMaxRetries`と
 * 同じ「範囲外は既定へ」方針）。
 */
function normalizeStallRepeatCount(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_STALL_REPEAT_COUNT &&
    value <= MAX_STALL_REPEAT_COUNT
    ? value
    : DEFAULT_STALL_REPEAT_COUNT;
}

/**
 * `agent.workflows.maxAskUserPerRun` の生値を安全な回数へ丸める（design.md §16.33、
 * Issue #583）。`normalizeStallRepeatCount` と同じ「範囲外は既定へ」方針。整数でない・
 * `MIN_MAX_ASK_USER_PER_RUN`未満・`MAX_MAX_ASK_USER_PER_RUN`超過はいずれも既定値
 * （`DEFAULT_MAX_ASK_USER_PER_RUN`）へ丸める。
 */
function normalizeMaxAskUserPerRun(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_MAX_ASK_USER_PER_RUN &&
    value <= MAX_MAX_ASK_USER_PER_RUN
    ? value
    : DEFAULT_MAX_ASK_USER_PER_RUN;
}

/**
 * `agent.workflows.maxAutoResumeAttempts` の生値を安全な回数へ丸める（design.md §16.35、
 * roadmap W10、Issue #584）。`normalizeMaxAskUserPerRun`と同じ「範囲外は既定へ」方針。
 * 整数でない・`MIN_MAX_AUTO_RESUME_ATTEMPTS`未満・`MAX_MAX_AUTO_RESUME_ATTEMPTS`超過は
 * いずれも既定値（`DEFAULT_MAX_AUTO_RESUME_ATTEMPTS`）へ丸める。
 */
function normalizeMaxAutoResumeAttempts(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_MAX_AUTO_RESUME_ATTEMPTS &&
    value <= MAX_MAX_AUTO_RESUME_ATTEMPTS
    ? value
    : DEFAULT_MAX_AUTO_RESUME_ATTEMPTS;
}

/**
 * `agent.workflows.orchestratorUnresponsiveSec` の生値を安全な秒数へ丸める（Issue #1513）。
 * 0は「判定しない」として通す。負・非有限・`MAX_TIMEOUT_SEC`超過は既定値へ丸める
 * （`normalizeMergeApprovalTimeoutSec`と同じ「範囲外は既定へ」方針）。
 */
export function normalizeOrchestratorUnresponsiveSec(value: unknown): number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_TIMEOUT_SEC
    ? Math.floor(value)
    : DEFAULT_ORCHESTRATOR_UNRESPONSIVE_SEC;
}

/**
 * `agent.workflows.maxOrchestratorRespawns` の生値を安全な回数へ丸める（Issue #1513）。
 * 0は「立て直さない」として通す。整数でない・負・`MAX_MAX_ORCHESTRATOR_RESPAWNS`超過は
 * 既定値へ丸める。
 */
export function normalizeMaxOrchestratorRespawns(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_MAX_ORCHESTRATOR_RESPAWNS
    ? value
    : DEFAULT_MAX_ORCHESTRATOR_RESPAWNS;
}

/** アクティブエディタが属するワークスペースフォルダ。無ければ先頭（設計書 §10）。 */
export function currentWorkspaceFolder(): vscode.WorkspaceFolder | undefined {
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active !== undefined) {
    const owner = vscode.workspace.getWorkspaceFolder(active);
    if (owner !== undefined) {
      return owner;
    }
  }
  return vscode.workspace.workspaceFolders?.[0];
}

export function workspaceFolderPaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
}
