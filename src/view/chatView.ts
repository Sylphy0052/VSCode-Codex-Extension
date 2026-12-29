import type { RestoreBranching } from '../restore/restorer';
import type { TakeoverRef } from '../takeover/owners';
import type { TakeoverSuccessor } from '../takeover/transfer';
import { advisorEnabled, type Advisor } from '../advisor/advisor';
import { childItemsFromThreadRead } from '../appserver/childThread';
import type { ChildItemsRead } from '../provider/childHistory';
import { autoMcpEnabled, OnDemandMcp } from './onDemandMcp';
import type { MementoLike } from '../util/memento';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { prepareWebGptCli } from '../webGpt/cli';
import { buildWebGptDiscussionLoopPlan, buildWebGptDiscussionPrompt } from '../webGpt/discussion';
import { prepareAskQuestionDiscussion } from './askQuestionDiscussion';
import {
  prepareWebGptDiscussion,
  reportDiscussionError,
  type PrepareWebGptDiscussionOptions,
} from './webGptDiscussionCommand';
import {
  chatPanelToolRequestHost,
  SESSION_MESSAGING_TOOL_TIMEOUT_SEC,
  WebGptToolRequests,
  type PreparedWebGptDiscussion,
} from './webGptDiscussionFromTool';
import { DEBATE_UNAVAILABLE_MESSAGE } from './debateUi';
import { DOC_REVIEW_UNAVAILABLE_MESSAGE } from './docReviewUi';
import { panelIdlePort } from './whenIdle';
import type { DebateOrigin, DebateService } from '../debate/service';
import type { DocReviewOrigin, DocReviewService } from '../docReview/service';
import type { DebateRequest, DebateStartResult } from '../debate/types';
import { applySessionProfileTool, type SessionProfile } from './sessionProfileTool';
import type {
  SessionProfileToolArgs,
  SessionProfileToolResult,
  StartRoadmapOrchestratorToolArgs,
  StartRoadmapOrchestratorToolResult,
} from '../orchestrator/messaging';
import { startRoadmapOrchestratorFromTool } from './startRoadmapOrchestratorTool';
import {
  buildApprovalResponse,
  defaultDenyResponse,
  describeApproval,
  isApprovalDecision,
  SERVER_REQUEST_METHODS,
} from '../appserver/approvals';
import {
  isOpenableSearchUrl,
  readRewindChanges,
  lastNonEmptyAgentMessageText,
  type ChatState,
} from '../appserver/chatState';
import { FileRewindJournal, type FileRewindPlan } from '../appserver/fileRewind';
import {
  buildExecutionRecordMarkdown,
  buildTranscriptMarkdown,
} from '../appserver/transcriptMarkdown';
import { ChatSession } from '../appserver/chatSession';
import type { OutputOffloadPort } from '../appserver/outputOffload';
import {
  AppServerConnection,
  type AppServerConnectionPort,
  type NotificationHandler,
  type ServerRequest,
  type ServerRequestHandler,
} from '../appserver/connection';
import { openCodexAdvisor } from '../codex/advisor';
import { isSameChatgptAccount, parseAccountRead } from '../codex/accountStatus';
import { CodexProfileUsage, type CodexProfileUsageView } from '../codex/profileUsage';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import { readAuthSignal, type AuthSignal } from './codexAuthSignal';
import { typeLoginCommand } from './loginTerminal';
import { ensureCodexProfileLayout } from '../codex/profileLayout';
import type { CodexProfile, CodexProfileStore } from '../codex/profileStore';
import { codexLoginCommand } from '../codex/spawnEnv';
import type { AccountView } from '../provider/account';
import { decideCodexProfileLaunch, type CodexProfileLaunchDeps } from './codexProfileLaunch';
import { CodexConversations } from '../codex/conversationAdapter';
import { codexPaths } from '../codex/cliLocator';
import { readProfileHomeSettings, type ProfileHomeSettings } from '../codex/profileSettings';
import { summarize } from '../codex/conversation';
import { readThreadResponseId } from '../codex/jsonRpc';
import {
  buildDisabledMcpServersOverlay,
  PLUGINS_DISABLED_CONFIG_OVERLAY,
  type DisabledMcpServersOverlayResult,
} from '../codex/mcpDisable';
import { SKILLS_DISABLED_CONFIG_OVERLAY } from '../codex/skillDisable';
import { extensionPluginRoots } from '../provider/extensionSkills';
import { parseSkillsList } from '../codex/skillsStatus';
import { readMcpServerStatusCapabilities } from '../codex/capabilitiesSource';
import { parseConfigMcpServersEnabled } from '../codex/mcpStatus';
import {
  buildCapabilitiesView,
  failedCapabilitiesView,
  type CapabilitiesView,
  type CapabilityCandidate,
  type Observed,
  type ObservedMcpServer,
} from '../provider/capabilities';
import { effortsFor } from '../codex/modelCatalog';
import { isCodexModelFamily, resolveCodexModel } from '../codex/modelFamily';
import { readSkillsList } from '../codex/skillsList';
import { readRateLimits, type UsageSnapshot } from '../codex/usage';
import {
  currentWorkspaceFolder,
  readChatComposerButtonsConfig,
  readChatRenderMarkdownConfig,
  readChatDensityConfig,
  readChatSkinConfig,
  readChatSendOnConfig,
  readChatTurnSummaryConfig,
  readChatEndSummaryConfig,
  readChatProsConsConfig,
  readSkillSelectConfig,
  readTaskProfileEnabled,
  setChatTurnSummaryEnabled,
  setChatEndSummaryEnabled,
  setChatProsConsEnabled,
  readAutoHandoffEnabled,
  readAutoHandoffAutoApprove,
  readAutoReplyConfig,
  readAutoReplyReflexConfig,
  readAutoHandoffThresholdPercent,
  readAutoHandoffSoftThresholdPercent,
  readAutoHandoffOnProfileChange,
  readAutoHandoffOnAssistantSuggestion,
  readAutoHandoffOnHandoffPrompt,
  readAutoHandoffBoundaryAction,
  readAutoHandoffGoalGuard,
  readAutoHandoffOnMilestone,
  readAutoHandoffReflexConfig,
  readHandoffAcceptanceThreshold,
  readAutoHandoffClassifierTimeoutMs,
  readAutoHandoffRouterEnabled,
  readSessionAutoNameEnabled,
  readAutoHandoffCloseOldTab,
  readChatLimitAutoResumeEnabled,
  setChatLimitAutoResumeEnabled,
  readLocalInferenceEndpoints,
  readReflexEnabled,
  setReflexEnabled,
  readChatLoopEngineeringConfig,
  readGoalDraftConfig,
  setChatLoopEngineeringEnabled,
  readLoopAdvisorConfig,
  setLoopAdvisorEnabled,
  readLoopDoneCheckConfig,
  readClaudeConfig,
  readConfig,
  readWorkflowsConfig,
  workspaceFolderPaths,
} from '../config';
import { appendManualSendInstructions } from './prosCons';
import type { ReviewDeliveryResult } from './localReview';
import { createGoalLoopOptions } from './goalEvaluatorFactory';
import {
  advisorDisplay,
  advisorSkippedDisplay,
  createLoopAdvisorConfig,
} from './loopAdvisorFactory';
import { buildGoalDraftReply, planGoalDraft } from './goalDraftFactory';
import { LoopController, normalizeLoopPlan } from '../loop/loopController';
import type { LoopPlan, LoopStatus, LoopStopReason } from '../loop/loopController';
import { lastAgentMessage } from '../loop/loopEngineering';
import { createLoopDoneCheckConfig, describeLoopDoneCheck } from '../loop/loopDoneCheck';
import type { LoopDoneCheckConfig } from '../loop/loopDoneCheck';
import { pushTurnSignature, detectStalledLoop } from '../loop/stallDetector';
import { LIMIT_AUTO_RESUME_INSTRUCTION } from '../chat/chatPrompts';
import { AutoReplyAgent, autoReplyAgentCloseReasonFor } from '../chat/autoReplyAgent';
import {
  AUTO_REPLY_ACTIVITY,
  describeAutoReplyAttempt,
  describeAutoReplyStopReason,
  extractAutoReplyMessage,
  firstUserMessageText,
  hasReachedAutoReplyMaxTurns,
  isAutoReplyStop,
  shouldTriggerAutoReply,
  type AutoReplyStopReason,
} from '../chat/autoReply';
import { checkAutoReplyCompletion, checkAutoReplyDanger } from '../chat/autoReplyReflex';
import { reflexJudgeDeps, type ReflexJudgeDeps } from '../reflex/reflexJudge';
import type { UndoSwitch } from './autoModelRunner';
import {
  type SkillSelectSettings,
  findExplicitCodexSkill,
  shouldSelectSkill,
  toSkillCandidates,
} from '../reflex/skillSelect';
import { chooseChatSkills } from './chatSkillSelection';
import type { Logger } from '../log';
import type { FileSystemPort } from '../session/ports';
import { APPROVAL_MODES, SANDBOX_MODES, type CodexConfig } from '../codex/types';
import type { PromptSubmission } from '../appserver/prompts';
import { MESSAGING_MCP_SERVER_NAME } from '../orchestrator/messaging';
import {
  IMAGE_GENERATION_MCP_SERVER_NAME,
  IMAGE_GENERATION_TOOL_TIMEOUT_SEC,
  type ImageGenerationMcpHost,
} from '../webGpt/imageGenerationMcp';
import type {
  SessionMessagingHost,
  SessionMessagingRegistration,
} from '../orchestrator/sessionMessagingHost';
import {
  SessionRecordMissingError,
  type ApprovalHandler,
  type McpElicitationHandler,
  type TaskSession,
  type TaskSessionHost,
  type TaskSessionInput,
} from '../orchestrator/taskSession';
import { decoratePanelTitle, deriveSessionActivityState } from './sessionActivity';
import { buildSessionPanelTitle } from './sessionTitle';
import { buildItemsDelta, stripHostOnlyState } from './stateDelta';
import {
  BaseChatViewManager,
  HELD_TASK_PANEL_NOTICE,
  INPUT_LOCKED_MESSAGE,
  type BaseChatPanel,
} from './chatManagerBase';
import type { CliSessionSettingChange, SessionSettingsDetail } from './sessionHub';
import { authorizeRoots, type SessionRoot } from '../session/rootGrants';
import {
  applyRootsToCodexConfig,
  codexCanSeparateRoots,
  readOnlyFileChangeDenier,
} from '../codex/rootPolicy';
import { buildSettingModelOptions } from './sessionSettingsDetail';
import {
  advanceCompactionCount,
  buildHandoffPrompt,
  buildMilestonePrompt,
  chooseHandoffPrompt,
  isBareHandoffAttempt,
  containsHandoffPrompt,
  detectHandoffMilestone,
  countCompactions,
  decideAutoHandoff,
  decideProbedHandoff,
  offersInsteadOfAutoHandoff,
  probeIsRedundantAfterOffer,
  deriveHandoffBaseName,
  parseHandoffPrompt,
  endsWithUserQuestion,
  HANDOFF_PROMPT_DETECTED_REASON,
  buildHandoffSessionName,
  isWaitingOnlyForBackground,
  passesSafeBoundaryGate,
  recentUserMessages,
  recentAssistantMessages,
  resolveGitBranch,
  resolveWithRetry,
  safeBoundaryGate,
  safeBoundaryProbeKey,
  decideOldTabAfterHandoff,
  oldTabKeptMessage,
  waitForDestinationResponse,
  writeHandoffPointer,
  writeHandoffPromptFile,
  type DestinationResponseOutcome,
  type HandoffOutcome,
  type HandoffTrigger,
  hasFinishedTurnSinceOpen,
} from './handoff';
import {
  describeModelGiveUp,
  describeModelRebuild,
  findLaunchMismatch,
  findModelMismatch,
  observedModelView,
  settleHandoffDestination,
  shouldDiscardObservedModel,
  type HandoffDestination,
  type ObservedModelView,
} from './handoffModelVerify';
import { readRolloutModel } from '../session/observedModelLog';
import {
  buildHandoffFactsSection,
  extractCreatedReferences,
  newHandoffId,
  resolveHandoffGitFacts,
  withAutoHandoffAcceptance,
  withHandoffAcceptance,
} from './handoffAcceptance';
import {
  prepareHandoffReplay,
  sendRecordedAutoPrompt,
  screenRequestCandidates,
} from './handoffLineage';
import {
  HandoffTrace,
  describeAssessment,
  describeDecision,
  describeGate,
  describeProfile,
} from './handoffTrace';
import { appendHandoffLog } from './handoffLog';
import { linkReportSession } from '../htmlReport';
import { reportWorkHistoryHandoff } from './workHistoryRecorder';
import {
  applyHandoffReflexThresholds,
  describeHandoffBoundaryMaterial,
  describeHandoffBoundaryVerdict,
  handoffReflexReasons,
  judgeHandoffBoundary,
  type HandoffReflexSettings,
} from './handoffBoundaryReflex';
import { passesHandoffGoalGuard } from './handoffGoalGuard';
import { findOpenQuestionId, hasPendingRequest, lastAnswerId } from './unansweredQuestion';
import { createHandoffAcceptanceJudge } from './handoffAcceptanceReflex';
import {
  chooseHandoffModelSettings,
  pickHandoffCostPreset,
  probeSafeBoundary,
} from './handoffModelChoice';
import type { TaskAssessment } from './handoffRouter';
import {
  SerialRerun,
  type SessionAutoNameHost,
  SessionAutoNameTarget,
  shouldAutoName,
} from './sessionAutoName';
import type { SessionStore } from '../session/sessionStore';
import { pinKeyFor, type PinnedSessionStore } from '../util/pinnedSessions';
import {
  createNodeSummaryRolloutDeps,
  type SummaryRolloutDeps,
} from '../secondOpinion/summaryRollout';
import { SessionModelSettingsStore, type SessionModelSettings } from '../sessionModelSettings';
import { CodexLocalSessions } from '../localInference/codexSessions';
import {
  describeLocalLaunch,
  type LocalInferenceChoice,
  type LocalLaunch,
} from '../localInference/launch';
import { localModelRefOf, type LocalModelRef } from '../localInference/localSessions';
import type { LocalInferenceSessionStore } from '../localInference/sessionStore';
import { LOCAL_BLOCKED_MESSAGES, LOCAL_MODEL_FIXED_MESSAGE } from '../localInference/transferGuard';
import type { ConversationInference } from '../loop/headlessCli';
import { localModelSettings, withLocalInferenceProgress } from './localInferenceUi';
import {
  APPROVAL_LEVEL_CYCLE,
  codexSettingsForLevel,
  isApprovalLevel,
  isUnsafeLevel,
  levelFromCodexSettings,
  type ApprovalLevel,
} from '../provider/approvalLevel';
import { AttachmentBox, type CodexSkillSelection } from '../provider/attachments';
import { CommandCatalog } from '../provider/commandCatalog';
import { FileMentionCatalog } from '../provider/fileMentions';
import {
  buildInitInstructionText,
  CODEX_PSEUDO_COMMANDS,
  routePseudoCommand,
  trimmedArgsOrUndefined,
  withPseudoCommands,
  type PseudoCommandCall,
} from '../provider/pseudoCommands';
import type { SlashCommand } from '../provider/slashCommands';
import {
  buildReviewTarget,
  type ReviewDelivery,
  type ReviewTarget,
  type ReviewTargetKind,
} from '../codex/reviewTarget';
import { buildSideQuestionForkParams } from '../codex/sideQuestion';
import { SecondOpinionRegistry } from '../secondOpinion/run';
import { secondOpinionParentPortFor } from './secondOpinionParent';
import {
  approveSecondOpinionHandoff,
  continueSecondOpinion,
  draftSecondOpinionHandoff,
  updateSecondOpinionMaterial,
  endSecondOpinionConsult,
  startSecondOpinion,
  stopSecondOpinion,
  type SecondOpinionPanelPort,
} from './secondOpinionCommand';
import { AdvisorSessionStore } from '../secondOpinion/advisorSession';
import { LedgerStore } from '../secondOpinion/ledger';
import type { HandoffDraft } from '../secondOpinion/handoff';
import { PendingStartRegistry } from './pendingStarts';
import { readPersistedThreadId } from './panelState';
import { isEditableKey, type SettingsProvider } from './settingsProvider';
import {
  addAttachment,
  handleAttachmentSelection,
  confirmCompact,
  createOutputOffloadPort,
  handleOpenDiffEditor,
  handleOpenDiffFile,
  handleRevertDiff,
  insertCodeIntoEditor,
  noteDropRejected,
  openChatFileLink,
  openCodeInNewFile,
  fileMentionCandidates,
  postFileMentions,
  postImageData,
  renderShell,
  reportTurnResult,
  runExportTranscript,
  runOpenItemOutput,
  STATE_POST_INTERVAL_MS,
  type ChatActivity,
} from './chatShared';
import { LimitAutoResume } from './limitAutoResume';

const VIEW_TYPE = 'codex.chat';
/** Mission Controlから閉じる前の`turn/interrupt`の応答を待つ上限（Issue #2149の1）。 */
const CLOSE_INTERRUPT_TIMEOUT_MS = 5_000;
/** 重複の確認のために他のプロファイルのアカウントを読む期限。通常の応答は数秒で返る。 */
const PROFILE_ACCOUNT_READ_TIMEOUT_MS = 20_000;

/**
 * Codexチャットパネルの生成オプション（design.md §14.48、issue #287）。
 * `enableFindWidget: true` でCtrl+Fの検索窓を有効にする。オブジェクトの組み立てを
 * 関数として切り出すことで、`createWebviewPanel`（vscode本体のAPI）を実際に呼ばずとも
 * 内容をテストできるようにしている。
 */
export function buildChatPanelOptions(
  retainContextWhenHidden = false,
): vscode.WebviewPanelOptions & vscode.WebviewOptions {
  return { enableScripts: true, retainContextWhenHidden, enableFindWidget: true };
}

/**
 * 脇道の質問（issue #24）用に新しく開くタブの見出し。
 *
 * 「分岐」（`forkFrom`）と紛れないよう別の語を使う。ephemeralスレッドはディスクに
 * 残らないため、このタブの内容は閉じる・ウィンドウを再読み込みすると失われる
 * （`docs/design.md` §14.26）。
 */
const SIDE_QUESTION_TAB_TITLE = '脇道';

/**
 * MCPツールの可視性確認（design.md §16.21）で `mcpServer/startupStatus/updated` 通知を
 * 待つ上限。ローカルの拡張機能自身が立てたサーバへの接続なので通常は一瞬で決着するが、
 * 通知そのものが届かない場合に確認を無期限で止めないための保険。
 */
const MCP_STARTUP_CHECK_TIMEOUT_MS = 8_000;
/** `mcpServerStatus/list`の取得上限（ページ数）。 */
const CAPABILITIES_MAX_PAGES = 10;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 会話の保存ファイルが無いときに`thread/resume`が返す文言。 */
const NO_ROLLOUT_MESSAGE = 'no rollout found for thread id';

function resumeFailureMessage(error: unknown): string {
  const message = errorMessage(error);
  if (message.includes(NO_ROLLOUT_MESSAGE)) {
    return '会話の保存ファイルが見つかりません。履歴を再読み込みし、表示が残る場合はバックアップにrolloutがあるか確認してください。';
  }
  if (message.includes('already has an active writer')) {
    return 'この会話は別のCodexプロセスで使用中です。同じ会話を開いている別のVS CodeまたはCodexを閉じ、もう一度「会話を読み込む」を押してください。';
  }
  return message;
}

/**
 * 会話ごとのアカウントのプロファイル（Issue #2427）を使うための差し込み口。
 * 渡さなければプロファイルは使えない（指定された会話は理由を返して開かない）。
 */
export interface CodexProfileHost {
  store: Pick<CodexProfileStore, 'get'> & Partial<Pick<CodexProfileStore, 'list'>>;
  /** テスト用。既定は共有symlinkと`config.toml`の写しを整える実処理。 */
  ensureLayout?: typeof ensureCodexProfileLayout;
  /** ログイン案内のコマンド。既定は`codexLoginCommand`。 */
  loginCommand?: (home: string) => string;
  /**
   * rolloutの置き場所から会話の持ち主のプロファイルIDを決める口。既定のアカウントの会話は
   * `undefined`を返し、確かめられないときは例外にする。省略すると既定のアカウントとして動く。
   */
  ownerOf?: (threadId: string) => string | undefined | Promise<string | undefined>;
}

/** 起動の準備が済んだプロファイルの接続。この接続でエントリを作る。 */
interface ProfileConnection {
  id: string;
  connection: AppServerConnectionPort;
  /** エントリを作った（または作らずに終えた）ら呼ぶ。閉じる処理との競合を防ぐ予約を外す。 */
  release: () => void;
}

type ProfileLaunchResult =
  { ok: true; profile: ProfileConnection | undefined } | { ok: false; message: string };

/** 続きの会話へ渡す承認の設定と固定の印（Issue #2883）。印だけを渡せないように組で持つ。 */
interface InheritedSettings {
  config: CodexConfig;
  approvalFixed: boolean;
}

interface ChatPanel extends BaseChatPanel {
  advisor?: Advisor | undefined;
  advisorBudget?: { used: number };
  advisorResume?: Promise<void> | undefined;
  // `panel` / `loop` / `disposed` / `title` / `taskManaged` / `postTimer` /
  // `approvalResolvedListeners` / `notifiedApprovalRequestIds` は`BaseChatPanel`
  // （chatManagerBase.ts）が定義済み（issue #420、#410のフォローアップ）。ここでは
  // 基底の`ChatSessionLike`より狭い`ChatSession`へ絞るため`session`だけ再宣言する
  session: ChatSession;
  /**
   * この会話のアカウントのプロファイルID（Issue #2427）。`undefined`は既定のアカウント。
   * Codexは別アカウントのスレッドをresume・forkできないので、途中では変えない。
   */
  profileId: string | undefined;
  /**
   * 認証切れの案内を出し済みか（Issue #2427）。同じ認証切れを重ねて出さない。ログイン状態に戻る
   * （`account/updated`・再ログイン・成功したターン）まで立てておく。
   */
  authNoticed: boolean;
  /** この会話の要求を送る接続。既定のアカウントなら`ChatViewManager.connection`と同じ。 */
  connection: AppServerConnectionPort;
  /** 作業記録に載せるディレクトリ。resume時はセッション自身のcwd。 */
  cwd: string | undefined;
  /** 送信前の添付画像。送るまでここに溜める。 */
  attachments: AttachmentBox;
  /**
   * タスク単位の設定。指定されていれば、この画面からの送信は常にこちらを使い、
   * `readConfig().codex`（拡張機能のグローバル設定）を見ない（design.md §16.10の5）。
   */
  taskConfig: CodexConfig | undefined;
  /**
   * `taskManaged`ではないが承認の設定を固定する会話（Issue #2797）。承認が固定の会話から開いた
   * 一時質問と、承認が固定の会話からの引き継ぎ先、一時質問の続きの会話（Issue #2883）で立てる。
   */
  approvalFixed?: boolean;
  /** このセッションだけに適用するモデルとeffort（issue #844）。 */
  modelSettings: SessionModelSettings;
  /** ephemeralな脇道は再開不能なので、永続化対象外にする。 */
  persistModelSettings: boolean;
  /** ローカルの推論先で始めた会話の、照合を終えた推論先。スレッドidが決まる前から持つ（Issue #2422）。 */
  localLaunch?: LocalLaunch;
  /**
   * セカンドオピニオン（Issue #894）の重複起動判定に使うキー。
   *
   * スレッドを開始する前でも押せるため`threadId`は使えない（`undefined`同士が衝突し、
   * 別のタブの実行中が互いに見えてしまう）。タブごとに一意な値をここへ持つ。
   */
  secondOpinionKey: string;
  /**
   * ターン結果の確定検知に使う直前の`ChatState.turnCompletionSeq`（issue #939）。
   *
   * `busy`の立ち下がりは「threadが暇になったか」しか表さない。Codexは
   * `thread/status/changed`（idle）を`turn/completed`より先に送るため、その時点では
   * `turnResultText`がまだ空である。成果の通知・待機列の送信・ターン完了の通知は、
   * `busy`ではなくこの値の変化を境目にする。
   */
  lastTurnCompletionSeq: number;
  /** ループ停止検知（`running` の立ち下がり）に使う直前の値。 */
  wasLoopRunning: boolean;
  /** `setApprovalHandler` で差し込まれた自動判定。未設定なら従来通り必ず承認カードを出す。 */
  approvalHandler: ApprovalHandler | undefined;
  /** ワークフローの無人実行時に、許可済みMCPツールのelicitationだけを通す。 */
  mcpElicitationHandler: McpElicitationHandler | undefined;
  /**
   * `setPromptTransform` で差し込まれた本文変換。実際の送信直前に適用する
   * （design.md §16.4のテンプレート展開）。未設定ならそのまま送る。
   */
  promptTransform: ((text: string) => string) | undefined;
  /** `TaskSession.onStateChanged` のリスナー。 */
  stateListeners: Array<(state: ChatState) => void>;
  /** `TaskSession.onFinished` のリスナー。 */
  finishedListeners: Array<(reason: LoopStopReason, state: ChatState) => void>;
  /**
   * `mcpServer/startupStatus/updated`通知（design.md §16.21）を待つリスナー。
   * `checkMessagingToolVisible`がツールの可視性を確かめるために使う。この通知は
   * `thread/start`の後にしか届かないため、会話には無関係な内部状態としてここへ集める
   * （`ChatSession.applyNotification`へは転送しない。`routeNotification`参照）。
   */
  mcpStartupListeners: Array<(name: string, status: string) => void>;
  /** 状態送信の間引き（issue #246）。最後に実際へ送った時刻。 */
  lastPostAt?: number | undefined;
  limitAutoResume: LimitAutoResume;
  /**
   * 自動引き継ぎ（Issue #1079）を既に始めたか。閾値契機と圧縮契機のどちらが先に成立
   * しても、1セッションにつき1回しか引き継がない（`claudeChatView.ts`と同じ扱い）。
   * 立てる・戻すのは`requestHandoff`だけで、引き継げなかったときは戻す（Issue #1746）。
   */
  autoHandoffStarted: boolean;
  /** 自動引き継ぎに失敗したターンの`turnCompletionSeq`（`claudeChatView.ts`と同じ扱い）。 */
  autoHandoffFailedTurnSeq: number | undefined;
  /** 引き継ぎを提案だけで止めたターンの`turnCompletionSeq`（`claudeChatView.ts`と同じ扱い）。 */
  autoHandoffOfferedTurnSeq: number | undefined;
  /** 回答待ちのため自動引き継ぎを見送ったと知らせたターンの`turnCompletionSeq`（Issue #2727）。 */
  autoHandoffAwaitingTurnSeq: number | undefined;
  /** 利用者がまだ答えていない質問を含む応答のID（Issue #2727）。 */
  openQuestionId: string | undefined;
  /**
   * 直前に見た圧縮項目（`kind: 'contextCompaction'`）の件数。増えたら圧縮が走った。
   *
   * 最初の同期を受け取るまでは `undefined`。復元や履歴からの再開では、最初の同期で
   * 過去の圧縮がまとめて届くため、`0` を基準に比較すると圧縮が走ったと誤判定する
   * （Issue #1101）。
   */
  lastCompactionCount: number | undefined;
  /**
   * 前回、安全な区切りの分類器（Issue #1090）を走らせたときの材料の鍵。
   *
   * 同じ材料で繰り返し起動しないための目印（`safeBoundaryProbeKey`）。
   */
  lastSafeBoundaryKey: string | undefined;
  /** 安全な区切りの分類器が走っている最中か。ターンが立て続けに終わっても二重に呼ばない。 */
  safeBoundaryProbing: boolean;
  /**
   * 自動引き継ぎの判定過程の記録先（Issue #1097）。
   *
   * パネルごとに持つのは、同じ理由の連続を抑えるのに直前の行を覚える必要があるため。
   * 複数のタブで共有すると、タブを跨いだだけで抑制が外れたり効きすぎたりする。
   */
  trace: HandoffTrace;
  /**
   * 自動返信モード（Issue #1353）の返信役セッション。
   *
   * 最初に返事が必要になった時点で開く（ONにしただけでは開かない）。OFF・元タブを
   * 閉じる・無操作継続（`AutoReplyAgent`内部のアイドルタイマー）で閉じる。
   */
  autoReplyAgent: AutoReplyAgent | undefined;
  /**
   * 実行中の自動返信の1往復の印。無ければ`undefined`。完了検証・危険度ゲートのawait中は返信役の
   * `isBusy()`がfalseのため、その間に届いた別のターン完了で往復が並走しないよう、これで弾く
   * （Issue #1733）。送る直前に下ろす。
   */
  autoReplyTurnToken: symbol | undefined;
  /** 自動返信の往復回数。`agent.chat.autoReply.maxTurns` に達したら自動でOFFにする。 */
  autoReplyTurnCount: number;
  /** 返信役の応答履歴（`stallDetector.ts`の署名列と同じ形）。同じ応答が続いた停滞検出に使う。 */
  autoReplyHistory: readonly string[];
  /**
   * 自動返信のReflex判定（Issue #1435）の打ち切り。OFFにしたときとタブを閉じたときに
   * abortし、結果を捨てる判定のCLIを走らせ続けない。OFFにしたら作り直す。
   */
  autoReplyReflexAbort: AbortController;
}

/**
 * AGENTS.mdの生成（`/init` 擬似コマンド、issue #26）で、既存ファイルを上書きしてよいか
 * 確かめる。ファイルが無いときは呼ばない。`confirmCompact` と同じく必ず確認を挟む
 * （生成そのものはCLI・モデルに任せるが、上書きの可否は拡張機能側で必ず止める）。
 */
export async function confirmGenerateAgentsFile(): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(
    'AGENTS.mdは既にあります。内容を踏まえて更新します（上書き）。',
    { modal: true },
    '更新する',
  );
  return choice === '更新する';
}

/** `TaskSessionInput` をCodexの `thread/start`/`turn/start` が読む形へ写す。 */
function toCodexConfig(input: TaskSessionInput): CodexConfig {
  return {
    model: input.config.model,
    reasoningEffort: input.config.effort,
    // 調べるだけの会話（Issue #2622）は、呼び出し側の指定によらず読み取り専用に固定する
    approvalMode: input.researchOnly === true ? 'never' : input.config.approvalMode,
    sandbox: input.researchOnly === true ? 'read-only' : input.sandbox,
    // `sandboxWritableRoots` / `sandboxNetworkAccess` はworkspace-writeの範囲を
    // ワークスペースの外・ネットワークへ広げる追加の許可（#83）。ワークフローのYAML
    // スキーマ（design.md §16.2）にはこれを指定する項目が無く、`TaskSessionInput` /
    // `TaskSessionConfig`（#52のクランプを通った値だけを運ぶ）も運んでこない。
    // 拡張機能のグローバル設定（`codex.sandboxWritableRoots` 等）をそのまま継承すると、
    // 人が対話セッション用に意識して許可した拡張が、YAMLからは見えない・書けない形で
    // 無人実行のタスクへ暗黙に伝播してしまう（§16.16「YAMLは安全側にしか動かせない」を
    // 拡張機能側の設定にまで広げた抜け道になる）。クランプ対象のフィールドが無い以上、
    // 安全側の既定（拡張しない）に固定する
    sandboxWritableRoots: [],
    sandboxNetworkAccess: false,
    // `approvalsReviewer` も同じ理由で空にする（#222）。承認要求を機械の判定へ回すかどうかは
    // YAMLのスキーマに項目が無く、拡張機能側の設定を継承すると無人実行のタスクへ暗黙に
    // 伝播する。空ならCodex側の既定（人が答える）へ委譲する
    approvalsReviewer: '',
    // `bypassApprovalsAndSandbox` も同じ理由で false に固定する（#222）。承認もサンドボックスも
    // 外す指定はYAMLのスキーマに項目が無く、拡張機能側の設定を継承すると、人が対話セッション用に
    // 意識して外した保護が無人実行のタスクへ暗黙に伝播する
    bypassApprovalsAndSandbox: false,
    profile: '',
    additionalArgs: [],
  };
}

/**
 * レビュー対象のQuickPick選択肢。
 *
 * フィールド名は `targetKind` にする。`vscode.QuickPickItem` は区切り線の表示に使う
 * `kind?: QuickPickItemKind` を既に持っており、`kind` のままだと型が衝突する。
 */
const REVIEW_TARGET_ITEMS: (vscode.QuickPickItem & { targetKind: ReviewTargetKind })[] = [
  {
    targetKind: 'uncommittedChanges',
    label: '未コミットの変更',
    detail: '作業ツリー（staged / unstaged / untracked）',
  },
  {
    targetKind: 'baseBranch',
    label: 'ベースブランチとの差分',
    detail: '現在のブランチと指定したブランチとの差分',
  },
  { targetKind: 'commit', label: '指定コミット', detail: '特定コミットで入った変更' },
  { targetKind: 'custom', label: '自由記述', detail: '指示文をそのままレビューに渡す' },
];

/** レビューの出し先。 */
const REVIEW_DELIVERY_ITEMS: (vscode.QuickPickItem & { delivery: ReviewDelivery })[] = [
  { delivery: 'inline', label: 'この会話の中', detail: '今のスレッドに続けて出す' },
  { delivery: 'detached', label: '別のタブ', detail: '新しいCodex画面を開いて出す' },
];

/** `uncommittedChanges` 以外の対象で、`showInputBox` に渡す文言。 */
const REVIEW_TARGET_INPUT: Record<
  Exclude<ReviewTargetKind, 'uncommittedChanges'>,
  { prompt: string; value?: string }
> = {
  baseBranch: { prompt: 'ベースブランチ名', value: 'main' },
  commit: { prompt: 'コミットのSHA' },
  custom: { prompt: '指示文' },
};

/**
 * Codex画面。app-server と繋いで会話をその場で描画し、承認と分岐も画面内で完結させる。
 *
 * TUIタブ方式と併存する。こちらは設定がターン単位で効き、会話の途中から直接分岐できる。
 * `TaskSessionHost` を実装し、オーケストレータ（`runner.ts`。次の依頼で実装）がプロバイダを
 * 見ずにタスクのセッションを扱えるようにする（design.md §16.10）。
 */
export class ChatViewManager extends BaseChatViewManager<ChatPanel> implements TaskSessionHost {
  private readonly webGptPreparing = new Set<ChatPanel>();

  /** エージェントのツール呼び出しから受けた議論の依頼（Issue #2051）。 */
  private readonly webGptToolRequests = new WebGptToolRequests<ChatPanel>(
    chatPanelToolRequestHost<ChatPanel>({
      isListed: (entry) => [...this.panels.values()].includes(entry),
      preparing: this.webGptPreparing,
      inputLockedMessage: INPUT_LOCKED_MESSAGE,
      start: (entry, request) => this.discussWithWebGptIn(entry, request),
    }),
  );

  /** 新しい会話2つの議論（Issue #2622）。`extension.ts`が注入する。 */
  private debate: DebateService | undefined;

  setDebateService(service: DebateService): void {
    this.debate = service;
  }

  /** この会話を、議論を始めた会話として見せる。作業フォルダーが決まらなければ`undefined`。 */
  private debateOrigin(entry: ChatPanel): DebateOrigin | undefined {
    const cwd = entry.cwd ?? currentWorkspaceFolder()?.uri.fsPath;
    if (cwd === undefined) return undefined;
    return {
      key: entry,
      title: entry.title,
      cwd,
      port: panelIdlePort(entry, (target) => [...this.panels.values()].includes(target)),
      unavailableReason: () => (entry.inputLock ? INPUT_LOCKED_MESSAGE : undefined),
      send: async (text) => {
        this.noteUserSent(entry);
        // 届くのは他の会話の出力で、利用者の発言ではない（Issue #2862）
        this.webGptToolRequests.noteSend(entry, false);
        await entry.session.send(text, this.configFor(entry));
        this.reportActivity(entry, text);
      },
    };
  }

  private async startDebateFromTool(
    entry: ChatPanel,
    request: DebateRequest,
  ): Promise<DebateStartResult> {
    const refusal = this.localTransferRefusal(entry, 'debate');
    if (refusal !== undefined) return { accepted: false, reason: refusal };
    const origin = this.debateOrigin(entry);
    if (this.debate === undefined || origin === undefined) {
      return { accepted: false, reason: DEBATE_UNAVAILABLE_MESSAGE };
    }
    return this.debate.startFromTool(origin, request);
  }

  private async startDebateFromButton(entry: ChatPanel, initialTopic: string): Promise<void> {
    if (this.rejectIfInputLocked(entry)) return;
    const origin = this.debateOrigin(entry);
    if (this.debate === undefined || origin === undefined) {
      void vscode.window.showWarningMessage(DEBATE_UNAVAILABLE_MESSAGE);
      return;
    }
    await this.debate.startFromButton(origin, initialTopic);
  }

  /** 文書レビュー（Issue #2623）。`extension.ts`が注入する。 */
  private docReview: DocReviewService | undefined;

  setDocReviewService(service: DocReviewService): void {
    this.docReview = service;
  }

  /** この会話を、文書レビューを始めた会話として見せる。作業フォルダーが決まらなければ`undefined`。 */
  private docReviewOrigin(entry: ChatPanel): DocReviewOrigin | undefined {
    const base = this.debateOrigin(entry);
    if (base === undefined) return undefined;
    return {
      ...base,
      lastResponse: () => lastNonEmptyAgentMessageText(entry.session.getState().items),
    };
  }

  private async startDocReviewFromButton(entry: ChatPanel): Promise<void> {
    if (this.rejectIfInputLocked(entry)) return;
    const origin = this.docReviewOrigin(entry);
    if (this.docReview === undefined || origin === undefined) {
      void vscode.window.showWarningMessage(DOC_REVIEW_UNAVAILABLE_MESSAGE);
      return;
    }
    await this.docReview.startFromButton(origin);
  }

  async discussWithWebGpt(): Promise<void> {
    const entry = this.active;
    if (entry === undefined) {
      reportDiscussionError(new Error('議論するCodexの会話を開いてください'));
      return;
    }
    await this.discussWithWebGptIn(entry);
  }

  /**
   * @param prepared エージェントの依頼（Issue #2051）で利用者が確認済みの入力。渡したときは
   *   入力欄を開き直さない
   * @param prepareOptions 入力欄へ渡す設定。質問ファイルの本文を議題にするとき（Issue #2057）に使う
   */
  private async discussWithWebGptIn(
    entry: ChatPanel,
    prepared?: PreparedWebGptDiscussion,
    prepareOptions?: PrepareWebGptDiscussionOptions,
  ): Promise<void> {
    if (this.webGptPreparing.has(entry) || this.rejectIfInputLocked(entry)) return;
    if (this.rejectLocalTransfer(entry, 'webGpt')) return;
    if (prepared === undefined && this.webGptToolRequests.has(entry)) {
      void vscode.window.showInformationMessage(
        'この会話ではエージェントの依頼によるWebGPTとの議論が確認中か開始待ちです',
      );
      return;
    }
    this.webGptPreparing.add(entry);
    const assertReady = () => {
      const state = entry.session.getState();
      if (
        entry.panel === undefined ||
        ![...this.panels.values()].includes(entry) ||
        state.restore ||
        entry.session.threadId === undefined
      ) {
        throw new Error('起動元のCodex会話を開いてから開始してください');
      }
      if (state.busy || state.queued.length > 0) {
        throw new Error('Codexの応答と送信待ちの完了後に、もう一度開始してください');
      }
    };
    try {
      assertReady();
      if (this.globalStorageDir === undefined) {
        throw new Error('WebGPT接続設定の保存先を取得できませんでした');
      }
      const request = prepared ?? (await prepareWebGptDiscussion(true, prepareOptions));
      if (request === undefined) return;
      assertReady();
      const browserInstructions = await prepareWebGptCli(this.globalStorageDir, request.endpoint);
      assertReady();
      // 合意・未訂正の誤りの判定にReflexを使う（Issue #1704）。無効ならエージェントの判断だけで終える
      const doneCheck = this.buildLoopDoneCheck(entry);
      const prompt = buildWebGptDiscussionPrompt(
        request.topic,
        request.urls,
        request.maxSends,
        true,
        browserInstructions,
        doneCheck !== undefined,
      );
      this.cancelLimitAutoResume(entry);
      this.noteUserAction(entry);
      this.noteUserSent(entry);
      this.webGptToolRequests.noteDiscussionStarted(entry);
      if (doneCheck === undefined) {
        await entry.session.send(prompt, this.configFor(entry));
        this.reportActivity(entry, prompt);
      } else {
        // 作業記録はループの送信（`sendFromLoop`）が残す
        this.stopAutoReply(entry, 'loopStarted');
        entry.loop.start(
          buildWebGptDiscussionLoopPlan(prompt, doneCheck),
          entry.session.getState().items,
        );
      }
    } catch (error) {
      reportDiscussionError(error);
    } finally {
      this.webGptPreparing.delete(entry);
    }
  }

  /**
   * 既定のアカウントの接続。共通画面（`conversations`）と、会話に結び付かない要求
   * （使用量・スラッシュコマンド一覧など）はこれだけを使う。会話の要求は`entry.connection`へ送る。
   */
  private readonly connection: AppServerConnectionPort;
  private readonly connectionFactory: (
    onNotification: NotificationHandler,
    onServerRequest: ServerRequestHandler,
    onDisconnect: () => void,
    profileHome?: string,
  ) => AppServerConnectionPort;
  /** 会話ごとの推論先の決定と、接続の関門（Issue #2422）。すべての接続をこの関門で包む。 */
  private readonly local: CodexLocalSessions;
  private readonly loginCommandFor: (home: string) => string;
  /** プロファイルIDごとの接続。最初にその会話を開くときに作る。 */
  private readonly profileConnections = new Map<string, AppServerConnectionPort>();
  /** 起動済みの接続で`account/read`を読めたアカウント。他のプロファイルとの重複判定に使う。 */
  private readonly profileAccounts = new Map<string, { name: string; account: AccountView }>();
  /** プロファイルのホームの`config.toml`・`models_cache.json`。会話の設定の表示に使う。 */
  private readonly profileHomeSettings = new Map<string, ProfileHomeSettings>();
  /** プロファイルの使用率。その接続の通知・読み取りだけで作り、既定のアカウントへは流さない。 */
  private readonly profileUsage = new CodexProfileUsage();
  /** 状態欄に出すプロファイル名。接続を準備した時点のもの。 */
  private readonly profileNames = new Map<string, string>();
  /** 再ログイン後の読み直しの最中のプロファイル。新しい会話・二重の読み直しを止める。 */
  private readonly relogining = new Set<string>();
  /**
   * 再ログインの確認が通らず（重複アカウント・未ログインなど）、読み込みを止めている会話。
   * 「再試行」でも判定を通らずにresumeさせないため、次の再ログインの確認が通るまで残す。
   */
  private readonly reloginBlocked = new WeakSet<ChatPanel>();
  /**
   * 再ログインの確認が通らなかったプロファイル。復元しただけの会話（まだ読み込んでいない）は
   * `reloginBlocked`に入らないので、読み込みはこちらで止める。確認が通るか接続を閉じたら外す。
   */
  private readonly unverifiedProfiles = new Set<string>();
  readonly conversations: CodexConversations;
  /**
   * `thread/start` の応答待ち。複数件を同時に持てる（design.md §16.10の3）。
   * 「最後に開始した1件」を決め打ちで返すと、並列開始時に別タスク宛の通知・承認要求を
   * 誤配送する（詳しくは `pendingStarts.ts` のコメント）。
   */
  private readonly pendingStarts = new PendingStartRegistry<ChatPanel>();

  /** セカンドオピニオン（Issue #894）の実行中管理。親セッションごとに1本へ絞る。 */
  private readonly secondOpinionRegistry = new SecondOpinionRegistry();
  /** セカンドオピニオンでもう一方のCLI（Claude Code）を開く口（Issue #2925）。 */
  private secondOpinionPeerHost: TaskSessionHost | undefined;

  setSecondOpinionPeerHost(host: TaskSessionHost): void {
    this.secondOpinionPeerHost = host;
  }
  /**
   * 相談を続けられるAdvisorセッションの置き場（Issue #929）。
   *
   * 実行中かどうかを見る `secondOpinionRegistry` とは寿命が違う。1ターンが終わっても
   * 相談相手のセッションは開いたままにしておき、会話（パネル）が閉じるまで持つ。
   */
  private readonly advisorStore = new AdvisorSessionStore();

  /** 場面の台帳（Issue #2065）。会話ごとに、同じ会話の再考の間だけ引き継ぐ。 */
  private readonly ledgerStore = new LedgerStore();
  /**
   * 承認待ちの下書き（Issue #929 Handoff）。会話ごとに最新の1件だけを持つ。
   *
   * webviewへは中身を渡さない。承認して送る経路が読むのはこの値であり、画面から返って
   * きた文字列ではない——往復させると、表示のために整形した文が送信の対象になりうる。
   */
  private readonly handoffDrafts = new Map<string, HandoffDraft | undefined>();

  private readonly catalog: CommandCatalog;
  private commands: SlashCommand[] | undefined;

  constructor(
    codexPath: () => string,
    private readonly settings: SettingsProvider,
    private readonly codexHome: string,
    private readonly fs: FileSystemPort,
    /** `@` のファイル候補。走査の間引きはカタログ側が担う。 */
    private readonly mentions: FileMentionCatalog,
    private readonly log: Logger,
    /** 発言のたびに呼ばれる。二重記録の抑止は受け手（ActivityLogger）が担う。 */
    private readonly onActivity: (activity: ChatActivity) => void = () => undefined,
    /**
     * このthreadIdがタスク（オーケストレータ）管理下かどうか。
     *
     * 汎用のパネル復元（`restorePanel`）は、このスレッドを避けて`false`を返す既定のままなら
     * 従来通り全てのスレッドを拾う。`true`を返すスレッドは復元をここでは行わず、
     * オーケストレータ側（`workspaceState`を読む`runner.ts`。次の依頼）が正しいcwdで
     * 開き直す（design.md §16.10の7）。
     */
    private readonly isTaskManagedThread: (threadId: string) => boolean = () => false,
    /**
     * インポートボタン（issue #227）を押したときに呼ぶ。設定パネルを表示して
     * 「他エージェントからの設定インポート」のセクションを展開する実処理は
     * `extension.ts`側（`ControlPanelViewProvider.revealSection`と
     * `codex.controlPanel.focus`コマンド）に委ねる。ここでは呼ぶことだけを約束し、
     * 実際にパネルを持たないユニットテストからは差し替えて「呼ばれたか」だけを見る。
     */
    private readonly revealImportSection: () => void | Promise<void> = () => undefined,
    /** テスト用の差し替え口。既定は実際にapp-serverプロセスへ繋ぐ本物の接続。 */
    connectionFactory: (
      onNotification: NotificationHandler,
      onServerRequest: ServerRequestHandler,
      onDisconnect: () => void,
      /** プロファイルのホーム（`CODEX_HOME`）。省略は既定のアカウント（Issue #2427）。 */
      profileHome?: string,
    ) => AppServerConnectionPort = (onNotification, onServerRequest, onDisconnect) =>
      new AppServerConnection(codexPath, log, onNotification, onServerRequest, onDisconnect),
    /** セッション引き継ぎ（issue #694）でtranscript相当（rollout）のパスを解決する口。 */
    private readonly store?: SessionStore,
    /** モデルとeffortのセッション別保存先（issue #844）。 */
    private readonly sessionSettings?: SessionModelSettingsStore,
    /**
     * 引き継ぎのポインタファイル（Issue #1079）を書く場所。`ExtensionContext.
     * globalStorageUri.fsPath` を渡す。リポジトリ内には置かない（push事故と
     * working treeの汚れを避けるため）。未指定なら引き継ぎ自体を断る。
     */
    private readonly globalStorageDir?: string,
    /** お気に入り（Issue #1366）の永続化先。未指定なら何も永続化しないno-op。 */
    pinnedSessions?: PinnedSessionStore,
    /** タブ名の自動付け直し（Issue #1426）。渡さなければ自動で付け直さない。 */
    private readonly autoName?: SessionAutoNameHost,
    private readonly limitResumeStore?: MementoLike,
    /** 会話ごとのアカウントのプロファイル（Issue #2427）。 */
    private readonly profileHost?: CodexProfileHost,
  ) {
    super(pinnedSessions, 'codex');
    this.catalog = new CommandCatalog(this.fs);
    this.local = new CodexLocalSessions({
      endpoints: () => readLocalInferenceEndpoints().endpoints,
    });
    this.connectionFactory = (onNotification, onServerRequest, onDisconnect, profileHome) =>
      this.local.guard(
        connectionFactory(onNotification, onServerRequest, onDisconnect, profileHome),
      );
    this.loginCommandFor =
      profileHost?.loginCommand ?? ((home) => codexLoginCommand(home, codexPath()));
    this.connection = this.connectionFactory(
      (method, params) => this.routeNotification(method, params, undefined),
      (request) => this.routeServerRequest(request, undefined),
      () => this.handleConnectionLost(undefined),
    );
    this.conversations = new CodexConversations(
      this.connection,
      log,
      () => readConfig().codex,
      (id) => this.findExactByThreadId(id, undefined) !== undefined,
      (id) => this.takeoverRefusalFor(id),
      (id) => this.mustStayLocal(id),
    );
  }

  override setLocalInferenceSessions(store: LocalInferenceSessionStore): void {
    super.setLocalInferenceSessions(store);
    this.local.setStore(store);
  }

  /** 会話の内容を、別のモデルへ見せてはならないか。記録を失った会話も含めて判定する。 */
  mustStayLocal(threadId: string): boolean {
    return this.local.mustStayLocal(threadId);
  }

  protected override conversationInferenceFor(threadId: string | undefined): ConversationInference {
    return threadId !== undefined && this.local.mustStayLocal(threadId) ? 'local' : 'cloud';
  }

  protected override conversationInferenceOf(entry: ChatPanel): ConversationInference {
    return entry.localLaunch === undefined ? super.conversationInferenceOf(entry) : 'local';
  }

  private threadIdOf(entry: ChatPanel): string | undefined {
    return (
      entry.session.threadId ??
      [...this.panels.entries()].find(([, candidate]) => candidate === entry)?.[0]
    );
  }

  /** 途中でモデルとeffortを変えさせない会話か。始めたときの推論先とモデルで動く（Issue #2422）。 */
  private isModelFixed(entry: ChatPanel): boolean {
    const id = this.threadIdOf(entry);
    return (
      entry.localLaunch !== undefined ||
      (id !== undefined && this.local.selectionOf(id) !== undefined)
    );
  }

  /** 会話の設定欄に出す、ローカルの推論先の名前。外部のモデルの会話なら`undefined`。 */
  private localInferenceLabel(entry: ChatPanel): string | undefined {
    if (!this.isModelFixed(entry)) {
      return undefined;
    }
    const id = this.threadIdOf(entry);
    const launch = id === undefined ? entry.localLaunch : this.local.launchOf(id);
    return launch === undefined
      ? '未確認'
      : `${launch.endpoint.label}（${launch.endpoint.baseUrl}）`;
  }

  /** 会話の設定欄で、読み込みの状態を調べるモデル（Issue #2436）。 */
  protected override localModelRef(entry: ChatPanel): LocalModelRef | undefined {
    const id = this.threadIdOf(entry);
    return id === undefined
      ? localModelRefOf(entry.localLaunch, undefined)
      : localModelRefOf(this.local.launchOf(id), this.local.selectionOf(id));
  }

  /** ローカルの会話の届く先を、会話へ残す（Issue #2422）。 */
  private noteLocalLaunch(entry: ChatPanel, launch: LocalLaunch): void {
    entry.session.noteLocalEvent(`local-inference:${randomUUID()}`, describeLocalLaunch(launch));
  }

  /** ローカルの会話を始めてよいか照合する。断られたら理由を知らせて`undefined`を返す。 */
  private async prepareLocal(
    choice: LocalInferenceChoice,
    expectedDigest?: string,
    notifyFailure = true,
  ): Promise<LocalLaunch | undefined> {
    const result = await withLocalInferenceProgress((signal) =>
      this.local.prepare(choice, expectedDigest, signal),
    );
    if (result.ok) {
      return result.launch;
    }
    this.log.warn(`ローカルの会話を開始できません: ${result.message}`);
    if (notifyFailure) {
      void vscode.window.showErrorMessage(`Codex: ${result.message}`);
    }
    return undefined;
  }

  /**
   * 今の会話に続く新しい会話の推論先（Issue #2422）。ローカルの会話は、同じ接続先・同じ中身の
   * モデルを照合し直して引き継ぐ。`ok`が`false`なら新しい会話を開いてはならない。
   */
  private async successorInference(
    entry: ChatPanel,
    notifyFailure = true,
  ): Promise<{ ok: true; launch?: LocalLaunch } | { ok: false }> {
    const id = this.threadIdOf(entry);
    // スレッドidが決まる前の会話は、始めるときに照合した推論先で判断する
    const starting = entry.localLaunch && {
      endpointId: entry.localLaunch.endpoint.id,
      modelId: entry.localLaunch.modelId,
      modelDigest: entry.localLaunch.modelDigest,
    };
    const selection = (id === undefined ? undefined : this.local.selectionOf(id)) ?? starting;
    if (selection !== undefined) {
      const launch = await this.prepareLocal(selection, selection.modelDigest, notifyFailure);
      return launch === undefined ? { ok: false } : { ok: true, launch };
    }
    if (id === undefined || !this.local.isUnrecorded(id)) {
      return { ok: true };
    }
    const message =
      'ローカルのモデルと交わした会話ですが、推論先の記録が無いため、新しい会話へ引き継げません';
    this.log.warn(message);
    if (notifyFailure) {
      void vscode.window.showErrorMessage(`Codex: ${message}`);
    }
    return { ok: false };
  }

  /** ローカルの推論先を選んで新しい会話を開く（Issue #2422）。照合に通らなければ開かない。 */
  async openNewLocal(
    cwd: string,
    choice: LocalInferenceChoice,
    config?: CodexConfig,
  ): Promise<string | undefined> {
    const launch = await this.prepareLocal(choice);
    return launch === undefined ? undefined : this.openLocal(cwd, launch, config);
  }

  private openLocal(
    cwd: string | undefined,
    launch: LocalLaunch,
    config?: CodexConfig,
    approvalFixed?: boolean,
  ): Promise<string | undefined> {
    return this.openNew(
      cwd,
      config,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      launch,
      approvalFixed,
    );
  }

  /** Mission Controlの会話画面だけで開いているか（タブの有無は`hasOpenSession`）。 */
  hasMissionControlSession(threadId: string): boolean {
    return this.conversations.owner(threadId) !== undefined;
  }

  /** プロファイルの接続。無ければ作る（子プロセスは最初のリクエストまで起動しない）。 */
  private profileConnectionFor(profile: CodexProfile): AppServerConnectionPort {
    const existing = this.profileConnections.get(profile.id);
    if (existing !== undefined) {
      return existing;
    }
    const id = profile.id;
    // 閉じた後の古い接続の遅れた通知・切断が、同じIDで作り直した接続の会話へ及ばないようにする
    const current = (): boolean => this.profileConnections.get(id) === created;
    const created: AppServerConnectionPort = this.connectionFactory(
      (method, params) => {
        if (current()) this.routeNotification(method, params, id);
      },
      (request) =>
        current()
          ? this.routeServerRequest(request, id)
          : Promise.reject(new Error('閉じたプロファイルの接続からの要求です')),
      () => {
        if (current()) this.handleConnectionLost(id);
      },
      profile.homeDir,
    );
    this.profileConnections.set(id, created);
    return created;
  }

  private async readAccountOn(connection: AppServerConnectionPort): Promise<AccountView> {
    await connection.ensureStarted();
    const response = await connection.request('account/read', {});
    if (response.error !== undefined) {
      throw new Error(response.error.message);
    }
    return parseAccountRead(response.result);
  }

  /** 開いているエントリのうち、そのプロファイル（`undefined`は既定）の会話。脇道の質問を含む。 */
  private profileEntries(profileId: string | undefined): ChatPanel[] {
    return [...this.allPanels(), ...this.sideQuestionEntries.values()].filter(
      (e) => e.profileId === profileId && !e.disposed,
    );
  }

  /** 準備が済んだが、まだエントリを作っていない起動の数。閉じる処理との競合を防ぐ。 */
  private readonly profileLeases = new Map<string, number>();
  private shuttingDown = false;

  private leaseProfile(id: string): () => void {
    this.profileLeases.set(id, (this.profileLeases.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.profileLeases.get(id) ?? 1) - 1;
      if (left <= 0) this.profileLeases.delete(id);
      else this.profileLeases.set(id, left);
    };
  }

  /**
   * プロファイルの会話を始めてよいか確かめ、使う接続を返す（Issue #2427）。IDが無ければ既定の
   * アカウントで、待ち時間を足さない。解決できないときに既定のアカウントへ切り替えない。
   * 返した`release`は、その接続でエントリを作ったら（`buildEntry`が）呼ぶ。
   */
  private async prepareProfile(profileId: string | undefined): Promise<ProfileLaunchResult> {
    if (profileId === undefined) {
      return { ok: true, profile: undefined };
    }
    // 判定の間に接続を閉じられないよう、先に予約しておく
    const release = this.leaseProfile(profileId);
    const fail = (message: string): ProfileLaunchResult => {
      release();
      this.closeIdleProfileConnection(profileId);
      return { ok: false, message };
    };
    if (this.shuttingDown) {
      return fail('拡張機能を終了しています');
    }
    if (this.relogining.has(profileId)) {
      return fail('このプロファイルはログインの確認中です。少し待ってからやり直してください');
    }
    // 再ログインの確認が通っていない間は、そのときと同じく起動していないプロファイルとも比べる
    const decision = await decideCodexProfileLaunch(profileId, {
      ...this.launchDeps(),
      ...(this.unverifiedProfiles.has(profileId)
        ? { knownOtherAccounts: (excludeId: string) => this.readOtherProfileAccounts(excludeId) }
        : {}),
    });
    if (decision.kind !== 'ok') {
      return fail(decision.message);
    }
    const connection = this.profileConnections.get(profileId);
    if (this.shuttingDown || connection === undefined) {
      return fail('プロファイルの接続が閉じられました');
    }
    this.unverifiedProfiles.delete(profileId);
    this.profileNames.set(profileId, decision.profile.name);
    try {
      this.profileHomeSettings.set(
        profileId,
        await readProfileHomeSettings(this.fs, decision.profile.homeDir),
      );
    } catch (e) {
      // 表示用の値なので、読めなくても会話は始める（既定のホームの値で表示する）
      this.log.warn(`プロファイルの設定ファイルを読めませんでした: ${errorMessage(e)}`);
    }
    return { ok: true, profile: { id: profileId, connection, release } };
  }

  /** プロファイルの起動の判定に渡す部品。起動し直した後の確認も同じものを通す。 */
  private launchDeps(): CodexProfileLaunchDeps {
    const host = this.profileHost;
    return {
      store: host?.store,
      defaultHome: this.codexHome,
      ensureLayout: host?.ensureLayout ?? ensureCodexProfileLayout,
      readAccount: async (profile) => {
        const account = await this.readAccountOn(this.profileConnectionFor(profile));
        this.profileAccounts.set(profile.id, { name: profile.name, account });
        return account;
      },
      readDefaultAccount: async () => {
        try {
          return await this.readAccountOn(this.connection);
        } catch (e) {
          this.log.warn(`既定のアカウントを確認できませんでした: ${errorMessage(e)}`);
          return undefined;
        }
      },
      knownOtherAccounts: (excludeId) =>
        [...this.profileAccounts.entries()]
          .filter(([id]) => id !== excludeId && this.profileConnections.has(id))
          .map(([id, v]) => ({ id, name: v.name, account: v.account })),
      loginCommand: this.loginCommandFor,
      warn: (message) => this.log.warn(message),
    };
  }

  /** 会話を持たない接続を閉じる。ログイン前のプロファイルでapp-serverを残さないため。 */
  private closeIdleProfileConnection(profileId: string): void {
    if (this.profileEntries(profileId).length === 0 && !this.profileLeases.has(profileId)) {
      this.closeConnection(profileId);
    }
  }

  private closeConnection(profileId: string): void {
    const connection = this.profileConnections.get(profileId);
    this.profileConnections.delete(profileId);
    this.profileAccounts.delete(profileId);
    this.profileHomeSettings.delete(profileId);
    this.profileNames.delete(profileId);
    this.unverifiedProfiles.delete(profileId);
    // 作り直した接続は別のアカウントになりうるので、前の値は持ち越さない
    this.profileUsage.clear(profileId);
    connection?.dispose();
  }

  /**
   * 全プロファイルのアカウントを読む。起動済みの接続はそれで、未起動のものは一時的なapp-serverを
   * 起動して読み、読み終えたら必ず閉じる（`auth.json`は読まない）。読めないものは`account`が
   * `undefined`。重複の確認に使う（Issue #2427）。
   */
  async readAllProfileAccounts(
    excludeId?: string,
  ): Promise<Array<{ id: string; name: string; account: AccountView | undefined }>> {
    const profiles = (await this.profileHost?.store.list?.()) ?? [];
    return Promise.all(
      profiles
        .filter((profile) => profile.id !== excludeId)
        .map(async (profile) => ({
          id: profile.id,
          name: profile.name,
          account: await this.readProfileAccountOnce(profile),
        })),
    );
  }

  /** 既定のアカウント。読めなければ`undefined`。 */
  readDefaultAccount(): Promise<AccountView | undefined> {
    return this.launchDeps().readDefaultAccount();
  }

  private async readOtherProfileAccounts(
    excludeId: string,
  ): Promise<Array<{ id: string; name: string; account: AccountView }>> {
    const all = await this.readAllProfileAccounts(excludeId);
    return all.flatMap((p) => (p.account === undefined ? [] : [{ ...p, account: p.account }]));
  }

  private async readProfileAccountOnce(profile: CodexProfile): Promise<AccountView | undefined> {
    const started = this.profileConnections.get(profile.id);
    const connection =
      started ??
      this.connectionFactory(
        () => undefined,
        () => Promise.reject(new Error('アカウントの確認用の一時的な接続です')),
        () => undefined,
        profile.homeDir,
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('時間内に応答がありませんでした')),
        PROFILE_ACCOUNT_READ_TIMEOUT_MS,
      );
    });
    try {
      return await Promise.race([this.readAccountOn(connection), timeout]);
    } catch (e) {
      this.log.warn(`プロファイルのアカウントを確認できませんでした: ${errorMessage(e)}`);
      return undefined;
    } finally {
      clearTimeout(timer);
      // 起動済みの接続は会話が使っているので閉じない。一時的なものだけ閉じる
      if (started === undefined) connection.dispose();
    }
  }

  /** プロファイルごとに開いている会話の数（脇道の質問を含む）。削除の確認などに使う。 */
  profileConversationCounts(): ReadonlyMap<string, number> {
    const counts = new Map<string, number>();
    for (const entry of [...this.allPanels(), ...this.sideQuestionEntries.values()]) {
      if (entry.profileId !== undefined && !entry.disposed) {
        counts.set(entry.profileId, (counts.get(entry.profileId) ?? 0) + 1);
      }
    }
    return counts;
  }

  /**
   * プロファイルの接続を閉じる。プロファイルを削除する前に呼ぶ。開いている会話か、始めようと
   * している途中の会話があれば閉じずに理由を返す（接続を切ると会話が失敗扱いになるため）。
   */
  closeProfileConnection(profileId: string): { ok: true } | { ok: false; reason: string } {
    const open = this.profileEntries(profileId).length;
    if (open > 0 || this.profileLeases.has(profileId)) {
      return {
        ok: false,
        reason:
          open > 0
            ? `このプロファイルの会話が${String(open)}件開いています。先に閉じてください`
            : 'このプロファイルの会話を開始している途中です。少し待ってからやり直してください',
      };
    }
    this.closeConnection(profileId);
    return { ok: true };
  }

  /** そのプロファイルの会話（開始待ちを含む）の画面を、使用率などの変更に合わせて描き直す。 */
  private postProfileEntries(profileId: string): void {
    for (const entry of this.profileEntries(profileId)) {
      this.postState(entry);
    }
  }

  /** 状態欄に出すプロファイルの使用率。既定のアカウントの会話には付けない。 */
  private profileUsageViewOf(
    entry: ChatPanel,
  ): (CodexProfileUsageView & { name: string }) | undefined {
    const id = entry.profileId;
    if (id === undefined) return undefined;
    return {
      ...this.profileUsage.view(id),
      name: sanitizeInlineText(this.profileNames.get(id) ?? id, 40),
    };
  }

  private readonly usageReads = new Set<string>();

  /**
   * プロファイルの接続で`account/rateLimits/read`を読み、状態欄を更新する（Issue #2427）。
   * 失敗したら古い値を捨てて「取得できない」と出す。接続を作り直された後の遅れた応答は捨てる。
   */
  private refreshProfileUsage(profileId: string): void {
    const connection = this.profileConnections.get(profileId);
    if (connection === undefined || this.usageReads.has(profileId)) return;
    this.usageReads.add(profileId);
    const stillCurrent = (): boolean => this.profileConnections.get(profileId) === connection;
    void (async () => {
      try {
        await connection.ensureStarted();
        const response = await connection.request('account/rateLimits/read', null);
        if (!stillCurrent()) return;
        if (response.error !== undefined) throw new Error(response.error.message);
        this.profileUsage.applyRead(profileId, response.result, Date.now());
      } catch (e) {
        if (!stillCurrent()) return;
        this.profileUsage.markFailed(profileId);
        this.log.warn(`プロファイルの使用率を取得できませんでした: ${errorMessage(e)}`);
      } finally {
        this.usageReads.delete(profileId);
        if (stillCurrent()) this.postProfileEntries(profileId);
      }
    })();
  }

  /** 既定のアカウントへのログインの案内。設定パネルの`codex login`と同じコマンド。 */
  private defaultLoginCommand(): string {
    const configured = readConfig().codexHome.trim();
    return configured === '' ? 'codex login' : codexLoginCommand(configured);
  }

  /** 通知から読んだ認証の変化を、来た接続の会話へだけ当てる。別の接続の会話には触れない。 */
  private applyAuthSignal(signal: AuthSignal, source: string | undefined): void {
    if (signal === undefined) return;
    if (signal.kind === 'expired' && signal.threadId !== undefined) {
      const target = this.findNotificationTarget(signal.threadId, source);
      if (target !== undefined) this.noteAuthExpired(target);
      return;
    }
    for (const entry of this.allPanels().filter((e) => e.profileId === source)) {
      if (signal.kind === 'expired') this.noteAuthExpired(entry);
      else entry.authNoticed = false;
    }
  }

  /**
   * 認証切れをその会話だけに案内する（Issue #2427）。同じ認証切れは重ねて出さない。
   * 既定のアカウントへは切り替えず、失敗したターンも自動で送り直さない。
   */
  private noteAuthExpired(entry: ChatPanel): void {
    // ローカルの会話はアカウントを使わない（Issue #2422）
    if (entry.disposed || entry.authNoticed || this.isModelFixed(entry)) return;
    entry.authNoticed = true;
    void this.announceAuthExpired(entry).catch((e: unknown) => {
      this.log.warn(`認証切れの案内を出せませんでした: ${errorMessage(e)}`);
    });
  }

  private async announceAuthExpired(entry: ChatPanel): Promise<void> {
    const id = entry.profileId;
    const stamp = Date.now();
    if (id === undefined) {
      const command = this.defaultLoginCommand();
      entry.session.noteLocalEvent(
        `auth-expired:${String(stamp)}`,
        `認証が切れています。ターミナルで \`${command}\` を実行して再ログインし、もう一度送ってください。`,
      );
      this.offerLogin(`「${entry.title}」の認証が切れています。再ログインしてください。`, command);
      return;
    }
    const profile = await this.profileHost?.store.get(id).catch(() => undefined);
    const name = sanitizeInlineText(profile?.name ?? this.profileNames.get(id) ?? id, 40);
    if (entry.disposed) return;
    if (profile === undefined) {
      entry.session.noteLocalEvent(
        `auth-expired:${String(stamp)}`,
        `この会話のプロファイル（${name}）の認証が切れています。プロファイルが見つからないため、再ログインを案内できません。既定のアカウントには切り替えていません。`,
      );
      return;
    }
    const command = this.loginCommandFor(profile.homeDir);
    entry.session.noteLocalEvent(
      `auth-expired:${String(stamp)}`,
      `この会話のプロファイル（${name}）の認証が切れています。ターミナルで \`${command}\` を実行して再ログインし、通知の「ログインし直した」を選んでください。既定のアカウントには切り替えていません。`,
    );
    this.offerLogin(
      `「${entry.title}」のプロファイル（${name}）の認証が切れています。再ログインしてください。`,
      command,
      id,
    );
  }

  /** ログインの案内の通知。端末へはコマンドを入力するだけで、実行は利用者が行う。 */
  private offerLogin(message: string, command: string, profileId?: string): void {
    const login = 'ターミナルでログイン';
    const done = 'ログインし直した';
    const buttons = profileId === undefined ? [login] : [login, done];
    const finish = (picked: string | undefined): void => {
      if (picked === done && profileId !== undefined) {
        void this.reloginProfile(profileId).then((r) => this.reportRelogin(r));
      }
    };
    void vscode.window.showWarningMessage(message, ...buttons).then((picked) => {
      if (picked !== login) {
        finish(picked);
        return;
      }
      try {
        typeLoginCommand(command);
      } catch (e) {
        this.log.warn(`ログイン用の端末を開けませんでした: ${errorMessage(e)}`);
        return;
      }
      if (profileId !== undefined) {
        void vscode.window
          .showInformationMessage('端末でログインを終えたら選んでください。', done)
          .then(finish);
      }
    });
  }

  private reportRelogin(result: { ok: boolean; message: string }): void {
    if (result.ok) {
      void vscode.window.showInformationMessage(`Codex: ${result.message}`);
    } else {
      void vscode.window.showWarningMessage(`Codex: ${result.message}`);
    }
  }

  /** 起動し直してよい状態か。実行中のターン・承認待ち・開始途中があれば理由を返す。 */
  private reloginBlocker(profileId: string): string | undefined {
    if (this.profileLeases.has(profileId)) {
      return 'このプロファイルの会話を開始している途中です。少し待ってからやり直してください';
    }
    const pending = new Set<ChatPanel>(this.pendingStarts.values());
    for (const entry of this.profileEntries(profileId)) {
      const state = entry.session.getState();
      if (pending.has(entry)) {
        return 'このプロファイルの会話を開始している途中です。少し待ってからやり直してください';
      }
      if (state.busy || state.turnId !== undefined) {
        return 'このプロファイルの会話が実行中です。終わってからやり直してください';
      }
      if (state.approvals.length > 0 || state.prompts.length > 0) {
        return 'このプロファイルの会話が承認・回答を待っています。先に応答してください';
      }
      if (state.restore?.state === 'loading') {
        return 'このプロファイルの会話を読み込んでいる途中です。少し待ってからやり直してください';
      }
    }
    return undefined;
  }

  /**
   * 端末で再ログインした後に、そのプロファイルの接続だけを起動し直して確かめ、開いている会話を
   * 新しい接続でresumeし直す（Issue #2427）。端末の`codex login`は資格情報のファイルを書くだけで、
   * 起動済みのapp-serverが読み直すかは分からないため。既定の接続と他のプロファイルには触れない。
   * 起動し直しの間は予約（lease）とresume待ちの状態で、送信・開始・閉じる操作を止める。
   */
  async reloginProfile(profileId: string): Promise<{ ok: boolean; message: string }> {
    const connection = this.profileConnections.get(profileId);
    if (this.shuttingDown) return { ok: false, message: '拡張機能を終了しています' };
    if (this.profileHost?.store === undefined) {
      return { ok: false, message: 'プロファイルを使えません' };
    }
    if (this.relogining.has(profileId)) {
      return { ok: false, message: 'すでにログインを確認しています' };
    }
    if (connection === undefined) {
      return {
        ok: true,
        message: 'このプロファイルの接続は起動していません。会話を開くときにログインを確かめます',
      };
    }
    if (connection.restart === undefined) {
      return { ok: false, message: 'この接続は起動し直せません' };
    }
    const blocker = this.reloginBlocker(profileId);
    if (blocker !== undefined) return { ok: false, message: blocker };

    // ここから起動し直しの完了まで、確認と状態の切り替えの間に`await`を挟まない
    const release = this.leaseProfile(profileId);
    this.relogining.add(profileId);
    const before = this.profileAccounts.get(profileId)?.account;
    const targets = [...this.panels.values()].filter(
      (e) =>
        e.profileId === profileId &&
        !e.disposed &&
        e.session.threadId !== undefined &&
        // 前回の確認が通らず止めた会話も、今回通れば読み込み直す
        (e.session.getState().restore === undefined || this.reloginBlocked.has(e)),
    );
    for (const entry of targets) {
      // 送信は`restore`が立っている間は捨てられる。新しい接続へresumeするまで止める
      const threadId = entry.session.threadId;
      if (threadId !== undefined) entry.session.deferResume(threadId);
    }
    try {
      this.profileUsage.clear(profileId);
      connection.restart();
      // 再ログインの確認は、まだ起動していないプロファイルも含めて重複を調べる
      const decision = await decideCodexProfileLaunch(profileId, {
        ...this.launchDeps(),
        knownOtherAccounts: (excludeId) => this.readOtherProfileAccounts(excludeId),
      });
      const entries = this.profileEntries(profileId);
      let result: { ok: boolean; message: string };
      if (decision.kind === 'ok') {
        const changed = before !== undefined && !isSameChatgptAccount(before, decision.account);
        for (const entry of entries) entry.authNoticed = false;
        if (changed) {
          const note = `ログインしたアカウントが変わりました（${sanitizeInlineText(before.identity ?? '不明', 60)} から ${sanitizeInlineText(decision.account.identity ?? '不明', 60)}）。この会話は新しいアカウントで続けます。`;
          for (const entry of entries) {
            entry.session.noteLocalEvent(`auth-account-changed:${String(Date.now())}`, note);
          }
        }
        result = { ok: true, message: 'ログインを確認しました。会話を読み込み直します' };
      } else {
        result = {
          ok: false,
          message: decision.message,
        };
        for (const entry of entries) {
          entry.session.noteLocalEvent(`auth-relogin-failed:${String(Date.now())}`, result.message);
        }
      }
      if (decision.kind !== 'ok') {
        this.unverifiedProfiles.add(profileId);
        // 重複・未ログインのアカウントでresumeすると、そのまま送信できてしまう。読み込み直さず、
        // 失敗状態にして送信を止める（表示済みの履歴と待ち行列はそのまま残る）
        for (const entry of targets) {
          this.reloginBlocked.add(entry);
          entry.session.resumeFailed(result.message);
        }
        return result;
      }
      for (const entry of targets) this.reloginBlocked.delete(entry);
      // 確認は済んだので読み込みを許す。二重の確認と接続を閉じる操作は、予約が引き続き止める
      this.unverifiedProfiles.delete(profileId);
      this.relogining.delete(profileId);
      await Promise.allSettled(targets.map((entry) => this.reconnectAfterRelogin(entry)));
      this.refreshProfileUsage(profileId);
      return result;
    } catch (e) {
      // 起動し直しや確認そのものの失敗。会話を「読み込み中」のまま残さず、やり直せる状態にする
      const message = `ログインを確認できませんでした: ${errorMessage(e)}`;
      this.log.error(message);
      this.unverifiedProfiles.add(profileId);
      for (const entry of targets) {
        this.reloginBlocked.add(entry);
        entry.session.resumeFailed(message);
      }
      return { ok: false, message };
    } finally {
      this.relogining.delete(profileId);
      release();
    }
  }

  /** 再ログインの確認中か、確認が通っていないプロファイルの会話か。通るまで読み込ませない。 */
  private isAwaitingRelogin(entry: ChatPanel): boolean {
    return (
      entry.profileId !== undefined &&
      (this.relogining.has(entry.profileId) || this.unverifiedProfiles.has(entry.profileId))
    );
  }

  private async reconnectAfterRelogin(entry: ChatPanel): Promise<void> {
    const threadId = entry.session.threadId;
    if (entry.disposed || threadId === undefined) return;
    try {
      await this.resumeHistoryThread(entry, threadId, entry.cwd);
    } catch (error) {
      this.releaseSessionMessaging(entry);
      entry.session.resumeFailed(resumeFailureMessage(error));
    }
  }

  private initialModelSettings(taskConfig?: CodexConfig, threadId?: string): SessionModelSettings {
    const stored =
      threadId === undefined ? undefined : this.sessionSettings?.get('codex', threadId);
    if (stored !== undefined) {
      return stored;
    }
    const config = taskConfig ?? readConfig().codex;
    return { model: config.model, effort: config.reasoningEffort };
  }

  /**
   * 通常の会話へ見せるメッセージング用MCPサーバ（Issue #1305）。`extension.ts`が立てて渡す。
   * 渡されなければ従来どおりMCPサーバ無しで開く。
   */
  private sessionMessaging: SessionMessagingHost | undefined;
  /**
   * 会話1つに割り当てたメッセージング用MCPの登録。タブを閉じたときに失効させるため、
   * `ChatPanel`をキーに持つ（`onTeardown`で`dispose`する）。
   */
  private readonly sessionMessagingRegistrations = new WeakMap<
    ChatPanel,
    SessionMessagingRegistration
  >();

  /** 通常の会話へ見せるメッセージング用MCPサーバを配線する（Issue #1305）。 */
  setSessionMessaging(host: SessionMessagingHost | undefined): void {
    this.sessionMessaging = host;
  }

  /**
   * この会話にメッセージング用MCPのURLを発行する（Issue #1305）。宛先はスレッドidが判ってから
   * 呼び出し側が`bind`する。タスク実行の会話（`taskManaged`）には、WebGPTとの議論を始める
   * ツール（Issue #2051）を見せない。
   */
  private registerSessionMessaging(entry: ChatPanel): SessionMessagingRegistration | undefined {
    // 話す相手の会話は外部のモデルで動くため、ローカルの会話には渡さない（Issue #2422）
    if (this.conversationInferenceOf(entry) === 'local') return undefined;
    return this.sessionMessaging?.register(
      'codex',
      entry.taskManaged
        ? undefined
        : {
            webGptDiscussion: (args) => this.webGptToolRequests.request(entry, args),
            // 新しい会話2つに議論させるツール（Issue #2622）
            debate: (request) => this.startDebateFromTool(entry, request),
            // エージェントが自分のmodel/effortを変えるツール（Issue #2053）
            sessionProfile: (args) => this.setSessionProfileFromTool(entry, args),
            // ロードマップのオーケストレータモードを起動するツール（Issue #2070）
            startRoadmapOrchestrator: (args) => this.startRoadmapOrchestratorFromTool(entry, args),
          },
    );
  }

  /**
   * model/effortを書き換え、永続化と表示をそろえる。UIからの変更とエージェントのツール
   * 呼び出し（Issue #2053）の共通経路。実セッションへは次の`turn/start`で載る
   * （`appserver/chatSession.ts`）。
   */
  private async updateModelSettings(
    entry: ChatPanel,
    next: SessionProfile,
    origin: 'hand' | 'agent',
  ): Promise<boolean> {
    if (origin === 'hand') {
      this.noteProfilePickedByHand(entry, next);
    }
    const modelChanged = next.model !== entry.modelSettings.model;
    if (modelChanged) {
      this.noteModelChangedByHand(entry, next.model);
    }
    entry.modelSettings.model = next.model;
    entry.modelSettings.effort = next.effort;
    if (modelChanged) {
      this.discardObservedModelOfPreviousSetting(entry);
    }
    const saved = await this.persistModelSettings(entry);
    this.postState(entry);
    return saved;
  }

  protected override autoModelPort(
    entry: ChatPanel,
  ): ReturnType<BaseChatViewManager<ChatPanel>['autoModelPort']> {
    return {
      currentModel: () => entry.modelSettings.model,
      isModelFixed: () => this.isModelFixed(entry),
      switchModel: (model) => this.switchAutoModel(entry, model),
      note: (text) => entry.session.noteLocalEvent(`autoModel:${randomUUID()}`, text),
      warn: (message) => this.log.warn(message),
      usedPercent: () => {
        const usage = entry.session.getState().usage;
        const isReset = usage?.resetsAt !== undefined && usage.resetsAt * 1000 <= Date.now();
        return isReset ? undefined : usage?.usedPercent;
      },
      executable: () => readConfig().executablePath,
    };
  }

  /** 自動で選んだモデルへ切り替える。次の`turn/start`で載る（Issue #2426）。 */
  private async switchAutoModel(entry: ChatPanel, model: string): Promise<UndoSwitch> {
    const before = { ...entry.modelSettings };
    const heldBefore = entry.autoModelHeldEffort;
    const effort = this.effortForAutoModel(
      entry,
      before.effort,
      effortsFor(this.snapshotForEntry(entry).models, model),
    );
    const apply = async (next: SessionModelSettings): Promise<void> => {
      const modelChanged = next.model !== entry.modelSettings.model;
      entry.modelSettings.model = next.model;
      entry.modelSettings.effort = next.effort;
      if (modelChanged) {
        this.discardObservedModelOfPreviousSetting(entry);
      }
      await this.persistModelSettings(entry);
      this.postState(entry);
    };
    await apply({ model, effort });
    return async () => {
      // 切り替えた後に利用者が変えたモデルは、戻さない
      if (entry.modelSettings.model === model) {
        entry.autoModelHeldEffort = heldBefore;
        await apply(before);
      }
    };
  }

  protected override taskProfilePort(
    entry: ChatPanel,
  ): ReturnType<BaseChatViewManager<ChatPanel>['taskProfilePort']> {
    return {
      current: () => ({ model: entry.modelSettings.model, effort: entry.modelSettings.effort }),
      models: () => this.snapshotForEntry(entry).models,
      fallbackEfforts: undefined,
      switchProfile: (next) => this.switchTaskProfile(entry, next),
      log: (text) => this.log.info(text),
    };
  }

  /** 作業の変わり目でmodelとeffortを変える（Issue #2844）。次の`turn/start`で載る。 */
  private async switchTaskProfile(
    entry: ChatPanel,
    next: SessionModelSettings,
  ): Promise<UndoSwitch> {
    const before = { ...entry.modelSettings };
    const apply = async (settings: SessionModelSettings): Promise<void> => {
      const modelChanged = settings.model !== entry.modelSettings.model;
      entry.modelSettings.model = settings.model;
      entry.modelSettings.effort = settings.effort;
      if (modelChanged) {
        this.discardObservedModelOfPreviousSetting(entry);
      }
      await this.persistModelSettings(entry);
      this.postState(entry);
    };
    entry.autoModelHeldEffort = undefined;
    await apply(next);
    return async () => {
      // 切り替えた後に利用者が変えた値は、戻さない
      if (entry.modelSettings.model === next.model && entry.modelSettings.effort === next.effort) {
        await apply(before);
      }
    };
  }

  /** エージェントが`start_roadmap_orchestrator`でロードマップのrunを起動する（Issue #2070）。 */
  private startRoadmapOrchestratorFromTool(
    entry: ChatPanel,
    args: StartRoadmapOrchestratorToolArgs,
  ): Promise<StartRoadmapOrchestratorToolResult> {
    // プロファイルはClaude Codeの会話だけ。黙って既定のアカウントで開かない（Issue #2427）
    if (args.profile !== undefined) {
      return Promise.resolve({
        accepted: false,
        reason: 'profileはClaude Codeの会話でだけ指定できます',
      });
    }
    const refusal = this.localTransferRefusal(entry, 'orchestrator');
    if (refusal !== undefined) return Promise.resolve({ accepted: false, reason: refusal });
    return startRoadmapOrchestratorFromTool(
      {
        engine: 'codex',
        folder: () => entry.cwd ?? currentWorkspaceFolder()?.uri.fsPath,
        note: (text) => entry.session.noteLocalEvent(`startRoadmap:${Date.now()}`, text),
        log: (text) => entry.trace.info(text),
      },
      args,
    );
  }

  /** エージェントが`set_session_profile`で自分のmodel/effortを変える（Issue #2053）。 */
  private setSessionProfileFromTool(
    entry: ChatPanel,
    args: SessionProfileToolArgs,
  ): Promise<SessionProfileToolResult> {
    return applySessionProfileTool(
      {
        current: () => ({ model: entry.modelSettings.model, effort: entry.modelSettings.effort }),
        models: () => this.snapshotForEntry(entry).models,
        apply: ({ next }) => this.updateModelSettings(entry, next, 'agent'),
        note: (text) => entry.session.noteLocalEvent(`sessionProfile:${Date.now()}`, text),
        log: (text) => entry.trace.info(text),
        effectiveFrom: '次の発言（turn/start）から効きます。今のターンは今の設定のまま続きます',
      },
      args,
    );
  }

  private readonly autoMcp = new Map<ChatPanel, OnDemandMcp>();

  private async advisorServers(entry: ChatPanel, resumeId?: string) {
    entry.advisor?.dispose();
    if (entry.taskManaged || !advisorEnabled()) return {};
    // 相談の先は外部のモデルなので、ローカルの会話には渡さない（Issue #2422）
    if (this.conversationInferenceOf(entry) === 'local') return {};
    entry.advisor = await openCodexAdvisor({
      connection: entry.connection,
      log: this.log,
      cwd: entry.cwd,
      resumeId,
      current: () => {
        const state = entry.session.getState();
        if (
          entry.disposed ||
          !state.busy ||
          state.restore !== undefined ||
          entry.loop.running ||
          !state.threadId ||
          this.panels.get(state.threadId) !== entry ||
          !state.turnId
        )
          return;
        return {
          sessionId: state.threadId,
          revision: state.turnId,
          model: state.observedModel?.model ?? entry.modelSettings.model,
        };
      },
      closed: () => entry.disposed || (!!resumeId && this.panels.get(resumeId) !== entry),
      busy: () => entry.session.getState().busy,
      budget: (entry.advisorBudget ??= { used: 0 }),
    });
    return entry.advisor?.codexServers() ?? {};
  }

  private async automaticServers(entry: ChatPanel): Promise<Record<string, unknown>> {
    if (!autoMcpEnabled() || !this.globalStorageDir || entry.taskManaged) return {};
    const existing = this.autoMcp.get(entry);
    if (existing) return existing.servers;
    try {
      await entry.connection.ensureStarted();
      const response = await entry.connection.request('config/read', { cwd: entry.cwd });
      if (entry.disposed) return {};
      const session =
        this.autoMcp.get(entry) ?? OnDemandMcp.create(this.globalStorageDir, response.result);
      if (!session) return {};
      this.autoMcp.set(entry, session);
      return session.servers;
    } catch (error) {
      this.log.warn(`自動MCPを準備できませんでした: ${errorMessage(error)}`);
      return {};
    }
  }

  /** 共通画面で購読したスレッドの実際の作業場所を、Git操作の前に読み直す。 */
  async matchesThreadRoot(threadId: string, cwd: string): Promise<boolean> {
    const { result } = await this.connection.request('thread/read', {
      threadId,
      includeTurns: false,
    });
    return (
      readThreadResponseId(result) === threadId &&
      (result as { thread: { cwd?: unknown } }).thread.cwd === cwd
    );
  }

  async disconnectMcp(): Promise<void> {
    const connection = this.active && this.autoMcp.get(this.active);
    if (!connection) {
      void vscode.window.showInformationMessage('自動接続を使うCodex会話を開いてください');
      return;
    }
    try {
      await connection.disconnect();
    } catch (error) {
      this.reportError(error);
    }
  }

  /**
   * 履歴から開いた会話（`thread/resume`）にもメッセージング用MCPを渡す（Issue #2051）。
   * スレッドidは既に判っているため、発行と同時に宛先を束縛する。既に割り当て済みなら
   * それを使う（再読込の`resume`で二重に発行しない）。
   */
  private async resumeThreadConfig(
    entry: ChatPanel,
    threadId: string,
  ): Promise<{ threadConfig: Record<string, unknown> } | undefined> {
    const servers = {
      ...(await this.automaticServers(entry)),
      ...(await this.advisorServers(entry, threadId)),
    };
    if (entry.disposed) throw new Error('会話は閉じられました');
    let messaging = this.sessionMessagingRegistrations.get(entry);
    if (messaging === undefined) {
      messaging = this.registerSessionMessaging(entry);
      if (messaging === undefined)
        return Object.keys(servers).length ? { threadConfig: { mcp_servers: servers } } : undefined;
      messaging.bind(threadId);
      this.sessionMessagingRegistrations.set(entry, messaging);
    }
    return { threadConfig: { mcp_servers: { ...servers, ...messagingMcpServers(messaging.url) } } };
  }

  private async resumeHistoryThread(
    entry: ChatPanel,
    threadId: string,
    cwd: string | undefined,
  ): Promise<void> {
    // 相談先を選んでいる間はまだthread/resumeがloadingにならない。再開を重ねても
    // 同じタブに二つのMCP接続を発行しない。
    if (entry.advisorResume) return entry.advisorResume;
    const connect = async (): Promise<void> => {
      await (this.local.selectionOf(threadId) === undefined
        ? this.connectHistoryThread(entry, threadId, cwd)
        : this.connectLocalThread(entry, threadId, cwd));
      // 記録から作業ディレクトリを読めなかった会話は、再開の応答の値を採る（Issue #2869）
      entry.cwd ??= entry.session.threadCwd;
    };
    const resume = connect();
    if (!advisorEnabled()) return resume;
    entry.advisorResume = resume;
    try {
      await resume;
    } finally {
      entry.advisorResume = undefined;
    }
  }

  /** ローカルの会話を再開する（Issue #2422）。推論先の照合は、接続の関門が`thread/resume`の前に行う。 */
  private async connectLocalThread(
    entry: ChatPanel,
    threadId: string,
    cwd: string | undefined,
  ): Promise<void> {
    // モデルの読み込みを待つ間と、照合できなかったときも、これまでのやり取りを読めるようにする
    await entry.session
      .showReadOnly(threadId)
      .catch((error: unknown) =>
        this.log.warn(`ローカルの会話の履歴を先に表示できません: ${errorMessage(error)}`),
      );
    await this.connectHistoryThread(entry, threadId, cwd);
    const launch = this.local.launchOf(threadId);
    if (launch === undefined || entry.disposed) {
      return;
    }
    entry.modelSettings = localModelSettings(launch);
    this.noteLocalLaunch(entry, launch);
  }

  private async connectHistoryThread(
    entry: ChatPanel,
    threadId: string,
    cwd: string | undefined,
  ): Promise<void> {
    const settings = await this.resumeThreadConfig(entry, threadId);
    // 設定を待つ間に再ログインの確認が始まることもあるので、読み込む直前に見る（Issue #2427）
    if (this.isAwaitingRelogin(entry)) {
      // 開いたばかりの会話はまだスレッドidを持たない。持たせておかないと、後から読み込めない
      entry.session.deferResume(threadId);
      throw new Error(
        'このプロファイルのログインを確認できていません。「会話を読み込む」で確認し直してください',
      );
    }
    try {
      await entry.session.resume(threadId, cwd, settings);
    } catch (error) {
      const message = errorMessage(error);
      if (
        cwd === undefined ||
        entry.disposed ||
        !message.includes('failed to load AGENTS.md instructions') ||
        !message.includes("bwrap: Can't mkdir /.git: Permission denied")
      ) {
        throw error;
      }

      const response = await entry.connection
        .request('config/read', { cwd })
        .catch(() => undefined);
      const result = response?.result as { config?: { default_permissions?: unknown } } | undefined;
      const profile = result?.config?.default_permissions;
      if (entry.disposed || typeof profile !== 'string' || profile.trim() === '') {
        throw error;
      }

      const retry = '既定の権限で再開';
      const choice = await vscode.window.showWarningMessage(
        '保存済みの権限で会話を再開できませんでした。',
        { modal: true, detail: `「${profile}」プロファイルで再開しますか？\n${cwd}` },
        retry,
      );
      if (choice !== retry || entry.disposed) {
        throw error;
      }
      await entry.session.resume(threadId, cwd, { ...settings, permissionProfile: profile });
    }
  }

  /**
   * 再開に失敗した会話のメッセージング用MCPを失効させる（Issue #2051）。読み込めていない
   * スレッドのURLを残さない。再試行（`resume`）では`resumeThreadConfig`が発行し直す。
   */
  private releaseSessionMessaging(entry: ChatPanel): void {
    entry.advisor?.dispose();
    this.sessionMessagingRegistrations.get(entry)?.dispose();
    this.sessionMessagingRegistrations.delete(entry);
  }

  /**
   * ChatGPT（Web）で画像を生成するMCPサーバ（Issue #1901）。設定が無効、または
   * サーバが未起動なら`undefined`を返す。`extension.ts`が渡す。
   */
  private imageGenerationMcp: () => ImageGenerationMcpHost | undefined = () => undefined;

  setImageGenerationMcp(host: () => ImageGenerationMcpHost | undefined): void {
    this.imageGenerationMcp = host;
  }

  protected override answerAsyncPrompt(
    entry: ChatPanel,
    requestId: number | string,
    submission: PromptSubmission,
  ): Promise<boolean> {
    return entry.session.answerAsyncPrompt(requestId, submission, this.configFor(entry));
  }

  /**
   * この会話の承認設定の持ち主（Issue #2797）。拡張機能が自動で動かす会話と、そこから開いた
   * 会話（`approvalFixed`）は固定、起動時に設定を渡した会話はその会話だけ、それ以外はCodex全体の設定。
   */
  private approvalScopeOf(entry: ChatPanel): SessionSettingsDetail['approvalScope'] {
    if (entry.taskManaged || entry.approvalFixed === true) return 'task';
    return entry.taskConfig === undefined ? 'global' : 'session';
  }

  /** 欄に出す承認の設定。固定なのに起動時の値が手元に無い会話（復元直後）は、空にして推測を出さない。 */
  private approvalViewOf(
    entry: ChatPanel,
  ): { approvalMode: string; sandbox: string; approvalLevel: ApprovalLevel | '' } | undefined {
    const own = entry.taskConfig;
    if (own !== undefined) {
      return {
        approvalMode: own.approvalMode,
        sandbox: own.sandbox,
        approvalLevel: levelFromCodexSettings(own) ?? '',
      };
    }
    return this.approvalScopeOf(entry) === 'task'
      ? { approvalMode: '', sandbox: '', approvalLevel: '' }
      : undefined;
  }

  /**
   * 分岐・復元・クリアなど、この会話の続きとして開く会話へ渡す設定（Issue #2797）。渡さないと、
   * 会話で厳しくした承認が、断りなくCodex全体の設定へ戻る。自動で動かす会話の設定は渡さない。
   * 引き継ぐのは権限の項目だけで、モデルなどは新しい会話と同じくCodex全体の設定から始める。
   * 承認が固定の会話（一時質問とその続き）は、値と固定の印を組で渡す（Issue #2883）。
   * 値が手元に無ければ印も渡さない。
   */
  private inheritedSettingsOf(entry: ChatPanel): InheritedSettings | undefined {
    const own = entry.taskConfig;
    if (own === undefined || entry.taskManaged) return undefined;
    return {
      config: {
        ...readConfig().codex,
        approvalMode: own.approvalMode,
        approvalsReviewer: own.approvalsReviewer,
        sandbox: own.sandbox,
        sandboxWritableRoots: own.sandboxWritableRoots,
        sandboxNetworkAccess: own.sandboxNetworkAccess,
        bypassApprovalsAndSandbox: own.bypassApprovalsAndSandbox,
      },
      approvalFixed: entry.approvalFixed === true,
    };
  }

  /**
   * 承認レベルを持ち主へ書く。固定の会話、同意の取り消し、確認を待つ間に設定が変わった場合は
   * 書かずに`false`を返す。
   */
  private async changeApprovalLevel(entry: ChatPanel, level: ApprovalLevel): Promise<boolean> {
    const scope = this.approvalScopeOf(entry);
    if (scope === 'task') return false;
    if (scope === 'global') return this.settings.updateApprovalLevel('codex', level);
    const current = entry.taskConfig;
    if (current === undefined) return false;
    const next = codexSettingsForLevel(level);
    // 読み取り専用の会話は「全確認」や「Auto」でも書き込めるようになるので、緩める確認を出す。
    // bypass中は既に制限が無いので、全承認以外へ変えるときの確認は省く
    const isAgreed = isUnsafeLevel(level)
      ? await this.settings.confirmCodexFullApproval()
      : current.bypassApprovalsAndSandbox ||
        (await this.settings.confirmPermissionChange(current, 'sandbox', next.sandbox));
    // 確認を待つ間に変わっていたら、同意した内容と違うので反映しない
    if (!isAgreed || entry.taskConfig !== current) return false;
    entry.taskConfig = { ...current, ...next, bypassApprovalsAndSandbox: false };
    return true;
  }

  /** 「承認の詳細」の1項目を持ち主へ書く（Issue #2797）。固定の会話では何もしない。 */
  private async changeApprovalDetail(
    entry: ChatPanel,
    key: 'approvalMode' | 'sandbox',
    value: string,
  ): Promise<void> {
    const scope = this.approvalScopeOf(entry);
    if (scope === 'global') {
      await this.settings.update(key, value);
      return;
    }
    const current = entry.taskConfig;
    const allowed: readonly string[] = key === 'sandbox' ? SANDBOX_MODES : APPROVAL_MODES;
    if (scope === 'task' || current === undefined || (value !== '' && !allowed.includes(value))) {
      return;
    }
    if (!(await this.settings.confirmPermissionChange(current, key, value))) return;
    // 確認を待つ間に変わっていたら、確認していない組み合わせになるので反映しない
    if (entry.taskConfig !== current) return;
    // bypassは個別の値より優先される。残すと、厳しくしたつもりの変更が効かない
    entry.taskConfig = { ...current, [key]: value, bypassApprovalsAndSandbox: false };
  }

  /** 会話かCodex全体の設定のうち、モデルとeffortをこのセッションの値で上書きする。 */
  private configFor(entry: ChatPanel): CodexConfig {
    const config = entry.taskConfig ?? readConfig().codex;
    // 追加ルート（Issue #2420）は`turn/start`の直前に実パスを引き直して反映する
    return applyRootsToCodexConfig(
      {
        ...config,
        model: entry.modelSettings.model,
        reasoningEffort: entry.modelSettings.effort,
      },
      entry.roots,
      entry.cwd,
    );
  }

  /**
   * 完了宣言の検証（issue #1447）の設定を組み立てる。設定で無効なら`undefined`を返す。
   * 判定の結果は`entry`の会話へ1行残す。
   */
  private buildLoopDoneCheck(entry: ChatPanel): LoopDoneCheckConfig | undefined {
    return createLoopDoneCheckConfig(
      readLoopDoneCheckConfig(this.reflexEnabledFor(entry)),
      reflexJudgeDeps(
        'codex',
        this.conversationInferenceOf(entry),
        readConfig().executablePath,
        (message) => this.log.warn(message),
        undefined,
      ),
      (result, iteration) =>
        entry.session.noteLocalEvent(
          `loopDoneCheck:${Date.now()}:${iteration}`,
          describeLoopDoneCheck(result),
        ),
    );
  }

  /**
   * ワークフローのタスクが始めるループ（`TaskSession.runLoop`）へ完了宣言の検証を足す
   * （issue #1450）。オーケストレーターが組み立てる計画は`normalizeLoopPlan`を通らないため、
   * 終了条件の無いループを除く判断もここで同じように行う
   */
  private withLoopDoneCheck(entry: ChatPanel, plan: LoopPlan): LoopPlan {
    if (plan.condition === '' || plan.doneCheck !== undefined) {
      return plan;
    }
    const doneCheck = this.buildLoopDoneCheck(entry);
    return doneCheck === undefined ? plan : { ...plan, doneCheck };
  }

  private settingsSnapshotFor(entry: ChatPanel): ReturnType<SettingsProvider['snapshot']> & {
    observed: ObservedModelView | undefined;
    profileUsage?: CodexProfileUsageView & { name: string };
    approvalLocked: boolean;
  } {
    const snapshot = this.snapshotForEntry(entry);
    const profileUsage = this.profileUsageViewOf(entry);
    return {
      ...snapshot,
      // 起動時に承認設定を決めた会話は、全体の設定ではなくこの会話の値を出す（Issue #2797）
      ...this.approvalViewOf(entry),
      approvalLocked: this.approvalScopeOf(entry) === 'task',
      ...(profileUsage === undefined ? {} : { profileUsage }),
      model: entry.modelSettings.model,
      reasoningEffort: entry.modelSettings.effort,
      efforts: effortsFor(snapshot.models, entry.modelSettings.model),
      // CLIが通知した実測値（Issue #2016）。選択欄は設定値のまま、入力欄の下に並べて出す
      observed: observedModelView(entry.modelSettings, entry.session.getState().observedModel),
    };
  }

  /**
   * 会話の設定の表示用の値。プロファイルの会話は、そのホームの`config.toml`の既定と
   * `models_cache.json`のモデル一覧で表示する（Issue #2427）。設定パネル全体は既定のまま。
   */
  private snapshotForEntry(entry: ChatPanel): ReturnType<SettingsProvider['snapshot']> {
    const snapshot = this.settings.snapshot();
    const own =
      entry.profileId === undefined ? undefined : this.profileHomeSettings.get(entry.profileId);
    if (own === undefined) {
      return snapshot;
    }
    return { ...snapshot, defaults: own.defaults, models: own.models ?? snapshot.models };
  }

  /**
   * 設定のモデルを変えたので、前のモデルの「実測」を出さない（Issue #2665）。モデルが変わった
   * ときだけ呼ぶ。effortだけの変更で呼ぶと、本当の食い違いの表示まで消してしまう。
   */
  private discardObservedModelOfPreviousSetting(entry: ChatPanel): void {
    if (
      shouldDiscardObservedModel(entry.modelSettings.model, entry.session.getState().observedModel)
    ) {
      entry.session.discardObservedModel();
    }
  }

  /** 保存に失敗したときだけ`false`を返す（保存しない会話・保存先が無い場合は`true`）。 */
  private async persistModelSettings(entry: ChatPanel, threadId?: string): Promise<boolean> {
    const id = threadId ?? entry.session.threadId;
    if (
      (threadId === undefined && !entry.persistModelSettings) ||
      id === undefined ||
      this.sessionSettings === undefined
    ) {
      return true;
    }
    try {
      await this.sessionSettings.set('codex', id, entry.modelSettings);
      return true;
    } catch (e) {
      this.log.warn(
        `セッションのモデル設定を保存できませんでした: ${e instanceof Error ? e.message : e}`,
      );
      return false;
    }
  }

  /**
   * 接続断（app-serverのクラッシュ等）を、開いている全スレッドの`ChatSession`へ伝える
   * （issue #354）。`AppServerConnection`は全スレッドで共有される単一プロセスのため、
   * ここで各セッションの保留中の承認・問い合わせを解放しないと、承認カードが
   * 永久にハングしたままになる。パネルやセッション状態自体は残す（テスト用の
   * `FakeAppServerConnection`は`onDisconnect`を呼ばないため、本番の接続でのみ働く）。
   *
   * 走査は`panels`だけでなく`allPanels()`（`pendingStarts`も含む）で行う。開始待ちの
   * エントリはthreadIdをまだ記録しておらず、宛先を照合できない要求は拒否するため
   * （F10-01。`findExactByThreadId`参照）今のところ解放すべき保留を持たないが、
   * 取りこぼしたときの症状が「承認カードが永久に固まる」であるため安全側に倒す。
   * 1セッションの解放が例外を投げても他セッションを解放し続けられるよう、
   * 個別にtry/catchで囲む（ここは`proc`の`exit`ハンドラから同期的に呼ばれるため、
   * 捕まえ損ねるとNodeの未捕捉例外になる）。
   */
  private handleConnectionLost(source: string | undefined): void {
    // 共通画面は既定の接続だけと結び付いている。プロファイルの接続が切れても触らない
    if (source === undefined) {
      this.conversations.disconnect();
    }
    // 切れた接続の会話だけを解放する。別のアカウントの承認待ちは生きている。脇道の質問も
    // 対象にする（回答の待ち合わせは`busy`が下りるまで終わらない）
    for (const entry of this.profileEntries(source)) {
      try {
        entry.session.releasePendingApprovals();
        // `turn/start`等を待っている最中に切れた場合、`busy: true`のままでは
        // 応答が二度と来ず画面が固まる。Claude側と同じ`turnFailed`まで戻す（issue #420）
        entry.session.markTurnFailed();
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        this.log.error(`接続断の後始末に失敗しました: ${reason}`);
      }
    }
  }

  /** そのスレッドの画面を開いているか。履歴の印に使う。 */
  isOpen(threadId: string): boolean {
    return this.panels.has(threadId);
  }

  /**
   * 統合テスト専用: webview（レンダラー側のJS）から届いたふりをしたメッセージを流し込む
   * （Issue #187）。
   *
   * 実VSCode上の統合テストでは、拡張機能ホスト側のコードから実際のwebview（別プロセスの
   * レンダラーで動くiframe）へJSを注入してボタンのクリックやEnterキーを再現する手段が無い。
   * ユニットテストが使う `simulateMessage`（`test/mocks/vscode.ts`）と同じ考え方で、
   * `attachPanel` が `panel.webview.onDidReceiveMessage` に登録しているのと同じ
   * `handleMessage` を直接呼ぶ入口をここへ用意する。本番のwebviewが送るメッセージは
   * 形が同じであれば区別なく処理されるため、実際に通る経路（承認の解決・発言の送信・
   * 分岐など）はここを通しても変わらない。呼び出し口は `ChatTestApi.simulateCodexWebviewMessage`
   * （`extension.ts`）で、`AGENT_SESSIONS_INTEGRATION_TEST=1` のときだけ公開される。
   */
  async simulateWebviewMessage(threadId: string, message: unknown): Promise<void> {
    const entry = this.panels.get(threadId);
    if (entry === undefined) {
      throw new Error(`webviewへメッセージを送れませんでした（画面が見つからない）: ${threadId}`);
    }
    await this.handleMessage(entry, message);
  }

  /**
   * 新しい会話を開く。
   *
   * `cwd` / `taskConfig` を省略すると、従来通りワークスペース直下・拡張機能の
   * グローバル設定で始まる（design.md §16.10の1。既存の呼び出しは全て既定値で動く）。
   */
  async openNew(
    cwd?: string,
    taskConfig?: CodexConfig,
    modelSettings?: SessionModelSettings,
    preserveFocus = false,
    targetViewColumn?: vscode.ViewColumn,
    /** 会話のアカウントのプロファイル（Issue #2427）。省略は既定のアカウント。 */
    profileId?: string,
    /** 担当CLIの交代の後任として、計画モードで、MCPを1つも渡さずに開く（Issue #2428）。 */
    onReceiving?: (threadId: string) => void,
    /** ローカルの会話として開くときの、照合を終えた推論先（Issue #2422）。 */
    local?: LocalLaunch,
    /** 承認を変えさせない会話として開く（Issue #2797）。開始を待つ間も変えられないよう、表示の前に立てる。 */
    approvalFixed = false,
    /** 省リソースの会話の続きとして開く（Issue #2337）。skillの一覧の扱いを決める前に立てる。 */
    isLowResource = false,
  ): Promise<string | undefined> {
    if (local !== undefined && profileId !== undefined) {
      this.reportProfileFailure('プロファイルとローカルの推論先は、同時に使えません');
      return undefined;
    }
    const folder = currentWorkspaceFolder();
    const targetCwd = cwd ?? folder?.uri.fsPath;
    if (targetCwd === undefined) {
      void vscode.window.showErrorMessage(
        'Codexを開始するにはフォルダを開いてください（ファイル > フォルダーを開く）',
      );
      return undefined;
    }

    const launch = profileId === undefined ? undefined : await this.prepareProfile(profileId);
    if (launch !== undefined && !launch.ok) {
      this.reportProfileFailure(launch.message);
      return undefined;
    }
    const entry = this.buildEntry(
      targetCwd,
      'Codex',
      false,
      taskConfig,
      undefined,
      local === undefined ? modelSettings : localModelSettings(local),
      undefined,
      launch?.profile,
    );
    if (local !== undefined) {
      entry.localLaunch = local;
    }
    entry.approvalFixed = approvalFixed;
    this.showPanel(entry, preserveFocus, targetViewColumn);
    const pendingKey = this.pendingStarts.begin(entry);
    // 他のセッションと話すためのMCPサーバ（Issue #1305）。スレッドidは`thread/start`の
    // 応答でしか判らないため、先にURLだけ発行し、idが確定してから宛先を束縛する。
    // 束縛するまでこのURLは404のままで、誰も名乗れない
    const messaging = onReceiving === undefined ? this.registerSessionMessaging(entry) : undefined;
    // skill選択（issue #1451）を有効にしているなら、skillの一覧をモデルへ渡さない。
    // 選んだskillは発言のたびに`turn/start`の`input`で渡す
    if (isLowResource) entry.isLowResource = true;
    const hideSkills = this.skillSelectFor(entry).enabled;
    entry.isSkillListHidden = hideSkills;
    // 画像生成のMCPサーバ（Issue #1901）はタスクのセッションへは渡さない。画像の指示は
    // ChatGPTへ届くため、ローカルの会話へも渡さない（Issue #2422）
    const imageUrl =
      entry.taskManaged || local !== undefined ? undefined : this.imageGenerationMcp()?.url;
    try {
      const mcpServers =
        onReceiving === undefined
          ? {
              ...(await this.automaticServers(entry)),
              ...(await this.advisorServers(entry)),
              ...(messaging === undefined ? {} : messagingMcpServers(messaging.url)),
              ...(imageUrl === undefined
                ? {}
                : {
                    [IMAGE_GENERATION_MCP_SERVER_NAME]: {
                      url: imageUrl,
                      type: 'streamable_http',
                      tool_timeout_sec: IMAGE_GENERATION_TOOL_TIMEOUT_SEC,
                    },
                  }),
            }
          : await this.disabledMcpServersConfig(entry.connection, targetCwd);
      const threadConfig =
        Object.keys(mcpServers).length === 0 && !hideSkills
          ? undefined
          : {
              ...(Object.keys(mcpServers).length === 0 ? {} : { mcp_servers: mcpServers }),
              ...(hideSkills ? SKILLS_DISABLED_CONFIG_OVERLAY : {}),
              ...(onReceiving === undefined ? {} : PLUGINS_DISABLED_CONFIG_OVERLAY),
            };
      if (entry.disposed) throw new Error('会話は閉じられました');
      const threadId = await entry.session.start(
        targetCwd,
        this.configFor(entry),
        threadConfig,
        local && { launch: local, onStarted: (id) => this.local.adopt(id, local) },
      );
      if (onReceiving !== undefined) {
        entry.takeoverReceiving = true;
        onReceiving(threadId);
        entry.session.setPlanMode(true);
      }
      messaging?.bind(threadId);
      if (messaging !== undefined) {
        this.sessionMessagingRegistrations.set(entry, messaging);
      }
      this.pendingStarts.end(pendingKey);
      this.panels.set(threadId, entry);
      if (local !== undefined) {
        this.noteLocalLaunch(entry, local);
      }
      this.saveLowResource(entry);
      if (hideSkills) this.skillHiddenThreads.add(threadId);
      await this.persistModelSettings(entry, threadId);
      return threadId;
    } catch (e) {
      messaging?.dispose();
      this.pendingStarts.end(pendingKey);
      this.teardown(entry);
      this.reportError(e);
      return undefined;
    }
  }

  /**
   * 担当CLIの交代の後任を、読み取り専用の計画モードで開く（Issue #2428）。
   *
   * 計画モードのサンドボックスはMCPのツールを止めないので、MCPはスレッドの開始時に切る。
   * 読み込み済みのスレッドへ戻す手段は無く（`thread/resume`と`config/mcpServer/reload`では
   * 戻らない。実測 CLI 0.177.3）、ウィンドウの再読み込みで会話を開き直すと戻る。
   */
  async openTakeoverSuccessor(
    cwd: string,
    onRef: (ref: TakeoverRef) => void,
  ): Promise<TakeoverSuccessor | undefined> {
    const threadId = await this.openNew(
      cwd,
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      (sessionId) => onRef({ provider: 'codex', sessionId }),
    );
    const entry = threadId === undefined ? undefined : this.panels.get(threadId);
    if (threadId === undefined || entry === undefined) return undefined;
    const { session } = entry;
    session.setAutoReply(false);
    let deliveredFrom: number | undefined;
    return this.takeoverSuccessor(entry, threadId, {
      send: async (text) => {
        deliveredFrom = session.getState().turnCompletionSeq;
        try {
          await session.send(text, this.configFor(entry));
        } catch (error) {
          // app-serverがエラーを返したときは、ターンが始まっていない。応答が無いときは分からない
          if (typeof (error as { code?: unknown }).code === 'number') deliveredFrom = undefined;
          throw error;
        }
        this.reportActivity(entry, text);
      },
      prepare: () => Promise.resolve(),
      activate: () => session.setPlanMode(false),
      stop: () => this.stopTakeoverTurn(entry, deliveredFrom),
    });
  }

  /**
   * 後任のターンが終わったことを確かめる。中断に失敗しても`busy`は偽へ戻るので、`busy`では
   * 判断しない。ターンの完了通知か、app-serverが中断を受け付けた応答だけを根拠にする。
   */
  private async stopTakeoverTurn(
    entry: ChatPanel,
    deliveredFrom: number | undefined,
  ): Promise<boolean> {
    const { session } = entry;
    const ended = () =>
      deliveredFrom === undefined ||
      session.processEnded ||
      session.getState().turnCompletionSeq > deliveredFrom;
    if (ended()) return true;
    if (session.getState().turnId !== undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), CLOSE_INTERRUPT_TIMEOUT_MS);
      });
      try {
        // 前の中断の応答を待っている間は、何も送らずにすぐ返る。受け付けられたときだけ`turnId`が消える
        const accepted = session.interrupt().then(() => session.getState().turnId === undefined);
        if (await Promise.race([accepted, timeout])) return true;
      } finally {
        clearTimeout(timer);
      }
    }
    return ended();
  }

  /**
   * 指定cwdで会話を開き、開始指示を1件だけ送る。外部UIの明示操作から使う。
   * `config`はMission Controlの起動オプション（Issue #2149の2）。`openNew`へそのまま渡す。
   */
  async openNewWithPrompt(
    cwd: string,
    prompt: string,
    beforeSend?: () => void,
    config?: CodexConfig,
    confirmSend?: () => Promise<boolean>,
    profileId?: string,
    /** ローカルの推論先で始めるときの選択（Issue #2422）。 */
    local?: LocalInferenceChoice,
    /** 見ているタブを隠さず、背面で開く（Issue #2439）。ローカルの推論先では使わない。 */
    preserveFocus = false,
    /** modelかeffortを選んで開いたか。最初の指示を、判定せずその値で送る（Issue #2844）。 */
    isProfilePicked = false,
  ): Promise<string | undefined> {
    if (local !== undefined && profileId !== undefined) {
      this.reportProfileFailure('プロファイルとローカルの推論先は、同時に使えません');
      return undefined;
    }
    const threadId =
      local === undefined
        ? await this.openNew(cwd, config, undefined, preserveFocus, undefined, profileId)
        : await this.openNewLocal(cwd, local, config);
    if (isProfilePicked) this.notePickedAtLaunch(threadId);
    return this.sendFirstPrompt(threadId, prompt, beforeSend, confirmSend);
  }

  private async sendFirstPrompt(
    threadId: string | undefined,
    prompt: string,
    beforeSend?: () => void,
    confirmSend?: () => Promise<boolean>,
  ): Promise<string | undefined> {
    if (threadId === undefined) return undefined;
    if (confirmSend && !(await confirmSend())) return undefined;
    const entry = this.panels.get(threadId);
    if (entry === undefined) return undefined;
    const delivered = await this.sendOutsideComposer(
      entry,
      prompt,
      () => {
        beforeSend?.();
        return entry.session.sendOrQueue(prompt, this.configFor(entry));
      },
      () => this.postState(entry),
    );
    if (!delivered) return undefined;
    this.reportActivity(entry, prompt);
    return threadId;
  }

  /**
   * 現在アクティブなセッションを新セッションへ引き継ぐ（issue #694、方式の変更は
   * Issue #1079）。Claude Code側の`handoffToNewSession`と同じ設計
   * （`src/view/handoff.ts`参照）。
   *
   * 人がその場で押した操作なので、引き継げなかったときは必ず理由を出す。黙って返すと
   * 「ボタンが効かない」ようにしか見えず、実機で起きても切り分けられない（Issue #1166）。
   *
   * ここで`this.active`を読むのはコマンドパレット経由の入口だから。会話下のボタンからは
   * `requestHandoff`へ押下元のentryを渡す（Issue #1297）。
   */
  async handoffToNewSession(): Promise<void> {
    const entry = this.active;
    if (entry === undefined) {
      const message =
        '引き継ぐ会話が選ばれていません。引き継ぎたい会話のタブを開いてから実行してください';
      this.log.info(message);
      void vscode.window.showInformationMessage(message);
      return;
    }
    await this.requestHandoff(entry, { kind: 'manual' });
  }

  /**
   * 引き継ぎの入口（Issue #1746）。7種の契機はすべてここを通り、二重起動の判定と
   * 自動引き継ぎの起動済みフラグの管理はここだけで行う。扱いは`claudeChatView.ts`の
   * 同名メソッドと同じ（entryの固定、失敗時のフラグの戻し、1ターン1回の制限）。
   *
   * 呼び出し側は`void`で受けてよい。例外はここで止める。
   */
  private async requestHandoff(
    entry: ChatPanel,
    trigger: HandoffTrigger,
    preassessed?: TaskAssessment,
  ): Promise<void> {
    const manual = trigger.kind === 'manual';
    if (this.handoffPreparing.has(entry)) {
      if (manual) {
        void vscode.window.showInformationMessage(
          '引き継ぎを準備しています。終わるまでお待ちください',
        );
      }
      return;
    }
    if (manual && this.rejectIfInputLocked(entry)) {
      return;
    }
    if (manual) {
      // 自動の契機は呼出し元がログへ出す。手動は自動承認のログだけでは自動と見分けられない
      entry.trace.info(describeDecision(trigger));
    }
    if (!manual && this.takeoverRefusal(entry) !== undefined) {
      return;
    }
    if (!manual && this.autoHandoffHeld(entry, entry.session.getState())) {
      return;
    }
    if (!manual && this.offerHandoffInstead(entry, trigger)) {
      return;
    }
    const threadId = [...this.panels.entries()].find(([, v]) => v === entry)?.[0];
    if (threadId === undefined) {
      if (manual) {
        const message =
          '引き継ぎ元のセッションIDを特定できなかったため引き継げませんでした（タブは開いたままです）';
        this.log.warn(message);
        void vscode.window.showErrorMessage(message);
      }
      return;
    }
    this.handoffPreparing.add(entry);
    this.compactedWhilePreparing.delete(entry);
    const hasUserSent = this.watchUserSend(entry);
    if (!manual) {
      entry.autoHandoffStarted = true;
    }
    let outcome: HandoffOutcome = 'failed';
    // 照合で止めたときは、照合した時点のターンを控える。待つ間に終わったターンは判定し直す
    const startedTurnSeq = entry.session.getState().turnCompletionSeq;
    let stoppedTurnSeq: number | undefined = startedTurnSeq;
    try {
      if (
        manual ||
        !this.needsGoalGuard(entry) ||
        (await this.passesGoalGuard(entry, threadId, trigger, hasUserSent))
      ) {
        if (!manual) {
          entry.session.noteLocalEvent(
            `autoHandoff:${Date.now()}`,
            '自動引き継ぎを開始しました。新しいセッションへ引き継ぎます',
          );
        }
        stoppedTurnSeq = undefined;
        outcome = await this.startHandoff(
          entry,
          threadId,
          trigger,
          manual,
          hasUserSent,
          preassessed,
        );
      }
    } catch (e) {
      const message = `引き継ぎが例外で止まりました: ${errorMessage(e)}`;
      this.log.warn(message);
      if (manual) {
        void vscode.window.showErrorMessage(message);
      }
    } finally {
      this.handoffPreparing.delete(entry);
    }
    if (!manual && outcome === 'failed') {
      entry.autoHandoffStarted = false;
      // 準備中に送られた指示のターンが既に終わっていれば、その分をここで判定し直す（Issue #2858）
      if (hasUserSent()) stoppedTurnSeq = startedTurnSeq;
      // 準備中に別のターンが終わっていることがあるため、試した時点ではなく今のターンを控える
      entry.autoHandoffFailedTurnSeq = stoppedTurnSeq ?? entry.session.getState().turnCompletionSeq;
      if (entry.disposed) {
        return;
      }
      const latest = entry.session.getState();
      if (latest.turnCompletionSeq !== entry.autoHandoffFailedTurnSeq) {
        // 照合を待つ間に終わったターンの通知は、準備中のため見送られている。ここで判定する
        this.maybeAutoHandoff(entry, latest, this.compactedWhilePreparing.has(entry));
        return;
      }
      this.log.info('自動引き継ぎをしなかったため、次のターンが終わってから判定し直します');
    }
  }

  /** 引き継ぐ前に依頼の範囲を照合するか（`claudeChatView.ts`の同名メソッドと同じ）。 */
  private needsGoalGuard(entry: ChatPanel): boolean {
    return (
      readAutoHandoffGoalGuard() &&
      !entry.taskManaged &&
      entry.handoffDelegate === undefined &&
      this.conversationInferenceOf(entry) !== 'local'
    );
  }

  private passesGoalGuard(
    entry: ChatPanel,
    threadId: string,
    trigger: HandoffTrigger,
    hasUserSent: () => boolean,
  ): Promise<boolean> {
    return passesHandoffGoalGuard({
      provider: 'codex',
      storageDir: this.globalStorageDir,
      sessionId: threadId,
      trigger,
      nextPrompt: buildMilestonePrompt({
        trigger,
        cwd: entry.cwd,
        createdReferences: extractCreatedReferences(entry.session.getState().items),
      }),
      loopRequest: entry.loop.requestText,
      instructions: [readChatTurnSummaryConfig().instruction, readChatProsConsConfig().instruction],
      deps: reflexJudgeDeps(
        'codex',
        this.conversationInferenceOf(entry),
        readConfig().executablePath,
        (message) => entry.trace.warn(message),
        undefined,
      ),
      resolveTranscriptPath: async () =>
        this.store === undefined
          ? undefined
          : resolveWithRetry(() => this.store!.resolveHandoffRolloutPath(threadId), 10, 500),
      getState: () => entry.session.getState(),
      isDisposed: () => entry.disposed,
      continuesByItself: () => entry.loop.running || entry.session.getState().autoReply,
      hasUserSent,
      trace: entry.trace,
      note: (text) => entry.session.noteLocalEvent(`autoHandoffGoal:${Date.now()}`, text),
    });
  }

  /** 区切りの契機で提案だけで止める（`claudeChatView.ts`の同名メソッドと同じ）。 */
  private offerHandoffInstead(entry: ChatPanel, trigger: HandoffTrigger): boolean {
    const state = entry.session.getState();
    if (
      !offersInsteadOfAutoHandoff(
        trigger,
        state.context?.remainingPercent,
        readAutoHandoffSoftThresholdPercent(),
        readAutoHandoffBoundaryAction(),
      )
    ) {
      return false;
    }
    // 同じターンでは提案を出し直さない。止めるのはこの契機だけで、残量の閾値・自動圧縮は止めない
    if (entry.autoHandoffOfferedTurnSeq === state.turnCompletionSeq) {
      entry.trace.info(`区切りの契機（${trigger.kind}）は提案済みのため何もしない`);
      return true;
    }
    entry.autoHandoffOfferedTurnSeq = state.turnCompletionSeq;
    entry.trace.info(`区切りの契機（${trigger.kind}）のため引き継がず提案で止めた`);
    entry.session.noteLocalEvent(
      `autoHandoffOffer:${Date.now()}`,
      '区切りです。新しいセッションで続ける場合は引き継ぎボタンを押してください（区切りでは自動で引き継ぎません）',
    );
    this.log.info(`区切りの契機（${trigger.kind}）のため、自動引き継ぎを始めず提案で止めました`);
    return true;
  }

  /**
   * 回答待ちのため自動引き継ぎを見送ったことを、残量が閾値以下のときだけ会話へ出す
   * （Issue #2727）。1ターンに1回だけ出す。
   */
  private noteHandoffAwaitingUser(entry: ChatPanel, state: ChatState): void {
    const remainingPercent = state.context?.remainingPercent;
    if (
      !state.autoHandoff ||
      this.autoHandoffHeld(entry, state) ||
      entry.autoHandoffAwaitingTurnSeq === state.turnCompletionSeq ||
      remainingPercent === undefined ||
      remainingPercent > readAutoHandoffThresholdPercent()
    ) {
      return;
    }
    entry.autoHandoffAwaitingTurnSeq = state.turnCompletionSeq;
    entry.trace.info(`回答待ちのため自動引き継ぎを見送った（残り${remainingPercent}%）`);
    entry.session.noteLocalEvent(
      `autoHandoffAwaiting:${Date.now()}`,
      '質問への回答待ちのため、自動引き継ぎを見送りました。回答後のターンが終わってから判定し直します',
    );
  }

  /** 自動引き継ぎをもう一度起こせるようにする（`claudeChatView.ts`の同名メソッドと同じ）。 */
  private rearmAutoHandoff(entry: ChatPanel): void {
    entry.autoHandoffStarted = false;
    entry.autoHandoffFailedTurnSeq = undefined;
    entry.autoHandoffOfferedTurnSeq = undefined;
    entry.autoHandoffAwaitingTurnSeq = undefined;
  }

  /**
   * 自動引き継ぎを今は始めないか。起動済みか、失敗したターンの後にまだ次のターンが
   * 終わっていない（Issue #1746）。送る指示の判定中も、その指示を置き去りにしないよう始めない
   * （Issue #2844）。契機の判定（`decideAutoHandoff`の`alreadyStarted`）と`requestHandoff`で
   * 同じ条件を使う。
   */
  private autoHandoffHeld(entry: ChatPanel, state: ChatState): boolean {
    return (
      entry.autoHandoffStarted ||
      entry.autoHandoffFailedTurnSeq === state.turnCompletionSeq ||
      this.isPreparingSend(entry)
    );
  }

  /**
   * 引き継ぎ先の推論先（Issue #2422）。引き継ぎは会話の記録のパスを次のモデルへ渡すので、
   * まだ読み込んでいない会話は、外部のモデルの会話だったことをapp-serverに確かめてから渡す。
   */
  private async handoffInference(
    entry: ChatPanel,
    threadId: string,
    notifyFailure: boolean,
  ): Promise<{ ok: true; launch?: LocalLaunch } | { ok: false }> {
    if (
      entry.session.getState().restore !== undefined &&
      this.local.selectionOf(threadId) === undefined
    ) {
      try {
        await this.local.confirmCloud(entry.connection, threadId);
      } catch (error) {
        const message = `引き継ぎ元の会話の推論先を確かめられないため、引き継げません（${errorMessage(error)}）`;
        this.log.warn(message);
        if (notifyFailure) {
          void vscode.window.showErrorMessage(`Codex: ${message}`);
        }
        return { ok: false };
      }
    }
    return this.successorInference(entry, notifyFailure);
  }

  /**
   * 引き継ぎの本体。手動操作と自動発火で共通に使う。
   *
   * 旧セッションは**ここでは止めない**。新セッションの初回応答が成功してから確認
   * ダイアログを出す（`confirmStopAfterFirstResponse`）。先に止めると、引き継ぎに失敗した
   * ときに作業を失う。
   *
   * @param notifyFailure 失敗をダイアログで知らせるか。自動発火では出さない
   * @param hasUserSent 準備を始めた後に、利用者がこの会話へ指示を送ったか（Issue #2858）
   * @param preassessed 区切り判定で既に取ってある見立て（Issue #1090）。分類器の再起動を避ける
   */
  private async startHandoff(
    entry: ChatPanel,
    threadId: string,
    trigger: HandoffTrigger,
    notifyFailure: boolean,
    hasUserSent: () => boolean,
    preassessed?: TaskAssessment,
  ): Promise<HandoffOutcome> {
    if (this.handoffDeclinedByDelegate(entry, trigger, this.log)) {
      return 'declined';
    }
    if (this.store === undefined || this.globalStorageDir === undefined) {
      this.log.warn('引き継ぎに必要な履歴の解決口か置き場所が渡されていないため引き継げません');
      return 'failed';
    }
    const rolloutPath = await resolveWithRetry(
      () => this.store!.resolveHandoffRolloutPath(threadId),
      10,
      500,
    );
    if (rolloutPath === undefined) {
      const message =
        '引き継ぎ元セッションの履歴保存が完了しませんでした。少し待ってから再試行してください';
      this.log.warn(message);
      if (notifyFailure) {
        void vscode.window.showErrorMessage(message);
      }
      return 'failed';
    }

    const state = entry.session.getState();
    const lastAssistantMessage = recentAssistantMessages(state, 1)[0];
    const gitBranch = await resolveGitBranch(entry.cwd);
    // 自動承認はトグルONのとき（Issue #1350）。手動の引き継ぎボタンも対象に含める（Issue #1510）
    const autoApprove = state.autoHandoffAutoApprove;
    const inference = await this.handoffInference(entry, threadId, notifyFailure);
    if (!inference.ok) {
      return 'failed';
    }
    const local = inference.launch;
    const proposed = await chooseHandoffModelSettings(
      entry.modelSettings,
      {
        turnFailed: state.turnFailed,
        recentUserMessages: recentUserMessages(state),
        recentAssistantMessages: recentAssistantMessages(state),
        cwd: entry.cwd,
        gitBranch,
        turnEditedFiles: state.turnEditedFiles,
      },
      {
        provider: 'codex',
        conversationInference: this.conversationInferenceOf(entry),
        executable: readConfig().executablePath,
        models: local === undefined ? this.snapshotForEntry(entry).models : [],
        logWarn: (message) => this.log.warn(message),
      },
      preassessed,
      // 確認はこのウィンドウのモーダルと、セッション統括ページの両方で受ける（Issue #1280）。
      // 自動承認のときは保留カード自体を出さないため、ここで作らない（Issue #1350）
      autoApprove ? undefined : this.beginPendingHandoff(entry, trigger),
      autoApprove,
    );
    const choice =
      proposed === undefined || local === undefined
        ? proposed
        : { settings: localModelSettings(local), reasons: ['ローカルの推論先をそのまま使う'] };
    if (choice === undefined) {
      // 確認で閉じられた。人が「今は引き継がない」と決めたのだから、エラーにも警告にもしない
      this.log.info('引き継ぎは確認ダイアログで中止されました');
      return 'declined';
    }
    if (autoApprove) {
      entry.session.noteLocalEvent(
        `autoHandoffAutoApprove:${Date.now()}`,
        `自動承認で引き継ぎます（${choice.settings.model || '既定'} / ${choice.settings.effort || '既定'}）`,
      );
      this.log.info(
        `自動引き継ぎの自動承認により確認ダイアログを省略しました: ${choice.settings.model || '既定'} / ${choice.settings.effort || '既定'}`,
      );
    }
    this.log.info(
      `引き継ぎ先のmodel/effort: ${choice.settings.model || '既定'} / ${choice.settings.effort || '既定'}（${choice.reasons.join(' / ')}）`,
    );
    let pointerPath: string;
    const createdAt = new Date();
    // 系列を保存し、短い返答には直前の経緯も添える。
    const instructions = [
      readChatTurnSummaryConfig().instruction,
      readChatProsConsConfig().instruction,
    ];
    const replay = await prepareHandoffReplay(
      this.globalStorageDir,
      {
        provider: 'codex',
        sessionId: threadId,
        transcriptPath: rolloutPath,
        trigger,
        createdAt,
        instructions,
      },
      (message) => this.log.warn(message),
    );
    const unverifiedRequests = trigger.kind !== 'manual' && replay?.requests === undefined;
    const createdReferences = extractCreatedReferences(state.items);
    try {
      pointerPath = await writeHandoffPointer(this.globalStorageDir, {
        provider: 'codex',
        sessionId: threadId,
        transcriptPath: rolloutPath,
        cwd: entry.cwd,
        gitBranch,
        model: entry.modelSettings.model,
        trigger,
        turnFailed: state.turnFailed,
        busy: state.busy,
        // 回答待ちのまま引き継ぐのは手動だけ（Issue #2727）。申し送りの質問を承諾済みと
        // 読まれないよう、状態として渡す
        awaitingUserAnswer:
          findOpenQuestionId(state.items, entry.openQuestionId, entry.taskManaged) !== undefined,
        recentUserMessages: recentUserMessages(state),
        requests: replay?.requests ?? screenRequestCandidates(state, instructions),
        unverifiedRequests,
        createdReferences,
        // 引き継ぎ元の最終応答をそのまま申し送りにする（Issue #1097）。要約しない
        ...(lastAssistantMessage === undefined ? {} : { nextSteps: lastAssistantMessage }),
        turnEditedFiles: state.turnEditedFiles,
        routerReasons: choice.reasons,
        createdAt,
      });
    } catch (e) {
      this.reportError(e);
      return 'failed';
    }
    // 渡す本文を、新セッションを作る前に残す（Issue #1750）。書けなければポインタを指す本文へ戻す
    const pointerHead = buildHandoffPrompt(pointerPath);
    // replayの本文を載せずポインタだけを指す本文にも系列の在処を付け、次の世代で系列を切らない
    const pointerText = buildHandoffPrompt(pointerPath, replay?.marker);
    // 節目の契機では、次のコマンドだけを渡す（Issue #1967）
    const milestonePrompt = buildMilestonePrompt({
      trigger,
      cwd: entry.cwd,
      createdReferences,
      ...(choice.settings.model === entry.modelSettings.model &&
      choice.settings.effort === entry.modelSettings.effort
        ? {}
        : { profileChange: choice.settings }),
    });
    const chosen = chooseHandoffPrompt(
      pointerPath,
      lastAssistantMessage,
      replay?.text,
      milestonePrompt,
    );
    let firstText = chosen.text;
    const savedPromptPath = await writeHandoffPromptFile(
      this.globalStorageDir,
      threadId,
      createdAt,
      firstText,
      (message) => this.log.warn(message),
    );
    if (savedPromptPath === undefined) {
      firstText = pointerText;
    }
    // 準備を待つ間に利用者が指示を送っていれば取りやめる。続けると、その指示は元の会話で動き、
    // 引き継ぎ先は古い残作業を進める（Issue #2858）
    const cancelIfUserSent = (): boolean => {
      if (trigger.kind === 'manual' || !hasUserSent()) return false;
      entry.session.noteLocalEvent(
        `autoHandoffAwaiting:${Date.now()}`,
        '準備中に指示が送られたため、自動引き継ぎを取りやめました。次のターンが終わってから判定し直します',
      );
      return true;
    };
    if (cancelIfUserSent()) {
      return 'failed';
    }
    // 準備を待つ間に質問・承認が届いていれば、人が確認していない引き継ぎは取りやめる（Issue #2727）
    if (
      trigger.kind !== 'manual' &&
      autoApprove &&
      (hasPendingRequest(entry.session.getState()) || entry.openQuestionId !== undefined)
    ) {
      entry.session.noteLocalEvent(
        `autoHandoffAwaiting:${Date.now()}`,
        '準備中に質問が届いたため、自動引き継ぎを取りやめました。回答後のターンが終わってから判定し直します',
      );
      return 'failed';
    }
    // 引き継ぎ1回につき1件の記録（Issue #1752）。新タブを開けた・委譲できた後にだけ呼び、
    // 失敗した試行は数えない。記録できなくても引き継ぎは止めない
    const storageDir = this.globalStorageDir;
    const recordHandoff = (): Promise<void> =>
      appendHandoffLog(storageDir, {
        provider: 'codex',
        trigger,
        prompt: firstText,
        pointerPath,
      }).catch((e: unknown) =>
        this.log.warn(
          `引き継ぎの記録を追記できませんでした: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );

    if (entry.handoffDelegate !== undefined) {
      // 委譲先の見送りと失敗は`delegateHandoff`がfalseにまとめるため区別できない。タスク用
      // セッションの扱いは変えず、見送りとして起動済みフラグを戻さない（Issue #1746）
      const handedOff = await this.delegateHandoff(
        entry.handoffDelegate,
        choice.settings,
        firstText,
        trigger,
        this.log,
      );
      if (handedOff) {
        await recordHandoff();
      }
      return handedOff ? 'started' : 'declined';
    }

    // 画面に出ていないタブからの自動引き継ぎでは、新セッションを背面に開く（Issue #1101）。
    // 裏で回っているループの引き継ぎは止めたくないが、ユーザーが別のタブで作業している
    // 最中に前面を奪うのも避けたい。発火は止めず、前面化だけをやめる。
    // 手動（ボタン操作）はユーザーがその場で求めた操作なので必ず前面へ出す。見立ての
    // 取得で待っている間にタブを離れることがあり、`visible` だけで決めると背面に開く
    const preserveFocus = trigger.kind !== 'manual' && entry.panel?.visible !== true;
    // 引き継ぎ元パネルと同じ列へ開く。`panel.viewColumn`は非表示のとき
    // `undefined`になるため、`lastKnownViewColumn`（最後に見えていた列）へ落ちる
    const targetViewColumn = entry.panel?.viewColumn ?? entry.lastKnownViewColumn;
    // 開けなかったら1回だけやり直す（Issue #1750）。`openNew`は失敗時に作りかけのタブを片付ける。
    // model/effortがズレたときの作り直し（Issue #2016）でも同じ手順で開く
    let destinationThreadId: string | undefined;
    const openDestination = async (): Promise<ChatPanel | undefined> => {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const newThreadId = await this.openNew(
          entry.cwd,
          entry.taskConfig,
          choice.settings,
          preserveFocus,
          targetViewColumn,
          entry.profileId,
          undefined,
          local,
          // 承認が固定の会話の設定を渡すので、引き継ぎ先でも変えさせない（Issue #2797）
          this.approvalScopeOf(entry) === 'task',
          this.isLowResourceChat(entry),
        );
        const opened = newThreadId === undefined ? undefined : this.panels.get(newThreadId);
        if (opened !== undefined && newThreadId !== undefined) {
          destinationThreadId = newThreadId;
          return opened;
        }
        if (newThreadId !== undefined) {
          this.log.warn(`引き継ぎ先セッション(${newThreadId})がパネル一覧に見つかりませんでした`);
        }
      }
      return undefined;
    };
    const newEntry = await openDestination();
    if (newEntry === undefined) {
      // 旧タブは残す。`failed`で返すと入口が起動済みフラグを戻す（Issue #1746）
      const message = '引き継ぎ先のセッションを開けませんでした。旧タブはそのまま残ります';
      this.log.warn(message);
      if (notifyFailure) {
        void vscode.window.showErrorMessage(message);
      }
      return 'failed';
    }
    // 新しいタブを開く間に送られた指示も見る（Issue #2858）。自動引き継ぎでは、ここから送信まで
    // 待たない。待つと、その間に送られた指示を見落とす
    if (cancelIfUserSent()) {
      this.teardown(newEntry);
      return 'failed';
    }
    const recorded = recordHandoff();
    // 作業履歴へ親子を残す（Issue #2175）
    if (destinationThreadId !== undefined) {
      reportWorkHistoryHandoff('codex', threadId, destinationThreadId, {
        trigger: trigger.kind,
        lineageId: replay?.ref.lineageId,
        snapshot: replay?.ref.snapshot,
        issues: createdReferences.map((r) => r.url),
      });
    }
    // 自動返信のON/OFFも持ち越し、引き継ぎ元では止める（`claudeChatView.ts`と同じ理由。
    // Issue #1362）
    const autoReply = entry.session.getState().autoReply;
    // 引き継ぎ先へ名前を付ける（Issue #1145）。付けないと引き継ぎ先の表示名が初回
    // プロンプトの「前セッションの続き。…」になり、履歴もタブも見分けがつかなくなる。
    //
    // 応答は待たない。`thread/name/set` はCodexへの往復で、返らなければ引き継ぎの初回
    // プロンプトごと止まってしまう。名前が付かなくても引き継ぎ自体は成立するため、
    // 失敗は記録に留める。
    //
    // タブ名の本体はhandoffプロンプトのIssue・MR番号と `作業:` 行から毎回作り直し、
    // 世代の印を進める（Issue #1410）。取れなければ引き継ぎ元の名前を継ぐ
    const previousName = deriveHandoffBaseName(state, entry.pinnedName);
    // Codexにはhandoff skillを呼んだことを示すイベントが無いため、書式だけで判定する
    // （Issue #1748。判定条件と誤検知の余地は`containsHandoffPrompt`を参照）
    const handoffBlock =
      lastAssistantMessage === undefined ? undefined : parseHandoffPrompt(lastAssistantMessage);
    const handoffPrompt = handoffBlock?.body;
    if (handoffBlock !== undefined) {
      // 受領確認（Issue #1751）で引き継ぎ先が返す値と照らすため、記録に残す
      entry.trace.info(
        `handoffプロンプトを本文として渡す（handoff_id: ${handoffBlock.handoffId}）`,
      );
    }
    const handoffName = buildHandoffSessionName({
      ...(previousName === undefined ? {} : { previousName }),
      isPinned: entry.pinnedName !== undefined && entry.pinnedName.trim() !== '',
      ...(handoffPrompt === undefined ? {} : { handoffPrompt }),
      ...(gitBranch === undefined ? {} : { gitBranch }),
    });
    // 引き継ぎ先への持ち越し。作り直した引き継ぎ先（Issue #2016）へも同じだけ持ち越す
    const carryOver = (target: ChatPanel): void => {
      // 自動引き継ぎのON/OFFは引き継ぎ先へ持ち越す（`claudeChatView.ts`と同じ理由）
      target.session.setAutoHandoff(state.autoHandoff);
      // 自動承認のON/OFFも同じ理由で引き継ぎ先へ持ち越す（Issue #1350）
      target.session.setAutoHandoffAutoApprove(state.autoHandoffAutoApprove);
      this.webGptToolRequests.inheritDiscussionStarted(entry, target);
      // タブ単位のReflexの上書き（Issue #1505）も引き継ぎ先へ持ち越す。画面の表示は開いた
      // 時点のグローバル設定で描かれているため、上書きした値で描き直す
      target.reflexOverride = entry.reflexOverride;
      void target.panel?.webview.postMessage({
        type: 'reflex',
        enabled: this.reflexEnabledFor(target),
      });
      target.session.setAutoReply(autoReply && !unverifiedRequests);
      void target.session
        .setName(handoffName)
        .catch((e: unknown) =>
          this.log.warn(`引き継ぎ先の名前を設定できませんでした: ${errorMessage(e)}`),
        );
    };
    carryOver(newEntry);
    if (autoReply) {
      this.stopAutoReply(entry, 'handedOff');
    }
    // 引き継ぎ元がhandoffプロンプトを出していれば、その本文だけを渡す（Issue #1354）
    // 受け取り側が返す受領確認（Issue #1751）のid。skillが採番した値があればそれ、無ければ拡張が採番する
    const handoffId = handoffBlock?.handoffId ?? newHandoffId(createdAt);
    // ポインタだけを指す本文へ戻したときはreplayが無いので、確認一覧も求めない
    const asksChecklist = firstText !== pointerText && (replay?.userCount ?? 0) > 0;
    // handoffプロンプトの本文だけを渡すときは、事実節・受領確認の指示を付けない（Issue #1950）。
    // 書き出しに失敗してポインタ文へ戻したときは従来どおり付ける。事実節のgit呼出も本文だけの
    // ときは省く（Issue #1952）
    const isBare = isBareHandoffAttempt(chosen, firstText);
    const text = isBare
      ? firstText
      : trigger.kind === 'manual'
        ? withHandoffAcceptance(
            `${firstText}\n\n${buildHandoffFactsSection(
              await resolveHandoffGitFacts(entry.cwd, gitBranch),
              createdReferences,
            )}`,
            handoffId,
            asksChecklist,
          )
        : withAutoHandoffAcceptance(firstText, handoffId);
    // pointerファイルを指して渡したときは、それを読んだことも受領とみなす（Issue #1797）。
    // 系列のreplay（Issue #1896）はポインタを指す文の後ろへ足すので、前方一致で見る
    const sentPointerPath = firstText.startsWith(pointerHead) ? pointerPath : undefined;
    // 初回プロンプトを送る。作り直した引き継ぎ先（Issue #2016）へも同じ本文を送る。送信に
    // 失敗したら投げる
    const sendTo = async (
      destination: ChatPanel,
      canRebuildAgain: boolean,
    ): Promise<HandoffDestination<ChatPanel>> => {
      // 送信前の検証（Issue #2016）。`turn/start`へ載せる値が指定と違えば拡張機能側の
      // 取り違えで、作り直しても同じ値になるため通知だけする。`thread/start`の応答のmodelが
      // 違えば、送らずに作り直させる。もう作り直さない試行では、引き継ぎを届けるために送る
      const config = this.configFor(destination);
      const launchMismatch = findLaunchMismatch(choice.settings, {
        model: config.model,
        effort: config.reasoningEffort,
      });
      const preSendMismatch =
        launchMismatch === undefined
          ? findModelMismatch(choice.settings, destination.session.getState().observedModel)
          : undefined;
      if (preSendMismatch !== undefined && canRebuildAgain) {
        return {
          entry: destination,
          firstResponse: Promise.resolve<DestinationResponseOutcome>({
            succeeded: false,
            reason: 'abandoned',
          }),
          abandon: () => undefined,
          preSendMismatch,
        };
      }
      // 送信より前に初回ターンの監視を張る（Issue #1162）。`sendOrQueue` は `turn/start` の
      // 応答まで返らないことがあり、送信の後にbaselineを取ると初回ターンの完了イベントを
      // 取り逃して必ず15分のタイムアウトへ落ちる。送信自体が失敗したときは監視だけが
      // 残ってしまうため、その場で打ち切る
      const giveUp = new AbortController();
      // 受領行もpointerの読み込みも無いまま決着しそうなときは、Reflexに受領を判定させる（Issue #1840）
      const firstResponse = waitForDestinationResponse(
        destination,
        undefined,
        giveUp.signal,
        // 受領確認を指示していない本文だけの送信では、受領行を待たない
        isBare ? undefined : handoffId,
        sentPointerPath,
        // 受領行を待たない本文だけの送信では判定も使わない
        isBare
          ? undefined
          : createHandoffAcceptanceJudge({
              enabled: () => this.reflexEnabledFor(destination),
              threshold: readHandoffAcceptanceThreshold,
              deps: reflexJudgeDeps(
                'codex',
                // 送った本文は元の会話に由来するため、どちらかがローカルなら外部へ送らない
                this.conversationInferenceOfEntries(entry, destination),
                readConfig().executablePath,
                (message) => entry.trace.warn(message),
                giveUp.signal,
              ),
              sentPrompt: text,
              pointerPath: sentPointerPath,
              destinationDisposed: () => destination.disposed,
              trace: entry.trace,
            }),
      );
      try {
        this.prepareHandoffReport(destination, text, replay?.requests);
        if (destinationThreadId !== undefined) {
          linkReportSession('codex', threadId, 'codex', destinationThreadId);
        }
        await destination.session.sendOrQueue(text, config);
      } catch (e) {
        giveUp.abort();
        throw e;
      }
      this.reportActivity(destination, text);
      return {
        entry: destination,
        firstResponse,
        abandon: () => giveUp.abort(),
        launchMismatch,
        preSendMismatch,
      };
    };
    let launched: HandoffDestination<ChatPanel>;
    try {
      launched = await sendTo(newEntry, true);
    } catch (e) {
      // 新セッションは開いた後なので`started`で返す（`claudeChatView.ts`と同じ理由。Issue #1746）
      const message = `引き継ぎ先へ初回プロンプトを送れませんでした（新しいタブは開いたままです）: ${errorMessage(e)}`;
      this.log.warn(message);
      if (notifyFailure) {
        void vscode.window.showErrorMessage(message);
      }
      return 'started';
    } finally {
      await recorded;
    }
    // 以降に引き継ぎ元が自分で始めるターンを止める。既に走っていればここで止める（Issue #1790）
    entry.handedOff = {
      // 引き継ぎ先へ送る間に届いた利用者の指示は止めない（Issue #2858）
      resumedByUser: trigger.kind !== 'manual' && hasUserSent(),
      interrupting: false,
    };
    const handoffState = entry.session.getState();
    if (this.shouldStopTurnAfterHandoff(entry, handoffState, handoffState.turnId !== undefined)) {
      this.log.info('引き継ぎ済みのため、引き継ぎ元が自分で始めたターンを止めます');
      void entry.session.interrupt();
    }
    // 旧セッションを止める前に、引き継ぎ先のmodel/effortを確かめる（Issue #2016）
    void this.settleThenConfirmStop(
      entry,
      launched,
      choice.settings,
      async (canRebuildAgain) => {
        const target = await openDestination();
        if (target === undefined) {
          return undefined;
        }
        try {
          carryOver(target);
          const sent = await sendTo(target, canRebuildAgain);
          // 作り直した引き継ぎ先も親子として残す（Issue #2175）
          if (sent !== undefined && destinationThreadId !== undefined) {
            reportWorkHistoryHandoff('codex', threadId, destinationThreadId, {
              trigger: trigger.kind,
              lineageId: replay?.ref.lineageId,
              snapshot: replay?.ref.snapshot,
              issues: createdReferences.map((r) => r.url),
            });
          }
          return sent;
        } catch (e) {
          // 初回プロンプトの届いていないタブは閉じる（作り直しは旧タブを残す扱いになるため、
          // 空のタブを残すと新旧どちらで続けるべきか分からなくなる）
          this.log.warn(
            `作り直した引き継ぎ先へ初回プロンプトを送れませんでした: ${errorMessage(e)}`,
          );
          this.teardown(target);
          return undefined;
        }
      },
      unverifiedRequests || (trigger.kind === 'assistantSuggested' && trigger.keepOldTab === true),
    );
    return 'started';
  }

  /**
   * 引き継ぎ先のmodel/effortを確かめ、ズレていれば作り直してから旧セッションの停止へ進む
   * （Issue #2016。`claudeChatView.ts`と同じ）。作り直しで開けなかったときは、旧セッションを
   * 止めずに残す。
   */
  private async settleThenConfirmStop(
    oldEntry: ChatPanel,
    first: HandoffDestination<ChatPanel>,
    expected: SessionModelSettings,
    relaunch: (canRebuildAgain: boolean) => Promise<HandoffDestination<ChatPanel> | undefined>,
    keepForReading: boolean,
  ): Promise<void> {
    let settled: HandoffDestination<ChatPanel> | undefined;
    try {
      settled = await settleHandoffDestination(first, {
        expected,
        readLogged: async (panel) => {
          const threadId = panel.session.threadId;
          const filePath =
            threadId === undefined ? undefined : await this.store?.resolveRolloutPath(threadId);
          const observed = filePath === undefined ? undefined : await readRolloutModel(filePath);
          if (observed === undefined) {
            this.log.info(
              '引き継ぎ先のrolloutからmodel/effortを読めなかったため、事後確認を省きます',
            );
          }
          return observed;
        },
        discard: (destination, mismatch) => {
          const message = describeModelRebuild(destination.entry.session.threadId, mismatch);
          this.log.warn(message);
          oldEntry.trace.warn(message);
          destination.abandon();
          void destination.entry.session.interrupt();
          this.teardown(destination.entry);
        },
        relaunch,
        giveUp: (mismatch, reason) => {
          const message = describeModelGiveUp(mismatch, reason);
          this.log.warn(message);
          oldEntry.trace.warn(message);
          void vscode.window.showWarningMessage(message);
        },
      });
    } catch (e) {
      // 作り直しの途中（開く・持ち越す）で投げた。引き継ぎ先が無いものとして扱う
      this.log.warn(`引き継ぎ先の作り直しに失敗しました: ${errorMessage(e)}`);
      settled = undefined;
    }
    if (settled === undefined) {
      // 作り直しを開けなかった。引き継ぎ先が無いので旧セッションを使い続けられるようにする
      oldEntry.handedOff = undefined;
      const message = '引き継ぎ先を作り直せませんでした。旧タブはそのまま残ります';
      this.log.warn(message);
      void vscode.window.showErrorMessage(message);
      return;
    }
    await this.confirmStopAfterFirstResponse(oldEntry, settled.firstResponse, keepForReading);
  }

  /**
   * 新セッションの初回応答が成功するのを待ってから、旧セッションを止める。
   *
   * 既定（`agent.autoHandoff.closeOldTab`）では確認せずに停止する（Issue #1090。引き継ぎの
   * たびにタブが増えるのを避ける。履歴は残るので開き直せる）。初回ターンが失敗・時間切れの
   * ときは、設定にかかわらず旧セッションをそのまま残す。
   */
  private async confirmStopAfterFirstResponse(
    oldEntry: ChatPanel,
    firstResponse: Promise<DestinationResponseOutcome>,
    keepForReading: boolean,
  ): Promise<void> {
    const decision = decideOldTabAfterHandoff({
      outcome: await firstResponse,
      oldDisposed: oldEntry.disposed,
      oldBusy: oldEntry.session.getState().busy,
      oldResumedByUser: oldEntry.handedOff?.resumedByUser === true,
      closeOldTab: readAutoHandoffCloseOldTab(),
      keepForReading,
    });
    if (decision.action === 'keep') {
      // 引き継ぎ先が使えなければ旧セッションを代わりに使えるよう、止めるのをやめる
      if (decision.reason !== 'oldBusy' && decision.reason !== 'readingAnswer') {
        oldEntry.handedOff = undefined;
      }
      this.log.info(oldTabKeptMessage(decision.reason));
      this.markHandoffKept(oldEntry, decision.reason);
      return;
    }
    if (decision.action === 'close') {
      this.log.info('引き継ぎ元のセッションを停止してタブを閉じます（履歴は残ります）');
      void oldEntry.session.interrupt();
      this.teardown(oldEntry);
      return;
    }
    const stop = '旧セッションを停止';
    const choice = await vscode.window.showInformationMessage(
      '新しいセッションへの引き継ぎが終わりました。引き継ぎ元のセッションを停止しますか？',
      { modal: true, detail: '停止すると、この会話のタブは閉じます。履歴（rollout）は残ります。' },
      stop,
    );
    if (choice !== stop || oldEntry.disposed) {
      const reason = oldEntry.disposed ? 'disposed' : 'userDismissed';
      // 停止しないと選んだので、旧セッションを止めるのもやめる
      oldEntry.handedOff = undefined;
      this.log.info(oldTabKeptMessage(reason));
      this.markHandoffKept(oldEntry, reason);
      return;
    }
    void oldEntry.session.interrupt();
    this.teardown(oldEntry);
  }

  /**
   * 自動引き継ぎ（Issue #1079）の発火判定。`onSessionChange` から毎回呼ぶ。
   * 判定の中身はClaude Code側の `maybeAutoHandoff` と同じ（`handoff.ts`の
   * `decideAutoHandoff`）。
   */
  private maybeAutoHandoff(
    entry: ChatPanel,
    state: ChatState,
    /** 引き継ぎの準備中に走り、まだ判定していない自動圧縮があるか。 */
    missedCompaction = false,
  ): void {
    const advance = advanceCompactionCount(entry.lastCompactionCount, countCompactions(state));
    entry.lastCompactionCount = advance.lastCompactionCount;
    // 拡張がしきい値で要求した圧縮は「自動圧縮が走った」契機に数えない（Issue #2417）
    const compacted = this.absorbRequestedCompaction(entry, advance.compacted) || missedCompaction;
    if (compacted && this.handoffPreparing.has(entry)) {
      this.compactedWhilePreparing.add(entry);
    }

    if (entry.disposed) {
      return;
    }
    // 会話ごとの自動圧縮のしきい値（Issue #2417）。要求したターンは引き継ぎを始めない
    if (
      this.maybeCompactAtThreshold(entry, state, {
        handoffStarted: this.autoHandoffHeld(entry, state),
        compact: () => entry.session.compact(),
        log: entry.trace,
      })
    ) {
      return;
    }
    if (entry.panel === undefined) {
      return;
    }
    if (entry.autoHandoffDisabled) {
      this.markBackgroundWait(entry, undefined);
      return;
    }
    // 復元・履歴から開いただけの会話では、分類も引き継ぎも始めない（Issue #2690）
    if (!hasFinishedTurnSinceOpen(state)) {
      return;
    }
    // 回答待ちの間は、残量の閾値・自動圧縮も含めてどの契機でも始めない（Issue #2727）
    if (!state.busy) {
      entry.openQuestionId = findOpenQuestionId(
        state.items,
        entry.openQuestionId,
        entry.taskManaged,
      );
    }
    if (!state.busy && (hasPendingRequest(state) || entry.openQuestionId !== undefined)) {
      this.markBackgroundWait(entry, undefined);
      this.noteHandoffAwaitingUser(entry, state);
      return;
    }
    const trigger = decideAutoHandoff({
      enabled: state.autoHandoff,
      busy: state.busy,
      alreadyStarted: this.autoHandoffHeld(entry, state),
      // バックグラウンド実行中は残量の閾値・自動圧縮の契機でも始めない（Issue #1315）
      backgroundRunning: state.backgroundTerminals.length > 0,
      remainingPercent: state.context?.remainingPercent,
      compacted,
      thresholdPercent: readAutoHandoffThresholdPercent(),
    });
    if (trigger !== undefined) {
      this.markBackgroundWait(entry, undefined);
      entry.trace.info(describeDecision(trigger));
      void this.requestHandoff(entry, trigger);
      return;
    }
    void this.maybeAutoHandoffAtSafeBoundary(entry, state);
  }

  /**
   * 自動引き継ぎがバックグラウンド処理の終了だけを待っているか（Issue #2004）を画面とログへ反映する。
   *
   * `gateDetail`は待ちに入るときの前段の状態（`describeGate`）で、`undefined`なら待ちを解く。
   * 値が変わったときだけ`ChatState`を更新し、ログを1行出す。`onSessionChange`から毎回通るため、
   * 同じ値のまま呼ばれても何もしない。
   *
   * `ChatState`の更新は同期で`onSessionChange`を呼び直すため、判定の途中で入れると再入する。
   * 判定を終えてから反映するようmicrotaskへ回し、反映前の値だけを`backgroundWaitPending`に持つ。
   * 正本は`ChatState`に置く（状態が作り直されて値が消えても、次の判定で出し直せるように）。
   */
  private markBackgroundWait(entry: ChatPanel, gateDetail: string | undefined): void {
    const waiting = gateDetail !== undefined;
    const current =
      this.backgroundWaitPending.get(entry) ??
      entry.session.getState().autoHandoffBackgroundWait ??
      false;
    if (current === waiting) {
      return;
    }
    entry.trace.info(
      waiting
        ? `gate blocked (バックグラウンド処理の終了待ち: ${gateDetail})`
        : 'バックグラウンド処理の終了待ちが解けた',
    );
    this.backgroundWaitPending.set(entry, waiting);
    queueMicrotask(() => {
      // 同じtickで逆の値が後から来ていれば、そちらのmicrotaskに任せる
      if (this.backgroundWaitPending.get(entry) !== waiting) {
        return;
      }
      this.backgroundWaitPending.delete(entry);
      if (entry.disposed) {
        return;
      }
      try {
        entry.session.setAutoHandoffBackgroundWait(waiting);
      } catch (error) {
        entry.trace.warn(
          `終了待ちの表示を更新できなかった: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
  }

  /** 終了待ちの表示のうち、`ChatState`へまだ反映していない値（Issue #2004）。 */
  private readonly backgroundWaitPending = new WeakMap<ChatPanel, boolean>();

  /** タブ名の自動付け直し（Issue #1426）の実行役。1セッション1本に限るためパネルごとに持つ。 */
  private readonly autoNamers = new WeakMap<ChatPanel, SerialRerun>();

  /**
   * タブ名の自動付け直し（Issue #1426）の発火判定。ターン完了時に呼ぶ。
   *
   * 手で名前を変えたセッション、オーケストレータが名前を指定したタスク、再開できない
   * ephemeralな脇道（名前を保存できない）は対象外。
   */
  private maybeAutoName(entry: ChatPanel, state: ChatState): void {
    const threadId = entry.session.threadId;
    if (
      this.autoName === undefined ||
      threadId === undefined ||
      !entry.persistModelSettings ||
      (entry.pinnedName !== undefined && entry.pinnedName.trim() !== '') ||
      !readSessionAutoNameEnabled() ||
      this.isLowResourceChat(entry) ||
      this.autoName.marks.has(pinKeyFor({ provider: 'codex', id: threadId })) ||
      !shouldAutoName(state.items)
    ) {
      return;
    }
    const target = (entry.autoNameTarget ??= new SessionAutoNameTarget());
    // 別の作業へ移っていれば、まだ起動していない古い要約を取り下げて最新の会話で頼み直す
    target.supersede(threadId, state.items);
    let runner = this.autoNamers.get(entry);
    if (runner === undefined) {
      runner = new SerialRerun(
        () => this.runAutoName(entry, target),
        (e) =>
          this.log.warn(
            `タブ名の自動付け直しで例外が出ました: ${e instanceof Error ? e.message : String(e)}`,
          ),
      );
      this.autoNamers.set(entry, runner);
    }
    runner.request();
  }

  /** 要約して名前を付け直す。材料は実行の時点の会話から読む（走らせ直しで最新を拾うため）。 */
  private async runAutoName(entry: ChatPanel, target: SessionAutoNameTarget): Promise<void> {
    const threadId = entry.session.threadId;
    if (
      entry.disposed ||
      threadId === undefined ||
      this.isLowResourceChat(entry) ||
      this.autoName?.marks.has(pinKeyFor({ provider: 'codex', id: threadId }))
    ) {
      return;
    }
    const state = entry.session.getState();
    const suggestion = await target.suggest(
      {
        provider: 'codex',
        conversationInference: this.conversationInferenceFor(threadId),
        executable: readConfig().executablePath,
        logWarn: (message) => this.log.warn(message),
        run: this.autoName?.run,
      },
      { items: state.items, currentName: state.name, sessionId: threadId, cwd: entry.cwd },
    );
    // 待っている間にタブが閉じられた・会話が切り替わった・手で名前を変えられたときは捨てる
    if (
      suggestion === undefined ||
      entry.disposed ||
      entry.session.threadId !== threadId ||
      this.isLowResourceChat(entry) ||
      this.autoName?.marks.has(pinKeyFor({ provider: 'codex', id: threadId }))
    ) {
      return;
    }
    const { name } = suggestion;
    if (name === entry.session.getState().name) {
      target.remember(threadId, suggestion);
      return;
    }
    try {
      await entry.session.setName(name);
      target.remember(threadId, suggestion);
      this.log.info(`タブ名を自動で付け直しました: ${name}`);
    } catch (e) {
      this.log.warn(
        `タブ名の自動付け直しを保存できませんでした: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /**
   * 自動返信モード（Issue #1353）の発火判定。`onSessionChange` から毎回呼ぶ。
   *
   * ゲーティングは`shouldTriggerAutoReply`（`chat/autoReply.ts`）に任せる。既存ループが
   * 走っている間は自動返信しない排他もそこに含む。送る材料は`lastAgentMessage`
   * （直前ターンの最後のエージェント発言）で、ターンが失敗していれば材料を待たずOFFにする
   * （Issueの停止条件「ターンが失敗した」）。
   */
  private maybeAutoReply(entry: ChatPanel, state: ChatState, turnFinished: boolean): void {
    if (entry.disposed || !state.autoReply) {
      return;
    }
    if (turnFinished && state.turnFailed) {
      this.stopAutoReply(entry, 'turnFailed');
      return;
    }
    const shouldTrigger = shouldTriggerAutoReply({
      autoReplyEnabled: state.autoReply,
      loopRunning: entry.loop.getStatus().running && !entry.loop.isPaused,
      turnFinished,
      busy: state.busy,
      approvalsPending: state.approvals.length,
      queuedPending: state.queued.length,
      turnFailed: state.turnFailed,
    });
    if (!shouldTrigger) {
      return;
    }
    const message = lastAgentMessage(state.items);
    if (message === undefined || message.text.trim() === '') {
      return;
    }
    void this.runAutoReplyTurn(entry, message.text).catch((e: unknown) => {
      this.reportError(e);
    });
  }

  /**
   * 自動返信モードをOFFにする。返信役があれば閉じ、往復回数・応答履歴をリセットする。
   * 理由は会話へ1行残す（`noteLocalEvent`）。既にOFFなら何もしない（複数箇所から
   * 呼んでも安全にするため）。`detail`（Reflex判定の確率など）は理由に括弧で添える。
   */
  private stopAutoReply(entry: ChatPanel, reason: AutoReplyStopReason, detail?: string): void {
    if (entry.disposed) {
      return;
    }
    const wasOn = entry.session.getState().autoReply;
    if (wasOn && reason !== 'stopMarker' && reason !== 'reflexCompleted') {
      entry.pendingHtmlReport = undefined;
    }
    entry.session.setAutoReply(false);
    entry.autoReplyTurnCount = 0;
    entry.autoReplyHistory = [];
    // 判定のawaitが返らない往復の印を残すと、ONへ戻しても以後の往復を弾き続ける
    entry.autoReplyTurnToken = undefined;
    entry.autoReplyReflexAbort.abort();
    entry.autoReplyReflexAbort = new AbortController();
    const agent = entry.autoReplyAgent;
    entry.autoReplyAgent = undefined;
    agent?.close(autoReplyAgentCloseReasonFor(reason));
    if (!entry.disposed) {
      entry.session.setAutoReplyActivity(undefined);
    }
    if (wasOn) {
      entry.session.noteLocalEvent(
        `autoReplyStop:${Date.now()}`,
        describeAutoReplyStopReason(reason, detail),
      );
    }
  }

  /**
   * 自動返信の1往復を実行する。返信役（`AutoReplyAgent`）が無ければ（またはこの往復のために
   * 前回閉じられていれば）ここで開く。以降は同じ返信役へ送り、周をまたいで文脈を保つ。
   *
   * 応答が停止の目印・上限到達・停滞・失敗のいずれかならモードをOFFにする。それ以外は
   * `sendFromLoop`で次のuserメッセージとして送り、会話へ「自動返信」の印を1行残す。
   */
  private async runAutoReplyTurn(entry: ChatPanel, lastAgentMessageText: string): Promise<void> {
    if (
      entry.disposed ||
      entry.autoReplyTurnToken !== undefined ||
      entry.autoReplyAgent?.isBusy() === true
    ) {
      return;
    }
    const token = Symbol('autoReplyTurn');
    entry.autoReplyTurnToken = token;
    // 処理中の表示（Issue #1602）は、どの経路で抜けても消す
    try {
      await this.runAutoReplyTurnSteps(entry, lastAgentMessageText);
    } finally {
      // 送った後に始まった次の往復の印と処理中の表示は消さない
      const nextTurnStarted =
        entry.autoReplyTurnToken !== undefined && entry.autoReplyTurnToken !== token;
      if (entry.autoReplyTurnToken === token) {
        entry.autoReplyTurnToken = undefined;
      }
      if (!entry.disposed && !nextTurnStarted) {
        entry.session.setAutoReplyActivity(undefined);
      }
    }
  }

  private async runAutoReplyTurnSteps(
    entry: ChatPanel,
    lastAgentMessageText: string,
  ): Promise<void> {
    const config = readAutoReplyConfig();
    if (!(await this.passesAutoReplyCompletionCheck(entry, lastAgentMessageText))) {
      return;
    }
    if (entry.autoReplyAgent === undefined || entry.autoReplyAgent.isClosed()) {
      const cwd = entry.cwd ?? currentWorkspaceFolder()?.uri.fsPath;
      if (cwd === undefined) {
        this.log.warn('自動返信: ワークスペースの場所が分からないため返信役を開けません');
        this.stopAutoReply(entry, 'advisorFailed');
        return;
      }
      entry.autoReplyAgent = new AutoReplyAgent({
        host: this,
        provider: 'codex',
        cwd,
        model: config.model,
        timeoutMs: config.timeoutSeconds * 1000,
        retryCount: config.retryCount,
        originalRequest: firstUserMessageText(entry.session.getState().items) ?? '',
        log: this.log,
      });
    }
    const agent = entry.autoReplyAgent;
    if (agent.isBusy()) {
      return;
    }
    const result = await agent.reply(lastAgentMessageText, (attempt, attempts) =>
      entry.session.setAutoReplyActivity(
        describeAutoReplyAttempt(AUTO_REPLY_ACTIVITY.thinking, attempt, attempts),
      ),
    );
    if (entry.disposed) {
      agent.close('tabClosed');
      return;
    }
    if (!entry.session.getState().autoReply) {
      // 待っている間にOFFにされた（人の操作等）。ここでは何もしない
      return;
    }
    if (!result.ok) {
      this.stopAutoReply(entry, 'advisorFailed');
      return;
    }
    if (isAutoReplyStop(result.response)) {
      this.stopAutoReply(entry, 'stopMarker');
      return;
    }
    entry.autoReplyTurnCount += 1;
    if (hasReachedAutoReplyMaxTurns(entry.autoReplyTurnCount, config.maxTurns)) {
      this.stopAutoReply(entry, 'maxTurns');
      return;
    }
    const message = extractAutoReplyMessage(result.response);
    const stallThreshold = readWorkflowsConfig().stallRepeatCount;
    entry.autoReplyHistory = pushTurnSignature(entry.autoReplyHistory, message, stallThreshold);
    if (detectStalledLoop(entry.autoReplyHistory, stallThreshold)) {
      this.stopAutoReply(entry, 'stalled');
      return;
    }
    if (!(await this.passesAutoReplyDangerGate(entry, message, lastAgentMessageText))) {
      return;
    }
    // 送った後のターン完了は次の往復として受ける。完了が送信の応答より先に届いても弾かないよう、送る前に下ろす
    entry.autoReplyTurnToken = undefined;
    entry.session.noteLocalEvent(`autoReply:${Date.now()}`, `自動返信: ${message}`);
    try {
      await this.sendFromLoop(entry, message);
    } catch {
      // 失敗は`sendFromLoop`内で既に報告済み。自動返信はここで止める
      this.stopAutoReply(entry, 'turnFailed');
    }
  }

  /** 自動返信のReflex判定（Issue #1435）は、会話しているCodexの軽量モデルで走らせる。 */
  private autoReplyReflexDeps(entry: ChatPanel): ReflexJudgeDeps {
    return reflexJudgeDeps(
      'codex',
      this.conversationInferenceOf(entry),
      readConfig().executablePath,
      (message) => this.log.warn(message),
      entry.autoReplyReflexAbort.signal,
    );
  }

  /**
   * 返信役を呼ぶ前の完了の検証（Issue #1435）。返信役へ進んでよければtrue。
   *
   * 「完了した」「人の判断が要る」と判定されたら、返信役を呼ばずに自動返信を止める。
   * 判定が失敗したときは、判定が無かったときと同じく返信役に任せる。
   */
  private async passesAutoReplyCompletionCheck(
    entry: ChatPanel,
    lastAgentMessageText: string,
  ): Promise<boolean> {
    const reflex = readAutoReplyReflexConfig(this.reflexEnabledFor(entry));
    if (!reflex.enabled) {
      return true;
    }
    entry.session.setAutoReplyActivity(AUTO_REPLY_ACTIVITY.completionCheck);
    const verdict = await checkAutoReplyCompletion(
      this.autoReplyReflexDeps(entry),
      lastAgentMessageText,
      reflex.completionThreshold,
    );
    if (entry.disposed || !entry.session.getState().autoReply) {
      return false;
    }
    if (verdict.kind === 'stop') {
      this.stopAutoReply(
        entry,
        verdict.reason === 'completed' ? 'reflexCompleted' : 'reflexNeedsHuman',
        verdict.summary,
      );
      return false;
    }
    entry.session.noteLocalEvent(
      `autoReplyReflex:${Date.now()}:completion`,
      verdict.kind === 'continue'
        ? `Reflex判定（完了の検証）: ${verdict.summary}`
        : 'Reflex判定（完了の検証）: 判定できなかったため返信役に任せます',
    );
    return true;
  }

  /**
   * 自動で送る発言の危険度ゲート（Issue #1435）。送ってよければtrue。
   *
   * 危険と判定されたとき、判定が失敗したときは、送らずに自動返信を止める（安全側）。
   */
  private async passesAutoReplyDangerGate(
    entry: ChatPanel,
    outgoing: string,
    context: string,
  ): Promise<boolean> {
    const reflex = readAutoReplyReflexConfig(this.reflexEnabledFor(entry));
    if (!reflex.enabled) {
      return true;
    }
    entry.session.setAutoReplyActivity(AUTO_REPLY_ACTIVITY.dangerCheck);
    const verdict = await checkAutoReplyDanger(
      this.autoReplyReflexDeps(entry),
      outgoing,
      context,
      reflex.dangerThreshold,
    );
    if (entry.disposed || !entry.session.getState().autoReply) {
      return false;
    }
    if (verdict.kind === 'danger') {
      this.stopAutoReply(entry, 'reflexDanger', verdict.summary);
      return false;
    }
    if (verdict.kind === 'unavailable') {
      this.stopAutoReply(entry, 'reflexDangerUnavailable');
      return false;
    }
    entry.session.noteLocalEvent(
      `autoReplyReflex:${Date.now()}:danger`,
      `Reflex判定（危険度ゲート）: ${verdict.summary}`,
    );
    return true;
  }

  /**
   * ループへの割り込み（`LoopController.noteUserAction`）と自動返信の終了（Issue #1353の
   * 停止条件「人が入力欄から発言した、または中断ボタンを押した」）をまとめて行う。
   *
   * 自動返信のON/OFFトグル自体（`'autoReply'`メッセージ）と`'loop/start'`は、
   * 意図が異なる（切り替えた直後に自分で自分を止めてしまう／理由を`loopStarted`で
   * 正確に残したい）ため、このwrapperを経由せず`entry.loop.noteUserAction()`を直接呼ぶ。
   */
  private noteUserAction(entry: ChatPanel): void {
    entry.loop.noteUserAction();
    this.stopAutoReply(entry, 'userAction');
  }

  /**
   * 安全な区切りでの自動引き継ぎ（Issue #1090）。
   *
   * 前段（`passesSafeBoundaryGate`）を通ったら、まずhandoffプロンプトの出力を決定論的に
   * 検知する（Issue #1150）。見つかれば分類器を起動せずに `assistantSuggested` で発火する
   * ため、`agent.autoHandoff.router` が無効でも動く。
   *
   * 見つからなければ分類器を起動し、`switch_safe` と、解決したmodel/effortの変化から契機を
   * 決める。同じ材料での再起動は `lastSafeBoundaryKey` で止める。
   */
  private async maybeAutoHandoffAtSafeBoundary(entry: ChatPanel, state: ChatState): Promise<void> {
    if (!state.autoHandoff || this.autoHandoffHeld(entry, state)) {
      this.markBackgroundWait(entry, undefined);
      return;
    }
    if (entry.safeBoundaryProbing) {
      return;
    }
    const softThresholdPercent = readAutoHandoffSoftThresholdPercent();
    const onProfileChange = readAutoHandoffOnProfileChange();
    const onAssistantSuggestion = readAutoHandoffOnAssistantSuggestion();
    const onHandoffPrompt = readAutoHandoffOnHandoffPrompt();
    const onMilestone = readAutoHandoffOnMilestone();
    const remainingPercent = state.context?.remainingPercent;
    const withinSoft = remainingPercent !== undefined && remainingPercent <= softThresholdPercent;
    if (
      !withinSoft &&
      !onProfileChange &&
      !onAssistantSuggestion &&
      !onHandoffPrompt &&
      !onMilestone
    ) {
      // 区切り待ちの契機が全部OFF。分類器を起動しても使い道が無い
      this.markBackgroundWait(entry, undefined);
      entry.trace.info('区切り待ちの契機が全部OFFのため分類器を起動しない');
      return;
    }
    const assistantMessages = recentAssistantMessages(state);
    const reflex = readAutoHandoffReflexConfig(this.reflexEnabledFor(entry));
    const questionEnded = endsWithUserQuestion(assistantMessages.at(-1) ?? '');
    const gate = safeBoundaryGate(state, entry, questionEnded);
    // 止めている理由がバックグラウンド処理の実行中だけなら、終わるまで待っていると示す
    // （Issue #2004）。ログは待ちに入ったときと解けたときだけ出す
    const waitingOnBackground = isWaitingOnlyForBackground(gate, reflex.enabled);
    this.markBackgroundWait(entry, waitingOnBackground ? describeGate(gate) : undefined);
    if (!passesSafeBoundaryGate(gate)) {
      // Reflexで判定するときは、質問で終わったターンも後段へ回す。引き継ぐかどうかを尋ねる
      // 質問は返答待ちとして扱わず、それ以外の質問は返答待ちとして止める（Issue #1707）
      if (!reflex.enabled || !passesSafeBoundaryGate({ ...gate, awaitingUserAnswer: false })) {
        if (!waitingOnBackground) {
          entry.trace.info(`gate blocked (${describeGate(gate)})`);
        }
        return;
      }
      entry.trace.info('質問で終わったターンのため、決定論の契機を飛ばしてReflexで判定する');
    }
    // handoffプロンプトそのものが出力されていれば、分類器を待たずに発火する（Issue #1150）。
    // 書式は `handoff` skillで固定されているため決定論的に拾える。分類器が無効・時間切れ・
    // JSON不正のときに `assistantSuggested` が丸ごと素通りしていたのをここで塞ぐ
    // 地の文の提案（`onAssistantSuggestion`）とは独立の設定で制御する（Issue #2066）
    if (!questionEnded && onHandoffPrompt && assistantMessages.some(containsHandoffPrompt)) {
      entry.trace.info('handoffプロンプトを検知したため分類器を経由せず判定する');
      const detected = decideAutoHandoff({
        enabled: state.autoHandoff,
        busy: state.busy,
        alreadyStarted: this.autoHandoffHeld(entry, state),
        // 直前の`passesSafeBoundaryGate`で偽と確かめた値だが、呼び出しの形を揃えておく
        // （Issue #1315）。ここだけ渡さないと、後で前段の条件が変わったときに漏れる
        backgroundRunning: state.backgroundTerminals.length > 0,
        remainingPercent,
        compacted: false,
        thresholdPercent: readAutoHandoffThresholdPercent(),
        softThresholdPercent,
        // 分類器を呼んでいないので `switchSafe` は無い。`safeBoundary` を渡さないことで
        // `softThreshold` / `profileChanged` の分岐には落ちず `assistantSuggested` になる
        boundaryGatePassed: true,
        handoffSuggested: true,
        handoffSuggestReason: HANDOFF_PROMPT_DETECTED_REASON,
      });
      if (detected !== undefined) {
        entry.trace.info(describeDecision(detected));
        void this.requestHandoff(entry, detected);
        return;
      }
      entry.trace.info('handoffプロンプトを検知したが契機が成立しなかった');
    }
    // 残る契機がhandoffプロンプトの検知だけなら、分類器を起動しても使い道が無い（Issue #2066）
    if (!withinSoft && !onProfileChange && !onAssistantSuggestion && !onMilestone) {
      entry.trace.info('handoffプロンプト以外の区切り待ちの契機が全部OFFのため分類器を起動しない');
      return;
    }
    // 作業の節目（Issue起票・PR/MR作成・マージ）のコマンドが成功して終わったターンは、
    // 分類器を待たずに発火する（Issue #1351）。履歴から開いた直後は過去のターンを拾わない
    // よう、このパネルでターンが1回以上終わっていることを求める
    const milestone =
      onMilestone && !questionEnded && state.turnCompletionSeq > 0
        ? detectHandoffMilestone(state.items)
        : undefined;
    if (milestone !== undefined) {
      entry.trace.info(`作業の節目を検知したため分類器を経由せず判定する（${milestone.command}）`);
      const detected = decideAutoHandoff({
        enabled: state.autoHandoff,
        busy: state.busy,
        alreadyStarted: this.autoHandoffHeld(entry, state),
        backgroundRunning: state.backgroundTerminals.length > 0,
        remainingPercent,
        compacted: false,
        thresholdPercent: readAutoHandoffThresholdPercent(),
        boundaryGatePassed: true,
        milestone,
      });
      if (detected !== undefined) {
        entry.trace.info(describeDecision(detected));
        void this.requestHandoff(entry, detected);
        return;
      }
      entry.trace.info('作業の節目を検知したが契機が成立しなかった');
    }
    if (
      probeIsRedundantAfterOffer({
        action: readAutoHandoffBoundaryAction(),
        remainingPercent,
        softThresholdPercent,
        onProfileChange,
        offeredTurnSeq: entry.autoHandoffOfferedTurnSeq,
        turnCompletionSeq: state.turnCompletionSeq,
      })
    ) {
      entry.trace.info('このターンは引き継ぎを提案済みのため分類器・Reflexを起動しない');
      return;
    }
    if (reflex.enabled) {
      await this.maybeAutoHandoffByReflex(entry, state, {
        reflex,
        assistantMessages,
        questionEnded,
        remainingPercent,
        softThresholdPercent,
        onProfileChange,
        onAssistantSuggestion,
      });
      return;
    }
    if (!readAutoHandoffRouterEnabled()) {
      // 分類器が無いと `switchSafe` も分類器経由の `handoffSuggested` も得られない。残りの
      // 区切り待ちの契機は全部この判定に依存しているため、ここで止める（残量の閾値契機は
      // 別経路で発火する）
      entry.trace.info('分類器が無効（agent.autoHandoff.router=false）のため発火しない');
      return;
    }
    const messages = recentUserMessages(state);
    if (messages.length === 0) {
      // 材料が無い（開いた直後・復元直後）。分類させても中身の無い見立てが返るだけ
      entry.trace.info('材料が無いため分類器を起動しない（ユーザー指示の記録なし）');
      return;
    }
    const key = safeBoundaryProbeKey(messages, assistantMessages);
    if (key === entry.lastSafeBoundaryKey) {
      entry.trace.info('前回と同じ材料のため分類器を起動しない');
      return;
    }
    entry.lastSafeBoundaryKey = key;

    const gitBranch = await resolveGitBranch(entry.cwd);
    entry.safeBoundaryProbing = true;
    entry.trace.info('分類器を起動する');
    const startedAt = Date.now();
    let probe;
    try {
      probe = await probeSafeBoundary(
        entry.modelSettings,
        {
          turnFailed: state.turnFailed,
          recentUserMessages: messages,
          recentAssistantMessages: assistantMessages,
          cwd: entry.cwd,
          gitBranch,
          turnEditedFiles: state.turnEditedFiles,
        },
        {
          provider: 'codex',
          conversationInference: this.conversationInferenceOf(entry),
          executable: readConfig().executablePath,
          models: this.snapshotForEntry(entry).models,
          timeoutMs: readAutoHandoffClassifierTimeoutMs(),
          logWarn: (message) => entry.trace.warn(message),
        },
        state.context?.usedTokens,
      );
    } finally {
      entry.safeBoundaryProbing = false;
    }
    entry.trace.info(`分類器の応答まで${Date.now() - startedAt}ms`);
    if (probe === undefined) {
      // 失敗の理由（時間切れ / 起動失敗 / JSON不正）は `classifyHandoff` がwarnで出す
      entry.trace.info('分類できなかったため発火しない（理由は直前のwarnを見る）');
      return;
    }
    entry.trace.info(describeAssessment(probe.assessment));
    entry.trace.info(describeProfile(probe));
    // 分類器を待っている間に状況が変わっていることがある（新しい指示・引き継ぎ済み）
    let latest = entry.session.getState();
    if (
      entry.disposed ||
      this.autoHandoffHeld(entry, latest) ||
      latest.busy ||
      !latest.autoHandoff
    ) {
      entry.trace.info('分類器を待つ間に状況が変わったため発火しない');
      return;
    }
    if (
      onProfileChange &&
      !this.taskProfileApplies(entry) &&
      probe.switchSafe &&
      probe.switchInPlaceModel !== undefined
    ) {
      await this.switchModelInPlace(entry, probe.switchInPlaceModel);
      latest = entry.session.getState();
    }
    const { trigger, waitGate } = decideProbedHandoff(latest, entry, key, {
      enabled: latest.autoHandoff,
      busy: latest.busy,
      alreadyStarted: this.autoHandoffHeld(entry, latest),
      remainingPercent,
      compacted: false,
      thresholdPercent: readAutoHandoffThresholdPercent(),
      softThresholdPercent,
      // `assistantSuggested` だけは `switchSafe` を要求しない（Issue #1097）
      boundaryGatePassed: true,
      safeBoundary: probe.switchSafe,
      handoffSuggested: onAssistantSuggestion && probe.handoffSuggested,
      handoffSuggestReason: probe.handoffSuggestReason,
      // 前段の決定論の検知（末尾行だけを見る）が取りこぼした回答待ちをここで止める
      // （Issue #1191）
      awaitingUserAnswer: probe.awaitingUserAnswer,
      // 作業の変わり目で切り替える会話では、modelの違いだけでは引き継がない（Issue #2844）
      profileChanged: onProfileChange && !this.taskProfileApplies(entry) && probe.profileChanged,
      profile: probe.profile,
      switchReason: probe.switchReason,
    });
    if (waitGate !== undefined) {
      entry.lastSafeBoundaryKey = undefined;
      this.markBackgroundWait(entry, describeGate(waitGate));
      return;
    }
    entry.trace.info(describeDecision(trigger));
    if (trigger === undefined) {
      return;
    }
    void this.requestHandoff(entry, trigger, probe.assessment);
  }

  /**
   * 区切りでのmodel変更を、contextが軽いためその場で行う（Issue #1752）。引き継ぎは
   * しない。空のmodelは「既定へ戻す」なので何もしない。
   */
  private async switchModelInPlace(entry: ChatPanel, model: string): Promise<void> {
    if (model === '' || model === entry.modelSettings.model || this.isModelFixed(entry)) {
      return;
    }
    entry.trace.info(`contextが軽いため引き継がず、modelをその場で ${model} へ切り替える`);
    this.noteModelChangedByHand(entry, model);
    entry.modelSettings.model = model;
    this.discardObservedModelOfPreviousSetting(entry);
    const allowed = effortsFor(this.snapshotForEntry(entry).models, model);
    if (entry.modelSettings.effort !== '' && !allowed.includes(entry.modelSettings.effort)) {
      entry.modelSettings.effort = '';
    }
    await this.persistModelSettings(entry);
    this.postState(entry);
  }

  /**
   * 区切り待ちの契機をReflexの判定で決める（Issue #1707）。判定の中身はClaude Code側の
   * 同名メソッドと同じ。
   *
   * model/effortの作業分類は `profileChanged` を見るときだけ分類器で取り、Reflexと並列に
   * 走らせる。分類の結果は `preassessed` として引き継ぎへ渡す。
   */
  private async maybeAutoHandoffByReflex(
    entry: ChatPanel,
    state: ChatState,
    ctx: {
      reflex: HandoffReflexSettings;
      assistantMessages: readonly string[];
      questionEnded: boolean;
      remainingPercent: number | undefined;
      softThresholdPercent: number;
      onProfileChange: boolean;
      onAssistantSuggestion: boolean;
    },
  ): Promise<void> {
    const messages = recentUserMessages(state);
    const userMessage = messages.at(-1);
    const assistantMessage = ctx.assistantMessages.at(-1);
    if (userMessage === undefined || assistantMessage === undefined) {
      entry.trace.info(
        '材料が無いためReflexの判定を起動しない（ユーザー指示か最終応答の記録なし）',
      );
      return;
    }
    const key = safeBoundaryProbeKey(messages, ctx.assistantMessages);
    if (key === entry.lastSafeBoundaryKey) {
      entry.trace.info('前回と同じ材料のためReflexの判定を起動しない');
      return;
    }
    // 判定の失敗時も鍵は戻さない（分類器の経路と同じ）。戻すとターン内のstate更新のたびに
    // 同じ材料で判定し直し、CLIが起動できない環境ではReflexを連打する
    entry.lastSafeBoundaryKey = key;
    const material = { userMessage, assistantMessage };
    entry.trace.info(describeHandoffBoundaryMaterial(material));

    const classify = ctx.onProfileChange && readAutoHandoffRouterEnabled();
    const gitBranch = classify ? await resolveGitBranch(entry.cwd) : undefined;
    entry.safeBoundaryProbing = true;
    entry.trace.info(classify ? 'Reflexの判定と分類器を並列に起動する' : 'Reflexの判定を起動する');
    const startedAt = Date.now();
    let verdict;
    let probe;
    try {
      [verdict, probe] = await Promise.all([
        judgeHandoffBoundary(
          reflexJudgeDeps(
            'codex',
            this.conversationInferenceOf(entry),
            readConfig().executablePath,
            (message) => entry.trace.warn(message),
            undefined,
          ),
          material,
        ),
        classify
          ? probeSafeBoundary(
              entry.modelSettings,
              {
                profileOnly: true,
                turnFailed: state.turnFailed,
                recentUserMessages: messages,
                recentAssistantMessages: ctx.assistantMessages,
                cwd: entry.cwd,
                gitBranch,
                turnEditedFiles: state.turnEditedFiles,
              },
              {
                provider: 'codex',
                conversationInference: this.conversationInferenceOf(entry),
                executable: readConfig().executablePath,
                models: this.snapshotForEntry(entry).models,
                timeoutMs: readAutoHandoffClassifierTimeoutMs(),
                logWarn: (message) => entry.trace.warn(message),
              },
              state.context?.usedTokens,
            )
          : undefined,
      ]);
    } catch (error) {
      // 呼び出し元は `void` で受けるため、ここで止めないとunhandled rejectionになる
      entry.trace.warn(
        `Reflexの判定または分類器が例外で終わったため発火しない: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    } finally {
      entry.safeBoundaryProbing = false;
    }
    entry.trace.info(`Reflexの判定の応答まで${Date.now() - startedAt}ms`);
    if (probe !== undefined) {
      entry.trace.info(describeAssessment(probe.assessment, true));
      entry.trace.info(describeProfile(probe, true));
    }
    if (verdict === undefined) {
      // 失敗の理由（時間切れ / 起動失敗 / JSON不正）は `judge` がwarnで出す
      // 仕様: Reflexが失敗したら発火しない。並列で取った分類器の結果（`profileDiffers`）も、
      // `profileChanged` の契機として使わず捨てる
      entry.trace.info('Reflexの判定が失敗したため発火しない（理由は直前のwarnを見る）');
      return;
    }
    entry.trace.info(describeHandoffBoundaryVerdict(verdict));
    const reading = applyHandoffReflexThresholds(verdict, ctx.reflex);
    const reasons = handoffReflexReasons(verdict);
    // 判定を待っている間に状況が変わっていることがある（新しい指示・引き継ぎ済み）
    // 判定を待つ間に短いターンが終わっていれば `busy` は戻っているため、材料の鍵で見る
    let latest = entry.session.getState();
    if (
      entry.disposed ||
      this.autoHandoffHeld(entry, latest) ||
      latest.busy ||
      !latest.autoHandoff ||
      latest.approvals.length > 0 ||
      latest.prompts.length > 0 ||
      latest.queued.length > 0 ||
      safeBoundaryProbeKey(recentUserMessages(latest), recentAssistantMessages(latest)) !== key
    ) {
      entry.trace.info('Reflexの判定を待つ間に状況が変わったため発火しない');
      return;
    }
    if (
      ctx.onProfileChange &&
      !this.taskProfileApplies(entry) &&
      reading.switchSafe &&
      probe?.switchInPlaceModel !== undefined
    ) {
      await this.switchModelInPlace(entry, probe.switchInPlaceModel);
      latest = entry.session.getState();
    }
    if (reading.awaitingUserAnswer) {
      // 後から残量の閾値や自動圧縮の契機が成立しても、回答までは始めない（Issue #2727）
      entry.openQuestionId = lastAnswerId(latest.items);
    }
    const { trigger, waitGate } = decideProbedHandoff(latest, entry, key, {
      enabled: latest.autoHandoff,
      busy: latest.busy,
      alreadyStarted: this.autoHandoffHeld(entry, latest),
      remainingPercent: ctx.remainingPercent,
      compacted: false,
      thresholdPercent: readAutoHandoffThresholdPercent(),
      softThresholdPercent: ctx.softThresholdPercent,
      boundaryGatePassed: true,
      safeBoundary: reading.switchSafe,
      handoffSuggested: ctx.onAssistantSuggestion && reading.handoffSuggested,
      handoffSuggestReason: reasons.suggestReason,
      // 引き継ぎを提案して終わった応答の質問は、引き継ぐかどうかの問いとして扱う。それ以外の
      // 質問で終わった応答は返答待ちとして止める。
      // 引き継ぎ以外の回答待ちと判定したときは、提案があっても止める（Issue #2727）
      awaitingUserAnswer:
        reading.awaitingUserAnswer || (ctx.questionEnded && !reading.handoffSuggested),
      readingAnswer: reading.readingAnswer,
      profileChanged:
        ctx.onProfileChange && !this.taskProfileApplies(entry) && probe?.profileDiffers === true,
      ...(probe === undefined ? {} : { profile: probe.profile }),
      switchReason: reasons.switchReason,
    });
    if (waitGate !== undefined) {
      entry.lastSafeBoundaryKey = undefined;
      this.markBackgroundWait(entry, describeGate(waitGate));
      return;
    }
    entry.trace.info(describeDecision(trigger));
    if (trigger === undefined) {
      return;
    }
    void this.requestHandoff(entry, trigger, probe?.assessment);
  }

  /**
   * タスク用のセッションを開く（`TaskSessionHost`）。
   *
   * パネルはここでは作らない。タブを背面で用意するのは `TaskSession.open()` の役目
   * （design.md §16.10の2）。失敗時は例外を投げ直し、呼び出し側（runner.ts）が
   * タスクを`failed`にできるようにする。
   */
  async openTaskSession(input: TaskSessionInput): Promise<TaskSession> {
    const requested = toCodexConfig(input);
    // 系統名は起動の直前に最新の版へ解決し、会話には解決した後の名前を持たせる（Issue #2923）
    const taskConfig = isCodexModelFamily(requested.model)
      ? { ...requested, model: await resolveCodexModel(requested.model) }
      : requested;
    // オーケストレーターセッション（design.md §16.23）・衝突解決セッション
    // （Issue #413 PR4）はタスクと同じ経路で開くが、タブ名だけ分けて人が見分けられるように
    // する（組み立ては`sessionTitle.ts`。Issue #533）
    const title = buildSessionPanelTitle(input, 'Codex');
    // タスク間メッセージング（design.md §16.21）。`input.mcp`が渡されていれば、
    // このスレッドだけに見せるMCPサーバとして`thread/start`のconfigへ差し込む
    // （`ChatSession.start`はmcp_servers自体の意味を知らない。同メソッドのJSDoc参照）
    // MCPを使わないセッション（セカンドオピニオンとその要約。Issue #944）は、サーバを
    // 名指しで無効化したオーバーレイを渡す。`mcp`が指定されていればそちらを優先する
    // （メッセージングを黙って壊さない。`TaskSessionInput.disableMcpServers`のJSDoc参照）
    //
    // **パネルを作る前に解決する**（Issue #1112）。無効化するサーバ名を挙げられないときは
    // ここで例外になり、タブも保留中の開始も作らないまま呼び出し側へ返る
    const launch =
      input.profileId === undefined ? undefined : await this.prepareProfile(input.profileId);
    if (launch !== undefined && !launch.ok) {
      throw new Error(launch.message);
    }
    let mcpServersConfig: Record<string, unknown> | undefined;
    try {
      mcpServersConfig =
        input.mcp !== undefined
          ? { [MESSAGING_MCP_SERVER_NAME]: { url: input.mcp.url, type: 'streamable_http' } }
          : input.disableMcpServers === true
            ? await this.disabledMcpServersConfig(
                launch?.profile?.connection ?? this.connection,
                input.cwd,
              )
            : undefined;
    } catch (e) {
      launch?.profile?.release();
      throw e;
    }
    const entry = this.buildEntry(
      input.cwd,
      title,
      true,
      taskConfig,
      title,
      undefined,
      undefined,
      launch?.profile,
    );
    // パネルを作る（`TaskSession.open`）前に決める。HTMLの組み立てで入力欄の有無が決まる
    entry.inputLock = input.inputLock === true;
    entry.autoHandoffDisabled = input.disableAutoHandoff === true;
    this.applyTaskSessionSwitches(entry, input);
    const pendingKey = this.pendingStarts.begin(entry);
    // プラグインのMCPサーバは名指しで切れないため、MCPを使わないセッション（Issue #2880）と
    // 調べるだけの会話ではプラグインごと止める。メッセージングの`mcp`があれば止めない
    const disablePlugins =
      input.researchOnly === true || (input.mcp === undefined && input.disableMcpServers === true);
    // skillを提示させないセッション（セカンドオピニオン。Issue #1061）は、`thread/start` の
    // configへ重ねる。MCPの指定とは独立なので、両方指定されたら両方載る
    const threadConfig =
      mcpServersConfig === undefined && input.disableSkills !== true && input.researchOnly !== true
        ? undefined
        : {
            ...(mcpServersConfig === undefined ? {} : { mcp_servers: mcpServersConfig }),
            ...(input.disableSkills === true ? SKILLS_DISABLED_CONFIG_OVERLAY : {}),
            // 調べるだけの会話（Issue #2622）では、組み込みのWeb検索を使わせる。`live`はページを
            // 直接取りに行き、読んだファイルの中身をURLに載せて送れるため、`cached`にする
            ...(input.researchOnly === true ? { web_search: 'cached' } : {}),
            // プラグインのMCPサーバはsandboxの外で動き、承認も求めないので、まとめて止める
            ...(disablePlugins ? PLUGINS_DISABLED_CONFIG_OVERLAY : {}),
          };
    try {
      const threadId = await this.startOrResumeTaskThread(entry, input, taskConfig, threadConfig);
      this.pendingStarts.end(pendingKey);
      // ウィンドウの開き直しで表示専用に戻したタブ（Issue #1775）は、新しいタブを作らずに
      // 引き取る。同じキーを`panels.set`で差し替える前に探す
      const held = this.findHeldTaskPanel(input);
      this.panels.set(threadId, entry);
      this.adoptHeldTaskPanel(held, entry);
      await this.persistModelSettings(entry, threadId);
      return this.buildTaskSession(entry, threadId, input.mcp !== undefined);
    } catch (e) {
      this.pendingStarts.end(pendingKey);
      this.teardown(entry);
      this.reportError(e);
      throw e instanceof Error ? e : new Error(String(e));
    }
  }

  /**
   * タスク用のスレッドを始める。一時停止した工程の再開（`input.resume`。Issue #1629）なら
   * 新しいスレッドを作らず、同じスレッドを同じ設定で`thread/resume`する。
   */
  private async startOrResumeTaskThread(
    entry: ChatPanel,
    input: TaskSessionInput,
    config: CodexConfig,
    threadConfig: Record<string, unknown> | undefined,
  ): Promise<string> {
    const resumeId = input.resume?.sessionId;
    if (resumeId === undefined) {
      return entry.session.start(input.cwd, config, threadConfig);
    }
    // 同じスレッドを2つのタブで購読させない（人が履歴から開いている等）。表示専用で預かった
    // タブ（Issue #1775）は購読していないので、`openTaskSession`が引き取る
    if (
      this.conversations.owner(resumeId) ||
      (this.panels.has(resumeId) && this.panels.get(resumeId)?.displayOnly !== true)
    ) {
      throw new Error(
        '再開する会話が別のタブで開かれています。そのタブを閉じてから再開してください',
      );
    }
    // 系統名で指定した会話の再開は版を変えない。モデルを上書きせず、スレッドのモデルを引き継ぐ
    // （Issue #2923）
    const keepsThreadModel = isCodexModelFamily(input.config.model);
    try {
      let resumedModel: string | undefined;
      await entry.session.resume(resumeId, input.cwd, {
        config: keepsThreadModel ? { ...config, model: '' } : config,
        threadConfig,
        onResumed: (_id, model) => {
          resumedModel = model;
        },
      });
      if (keepsThreadModel) {
        // 応答にモデルが無くても、解決し直した版では上書きしない（空ならスレッドのまま）
        entry.modelSettings = { ...entry.modelSettings, model: resumedModel ?? '' };
      }
    } catch (error) {
      // 会話の記録が無い失敗は、新しい会話で始め直せるように型で区別する（Issue #2225）
      if (errorMessage(error).includes(NO_ROLLOUT_MESSAGE)) {
        throw new SessionRecordMissingError(errorMessage(error), { cause: error });
      }
      throw error;
    }
    return resumeId;
  }

  /**
   * MCPサーバを1本も接続させない `thread/start` のconfig（Issue #944）。
   *
   * サーバ名は `config/read`（実測35ms）から読み、`config.toml` に現れない組み込みの
   * サーバは `buildDisabledMcpServersOverlay` が足す。
   *
   * **一覧を読めなかったら例外にしてセッションを開かない（Issue #1112）。** オーバーレイは
   * マージなので、名前を挙げられなかったサーバはそのまま接続される。以前は組み込み分だけの
   * オーバーレイで続けていたため、`config/read` が落ちると利用者の `config.toml` のサーバ
   * （外部を操作できるツールを含む）が生きたまま相談セッションが始まっていた。
   */
  private async disabledMcpServersConfig(
    connection: AppServerConnectionPort,
    /** この作業フォルダーの`.codex/config.toml`のサーバも挙げる。 */
    cwd: string,
  ): Promise<Record<string, unknown>> {
    let result: DisabledMcpServersOverlayResult;
    try {
      await connection.ensureStarted();
      const response = await connection.request('config/read', { cwd });
      result = buildDisabledMcpServersOverlay(response.result);
    } catch (e) {
      result = { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
    if (!result.ok) {
      const message = `MCPサーバ一覧を読めなかったため、MCPを無効化するセッションを開始しませんでした: ${result.reason}`;
      this.log.error(message);
      const error = new Error(message);
      this.reportError(error);
      throw error;
    }
    return result.overlay;
  }

  /**
   * 履歴の会話の持ち主のプロファイルで、起動の準備をする。持ち主を確かめられないときは、
   * 既定のアカウントとして開かずに失敗を返す。
   */
  private async prepareOwnerProfile(threadId: string): Promise<ProfileLaunchResult> {
    let owner: string | undefined;
    try {
      owner = await this.profileHost?.ownerOf?.(threadId);
    } catch (e) {
      return { ok: false, message: errorMessage(e) };
    }
    return this.prepareProfile(owner);
  }

  /** 既存のスレッドを開く。 */
  async openThread(
    threadId: string,
    title: string,
    cwd: string | undefined,
    /**
     * 会話のアカウントのプロファイル（Issue #2427）。`null`は既定のアカウントと分かっている会話
     * （分岐した直後など、履歴がまだ書かれていないもの）。省略時は履歴の持ち主から決める。
     */
    profileId?: string | null,
    /**
     * 元の会話から引き継ぐ設定（Issue #2797）。省略はCodex全体の設定。既に開いているタブには
     * 値も承認の固定も適用しない。
     */
    inherited?: InheritedSettings,
  ): Promise<void> {
    if (this.conversations.owner(threadId)) {
      throw new Error('共通画面で購読中の会話です。購読を解除してから開いてください');
    }
    const existing = this.panels.get(threadId);
    if (existing !== undefined) {
      this.showPanel(existing, false);
      return;
    }

    // 別アカウントのスレッドはresume・forkできないので、持ち主のアカウントの接続で開く
    let launch: ProfileLaunchResult | undefined;
    if (profileId === null) {
      launch = undefined;
    } else if (profileId !== undefined) {
      launch = await this.prepareProfile(profileId);
    } else if (this.profileHost?.ownerOf !== undefined) {
      launch = await this.prepareOwnerProfile(threadId);
    }
    if (launch !== undefined && !launch.ok) {
      this.reportProfileFailure(launch.message);
      return;
    }
    // 待っている間に同じ会話が開かれたかもしれない
    const opened = this.panels.get(threadId);
    if (opened !== undefined) {
      launch?.profile?.release();
      this.showPanel(opened, false);
      return;
    }
    const entry = this.buildEntry(
      cwd,
      `Codex: ${title}`,
      false,
      inherited?.config,
      undefined,
      this.initialModelSettings(inherited?.config, threadId),
      undefined,
      launch?.profile,
    );
    // 最初の描画から欄を変えられないように、表示の前に立てる
    entry.approvalFixed = inherited?.approvalFixed === true;
    this.showPanel(entry, false);
    this.panels.set(threadId, entry);
    try {
      await this.resumeHistoryThread(entry, threadId, cwd);
    } catch (e) {
      this.releaseSessionMessaging(entry);
      const message = resumeFailureMessage(e);
      entry.session.resumeFailed(message);
      this.reportError(e, message);
    }
  }

  /**
   * オーケストレータモードのタブを表示専用で預かる（Issue #1775）。スレッドは購読せず
   * （`thread/read`）、会話を表示するだけにする。続きは`openTaskSession`がこのタブを
   * 引き取って開く。
   */
  private async holdTaskPanel(panel: vscode.WebviewPanel, threadId: string): Promise<void> {
    const entry = this.buildEntry(
      currentWorkspaceFolder()?.uri.fsPath,
      panel.title,
      true,
      undefined,
      panel.title,
    );
    this.holdRestoredTaskPanel(entry, threadId, panel);
    try {
      await entry.session.showReadOnly(threadId);
    } catch (e) {
      if (!entry.disposed) {
        entry.session.noteLocalEvent(
          'held-task-panel',
          `会話を読み込めませんでした: ${resumeFailureMessage(e)}`,
        );
      }
      return;
    }
    if (!entry.disposed) {
      entry.session.noteLocalEvent('held-task-panel', HELD_TASK_PANEL_NOTICE);
    }
  }

  /**
   * リロード後にVSCodeが復元したパネルを引き取る。
   * webview側が `setState` で保持していた threadId を使い、会話を読み直す。
   */
  async restorePanel(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
    const threadId = readPersistedThreadId(state);
    if (threadId === undefined) {
      // どのスレッドか判らないパネルは残しても操作できない
      panel.dispose();
      return;
    }
    if (this.panels.has(threadId)) {
      panel.dispose();
      return;
    }
    if (this.isTaskManagedThread(threadId)) {
      if (this.holdsRestoredTaskPanel(threadId)) {
        await this.holdTaskPanel(panel, threadId);
        return;
      }
      // タスク管理下のスレッド。汎用復元はここで手を引く（design.md §16.10の7）
      panel.dispose();
      return;
    }

    // 持ち主のプロファイルがあれば、その接続で復元する。解決できなければ既定のアカウントへは
    // 切り替えず、パネルを閉じる
    const launch =
      this.profileHost?.ownerOf === undefined
        ? undefined
        : await this.prepareOwnerProfile(threadId);
    if (launch !== undefined && !launch.ok) {
      this.reportProfileFailure(launch.message);
      panel.dispose();
      return;
    }
    // 復元されたパネルはcwdを保持していないため、会話の記録から取り戻す（Issue #2869）
    const cwd = await this.recordedCwd(threadId);
    if (this.panels.has(threadId)) {
      launch?.profile?.release();
      panel.dispose();
      return;
    }
    const entry = this.buildEntry(
      cwd,
      'Codex',
      false,
      undefined,
      undefined,
      this.initialModelSettings(undefined, threadId),
      undefined,
      launch?.profile,
    );
    this.attachPanel(entry, panel);
    this.panels.set(threadId, entry);
    entry.session.deferResume(threadId);
    entry.limitAutoResume.restore(state);
  }

  /**
   * 会話の記録にある作業ディレクトリ（Issue #2869）。読めなければ`undefined`を返す。ウィンドウの
   * フォルダで補うと、会話が別のフォルダで続いてしまう。`undefined`なら`thread/resume`へcwdを
   * 渡さず、Codexが持つ元のcwdで再開する。
   */
  private async recordedCwd(threadId: string): Promise<string | undefined> {
    try {
      return (await this.store?.getSessions([threadId]))?.[0]?.cwd;
    } catch (error) {
      this.log.warn(`会話の作業ディレクトリを読めませんでした: ${errorMessage(error)}`);
      return undefined;
    }
  }

  /** 元の会話と同じアカウントの接続を引き継ぐ（分岐・脇道の質問など）。既定なら`undefined`。 */
  private profileOf(entry: ChatPanel): ProfileConnection | undefined {
    return entry.profileId === undefined
      ? undefined
      : { id: entry.profileId, connection: entry.connection, release: () => undefined };
  }

  /** 準備に失敗したときの通知。解決できなくても既定のアカウントでは開かない。 */
  private reportProfileFailure(message: string): void {
    this.log.warn(`プロファイルの会話を開けません: ${message}`);
    void vscode.window.showErrorMessage(`Codex: ${message}`);
  }

  /** セッションとループだけを組み立てる。パネルはまだ作らない。 */
  private buildEntry(
    cwd: string | undefined,
    title: string,
    taskManaged: boolean,
    taskConfig: CodexConfig | undefined,
    pinnedName?: string,
    modelSettings: SessionModelSettings = this.initialModelSettings(taskConfig),
    persistModelSettings = true,
    profile?: ProfileConnection,
  ): ChatPanel {
    // ここから呼び出し元がエントリを登録するまで`await`が無いので、予約は先に外してよい。
    // 組み立てが例外で終わっても予約が残らない
    profile?.release();
    const connection = profile?.connection ?? this.connection;
    // sessionのコールバックはentryを参照するが、実際に呼ばれるのはentry代入後
    // （closureが束縛するのは変数、呼び出し時点の値を読む。既存コードと同じ流儀）。
    const session = new ChatSession(
      connection,
      this.log,
      (state) => this.onSessionChange(entry, state),
      // 自動引き継ぎの初期値（Issue #1091）。ChatSessionはvscodeに依存しないため、
      // 設定の読み出しはここ（view層）で行う（`LoopController`のしきい値と同じ）
      readAutoHandoffEnabled(),
      // 自動引き継ぎの自動承認の初期値（Issue #1350）。仕組みは上と同じ二段構え
      readAutoHandoffAutoApprove(),
      // 自動返信モードの初期値（Issue #1353）。同じ理由で値だけを渡す
      readAutoReplyConfig().enabled,
      this.createOutputOffload(),
    );
    // 期間別の集計（Issue #2432）に残すアカウントの参照。既定のアカウントは未設定
    session.usageAccount = profile?.id;
    // 読取専用の追加ルートへのファイル変更は、承認カードを出さずに拒否する（Issue #2420）
    session.fileChangeDenier = readOnlyFileChangeDenier(
      () => entry.roots,
      () => entry.cwd,
    );
    session.sendGuard = () => this.takeoverRefusal(entry);
    // 会話の途中でモデルを変えたとき、「実測」を記録ファイルのそのターンの値で読み直す（Issue #2665）
    session.observedModelReader = async (turnId) => {
      const threadId = session.threadId;
      const filePath =
        threadId === undefined ? undefined : await this.store?.resolveRolloutPath(threadId);
      return filePath === undefined ? undefined : readRolloutModel(filePath, turnId);
    };
    const loop = new LoopController(
      (text) => this.sendFromLoop(entry, text),
      (status) => this.onLoopStatus(entry, status),
      // 停滞判定のしきい値（design.md §16.27、Issue #336）。LoopControllerはvscodeに
      // 依存しないため、設定の読み出しはここ（view層）で行う
      readWorkflowsConfig().stallRepeatCount,
    );
    const entry: ChatPanel = {
      panel: undefined,
      lastKnownViewColumn: undefined,
      session,
      profileId: profile?.id,
      authNoticed: false,
      connection,
      loop,
      cwd,
      attachments: new AttachmentBox(),
      disposed: false,
      title,
      pinnedName,
      taskManaged,
      inputLock: false,
      autoHandoffDisabled: false,
      handoffDelegate: undefined,
      handoffPrecheck: undefined,
      reflexOverride: undefined,
      lockedActionListeners: [],
      taskConfig,
      modelSettings,
      persistModelSettings,
      secondOpinionKey: randomUUID(),
      lastTurnCompletionSeq: 0,
      wasLoopRunning: false,
      approvalHandler: undefined,
      mcpElicitationHandler: undefined,
      promptTransform: undefined,
      stateListeners: [],
      finishedListeners: [],
      approvalResolvedListeners: [],
      mcpStartupListeners: [],
      notifiedApprovalRequestIds: new Set(),
      limitAutoResume: new LimitAutoResume({
        enabled: () =>
          !entry.disposed &&
          entry.panel !== undefined &&
          this.takeoverRefusal(entry) === undefined &&
          readChatLimitAutoResumeEnabled(),
        state: () => entry.session.getState(),
        post: () => this.postState(entry),
        prepare: async () => {
          const threadId = entry.session.threadId;
          if (threadId !== undefined && entry.session.getState().restore !== undefined) {
            try {
              await this.resumeHistoryThread(entry, threadId, entry.cwd);
            } catch (error) {
              this.releaseSessionMessaging(entry);
              entry.session.resumeFailed(resumeFailureMessage(error));
              throw error;
            }
          }
        },
        send: () => {
          entry.session.noteLocalEvent(
            `limitAutoResume:${Date.now()}`,
            '使用量上限の解除後に自動続行しています',
          );
          return entry.session.send(LIMIT_AUTO_RESUME_INSTRUCTION, this.configFor(entry));
        },
        reportError: (error) => this.reportError(error),
        store: taskManaged ? undefined : this.limitResumeStore,
        storeKey: () => {
          const threadId = entry.session.getState().threadId;
          return threadId === undefined ? undefined : `codex.limitAutoResume.${threadId}`;
        },
      }),
      autoHandoffStarted: false,
      autoHandoffFailedTurnSeq: undefined,
      autoHandoffOfferedTurnSeq: undefined,
      autoHandoffAwaitingTurnSeq: undefined,
      openQuestionId: undefined,
      lastCompactionCount: undefined,
      lastSafeBoundaryKey: undefined,
      trace: new HandoffTrace(this.log),
      safeBoundaryProbing: false,
      autoReplyAgent: undefined,
      autoReplyTurnToken: undefined,
      autoReplyTurnCount: 0,
      autoReplyHistory: [],
      autoReplyReflexAbort: new AbortController(),
    };
    // 会話を開いた直後に、そのアカウントの使用率を1回読む
    if (profile !== undefined) this.refreshProfileUsage(profile.id);
    return entry;
  }

  /** `BaseChatViewManager.showPanel`（基底クラス）が新規作成時に呼ぶ、Codex用のパネル生成。 */
  protected override createWebviewPanel(
    entry: ChatPanel,
    preserveFocus: boolean,
    targetViewColumn: vscode.ViewColumn | undefined,
  ): vscode.WebviewPanel {
    return vscode.window.createWebviewPanel(
      VIEW_TYPE,
      entry.title,
      { viewColumn: targetViewColumn ?? vscode.ViewColumn.Active, preserveFocus },
      buildChatPanelOptions(!this.releasesHiddenWebview(entry)),
    );
  }

  protected override warnBackgroundTabRestoreFailed(message: string): void {
    this.log.warn(message);
  }

  /** `BaseChatViewManager.attachPanel`（基底クラス）が呼ぶ、Codex用のwebview HTML組み立て。 */
  protected override renderPanelHtml(entry: ChatPanel, panel: vscode.WebviewPanel): string {
    // 入力欄アイコン列の表に出すボタン（設定 agent.chat.composerButtons、issue #296）。
    // 検証・既定への丸めは readChatComposerButtonsConfig 側（normalizeComposerButtons）
    // が行うため、ここは警告が有ればログへ出すだけ
    const composerButtonsConfig = readChatComposerButtonsConfig();
    if (composerButtonsConfig.warning !== undefined) {
      this.log.warn(composerButtonsConfig.warning);
    }
    return renderShell(panel.webview, {
      inputLock: entry.inputLock,
      restoreHiddenView: this.releasesHiddenWebview(entry),
      agentLabel: 'Codex',
      provider: 'codex',
      approvalModes: APPROVAL_MODES,
      approvalCycle: APPROVAL_LEVEL_CYCLE,
      sandboxModes: SANDBOX_MODES,
      showSettings: true,
      composerButtons: composerButtonsConfig.buttons,
      turnSummaryEnabled: readChatTurnSummaryConfig().enabled,
      prosConsEnabled: readChatProsConsConfig().enabled,
      endSummaryEnabled: readChatEndSummaryConfig().enabled,
      loopEngineeringEnabled: readChatLoopEngineeringConfig().enabled,
      loopAdvisorEnabled: readLoopAdvisorConfig().enabled,
      limitAutoResumeEnabled: readChatLimitAutoResumeEnabled(),
      reflexEnabled: this.reflexEnabledFor(entry),
      skillConfirmBeforeSend: readSkillSelectConfig().confirmBeforeSend,
      taskProfileEnabled: readTaskProfileEnabled(),
      // review/startはapp-serverの標準機能なので、コマンド一覧を待たずに常に出す
      review: { mode: 'quickPick' },
      // 会話の1行要約（issue #228、design.md §14.41）。拡張機能の独自機能として、
      // 要約を依頼する指示文を通常のターンとして送る（`ChatSession.recap()`）
      showRecap: true,
      // 他エージェントからの設定インポートの入口（issue #227、design.md §14.42）。
      // 機能の実体はコントロールパネルの一覧UI（issue #36）にあるため、押したときは
      // 会話へは何も送らず、パネルを表示してインポートのセクションを開くだけにする
      // （`handleMessage`の`claudeImport`分岐、`revealImportSection`参照）。
      showImport: {
        ariaLabel: 'インポート設定を開く',
        title: '設定パネルの「他エージェントからの設定インポート」を開きます',
      },
      // 応答本文のMarkdown描画（issue #290、設定 agent.chat.renderMarkdown）
      renderMarkdown: readChatRenderMarkdownConfig(),
      // 送信キー（issue #288、設定 agent.chat.sendOn）。Claude Code画面
      // （claudeChatView.ts）にも同じ配線がある
      sendOn: readChatSendOnConfig(),
      // 表示密度（issue #718、設定 agent.chat.density）。body のクラスにだけ効く
      density: readChatDensityConfig(),
      // 外装（issue #1249、設定 agent.chat.skin）。density と同じく body のクラスにだけ効く
      skin: readChatSkinConfig(),
    });
  }

  /** `BaseChatViewManager.attachPanel`（基底クラス）が配線する、webviewからのメッセージの実処理。 */
  protected override dispatchMessage(entry: ChatPanel, message: unknown): void {
    void this.handleMessage(entry, message);
  }

  /**
   * `TaskSessionHost` が返す口の実体。
   *
   * `mcpRequested` は `openTaskSession` の `input.mcp !== undefined` をそのまま渡す。
   * `false` なら `checkMessagingToolVisible` は確認そのものを行わず常に `true` を返す
   * （`TaskSession.checkMessagingToolVisible` のJSDoc参照）。
   */
  private buildTaskSession(entry: ChatPanel, threadId: string, mcpRequested = false): TaskSession {
    return {
      sessionId: threadId,
      runLoop: (plan: LoopPlan) => {
        // ループと自動返信（Issue #1353）は排他。ループを始めるときは自動返信を切る
        this.stopAutoReply(entry, 'loopStarted');
        entry.loop.start(this.withLoopDoneCheck(entry, plan), entry.session.getState().items);
      },
      send: (text: string) => {
        void this.sendOnce(entry, text);
      },
      setPromptTransform: (transform) => {
        entry.promptTransform = transform;
      },
      onFinished: (listener) => entry.finishedListeners.push(listener),
      onStateChanged: (listener) => entry.stateListeners.push(listener),
      setApprovalHandler: (handler) => {
        entry.approvalHandler = handler;
      },
      setMcpElicitationHandler: (handler) => {
        entry.mcpElicitationHandler = handler;
      },
      onApprovalResolved: (listener) => entry.approvalResolvedListeners.push(listener),
      interrupt: () => entry.session.interrupt(),
      reflexEnabled: () => this.reflexEnabledFor(entry),
      pauseLoop: () => entry.loop.pause(),
      resumeLoop: () => entry.loop.resume(),
      checkMessagingToolVisible: () =>
        mcpRequested ? this.checkMcpStartupStatus(entry) : Promise.resolve(true),
      stopLoop: () => entry.loop.stop('taskStopped'),
      decideApproval: (requestId, decision) => this.resolveApproval(entry, requestId, decision),
      // 無人実行の自動圧縮（Issue #1273）。画面の圧縮ボタン（`handleMessage`の`compact`
      // 分岐）と違い、人への確認（`confirmCompact`）も`loop.noteUserAction()`も通さない。
      // 呼ぶかどうかは`contextLow.ts`が判断済みで、ここで止めるとループごと停止してしまう
      compact: () => entry.session.compact(),
      note: (id, text) => entry.session.noteLocalEvent(id, text),
      setCloseHint: (seq) => this.setCloseHint(entry, seq, () => this.postState(entry)),
      reveal: () => this.showPanel(entry, false),
      open: (options) => this.showPanel(entry, options.preserveFocus, options.viewColumn),
      onLockedAction: (listener) => entry.lockedActionListeners.push(listener),
      rearmAutoHandoff: () => this.rearmAutoHandoff(entry),
      // app-serverは全スレッドで1つ（Issue #1629）。使用量はこのスレッドの分だけを切り出せない
      processInfo: () => {
        const pid = entry.connection.pid;
        return pid === undefined ? undefined : { pid, shared: true };
      },
      // 一時停止（Issue #1629）。app-serverは止めず（他の工程が使っている）、スレッドの購読を
      // 外してタブを閉じるだけ。app-serverが読み込んだスレッドの分のメモリは空かない
      releaseForPause: async () => {
        try {
          await entry.session.unsubscribe();
        } finally {
          this.teardown(entry);
        }
        return { memoryFreed: false };
      },
      dispose: () => this.teardown(entry),
      isDisposed: () => entry.disposed,
    };
  }

  /**
   * MCPツールの可視性確認（design.md §16.21・`TaskSession.checkMessagingToolVisible`）。
   *
   * `mcpServer/startupStatus/updated`通知（`status: 'ready' | 'failed' | 'starting'`。
   * 実測、CLI 0.147.0）を待つ。`thread/start`の後にしか届かないため、この関数は
   * `openTaskSession`が解決した後に呼ぶ前提（呼び出し側 `buildTaskSession` 参照）。
   * 一定時間内に確定した状態が届かなければ「見えない」側へ倒す
   * （design.md「見えていなければ...通信なしで走らせる」。timeoutを待たせて起動を
   * 遅らせないよう、この確認自体はrunner.ts側で`await`せず投げっぱなしにする想定）。
   */
  private checkMcpStartupStatus(entry: ChatPanel): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (visible: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        const index = entry.mcpStartupListeners.indexOf(listener);
        if (index >= 0) {
          entry.mcpStartupListeners.splice(index, 1);
        }
        resolve(visible);
      };
      const listener = (name: string, status: string): void => {
        if (name !== MESSAGING_MCP_SERVER_NAME) {
          return;
        }
        if (status === 'ready') {
          finish(true);
        } else if (status === 'failed') {
          finish(false);
        }
        // 'starting' はまだ確定していないので待ち続ける
      };
      entry.mcpStartupListeners.push(listener);
      const timer = setTimeout(() => finish(false), MCP_STARTUP_CHECK_TIMEOUT_MS);
      // このタイマーだけでNode/拡張機能ホストのプロセス終了を止めない
      timer.unref?.();
    });
  }

  /**
   * `BaseChatViewManager.teardown`（基底クラス）の拡張フック。`pendingStarts`
   * （`thread/start`応答待ち登録。Claude Codeには対応する概念が無い）からも取り除く。
   */
  /**
   * Mission Controlから閉じる前に、実行中のターンを止める（Issue #2149の1）。app-serverは
   * 他の会話と共有しているため`teardown`ではターンが止まらず、閉じた後も裏でファイルを
   * 書き換え続ける。応答を待つのは上限まで（`turn/interrupt`は応答が返らないことがある）。
   */
  protected override async stopTurnBeforeClose(entry: ChatPanel): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), CLOSE_INTERRUPT_TIMEOUT_MS);
    });
    try {
      const result = await Promise.race([entry.session.interrupt().then(() => 'done'), timeout]);
      if (result === 'timeout') {
        this.log.warn('Mission Control: 閉じる前のターンの中断が応答しませんでした');
      }
    } catch (e: unknown) {
      this.log.warn(`Mission Control: 閉じる前にターンを中断できませんでした: ${String(e)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  protected override onTeardown(entry: ChatPanel): void {
    entry.advisor?.dispose();
    try {
      this.autoMcp.get(entry)?.close();
    } catch (error) {
      this.log.warn(`自動MCPを解放できませんでした: ${errorMessage(error)}`);
    }
    this.autoMcp.delete(entry);
    // タブを閉じたら、この会話に割り当てたメッセージング用MCPのURLを失効させる（Issue #1305）
    this.sessionMessagingRegistrations.get(entry)?.dispose();
    this.sessionMessagingRegistrations.delete(entry);
    // 確認中・開始待ちのWebGPTとの議論（Issue #2051）を破棄する
    this.webGptToolRequests.cancel(entry);
    // この会話から始めた議論（Issue #2622）の確認を閉じ、結論は文書で開かせる
    this.debate?.originClosed(entry);
    // この会話から始めた文書レビュー（Issue #2623）の「会話へ送る」を取りやめる
    this.docReview?.originClosed(entry);
    entry.limitAutoResume.cancel(this.disposing);
    this.pendingStarts.remove(entry);
    // 相談相手を残さない（Issue #929）。会話が消えた後もセッションが生き残ると、
    // 誰にも見えないままCodexのプロセスとロールアウトだけが増える
    endSecondOpinionConsult(entry.secondOpinionKey, this.advisorStore, 'parentDisposed');
    this.ledgerStore.delete(entry.secondOpinionKey);
    this.handoffDrafts.delete(entry.secondOpinionKey);
    // 自動返信（Issue #1353）の返信役も同じ理由で残さない（元のタブを閉じたとき）
    entry.autoReplyAgent?.close('tabClosed');
    entry.autoReplyAgent = undefined;
    entry.autoReplyReflexAbort.abort();
  }

  protected startSessionPurpose(entry: ChatPanel): void {
    this.requestSessionPurpose(
      entry,
      'codex',
      (provider) =>
        provider === 'claude' ? readClaudeConfig().executablePath : readConfig().executablePath,
      this.log,
    );
  }

  private onSessionChange(entry: ChatPanel, state: ChatState): void {
    if (entry.disposed) {
      return;
    }
    entry.autoNameTarget?.leaveSession(entry.session.threadId);
    // 引き継いだ後に引き継ぎ元が自分で始めたターンは、引き継ぎ先と作業が重なるため止める
    // （Issue #1790）
    if (this.shouldStopTurnAfterHandoff(entry, state, state.turnId !== undefined)) {
      this.log.info('引き継ぎ済みのため、引き継ぎ元が自分で始めたターンを止めます');
      void entry.session.interrupt();
    }
    // ターンの結果が確定した瞬間に、待たせていた指示を1件送る。
    //
    // 境目は`busy`の立ち下がりではなく`turnCompletionSeq`の変化で見る（issue #939）。
    // Codexは`thread/status/changed`（idle）を`turn/completed`より先に送るため、
    // `busy`が落ちた時点の`turnResultText`は`turn/started`で空に戻したままで、
    // `reportTurnResult`は必ず空を見ていた。「暇になった→次を送る」ではなく
    // 「前のターンが確定した→次を送ってよい」が正しい順序でもある。
    const turnFinished = entry.lastTurnCompletionSeq !== state.turnCompletionSeq;
    entry.lastTurnCompletionSeq = state.turnCompletionSeq;
    if (turnFinished || !state.busy) entry.advisor?.endTurn();
    const reportTurn = this.trackHtmlReportTurn(entry, state, turnFinished);
    // 会話の区切りの追跡（Issue #2123）。次の指示を送る前に、終わったターンを確定させる
    this.trackConversation(entry, state);
    // 認証切れで失敗した直後は送らず待ち行列に残す。送っても同じ認証切れで失敗するだけで、
    // 再ログインの後に利用者の指示が失われたように見える（Issue #2427）
    if (turnFinished && state.queued.length > 0 && state.turnAuthFailed !== true) {
      entry.session
        .sendNextQueued(this.configFor(entry))
        .catch((e: unknown) => this.reportError(e));
    }
    if (turnFinished) {
      // 認証切れはその会話だけに案内する。成功したターンは認証が戻った印として案内を解く
      if (state.turnAuthFailed === true) this.noteAuthExpired(entry);
      else if (!state.turnFailed) entry.authNoticed = false;
      reportTurnResult(
        this.onActivity,
        entry.session.threadId,
        entry.cwd,
        state,
        entry.roots?.map((r) => r.path),
      );
      // ループを止めうる`loop.observe`より前に記録する（最後のターンも残すため。issue #1379）
      this.recordLoopCommands(entry, state);
      this.notifyTurnComplete(entry, state);
      this.saveLowResource(entry);
      this.maybeAutoName(entry, state);
      // 会話しているのと別のCLIを指定されることがあるため、実行ファイルは要約先に合わせて読む
      this.maybeEndSummary(
        entry,
        state,
        'codex',
        (provider) =>
          provider === 'claude' ? readClaudeConfig().executablePath : readConfig().executablePath,
        this.log,
        (id, display) => entry.session.noteEndSummary(id, display),
      );
      this.recordSessionPurposeMaterial(entry, state);
    }
    const title = deriveTitle(state, entry.pinnedName);
    if (title !== undefined && entry.title !== title) {
      entry.title = title;
    }
    // 名前が変わっていなくても、実行中／承認待ちの状態は変わりうるので毎回適用する
    // （issue #286、design.md §14.55）
    if (entry.panel !== undefined) {
      entry.panel.title = decoratePanelTitle(
        entry.title,
        // 引き継ぎ確認待ち（Issue #1280）は`ChatState`に現れないため別に渡す
        deriveSessionActivityState(state, entry.pendingHandoff?.active === true),
      );
    }
    this.notifyNewApprovals(entry, state);
    entry.autoModel?.observe(state);
    this.scheduleLimitAutoResume(entry, state, turnFinished);
    this.maybeAutoHandoff(entry, state);
    // 自動返信（Issue #1353）もターン完了契機。ループへ渡す前に判定する
    // （`loop/start`とautoReplyは排他のため、どちらが先でも実害は無い）
    this.maybeAutoReply(entry, state, turnFinished);
    this.observeHtmlReport(entry, turnFinished, this.isTaskManagedThread, reportTurn);
    this.observeOrdinaryCloseHint(
      entry,
      turnFinished,
      this.isTaskManagedThread,
      () => readConfig().executablePath,
      () => this.postState(entry),
      this.log,
    );
    // ターンの完了を見て次の指示を送るため、描画より先にループへ渡す
    entry.loop.observe(state);
    this.postState(entry);
    // 控えを取ってから回す。listenerの中で購読を解く経路があり（セカンドオピニオンの
    // 待機。Issue #949）、配列そのものを回していると、外した位置より後ろのlistenerが
    // その1回だけ呼ばれずに飛ぶ
    for (const listener of [...entry.stateListeners]) {
      listener(state);
    }
  }

  private cancelLimitAutoResume(entry: ChatPanel): void {
    entry.limitAutoResume.cancel();
  }

  /**
   * 人の操作で自動再開を打ち切る（Issue #1202）。中断もループ停止も「今は自動で送るな」
   * という指示なので、タイマーを消すだけでなく、次の明示的な操作まで予約を止める。
   */
  private suppressLimitAutoResume(entry: ChatPanel): void {
    this.cancelLimitAutoResume(entry);
    entry.limitAutoResume.suppressed = true;
  }

  /** 明示的な送信・再開操作で、手動中断による抑止を解く（Issue #1202）。 */
  private clearLimitAutoResumeSuppression(entry: ChatPanel): void {
    entry.limitAutoResume.suppressed = false;
  }

  /**
   * 共通設定 `agent.chat.limitAutoResume.enabled` の現在値を、開いている全会話へ適用する
   * （Issue #1209）。設定は会話ごとの値ではなく1つの共通値なので、どのタブで切り替えても
   * 全会話の予約とメニュー表示を揃える。判断には書いた値ではなく実効値を使う（ワークスペース
   * 側の上書きがあると、Globalへ書いた値は動かない）。
   */
  refreshLimitAutoResume(): void {
    const enabled = readChatLimitAutoResumeEnabled();
    for (const entry of this.allPanels()) {
      if (!enabled) {
        this.cancelLimitAutoResume(entry);
      } else {
        // 入れ直しは再開の指示。中断で止めていた分もここで解く（Issue #1202）
        this.clearLimitAutoResumeSuppression(entry);
        this.scheduleLimitAutoResume(entry, entry.session.getState());
      }
      this.postState(entry);
      void entry.panel?.webview.postMessage({ type: 'limitAutoResume', enabled });
    }
  }

  /**
   * Reflexモード（issue #1455）のトグルの表示を全会話で揃える。設定の書き込み時は
   * `extension.ts`の`onDidChangeConfiguration`からCodex画面・Claude Code画面の両方で呼ばれる。
   * 表示には書いた値ではなく実効値を使う（ワークスペース側の上書きがあると、Globalへ
   * 書いた値は動かない）。
   */
  refreshReflex(): void {
    for (const entry of this.allPanels()) {
      this.cancelOrdinaryCloseHintOnSettingsChange(entry);
      // タブ単位で上書きしたタブ（Issue #1505）はグローバル設定の変更で表示を変えない
      void entry.panel?.webview.postMessage({
        type: 'reflex',
        enabled: this.reflexEnabledFor(entry),
      });
    }
  }

  private limitAutoResumeStatus(entry: ChatPanel): Record<string, unknown> {
    return entry.limitAutoResume.status(readChatLimitAutoResumeEnabled());
  }

  private scheduleLimitAutoResume(entry: ChatPanel, state: ChatState, turnFinished = false): void {
    entry.limitAutoResume.observe(state, turnFinished);
  }

  /** ループの状態変化。停止（running: true→false）を検知して `onFinished` を1度だけ呼ぶ。 */
  private onLoopStatus(entry: ChatPanel, status: LoopStatus): void {
    const stopped = entry.wasLoopRunning && !status.running;
    if (!entry.wasLoopRunning && status.running) {
      this.beginLoopCommandRecording(entry);
    }
    entry.wasLoopRunning = status.running;
    this.postState(entry);
    if (stopped) {
      void this.postLoopEvidence(entry);
    }
    if (stopped && status.stopReason !== undefined) {
      const state = entry.session.getState();
      for (const listener of entry.finishedListeners) {
        listener(status.stopReason, state);
      }
    }
  }

  private async handleMessage(entry: ChatPanel, message: unknown): Promise<void> {
    const m =
      typeof message === 'object' && message !== null ? (message as Record<string, unknown>) : {};
    const type = m['type'];

    try {
      if (type === 'reloginProfile') {
        // 画面から来たIDは信用せず、この会話のプロファイルだけを対象にする
        if (entry.profileId !== undefined) {
          this.reportRelogin(await this.reloginProfile(entry.profileId));
        }
        return;
      }
      if (type === 'send' && typeof m['text'] === 'string') {
        const text = m['text'];
        // 画像だけ送るのも許す。本文が無くても添付があれば送る意味がある
        if (text.trim() === '' && entry.attachments.list.length === 0) {
          return;
        }
        this.noteUserSendAfterHandoff(entry);
        // 入力欄からの発言には`fromUser`が無い。`false`は利用者の発言でない送信（Issue #2862）
        this.webGptToolRequests.noteSend(entry, m['fromUser'] !== false);
        if (entry.session.getState().restore !== undefined) {
          return;
        }
        this.cancelLimitAutoResume(entry);
        // 人が自分で送り直したら、中断で止めていた自動再開も再び有効にする（Issue #1202）
        this.clearLimitAutoResumeSuppression(entry);
        // 手動の発言はループへの割り込み。指示が交互に飛ぶ状態を作らない
        this.noteUserAction(entry);
        // 擬似コマンドはCLIへ送らない。送っても文章として素通しされるだけ
        const pseudo = routePseudoCommand(CODEX_PSEUDO_COMMANDS, text);
        if (pseudo !== undefined) {
          await this.runPseudoCommand(entry, pseudo);
          return;
        }
        // 手動の発言にだけメリデメ説明・要約の指示を足す（issue #1474・#709）。擬似コマンドより
        // 後に置いてあるので、CLIへ送らない入力には付かない。ループの自動送信（`sendFromLoop`）も対象外
        const composed = this.composeRequest(
          entry,
          text,
          m['fromUser'] === undefined && m['fromButton'] !== true,
        );
        const sent = composed.sent;
        const skillSelect = this.skillSelectFor(entry);
        const select =
          skillSelect.enabled &&
          shouldSelectSkill(text, entry.attachments.list.length > 0, skillSelect.confirmBeforeSend)
            ? (signal: AbortSignal) => this.chooseCodexSkill(entry, text, skillSelect, signal)
            : undefined;
        let delivered = false;
        try {
          delivered = await this.runComposerSend(
            entry,
            text,
            skillSelect.enabled,
            select,
            async (attachments, skill) => {
              // 次の1件だけ待たずに送る（Issue #2400）。選択は会話の既定へ残さない
              const route = await (m['interrupt'] === true
                ? entry.session.sendInterrupting(sent, this.configFor(entry), attachments, skill)
                : entry.session.sendOrQueue(sent, this.configFor(entry), attachments, skill));
              if (route === 'queued') composed.noteQueued(sent, text);
              return route;
            },
            () => this.postState(entry),
          );
        } finally {
          if (!delivered) composed.restore();
        }
        if (delivered) this.reportActivity(entry, text);
        return;
      }
      if (type === 'resume') {
        const threadId = entry.session.threadId;
        if (threadId === undefined || entry.session.getState().restore?.state === 'loading') {
          return;
        }
        // 再ログインの確認が通っていないプロファイルの会話は、確認をやり直す。直接resumeすると
        // 重複アカウントの接続で読み込み直してしまう（Issue #2427）
        if (entry.profileId !== undefined && this.isAwaitingRelogin(entry)) {
          // 止めていた会話は確認の中で読み込み直される。復元しただけの会話は、通ってから下で読み込む
          const reloadedByRelogin = this.reloginBlocked.has(entry);
          const result = await this.reloginProfile(entry.profileId);
          this.reportRelogin(result);
          if (!result.ok || reloadedByRelogin || entry.disposed) return;
        }
        try {
          if (entry.taskManaged) {
            await entry.session.resume(threadId, entry.cwd);
          } else {
            await this.resumeHistoryThread(entry, threadId, entry.cwd);
          }
        } catch (e) {
          if (!entry.taskManaged) this.releaseSessionMessaging(entry);
          const message = resumeFailureMessage(e);
          entry.session.resumeFailed(message);
          this.reportError(e, message);
        }
        return;
      }
      if (type === 'requestFiles') {
        // タブが閉じている（タスク管理下でパネルが無い）間は送り先が無い。
        // `postState` と同じ流儀で、パネルが無ければ何もしない
        if (entry.panel !== undefined) {
          await postFileMentions(entry.panel, this.mentions, entry.cwd, m['query']);
        }
        return;
      }
      if (type === 'requestImage') {
        if (entry.panel !== undefined) {
          await postImageData(entry.panel, this.fs, entry.session.getState().items, m['path']);
        }
        return;
      }
      if (type === 'openUrl' && typeof m['url'] === 'string') {
        const openAsSource = m['openAsSource'] === true;
        if (await openChatFileLink(m['url'], entry.cwd, openAsSource)) {
          return;
        }
        if (!openAsSource && isOpenableSearchUrl(m['url'])) {
          void vscode.env.openExternal(vscode.Uri.parse(m['url']));
        }
        return;
      }
      if (type === 'insertCode' && typeof m['code'] === 'string') {
        // コードブロックの「エディタへ挿入」。Webviewからは直接エディタへ書けないため
        // ホスト側で行う（issue #290）。発言や中断とは独立した操作
        await insertCodeIntoEditor(m['code']);
        return;
      }
      if (type === 'openCodeFile' && typeof m['code'] === 'string') {
        // コードブロックの「新規ファイルで開く」（issue #290）
        await openCodeInNewFile(m['code'], typeof m['lang'] === 'string' ? m['lang'] : '');
        return;
      }
      if (type === 'openDiffFile') {
        // 差分の見出し行「エディタで開く」（issue #291）
        await handleOpenDiffFile(
          entry.session.getState().items,
          m['itemId'],
          m['diffIndex'],
          entry.cwd,
        );
        return;
      }
      if (type === 'openDiffEditor') {
        // 差分の見出し行「差分を開く」（issue #291）
        const opened = await handleOpenDiffEditor(
          this.fs,
          entry.session.getState().items,
          m['itemId'],
          m['diffIndex'],
          entry.cwd,
        );
        if (opened !== undefined && entry.session.threadId !== undefined) {
          await vscode.commands.executeCommand('agent.localReview.registerDiff', {
            provider: 'codex',
            threadId: entry.session.threadId,
            cwd: entry.cwd,
            ...opened,
          });
        }
        return;
      }
      if (type === 'revertDiff') {
        // 差分の見出し行「この変更を戻す」（issue #291）
        await handleRevertDiff(
          this.fs,
          entry.session.getState().items,
          m['itemId'],
          m['diffIndex'],
          entry.cwd,
        );
        return;
      }
      if (type === 'attach') {
        addAttachment(entry.attachments, m['name'], m['dataUrl']);
        this.postState(entry);
        return;
      }
      if (type === 'dropRejected') {
        noteDropRejected(m['kind']);
        return;
      }
      if (handleAttachmentSelection(entry.attachments, m)) {
        this.postState(entry);
        return;
      }
      if (type === 'removeAttachment' && typeof m['id'] === 'string') {
        entry.attachments.remove(m['id']);
        this.postState(entry);
        return;
      }
      if (type === 'interrupt') {
        entry.advisor?.interrupt();
        // 中断したターンの条件（上限による失敗）は状態に残る。タイマーを消すだけでは
        // 次の状態更新で予約が復活するため、明示的な操作まで止める（Issue #1202）
        this.suppressLimitAutoResume(entry);
        this.noteUserAction(entry);
        // skillの判定中・待機中の発言は送らずに入力欄へ戻す（issue #1451）
        entry.skillSelectGate?.abortAll();
        await entry.session.interrupt();
        return;
      }
      if (type === 'compact') {
        if (!(await confirmCompact())) {
          return;
        }
        // 圧縮は新しいターンを起こす。ループの指示と重ならないよう割り込み扱いにする
        this.noteUserAction(entry);
        await entry.session.compact();
        return;
      }
      if (type === 'recap') {
        // 要約は新しいターンを起こす（会話が空でなければ）。ループの指示と重ならない
        // よう割り込み扱いにする（`compact`と同じ）。会話を壊す・書き込みが起きるといった
        // 不可逆な操作ではないため、`compact`と違って確認ダイアログは挟まない
        // （`planMode`と同じ扱い。issue #228）
        this.noteUserAction(entry);
        await entry.session.recap(this.configFor(entry));
        return;
      }
      if (type === 'claudeImport') {
        // 会話への送信は起きない（`ChatShellOptions.showImport`のJSDoc参照）ため、
        // ループへの割り込み扱い（`noteUserAction`）はしない
        await this.revealImportSection();
        return;
      }
      if (type === 'planMode') {
        this.noteUserAction(entry);
        entry.session.setPlanMode(m['on'] === true);
        return;
      }
      if (type === 'autoHandoff') {
        entry.loop.noteUserAction();
        const on = m['on'] === true;
        // 一度自動で引き継いだ後に入れ直したら、また引き継げるようにする
        if (on) {
          this.rearmAutoHandoff(entry);
        }
        entry.session.setAutoHandoff(on);
        return;
      }
      if (type === 'autoHandoffAutoApprove') {
        entry.loop.noteUserAction();
        entry.session.setAutoHandoffAutoApprove(m['on'] === true);
        return;
      }
      if (type === 'autoReply') {
        // トグル自体の操作。`noteUserAction`（wrapper）経由だと自分でONにした直後に
        // 自分でOFFへ戻してしまうため、ループへの割り込みだけ生で行う
        entry.loop.noteUserAction();
        const on = m['on'] === true;
        if (on) {
          entry.session.setAutoReply(true);
        } else {
          this.stopAutoReply(entry, 'userAction');
        }
        return;
      }
      if (type === 'handoffCostPreset') {
        // 設定を選ぶだけで会話へは何も送らない。ループへの割り込み扱いにはしない
        await pickHandoffCostPreset('codex');
        return;
      }
      if (type === 'localReview') {
        const threadId = entry.session.threadId;
        if (threadId !== undefined) {
          await vscode.commands.executeCommand('agent.localReview.start', {
            provider: 'codex',
            threadId,
            cwd: entry.cwd,
          });
        }
        return;
      }
      if (type === 'review') {
        this.noteUserAction(entry);
        await this.runReview(entry);
        return;
      }
      if (type === 'openItemOutput') {
        // ディスクへ退避したツール出力の全文を開く（issue #1325）。会話には触れないため
        // ループへの割り込み扱いにもしない
        const itemId = m['itemId'];
        if (typeof itemId === 'string') {
          await runOpenItemOutput(() => entry.session.loadOffloadedOutput(itemId));
        }
        return;
      }
      if (type === 'exportTranscript') {
        // 発言や中断とは独立した操作。ループへの割り込み扱いにはしない
        await runExportTranscript(entry.session.getState().items, 'Codex');
        return;
      }
      if (type === 'workflowMenu') {
        // この会話とは関係のない全体の操作（issue #250）。ループへの割り込み扱いにはせず、
        // 応答中でも押せる。QuickPickの組み立ては`extension.ts`側に一本化してある。
        // 生成（分解・ロードマップ）をこの画面と同じエージェントで走らせるため、
        // プロバイダを添えて渡す（issue #266。省略するとその場で選ばされる）
        await vscode.commands.executeCommand('agent.workflows.menu', 'codex');
        return;
      }
      if (type === 'teamWorkflow') {
        await vscode.commands.executeCommand('agent.workflows.team', 'codex');
        return;
      }
      if (type === 'workflowView') {
        await vscode.commands.executeCommand('agent.workflows.view');
        return;
      }
      if (type === 'missionControl') {
        await vscode.commands.executeCommand('agent.missionControl.open');
        return;
      }
      if (type === 'forgeHub') {
        await vscode.commands.executeCommand('agent.forgeHub', 'codex');
        return;
      }
      if (type === 'orchestratorMode') {
        await vscode.commands.executeCommand('agent.taskRun.start', 'codex');
        return;
      }
      if (type === 'openProgress') {
        await vscode.commands.executeCommand('agent.openProgress');
        return;
      }
      if (type === 'handoffToNewSession') {
        await this.requestHandoff(entry, { kind: 'manual' });
        return;
      }
      const transfer = typeof type === 'string' ? LOCAL_BLOCKED_MESSAGES.get(type) : undefined;
      if (transfer !== undefined && this.rejectLocalTransfer(entry, transfer)) {
        return;
      }
      if (type === 'secondOpinion') {
        await this.startSecondOpinionFor(entry);
        return;
      }
      if (type === 'reconsider') {
        await this.startReconsiderationFor(entry);
        return;
      }
      if (type === 'docReview') {
        void this.startDocReviewFromButton(entry);
        return;
      }
      if (type === 'debate') {
        void this.startDebateFromButton(entry, typeof m['text'] === 'string' ? m['text'] : '');
        return;
      }
      if (type === 'webGptDiscussion') {
        void this.discussWithWebGptIn(entry);
        return;
      }
      if (type === 'askChatGptDiscuss') {
        // 質問ファイル作成の下のボタン（Issue #2057）。クリックまでは何も送らない
        void prepareAskQuestionDiscussion(entry.session.getState().items, m['itemId'], [
          ...new Set([...(entry.cwd === undefined ? [] : [entry.cwd]), ...workspaceFolderPaths()]),
        ]).then((options) => {
          if (options !== undefined) void this.discussWithWebGptIn(entry, undefined, options);
        });
        return;
      }
      if (type === 'secondOpinionContinue') {
        // 追加の相談（Issue #929）。メインセッションへは1ターンも送らない
        await continueSecondOpinion(
          this.secondOpinionPortFor(entry),
          this.secondOpinionRegistry,
          this.advisorStore,
          this.log,
        );
        return;
      }
      if (type === 'secondOpinionUpdateMaterial') {
        // 相談の途中で材料を最新へ更新する（Issue #975）。押したときだけ更新する
        void updateSecondOpinionMaterial(
          this.secondOpinionPortFor(entry),
          this.secondOpinionRegistry,
          this.advisorStore,
          this.log,
        );
        return;
      }
      if (type === 'secondOpinionDraft') {
        // メインAIへの指示の下書き（Issue #929）。作るだけで、送信はしない
        void draftSecondOpinionHandoff(
          this.secondOpinionPortFor(entry),
          this.secondOpinionRegistry,
          this.advisorStore,
          this.log,
        );
        return;
      }
      if (type === 'secondOpinionApprove') {
        // 人が読み、直し、承認したときにだけ送る（Issue #929 Human Gate）
        void approveSecondOpinionHandoff(
          this.secondOpinionPortFor(entry),
          this.advisorStore,
          this.handoffDrafts.get(entry.secondOpinionKey),
          this.log,
        );
        return;
      }
      if (type === 'secondOpinionEnd') {
        endSecondOpinionConsult(entry.secondOpinionKey, this.advisorStore, 'userEnded');
        return;
      }
      if (type === 'secondOpinionStop' && typeof m['itemId'] === 'string') {
        // 会話の項目から止める（Issue #940）。タブを開かない設定でもここから止まる
        stopSecondOpinion(
          entry.secondOpinionKey,
          this.secondOpinionRegistry,
          m['itemId'],
          this.log,
        );
        return;
      }
      if (type === 'cancelQueued' && typeof m['index'] === 'number') {
        entry.session.cancelQueued(m['index']);
        return;
      }
      if (type === 'sendQueued' && typeof m['index'] === 'number') {
        // 待たせていた指示を人が通すのも明示的な送信（Issue #1202）
        this.clearLimitAutoResumeSuppression(entry);
        this.noteUserAction(entry);
        await entry.session.sendQueued(m['index'], this.configFor(entry));
        return;
      }
      if (type === 'popLastQueuedForInput') {
        // 常に拡張側の最新stateから取り出す（UI側の古いスナップショット由来のズレを防ぐ）
        const popped = entry.session.popLastQueuedForInput();
        if (popped !== undefined) {
          this.restorePoppedRequest(entry, popped);
        }
        return;
      }
      if (type === 'flushQueue') {
        // 待たせていた指示を先に通すため、ループは割り込みとして止める
        this.clearLimitAutoResumeSuppression(entry);
        this.noteUserAction(entry);
        await entry.session.flushQueue(this.configFor(entry));
        return;
      }
      if (type === 'loop/start') {
        // ループエンジニアリングの方針（issue #891）は設定から読んで渡す。webviewから
        // 届いた`plan`には含めない——送信文の組み立てに使う指示文をwebview側の値で
        // 差し替えられるようにしないため
        // Advisor（issue #957）。設定で無効なら`undefined`が返り、計画にも載らない
        const advisor = createLoopAdvisorConfig(
          'codex',
          this.conversationInferenceOf(entry),
          this.log,
          (advice, iteration, runId) =>
            entry.session.noteSecondOpinion(
              // 実行ごとに別のidにする（issue #1009）。ターン番号だけだと、同じ会話で
              // 2回目のループを回したときに1回目の記録を上書きしてしまう
              `loopAdvisor:${runId}:${iteration}`,
              advisorDisplay(advice, iteration),
            ),
        );
        // 完了宣言の検証（issue #1447）。設定で無効なら`undefined`が返り、計画にも載らない
        const doneCheck = this.buildLoopDoneCheck(entry);
        const plan = normalizeLoopPlan(
          m['plan'],
          readChatLoopEngineeringConfig(),
          createGoalLoopOptions('codex', this.conversationInferenceOf(entry), this.log),
          advisor,
          doneCheck,
        );
        if (plan === undefined) {
          void vscode.window.showErrorMessage('ループの継続指示と最大回数を入力してください');
          return;
        }
        // 有効なのにゴールが無いループでは動かない。黙って何も起きないと、効いている
        // つもりで回せてしまう（issue #1009）
        if (advisor !== undefined && plan.goal === undefined) {
          entry.session.noteSecondOpinion(
            `loopAdvisor:skipped:${randomUUID()}`,
            advisorSkippedDisplay(),
          );
        }
        this.log.info(`ループ開始: 最大${plan.maxIterations}回`);
        // 人が回し直したら、中断で止めていた自動再開も再び有効にする（Issue #1202）
        this.clearLimitAutoResumeSuppression(entry);
        // ループと自動返信（Issue #1353）は排他。ループを始めるときは自動返信を切る
        this.stopAutoReply(entry, 'loopStarted');
        entry.loop.start(plan, entry.session.getState().items);
        return;
      }
      if (type === 'loop/planGoal') {
        await this.planGoalDraftFor(entry, m['id'], m['text']);
        return;
      }
      if (type === 'loop/stop') {
        // 人が止めた自動送信を、上限の条件が残っているだけで再開しない（Issue #1202）
        this.suppressLimitAutoResume(entry);
        entry.loop.stop('manual');
        return;
      }
      if (type === 'refreshLoopEvidence') {
        await this.postLoopEvidence(entry);
        return;
      }
      if (type === 'approve' && isApprovalDecision(m['decision'])) {
        const requestId = m['requestId'];
        if (typeof requestId === 'number' || typeof requestId === 'string') {
          this.resolveApproval(entry, requestId, m['decision']);
        }
        return;
      }
      if (type === 'prompt') {
        const requestId = m['requestId'];
        const submission = readSubmission(m['submission']);
        if ((typeof requestId === 'number' || typeof requestId === 'string') && submission) {
          if (entry.session.findAsyncPrompt(requestId) !== undefined) {
            try {
              await entry.session.answerAsyncPrompt(requestId, submission, this.configFor(entry));
            } catch (e) {
              this.reportError(e);
            }
          } else {
            entry.session.answerPrompt(requestId, submission);
          }
        }
        return;
      }
      if (type === 'fork' && typeof m['turnId'] === 'string') {
        // 押した時点でwebview側がボタンを無効化している。失敗したことを返さないと、
        // タブを開き直すまで同じ発言から再試行できない（Issue #1156）
        const turnId = m['turnId'];
        let forkedThreadId: string | undefined;
        try {
          forkedThreadId = await this.forkFrom(entry, turnId);
        } catch (e: unknown) {
          const reason = e instanceof Error ? e.message : String(e);
          this.log.error(`分岐に失敗しました: ${reason}`);
          void vscode.window.showErrorMessage(`分岐に失敗しました: ${reason}`);
        }
        if (forkedThreadId === undefined) {
          void entry.panel?.webview.postMessage({ type: 'forkFailed', turnId });
        }
        return;
      }
      if (type === 'editResend' && typeof m['text'] === 'string') {
        // 送った指示の書き直し（issue #1073）。分岐と同じく新しいタブを開くだけで、
        // この会話（entry）そのものには何も送らない
        this.noteUserAction(entry);
        const sent = await this.editAndResend(
          entry,
          typeof m['turnId'] === 'string' ? m['turnId'] : undefined,
          m['text'],
          m['restoreFiles'] === true,
          typeof m['messageId'] === 'string' ? m['messageId'] : undefined,
        );
        // 送れたときだけ編集欄を閉じさせる。止めた・失敗したときは本文入りのまま残す（Issue #2210）
        void entry.panel?.webview.postMessage({ type: 'editResendResult', ok: sent });
        return;
      }
      if (type === 'approvalLevel') {
        // 承認レベル（3段階）。Codexでは承認方法・サンドボックス・承認要求の回し先の
        // 3項目へ展開される（`SettingsProvider.updateApprovalLevel`）
        const level = m['level'];
        // 取り消した・保存に失敗した場合も、表示を現在値へ戻すため再送する（Issue #2848）
        try {
          if (isApprovalLevel(level)) {
            await this.changeApprovalLevel(entry, level);
          }
        } finally {
          this.refreshSettings();
        }
        return;
      }
      if (type === 'config') {
        const key = m['key'];
        const value = m['value'];
        if (isEditableKey(key) && typeof value === 'string') {
          if (key === 'model' || key === 'reasoningEffort') {
            if (this.isModelFixed(entry)) {
              void vscode.window.showInformationMessage(LOCAL_MODEL_FIXED_MESSAGE);
              this.postState(entry);
              return;
            }
            let { model, effort } = entry.modelSettings;
            if (key === 'model') {
              model = value;
              const allowed = effortsFor(this.snapshotForEntry(entry).models, value);
              if (effort !== '' && !allowed.includes(effort)) {
                effort = '';
              }
            } else {
              effort = value;
            }
            await this.updateModelSettings(entry, { model, effort }, 'hand');
            return;
          }
          // 取り消した・保存に失敗した場合も、表示を現在値へ戻すため再送する（Issue #2848）
          try {
            if (key === 'approvalMode' || key === 'sandbox') {
              await this.changeApprovalDetail(entry, key, value);
            } else {
              await this.settings.update(key, value);
            }
          } finally {
            this.refreshSettings();
          }
          return;
        }
        this.refreshSettings();
        return;
      }
      if (type === 'toggleLoopEngineering') {
        const enabled = !readChatLoopEngineeringConfig().enabled;
        await setChatLoopEngineeringEnabled(enabled);
        void entry.panel?.webview.postMessage({ type: 'loopEngineering', enabled });
        return;
      }
      if (type === 'toggleLimitAutoResume') {
        await setChatLimitAutoResumeEnabled(!readChatLimitAutoResumeEnabled());
        // 共通設定なので、操作したタブだけでなく全会話へ反映する（Issue #1209）。ここで
        // 届くのはCodex画面の会話だけで、Claude Code画面へは`extension.ts`の
        // `onDidChangeConfiguration`（設定の書き込みで発火する）経由で届く
        this.refreshLimitAutoResume();
        return;
      }
      if (type === 'toggleReflex') {
        // 工程セッションのタブはタブ単位の上書きだけを反転する（Issue #1714）
        if (this.toggleReflexOverride(entry)) {
          return;
        }
        await setReflexEnabled(!readReflexEnabled());
        // 共通設定なので、全会話の表示は`extension.ts`の`onDidChangeConfiguration`で揃える。
        // 書き込みで実効値が変わらなかった場合（ワークスペース側の上書き）は設定変更が発火しないので、ここでも揃える
        this.refreshReflex();
        return;
      }
      if (type === 'toggleLoopAdvisor') {
        await setLoopAdvisorEnabled(!readLoopAdvisorConfig().enabled);
        // 書いたのはGlobalだが、workspace側に上書きがあると実効値は動かない。要求値ではなく
        // 読み直した値を返し、表示と実際の動作を食い違わせない（issue #994）
        void entry.panel?.webview.postMessage({
          type: 'loopAdvisor',
          enabled: readLoopAdvisorConfig().enabled,
        });
        return;
      }
      if (type === 'openLineage') {
        this.openLineage(entry, m['focus']);
        return;
      }
      if (type === 'toggleFavorite') {
        this.toggleFavorite(entry);
        return;
      }
      if (type === 'toggleTurnSummary') {
        const enabled = !readChatTurnSummaryConfig().enabled;
        await setChatTurnSummaryEnabled(enabled);
        void entry.panel?.webview.postMessage({ type: 'turnSummary', enabled });
        return;
      }
      if (type === 'toggleProsCons') {
        const enabled = !readChatProsConsConfig().enabled;
        await setChatProsConsEnabled(enabled);
        void entry.panel?.webview.postMessage({ type: 'prosCons', enabled });
        return;
      }
      if (type === 'toggleEndSummary') {
        const enabled = !readChatEndSummaryConfig().enabled;
        await setChatEndSummaryEnabled(enabled);
        void entry.panel?.webview.postMessage({ type: 'endSummary', enabled });
        if (!enabled) {
          entry.endSummary?.cancel('要約エージェントを無効にしたため');
        }
        return;
      }
      if (type === 'stateFull') {
        // webview側が会話の取りこぼしに気付いたときの作り直し要求（issue #262）。
        // 間引きに巻き込むと戻りが遅れるため、その場で送る
        entry.sentItems = undefined;
        this.flushState(entry);
        return;
      }
      if (type === 'ready') {
        // webviewを作り直した直後は会話が空。差し分ではなく全量から送り直す（issue #262）
        entry.sentItems = undefined;
        if (this.releasesHiddenWebview(entry)) this.flushState(entry);
        else this.refreshSettings();
        void entry.panel?.webview.postMessage({
          type: 'loopAutoGoal',
          enabled: readGoalDraftConfig().enabled,
        });
        // お気に入り（Issue #1366）も作り直したwebviewへ送り直す（前回値と同じでも送る）
        this.resendFavorite(entry);
        this.resendLineageOrigin(entry);
        await this.postCommands(entry);
      }
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * 一文からゴールの下書きを組み立てる準備ターン（issue #958）。**ここではループを始めず**、
   * 下書きを画面へ返すだけにする。確認を省く設定のときだけ`start`を立てる。
   *
   * **どの経路を通っても`loop/goalDraft`を必ず1回返す**（issue #961）。webview側は要求を
   * 出した時点で開始ボタンを無効化し、この応答でだけ戻す。設定の読み出し・`git`・`gh`の
   * 実行など、下書きの生成そのものより外側で例外が出ると応答が返らず、画面が
   * 「組み立てています…」のまま操作不能で残る。下位層がどれだけ握っていても、要求と応答の
   * 境界には別に最後の受けが要る。
   *
   * `id`は要求ごとの通し番号。そのまま返して、古い応答を画面側で捨てられるようにする。
   */
  private async planGoalDraftFor(
    entry: ChatPanel,
    rawId: unknown,
    rawText: unknown,
  ): Promise<void> {
    const reply = await buildGoalDraftReply(rawId, rawText, {
      readSettings: readGoalDraftConfig,
      plan: (text) =>
        planGoalDraft(entry.cwd, text, 'codex', this.conversationInferenceOf(entry), this.log),
      logWarn: (message) => this.log.warn(message),
    });
    this.postLoopDraftReply(entry, reply);
  }

  /**
   * 擬似コマンドを実行する。CLIへは何も送らない。
   *
   * 対応する動作が拡張機能側にあるものだけを候補に出しているため、ここへ来た要求は
   * 必ず何かを起こす。届かない指示が黙って文章に化けることは無い。
   */
  private async runPseudoCommand(entry: ChatPanel, call: PseudoCommandCall): Promise<void> {
    if (call.action === 'compact') {
      if (call.args !== '') {
        this.log.warn(`/${call.name} は引数を受け取らないため無視します: ${call.args}`);
      }
      if (!(await confirmCompact())) {
        return;
      }
      await entry.session.compact();
      return;
    }
    if (call.action === 'generateAgentsFile') {
      await this.runGenerateAgentsFile(entry);
      return;
    }
    if (call.action === 'clearConversation') {
      if (call.args !== '') {
        this.log.warn(`/${call.name} は引数を受け取らないため無視します: ${call.args}`);
      }
      // クリアアイコン（`codex.clearChat`）と同じ実処理。確認・タスク管理下の拒否も共通
      await this.clearEntry(entry);
      return;
    }
    if (call.action === 'sideQuestion') {
      const question = trimmedArgsOrUndefined(call.args);
      if (question === undefined) {
        void vscode.window.showErrorMessage(
          '脇道の質問を入力してください（例: /btw 今のタイムゾーンは？）',
        );
        return;
      }
      await this.startSideQuestion(entry, question);
    }
  }

  /**
   * 要約セッションのrolloutを消すための口を作る（Issue #942）。
   *
   */
  summaryRolloutDeps(): SummaryRolloutDeps {
    return createNodeSummaryRolloutDeps(codexPaths(this.codexHome).sessions, this.fs, this.log);
  }

  /** 場面の台帳で再考する（Issue #2065）。台帳が埋まっていなければ、作業中のAIへ差し込む。 */
  private async startReconsiderationFor(entry: ChatPanel): Promise<void> {
    await startSecondOpinion(
      this.secondOpinionPortFor(entry),
      this,
      this.secondOpinionRegistry,
      this.log,
      undefined,
      (model) => effortsFor(this.snapshotForEntry(entry).models, model),
      this.advisorStore,
      { ledgers: this.ledgerStore },
    );
  }

  /**
   * セカンドオピニオン（Issue #894）を起動する。
   *
   * 脇道の質問（`startSideQuestion`）と違い、この会話は一切渡さない。独立したCodex
   * セッションを開き（Issue #2923）、起動時点の成果物と依頼文だけを見て評価させ、その結果をこの会話へ
   * 表示するだけに留める（親セッションへ発言として送り返すことはしない）。
   */
  private async startSecondOpinionFor(entry: ChatPanel): Promise<void> {
    await startSecondOpinion(
      this.secondOpinionPortFor(entry),
      this,
      this.secondOpinionRegistry,
      this.log,
      undefined,
      // effortの選択肢（Issue #944）。Codexのモデルカタログを持っているのはここだけなので、
      // 受け付ける値の一覧はこちらから渡す
      (model) => effortsFor(this.snapshotForEntry(entry).models, model),
      this.advisorStore,
    );
  }

  /**
   * セカンドオピニオンの差し込み口を1つ作る。
   *
   * 起動（`startSecondOpinion`）と追加の相談（`continueSecondOpinion`）で同じものを使う。
   * どちらも「この会話へ項目を差し込む」「この会話のボタンを切り替える」だけを行う。
   */
  private secondOpinionPortFor(entry: ChatPanel): SecondOpinionPanelPort {
    return {
      // 親のターンが走っている間は、セッションを開く直前で待たせる（Issue #949）
      ...secondOpinionParentPortFor(entry),
      provider: 'codex',
      peerHost: this.secondOpinionPeerHost,
      parentSessionId: entry.secondOpinionKey,
      cwd: entry.cwd,
      reviewEvidenceStore: this.completionEvidenceStore,
      lastAssistantResponse: () => lastNonEmptyAgentMessageText(entry.session.getState().items),
      // 要約（Issue #903）の入力。画面が持っている項目から組み立てるだけで、
      // 親セッションへは何も送らない
      conversationTranscript: () =>
        buildTranscriptMarkdown(entry.session.getState().items, 'Codex'),
      executionRecords: () => buildExecutionRecordMarkdown(entry.session.getState().items, 'Codex'),
      note: (id, display) => entry.session.noteSecondOpinion(id, display),
      setRunning: (running) => {
        this.postSecondOpinionView(entry, { type: 'secondOpinionRunning', running });
      },
      isParentDisposed: () => entry.disposed,
      setAdvisorItem: (itemId, options) => {
        this.postSecondOpinionView(entry, {
          type: 'secondOpinionAdvisor',
          itemId,
          // 材料を更新できる相談かどうか（Issue #975）。ボタンを出すかの判定に使う
          canUpdateMaterial: options?.canUpdateMaterial === true,
        });
      },
      // セカンドオピニオンの結果が作業中のAIへ渡る唯一の口（Issue #929）。人が承認した指示
      // （`approveSecondOpinionHandoff` が `markApproved()` を通したとき）と、回答の自動送信
      // （`autoSendResult`。Issue #1003）の両方がここを通る
      sendApprovedInstruction: async (text) => {
        this.noteUserSent(entry);
        const outcome = await entry.session.sendOrQueue(text, this.configFor(entry));
        this.reportActivity(entry, text);
        return outcome;
      },
      setHandoffDraft: (draft) => {
        // 承認の対象は画面ではなく拡張機能側が持つ（Issue #929）。webviewへ渡すのは
        // ボタンを出すかどうかの真偽値だけで、指示文そのものは往復させない
        this.handoffDrafts.set(entry.secondOpinionKey, draft);
        this.postSecondOpinionView(entry, {
          type: 'secondOpinionHandoff',
          hasDraft: draft !== undefined,
        });
      },
      summaryRollout: this.summaryRolloutDeps(),
    };
  }

  /**
   * 統括ページから投げられた脇道の質問（Issue #1261）。
   *
   * タブ側の`/btw`（`startSideQuestion`）と同じく`thread/fork`（`ephemeral: true`）で
   * 本流から離れたスレッドを作るが、**タブは開かず`panels`にも載せない**。統括ページで
   * 読むための1往復なので、相手ウィンドウに会話のタブが増えるのは目的に合わない。
   * `panels`に載せないことで、共有ファイル（`managedSessions`）にも脇道のスレッドが
   * 現れない。
   *
   * 通知と承認要求の宛先だけは引けないと困るため、`sideQuestionEntries`へ入れて
   * `findExactByThreadId`から参照する。承認要求は`approvalHandler`で機械的に拒否する
   * （下の`buildSideQuestionEntry`参照）。
   */
  protected override async runSideQuestion(
    entry: ChatPanel,
    question: string,
    signal: AbortSignal,
  ): Promise<string> {
    const threadId = entry.session.threadId;
    if (threadId === undefined) {
      throw new Error('この会話はまだ開始していません');
    }
    const response = await entry.connection.request(
      'thread/fork',
      buildSideQuestionForkParams(threadId),
    );
    const sideEntry = this.buildSideQuestionEntry(entry);
    let sideThreadId: string;
    try {
      sideThreadId = sideEntry.session.loadForkedThread(response.result);
    } catch (e) {
      sideEntry.session.dispose();
      throw e instanceof Error ? e : new Error(String(e));
    }
    this.sideQuestionEntries.set(sideThreadId, sideEntry);
    this.log.info(`統括ページからの脇道の質問を開始しました: ${threadId} → ${sideThreadId}`);
    try {
      await sideEntry.session.send(question, this.configFor(sideEntry));
      return await this.awaitSideQuestionAnswer(sideEntry, signal);
    } finally {
      // 呼び出し側（`BaseChatViewManager.startSideQuestion`）が時間切れで待つのをやめた
      // 場合もここまで来る。走っているターンを止めてから捨てる
      void sideEntry.session.interrupt().catch(() => undefined);
      sideEntry.disposed = true;
      sideEntry.session.dispose();
      this.sideQuestionEntries.delete(sideThreadId);
    }
  }

  /**
   * 統括ページからの脇道の質問に使う、タブを持たないエントリを作る（Issue #1261）。
   *
   * 自動引き継ぎは切る。forkは元の会話をそのまま引き継ぐため、元がしきい値を超えて
   * いれば脇道でも条件を満たしてしまう（`maybeAutoHandoff`自体は`panel === undefined`で
   * 止まるが、状態の側でも立てておく）。
   *
   * 承認要求は人に聞かずに拒否する。統括ページの脇道の質問は「いま何をしているか」を
   * 聞くためのもので、そこからコマンド実行やファイル変更を通す必要が無い。聞ける相手
   * （タブ）を持たないまま承認カードだけが積まれる状態も避ける。
   */
  private buildSideQuestionEntry(entry: ChatPanel): ChatPanel {
    const sideEntry = this.buildEntry(
      entry.cwd,
      SIDE_QUESTION_TAB_TITLE,
      false,
      entry.taskConfig,
      undefined,
      { ...entry.modelSettings },
      false,
      this.profileOf(entry),
    );
    sideEntry.session.setAutoHandoff(false);
    sideEntry.approvalHandler = () => Promise.resolve({ kind: 'auto', decision: 'decline' });
    return sideEntry;
  }

  /**
   * 脇道のターンが終わるのを待ち、エージェントの応答を取り出す（Issue #1261）。
   *
   * 待つ上限は呼び出し側（`BaseChatViewManager`の`SIDE_QUESTION_TIMEOUT_MS`）が持ち、
   * `signal`で届く。app-serverがターンの終わりを一度も知らせないまま止まると、
   * `busy`の立ち下がりは永久に来ない。`signal`で抜けることで、呼び出し側の`finally`
   * （中断・破棄・`sideQuestionEntries`からの削除）まで必ず進む。
   */
  private awaitSideQuestionAnswer(sideEntry: ChatPanel, signal: AbortSignal): Promise<string> {
    const readAnswer = (state: ChatState): string | undefined => {
      for (let i = state.items.length - 1; i >= 0; i -= 1) {
        const item = state.items[i];
        if (item?.kind === 'agentMessage' && item.text.trim() !== '') {
          return item.text.trim();
        }
      }
      return undefined;
    };
    const finish = (state: ChatState): string => {
      const answer = readAnswer(state);
      if (state.turnFailed || answer === undefined) {
        throw new Error('脇道の質問に回答が返りませんでした');
      }
      return answer;
    };
    // `send`は`turn/start`の応答までしか待たない。既に終わっていることもある
    const current = sideEntry.session.getState();
    if (!current.busy) {
      return Promise.resolve(finish(current));
    }
    return new Promise<string>((resolve, reject) => {
      const fail = (e: unknown): void => reject(e instanceof Error ? e : new Error(String(e)));
      if (signal.aborted) {
        fail(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => fail(signal.reason), { once: true });
      sideEntry.stateListeners.push((state) => {
        if (state.busy) {
          return;
        }
        try {
          resolve(finish(state));
        } catch (e) {
          fail(e);
        }
      });
    });
  }

  /**
   * 脇道の質問を送る（issue #24、design.md §14.26、Codex TUIの `/btw` 相当）。
   *
   * 現在のスレッドをephemeralに（`ephemeral: true`で）forkし、新しいタブへ
   * fork応答をそのまま差し込んでから質問を送る。ephemeralスレッドは
   * `thread/resume` で読み直せないため、既存の「分岐」（`forkFrom`）のように
   * `openThread`（内部で`thread/resume`を呼ぶ）は使わず、`ChatSession.loadForkedThread`
   * でfork応答を直接適用する（`chatSession.ts` 参照）。
   *
   * 元のスレッド（`entry`）の状態には一切触れない。本流の会話が脇道の質問で
   * 汚れないのはこのため。
   */
  private async startSideQuestion(entry: ChatPanel, question: string): Promise<void> {
    const threadId = entry.session.threadId;
    if (threadId === undefined) {
      return;
    }

    const sourceItems = entry.session.getState().items;
    const response = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '脇道の質問を準備しています…' },
      () => entry.connection.request('thread/fork', buildSideQuestionForkParams(threadId)),
    );

    const sideEntry = this.buildEntry(
      entry.cwd,
      SIDE_QUESTION_TAB_TITLE,
      false,
      entry.taskConfig,
      SIDE_QUESTION_TAB_TITLE,
      { ...entry.modelSettings },
      false,
      this.profileOf(entry),
    );
    sideEntry.approvalFixed = this.approvalScopeOf(entry) === 'task';
    sideEntry.isLowResource = this.isLowResourceChat(entry);
    // 分岐元で外した一覧は、脇道でも外れたままとみなす
    sideEntry.isSkillListHidden = this.isSkillListHidden(entry);
    // 本流の残量が少なくても、一時的な質問から永続的な引き継ぎ先を作らない。
    sideEntry.session.setAutoHandoff(false);
    let sideThreadId: string;
    try {
      sideThreadId = sideEntry.session.loadForkedThread(response.result, sourceItems);
    } catch (e) {
      sideEntry.session.dispose();
      this.reportError(e);
      return;
    }
    this.showPanel(sideEntry, false);
    this.panels.set(sideThreadId, sideEntry);
    this.log.info(`脇道の質問を開始しました: ${threadId} → ${sideThreadId}`);

    try {
      await sideEntry.session.send(question, this.configFor(sideEntry));
    } catch (e) {
      this.reportError(e);
      return;
    }
    this.reportActivity(sideEntry, question);
    this.postState(sideEntry);
  }

  /**
   * `/init` 擬似コマンド。AGENTS.mdの生成をモデルへ指示する（issue #26）。
   *
   * Codexの組込 `/init` はapp-serverに存在しないため、拡張機能が固定の指示文を
   * 組み立てて通常の発言として送る。既存ファイルがあれば必ず上書きの確認を挟む。
   * ワークスペースの場所が分からないときは何もせず、理由を出す
   * （黙って何も起きない状態を作らない）。
   */
  private async runGenerateAgentsFile(entry: ChatPanel): Promise<void> {
    const cwd = entry.cwd ?? currentWorkspaceFolder()?.uri.fsPath;
    if (cwd === undefined) {
      void vscode.window.showErrorMessage('AGENTS.mdを生成する先のワークスペースが分かりません');
      return;
    }
    const agentsFilePath = path.join(cwd, 'AGENTS.md');
    const existing = await this.fs.readTextFile(agentsFilePath);
    if (existing !== undefined && !(await confirmGenerateAgentsFile())) {
      return;
    }
    const text = buildInitInstructionText(existing !== undefined);
    this.noteUserSent(entry);
    await entry.session.sendOrQueue(text, this.configFor(entry));
    this.reportActivity(entry, text);
  }

  /**
   * 画面へ現在の状態を送る。設定とループの進行はここで一緒に載せる。
   * 短い間隔で続けて呼ばれた分はまとめる（issue #246）。
   *
   * `item/commandExecution/outputDelta` は巨大な出力の最中に毎秒何千件も届く。1件ごとに
   * 状態全体を `postMessage` すると、そのたびに本文を丸ごと直列化することになり
   * （実測: 2万件で9.7秒の上乗せ）、拡張ホストのイベントループが埋まる。その結果
   * `turn/interrupt` の応答を読むところまで手が回らず、120秒の要求タイムアウトに達していた。
   *
   * 最初の1件はすぐ送り、以降は `STATE_POST_INTERVAL_MS` ごとにまとめる。まとめた分は
   * 必ず最後に1回送る（送り漏らして古い画面が残らないようにする）。
   */
  /**
   * ツール出力の退避先（issue #1325）。会話ごとに作り、`session.dispose()` で破棄される。
   */
  private createOutputOffload(): OutputOffloadPort | undefined {
    return createOutputOffloadPort(this.globalStorageDir, (message) => this.log.warn(message));
  }

  private postState(entry: ChatPanel): void {
    // 復元点（#2419）は間引きの前に見る。50ms内に始まって終わる編集の操作前を取り逃がさないため
    this.observeCheckpoints(entry, this.log);
    // タブが閉じていても間引きの経路自体は回す。進捗画面（issue #721）はチャットのタブとは
    // 別のタブで、タスク管理下のセッションはタブを閉じても動き続ける（design.md §16.10）。
    // webviewへの送信は`flushState`側でタブの有無を見て止める
    if (entry.disposed || entry.postTimer !== undefined) {
      return;
    }
    const since = Date.now() - (entry.lastPostAt ?? 0);
    if (since >= STATE_POST_INTERVAL_MS) {
      this.flushState(entry);
      return;
    }
    entry.postTimer = setTimeout(() => {
      entry.postTimer = undefined;
      this.flushState(entry);
    }, STATE_POST_INTERVAL_MS - since);
  }

  /**
   * 会話項目は差し分だけを `items` へ載せ、`state.items` は空で送る（issue #262）。
   *
   * webviewへの送信は構造化クローンを通るため、変わったのが末尾の1項目だけでも全項目が
   * 直列化される。会話が長いほど1回の送信が重くなり、`STATE_POST_INTERVAL_MS`（50ms）の
   * 間引きの枠が埋まってしまう（実測はdesign.md §9.6。項目数に比例して増える）。
   * webview側は受け取った差し分を積み直して描画する（`stateDelta.ts` の `mergeItems`）。
   */
  private flushState(entry: ChatPanel): void {
    if (entry.disposed) {
      return;
    }
    entry.lastPostAt = Date.now();
    const state = entry.session.getState();
    // 進捗画面（issue #721）へはタブの有無によらず配る
    this.fireStateChanged(entry, state);
    if (entry.panel === undefined || !this.canPostChatState(entry)) {
      // 背面と再表示直後は差分の基準を進めず、新しい画面のreadyを待つ。
      return;
    }
    const items = buildItemsDelta(entry.sentItems, state.items);
    entry.sentItems = state.items;
    void entry.panel.webview.postMessage({
      type: 'state',
      state: {
        ...stripHostOnlyState(state),
        showCloseHint: this.shouldShowCloseHint(entry, state),
        items: [],
        settings: this.settingsSnapshotFor(entry),
        loop: entry.loop.getStatus(),
        attachments: entry.attachments.snapshot(),
        composerSend: entry.composerSend,
        requestInstructions: this.requestInstructionView(entry),
        limitAutoResumeStatus: this.limitAutoResumeStatus(entry),
        // 差分の見出し行の操作（issue #291）をWebview側でも出し分けるための一覧。
        // 権威ある判定はホスト側（handleOpenDiffFile等）が行うため、ここは
        // ボタン表示のヒントに過ぎない
        workspaceRoots: workspaceFolderPaths(),
      },
      items,
    });
  }

  /**
   * ループからの送信。失敗はループを止める理由になるため、報告したうえで投げ直す。
   *
   * `promptTransform` が設定されていれば、実際にCLIへ送る本文だけそちらを通す。
   * 作業記録（`reportActivity`）には変換前の `text`（テンプレート展開前）を残す
   * （design.md §16.12）。未設定なら従来通り同じ文字列を送信・記録する。
   */
  /** Diffで確定したレビュー指摘を、明示された会話へ1回だけ送る。送信を待つため `queued` は返さない。 */
  async sendReviewFeedback(threadId: string, text: string): Promise<ReviewDeliveryResult> {
    const entry = this.panels.get(threadId);
    if (
      entry === undefined ||
      entry.disposed ||
      entry.inputLock ||
      entry.session.getState().restore !== undefined
    ) {
      return 'sessionUnavailable';
    }
    this.cancelLimitAutoResume(entry);
    this.clearLimitAutoResumeSuppression(entry);
    this.noteUserAction(entry);
    this.noteUserSent(entry);
    try {
      const sent = appendManualSendInstructions(
        text,
        readChatProsConsConfig(),
        readChatTurnSummaryConfig(),
      );
      await entry.session.send(sent, this.configFor(entry));
      this.reportActivity(entry, text);
      this.refreshSettings();
      return 'sent';
    } catch (e) {
      this.reportError(e);
      return 'deliveryFailed';
    }
  }

  private async sendFromLoop(entry: ChatPanel, text: string): Promise<void> {
    const toSend = entry.promptTransform?.(text) ?? text;
    try {
      await sendRecordedAutoPrompt(this.globalStorageDir, entry.session.threadId, toSend, () => {
        return entry.session.send(toSend, this.configFor(entry));
      });
      this.reportActivity(entry, text);
    } catch (e) {
      this.reportError(e);
      throw e;
    }
  }

  /**
   * ループを介さずに本文を1回だけ送る（`TaskSession.send`。design.md §16.23）。
   *
   * `sendFromLoop` と違い `promptTransform` は通さず、作業記録にも残さない。この口を使う
   * のはオーケストレーターセッションだけで、その会話本文は §16.12 の記録対象外にしてある。
   * 送信の失敗はループを止める理由にならないため、報告するだけで投げ直さない。
   */
  private async sendOnce(entry: ChatPanel, text: string): Promise<void> {
    try {
      await entry.session.send(text, this.configFor(entry));
    } catch (e) {
      this.reportError(e);
    }
  }

  /** 発言をこのセッションの作業記録として通知する。送信のたび毎回記録する。 */
  private reportActivity(entry: ChatPanel, text: string): void {
    const sessionId = entry.session.threadId;
    if (sessionId === undefined || entry.cwd === undefined) {
      return;
    }
    this.onActivity({ sessionId, cwd: entry.cwd, kind: 'prompt', text });
  }

  /**
   * 送った指示を書き直して送り直す（issue #1073）。Claude Code画面の
   * `editAndResend`（`claudeChatView.ts`）と操作は同じで、裏の作り方だけが違う。
   *
   * `turnId`（＝分岐と同じく、直す指示自身が属するターン。Issue #1161）があれば
   * `thread/fork` にそれを `beforeTurnId` として渡し、そのターンより手前までの新しい
   * スレッドを開いて書き直した本文を送る。会話の最初の発言を直す場合は引き継ぐ会話が
   * 残らないため、分岐ではなく新しい会話として開始する（`thread/fork` の分岐点は必須。
   * `appServerClient.ts` の `forkThread` 参照）。
   *
   * 元のスレッドは変更されない。ファイル復元は明示選択されたときだけ行う。
   *
   * 送れたら`true`。止めた・失敗したときは`false`で、画面は編集欄を本文入りのまま残す（Issue #2210）。
   */
  private async editAndResend(
    entry: ChatPanel,
    turnId: string | undefined,
    text: string,
    restoreFiles = false,
    messageId?: string,
  ): Promise<boolean> {
    if (this.restoringFiles) return false;
    this.restoringFiles = restoreFiles;
    try {
      let plan: FileRewindPlan | undefined;
      const sourceItems = entry.session.getState().items;
      if (restoreFiles) {
        if (!entry.cwd || !messageId)
          throw new Error('復元対象の発言または作業ディレクトリがありません');
        this.assertRewindIdle();
        const targetIndex = sourceItems.findIndex(
          (item) => item.id === messageId && item.kind === 'userMessage',
        );
        // 画面が送ってきた分岐点が、いま戻そうとしている発言のものかを確かめる。
        // 分岐点は押した発言**自身**のターン（`beforeTurnId`。Issue #1161）なので、
        // 対象発言の `turnId` と突き合わせる。ここを手前のターンと比べると、
        // 通常の会話では必ず食い違ってファイル復元が常に失敗する。
        // 分岐点が無い場合は「会話の先頭の発言を新しい会話として送り直す」ときだけ
        // 正しいので、対象より前にユーザー発言が無いことを確かめる
        const targetItem = sourceItems[targetIndex];
        const mismatched =
          turnId === undefined
            ? sourceItems.slice(0, targetIndex).some((item) => item.kind === 'userMessage')
            : targetItem?.turnId !== turnId;
        if (targetIndex < 0 || mismatched)
          throw new Error('会話とファイルの戻り先が一致しません。やり直してください');
        const journal = this.fileJournals.get(entry) ?? new FileRewindJournal();
        plan = journal.prepare(entry.cwd, entry.session.getState().items, messageId);
        const choice = await vscode.window.showWarningMessage(
          'AIが直接編集したファイルを戻し、新しいタブへ送り直しますか？',
          {
            modal: true,
            detail:
              'コマンド実行で変わったファイルは戻りません。同じ作業ディレクトリを使う他のタブにも影響します。\n\n' +
              (plan.images.map((image) => image.path).join('\n') || '対象ファイルなし'),
          },
          'ファイルも戻して送信する',
        );
        if (choice !== 'ファイルも戻して送信する') return false;
        this.assertRewindIdle();
        plan.validate();
      }
      return await this.resendWithRewind(
        entry,
        turnId,
        text,
        plan
          ? () => {
              if (entry.session.getState().items !== sourceItems)
                throw new Error('確認中に会話が更新されました。やり直してください');
              this.applyFileRewind(plan);
            }
          : undefined,
      );
    } catch (error) {
      this.reportError(error);
      return false;
    } finally {
      this.restoringFiles = false;
    }
  }

  private assertRewindIdle(): void {
    if (
      this.allPanels().some(
        (panel) => panel.session.getState().busy || panel.session.getState().queued.length > 0,
      )
    ) {
      throw new Error('実行中または送信待ちの会話があります。停止してからファイルを戻してください');
    }
  }

  private applyFileRewind(plan: FileRewindPlan): void {
    this.assertRewindIdle();
    const paths = new Set(plan.images.map((image) => image.path));
    if (vscode.workspace.textDocuments.some((doc) => doc.isDirty && paths.has(doc.uri.fsPath))) {
      throw new Error(
        '復元対象に未保存の編集があります。保存または取り消してからやり直してください',
      );
    }
    plan.apply();
  }

  private async resendWithRewind(
    entry: ChatPanel,
    turnId: string | undefined,
    text: string,
    beforeSend?: () => void,
  ): Promise<boolean> {
    if (text.trim() === '') {
      return false;
    }
    if (turnId === undefined) {
      const cwd = entry.cwd ?? currentWorkspaceFolder()?.uri.fsPath;
      if (cwd === undefined) {
        void vscode.window.showErrorMessage('作業ディレクトリを特定できませんでした');
        return false;
      }
      const inference = await this.successorInference(entry);
      if (!inference.ok) {
        return false;
      }
      if (inference.launch !== undefined) {
        const inherited = this.inheritedSettingsOf(entry);
        const opened = await this.openLocal(
          cwd,
          inference.launch,
          inherited?.config,
          inherited?.approvalFixed,
        );
        return (await this.sendFirstPrompt(opened, text, beforeSend)) !== undefined;
      }
      // 手で選んだ直後なら、選んだmodelとeffortで開き、判定せずその値で送る（Issue #2844）
      const isPicked = this.taskProfileApplies(entry) && entry.isProfilePickedByHand === true;
      const inherited = this.inheritedSettingsOf(entry);
      const opened = await this.openNew(
        cwd,
        inherited?.config,
        isPicked ? { ...entry.modelSettings } : undefined,
        false,
        undefined,
        entry.profileId,
        undefined,
        undefined,
        inherited?.approvalFixed,
        this.isLowResourceChat(entry),
      );
      if (isPicked) this.notePickedAtLaunch(opened);
      return (await this.sendFirstPrompt(opened, text, beforeSend)) !== undefined;
    }
    const newThreadId = await this.forkFrom(
      entry,
      turnId,
      '修正',
      'この指示を書き直して送り直しています…',
    );
    if (newThreadId === undefined) {
      return false;
    }
    const forked = this.panels.get(newThreadId);
    if (forked === undefined) {
      void vscode.window.showErrorMessage('分岐後の会話を開けなかったため送り直せませんでした');
      return false;
    }
    // 分岐そのものは成功していても、続く `thread/resume` に失敗して新しいタブが
    // 使えない状態のことがある（`openThread` は失敗を握って `restore.state` を
    // 'failed' にするだけ）。その状態へ送ると `turn/start` が例外を投げるため、
    // ここで拾って理由を出す。分岐後のタブは残るので、そこから送り直せる
    try {
      if (forked.session.getState().restore?.state === 'failed')
        throw new Error('新しいタブの復元に失敗しました');
      this.inheritProfilePick(entry, forked);
      const delivered = await this.sendOutsideComposer(
        forked,
        text,
        () => {
          beforeSend?.();
          const journal = this.fileJournals.get(entry);
          if (journal) this.fileJournals.set(forked, journal.copy());
          return forked.session.sendOrQueue(text, this.configFor(forked));
        },
        () => this.postState(forked),
      );
      if (!delivered) return false;
    } catch (e) {
      this.reportError(e);
      this.postState(forked);
      return false;
    }
    this.reportActivity(forked, text);
    this.postState(forked);
    return true;
  }

  /**
   * 会話の途中から分岐し、新しい画面で開く。元のスレッドは変更されない。
   *
   * 分岐後のスレッドidを返す（issue #1073。`editAndResend` が、開いたスレッドへ
   * 書き直した本文を送るために使う）。分岐できなかったときは `undefined`。
   */
  private async forkFrom(
    entry: ChatPanel,
    /** `undefined`は会話全体の分岐（Mission Controlの分岐。Issue #2160）。 */
    turnId: string | undefined,
    title = '分岐',
    progressTitle = turnId === undefined ? '会話を分岐しています…' : 'この指示から分岐しています…',
  ): Promise<string | undefined> {
    const newThreadId = await this.forkThread(entry, turnId, progressTitle);
    if (newThreadId === undefined) return undefined;
    await this.openThread(
      newThreadId,
      title,
      undefined,
      entry.profileId ?? null,
      this.inheritedSettingsOf(entry),
    );
    return newThreadId;
  }

  /** 分岐したスレッドを作る。画面には出さない。 */
  private async forkThread(
    entry: ChatPanel,
    turnId: string | undefined,
    progressTitle: string,
  ): Promise<string | undefined> {
    const threadId = entry.session.threadId;
    if (threadId === undefined) {
      return undefined;
    }

    const response = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: progressTitle },
      () =>
        entry.connection.request(
          'thread/fork',
          turnId === undefined ? { threadId } : { threadId, beforeTurnId: turnId },
        ),
    );

    const newThreadId = readThreadResponseId(response.result);
    if (newThreadId === undefined) {
      void vscode.window.showErrorMessage('分岐後のスレッドidを読み取れませんでした');
      return undefined;
    }
    this.log.info(`分岐しました: ${threadId} → ${newThreadId}`);
    await this.persistModelSettings(entry, newThreadId);
    this.inheritLowResource(threadId, newThreadId);
    if (this.isSkillListHidden(entry)) this.skillHiddenThreads.add(newThreadId);
    return newThreadId;
  }

  /**
   * 会話を切る位置（Issue #2429）。`beforeTurnId`が`undefined`なら会話の先頭。
   * ターンの途中では切れないので、応答中に割り込んだ発言は`undefined`を返す。
   */
  private restorePoint(
    entry: ChatPanel,
    messageId: string,
  ): { beforeTurnId: string | undefined; text: string } | undefined {
    const { items } = entry.session.getState();
    const index = items.findIndex((i) => i.kind === 'userMessage' && i.id === messageId);
    const target = items[index];
    if (target === undefined) return undefined;
    const { turnId, text } = target;
    const earlier = items.slice(0, index);
    const isFirst = !earlier.some(
      (i) => i.kind === 'userMessage' || (i.turnId !== undefined && i.turnId !== turnId),
    );
    if (isFirst) return { beforeTurnId: undefined, text };
    if (turnId === undefined) return undefined;
    return earlier.some((i) => i.kind === 'userMessage' && i.turnId === turnId)
      ? undefined
      : { beforeTurnId: turnId, text };
  }

  protected restoreBranching(entry: ChatPanel): RestoreBranching {
    const unselectable = 'この発言の直前では会話を分岐できません';
    return {
      selectable: (id) => this.restorePoint(entry, id) !== undefined,
      check: (id) =>
        Promise.resolve(this.restorePoint(entry, id) === undefined ? unselectable : undefined),
      branch: async (id) => {
        const point = this.restorePoint(entry, id);
        if (point === undefined) throw new Error(`${unselectable}。`);
        if (point.beforeTurnId === undefined) {
          return {
            open: async () => {
              const inference = await this.successorInference(entry);
              if (!inference.ok) throw new Error('新しい会話を開けませんでした。');
              const inherited = this.inheritedSettingsOf(entry);
              const opened = await this.openNew(
                entry.cwd,
                inherited?.config,
                { ...entry.modelSettings },
                false,
                undefined,
                entry.profileId,
                undefined,
                inference.launch,
                inherited?.approvalFixed,
                this.isLowResourceChat(entry),
              );
              if (opened === undefined) throw new Error('新しい会話を開けませんでした。');
              this.insertComposerDraft(opened, point.text);
            },
          };
        }
        const forkedId = await this.forkThread(
          entry,
          point.beforeTurnId,
          '戻す先の会話を用意しています…',
        );
        if (forkedId === undefined) throw new Error('会話を分岐できませんでした。');
        return {
          unused: '用意した分岐は、使わないまま履歴に残っています。',
          open: async () => {
            await this.openThread(
              forkedId,
              '復元',
              undefined,
              entry.profileId ?? null,
              this.inheritedSettingsOf(entry),
            );
            const forked = this.panels.get(forkedId);
            if (forked === undefined) throw new Error('分岐した会話を開けませんでした。');
            if (forked.session.getState().restore?.state === 'failed') {
              this.teardown(forked);
              throw new Error('分岐した会話を読み込めませんでした。');
            }
            this.insertComposerDraft(forkedId, point.text);
          },
        };
      },
    };
  }

  /**
   * コードレビューを起動する。
   *
   * 対象（4種）とdelivery（この会話の中 / 別のタブ）をQuickPickで選ばせてから
   * `review/start` を呼ぶ。`detached` を選んだ場合は、返ってきた `reviewThreadId` で
   * 新しいCodex画面を開く（`forkFrom` と同じ導線）。
   */
  private async runReview(entry: ChatPanel): Promise<void> {
    const targetChoice = await vscode.window.showQuickPick(REVIEW_TARGET_ITEMS, {
      title: 'レビューの対象',
      placeHolder: '何をレビューしますか',
    });
    if (targetChoice === undefined) {
      return;
    }

    const target = await this.promptReviewTarget(targetChoice.targetKind);
    if (target === undefined) {
      return;
    }

    // 別のタブのレビューは新しいスレッドで動き、推論先を確かめられない（Issue #2422）
    const deliveries = this.isModelFixed(entry)
      ? REVIEW_DELIVERY_ITEMS.filter((item) => item.delivery === 'inline')
      : REVIEW_DELIVERY_ITEMS;
    const deliveryChoice = await vscode.window.showQuickPick(deliveries, {
      title: 'レビューの出し先',
      placeHolder: 'どこに結果を出しますか',
    });
    if (deliveryChoice === undefined) {
      return;
    }

    // 別の会話で動くレビューは、この会話の指示に数えない
    if (deliveryChoice.delivery === 'inline') this.noteUserSent(entry);
    try {
      const reviewThreadId = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'レビューを開始しています…' },
        () => entry.session.startReview(target, deliveryChoice.delivery, this.configFor(entry)),
      );
      this.log.info(`レビューを開始しました: ${reviewThreadId} (${deliveryChoice.delivery})`);
      if (deliveryChoice.delivery === 'detached') {
        await this.persistModelSettings(entry, reviewThreadId);
        await this.openThread(
          reviewThreadId,
          'レビュー',
          entry.cwd,
          entry.profileId ?? null,
          this.inheritedSettingsOf(entry),
        );
      }
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * レビュー対象ごとに要る入力を聞く。
   *
   * `uncommittedChanges` は追加入力が不要。それ以外はQuickPickの選択に応じて
   * `showInputBox` で1項目だけ聞く。空文字のまま進めると何が起きたか画面から
   * 分からなくなるため、`buildReviewTarget` が拒否したらエラーを出して中止する。
   */
  private async promptReviewTarget(kind: ReviewTargetKind): Promise<ReviewTarget | undefined> {
    if (kind === 'uncommittedChanges') {
      return buildReviewTarget(kind, '');
    }

    const spec = REVIEW_TARGET_INPUT[kind];
    const input = await vscode.window.showInputBox({
      prompt: spec.prompt,
      ...(spec.value === undefined ? {} : { value: spec.value }),
      validateInput: (v) => (v.trim() === '' ? '入力してください' : undefined),
    });
    if (input === undefined) {
      // キャンセル
      return undefined;
    }

    const target = buildReviewTarget(kind, input);
    if (target === undefined) {
      void vscode.window.showErrorMessage('レビューの対象を読み取れませんでした');
    }
    return target;
  }

  /**
   * タブ名を変更する。Codex側に永続化されるため、履歴一覧やTUIタブにも反映される。
   * 名前は会話内容からCodexが自動で付けるので、これはその上書き。
   */
  async renameActive(): Promise<void> {
    const entry = this.active;
    if (entry === undefined || entry.session.threadId === undefined) {
      void vscode.window.showInformationMessage('名前を変更するCodex画面を開いてください');
      return;
    }

    const current = entry.session.getState().name ?? '';
    const name = await vscode.window.showInputBox({
      prompt: 'このセッションの名前',
      value: current,
      validateInput: (v) => (v.trim() === '' ? '名前を入力してください' : undefined),
    });
    if (name === undefined || name.trim() === '' || name === current) {
      return;
    }

    try {
      await this.applyName(entry, entry.session.threadId, name.trim());
    } catch (e) {
      this.reportError(e);
    }
  }

  /** 名前を保存する。コマンドとMission Controlの名前の変更（Issue #2160）が通る。 */
  private async applyName(entry: ChatPanel, threadId: string, name: string): Promise<void> {
    // 手で付けた名前を自動の付け直し（Issue #1426）で上書きしない。要約を待っている
    // 付け直しが保存の直前に印を見るため、保存より先に付ける。起動前の要約は取り下げる
    entry.autoNameTarget?.cancel();
    await this.autoName?.marks.add(pinKeyFor({ provider: 'codex', id: threadId }));
    await entry.session.setName(name);
  }

  /**
   * いまの会話を捨てて、同じ作業フォルダで新しい会話を始める（TUIの `/clear` 相当）。
   *
   * 対象は「名前を変更」と同じく最後にアクティブだったCodex画面。会話そのものは
   * ロールアウトに残り履歴から開き直せるため、確認は進行中のターンがあるときだけ出す。
   * タブは作り直す（`teardown` がタブごと閉じ、`openNew` が同じ列へ開く）。既存のタブを
   * 使い回すと、webviewへ配線済みのハンドラが古いセッションを掴んだまま残るため。
   */
  async clearActive(): Promise<void> {
    const entry = this.active;
    if (entry === undefined) {
      void vscode.window.showInformationMessage('クリアするCodex画面を開いてください');
      return;
    }
    await this.clearEntry(entry);
  }

  /**
   * 指定した画面をクリアする（`clearActive` の実処理）。
   *
   * 入力欄の `/clear`（issue #1264）は打った画面そのものを対象にしたいため、`this.active`
   * ではなく送信元の `entry` を受け取れるようにここへ切り出してある。
   */
  private async clearEntry(entry: ChatPanel): Promise<void> {
    // タスク（オーケストレータ）管理下のタブは、走らせている側が寿命を持つ
    if (entry.taskManaged) {
      void vscode.window.showWarningMessage('タスクが動かしている画面はクリアできません');
      return;
    }
    if (entry.session.getState().busy) {
      const choice = await vscode.window.showWarningMessage(
        '応答の途中です。クリアすると進行中のターンは中断されます。',
        { modal: true },
        'クリアする',
      );
      if (choice !== 'クリアする') {
        return;
      }
    }

    await this.resetEntry(entry);
  }

  /** タブを閉じて同じフォルダで開き直す（`clearEntry`とMission Controlのクリアの実処理）。 */
  private async resetEntry(entry: ChatPanel): Promise<void> {
    const { cwd, profileId } = entry;
    // ローカルの会話は、消した後も同じ推論先で始める。照合できなければ消さない（Issue #2422）
    const inference = await this.successorInference(entry);
    // 照合を待つ間に閉じたか、もう一度クリアした場合は、新しい会話を重ねて開かない
    if (!inference.ok || entry.disposed) {
      return;
    }
    const inherited = this.inheritedSettingsOf(entry);
    const isLowResource = this.isLowResourceChat(entry);
    this.teardown(entry);
    await this.openNew(
      cwd,
      inherited?.config,
      undefined,
      false,
      undefined,
      profileId,
      undefined,
      inference.launch,
      inherited?.approvalFixed,
      isLowResource,
    );
  }

  /**
   * Mission Controlからのクリア（Issue #2160）。確認は要求元が出し済みなので、ここでは
   * ダイアログを出さず、断る理由を返す（別ウィンドウから操作した人にも見えるように）。
   */
  protected override async clearFromHub(entry: ChatPanel): Promise<string | undefined> {
    if (entry.taskManaged) {
      return 'タスクが動かしている画面はクリアできません';
    }
    await this.resetEntry(entry);
    return undefined;
  }

  /** Mission Controlからの名前の変更（Issue #2160）。 */
  protected override async renameEntry(
    entry: ChatPanel,
    name: string,
  ): Promise<string | undefined> {
    if (entry.session.threadId === undefined) {
      return 'まだ始まっていない会話には名前を付けられません';
    }
    await this.applyName(entry, entry.session.threadId, name);
    return undefined;
  }

  /** Mission Controlからの分岐（Issue #2160）。ターンを指定しない分岐は会話の末尾から分岐する。 */
  protected override async forkEntry(entry: ChatPanel): Promise<string | undefined> {
    if (entry.session.threadId === undefined) {
      return 'まだ始まっていない会話は分岐できません';
    }
    const name = entry.session.getState().name ?? entry.session.threadId.slice(0, 8);
    const forked = await this.forkFrom(entry, undefined, `${name} (fork)`);
    return forked === undefined ? '分岐できませんでした' : undefined;
  }

  /** Mission Controlからの引き継ぎ（Issue #2160）。押下元のentryを固定して渡す。 */
  protected override startHandoffFromHub(entry: ChatPanel): string | undefined {
    if (this.handoffPreparing.has(entry)) {
      return '引き継ぎを準備しています。終わるまでお待ちください';
    }
    void this.requestHandoff(entry, { kind: 'manual' });
    return undefined;
  }

  /**
   * 入力欄の候補を送る。
   *
   * 一度読んだら使い回す。ファイル数は多くないが、画面を開くたびに走査する意味も無い。
   */
  private async postCommands(entry: ChatPanel): Promise<void> {
    if (entry.disposed || entry.panel === undefined) {
      return;
    }
    const commands = await this.listSlashCommands();
    void entry.panel.webview.postMessage({ type: 'commands', commands });
  }

  /** `/`の候補。タブの入力欄とMission Controlの補完（Issue #2158）が同じ一覧を使う。 */
  protected override async listSlashCommands(): Promise<SlashCommand[]> {
    this.commands ??= await this.loadCommands();
    return this.commands;
  }

  /** `@`の候補（Issue #2158）。 */
  protected override async listFileCandidates(entry: ChatPanel, query: string): Promise<string[]> {
    return (await fileMentionCandidates(this.mentions, entry.cwd, query)) ?? [];
  }

  /**
   * Mission Controlの設定欄（Issue #2159）。承認レベルの持ち主は`approvalScopeOf`が決める
   * （固定 / この会話だけ / Codex全体）。`configFor`がターンごとに同じ値を読む。
   * Codexにfast modeは無い。
   */
  protected override sessionSettingsOf(entry: ChatPanel): SessionSettingsDetail {
    const snapshot = this.snapshotForEntry(entry);
    return {
      model: entry.modelSettings.model,
      effort: entry.modelSettings.effort,
      models: buildSettingModelOptions(snapshot.models, entry.modelSettings.model),
      approvalLevel: (this.approvalViewOf(entry) ?? snapshot).approvalLevel,
      approvalScope: this.approvalScopeOf(entry),
      planMode: entry.session.getState().planMode,
      fastMode: undefined,
      editable: !entry.inputLock,
      roots: this.approvalScopeOf(entry) === 'task' ? undefined : [...(entry.roots ?? [])],
      // プロファイルの会話は名前を出す（読み取り専用）。名前が引けなければID（Issue #2427）
      profile:
        entry.profileId === undefined
          ? undefined
          : sanitizeInlineText(this.profileNames.get(entry.profileId) ?? entry.profileId, 40),
      localInference: this.localInferenceLabel(entry),
      localModel: this.localModelRef(entry),
    };
  }

  /** タブの設定行（`config` / `approvalLevel` / `planMode`の分岐）と同じ経路で変える（Issue #2159）。 */
  protected override async applySessionSetting(
    entry: ChatPanel,
    change: CliSessionSettingChange,
  ): Promise<string | undefined> {
    if ((change.setting === 'model' || change.setting === 'effort') && this.isModelFixed(entry)) {
      return LOCAL_MODEL_FIXED_MESSAGE;
    }
    switch (change.setting) {
      case 'model':
      case 'effort': {
        let { model, effort } = entry.modelSettings;
        if (change.setting === 'model') {
          model = change.value;
          const allowed = effortsFor(this.snapshotForEntry(entry).models, model);
          if (effort !== '' && !allowed.includes(effort)) {
            effort = '';
          }
        } else {
          effort = change.value;
        }
        // 次のターンの`configFor`がこの値を載せる
        await this.updateModelSettings(entry, { model, effort }, 'hand');
        return undefined;
      }
      case 'approvalLevel': {
        // 取り消された場合も表示を現在値へ戻すため、結果によらず再送する
        const applied = await this.changeApprovalLevel(entry, change.value);
        this.refreshSettings();
        return applied
          ? undefined
          : '承認レベルは変わりませんでした（取り消されたか、確認の間に設定が変わりました）';
      }
      case 'planMode':
        this.noteUserAction(entry);
        entry.session.setPlanMode(change.value);
        return undefined;
      case 'fastMode':
        return 'Codexにはfast modeがありません';
      case 'roots':
        return this.applyRoots(entry, change.value);
    }
  }

  /**
   * 追加ルートを変える（Issue #2420）。次の`turn/start`の`configFor`が反映するので、CLIの再起動は要らない。
   * 読取専用ルートを分けられるのは実効設定が`workspace-write`でbypassでないときだけ。
   */
  private applyRoots(entry: ChatPanel, roots: readonly SessionRoot[]): string | undefined {
    if (this.approvalScopeOf(entry) === 'task') {
      return '承認が固定されている会話ではリポジトリを追加できません';
    }
    if (entry.cwd === undefined) {
      return '作業フォルダが決まっていないため、リポジトリを追加できません';
    }
    const authorized = authorizeRoots(roots, entry.cwd);
    if (!authorized.ok) {
      return authorized.reason;
    }
    if (roots.length > 0 && !codexCanSeparateRoots(entry.taskConfig ?? readConfig().codex)) {
      return 'リポジトリごとに権限を分けるには、サンドボックスをworkspace-write（全承認でない）にしてください';
    }
    entry.roots = roots.length === 0 ? undefined : roots;
    return undefined;
  }

  /**
   * 使用量をapp-serverへ問い合わせる。
   *
   * ロールアウトの追記を待つ必要が無く、いま時点の値が返る。接続していなければ
   * 何も返さず、ファイル由来の値をそのまま使わせる。
   */
  async readUsage(): Promise<UsageSnapshot | undefined> {
    try {
      await this.connection.ensureStarted();
      const response = await this.connection.request('account/rateLimits/read', null);
      return readRateLimits(response.result, new Date().toISOString());
    } catch (e) {
      this.log.warn(`使用量を取得できませんでした: ${e instanceof Error ? e.message : e}`);
      return undefined;
    }
  }

  /**
   * 子（subagent）の会話を`thread/read`で読む（Issue #2438）。モデルへは何も送らない。
   * 応答の`id`・`parentThreadId`が子と親に一致しなければ使わない。本文はログへ出さない。
   */
  protected override async readChildItems(
    entry: ChatPanel,
    childId: string,
  ): Promise<ChildItemsRead> {
    try {
      await entry.connection.ensureStarted();
      const response = await entry.connection.request('thread/read', {
        threadId: childId,
        includeTurns: true,
      });
      if (response.error !== undefined) {
        this.log.warn('子（subagent）のスレッドを読めませんでした');
        return { ok: false, code: 'failed' };
      }
      return childItemsFromThreadRead(response.result, childId, entry.session.threadId);
    } catch (e: unknown) {
      this.log.warn(
        `子（subagent）のスレッドの読み取りで例外が出ました（${e instanceof Error ? e.name : 'unknown'}）`,
      );
      return { ok: false, code: 'failed' };
    }
  }

  /**
   * この会話で使えるスキル・MCPサーバー・ツール・プラグインを、起動予定と実行時の2段階で返す
   * （Issue #2404）。`config/read`・`mcpServerStatus/list`・`skills/list`の読み取りだけで、
   * ツールは実行しない。一部の照会が失敗したら`warnings`へ理由を入れ、全部失敗したら`ok:false`。
   */
  protected override async capabilitiesOf(entry: ChatPanel): Promise<CapabilitiesView> {
    const capturedAt = Date.now();
    try {
      await entry.connection.ensureStarted();
    } catch (error) {
      return failedCapabilitiesView(`Codexに接続できません: ${errorMessage(error)}`, capturedAt);
    }
    const threadId = entry.session.threadId;
    const warnings: string[] = [];
    if (threadId === undefined) {
      warnings.push(
        'MCPサーバー: 会話がまだ始まっていないため、会話に結び付かない状態を表示しています',
      );
    }
    const call = async (method: string, params: unknown): Promise<unknown> => {
      const response = await entry.connection.request(method, params);
      if (response.error !== undefined) throw new Error(response.error.message);
      return response.result;
    };
    const readServers = async (): Promise<unknown> => {
      const data: unknown[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < CAPABILITIES_MAX_PAGES; page += 1) {
        const result = await call('mcpServerStatus/list', {
          detail: 'full',
          ...(threadId === undefined ? {} : { threadId }),
          ...(cursor === undefined ? {} : { cursor }),
        });
        const record =
          typeof result === 'object' && result !== null ? (result as Record<string, unknown>) : {};
        if (Array.isArray(record['data'])) data.push(...record['data']);
        const next = record['nextCursor'];
        if (typeof next !== 'string' || next === '') break;
        cursor = next;
      }
      return { data };
    };
    const [config, servers, skills] = await Promise.allSettled([
      call('config/read', { cwd: entry.cwd }),
      readServers(),
      call('skills/list', { cwds: [entry.cwd] }),
    ]);
    const reason = (r: PromiseRejectedResult): string => errorMessage(r.reason);
    const candidates: CapabilityCandidate[] = [];
    let mcpObserved: Observed<readonly ObservedMcpServer[]>;
    let plugins: Observed<readonly string[]> = undefined;
    if (servers.status === 'fulfilled') {
      if (config.status === 'rejected') warnings.push(`設定の読み取り: ${reason(config)}`);
      const enabled =
        config.status === 'fulfilled' ? parseConfigMcpServersEnabled(config.value) : undefined;
      const parsed = readMcpServerStatusCapabilities(servers.value, enabled);
      if (parsed === undefined) {
        warnings.push('MCPサーバー: 応答にサーバーの一覧がありません');
        mcpObserved = { ok: false, reason: '応答にサーバーの一覧がありません' };
      } else {
        candidates.push(...parsed.candidates);
        mcpObserved = { ok: true, value: parsed.observed };
        plugins = { ok: true, value: parsed.plugins };
      }
    } else {
      warnings.push(`MCPサーバー: ${reason(servers)}`);
      mcpObserved = { ok: false, reason: reason(servers) };
    }
    // skills/listは候補（設定上のスキル）の元で、会話ごとの登録状態は返さない。
    // 実行時の欄を同じ一覧から作ると候補と同じ結果の写しになるため、確認中のままにする
    warnings.push(
      'スキル: Codexは会話ごとのスキル登録を返さないため、実行時の欄では確認中と表示します',
    );
    if (skills.status === 'fulfilled') {
      const parsed = parseSkillsList(skills.value, extensionPluginRoots());
      for (const w of parsed.warnings) warnings.push(`スキル: ${w}`);
      for (const skill of parsed.skills) {
        candidates.push({
          kind: 'skill',
          origin: skill.origin,
          name: skill.name,
          enabled: skill.enabled,
        });
      }
    } else {
      warnings.push(`スキル: ${reason(skills)}`);
    }
    return buildCapabilitiesView({
      candidates,
      warnings,
      capturedAt,
      allFailed: !mcpObserved.ok && skills.status === 'rejected',
      observation: { mcpServers: mcpObserved, skills: undefined, plugins, builtinTools: undefined },
    });
  }

  /**
   * skillの一覧を外したスレッド（Issue #2337）。分岐先と、閉じて開き直した同じスレッドで一覧が
   * 戻るかは確かめられていないため、外れたままとみなしてskill選択を続ける。
   */
  private readonly skillHiddenThreads = new Set<string>();

  protected override isSkillListHidden(entry: ChatPanel): boolean {
    const threadId = entry.session.threadId;
    return (
      entry.isSkillListHidden === true ||
      (threadId !== undefined && this.skillHiddenThreads.has(threadId))
    );
  }

  /** skill選択の設定。判定は外部のモデルを使うため、ローカルの会話では使わない（Issue #2422）。 */
  private skillSelectFor(entry: ChatPanel): SkillSelectSettings {
    return readSkillSelectConfig(
      this.conversationInferenceOf(entry) === 'cloud' &&
        this.reflexEnabledFor(entry) &&
        (!this.isLowResourceChat(entry) || this.isSkillListHidden(entry)),
    );
  }

  private async chooseCodexSkill(
    entry: ChatPanel,
    text: string,
    settings: SkillSelectSettings,
    signal: AbortSignal,
  ): Promise<CodexSkillSelection | null | undefined> {
    try {
      const response = await entry.connection.request('skills/list', { cwds: [entry.cwd] });
      if (signal.aborted) return null;
      if (response.error !== undefined) throw new Error(response.error.message);
      const { skills, warnings } = parseSkillsList(response.result, extensionPluginRoots());
      const explicit = findExplicitCodexSkill(text, skills);
      if (explicit) return explicit;
      const candidates = toSkillCandidates(skills, true);
      if (candidates.length === 0 && warnings.length > 0) {
        throw new Error(`skill一覧を取得できませんでした: ${warnings[0]}`);
      }
      const selected = await chooseChatSkills(
        text,
        candidates,
        settings,
        reflexJudgeDeps(
          'codex',
          this.conversationInferenceOf(entry),
          readConfig().executablePath,
          (message) => this.log.warn(message),
          this.skillJudgingSignal(entry, signal),
        ),
        signal,
        (message) => entry.session.noteLocalEvent(`skillSelect:${Date.now()}`, message),
      );
      if (selected === null) return null;
      if (!selected.length) return undefined;
      return selected.flatMap(({ name, path }) => (path === undefined ? [] : [{ name, path }]));
    } catch (error) {
      if (settings.confirmBeforeSend) throw error;
      this.log.warn(`skill選択に失敗しました: ${error instanceof Error ? error.message : error}`);
      return undefined;
    }
  }

  /**
   * 候補を作る。
   *
   * 組込コマンドは出さない。app-serverへ送ってもただの文章になるため（実測で確認）、
   * 代わりに拡張機能側の擬似コマンドを先頭へ置く。
   *
   * スキルは app-server に聞く（無効化されたものを除け、プロジェクト側も解決済みで返る）。
   * 接続できない場合でもファイル由来の候補だけは出す。
   */
  private async loadCommands(): Promise<SlashCommand[]> {
    const fromFiles = await this.catalog.forCodex(this.codexHome, workspaceFolderPaths());
    try {
      await this.connection.ensureStarted();
      const response = await this.connection.request('skills/list', {
        cwd: currentWorkspaceFolder()?.uri.fsPath ?? this.codexHome,
      });
      return withPseudoCommands(
        CODEX_PSEUDO_COMMANDS,
        mergeCommands(fromFiles, readSkillsList(response.result)),
      );
    } catch (e) {
      this.log.warn(`スキル一覧を取得できませんでした: ${e instanceof Error ? e.message : e}`);
      return withPseudoCommands(CODEX_PSEUDO_COMMANDS, fromFiles);
    }
  }

  refreshSettings(): void {
    for (const entry of this.allPanels()) {
      this.postState(entry);
    }
  }

  /**
   * `BaseChatViewManager.allPanels`のオーバーライド。`thread/start`応答待ち
   * （`pendingStarts`）もここへ含める（Claude Codeには対応する概念が無い非対称。
   * `chatManagerBase.ts`のクラスJSDoc参照）。
   */
  protected override allPanels(): ChatPanel[] {
    return [...this.panels.values(), ...this.pendingStarts.values()];
  }

  /**
   * 統括ページからの脇道の質問が使っている、タブを持たないスレッド（Issue #1261）。
   *
   * `panels`と分ける理由は`runSideQuestion`のJSDoc参照（カンバンにも共有ファイルにも
   * 出さない）。通知と承認要求の宛先としてだけ引く。
   */
  private readonly sideQuestionEntries = new Map<string, ChatPanel>();

  private readonly fileJournals = new WeakMap<ChatPanel, FileRewindJournal>();
  private restoringFiles = false;

  /**
   * `source`は通知を送ってきた接続（`undefined`は既定のアカウント、文字列はプロファイルID）。
   * 別のアカウントの会話へは、threadIdが偶然一致しても渡さない。
   */
  private routeNotification(
    method: string,
    params: Record<string, unknown>,
    source: string | undefined,
  ): void {
    // プロファイルの使用率は、その接続の通知だけで更新する（既定のアカウントへは流さない）
    if (method === 'account/rateLimits/updated' && source !== undefined) {
      this.profileUsage.applyUpdate(source, params, Date.now());
      this.postProfileEntries(source);
    }
    this.applyAuthSignal(readAuthSignal(method, params), source);

    // account/rateLimits/updated のようなアカウント単位の通知は threadId を持たない。
    // スレッドで絞れないので、その接続の（開始待ちも含む）画面すべてへ配る。
    // 他のアカウントの利用枠を自分の会話の枠として見せない
    if (params['threadId'] === undefined) {
      for (const entry of this.allPanels().filter((e) => e.profileId === source)) {
        entry.session.applyNotification(method, params);
      }
      return;
    }

    // 共通画面は既定の接続だけと結び付いているので、プロファイルの通知では引かない
    const conversation =
      source === undefined ? this.conversations.owner(params['threadId']) : undefined;
    if (conversation) {
      conversation.notify(method, params);
      return;
    }
    const target = this.findNotificationTarget(params['threadId'], source);
    if (method === 'mcpServer/startupStatus/updated') {
      // MCPツールの可視性確認（design.md §16.21）専用の内部状態。会話には無関係なため
      // ChatSession.applyNotificationへは転送しない（`mcpStartupListeners`のJSDoc参照）
      const name = typeof params['name'] === 'string' ? params['name'] : '';
      const status = typeof params['status'] === 'string' ? params['status'] : '';
      for (const listener of target?.mcpStartupListeners ?? []) {
        listener(name, status);
      }
      return;
    }
    if (target && method === 'item/completed') {
      const item = params['item'] as Record<string, unknown> | undefined;
      if (
        item?.['type'] === 'fileChange' &&
        typeof item['id'] === 'string' &&
        item['status'] === 'completed' &&
        target.cwd
      ) {
        let journal = this.fileJournals.get(target);
        if (!journal) {
          journal = new FileRewindJournal();
          this.fileJournals.set(target, journal);
        }
        journal.capture(target.cwd, item['id'], readRewindChanges(item['changes']));
      }
    }
    target?.session.applyNotification(method, params);
  }

  private async routeServerRequest(
    request: ServerRequest,
    source: string | undefined,
  ): Promise<unknown> {
    const conversation =
      source === undefined ? this.conversations.owner(request.params['threadId']) : undefined;
    if (conversation) return conversation.requestApproval(request);
    // 別の接続の会話と一致しても渡さない（承認を誤って渡すと別アカウントの操作を許可してしまう）
    const target = this.findExactByThreadId(request.params['threadId'], source);
    if (target === undefined) {
      // 対応する画面が無い要求に「許可」を返してはいけない
      this.log.warn(`宛先不明の要求を拒否しました: ${request.method}`);
      const denial = defaultDenyResponse(request.method, request.params);
      if (denial === undefined) {
        // 応答の値を作れない要求。捏造せずエラーで相手を解放する
        throw new Error(`この拡張機能は ${request.method} に応答できません`);
      }
      return denial;
    }

    // タスク実行中のセッションなら、承認カードを出す前に自動判定へ回す（design.md §16.10の6）。
    // 判定そのもの（classifyApprovalRequest）はrunner.tsの責務で、ここは差し込み口を通すだけ。
    if (target.approvalHandler !== undefined) {
      const approval = describeApproval(request.id, request.method, request.params);
      if (approval !== undefined) {
        // 判定の入力は生の要求パラメータ（request.params）。表示用に整形済みのapprovalは
        // 種別・requestId・itemIdの参照にだけ使う（design.md §16.7）
        const result = await target.approvalHandler(approval, request.params);
        if (result.kind === 'auto') {
          this.log.info(`承認(自動判定): ${approval.kind} → ${result.decision}`);
          return buildApprovalResponse(approval.kind, result.decision, request.params);
        }
        // ask: 従来どおり承認カードを出して人を待つ
      }
    }
    if (
      request.method === SERVER_REQUEST_METHODS.elicitation &&
      target.mcpElicitationHandler?.(request.params)
    ) {
      this.log.info('MCP elicitationを自動許可しました');
      return { action: 'accept', content: {} };
    }
    return target.session.requestApproval(request);
  }

  /**
   * threadIdから画面を引く。`panels` に無ければ、開始待ちの中から**そのthreadIdを
   * 実際に記録しているエントリ**を探す（design.md §16.10の3）。
   *
   * threadIdの一致だけを宛先の根拠にする。「開始待ちが1件だけだから」という決め打ちは
   * しない。並列開始時に別タスク宛の承認要求を誤って渡すと、それは「別タスクの操作を
   * 勝手に許可する」事故になる。一致するものが無ければ宛先不明として `undefined`
   * （誤配送より安全な失敗）。サーバー要求（承認）の宛先はこちらだけを使う。
   */
  private findExactByThreadId(
    threadId: unknown,
    source: string | undefined,
  ): ChatPanel | undefined {
    if (typeof threadId !== 'string') {
      return undefined;
    }
    // 呼び出した接続の会話だけが宛先になれる。一致しても別の接続の会話なら宛先不明
    const sameSource = (entry: ChatPanel | undefined): ChatPanel | undefined =>
      entry !== undefined && entry.profileId === source ? entry : undefined;
    // 統括ページからの脇道の質問（Issue #1261）。`panels`に載せない代わりにここで引く
    const side = sameSource(this.sideQuestionEntries.get(threadId));
    if (side !== undefined) {
      return side;
    }
    const known = sameSource(this.panels.get(threadId));
    if (known !== undefined) {
      return known;
    }
    return this.pendingStarts.findByThreadId(threadId, (entry) =>
      entry.profileId === source ? entry.session.threadId : undefined,
    );
  }

  /**
   * 通知の宛先を引く。厳密な照合で見つからないときに限り、開始待ちが1件だけなら
   * それを宛先とする（`thread/start` の応答前に届いた通知の救済。§16.10の3）。
   *
   * この救済を承認要求へ広げてはいけない（F10-01）。開始待ちが1件であることは、
   * 未登録のthreadIdがその会話宛である証明にはならず、閉じた会話の遅延要求などを
   * 別会話の承認ハンドラーへ渡してしまう。取りこぼして困るのは通知だけで、
   * 要求は宛先不明として拒否すれば呼び出し元が解放される。
   */
  private findNotificationTarget(
    threadId: unknown,
    source: string | undefined,
  ): ChatPanel | undefined {
    const exact = this.findExactByThreadId(threadId, source);
    if (exact !== undefined) {
      return exact;
    }
    if (typeof threadId !== 'string') {
      return undefined;
    }
    // 2件以上あるときは諦める（取りこぼしより誤配送のほうが重い。§16.10の3）。
    // 数えるのは同じ接続の開始待ちだけ
    const pending = this.pendingStarts.values().filter((e) => e.profileId === source);
    return pending.length === 1 ? pending[0] : undefined;
  }

  private reportError(e: unknown, displayMessage?: string): void {
    const message = e instanceof Error ? e.message : String(e);
    this.log.error(`Codex画面: ${message}`);
    void vscode.window.showErrorMessage(`Codex: ${displayMessage ?? message}`);
  }

  /**
   * `BaseChatViewManager.dispose`の拡張フック。全スレッドで共有する`AppServerConnection`
   * を解放する（Claude Codeはセッションごとに別プロセスのため対応する処理が無い）。
   */
  protected override onDispose(): void {
    this.advisorStore.closeAll('shutdown');
    this.handoffDrafts.clear();
    // 閉じる途中に新しい会話の準備が済まないよう、先に印を立ててから全部閉じる
    this.shuttingDown = true;
    this.conversations.disconnect();
    this.connection.dispose();
    for (const id of [...this.profileConnections.keys()]) {
      this.closeConnection(id);
    }
  }
}

export type { ChatState };

/**
 * タブ名を決める。**優先順位は「オーケストレータが指定した名前 > Codexが付ける名前 >
 * 最初の指示」**（Issue #599）。
 *
 * Codexが会話内容から付ける名前を優先するが、それが届くまでは最初の指示から作る。
 * 名前が付かないまま会話が進むと、どのタブが何の話か判らなくなるため。
 *
 * `pinnedName`を最優先にするのは、**ワークフローが並列に開いたタスクを見分けるため**。
 * これが無いと、`openTaskSession`が渡したタブ名は初回表示の一瞬しか生き残らず、
 * 最初のターンが終わった時点でCodexの要約名に置き換わる。
 *
 * 空白のみの名前を弾く（`.trim()`）のは`claudeChatView.ts`の`deriveTitle`と揃える
 * （Issue #599。それまでこちら側だけ`state.name !== ''`で、空白だけのタブ名になりえた。
 * design.md §16.41が「差の意図は未検証」としていたもの）。
 */
export function deriveTitle(state: ChatState, pinnedName?: string): string | undefined {
  if (pinnedName !== undefined && pinnedName.trim() !== '') {
    return pinnedName;
  }
  if (state.name !== undefined && state.name.trim() !== '') {
    return `Codex: ${state.name}`;
  }
  const first = state.items.find((i) => i.kind === 'userMessage' && i.text.trim() !== '');
  if (first === undefined) {
    return undefined;
  }
  return `Codex: ${summarize(first.text, 32)}`;
}

/** ファイル由来とAPI由来を混ぜる。同じ名前はAPI側の説明を優先する。 */
function mergeCommands(fromFiles: SlashCommand[], fromApi: SlashCommand[]): SlashCommand[] {
  const byName = new Map(fromFiles.map((c) => [c.name, c]));
  for (const command of fromApi) {
    byName.set(command.name, command);
  }
  return [...byName.values()];
}

/**
 * 画面から返ってきた回答を読む。
 *
 * Webviewからの値は信用せず、型が合わないものは落とす。中身を作らずに落とすことで、
 * 壊れた回答をapp-serverへ流さない。
 */
function readSubmission(raw: unknown): PromptSubmission | undefined {
  const submission =
    typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const action = submission['action'];
  if (action !== 'submit' && action !== 'decline' && action !== 'cancel') {
    return undefined;
  }
  const rawValues =
    typeof submission['values'] === 'object' && submission['values'] !== null
      ? (submission['values'] as Record<string, unknown>)
      : {};
  const values: Array<[string, string[]]> = [];
  for (const [id, value] of Object.entries(rawValues)) {
    if (Array.isArray(value)) {
      values.push([id, value.filter((v): v is string => typeof v === 'string')]);
    }
  }
  // 項目名はMCPサーバが決める。`values[id] = ...` だと `__proto__` で回答が消える
  return { action, values: Object.fromEntries(values) };
}

/**
 * 会話ごとのメッセージング用MCPを`mcp_servers`へ載せる形（Issue #1305）。WebGPTとの議論の
 * ツール（Issue #2051）は利用者の確認を待つため、ツールの時間切れを既定より長くする。
 */
function messagingMcpServers(url: string): Record<string, unknown> {
  return {
    [MESSAGING_MCP_SERVER_NAME]: {
      url,
      type: 'streamable_http',
      tool_timeout_sec: SESSION_MESSAGING_TOOL_TIMEOUT_SEC,
    },
  };
}
