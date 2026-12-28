import { FileUndo, asSentence, undoNote } from '../restore/files';
import type { RestoreBranching } from '../restore/restorer';
import type { TakeoverRef } from '../takeover/owners';
import type { TakeoverSuccessor } from '../takeover/transfer';
import { readClaudeChildItems } from '../claude/childTranscript';
import type { ChildItemsRead } from '../provider/childHistory';
import { ADVISOR_SERVER, advisorEnabled, openAdvisor, type Advisor } from '../advisor/advisor';
import { autoMcpEnabled, OnDemandMcp } from './onDemandMcp';
import {
  ClaudeConversationRegistry,
  type ClaudeConversationHost,
} from '../claude/conversationRegistry';
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { join } from 'node:path';
import {
  buildWebGptDiscussionLoopPlan,
  buildWebGptDiscussionPrompt,
  buildWebGptMcpConfig,
  WEB_GPT_MCP_SERVER,
} from '../webGpt/discussion';
import { prepareAskQuestionDiscussion } from './askQuestionDiscussion';
import {
  prepareWebGptDiscussion,
  reportDiscussionError,
  type PrepareWebGptDiscussionOptions,
} from './webGptDiscussionCommand';
import {
  chatPanelToolRequestHost,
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
import { isApprovalDecision } from '../appserver/approvals';
import type { OutputOffloadPort } from '../appserver/outputOffload';
import {
  isOpenableSearchUrl,
  lastNonEmptyAgentMessageText,
  type ChatState,
  type ChatUsage,
} from '../appserver/chatState';
import {
  buildExecutionRecordMarkdown,
  buildTranscriptMarkdown,
} from '../appserver/transcriptMarkdown';
import { isAskUserQuestionSelections } from '../claude/askUserQuestion';
import type { AskUserQuestionItem, AskUserQuestionSelections } from '../claude/askUserQuestion';
import { existsSync } from 'node:fs';
import { debugLogCandidates } from '../claude/cliLocator';
import { ensureProfileLayout, shareProjectMemory } from '../claude/profileLayout';
import { profileLoginCommand } from '../claude/authEnv';
import { typeLoginCommand } from './loginTerminal';
import {
  decideProfileLaunch,
  profileLaunchFromTranscript,
  readSettingsIfExists,
  readSettingsIfExistsSync,
  resolveProfileRef,
  resumeProfileOutcome,
  shouldNoteProfileAuthExpired,
  type TranscriptProfile,
} from './profileLaunch';
import type { ClaudeProfileStore } from '../claude/profileStore';
import { ProfileUsageProbes, type ProfileUsageView } from '../claude/profileUsageProbes';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import {
  createForkPointFinder,
  describeForkLaunchFailure,
  type ForkPoint,
} from '../claude/forkPoint';
import { isSessionId } from '../codex/argvBuilder';
import type { LaunchTarget } from '../codex/types';
import { SecondOpinionRegistry } from '../secondOpinion/run';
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
import { secondOpinionParentPortFor } from './secondOpinionParent';
import {
  capSideQuestionHistory,
  describeSideQuestionError,
  describeSyntheticSideQuestionResponse,
  finishedSideQuestionDisplay,
  pendingSideQuestionDisplay,
  progressSideQuestionDisplay,
} from '../claude/sideQuestion';
import type { SideQuestionHistoryEntry } from '../claude/control';
import {
  RESEARCH_ONLY_CLAUDE_ARGS,
  RESEARCH_ONLY_NO_SHELL_CLAUDE_ARGS,
} from '../claude/researchOnlyArgs';
import type { ClaudeSessionStore } from '../claude/sessionStore';
import { canShutdownIdle } from '../claude/idleShutdown';
import {
  ClaudeStreamSession,
  ControlTimeoutError,
  type ClaudeSpawnPort,
  type ForkLaunchOutcome,
  type ResumeOutcome,
  type ClaudeProfileLaunch,
  type ClaudeStreamOptions,
} from '../claude/streamSession';
import { ClaudeLocalSessions } from '../localInference/claudeSessions';
import {
  describeLocalLaunch,
  type LocalInferenceChoice,
  type LocalLaunch,
} from '../localInference/launch';
import { localModelRefOf, type LocalModelRef } from '../localInference/localSessions';
import type { LocalInferenceSessionStore } from '../localInference/sessionStore';
import { localModelSettings, withLocalInferenceProgress } from './localInferenceUi';
import { LOCAL_BLOCKED_MESSAGES, LOCAL_MODEL_FIXED_MESSAGE } from '../localInference/transferGuard';
import {
  looksLikeLocalModel,
  TranscriptModelScanner,
  type TranscriptModels,
} from '../localInference/transcriptModel';
import type { ConversationInference } from '../loop/headlessCli';
import { createTranscriptBuilder } from '../claude/transcript';
import { effortsFor, type ModelInfo } from '../codex/modelCatalog';
import { extractProfileRecommendation } from '../claude/profileRecommendation';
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
  readChatLimitAutoResumeEnabled,
  setChatLimitAutoResumeEnabled,
  setClaudeAutoSwitchEnabled,
  readReflexEnabled,
  setReflexEnabled,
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
  readChatLoopEngineeringConfig,
  readGoalDraftConfig,
  setChatLoopEngineeringEnabled,
  readLoopAdvisorConfig,
  setLoopAdvisorEnabled,
  readLoopDoneCheckConfig,
  readClaudeAutoSwitchConfig,
  readClaudeConfig,
  readClaudeSandboxExtraExcludedCommands,
  readConfig,
  readIdleShutdownMinutes,
  readLocalInferenceEndpoints,
  readWorkflowsConfig,
  workspaceFolderPaths,
} from '../config';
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
  buildAutoReplyAskUserQuestionPrompt,
  describeAutoReplyAttempt,
  describeAutoReplyStopReason,
  extractAutoReplyMessage,
  firstUserMessageText,
  hasReachedAutoReplyMaxTurns,
  isAutoReplyStop,
  parseAutoReplyAskUserQuestionResponse,
  shouldTriggerAutoReply,
  type AutoReplyStopReason,
} from '../chat/autoReply';
import {
  checkAutoReplyCompletion,
  checkAutoReplyDanger,
  describeAskUserQuestionSelections,
  judgeAutoReplyAskUserQuestion,
} from '../chat/autoReplyReflex';
import { reflexJudgeDeps, type ReflexJudgeDeps } from '../reflex/reflexJudge';
import type { UndoSwitch } from './autoModelRunner';
import { AUTO_MODEL_USAGE_MAX_AGE_MS } from './autoModel';
import {
  buildClaudeSkillPrompt,
  type SkillSelectSettings,
  shouldSelectSkill,
  toSkillCandidates,
} from '../reflex/skillSelect';
import { chooseChatSkills } from './chatSkillSelection';
import type { Logger } from '../log';
import type { FileSystemPort } from '../session/ports';
import type { AccountAutoSwitcher, LimitHit } from '../claude/accountAutoSwitch';
import { ClaudeUsageProbe, type ProbedSlots } from '../claude/usageProbe';
import { ClaudeSandboxProbe, claudeSandboxArgs, nodeSandboxProbePorts } from '../claude/sandbox';
import { CommandCatalog } from '../provider/commandCatalog';
import {
  CLAUDE_PSEUDO_COMMANDS,
  routePseudoCommand,
  trimmedArgsOrUndefined,
  withPseudoCommands,
  type PseudoCommandCall,
} from '../provider/pseudoCommands';
import type { SlashCommand } from '../provider/slashCommands';
import type { CapabilitiesView } from '../provider/capabilities';
import { AttachmentBox, type Attachment } from '../provider/attachments';
import { MESSAGING_MCP_SERVER_NAME } from '../orchestrator/messaging';
import type { ImageGenerationMcpHost } from '../webGpt/imageGenerationMcp';
import { terminateDescendants } from '../orchestrator/resourceSampler';
import type {
  SessionMessagingHost,
  SessionMessagingRegistration,
} from '../orchestrator/sessionMessagingHost';
import {
  SessionRecordMissingError,
  type ApprovalHandler,
  type TaskSession,
  type TaskSessionHost,
  type TaskSessionInput,
} from '../orchestrator/taskSession';
import {
  addAttachment,
  handleAttachmentSelection,
  confirmClaudeImport,
  confirmCompact,
  confirmDebugCommand,
  confirmRewindFiles,
  confirmRunShellCommand,
  confirmStopBackgroundTask,
  confirmUsageCreditsRequest,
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
  stoppedByUsageLimit,
} from './chatShared';
import { LimitAutoResume } from './limitAutoResume';
import type { FileMentionCatalog } from '../provider/fileMentions';
import { decoratePanelTitle, deriveSessionActivityState } from './sessionActivity';
import { buildSessionPanelTitle } from './sessionTitle';
import { routeInputMode, type InputModeCall } from '../provider/inputModes';
import { readPersistedThreadId } from './panelState';
import { buildItemsDelta, stripHostOnlyItems, stripHostOnlyState } from './stateDelta';
import {
  abortAsRejection,
  BaseChatViewManager,
  HELD_TASK_PANEL_NOTICE,
  INPUT_LOCKED_MESSAGE,
  type BaseChatPanel,
} from './chatManagerBase';
import type { CliSessionSettingChange, SessionSettingsDetail } from './sessionHub';
import { authorizeRoots, type SessionRoot } from '../session/rootGrants';
import { claudeRootArgs } from '../claude/rootArgs';
import { buildSettingModelOptions } from './sessionSettingsDetail';
import {
  advanceCompactionCount,
  buildHandoffPrompt,
  buildMilestonePrompt,
  chooseHandoffPrompt,
  isBareHandoffAttempt,
  handoffAttemptTexts,
  containsHandoffPrompt,
  detectHandoffMilestone,
  countCompactions,
  decideAutoHandoff,
  decideProbedHandoff,
  offersInsteadOfAutoHandoff,
  probeIsRedundantAfterOffer,
  deriveHandoffBaseName,
  invokedHandoffSkill,
  parseHandoffPrompt,
  endsWithUserQuestion,
  HANDOFF_PROMPT_DETECTED_REASON,
  buildHandoffSessionName,
  isWaitingOnlyForBackground,
  passesSafeBoundaryGate,
  safeBoundaryGate,
  safeBoundaryProbeKey,
  recentUserMessages,
  recentAssistantMessages,
  resolveGitBranch,
  resolveWithRetry,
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
  observedModelView,
  settleHandoffDestination,
  type HandoffDestination,
  type ObservedModelView,
} from './handoffModelVerify';
import { readTranscriptModel } from '../session/observedModelLog';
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
import { reportForkLink, reportWorkHistoryHandoff } from './workHistoryRecorder';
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
import { appendManualSendInstructions } from './prosCons';
import type { ReviewDeliveryResult } from './localReview';
import { createGoalLoopOptions } from './goalEvaluatorFactory';
import {
  advisorDisplay,
  advisorSkippedDisplay,
  createLoopAdvisorConfig,
} from './loopAdvisorFactory';
import { buildGoalDraftReply, planGoalDraft } from './goalDraftFactory';
import { claudeDefaultEffort, CLAUDE_EFFORTS, CLAUDE_PERMISSION_MODES } from '../claude/types';
import { removeClaudeTranscript } from '../claude/summaryTranscript';
import { SessionModelSettingsStore, type SessionModelSettings } from '../sessionModelSettings';
import {
  APPROVAL_LEVEL_CYCLE,
  claudePermissionModeForLevel,
  claudePermissionModeFromCli,
  isApprovalLevel,
  isUnsafeLevel,
  levelFromClaudePermissionMode,
} from '../provider/approvalLevel';
import { lowPrioritySpawn } from '../claude/lowPrioritySpawn';
import type { ClaudeConfig } from '../claude/types';
import type { MementoLike } from '../util/memento';
import { pinKeyFor, type PinnedSessionStore } from '../util/pinnedSessions';
import type {
  ClaudeEditableKey,
  ClaudeSettingsSnapshot,
  SettingsProvider,
} from './settingsProvider';
import type { ChatActivity } from './chatShared';

interface ClaudePanel extends BaseChatPanel {
  advisor?: Advisor | undefined;
  // `panel` / `loop` / `disposed` / `title` / `taskManaged` / `postTimer` /
  // `approvalResolvedListeners` / `notifiedApprovalRequestIds` は`BaseChatPanel`
  // （chatManagerBase.ts）が定義済み（issue #420、#410のフォローアップ）。ここでは
  // 基底の`ChatSessionLike`より狭い`ClaudeStreamSession`へ絞るため`session`だけ再宣言する
  session: ClaudeStreamSession;
  cwd: string;
  /** 会話の記録を読めず、CLIを起動していない理由（Issue #2824）。送信を断る。 */
  recordHold?: string | undefined;
  /** 送信前の添付画像。送るまでここに溜める。 */
  attachments: AttachmentBox;
  /**
   * タスク単位の設定。`ClaudeStreamSession` は起動時の引数で固定されるため、
   * Codexと違い送信のたびに読み直す必要は無いが、Plan modeを抜けるときの
   * 戻し先（`permissionMode`）だけはグローバル設定ではなくこちらを見る。
   */
  taskConfig: ClaudeConfig | undefined;
  /** 調べるだけの会話（Issue #2622）。承認方法を変えると変更が通るため、切り替えを受け付けない。 */
  researchOnly?: boolean;
  /** このセッションだけに適用するモデルとeffort（issue #844）。 */
  modelSettings: SessionModelSettings;
  /**
   * このタブの承認方法（Issue #1888）。タブを作った時点の既定値（タスク設定があればそちら、
   * 無ければ`claude.permissionMode`）から始め、タブでの変更はここだけを書き換える。起動と
   * 休止からの再開の起動引数、Plan modeを抜けるときの戻し先、引き継ぎ先の起動に使う。
   */
  permissionMode: string;
  /**
   * セカンドオピニオン（Issue #894）の重複起動判定に使うキー。タブごとに一意
   * （`chatView.ts`の`ChatPanel.secondOpinionKey`と同じ理由）。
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
  /** ループ停止検知に使う直前の値。 */
  wasLoopRunning: boolean;
  /** `setApprovalHandler` で差し込まれた自動判定。未設定なら従来通り必ず承認カードを出す。 */
  approvalHandler: ApprovalHandler | undefined;
  /**
   * `setPromptTransform` で差し込まれた本文変換。実際の送信直前に適用する
   * （design.md §16.4のテンプレート展開）。未設定ならそのまま送る。
   */
  promptTransform: ((text: string) => string) | undefined;
  /** `TaskSession.onStateChanged` のリスナー。 */
  stateListeners: Array<(state: ChatState) => void>;
  /** `TaskSession.onFinished` のリスナー。 */
  finishedListeners: Array<(reason: LoopStopReason, state: ChatState) => void>;
  /** 直近に`flushState`が送信した時刻（`STATE_POST_INTERVAL_MS`の間引き判定に使う）。 */
  lastPostAt?: number | undefined;
  /**
   * このタブで送った脇道の質問の履歴（issue #334、design.md §14.62）。
   *
   * `side_question` の `history` にそのまま渡す。本流の会話（`entry.session`の
   * transcript）とは別物で、このタブを閉じれば消える（拡張機能側にも永続化しない）。
   */
  sideQuestionHistory: SideQuestionHistoryEntry[];
  /** 使っていないタブのCLIを終了する予約（Issue #1808）。 */
  idleShutdownTimer: ReturnType<typeof setTimeout> | undefined;
  limitAutoResume: LimitAutoResume;
  /** 上限で止まったことに対し、アカウント切り替えを済ませた上限の識別子（Issue #1924）。同じ上限で繰り返さない。 */
  limitSwitchKey: string | undefined;
  /** 認証切れを案内したターンの完了番号（Issue #2427）。同じターンで繰り返さない。 */
  authNoticeSeq: number | undefined;
  /**
   * 自動引き継ぎ（Issue #1079）を既に始めたか。
   *
   * 閾値契機と`compact_boundary`契機のどちらが先に成立しても、1セッションにつき1回しか
   * 引き継がない（Issue #1079の確認点2）。引き継ぎ処理そのものが非同期で長いため、
   * 開始した時点で立てる。
   *
   * 立てる・戻すのは`requestHandoff`だけ（Issue #1746）。引き継げなかったときは戻す。
   */
  autoHandoffStarted: boolean;
  /**
   * 自動引き継ぎに失敗したターンの`ChatState.turnCompletionSeq`（Issue #1746）。
   *
   * 失敗して起動済みフラグを戻した後、同じターンの材料のまま再発火し続けないための目印。
   * `turnCompletionSeq`がこの値から進む（次のターンが終わる）まで自動引き継ぎを始めない。
   */
  autoHandoffFailedTurnSeq: number | undefined;
  /**
   * 自動引き継ぎを始めず、提案だけで止めたターンの`ChatState.turnCompletionSeq`（Issue #1947）。
   *
   * 同じターンの材料で状態が更新されるたびに提案を出し直さないための目印。
   */
  autoHandoffOfferedTurnSeq: number | undefined;
  /** 回答待ちのため自動引き継ぎを見送ったと知らせたターンの`turnCompletionSeq`（Issue #2727）。 */
  autoHandoffAwaitingTurnSeq: number | undefined;
  /** 利用者がまだ答えていない質問を含む応答のID（Issue #2727）。 */
  openQuestionId: string | undefined;
  /**
   * 直前に見た圧縮項目（`kind: 'contextCompaction'`）の件数。増えたら自動圧縮が
   * 走ったと判る。専用のイベントを`ChatState`へ足さずに済ませるため、項目を数える。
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
  /** 自動返信モード（Issue #1353）の「返信役」。開いていなければ`undefined`。 */
  autoReplyAgent: AutoReplyAgent | undefined;
  /**
   * 実行中の自動返信の1往復の印。無ければ`undefined`。完了検証・危険度ゲートのawait中は返信役の
   * `isBusy()`がfalseのため、その間に届いた別のターン完了で往復が並走しないよう、これで弾く
   * （Issue #1733）。送る直前に下ろす。
   */
  autoReplyTurnToken: symbol | undefined;
  /** 自動返信の往復回数。上限判定（`agent.chat.autoReply.maxTurns`）に使う。 */
  autoReplyTurnCount: number;
  /** 自動返信の応答履歴（停滞検出`detectStalledLoop`用）。 */
  autoReplyHistory: string[];
  /**
   * 自動返信のReflex判定（Issue #1435）の打ち切り。OFFにしたときとタブを閉じたときに
   * abortし、結果を捨てる判定のCLIを走らせ続けない。OFFにしたら作り直す。
   */
  autoReplyReflexAbort: AbortController;
  /**
   * 自動返信中に自動回答を試みているAskUserQuestionの要求idの集合（Issue #1353）。
   *
   * 返信役への問い合わせは非同期で、その間に同じ要求へ二重に問い合わせないための
   * ガード。回答できた・できなかったのいずれでも要求はここから外れる
   * （回答できれば`state.approvals`からも消える。できなければ人の回答を待つカードが残る）。
   */
  autoReplyAskUserQuestionInFlight: Set<string>;
}

/**
 * 画面下の設定行へ送る形（`ClaudeChatViewManager.buildSettingsPayload()`の戻り値、
 * issue #420レビュー指摘）。
 *
 * 以前は`Record<string, unknown>`を返しており、webview側（`chatScript.ts`）が読む
 * キー名の打ち間違いを型検査で拾えなかった。描画はCodex画面と同じスクリプトを使うが、
 * `ClaudeSettingsSnapshot`とはキー名が異なる（`effort`→`reasoningEffort`、
 * `permissionMode`→`approvalMode`）ため`SettingsSnapshot`とも一致しない、
 * Claude Code専用の形として定義する。
 */
interface ChatSettingsPayload {
  models: ClaudeSettingsSnapshot['models'];
  efforts: ClaudeSettingsSnapshot['efforts'];
  agents: ClaudeSettingsSnapshot['agents'];
  model: string;
  reasoningEffort: string;
  approvalMode: string;
  approvalLevel: string;
  agent: string;
  defaults: {
    /** `ClaudeDefaults`と同じく、settings.jsonに指定が無ければ`undefined`。 */
    model: string | undefined;
    reasoningEffort: string | undefined;
    approvalMode: string | undefined;
    /** Claude CodeにはCodexの`sandbox`に対応する設定が無いため常に`undefined`。 */
    sandbox: undefined;
    /**
     * エージェントの既定値はsettings.jsonから読んでいない（表示のみの用途に対して
     * 追跡コストが見合わないため）。「既定 (CLI側に指定なし)」とだけ出す
     */
    agent: undefined;
  };
  profile: string;
  /** CLIが通知した実測のmodel/effort（Issue #2016）。通知が無ければ`undefined`。 */
  observed: ObservedModelView | undefined;
  /** プロファイルの会話だけ。そのプロファイルの使用率（Issue #2427）。既定の会話では出さない。 */
  profileUsage?: ProfileUsageViewPayload | undefined;
}

/** 状態欄へ出すプロファイルの使用率。名前は外部由来なので1行化・切り詰め済み。 */
type ProfileUsageViewPayload = ProfileUsageView & { name: string };

const VIEW_TYPE = 'claude.chat';
const LABEL = 'Claude Code';
/** 最初のresult前の分岐を保存するmementoのキー（Issue #2209）。 */
const PENDING_FORKS_KEY = 'claude.pendingForks';

/**
 * 未確定の分岐の保存内容。`permissionMode`は元タブが開いていたときだけ入る。
 * `cut`は途中の発言からの分岐のときだけ入り、休止の後の再開・復元でも同じ位置で切って起動する。
 */
interface PendingForkRecord {
  sourceId: string;
  cwd: string;
  permissionMode?: string;
  cut?: ForkCut;
}

/**
 * 途中の発言からの分岐で切る位置（Issue #2210）。`resumeAt`はCLIへ渡す`--resume-session-at`の値
 * （対象の発言の`parentUuid`）、`targetUuid`は履歴の表示を切る対象の発言のid。
 */
interface ForkCut {
  targetUuid: string;
  resumeAt: string;
}

type TranscriptView = {
  items: ChatState['items'];
  todos: ChatState['todos'];
  todoHistory: ChatState['todoHistory'];
};

/**
 * 分岐先のタブに出す履歴。途中の発言からの分岐では対象の発言の手前までにする。TODOは対象より
 * 後の状態を含みうるため引き継がない。
 */
function cutTranscript(transcript: TranscriptView, cut: ForkCut | undefined): TranscriptView {
  if (cut === undefined) {
    return transcript;
  }
  const index = transcript.items.findIndex((item) => item.id === cut.targetUuid);
  return {
    items: index < 0 ? transcript.items : transcript.items.slice(0, index),
    todos: [],
    todoHistory: [],
  };
}

/** 分岐のときに入力欄へ戻す内容（対象の発言の本文と画像のdata URL）。 */
interface ComposerPrefill {
  text: string;
  images: string[];
}

/**
 * 対象の発言の本文と画像。transcriptから復元した発言は画像を持たない（表示用の解析が拾わない）
 * ので、本文だけになる。
 */
function composerPrefillOf(items: ChatState['items'], targetUuid: string): ComposerPrefill {
  const item = items.find((i) => i.id === targetUuid && i.kind === 'userMessage');
  return {
    text: item?.text ?? '',
    images: (item?.images ?? [])
      .map((image) => image.dataUrl)
      .filter((url): url is string => typeof url === 'string' && url !== ''),
  };
}

/**
 * 書き直しで、分岐先の起動の成否を待つ上限。CLIは最初の発言を受けるとすぐ`system/init`を返し、
 * 切る位置の誤りや古いCLIでは入力を待たずに終了する（実測、CLI 2.1.332）。上限まで何も
 * 届かなければ送れたものとして扱う（分岐先のタブは開いたままで、そこで続きを見られる）。
 */
const FORK_LAUNCH_WAIT_MS = 30_000;

/**
 * 会話とファイルをまとめて戻すとき、分岐先の起動の失敗を待つ時間（Issue #2429）。成功は最初の発言を
 * 送るまで分からない。これより後に届いた失敗でも、ファイルは元へ返す。
 */
const RESTORE_LAUNCH_WAIT_MS = 5_000;

/** 途中の発言で切れない理由。 */
const FORK_POINT_REFUSALS: Record<'beforeCompact' | 'notFound', string> = {
  beforeCompact: 'compactより前の発言からは分岐・修正できません',
  notFound: 'この発言を会話の記録（transcript）から見つけられないため分岐できません',
};

/** 分岐で切る位置。切れなければ、人に見せる理由。 */
type LocatedForkPoint =
  Extract<ForkPoint, { kind: 'cut' } | { kind: 'first' }> | { kind: 'refused'; reason: string };

/** 会話の記録を流し込んだ結果。`missing`は、記録が無いと確かめられたとき（Issue #2824）。 */
type TranscriptScan =
  | { kind: 'read' }
  | { kind: 'missing' }
  /** 記録はあるのに読めなかった。途中まで流し込んでいることがある。 */
  | { kind: 'unreadable'; reason: string }
  /** 読めないフォルダーがあって、記録が無いと言い切れない。 */
  | { kind: 'unsearchable'; reason: string };

function waitForkLaunch(succeeded: Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), FORK_LAUNCH_WAIT_MS);
  });
  return Promise.race([succeeded, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 保存値の`cut`を読む。mementoの中身は手で書き換えられうるので、起動引数になる`resumeAt`は
 * argvBuilderも検証するが、ここでも形を確かめて崩れていれば切らずに扱う。
 */
function readForkCut(value: unknown): ForkCut | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const targetUuid = record['targetUuid'];
  const resumeAt = record['resumeAt'];
  return typeof targetUuid === 'string' && typeof resumeAt === 'string' && isSessionId(resumeAt)
    ? { targetUuid, resumeAt }
    : undefined;
}

function forkTarget(sourceId: string, cut: ForkCut | undefined): LaunchTarget {
  return cut === undefined
    ? { kind: 'fork', sessionId: sourceId }
    : { kind: 'fork', sessionId: sourceId, resumeSessionAt: cut.resumeAt };
}
/** アカウントの使用率を見に行く周期。実際の取得間隔は`ClaudeUsageProbe`が決める（Issue #1924）。 */
const ACCOUNT_POLL_INTERVAL_MS = 2 * 60_000;
/** 切り替え直後の強制取得が失敗してから取り直すまでの待ち。取得権の再試行の間隔と揃える。 */
const USAGE_RETRY_DELAY_MS = 60_000;
/** モデルの自動選択で、切り替えの応答を待つ上限（Issue #2426）。 */
const AUTO_MODEL_SWITCH_TIMEOUT_MS = 10_000;
/** 上限でのアカウント切り替えを覚えておく時間。同じ上限で止まった別の会話が重ねて切り替えない。 */
const LIMIT_SWITCH_MEMO_MS = 10 * 60_000;

/**
 * Claude Codeチャットパネルの生成オプション（design.md §14.48、issue #287）。
 * `enableFindWidget: true` でCtrl+Fの検索窓を有効にする。オブジェクトの組み立てを
 * 関数として切り出すことで、`createWebviewPanel`（vscode本体のAPI）を実際に呼ばずとも
 * 内容をテストできるようにしている。
 */
export function buildClaudeChatPanelOptions(
  retainContextWhenHidden = false,
): vscode.WebviewPanelOptions & vscode.WebviewOptions {
  return { enableScripts: true, retainContextWhenHidden, enableFindWidget: true };
}

/** 行頭 `!` のシェルコマンド（issue #5）を入力するターミナルの名前。既存があれば使い回す。 */
const SHELL_COMMAND_TERMINAL_NAME = 'Agent Sessions: シェルコマンド入力';

/**
 * 行頭 `!` のシェルコマンド（issue #5）を統合ターミナルへ入力する。
 *
 * `controlPanelView.ts` の `openLoginTerminal` と同じ流儀で、**入力するだけで自動実行はしない**
 * （`sendText` の第2引数を `false` にする）。ユーザーが自分でEnterを押して初めて実行される。
 */
function openShellCommandTerminal(cwd: string, command: string): void {
  const existing = vscode.window.terminals.find((t) => t.name === SHELL_COMMAND_TERMINAL_NAME);
  const terminal =
    existing ?? vscode.window.createTerminal({ name: SHELL_COMMAND_TERMINAL_NAME, cwd });
  terminal.show();
  terminal.sendText(command, false);
}

/**
 * `TaskSessionInput` をClaude Codeの起動設定へ写す。`sandbox` はClaudeに概念が無いため使わない。
 * `agent` はタスクオーケストレーション（design.md §16）が扱う語彙に無いため常に空文字にする
 * （タスクは既定のエージェントで走る）。
 *
 * `input.mcp` が渡されていれば、タスク間メッセージング（design.md §16.21）専用のMCP
 * サーバを `--mcp-config` で渡す（実測。CLI 2.1.227で`{"mcpServers":{"<name>":{"type":
 * "http","url":...}}}`形式のJSON文字列を受け付け、`mcp_status`で`scope: "dynamic"`
 * として現れることを確認済み）。ここで組み立てる`additionalArgs`は拡張機能が完全に
 * 制御する値であり、`codex.additionalArgs`/`claude.additionalArgs`のような
 * ユーザー設定・YAMLの経路とは無関係（§16.16の信頼境界を壊さない。`TaskSessionConfig`
 * 自体に`additionalArgs`が無いことがそれを裏付ける）。
 */
function toClaudeConfig(
  input: TaskSessionInput,
  sandboxArgs: readonly string[],
  extraExcludedCommands: readonly string[] = [],
): ClaudeConfig {
  return {
    model: input.config.model,
    effort: input.config.effort,
    permissionMode: input.researchOnly === true ? 'manual' : input.config.approvalMode,
    agent: '',
    additionalArgs: [
      ...(input.researchOnly !== true
        ? []
        : input.noShell === true
          ? RESEARCH_ONLY_NO_SHELL_CLAUDE_ARGS
          : RESEARCH_ONLY_CLAUDE_ARGS),
      ...(input.mcp !== undefined
        ? [
            '--mcp-config',
            JSON.stringify({
              mcpServers: { [MESSAGING_MCP_SERVER_NAME]: { type: 'http', url: input.mcp.url } },
            }),
          ]
        : []),
      ...sandboxArgs,
    ],
    ...(sandboxArgs.length > 0
      ? { sandboxBashGuard: true, sandboxExtraExcludedCommands: [...extraExcludedCommands] }
      : {}),
  };
}

/** 会話の記録を読めなかったことを知らせる文（Issue #2824）。 */
function describeUnreadableTranscript(reason: string): string {
  return `会話の記録を読めませんでした（${reason}）`;
}

/**
 * Claude Code画面。`claude` を stream-json で常駐させ、会話と承認を画面内で完結させる。
 *
 * 描画はCodex画面と同じHTML（`renderShell`）を使う。プロバイダごとの差は
 * このクラスとイベント正規化（streamJson.ts）に閉じている。`TaskSessionHost` を実装し、
 * オーケストレータ（`runner.ts`。次の依頼）がプロバイダを見ずにタスクを扱えるようにする
 * （design.md §16.10）。
 */
export class ClaudeChatViewManager
  extends BaseChatViewManager<ClaudePanel>
  implements TaskSessionHost
{
  registerConversations(host: ClaudeConversationHost, windowId: string): vscode.Disposable {
    // アカウント参照はこのウィンドウのClaude設定に対応する。パスや認証情報は渡さない。
    const registry = new ClaudeConversationRegistry(
      host,
      { windowId, environmentId: vscode.env.remoteName ?? 'local', accountRef: randomUUID() },
      async (cwd) => {
        const id = await this.openNew(cwd, undefined, undefined, true);
        return id ? this.panels.get(id)?.session : undefined;
      },
    );
    const track = (id: string) => {
      const entry = this.panels.get(id);
      if (
        entry &&
        !entry.disposed &&
        !entry.taskManaged &&
        entry.session.threadId === id &&
        // 外へ公開する会話に、ローカルの会話を含めない（Issue #2422）
        this.conversationInferenceFor(id) === 'cloud'
      ) {
        registry.track(entry.cwd, entry.session);
      }
    };
    const refresh = () => {
      for (const id of this.panels.keys()) track(id);
    };
    const roots = () => registry.updateRoots(workspaceFolderPaths());
    roots();
    refresh();
    return vscode.Disposable.from(
      this.onDidChangeState(({ threadId }) => track(threadId)),
      this.onDidChangePanels(refresh),
      vscode.workspace.onDidChangeWorkspaceFolders(roots),
      registry,
    );
  }

  private approvalWarned = false;
  /** 会話ごとの推論先の決定（Issue #2422）。 */
  private readonly local: ClaudeLocalSessions;

  private readonly catalog: CommandCatalog;
  private readonly usageProbe: ClaudeUsageProbe;
  private accountPollTimer: ReturnType<typeof setInterval> | undefined;
  /** 切り替え直後の強制取得が失敗したときの、1回きりの再試行（Issue #1957）。 */
  private usageRetryTimer: ReturnType<typeof setTimeout> | undefined;
  /** 直近に上限でアカウントを切り替えた上限の識別子と時刻。 */
  private lastLimitSwitch: { key: string; at: number } | undefined;
  /** Claude CLIのsandboxを使えるかの確認（Issue #1541）。拡張ホストの間、結果を共有する。 */
  private readonly sandboxProbe: ClaudeSandboxProbe;
  /** プロファイルの保存先（Issue #2427）。`setProfileStore`で渡すまで、プロファイルは使えない。 */
  private profileStore: ClaudeProfileStore | undefined;
  /** プロファイルIDから表示名（Issue #2427）。resumeの通知と設定欄の表示に使う。 */
  private readonly profileNames = new Map<string, string>();
  /** プロファイルIDから、そのプロファイルの会話のCLIが返したモデル一覧（Issue #2427）。 */
  private readonly profileModels = new Map<string, ModelInfo[]>();
  /** プロファイルごとの使用率の計測（Issue #2427）。`setProfileStore`で作る。 */
  private profileUsage: ProfileUsageProbes | undefined;
  private commands: SlashCommand[] | undefined;
  /** セカンドオピニオン（Issue #894）の実行中管理。親セッションごとに1本へ絞る。 */
  private readonly secondOpinionRegistry = new SecondOpinionRegistry();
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
  /**
   * セカンドオピニオンの依頼先となるホスト。会話と同じCLI（Claude Code。Issue #2923）。
   *
   * 統合テストから差し替えられるよう、`extension.ts` が組み立て時に注入する。
   */
  private secondOpinionHost: TaskSessionHost | undefined;
  private secondOpinionPeerHost: TaskSessionHost | undefined;

  constructor(
    private readonly claudePath: () => string,
    private readonly fs: FileSystemPort,
    /** `@` のファイル候補。Codex画面と同じカタログを使い回す。 */
    private readonly mentions: FileMentionCatalog,
    private readonly claudeHome: string,
    private readonly store: ClaudeSessionStore,
    private readonly settings: SettingsProvider,
    private readonly log: Logger,
    private readonly onActivity: (activity: ChatActivity) => void = () => undefined,
    /** 制限の状態が更新されたときに知らせる。ステータスバーの表示に使う。 */
    private readonly onUsage: (usage: ChatUsage) => void = () => undefined,
    /**
     * このsessionIdがタスク（オーケストレータ）管理下かどうか。既定は常に`false`
     * （従来通り全セッションを汎用復元の対象にする）。`true`を返すセッションは
     * `restorePanel` の対象から外す（design.md §16.10の7）。
     */
    private readonly isTaskManagedThread: (sessionId: string) => boolean = () => false,
    /**
     * `claude` プロセスの起こし方（統合テストの差し替え口。Issue #186）。セッションを
     * 作るたびに読み直すので、`activate()` が終わった後からでも差し替えられる。
     * `undefined` を返す間は `ClaudeStreamSession` の既定（実際に起動する）が使われる。
     */
    private readonly resolveSpawn: () => ClaudeSpawnPort | undefined = () => undefined,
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
    /** アカウントの自動切り替え（Issue #1924）。渡さなければ使用率を記録せず、切り替えもしない。 */
    private readonly accounts?: AccountAutoSwitcher,
    /** `/usage`から5時間枠と週次を読めたときの受け取り先（Issue #2174。Mission Controlの見込み用）。 */
    onUsageSlots?: (probed: ProbedSlots | undefined) => void,
    /** 最初のresult前の分岐（分岐先id → 元id・cwd）の保存先（Issue #2209）。無ければ保存しない。 */
    private readonly pendingForks?: MementoLike,
    private readonly limitResumeStore?: MementoLike,
  ) {
    super(pinnedSessions, 'claude');
    this.local = new ClaudeLocalSessions({
      endpoints: () => readLocalInferenceEndpoints().endpoints,
      configDir: claudeHome,
    });
    this.catalog = new CommandCatalog(fs);
    // 取得結果をウィンドウ間で共有し、`claude`の起動を全ウィンドウで間引く（Issue #1809）
    this.usageProbe = new ClaudeUsageProbe(
      claudePath,
      log,
      globalStorageDir,
      accounts,
      onUsageSlots,
    );
    if (accounts !== undefined) {
      this.startAccountPolling();
    }
    this.sandboxProbe = new ClaudeSandboxProbe(nodeSandboxProbePorts(claudePath), log);
  }

  override setLocalInferenceSessions(store: LocalInferenceSessionStore): void {
    super.setLocalInferenceSessions(store);
    this.local.setStore(store);
  }

  /** 会話の内容を、別のモデルへ見せてはならないか。記録を失った会話も含めて判定する。 */
  mustStayLocal(sessionId: string): boolean {
    return this.local.mustStayLocal(sessionId);
  }

  protected override conversationInferenceFor(
    sessionId: string | undefined,
  ): ConversationInference {
    return sessionId !== undefined && this.local.mustStayLocal(sessionId) ? 'local' : 'cloud';
  }

  /** 会話の設定欄に出す、ローカルの推論先の名前。外部のモデルの会話なら`undefined`。 */
  private localInferenceLabel(entry: ClaudePanel): string | undefined {
    if (!this.isModelFixed(entry)) {
      return undefined;
    }
    const endpoint = entry.session.localLaunch?.endpoint;
    return endpoint === undefined ? '未確認' : `${endpoint.label}（${endpoint.baseUrl}）`;
  }

  /** 会話の設定欄で、読み込みの状態を調べるモデル（Issue #2436）。 */
  protected override localModelRef(entry: ClaudePanel): LocalModelRef | undefined {
    const id = [...this.panels.entries()].find(([, candidate]) => candidate === entry)?.[0];
    return localModelRefOf(
      entry.session.localLaunch,
      id === undefined ? undefined : this.local.selectionOf(id),
    );
  }

  /** 途中でモデルとeffortを変えさせない会話か。起動時に決めた推論先とモデルで動く（Issue #2422）。 */
  private isModelFixed(entry: ClaudePanel): boolean {
    const id = [...this.panels.entries()].find(([, candidate]) => candidate === entry)?.[0];
    return (
      entry.localHold !== undefined ||
      entry.session.localLaunch !== undefined ||
      (id !== undefined && this.local.selectionOf(id) !== undefined)
    );
  }

  /** ローカルの会話の届く先を、会話へ残す（Issue #2422）。 */
  private noteLocalLaunch(entry: ClaudePanel, launch: LocalLaunch): void {
    entry.session.noteLocalEvent(`local-inference:${randomUUID()}`, describeLocalLaunch(launch));
  }

  /**
   * 既にある会話を、推論先を照合してから起動する（Issue #2422）。照合できなければCLIを起動せず、
   * 履歴だけを出して送信を断る。
   */
  private async startExisting(
    entry: ClaudePanel,
    sessionId: string,
    options: Omit<ClaudeStreamOptions, 'config'>,
    history: TranscriptModels,
  ): Promise<void> {
    if (this.local.selectionOf(sessionId) !== undefined) {
      // モデルの読み込みを待つことがあるため、先に履歴を出しておく
      entry.localHold = 'ローカルの推論先を確かめています。終わってから送ってください';
      entry.session.showReadOnly(sessionId, options);
      entry.session.noteLocalEvent('local-inference-check', 'ローカルの推論先を確かめています');
    }
    const prepared = await this.local.prepareExisting(sessionId, history);
    if (entry.disposed) {
      return;
    }
    if (!prepared.ok) {
      this.holdUnverified(entry, sessionId, options, history, prepared);
      return;
    }
    entry.localHold = undefined;
    if (prepared.launch !== undefined) {
      entry.modelSettings = localModelSettings(prepared.launch);
    }
    try {
      entry.session.start({ ...options, config: this.configFor(entry) });
    } catch (e) {
      if (prepared.launch === undefined) {
        throw e;
      }
      // 照合の後に登録が変わった、送り先を変えうる起動引数があるなど、起動の関門が断った
      const message = e instanceof Error ? e.message : String(e);
      this.holdUnverified(entry, sessionId, options, history, { message, suspected: false });
      return;
    }
    if (prepared.launch !== undefined) {
      this.noteLocalLaunch(entry, prepared.launch);
    }
  }

  /**
   * `sourceId`の記録を読んで、既にある会話を起動する。記録があるのに読めなければ、空の会話として
   * 開かず、CLIを起動せずに理由とやり直す手段を出す（Issue #2824）。
   */
  private async startFromTranscript(
    entry: ClaudePanel,
    sessionId: string,
    sourceId: string,
    optionsOf: (
      transcript: Awaited<ReturnType<ClaudeChatViewManager['readTranscript']>>,
    ) => Omit<ClaudeStreamOptions, 'config'> | Promise<Omit<ClaudeStreamOptions, 'config'>>,
  ): Promise<void> {
    const transcript = await this.readTranscript(sourceId);
    const options = await optionsOf(transcript);
    if (entry.disposed) {
      return;
    }
    if (transcript.readError === undefined) {
      entry.recordHold = undefined;
      await this.startExisting(entry, sessionId, options, transcript.models);
      if (!entry.disposed) {
        this.noteUnreadableTranscript(entry, transcript.searchError);
      }
      return;
    }
    const message = describeUnreadableTranscript(transcript.readError);
    // 始まる前の分岐は自分の記録が無く、タブを閉じると履歴から開き直せない
    const reopen =
      sourceId === sessionId
        ? 'このタブを閉じてから開き直してください'
        : 'タブを閉じずに「Developer: Reload Window」を実行してください';
    entry.recordHold = message;
    entry.session.showReadOnly(sessionId, options);
    entry.session.noteLocalEvent(
      `transcript-unreadable:${randomUUID()}`,
      `${message}。送信はできません。記録を読める状態にして、${reopen}`,
    );
    this.log.warn(message);
    const action = 'もう一度読み込む';
    void vscode.window
      .showWarningMessage(`Claude Code: ${message}`, action)
      .then(async (choice) => {
        if (choice === action && !entry.disposed) {
          await this.startFromTranscript(entry, sessionId, sourceId, optionsOf);
        }
      })
      .then(undefined, (e: unknown) => this.reportError(e));
  }

  /** 記録を読めなかったことを会話へ残す（Issue #2824）。読めていれば何もしない。 */
  private noteUnreadableTranscript(entry: ClaudePanel, readError: string | undefined): void {
    if (readError === undefined) {
      return;
    }
    const message = describeUnreadableTranscript(readError);
    this.log.warn(message);
    entry.session.noteLocalEvent(`transcript-unreadable:${randomUUID()}`, message);
  }

  /** 推論先を照合できなかった会話を表示だけにし、やり直す手段を出す（Issue #2422）。 */
  private holdUnverified(
    entry: ClaudePanel,
    sessionId: string,
    options: Omit<ClaudeStreamOptions, 'config'>,
    history: TranscriptModels,
    refused: { message: string; suspected: boolean },
  ): void {
    entry.localHold = refused.message;
    entry.session.showReadOnly(sessionId, options);
    entry.session.noteLocalEvent(
      `local-inference-hold:${randomUUID()}`,
      `${refused.message}。送信はできません。このタブを開き直すと、もう一度確かめます`,
    );
    this.log.warn(`ローカルの推論先を確かめられません: ${refused.message}`);
    const action = refused.suspected ? '外部のモデルで開く' : 'もう一度確かめる';
    void vscode.window
      .showWarningMessage(`Claude Code: ${refused.message}`, action)
      .then(async (choice) => {
        if (choice !== action || entry.disposed) {
          return;
        }
        if (refused.suspected) {
          // 1回の操作で会話の内容が外部へ出ないよう、送られることを示してもう一度確かめる
          const confirmed = await vscode.window.showWarningMessage(
            'この会話を外部のモデルで開きますか？',
            {
              modal: true,
              detail:
                'ローカルのモデルと交わした可能性のある会話です。開いて送信すると、これまでの履歴もAnthropicへ送られます。',
            },
            action,
          );
          if (confirmed !== action || entry.disposed) {
            return;
          }
          this.local.allowCloud(sessionId);
          if (looksLikeLocalModel(entry.modelSettings.model)) {
            // 保存済みのローカルのモデル名のままでは、外部では動かない
            entry.modelSettings = this.initialModelSettings();
          }
        }
        await this.startExisting(entry, sessionId, options, history);
      })
      .then(undefined, (e: unknown) => this.reportError(e));
  }

  /**
   * 開きかけたローカルの会話を起動の関門が断ったとき、空のタブを残さず理由を知らせる
   * （Issue #2422）。クラウドの会話の例外は、これまでどおり呼び出し元へ渡す。
   */
  private abandonLocalLaunch(entry: ClaudePanel, local: LocalLaunch | undefined, e: unknown): void {
    if (local === undefined) {
      throw e;
    }
    this.teardown(entry);
    this.reportError(e);
  }

  /**
   * 今の会話を引き継ぐ新しい会話の推論先（Issue #2422）。ローカルの会話は、同じ接続先・同じ中身の
   * モデルを照合し直して引き継ぐ。`ok`が`false`なら新しい会話を開いてはならない。
   */
  private async successorInference(
    entry: ClaudePanel,
    notifyFailure = true,
  ): Promise<{ ok: true; launch?: LocalLaunch } | { ok: false }> {
    const id = [...this.panels.entries()].find(([, v]) => v === entry)?.[0];
    const selection = id === undefined ? undefined : this.local.selectionOf(id);
    let message: string;
    if (entry.recordHold !== undefined) {
      message = `${entry.recordHold}。新しい会話へ引き継げません`;
    } else if (selection !== undefined) {
      const result = await withLocalInferenceProgress((signal) =>
        this.local.prepare(selection, selection.modelDigest, signal),
      );
      if (result.ok) {
        return result;
      }
      message = result.message;
    } else if (entry.localHold !== undefined || (id !== undefined && this.local.isSuspected(id))) {
      message = 'ローカルの会話だったかを確認できないため、新しい会話へ引き継げません';
    } else {
      return { ok: true };
    }
    this.log.warn(message);
    if (notifyFailure) {
      void vscode.window.showErrorMessage(`Claude Code: ${message}`);
    }
    return { ok: false };
  }

  /** ローカルの推論先を選んで新しい会話を開く（Issue #2422）。照合に通らなければ開かない。 */
  async openNewLocal(
    cwd: string,
    choice: LocalInferenceChoice,
    config?: ClaudeConfig,
  ): Promise<string | undefined> {
    const result = await withLocalInferenceProgress((signal) =>
      this.local.prepare(choice, undefined, signal),
    );
    if (!result.ok) {
      this.log.warn(`ローカルの会話を開始できません: ${result.message}`);
      void vscode.window.showErrorMessage(`Claude Code: ${result.message}`);
      return undefined;
    }
    return this.openNew(
      cwd,
      config,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      result.launch,
    );
  }

  private initialModelSettings(
    taskConfig?: ClaudeConfig,
    sessionId?: string,
  ): SessionModelSettings {
    const stored =
      sessionId === undefined ? undefined : this.sessionSettings?.get('claude', sessionId);
    if (stored !== undefined) {
      return stored;
    }
    const config = taskConfig ?? readClaudeConfig().claude;
    return { model: config.model, effort: config.effort };
  }

  /**
   * 通常の会話へ見せるメッセージング用MCPサーバ（Issue #1305）。`extension.ts`が立てて渡す。
   * 渡されなければ従来どおりMCPサーバ無しで開く。
   */
  private sessionMessaging: SessionMessagingHost | undefined;
  /**
   * 会話1つに割り当てたメッセージング用MCPの登録。`configFor`が起動引数を組むときに読み、
   * タブを閉じたときに`onTeardown`が失効させる。
   */
  private readonly sessionMessagingRegistrations = new WeakMap<
    ClaudePanel,
    SessionMessagingRegistration
  >();

  /** 通常の会話へ見せるメッセージング用MCPサーバを配線する（Issue #1305）。 */
  setSessionMessaging(host: SessionMessagingHost | undefined): void {
    this.sessionMessaging = host;
  }

  /**
   * ChatGPT（Web）で画像を生成するMCPサーバ（Issue #1901）。設定が無効、または
   * サーバが未起動なら`undefined`を返す。`extension.ts`が渡す。
   */
  private imageGenerationMcp: () => ImageGenerationMcpHost | undefined = () => undefined;

  setImageGenerationMcp(host: () => ImageGenerationMcpHost | undefined): void {
    this.imageGenerationMcp = host;
  }

  private async registerAdvisor(entry: ClaudePanel, sessionId: string) {
    if (entry.taskManaged || !this.globalStorageDir) return;
    // 相談の先は外部のモデルなので、ローカルの会話には渡さない（Issue #2422）
    if (this.conversationInferenceFor(sessionId) === 'local') return;
    let revision = 0;
    entry.advisor = await openAdvisor(
      'claude',
      entry.cwd,
      () => {
        const state = entry.session.getState();
        if (
          entry.disposed ||
          !state.busy ||
          entry.loop.running ||
          state.threadId !== sessionId ||
          !entry.session.canConsult(ADVISOR_SERVER)
        )
          return;
        return {
          sessionId,
          revision,
          model: state.observedModel?.model ?? entry.modelSettings.model,
        };
      },
      () => entry.disposed,
    );
    if (entry.advisor) {
      entry.session.onAdvisorTurnEnd = () => {
        revision++;
        entry.advisor?.endTurn();
      };
    }
  }

  /**
   * この会話にメッセージング用MCPのURLを割り当て、宛先を束縛する（Issue #1305）。
   * **`session.start`より前に呼ぶ**——`configFor`が起動引数を組むときに読むため。
   *
   * タスク経路（`entry.taskManaged`）は`runner.ts`が立てたrun用のサーバを既に
   * `additionalArgs`へ持っているため何もしない。プリセットや引き継ぎで開いた会話は
   * `taskConfig`を持つが`taskManaged`ではなく、run用のサーバを持たないので登録する。Claude Codeのセッションidは起動前に
   * 決まる（`target.kind`が`new`でも`resume`でも呼び出し側が値を持っている）ので、
   * Codexと違って発行と束縛を同時に済ませられる。分岐（`fork`）はCLIが新しいidを振り、
   * 拡張機能側がそれを知る手段が無いため、呼び出し元がここを通らない。
   */
  private registerSessionMessaging(entry: ClaudePanel, sessionId: string): void {
    // ローカルの会話は、他の会話（外部のモデル）と内容をやり取りさせない（Issue #2422）
    if (entry.taskManaged || this.conversationInferenceFor(sessionId) === 'local') {
      return;
    }
    const registration = this.sessionMessaging?.register('claude', {
      // チャットの発話からWebGPTとの議論を始めるツール（Issue #2051）
      webGptDiscussion: (args) => this.webGptToolRequests.request(entry, args),
      // 新しい会話2つに議論させるツール（Issue #2622）
      debate: (request) => this.startDebateFromTool(entry, request),
      // エージェントが自分のmodel/effortを変えるツール（Issue #2053）
      sessionProfile: (args) => this.setSessionProfileFromTool(entry, args),
      // ロードマップのオーケストレータモードを起動するツール（Issue #2070）
      startRoadmapOrchestrator: (args) => this.startRoadmapOrchestratorFromTool(entry, args),
    });
    if (registration === undefined) {
      return;
    }
    // 同じ会話に二度割り当てられた場合、古いURLはもう誰も使わない。失効させておかないと
    // サーバ側の表に残り続ける
    this.sessionMessagingRegistrations.get(entry)?.dispose();
    registration.bind(sessionId);
    this.sessionMessagingRegistrations.set(entry, registration);
  }

  /**
   * 完了宣言の検証（issue #1447）の設定を組み立てる。設定で無効なら`undefined`を返す。
   * 判定の結果は`entry`の会話へ1行残す。
   */
  private buildLoopDoneCheck(entry: ClaudePanel): LoopDoneCheckConfig | undefined {
    return createLoopDoneCheckConfig(
      readLoopDoneCheckConfig(this.reflexEnabledFor(entry)),
      reflexJudgeDeps(
        'claude',
        this.conversationInferenceOf(entry),
        this.claudePath(),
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
   * （issue #1450。`chatView.ts`側と同じ）
   */
  private withLoopDoneCheck(entry: ClaudePanel, plan: LoopPlan): LoopPlan {
    if (plan.condition === '' || plan.doneCheck !== undefined) {
      return plan;
    }
    const doneCheck = this.buildLoopDoneCheck(entry);
    return doneCheck === undefined ? plan : { ...plan, doneCheck };
  }

  private readonly autoMcp = new Map<ClaudePanel, OnDemandMcp>();

  private automaticServers(entry: ClaudePanel, args: readonly string[]): OnDemandMcp | undefined {
    // Called for each CLI launch, including resume after idle shutdown.
    try {
      this.autoMcp.get(entry)?.close();
      this.autoMcp.delete(entry);
      if (
        entry.disposed ||
        entry.taskManaged ||
        !this.globalStorageDir ||
        !autoMcpEnabled('claude')
      )
        return undefined;
      if (args.some((arg) => arg === '--strict-mcp-config' || arg.split('=')[0] === '--mcp-config'))
        return undefined;
      const session = OnDemandMcp.forClaude(this.globalStorageDir, entry.cwd, this.claudeHome);
      if (session) this.autoMcp.set(entry, session);
      return session;
    } catch (error) {
      this.log.warn(
        `自動MCPを準備できませんでした: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  async disconnectMcp(): Promise<void> {
    const session = this.active && this.autoMcp.get(this.active);
    if (!session) {
      void vscode.window.showInformationMessage('自動接続を使うClaude Code会話を開いてください');
      return;
    }
    try {
      await session.disconnect();
    } catch (error) {
      this.reportError(error);
    }
  }

  /**
   * 追加ルートの起動引数（Issue #2420）。実パスを起動の直前に再評価する。評価に失敗したとき
   * （フォルダの削除など）は、読取専用の保護を外したまま起動しないよう例外を投げる。
   */
  private rootArgsFor(entry: ClaudePanel): string[] {
    const roots = entry.roots ?? [];
    if (roots.length === 0) {
      return [];
    }
    const authorized = authorizeRoots(roots, entry.cwd);
    if (!authorized.ok) {
      throw new Error(`追加したリポジトリを使えません: ${authorized.reason}`);
    }
    return claudeRootArgs(authorized.grants);
  }

  /** Global設定のうちモデルとeffortと承認方法を、このセッションの値で上書きする。 */
  private configFor(entry: ClaudePanel): ClaudeConfig {
    const config = entry.taskConfig ?? readClaudeConfig().claude;
    // 他のセッションと話すためのMCPサーバ（Issue #1305）。タスク経路の`toClaudeConfig`と
    // 同じく`--mcp-config`で渡す。ここで足す値は拡張機能が完全に制御するもので、
    // 利用者設定由来の`config.additionalArgs`とは混ざらない（後ろへ足すだけ）
    const messaging = this.sessionMessagingRegistrations.get(entry);
    // 画像生成のMCPサーバ（Issue #1901）はタスクのセッションへは渡さない。URLのトークンが
    // プロセスの引数に載らないよう、設定ファイルのパスで渡す（Issue #1903）
    // 画像の指示はChatGPTへ届くため、ローカルの会話へも渡さない（Issue #2422）
    const imageConfigPath =
      entry.taskManaged || this.conversationInferenceOf(entry) === 'local'
        ? undefined
        : this.imageGenerationMcp()?.claudeConfigPath;
    // `--mcp-config`は複数の値（JSON文字列とファイルパス）を1つのフラグで受け取れる。
    // 可変長のため、後ろに別の引数が続くとそれも設定として読まれる。`additionalArgs`の
    // 末尾に足すこの形に頼っており、後ろへ他の引数を足さないこと（`argvBuilder.ts`も参照）。
    // メッセージングも設定ファイルで渡す。書けなかったときだけURLを直接渡す（Issue #1905）
    const automatic = this.automaticServers(entry, config.additionalArgs);
    const mcpConfigs = [
      ...(this.globalStorageDir ? (entry.advisor?.claudeConfig(this.globalStorageDir) ?? []) : []),
      ...(automatic ? [JSON.stringify({ mcpServers: automatic.servers })] : []),
      ...(messaging === undefined
        ? []
        : [
            messaging.claudeConfigPath ??
              JSON.stringify({
                mcpServers: { [MESSAGING_MCP_SERVER_NAME]: { type: 'http', url: messaging.url } },
              }),
          ]),
      ...(imageConfigPath === undefined ? [] : [imageConfigPath]),
    ];
    // 追加ルート（Issue #2420）。`--add-dir`は可変長なので`--mcp-config`より前に入れる。
    // 起動の直前に実パスを引き直し、リンクの付け替えや削除があれば追加しない
    const rootArgs = this.rootArgsFor(entry);
    const baseArgs = [...config.additionalArgs, ...rootArgs];
    return {
      ...config,
      ...(entry.takeoverReceiving === true ? { withoutTools: true } : {}),
      model: entry.modelSettings.model,
      effort: entry.modelSettings.effort,
      permissionMode: entry.permissionMode,
      additionalArgs:
        mcpConfigs.length === 0 ? baseArgs : [...baseArgs, '--mcp-config', ...mcpConfigs],
    };
  }

  /** 保存に失敗したときだけ`false`を返す（保存先が無く保存しなかった場合は`true`）。 */
  private async persistModelSettings(entry: ClaudePanel, sessionId?: string): Promise<boolean> {
    const id = sessionId ?? entry.session.threadId;
    if (id === undefined || this.sessionSettings === undefined) {
      return true;
    }
    try {
      await this.sessionSettings.set('claude', id, entry.modelSettings);
      return true;
    } catch (e) {
      this.log.warn(
        `セッションのモデル設定を保存できませんでした: ${e instanceof Error ? e.message : e}`,
      );
      return false;
    }
  }

  /**
   * 消費率を読み直す。
   *
   * `rate_limit_event` は割合を持たないため、`/usage` を別プロセスで叩いて補う。
   * 間隔を空けるのはProbe側の責務。
   */
  private async refreshUsage(): Promise<void> {
    const usage = await this.usageProbe.read();
    if (usage !== undefined) {
      this.onUsage(usage);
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
    entry: ClaudePanel,
    rawId: unknown,
    rawText: unknown,
  ): Promise<void> {
    const reply = await buildGoalDraftReply(rawId, rawText, {
      readSettings: readGoalDraftConfig,
      plan: (text) =>
        planGoalDraft(entry.cwd, text, 'claude', this.conversationInferenceOf(entry), this.log),
      logWarn: (message) => this.log.warn(message),
    });
    this.postLoopDraftReply(entry, reply);
  }

  /**
   * 入力欄の候補を送る。
   *
   * CLIが `initialize` の応答で使えるコマンドを全部返すため、そちらを優先する
   * （組込・ユーザー定義・プラグイン由来が揃っており、実在しないものは入らない）。
   * まだ届いていない、または取れなかった場合だけファイルを走査した一覧で代替する。
   */
  private async postCommands(entry: ClaudePanel): Promise<void> {
    if (entry.disposed || entry.panel === undefined) {
      return;
    }
    const commands = await this.listSlashCommands(entry);
    // 一覧を作る間にタブが閉じられうる（分岐先の起動に失敗したときなど、Issue #2210）
    void entry.panel?.webview.postMessage({ type: 'commands', commands });
  }

  /** 会話で使えるスキル・MCPサーバー・ツール・プラグイン（Issue #2404）。CLIが止まっていれば起動しない。 */
  protected override capabilitiesOf(entry: ClaudePanel): Promise<CapabilitiesView> {
    return entry.session.readCapabilities();
  }

  /**
   * 子（subagent）の会話を親のtranscriptの隣の記録から読む（Issue #2438）。本文はログへ出さない。
   */
  protected override async readChildItems(
    entry: ClaudePanel,
    childId: string,
  ): Promise<ChildItemsRead> {
    const sessionId = entry.session.threadId;
    if (sessionId === undefined) {
      return { ok: false, code: 'failed' };
    }
    try {
      const read = await readClaudeChildItems(
        { fs: this.fs, resolveTranscriptPath: (id) => this.store.resolveTranscriptPath(id) },
        sessionId,
        childId,
      );
      if (!read.ok) {
        this.log.warn('子（subagent）の記録を読めませんでした');
      }
      return read;
    } catch (e: unknown) {
      this.log.warn(
        `子（subagent）の記録の読み取りで例外が出ました（${e instanceof Error ? e.name : 'unknown'}）`,
      );
      return { ok: false, code: 'failed' };
    }
  }

  /** `/`の候補。タブの入力欄とMission Controlの補完（Issue #2158）が同じ一覧を使う。 */
  protected override async listSlashCommands(entry: ClaudePanel): Promise<SlashCommand[]> {
    const fromCli = entry.session.commands;
    const commands =
      fromCli.length > 0
        ? fromCli
        : (this.commands ??= await this.catalog.forClaude(this.claudeHome, workspaceFolderPaths()));
    // `/btw`（脇道の質問、issue #334）はCLIの一覧に無いため、拡張機能側で先頭へ足す
    return withPseudoCommands(CLAUDE_PSEUDO_COMMANDS, commands);
  }

  /** `@`の候補（Issue #2158）。 */
  protected override async listFileCandidates(
    entry: ClaudePanel,
    query: string,
  ): Promise<string[]> {
    return (await fileMentionCandidates(this.mentions, entry.cwd, query)) ?? [];
  }

  /**
   * Mission Controlの設定欄（Issue #2159）。承認レベルはこのタブだけの値（Issue #1888）。
   * fast modeはCLIが`initialize`で状態を返したときだけ出す（`state.fastMode`が無ければ使えない）。
   */
  protected override sessionSettingsOf(entry: ClaudePanel): SessionSettingsDetail {
    const state = entry.session.getState();
    const launched = entry.session.getProfile();
    const profileLabel = launched === undefined ? undefined : (launched.name ?? launched.id);
    return {
      model: entry.modelSettings.model,
      effort: entry.modelSettings.effort,
      models: buildSettingModelOptions(
        this.modelsFor(entry),
        entry.modelSettings.model,
        CLAUDE_EFFORTS,
      ),
      approvalLevel: this.buildSettingsPayload(entry).approvalLevel,
      approvalScope: 'session',
      planMode: state.planMode,
      fastMode: state.fastMode,
      editable: !entry.inputLock,
      roots:
        entry.taskConfig !== undefined || entry.taskManaged ? undefined : [...(entry.roots ?? [])],
      profile: profileLabel,
      localInference: this.localInferenceLabel(entry),
      localModel: this.localModelRef(entry),
    };
  }

  /**
   * タブの設定行（`config` / `approvalLevel` / `planMode` / `fastMode`の分岐）と同じ経路で
   * 変える（Issue #2159）。
   */
  protected override async applySessionSetting(
    entry: ClaudePanel,
    change: CliSessionSettingChange,
  ): Promise<string | undefined> {
    if ((change.setting === 'model' || change.setting === 'effort') && this.isModelFixed(entry)) {
      return LOCAL_MODEL_FIXED_MESSAGE;
    }
    switch (change.setting) {
      case 'model':
        await this.applyConfig(entry, 'model', change.value);
        return undefined;
      case 'effort':
        await this.applyConfig(entry, 'reasoningEffort', change.value);
        return undefined;
      case 'approvalLevel':
        await this.applyApprovalLevel(entry, change.value);
        // タブの値は同意の取り消し・作業中で全承認へ上げられなかったときに元へ戻る
        return entry.permissionMode === claudePermissionModeForLevel(change.value)
          ? undefined
          : '承認レベルは変わりませんでした（取り消された、またはタスクの設定・作業中で変えられません）';
      case 'planMode':
        this.noteUserAction(entry);
        entry.session.setPlanMode(change.value, entry.permissionMode);
        return undefined;
      case 'fastMode':
        this.noteUserAction(entry);
        entry.session.setFastMode(change.value);
        return undefined;
      case 'roots':
        return this.applyRoots(entry, change.value);
    }
  }

  /**
   * 追加ルートを変える（Issue #2420）。検証が通ったら値を替え、CLIを休止させる。次の送信の
   * `--resume`で新しい引数のまま起動する（アカウント切り替え後の`restartIdleSessions`と同じ経路）。
   * ターン中は休止できず、引数が古いままになるので拒否する。
   */
  private async applyRoots(
    entry: ClaudePanel,
    roots: readonly SessionRoot[],
  ): Promise<string | undefined> {
    if (entry.taskConfig !== undefined || entry.taskManaged) {
      return 'タスクの会話ではリポジトリを追加できません';
    }
    const authorized = authorizeRoots(roots, entry.cwd);
    if (!authorized.ok) {
      return authorized.reason;
    }
    if (
      authorized.grants.some((g) => g.access === 'read') &&
      readClaudeConfig().claude.additionalArgs.some((arg) => arg.startsWith('--settings'))
    ) {
      return '追加の起動引数に--settingsがあるため、読み取り専用のリポジトリを追加できません';
    }
    if (entry.session.pid !== undefined && !entry.session.idleForSuspend) {
      return '応答中はリポジトリを変えられません。終わってからやり直してください';
    }
    const previous = entry.roots;
    entry.roots = authorized.grants.length === 0 ? undefined : roots;
    try {
      await entry.session.suspend({ cwd: entry.cwd, config: () => this.configFor(entry) });
    } catch (e: unknown) {
      entry.roots = previous;
      return `CLIを休止できませんでした: ${e instanceof Error ? e.message : String(e)}`;
    }
    return undefined;
  }

  /**
   * 画面下の設定行に出す現在値と選択肢を組み立てる（戻り値の形は`ChatSettingsPayload`参照）。
   *
   * 描画はCodex画面と同じスクリプトなので、Codex側のスナップショットと同じ形に整えて返す。
   * モデルの一覧は `initialize` の応答から取ったもの（取れなければエイリアス）。
   * `refreshSettings`・`flushState`の両方から呼ぶ（issue #420: 揃える前は`refreshSettings`
   * だけがこれを組み立てて送っており、`flushState`経由の更新には設定が乗らなかった）。
   */
  private buildSettingsPayload(entry: ClaudePanel): ChatSettingsPayload {
    const snapshot = this.settings.claudeSnapshot();
    // 承認方法はこのタブのCLIが通知した値を正とする（Issue #1888）。全体の設定値を出すと、
    // 他のタブで変えた値が、変更の届いていないこのタブにも出てしまう。通知がまだ無い間・
    // 休止中・Plan mode中（戻し先を出す）はタブの値で代える
    const actual = entry.session.getState().permissionMode;
    const approvalMode =
      actual === undefined || actual === 'plan'
        ? entry.permissionMode
        : claudePermissionModeFromCli(actual);
    return {
      models: this.modelsFor(entry),
      efforts: effortsFor(this.modelsFor(entry), entry.modelSettings.model, CLAUDE_EFFORTS),
      agents: snapshot.agents,
      model: entry.modelSettings.model,
      reasoningEffort: entry.modelSettings.effort,
      approvalMode,
      approvalLevel: levelFromClaudePermissionMode(approvalMode) ?? '',
      agent: snapshot.agent,
      defaults: {
        model: snapshot.defaults.model,
        reasoningEffort: snapshot.defaults.effort,
        approvalMode: snapshot.defaults.permissionMode,
        sandbox: undefined,
        // エージェントの既定値はsettings.jsonから読んでいない（表示のみの用途に対して
        // 追跡コストが見合わないため）。「既定 (CLI側に指定なし)」とだけ出す
        agent: undefined,
      },
      profile: '',
      // CLIが通知した実測値（Issue #2016）。選択欄は設定値のまま、入力欄の下に並べて出す
      observed: observedModelView(entry.modelSettings, entry.session.getState().observedModel),
      profileUsage: this.profileUsageViewOf(entry),
    };
  }

  /** プロファイルの会話の使用率（持っている値だけ。測るのは`refreshProfileUsage`）。 */
  private profileUsageViewOf(entry: ClaudePanel): ProfileUsageViewPayload | undefined {
    const id = entry.session.profileId;
    if (id === undefined || this.profileUsage === undefined) return undefined;
    const name = sanitizeInlineText(this.profileNames.get(id) ?? id, 40);
    return { ...this.profileUsage.peek(id), name };
  }

  /**
   * プロファイルの使用率を測り直し、終わったら状態欄を更新する（Issue #2427）。
   * 全体の使用量バーと自動切り替えには流さない。間隔の管理は計測器が持つ。
   */
  private refreshProfileUsage(entry: ClaudePanel): void {
    const id = entry.session.profileId;
    const probes = this.profileUsage;
    if (id === undefined || probes === undefined) return;
    void probes
      .read(id)
      .then(() => {
        if (!entry.disposed) this.refreshSettings(entry);
      })
      .catch((e: unknown) => {
        this.log.warn(
          `プロファイルの使用率を取得できません: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
  }

  refreshModelCatalog(): void {
    for (const entry of this.allPanels()) {
      this.refreshSettings(entry);
    }
  }

  /**
   * 画面下の設定行へ現在値と選択肢を送る。設定パネルでの変更など、人の操作へ即座に
   * 反映したい場面でだけ呼ぶ（`postState`の間引きを待たせない）。
   *
   * 会話項目は全量を送るが、`items`キーは付けない（`flushState`と違い、この経路は
   * 差し分ではなく全量なので不要）。そのため webview 側（`chatScript.ts`の
   * `window.addEventListener('message', ...)`）は`!data.items`の枝へ入り、
   * `apply(data.state)`だけを呼んで`mergedItems`（差し分の積み先）には触れない。
   * つまりここで送った内容はwebview側の差し分の基準には反映されない。
   *
   * **`entry.sentItems`をここで更新してはならない**（issue #420レビュー指摘、HIGH）。
   * 一度`entry.sentItems = state.items`と書いたところ、webview側は上記の理由で
   * 追随していないのに、ホスト側の基準だけが進んでしまい、次の`flushState`が
   * 送る差分を`mergeItems`（`chatScript.ts`側）が`total`の不一致で`undefined`と
   * 判定 → `stateFull`要求 → 全量再送、という往復を毎回生んだ（`ready`直後に
   * `entry.sentItems = undefined`へリセットした効果も、続けて呼ばれる
   * `refreshSettings`が誤って埋め戻すことで無効化されていた）。`entry.sentItems`は
   * 従来通り`flushState`だけが更新する。
   */
  private refreshSettings(entry: ClaudePanel): void {
    if (this.releasesHiddenWebview(entry)) {
      this.flushState(entry);
      return;
    }
    if (entry.disposed || entry.panel === undefined) {
      return;
    }
    const state = entry.session.getState();
    void entry.panel.webview.postMessage({
      type: 'state',
      state: {
        ...stripHostOnlyState(state),
        showCloseHint: this.shouldShowCloseHint(entry, state),
        // 描画に使わない項目を落としてから送る（issue #320）。Editツール由来の
        // `editReplace` を持つのはClaude Codeの会話項目だけなので、この経路が本命
        items: stripHostOnlyItems(state.items),
        loop: entry.loop.getStatus(),
        attachments: entry.attachments.snapshot(),
        composerSend: entry.composerSend,
        requestInstructions: this.requestInstructionView(entry),
        limitAutoResumeStatus: this.limitAutoResumeStatus(entry),
        // 差分の見出し行の操作（issue #291）をWebview側でも出し分けるための一覧。
        // 権威ある判定はホスト側（handleOpenDiffFile等）が行うため、ここは
        // ボタン表示のヒントに過ぎない
        workspaceRoots: workspaceFolderPaths(),
        settings: this.buildSettingsPayload(entry),
      },
    });
  }

  /**
   * 画面へ現在の状態だけを送る（設定は含めない）。ストリーミング中の細かい更新は
   * こちらを使い、設定込みの完全な状態は `refreshSettings` が担う
   * （既存の挙動をそのまま踏襲。webview側は届かないキーを前回の値のまま保つ）。
   *
   * 呼び出し元の`onSessionChange`はNDJSONイベント1件ごとに同期的に発火する
   * （`ClaudeStreamSession.receive`）。以前は間引きが無く、`state.items`全量を
   * イベントの頻度のまま構造化クローンで直列化していた（issue #356）。
   * `chatView.ts`の`postState`/`flushState`と同じ流儀で、最初の1件はすぐ送り、
   * 以降は`STATE_POST_INTERVAL_MS`ごとにまとめる。まとめた分は必ず最後に1回
   * 送る（送り漏らして古い画面が残らないようにする）。
   */
  private postState(entry: ClaudePanel): void {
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
   * 会話項目は差し分だけを`items`へ載せ、`state.items`は空で送る（issue #356、
   * `chatView.ts`の`flushState`と同じ流儀。`stripHostOnlyItems`相当の除去は
   * `buildItemsDelta`が内部で行う）。webview側は`chatScript.ts`の`mergeItems`
   * （実装は`stateDelta.ts`の`MERGE_ITEMS_SOURCE`）で積み直す。
   *
   * `settings`も`chatView.ts`の`flushState`と同じく毎回載せる（issue #420）。以前は
   * ここで設定を送らず、`onLoopStatus`が間引きを迂回する`refreshSettings`を別途呼ぶ
   * ことで設定の反映を担っていた。`onLoopStatus`をCodexと同じ`postState`（間引き済みの
   * このメソッド）呼び出しへ揃えたため、設定もここに乗せないとループ実行中の設定反映が
   * 抜け落ちる。
   */
  /**
   * ツール出力の退避先（issue #1325）。会話ごとに作り、`session.dispose()` で破棄される。
   */
  private createOutputOffload(): OutputOffloadPort | undefined {
    return createOutputOffloadPort(this.globalStorageDir, (message) => this.log.warn(message));
  }

  private flushState(entry: ClaudePanel): void {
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
        loop: entry.loop.getStatus(),
        attachments: entry.attachments.snapshot(),
        composerSend: entry.composerSend,
        requestInstructions: this.requestInstructionView(entry),
        limitAutoResumeStatus: this.limitAutoResumeStatus(entry),
        workspaceRoots: workspaceFolderPaths(),
        settings: this.buildSettingsPayload(entry),
      },
      items,
    });
  }

  /**
   * 統合テスト専用: webview（レンダラー側のJS）から届いたふりをしたメッセージを流し込む
   * （Issue #188、`ChatViewManager.simulateWebviewMessage`（`chatView.ts`）と同じ考え方）。
   *
   * 実VSCode上の統合テストでは、拡張機能ホスト側のコードから実際のwebview（別プロセスの
   * レンダラーで動くiframe）へJSを注入してボタンのクリックやEnterキーを再現する手段が無い。
   * `attachPanel` が `panel.webview.onDidReceiveMessage` に登録しているのと同じ
   * `handleMessage` を直接呼ぶ入口をここへ用意する。本番のwebviewが送るメッセージは
   * 形が同じであれば区別なく処理されるため、実際に通る経路（承認の決定・発言の送信・
   * 設定変更・巻き戻し・行頭 `!` の処理など）はここを通しても変わらない。呼び出し口は
   * `ChatTestApi.simulateClaudeWebviewMessage`（`extension.ts`）で、
   * `AGENT_SESSIONS_INTEGRATION_TEST=1` のときだけ公開される。
   *
   * `handleMessage` 自体は同期関数だが、内部で確認ダイアログなどの非同期処理を
   * fire-and-forget（`void this.compact(entry)` 等）で呼んでいる分岐がある。それらの
   * 完了を待つ必要があるテストは、呼び出し側で `waitFor`（`helpers/waitFor.ts`）を使うこと
   * （`chatCodexApprovals.test.ts` 等、既存のwebview経由テストと同じ流儀）。
   */
  async simulateWebviewMessage(sessionId: string, message: unknown): Promise<void> {
    const entry = this.panels.get(sessionId);
    if (entry === undefined) {
      throw new Error(`webviewへメッセージを送れませんでした（画面が見つからない）: ${sessionId}`);
    }
    this.handleMessage(entry, message);
  }

  /**
   * 新しい会話を開く。idは起動前に決まるため、開いた時点で履歴と紐づく。
   *
   * 呼び出し元がその後すぐ発言を送りたい場合（`handoffToNewSession`）のために、
   * 発行した`sessionId`を返す。開けなかった場合は`undefined`。
   */
  async openNew(
    cwd?: string,
    taskConfig?: ClaudeConfig,
    modelSettings?: SessionModelSettings,
    preserveFocus = false,
    targetViewColumn?: vscode.ViewColumn,
    permissionMode?: string,
    profile?: ClaudeProfileLaunch,
    /** 担当CLIの交代の後任として、ツールを持たせずに開く（Issue #2428）。起動の前に呼ぶ。 */
    onReceiving?: (sessionId: string) => void,
    /** ローカルの会話として開くときの、照合を終えた推論先（Issue #2422）。 */
    local?: LocalLaunch,
    /** 省リソースの会話の続きとして開く（Issue #2337）。 */
    isLowResource = false,
  ): Promise<string | undefined> {
    const folder = currentWorkspaceFolder();
    const targetCwd = cwd ?? folder?.uri.fsPath;
    if (targetCwd === undefined) {
      void vscode.window.showErrorMessage(
        'Claude Codeを開始するにはフォルダを開いてください（ファイル > フォルダーを開く）',
      );
      return undefined;
    }

    const sessionId = randomSessionId();
    if (local !== undefined) {
      try {
        // 画面や副次呼出しが会話を見る前に、ローカルの会話として記録する
        await this.local.adopt(sessionId, local);
      } catch (e) {
        this.reportError(e);
        return undefined;
      }
    }
    // `modelSettings` を渡す経路は引き継ぎ（Issue #1082）。CLIはmodel / effortを起動時の
    // argvで受け取るため、起動後に `entry.modelSettings` を書き換えても初回プロンプトには
    // 効かない。`buildEntry` へ渡して `configFor` が起動前に読む形にする。
    // 承認方法（`permissionMode`、Issue #1888）も同じ理由で起動前に渡す
    const entry = this.buildEntry(
      targetCwd,
      LABEL,
      false,
      taskConfig,
      undefined,
      local === undefined ? modelSettings : localModelSettings(local),
      false,
      permissionMode,
    );
    if (isLowResource) entry.isLowResource = true;
    entry.takeoverReceiving = onReceiving !== undefined;
    onReceiving?.(sessionId);
    this.showPanel(entry, preserveFocus, targetViewColumn);
    this.panels.set(sessionId, entry);
    this.saveLowResource(entry);
    // 起動引数を組む`configFor`より前に割り当てる（Issue #1305）
    if (advisorEnabled()) await this.registerAdvisor(entry, sessionId);
    if (entry.disposed) return;
    this.registerSessionMessaging(entry, sessionId);
    // 引き継ぎ元がプロファイルの会話なら、引き継ぎ先も同じプロファイルで起動する（Issue #2427）
    entry.session.setProfile(profile);
    // プロファイルの会話を開いた直後に1回測る（Issue #2427）
    this.refreshProfileUsage(entry);
    try {
      entry.session.start({
        cwd: targetCwd,
        target: { kind: 'new' },
        sessionId,
        config: this.configFor(entry),
      });
    } catch (e) {
      this.abandonLocalLaunch(entry, local, e);
      return undefined;
    }
    if (local !== undefined) {
      this.noteLocalLaunch(entry, local);
    }
    await this.persistModelSettings(entry, sessionId);
    return sessionId;
  }

  /** 担当CLIの交代の後任を、ツールを1つも持たせずに開く（Issue #2428）。 */
  async openTakeoverSuccessor(
    cwd: string,
    onRef: (ref: TakeoverRef) => void,
  ): Promise<TakeoverSuccessor | undefined> {
    const sessionId = await this.openNew(
      cwd,
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      (id) => onRef({ provider: 'claude', sessionId: id }),
    );
    const entry = sessionId === undefined ? undefined : this.panels.get(sessionId);
    if (sessionId === undefined || entry === undefined) return undefined;
    // 担当が移った直後に、自動返信で作業を始めさせない
    entry.session.setAutoReply(false);
    // 止めた後の再開は、その時点の設定で引数を組み直す。ツールは担当が移ってから戻る
    const halt = () => entry.session.halt({ cwd, config: () => this.configFor(entry) });
    return this.takeoverSuccessor(entry, sessionId, {
      send: async (text) => {
        this.dispatch(entry, text);
      },
      prepare: async () => {
        if (!entry.session.suspended && (await halt()) === undefined)
          throw new Error('交代先のClaude Codeが終了していました');
      },
      activate: () => this.postState(entry),
      stop: async () => {
        await halt();
        return !entry.session.hasProcess;
      },
    });
  }

  /**
   * プロファイルIDを指定して新しい会話を開く（Issue #2427）。IDが空・未指定なら既定のアカウント。
   * プロファイルを選んだのに解決できないときは、既定のアカウントで開かず理由を出して止める。
   */
  async openNewWithProfile(
    cwd: string,
    config?: ClaudeConfig,
    profileId?: string,
    preserveFocus = false,
  ): Promise<string | undefined> {
    if (profileId === undefined || profileId === '') {
      return this.openNew(cwd, config, undefined, preserveFocus);
    }
    const profile = await this.resolveProfileLaunch(profileId, cwd);
    if (profile === undefined) return undefined;
    return this.openNew(cwd, config, undefined, preserveFocus, undefined, undefined, profile);
  }

  /**
   * 指定cwdで会話を開き、開始指示を1件だけ送る。外部UIの明示操作から使う。
   * `config`はMission Controlの起動オプション（Issue #2149の2）。`openNew`へそのまま渡す。
   */
  async openNewWithPrompt(
    cwd: string,
    prompt: string,
    config?: ClaudeConfig,
    confirmSend?: () => Promise<boolean>,
    profileId?: string,
    local?: LocalInferenceChoice,
    /** 見ているタブを隠さず、背面で開く（Issue #2439）。ローカルの推論先では使わない。 */
    preserveFocus = false,
    /** modelかeffortを選んで開いたか。最初の指示を、判定せずその値で送る（Issue #2844）。 */
    isProfilePicked = false,
  ): Promise<string | undefined> {
    const sessionId =
      local === undefined
        ? await this.openNewWithProfile(cwd, config, profileId, preserveFocus)
        : await this.openNewLocal(cwd, local, config);
    if (sessionId === undefined) return undefined;
    if (confirmSend && !(await confirmSend())) return undefined;
    const entry = this.panels.get(sessionId);
    if (entry === undefined) return undefined;
    if (isProfilePicked) this.notePickedAtLaunch(sessionId);
    const delivered = await this.sendOutsideComposer(
      entry,
      prompt,
      () => this.dispatch(entry, prompt),
      () => this.postState(entry),
    );
    return delivered ? sessionId : undefined;
  }

  /**
   * 現在アクティブなセッションを新セッションへ引き継ぐ（issue #694、方式の変更は
   * Issue #1079）。
   *
   * 会話そのものは渡さない。`handoff.ts` が旧セッションのtranscriptの在処と読み方だけを
   * 書いたポインタファイルを1枚作り、新セッションへはそのパスを送る。組み立てにモデルは
   * 使わない。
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
   * 引き継ぎの入口（Issue #1746）。手動・自動の7種の契機はすべてここを通り、二重起動の判定と
   * 自動引き継ぎの起動済みフラグ（`autoHandoffStarted`）の管理はここだけで行う。
   *
   * 引き継ぎ元はentryで固定する。webviewのpostMessageと、タブのフォーカス切替が起こす
   * `onDidChangeViewState`は配送順が保証されない。ボタンを押した直後に別タブへ移ると
   * viewStateが先に処理され、`this.active`が別の会話に変わってしまう（Issue #1297）。
   *
   * 自動引き継ぎが`failed`（例外を含む）で終わったら起動済みフラグを戻し、そのターンの
   * `turnCompletionSeq`を控える。次のターンが終わるまでは始めないため、失敗が続いても
   * 1ターンに2回以上は引き継ぎを始めない。`declined`（確認ダイアログの中止など）では戻さない。
   *
   * 呼び出し側は`void`で受けてよい。例外はここで止める。
   */
  private async requestHandoff(
    entry: ClaudePanel,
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
    const sessionId = [...this.panels.entries()].find(([, v]) => v === entry)?.[0];
    if (sessionId === undefined) {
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
        (await this.passesGoalGuard(entry, sessionId, trigger, hasUserSent))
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
          sessionId,
          trigger,
          manual,
          hasUserSent,
          preassessed,
        );
      }
    } catch (e) {
      const message = `引き継ぎが例外で止まりました: ${e instanceof Error ? e.message : String(e)}`;
      this.log.warn(message);
      if (manual) {
        void vscode.window.showErrorMessage(message);
      }
    } finally {
      this.handoffPreparing.delete(entry);
      // 準備中は休止の予約が消える。この後に状態が変わらなくても休止できるよう、付け直す
      this.scheduleIdleShutdown(entry);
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

  /**
   * 引き継ぐ前に依頼の範囲を照合するか（Issue #2735）。タスク用セッションは工程の側が範囲を決める。
   * ローカルのモデルの会話は、照合の材料をクラウドへ送らないため対象にしない。
   */
  private needsGoalGuard(entry: ClaudePanel): boolean {
    return (
      readAutoHandoffGoalGuard() &&
      !entry.taskManaged &&
      entry.handoffDelegate === undefined &&
      this.conversationInferenceOf(entry) !== 'local'
    );
  }

  private passesGoalGuard(
    entry: ClaudePanel,
    sessionId: string,
    trigger: HandoffTrigger,
    hasUserSent: () => boolean,
  ): Promise<boolean> {
    return passesHandoffGoalGuard({
      provider: 'claude',
      storageDir: this.globalStorageDir,
      sessionId,
      trigger,
      nextPrompt: buildMilestonePrompt({
        trigger,
        cwd: entry.cwd,
        createdReferences: extractCreatedReferences(entry.session.getState().items),
      }),
      loopRequest: entry.loop.requestText,
      instructions: [readChatTurnSummaryConfig().instruction, readChatProsConsConfig().instruction],
      deps: reflexJudgeDeps(
        'claude',
        this.conversationInferenceOf(entry),
        this.claudePath(),
        (message) => entry.trace.warn(message),
        undefined,
      ),
      resolveTranscriptPath: () =>
        resolveWithRetry(() => this.store.resolveTranscriptPath(sessionId)),
      getState: () => entry.session.getState(),
      isDisposed: () => entry.disposed,
      continuesByItself: () => entry.loop.running || entry.session.getState().autoReply,
      hasUserSent,
      trace: entry.trace,
      note: (text) => entry.session.noteLocalEvent(`autoHandoffGoal:${Date.now()}`, text),
    });
  }

  /**
   * 区切りの契機で、新セッションを開かず提案だけで止める（Issue #1947）。止めたら`true`。
   *
   * 提案はターンごとに1回だけ出す。
   */
  private offerHandoffInstead(entry: ClaudePanel, trigger: HandoffTrigger): boolean {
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
  private noteHandoffAwaitingUser(entry: ClaudePanel, state: ChatState): void {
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

  /**
   * 自動引き継ぎをもう一度起こせるようにする（トグルのOFF→ON、タスク用セッションの
   * `rearmAutoHandoff`）。人が求めた操作なので、失敗したターンの目印も消す。
   */
  private rearmAutoHandoff(entry: ClaudePanel): void {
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
  private autoHandoffHeld(entry: ClaudePanel, state: ChatState): boolean {
    return (
      entry.autoHandoffStarted ||
      entry.autoHandoffFailedTurnSeq === state.turnCompletionSeq ||
      this.isPreparingSend(entry)
    );
  }

  private readonly webGptPreparing = new Set<ClaudePanel>();

  /** エージェントのツール呼び出しから受けた議論の依頼（Issue #2051）。 */
  private readonly webGptToolRequests = new WebGptToolRequests<ClaudePanel>(
    chatPanelToolRequestHost<ClaudePanel>({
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
  private debateOrigin(entry: ClaudePanel): DebateOrigin | undefined {
    const cwd = entry.cwd ?? currentWorkspaceFolder()?.uri.fsPath;
    if (cwd === undefined) return undefined;
    return {
      key: entry,
      title: entry.title,
      cwd,
      port: panelIdlePort(entry, (target) => [...this.panels.values()].includes(target)),
      unavailableReason: () => (entry.inputLock ? INPUT_LOCKED_MESSAGE : undefined),
      send: (text) => {
        this.noteUserSent(entry);
        // 届くのは他の会話の出力で、利用者の発言ではない（Issue #2862）
        this.webGptToolRequests.noteSend(entry, false);
        this.dispatch(entry, text);
      },
    };
  }

  private async startDebateFromTool(
    entry: ClaudePanel,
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

  private async startDebateFromButton(entry: ClaudePanel, initialTopic: string): Promise<void> {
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
  private docReviewOrigin(entry: ClaudePanel): DocReviewOrigin | undefined {
    const base = this.debateOrigin(entry);
    if (base === undefined) return undefined;
    return {
      ...base,
      lastResponse: () => lastNonEmptyAgentMessageText(entry.session.getState().items),
    };
  }

  private async startDocReviewFromButton(entry: ClaudePanel): Promise<void> {
    if (this.rejectIfInputLocked(entry)) return;
    const origin = this.docReviewOrigin(entry);
    if (this.docReview === undefined || origin === undefined) {
      void vscode.window.showWarningMessage(DOC_REVIEW_UNAVAILABLE_MESSAGE);
      return;
    }
    await this.docReview.startFromButton(origin);
  }

  /** 三点メニューからはentryを固定し、入力中に別タブへ移っても送り先を変えない。 */
  async discussWithWebGpt(): Promise<void> {
    const entry = this.active;
    if (entry === undefined) {
      reportDiscussionError(new Error('議論するClaude Codeの会話を開いてください'));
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
    entry: ClaudePanel,
    prepared?: PreparedWebGptDiscussion,
    prepareOptions?: PrepareWebGptDiscussionOptions,
  ): Promise<void> {
    if (this.webGptPreparing.has(entry) || this.rejectIfInputLocked(entry)) return;
    // コマンドとエージェントの依頼は、画面の操作の振り分けを通らない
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
        state.restore
      ) {
        throw new Error('起動元のClaude Code会話を開いてから開始してください');
      }
      if (state.busy || state.queued.length > 0) {
        throw new Error('Claude Codeの応答と送信待ちの完了後に、もう一度開始してください');
      }
    };
    try {
      assertReady();
      const request = prepared ?? (await prepareWebGptDiscussion(true, prepareOptions));
      if (request === undefined) return;
      assertReady();
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'このClaude Code会話へWebGPT操作を接続しています',
        },
        () =>
          entry.session.ensureMcpServer(WEB_GPT_MCP_SERVER, buildWebGptMcpConfig(request.endpoint)),
      );
      assertReady();
      // 合意・未訂正の誤りの判定にReflexを使う（Issue #1704）。無効ならエージェントの判断だけで終える
      const doneCheck = this.buildLoopDoneCheck(entry);
      const prompt = buildWebGptDiscussionPrompt(
        request.topic,
        request.urls,
        request.maxSends,
        true,
        undefined,
        doneCheck !== undefined,
      );
      this.cancelLimitAutoResume(entry);
      this.noteUserAction(entry);
      this.noteUserSent(entry);
      this.webGptToolRequests.noteDiscussionStarted(entry);
      if (doneCheck === undefined) {
        this.dispatch(entry, prompt);
      } else {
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
   * 引き継ぎの本体。手動操作（`handoffToNewSession`）と自動発火（`maybeAutoHandoff`）で
   * 共通に使う。
   *
   * 旧セッションは**ここでは止めない**。新セッションの初回応答が成功したことを確かめて
   * から確認ダイアログを出す（`confirmStopAfterFirstResponse`）。先に止めると、引き継ぎに
   * 失敗したときに作業を失う。
   *
   * @param notifyFailure 失敗をダイアログで知らせるか。自動発火では出さない
   *   （ユーザーが操作していないため、突然のエラー表示は驚かせるだけ。ログには残す）
   * @param hasUserSent 準備を始めた後に、利用者がこの会話へ指示を送ったか（Issue #2858）
   * @param preassessed 区切り判定で既に取ってある見立て（Issue #1090）。分類器の再起動を避ける
   */
  private async startHandoff(
    entry: ClaudePanel,
    sessionId: string,
    trigger: HandoffTrigger,
    notifyFailure: boolean,
    hasUserSent: () => boolean,
    preassessed?: TaskAssessment,
  ): Promise<HandoffOutcome> {
    if (this.handoffDeclinedByDelegate(entry, trigger, this.log)) {
      return 'declined';
    }
    if (this.globalStorageDir === undefined) {
      this.log.warn('引き継ぎのポインタファイルの置き場所が渡されていないため引き継げません');
      return 'failed';
    }
    const transcriptPath = await resolveWithRetry(() =>
      this.store.resolveTranscriptPath(sessionId),
    );
    if (transcriptPath === undefined) {
      const message = '引き継ぎ元セッションのtranscriptが見つかりませんでした';
      this.log.warn(message);
      if (notifyFailure) {
        void vscode.window.showErrorMessage(message);
      }
      return 'failed';
    }

    const state = entry.session.getState();
    const lastAssistantMessage = recentAssistantMessages(state, 1)[0];
    // handoffプロンプトを本文として採るのは、同じターンでhandoff skillを呼んだ応答だけ（Issue #1748）。
    // skillを呼ばずに書式見本を引用しただけの応答は、書式が揃っていても引き継ぎ本文にしない
    const handoffSource = invokedHandoffSkill(state.items) ? lastAssistantMessage : undefined;
    const gitBranch = await resolveGitBranch(entry.cwd);
    // 自動承認はトグルONのとき（Issue #1350）。手動の引き継ぎボタンも対象に含める（Issue #1510）
    const autoApprove = state.autoHandoffAutoApprove;
    // ローカルの会話は、引き継ぎ先も同じ推論先とモデルで開く（Issue #2422）
    const inference = await this.successorInference(entry, notifyFailure);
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
        provider: 'claude',
        conversationInference: this.conversationInferenceOf(entry),
        executable: this.claudePath(),
        models: local === undefined ? this.modelsFor(entry) : [],
        fallbackEfforts: local === undefined ? CLAUDE_EFFORTS : [],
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
      { provider: 'claude', sessionId, transcriptPath, trigger, createdAt, instructions },
      (message) => this.log.warn(message),
    );
    const unverifiedRequests = trigger.kind !== 'manual' && replay?.requests === undefined;
    const createdReferences = extractCreatedReferences(state.items);
    try {
      pointerPath = await writeHandoffPointer(this.globalStorageDir, {
        provider: 'claude',
        sessionId,
        transcriptPath,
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
    const chosen = chooseHandoffPrompt(pointerPath, handoffSource, replay?.text, milestonePrompt);
    // handoffプロンプトの本文だけを渡す試行には、事実節・受領確認の指示を付けない（Issue #1950）
    let firstText = chosen.text;
    const savedPromptPath = await writeHandoffPromptFile(
      this.globalStorageDir,
      sessionId,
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
        provider: 'claude',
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
    // 自動返信のON/OFFは引き継ぎ先へ持ち越す（Issue #1362）。試行が失敗しても旧タブの自動返信を
    // 止めないよう、読むのは試行の前、止めるのは送信できた後にする
    const autoReply = entry.session.getState().autoReply;
    // 開く・送るのどちらかが失敗したら1回やり直し、それでも駄目ならポインタだけを指す本文で
    // 1回試す（Issue #1750）。失敗した試行の新タブは閉じ、空のタブを残さない
    // 受け取り側が返す受領確認（Issue #1751）のid。skillが採番した値があればそれ、無ければ拡張が採番する
    const handoffId =
      (handoffSource === undefined ? undefined : parseHandoffPrompt(handoffSource)?.handoffId) ??
      newHandoffId(createdAt);
    // 事実節のgit呼出は、本文だけでない試行に初めて要るときまで遅らせる（Issue #1952）
    let factsSection: string | undefined;
    for (const attemptText of handoffAttemptTexts(firstText, pointerText)) {
      // ポインタだけを指す本文へ戻した試行にはreplayが無いので、確認一覧も求めない
      const asksChecklist = attemptText !== pointerText && (replay?.userCount ?? 0) > 0;
      const isBareAttempt = isBareHandoffAttempt(chosen, attemptText);
      if (!isBareAttempt && trigger.kind === 'manual') {
        factsSection ??= buildHandoffFactsSection(
          await resolveHandoffGitFacts(entry.cwd, gitBranch),
          createdReferences,
        );
      }
      const promptText = isBareAttempt
        ? attemptText
        : trigger.kind === 'manual'
          ? withHandoffAcceptance(`${attemptText}\n\n${factsSection}`, handoffId, asksChecklist)
          : withAutoHandoffAcceptance(attemptText, handoffId);
      // 開いて初回プロンプトを送るまで。model/effortがズレたときの作り直し（Issue #2016）でも
      // 同じ内容をもう一度送るため、まとめておく。開けない・送れないときは`undefined`
      // 作業履歴の親子（Issue #2175）に使う、開けた引き継ぎ先のid
      let launchedSessionId: string | undefined;
      let isCancelledByUser = false;
      const launch = async (): Promise<HandoffDestination<ClaudePanel> | undefined> => {
        const newSessionId = await this.openNew(
          entry.cwd,
          entry.taskConfig,
          choice.settings,
          preserveFocus,
          targetViewColumn,
          // 承認方法は引き継ぎ元のタブの値を持ち越す（Issue #1888）
          entry.permissionMode,
          entry.session.getProfile(),
          undefined,
          local,
          this.isLowResourceChat(entry),
        );
        if (newSessionId === undefined) {
          this.log.warn('引き継ぎ先セッションを開けませんでした');
          return undefined;
        }
        const newEntry = this.panels.get(newSessionId);
        if (newEntry === undefined) {
          this.log.warn(`引き継ぎ先セッション(${newSessionId})がパネル一覧に見つかりませんでした`);
          return undefined;
        }
        // 起動前の検証（Issue #2016）。argvへ載せた値が指定と違えば拡張機能側の取り違えで、
        // 作り直しても同じ値になる。送ったうえで通知だけする
        const launchMismatch = findLaunchMismatch(
          choice.settings,
          newEntry.session.getLaunchedModel(),
        );
        // 自動引き継ぎのON/OFFは引き継ぎ先へ持ち越す。持ち越さないと、自動で引き継いだ
        // 先が毎回OFFになり、次の逼迫を人が見張る羽目になる（Issue #1079の目的と逆）
        newEntry.session.setAutoHandoff(state.autoHandoff);
        // 自動承認のON/OFFも同じ理由で持ち越す（Issue #1350）
        newEntry.session.setAutoHandoffAutoApprove(state.autoHandoffAutoApprove);
        this.webGptToolRequests.inheritDiscussionStarted(entry, newEntry);
        // タブ単位のReflexの上書き（Issue #1505）も引き継ぎ先へ持ち越す。画面の表示は開いた
        // 時点のグローバル設定で描かれているため、上書きした値で描き直す
        newEntry.reflexOverride = entry.reflexOverride;
        void newEntry.panel?.webview.postMessage({
          type: 'reflex',
          enabled: this.reflexEnabledFor(newEntry),
        });
        // 持ち越したら引き継ぎ元では止める。旧タブを残したとき、新旧2つのセッションが同じ作業を
        // 自動で進めるのを防ぐ。`state`は確認ダイアログの前に取った値のため、待っている間の
        // トグル操作を拾えるよう`autoReply`は読み直した値を使う
        newEntry.session.setAutoReply(autoReply && !unverifiedRequests);
        // 引き継ぎ先へ名前を付ける（Issue #1145）。付けないと引き継ぎ先の表示名が初回
        // プロンプトの「前セッションの続き。…」になり、履歴もタブも見分けがつかなくなる。
        // `renameActive`と同じく保存を先にし、CLIへは副送信にする。名前を付けられなくても
        // 引き継ぎ自体は成立するので、失敗は記録に留める。
        //
        // タブ名の本体はhandoffプロンプトのIssue・MR番号と `作業:` 行から毎回作り直し、
        // 世代の印を進める（Issue #1410）。取れなければ引き継ぎ元の名前を継ぐ
        const previousName = deriveHandoffBaseName(state, entry.pinnedName);
        const handoffBlock =
          handoffSource === undefined ? undefined : parseHandoffPrompt(handoffSource);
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
        try {
          await this.store.rename(newSessionId, handoffName);
          newEntry.session.setName(handoffName);
        } catch (e) {
          this.log.warn(
            `引き継ぎ先の名前を設定できませんでした: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        // 新しいタブを開く間に送られた指示も見る（Issue #2858）。ここから送信までは待たない。
        // 作り直し（Issue #2016）は一度引き継いだ後なので、取りやめない
        if (launchedSessionId === undefined && cancelIfUserSent()) {
          isCancelledByUser = true;
          this.teardown(newEntry);
          return undefined;
        }
        // 送信より前に初回ターンの監視を張る（Issue #1162）。`dispatch` は今のところ同期だが、
        // 非同期になった途端にCodex側と同じ取りこぼしが起きるため、順序で先に潰しておく。
        // 送信が失敗したときに監視だけが残らないよう、その場で打ち切るのもCodex側と同じ
        const giveUp = new AbortController();
        // pointerファイルを指して渡したときは、それを読んだことも受領とみなす（Issue #1797）。
        // 系列のreplay（Issue #1896）はポインタを指す文の後ろへ足すので、前方一致で見る
        const sentPointerPath = attemptText.startsWith(pointerHead) ? pointerPath : undefined;
        // 受領行もpointerの読み込みも無いまま決着しそうなときは、Reflexに受領を判定させる（Issue #1840）
        const firstResponse = waitForDestinationResponse(
          newEntry,
          undefined,
          giveUp.signal,
          // 受領確認を指示していない本文だけの試行では、受領行を待たない
          isBareAttempt ? undefined : handoffId,
          sentPointerPath,
          // 受領行を待たない本文だけの試行では判定も使わない
          isBareAttempt
            ? undefined
            : createHandoffAcceptanceJudge({
                enabled: () => this.reflexEnabledFor(newEntry),
                threshold: readHandoffAcceptanceThreshold,
                deps: reflexJudgeDeps(
                  'claude',
                  // 送った本文は元の会話に由来するため、どちらかがローカルなら外部へ送らない
                  this.conversationInferenceOfEntries(entry, newEntry),
                  this.claudePath(),
                  (message) => entry.trace.warn(message),
                  giveUp.signal,
                ),
                sentPrompt: promptText,
                pointerPath: sentPointerPath,
                destinationDisposed: () => newEntry.disposed,
                trace: entry.trace,
              }),
        );
        try {
          // 引き継ぎ元がhandoffプロンプトを出していれば、その本文だけを渡す（Issue #1354）
          this.prepareHandoffReport(newEntry, promptText, replay?.requests);
          linkReportSession('claude', sessionId, 'claude', newSessionId);
          this.dispatch(newEntry, promptText);
        } catch (e) {
          // 標準入力への書き込みで投げるため、初回プロンプトは届いていない。届いていない
          // 新タブは閉じて次の試行へ進む（Issue #1750）
          giveUp.abort();
          this.log.warn(
            `引き継ぎ先へ初回プロンプトを送れませんでした: ${e instanceof Error ? e.message : String(e)}`,
          );
          this.teardown(newEntry);
          return undefined;
        }
        launchedSessionId = newSessionId;
        return { entry: newEntry, firstResponse, abandon: () => giveUp.abort(), launchMismatch };
      };
      const launched = await launch();
      if (isCancelledByUser) {
        return 'failed';
      }
      if (launched === undefined) {
        continue;
      }
      await recordHandoff();
      // 作業履歴へ親子を残す（Issue #2175）
      if (launchedSessionId !== undefined) {
        reportWorkHistoryHandoff('claude', sessionId, launchedSessionId, {
          trigger: trigger.kind,
          lineageId: replay?.ref.lineageId,
          snapshot: replay?.ref.snapshot,
          issues: createdReferences.map((r) => r.url),
        });
      }
      if (autoReply) {
        this.stopAutoReply(entry, 'handedOff');
      }
      // 以降に引き継ぎ元が自分で始めるターンを止める。既に走っていればここで止める（Issue #1790）
      entry.handedOff = {
        // 引き継ぎ先へ送る間に届いた利用者の指示は止めない（Issue #2858）
        resumedByUser: trigger.kind !== 'manual' && hasUserSent(),
        interrupting: false,
      };
      if (this.shouldStopTurnAfterHandoff(entry, entry.session.getState())) {
        this.log.info('引き継ぎ済みのため、引き継ぎ元が自分で始めたターンを止めます');
        entry.session.interrupt();
      }
      // 旧セッションを止める前に、引き継ぎ先のmodel/effortを確かめる（Issue #2016）
      void this.settleThenConfirmStop(
        entry,
        launched,
        choice.settings,
        // 作り直した引き継ぎ先も親子として残す（Issue #2175）
        async () => {
          const relaunched = await launch();
          if (relaunched !== undefined && launchedSessionId !== undefined) {
            reportWorkHistoryHandoff('claude', sessionId, launchedSessionId, {
              trigger: trigger.kind,
              lineageId: replay?.ref.lineageId,
              snapshot: replay?.ref.snapshot,
              issues: createdReferences.map((r) => r.url),
            });
          }
          return relaunched;
        },
        unverifiedRequests ||
          (trigger.kind === 'assistantSuggested' && trigger.keepOldTab === true),
      );
      return 'started';
    }
    // 旧タブは残す。`failed`で返すと入口が起動済みフラグを戻す（Issue #1746）
    const message = '引き継ぎ先のセッションを開けませんでした。旧タブはそのまま残ります';
    this.log.warn(message);
    if (notifyFailure) {
      void vscode.window.showErrorMessage(message);
    }
    return 'failed';
  }

  /**
   * 引き継ぎ先のmodel/effortを確かめ、ズレていれば作り直してから旧セッションの停止へ進む
   * （Issue #2016）。作り直しで開けなかったときは、旧セッションを止めずに残す。
   */
  private async settleThenConfirmStop(
    oldEntry: ClaudePanel,
    first: HandoffDestination<ClaudePanel>,
    expected: SessionModelSettings,
    relaunch: () => Promise<HandoffDestination<ClaudePanel> | undefined>,
    keepForReading: boolean,
  ): Promise<void> {
    let settled: HandoffDestination<ClaudePanel> | undefined;
    try {
      settled = await settleHandoffDestination(first, {
        expected,
        readLogged: async (panel) => {
          const sessionId = panel.session.getState().threadId;
          const filePath =
            sessionId === undefined ? undefined : await this.store.resolveTranscriptPath(sessionId);
          const observed = filePath === undefined ? undefined : await readTranscriptModel(filePath);
          if (observed === undefined) {
            this.log.info(
              '引き継ぎ先のtranscriptからmodel/effortを読めなかったため、事後確認を省きます',
            );
          }
          return observed;
        },
        discard: (destination, mismatch) => {
          const message = describeModelRebuild(
            destination.entry.session.getState().threadId,
            mismatch,
          );
          this.log.warn(message);
          oldEntry.trace.warn(message);
          destination.abandon();
          destination.entry.session.interrupt();
          this.teardown(destination.entry);
        },
        relaunch: () => relaunch(),
        giveUp: (mismatch, reason) => {
          const message = describeModelGiveUp(mismatch, reason);
          this.log.warn(message);
          oldEntry.trace.warn(message);
          void vscode.window.showWarningMessage(message);
        },
      });
    } catch (e) {
      // 作り直しの途中（開く・送る）で投げた。引き継ぎ先が無いものとして扱う
      this.log.warn(
        `引き継ぎ先の作り直しに失敗しました: ${e instanceof Error ? e.message : String(e)}`,
      );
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
   * 既定（`agent.autoHandoff.closeOldTab`）では確認せずに `interrupt()` とタブの後片付け
   * （`teardown`）を行う（Issue #1090。引き継ぎのたびにタブが増えるのを避ける。transcriptは
   * 残るので履歴から開き直せる）。失敗・打ち切りのときは設定にかかわらず旧セッションを
   * そのまま残す（引き継ぎ先が使い物にならないまま元を失うのを防ぐ）。
   */
  private async confirmStopAfterFirstResponse(
    oldEntry: ClaudePanel,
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
      oldEntry.session.interrupt();
      this.teardown(oldEntry);
      return;
    }
    const stop = '旧セッションを停止';
    const choice = await vscode.window.showInformationMessage(
      '新しいセッションへの引き継ぎが終わりました。引き継ぎ元のセッションを停止しますか？',
      { modal: true, detail: '停止すると、この会話のタブは閉じます。transcriptは残ります。' },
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
    oldEntry.session.interrupt();
    this.teardown(oldEntry);
  }

  /**
   * 自動引き継ぎ（Issue #1079）の発火判定。`onSessionChange` から毎回呼ぶ。
   *
   * 契機は2つ（残量が閾値以下 / 自動圧縮が走った）だが、優先順位は付けない。先に成立した
   * 方で1回だけ引き継ぎ、`autoHandoffStarted` で二重発火を止める（Issue #1079の確認点2）。
   * 実際、`compact_boundary` が届く時点で使用量は圧縮後の値へ落ちるため、両者が同時に
   * 成立し続けることはない。
   *
   * ターン実行中は発火させない。安全な区切り（`busy` が落ちている）まで待つ。
   */
  private maybeAutoHandoff(
    entry: ClaudePanel,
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
  private markBackgroundWait(entry: ClaudePanel, gateDetail: string | undefined): void {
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
  private readonly backgroundWaitPending = new WeakMap<ClaudePanel, boolean>();

  /** タブ名の自動付け直し（Issue #1426）の実行役。1セッション1本に限るためパネルごとに持つ。 */
  private readonly autoNamers = new WeakMap<ClaudePanel, SerialRerun>();

  /**
   * タブ名の自動付け直し（Issue #1426）の発火判定。ターン完了時に呼ぶ。
   *
   * 手で名前を変えたセッションと、オーケストレータが名前を指定したタスクは対象外。
   */
  private maybeAutoName(entry: ClaudePanel, state: ChatState): void {
    const sessionId = entry.session.threadId;
    if (
      this.autoName === undefined ||
      sessionId === undefined ||
      (entry.pinnedName !== undefined && entry.pinnedName.trim() !== '') ||
      !readSessionAutoNameEnabled() ||
      this.isLowResourceChat(entry) ||
      this.autoName.marks.has(pinKeyFor({ provider: 'claude', id: sessionId })) ||
      !shouldAutoName(state.items)
    ) {
      return;
    }
    const target = (entry.autoNameTarget ??= new SessionAutoNameTarget());
    // 別の作業へ移っていれば、まだ起動していない古い要約を取り下げて最新の会話で頼み直す
    target.supersede(sessionId, state.items);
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
  private async runAutoName(entry: ClaudePanel, target: SessionAutoNameTarget): Promise<void> {
    const sessionId = entry.session.threadId;
    if (
      entry.disposed ||
      sessionId === undefined ||
      this.isLowResourceChat(entry) ||
      this.autoName?.marks.has(pinKeyFor({ provider: 'claude', id: sessionId }))
    ) {
      return;
    }
    const state = entry.session.getState();
    const currentName = state.name ?? this.store.getName(sessionId);
    const suggestion = await target.suggest(
      {
        provider: 'claude',
        conversationInference: this.conversationInferenceFor(sessionId),
        executable: this.claudePath(),
        logWarn: (message) => this.log.warn(message),
        run: this.autoName?.run,
      },
      { items: state.items, currentName, sessionId, cwd: entry.cwd },
    );
    // 待っている間にタブが閉じられた・会話が切り替わった・手で名前を変えられたときは捨てる
    if (
      suggestion === undefined ||
      entry.disposed ||
      entry.session.threadId !== sessionId ||
      this.isLowResourceChat(entry) ||
      this.autoName?.marks.has(pinKeyFor({ provider: 'claude', id: sessionId }))
    ) {
      return;
    }
    const { name } = suggestion;
    if (name === (entry.session.getState().name ?? this.store.getName(sessionId))) {
      target.remember(sessionId, suggestion);
      return;
    }
    try {
      await this.store.rename(sessionId, name);
      // 保存を待つ間に手で名前を変えられたら、タブ名は手で付けた方を残す（ストアも後から
      // 書いた手の名前が勝つ）。会話が切り替わったら、今の会話のタブ名は変えない
      if (
        entry.disposed ||
        entry.session.threadId !== sessionId ||
        this.autoName?.marks.has(pinKeyFor({ provider: 'claude', id: sessionId }))
      ) {
        return;
      }
      entry.session.setName(name);
      target.remember(sessionId, suggestion);
      this.log.info(`タブ名を自動で付け直しました: ${name}`);
    } catch (e) {
      this.log.warn(
        `タブ名の自動付け直しを保存できませんでした: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /**
   * 自動返信モード（Issue #1353）のターン終了時の発火判定。判定の中身は`chatView.ts`の
   * 同名メソッドと同じ（`shouldTriggerAutoReply`、`chat/autoReply.ts`へ集約）。
   *
   * ゲーティングは`shouldTriggerAutoReply`に任せる。既存ループが走っている間は自動返信
   * しない排他もそこに含む。送る材料は`lastAgentMessage`（直前ターンの最後のエージェント
   * 発言）で、ターンが失敗していれば材料を待たずOFFにする（Issueの停止条件
   * 「ターンが失敗した」）。
   */
  private maybeAutoReply(entry: ClaudePanel, state: ChatState, turnFinished: boolean): void {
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
  private stopAutoReply(entry: ClaudePanel, reason: AutoReplyStopReason, detail?: string): void {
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
    // もう一度ONにしたときは、残っているカードを改めて返信役へ聞けるようにする
    entry.autoReplyAskUserQuestionInFlight.clear();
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
  private async runAutoReplyTurn(entry: ClaudePanel, lastAgentMessageText: string): Promise<void> {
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
    entry: ClaudePanel,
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
        provider: 'claude',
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
    // 送った後のターン完了は次の往復として受ける。完了が先に届いても弾かないよう、送る前に下ろす
    entry.autoReplyTurnToken = undefined;
    entry.session.noteLocalEvent(`autoReply:${Date.now()}`, `自動返信: ${message}`);
    try {
      await this.sendFromLoop(entry, message);
    } catch {
      // 失敗は`sendFromLoop`内で既に報告済み。自動返信はここで止める
      this.stopAutoReply(entry, 'turnFailed');
    }
  }

  /** 自動返信のReflex判定（Issue #1435）は、会話しているClaude Codeの軽量モデルで走らせる。 */
  private autoReplyReflexDeps(entry: ClaudePanel): ReflexJudgeDeps {
    return reflexJudgeDeps(
      'claude',
      this.conversationInferenceOf(entry),
      this.claudePath(),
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
    entry: ClaudePanel,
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
   * 自動で送る発言・AskUserQuestionへの回答の危険度ゲート（Issue #1435）。送ってよければtrue。
   *
   * 危険と判定されたとき、判定が失敗したときは、送らずに自動返信を止める（安全側）。
   */
  private async passesAutoReplyDangerGate(
    entry: ClaudePanel,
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
   * AskUserQuestionの承認カードへ、返信役に選ばせた答えを自動で返す（Issue #1353）。
   *
   * `onSessionChange`から`notifyNewApprovals`の直後に毎回呼ぶ。新しく現れた
   * `kind: 'askUserQuestion'`の要求だけを対象にし、`autoReplyAskUserQuestionInFlight`で
   * 同じ要求への二重の問い合わせを防ぐ。検証に通らない・失敗・タイムアウトのときは
   * カードをそのまま残し、人の回答を待つ（コマンド実行などの承認は対象外、Issueの
   * 確認点「対象はAskUserQuestionだけ」）。
   */
  private maybeAutoAnswerAskUserQuestion(entry: ClaudePanel, state: ChatState): void {
    if (entry.disposed || !state.autoReply) {
      return;
    }
    for (const approval of state.approvals) {
      if (approval.kind !== 'askUserQuestion' || approval.questions === undefined) {
        continue;
      }
      const key = String(approval.requestId);
      if (entry.autoReplyAskUserQuestionInFlight.has(key)) {
        continue;
      }
      // 終わっても集合から外さない。検証に通らずカードを残した要求を、状態が変わるたびに
      // 返信役へ問い直すと、人が答えるまで利用枠を消費し続けるため、1つの要求には1回だけ聞く
      entry.autoReplyAskUserQuestionInFlight.add(key);
      void this.runAutoReplyAskUserQuestionTurn(
        entry,
        approval.requestId,
        approval.questions,
      ).catch((e: unknown) => {
        this.reportError(e);
      });
    }
  }

  private async runAutoReplyAskUserQuestionTurn(
    entry: ClaudePanel,
    requestId: number | string,
    questions: AskUserQuestionItem[],
  ): Promise<void> {
    // 処理中の表示（Issue #1602）は、どの経路で抜けても消す
    try {
      await this.runAutoReplyAskUserQuestionSteps(entry, requestId, questions);
    } finally {
      if (!entry.disposed) {
        entry.session.setAutoReplyActivity(undefined);
      }
    }
  }

  private async runAutoReplyAskUserQuestionSteps(
    entry: ClaudePanel,
    requestId: number | string,
    questions: AskUserQuestionItem[],
  ): Promise<void> {
    entry.session.setAutoReplyActivity(AUTO_REPLY_ACTIVITY.askUserQuestion);
    const context = lastAgentMessage(entry.session.getState().items)?.text ?? '';
    const reflex = readAutoReplyReflexConfig(this.reflexEnabledFor(entry));
    if (reflex.enabled) {
      // 選択肢を判定で選べるなら返信役を通さない（Issue #1435）。確信度が足りない質問が
      // あれば人へ回し、判定できない（失敗・複数選択）ときだけ返信役に任せる
      const verdict = await judgeAutoReplyAskUserQuestion(
        this.autoReplyReflexDeps(entry),
        questions,
        context,
        reflex.answerThreshold,
      );
      if (entry.disposed || !entry.session.getState().autoReply) {
        return;
      }
      if (verdict.kind === 'human') {
        entry.session.noteLocalEvent(
          `autoReplyReflex:${Date.now()}:ask`,
          `Reflex判定（質問への回答）: 確信度が足りないため人の回答を待ちます（${verdict.summary}）`,
        );
        return;
      }
      if (verdict.kind === 'answer') {
        await this.answerAskUserQuestionAutomatically(
          entry,
          requestId,
          questions,
          verdict.selections,
          context,
          `Reflex判定: ${verdict.summary}`,
        );
        return;
      }
    }
    const config = readAutoReplyConfig();
    if (entry.autoReplyAgent === undefined || entry.autoReplyAgent.isClosed()) {
      const cwd = entry.cwd ?? currentWorkspaceFolder()?.uri.fsPath;
      if (cwd === undefined) {
        return;
      }
      entry.autoReplyAgent = new AutoReplyAgent({
        host: this,
        provider: 'claude',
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
      // 通常ターンの往復と重ならない想定だが、重なった場合はカードを残して次回に譲る
      return;
    }
    const result = await agent.reply(
      buildAutoReplyAskUserQuestionPrompt(questions),
      (attempt, attempts) =>
        entry.session.setAutoReplyActivity(
          describeAutoReplyAttempt(AUTO_REPLY_ACTIVITY.askUserQuestion, attempt, attempts),
        ),
    );
    if (entry.disposed || !entry.session.getState().autoReply || !result.ok) {
      return;
    }
    const selections = parseAutoReplyAskUserQuestionResponse(result.response, questions);
    if (selections === undefined) {
      // 検証に通らない返事はカードを残す。会話には理由を残さない
      // （AskUserQuestion自体が承認カードとして残るため、二重に通知しない）
      return;
    }
    await this.answerAskUserQuestionAutomatically(
      entry,
      requestId,
      questions,
      selections,
      context,
      '返信役',
    );
  }

  /**
   * AskUserQuestionへ自動で回答する。送る前に危険度ゲート（Issue #1435）を通し、通らなければ
   * カードを残したまま自動返信を止める。`source`は誰が選んだかで、会話へ残す1行に添える。
   */
  private async answerAskUserQuestionAutomatically(
    entry: ClaudePanel,
    requestId: number | string,
    questions: AskUserQuestionItem[],
    selections: AskUserQuestionSelections,
    context: string,
    source: string,
  ): Promise<void> {
    const outgoing = describeAskUserQuestionSelections(questions, selections);
    if (!(await this.passesAutoReplyDangerGate(entry, outgoing, context))) {
      return;
    }
    entry.session.answerAskUserQuestion(requestId, selections);
    entry.session.noteLocalEvent(
      `autoReplyAskUserQuestion:${Date.now()}`,
      `自動返信: AskUserQuestionに自動回答しました（${source}）`,
    );
    // 自動回答も往復の1回に数える。数えないと、AskUserQuestionだけを出し続ける出力に
    // 回数上限（agent.chat.autoReply.maxTurns）が効かない
    entry.autoReplyTurnCount += 1;
    if (hasReachedAutoReplyMaxTurns(entry.autoReplyTurnCount, readAutoReplyConfig().maxTurns)) {
      this.stopAutoReply(entry, 'maxTurns');
    }
  }

  /**
   * ループへの割り込み（`LoopController.noteUserAction`）と自動返信の終了（Issue #1353の
   * 停止条件「人が入力欄から発言した、または中断ボタンを押した」）をまとめて行う。
   *
   * 自動返信のON/OFFトグル自体（`'autoReply'`メッセージ）と`'loop/start'`は、
   * 意図が異なる（切り替えた直後に自分で自分を止めてしまう／理由を`loopStarted`で
   * 正確に残したい）ため、このwrapperを経由せず`entry.loop.noteUserAction()`を直接呼ぶ。
   */
  private noteUserAction(entry: ClaudePanel): void {
    entry.loop.noteUserAction();
    this.stopAutoReply(entry, 'userAction');
  }

  /**
   * 安全な区切りでの自動引き継ぎ（Issue #1090）。判定の中身はCodex側の同名メソッドと同じ。
   *
   * 前段（`passesSafeBoundaryGate`）を通ったら、まずhandoffプロンプトの出力を決定論的に
   * 検知する（Issue #1150）。見つかれば分類器を起動せずに `assistantSuggested` で発火する
   * ため、`agent.autoHandoff.router` が無効でも動く。
   *
   * 見つからなければ分類器を起動し、`switch_safe` と、解決したmodel/effortの変化から契機を
   * 決める。同じ材料での再起動は `lastSafeBoundaryKey` で止める。
   */
  private async maybeAutoHandoffAtSafeBoundary(
    entry: ClaudePanel,
    state: ChatState,
  ): Promise<void> {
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
    // Claude Codeでは、同じターンでhandoff skillを呼んだことも求める（Issue #1748）
    // 地の文の提案（`onAssistantSuggestion`）とは独立の設定で制御する（Issue #2066）
    if (
      !questionEnded &&
      onHandoffPrompt &&
      invokedHandoffSkill(state.items) &&
      assistantMessages.some(containsHandoffPrompt)
    ) {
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
          provider: 'claude',
          conversationInference: this.conversationInferenceOf(entry),
          executable: this.claudePath(),
          models: this.modelsFor(entry),
          fallbackEfforts: CLAUDE_EFFORTS,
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
   * 区切り待ちの契機をReflexの判定で決める（Issue #1707）。判定の中身はCodex側の同名
   * メソッドと同じ。
   *
   * model/effortの作業分類は `profileChanged` を見るときだけ分類器で取り、Reflexと並列に
   * 走らせる。分類の結果は `preassessed` として引き継ぎへ渡す。
   */
  private async maybeAutoHandoffByReflex(
    entry: ClaudePanel,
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
            'claude',
            this.conversationInferenceOf(entry),
            this.claudePath(),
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
                provider: 'claude',
                conversationInference: this.conversationInferenceOf(entry),
                executable: this.claudePath(),
                models: this.modelsFor(entry),
                fallbackEfforts: CLAUDE_EFFORTS,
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
   * タスクは無人で走るため、`openNew` の「安全でない組み合わせの確認ダイアログ」は
   * 経由しない（応答する人がおらず、出しても永久に止まるだけ）。タスク単位の設定を
   * 安全側へ収める判定（クランプ）はrunner.ts側の責務。パネルはここでは作らない
   * （`TaskSession.open()` の役目。design.md §16.10の2）。
   */
  async openTaskSession(input: TaskSessionInput): Promise<TaskSession> {
    // sandboxの起動引数は`taskConfig.additionalArgs`へ入れる。同じパネルでCLIを起動し直す
    // （モデル変更・中断後の再開）ときも`configFor`がこれを読むため、sandboxが外れない
    // 設定で足した除外パターン（Issue #2133）は、sandboxの設定・指示文・hookの判定へ同じ値を渡す
    const { commands: extraExcludedCommands, unsafe } = readClaudeSandboxExtraExcludedCommands();
    if (input.cliSandbox !== undefined && unsafe.length > 0) {
      this.log.warn(
        `agent.claude.sandbox.extraExcludedCommandsのうち ${unsafe.join(' / ')} は、どんなコマンドでもsandboxの外へ出せてしまうため使わない（Issue #2133）`,
      );
    }
    const taskConfig = toClaudeConfig(
      input,
      await this.resolveSandboxArgs(input, extraExcludedCommands),
      extraExcludedCommands,
    );
    // 一時停止した工程の再開（Issue #1629）は新しい会話を作らず、同じ会話を`-r`で開き直す
    const resumeId = input.resume?.sessionId;
    // CLIが会話を書き出す前に終わった会話（最初の指示の処理前など）は`-r`で開けないため、
    // 開き直す側（再読み込み後の再開。Issue #1670）が新しい会話へ落とせるよう例外にする。
    // 読めないフォルダーがあって見つからないだけなら会話は残っているので、別の例外のまま返し、
    // 新しい会話へ落とさせない（Issue #2889）
    if (
      resumeId !== undefined &&
      (await this.store.resolveTranscriptPathOrThrow(resumeId)) === undefined
    ) {
      throw new SessionRecordMissingError('再開する会話の記録が見つかりません');
    }
    // ウィンドウの開き直しで表示専用に戻したタブ（Issue #1775）は、新しいタブを作らずに引き取る
    const held = this.findHeldTaskPanel(input);
    if (resumeId !== undefined && this.panels.has(resumeId) && this.panels.get(resumeId) !== held) {
      throw new Error(
        '再開する会話が別のタブで開かれています。そのタブを閉じてから再開してください',
      );
    }
    // runがプロファイルを持つときは、そのプロファイルで開く（Issue #2427）。決められなければ
    // 既定のアカウントへ落とさず、開くのを失敗させる（工程は失敗の確認待ちで止まる）
    const profileLaunch =
      input.claudeProfileId === undefined
        ? undefined
        : await this.resolveProfileLaunchForTask(input.claudeProfileId, input.cwd);
    // 調べるだけの会話は設定を読ませないので、プロファイルの`--settings`も渡さない
    // （`permissions.allow`が戻ると、承認の要求が届かずに通る。Issue #2923）
    const launch =
      profileLaunch === undefined || input.researchOnly !== true
        ? profileLaunch
        : { ...profileLaunch, settingsPath: undefined };
    const sessionId = resumeId ?? randomSessionId();
    // オーケストレーターセッション（design.md §16.23）・衝突解決セッション
    // （Issue #413 PR4）はタスクと同じ経路で開くが、タブ名だけ分けて人が見分けられるように
    // する（組み立ては`sessionTitle.ts`。Issue #533）
    const title = buildSessionPanelTitle(input, LABEL);
    const entry = this.buildEntry(
      input.cwd,
      title,
      true,
      taskConfig,
      title,
      undefined,
      input.lowPriority === true,
    );
    // パネルを作る（`TaskSession.open`）前に決める。HTMLの組み立てで入力欄の有無が決まる
    entry.inputLock = input.inputLock === true;
    entry.researchOnly = input.researchOnly === true;
    entry.autoHandoffDisabled = input.disableAutoHandoff === true;
    this.applyTaskSessionSwitches(entry, input);
    this.panels.set(sessionId, entry);
    this.adoptHeldTaskPanel(held, entry);
    if (launch !== undefined) {
      entry.session.setProfile(launch);
      this.refreshProfileUsage(entry);
    }
    if (resumeId === undefined) {
      entry.session.start({
        cwd: input.cwd,
        target: { kind: 'new' },
        sessionId,
        config: this.configFor(entry),
      });
    } else {
      // 過去のやり取りはtranscriptから復元する（`openThread`と同じ）
      const transcript = await this.readTranscript(resumeId);
      // 工程のセッションはローカルでは動かさない。ローカルの記録があれば起動の関門が断る（Issue #2422）
      this.local.allowCloud(resumeId);
      entry.session.start({
        cwd: input.cwd,
        target: { kind: 'resume', sessionId: resumeId },
        sessionId: undefined,
        config: this.configFor(entry),
        initialItems: transcript.items,
        initialTodos: transcript.todos,
        initialTodoHistory: transcript.todoHistory,
      });
      this.noteUnreadableTranscript(entry, transcript.readError ?? transcript.searchError);
    }
    await this.persistModelSettings(entry, sessionId);
    return this.buildTaskSession(entry, sessionId, input.mcp !== undefined);
  }

  /**
   * `cliSandbox`を渡されたセッションへ付けるsandboxの起動引数（Issue #1541）。
   *
   * 使えない環境では空を返し、従来どおりsandbox無しで起動する（承認は人へ回る）。
   * 起動後に`failIfUnavailable`で落ちてから起動し直すのではなく、起動前の確認で
   * 同じ判断を済ませる（`probeClaudeSandbox`）。作業ディレクトリの中身のせいでsandbox内の
   * Bashが全て失敗する場合も、sandbox無しで起動する（`ClaudeSandboxProbe.checkCwd`、Issue #1630）。
   */
  private async resolveSandboxArgs(
    input: TaskSessionInput,
    extraExcludedCommands: readonly string[],
  ): Promise<string[]> {
    if (input.cliSandbox === undefined) {
      return [];
    }
    const withoutSandbox = (reason: string): string[] => {
      this.log.warn(
        `[claude sandbox] sandbox無しで起動します（承認は従来どおり人へ回ります）: ${reason}`,
      );
      return [];
    };
    const availability = await this.sandboxProbe.check();
    if (!availability.ok) {
      return withoutSandbox(availability.reason);
    }
    const inspection = await this.sandboxProbe.checkCwd(input.cliSandbox, input.cwd);
    if (!inspection.ok) {
      return withoutSandbox(inspection.reason);
    }
    return claudeSandboxArgs(
      input.cliSandbox,
      input.cwd,
      availability.environment,
      extraExcludedCommands,
    );
  }

  /** 既存のセッションを開く。過去のやり取りはtranscriptから復元する。 */
  async openThread(sessionId: string, title: string, cwd: string | undefined): Promise<void> {
    const existing = this.panels.get(sessionId);
    if (existing !== undefined) {
      this.showPanel(existing, false);
      return;
    }

    const folder = cwd ?? currentWorkspaceFolder()?.uri.fsPath;
    if (folder === undefined) {
      void vscode.window.showErrorMessage('作業ディレクトリを特定できませんでした');
      return;
    }

    const entry = this.buildEntry(
      folder,
      `${LABEL}: ${title}`,
      false,
      undefined,
      undefined,
      this.initialModelSettings(undefined, sessionId),
    );
    this.showPanel(entry, false);
    this.panels.set(sessionId, entry);
    // 起動引数を組む`configFor`より前に割り当てる（Issue #1305）
    if (advisorEnabled()) await this.registerAdvisor(entry, sessionId);
    if (entry.disposed) return;
    this.registerSessionMessaging(entry, sessionId);
    await this.startFromTranscript(entry, sessionId, sessionId, (transcript) => ({
      cwd: folder,
      target: { kind: 'resume', sessionId },
      sessionId: undefined,
      initialItems: transcript.items,
      initialTodos: transcript.todos,
      initialTodoHistory: transcript.todoHistory,
      // 人が付けた名前があれば開いた時点からタブ名に反映する（issue #199）
      initialName: this.store.getName(sessionId),
    }));
  }

  /**
   * セッション全体を分岐して開く（issue #218、design.md §14.40）。
   *
   * 分岐先のidは拡張機能が起動前に決め、`-r <元> --fork-session --session-id <新>`で起動する
   * （Issue #2209）。panelsのキー・`threadId`・メッセージング用MCP・設定の保存・履歴の表示を
   * 最初から新idで行うので、resumeしたタブ（`openThread`）と同じに扱われる。元のタブが
   * 開いていれば承認方法・model・effortを引き継ぐ。
   *
   * 最初のresultが届くまで分岐先のtranscriptは無いため、それまでは元idと新idの組を
   * 保存し、休止からの再開・再読込の復元では元idからの分岐で起動し直す。
   */
  async openFork(sessionId: string, title: string, cwd: string | undefined): Promise<void> {
    await this.startForkedTab(sessionId, title, cwd, undefined);
  }

  /**
   * 分岐先のタブを開いて起動する。`openFork`と`openForkFromTurn`で共用する（Issue #2209）。
   * `cut`を渡すと途中の発言からの分岐になり、`--resume-session-at`でその発言の手前まで切り詰めて
   * 起動する。履歴も元のtranscriptを対象の発言の手前で切って出す（Issue #2210）。
   * 起動の成否は`onLaunch`へ返す（起動前に割り当てるので、早い失敗も取りこぼさない）。
   * `taskConfig`は引き継がない。
   */
  private async startForkedTab(
    sourceId: string,
    title: string,
    cwd: string | undefined,
    cut: ForkCut | undefined,
    onLaunch?: (outcome: ForkLaunchOutcome) => void,
  ): Promise<{ entry: ClaudePanel; forkId: string } | undefined> {
    const folder = cwd ?? currentWorkspaceFolder()?.uri.fsPath;
    if (folder === undefined) {
      void vscode.window.showErrorMessage('作業ディレクトリを特定できませんでした');
      return undefined;
    }

    // 元のタブが開いていればその設定、無ければ元idの保存値を引き継ぐ
    const source = this.panels.get(sourceId);
    const forkId = randomSessionId();
    this.inheritLowResource(sourceId, forkId);
    // ローカルの会話の分岐は、分岐先の推論先を照合できてからタブを作る（Issue #2422）
    const isLocalSource = this.local.selectionOf(sourceId) !== undefined;
    let prepared = isLocalSource
      ? await withLocalInferenceProgress((signal) =>
          this.local.prepareFork(sourceId, forkId, { hasCloud: false }, signal),
        )
      : undefined;
    if (prepared?.ok === false) {
      void vscode.window.showErrorMessage(`Claude Code: 分岐できません。${prepared.message}`);
      return undefined;
    }
    const entry = this.buildEntry(
      folder,
      `${LABEL}: ${title}`,
      false,
      undefined,
      undefined,
      source !== undefined
        ? { ...source.modelSettings }
        : this.initialModelSettings(undefined, sourceId),
      false,
      source?.permissionMode,
    );
    this.showPanel(entry, false);
    this.panels.set(forkId, entry);
    // 起動引数を組む`configFor`より前に割り当てる（Issue #1305）
    if (advisorEnabled()) await this.registerAdvisor(entry, forkId);
    if (entry.disposed) return;
    this.registerSessionMessaging(entry, forkId);
    const sourceTranscript = await this.readTranscript(sourceId);
    if (sourceTranscript.readError !== undefined) {
      this.teardown(entry);
      const message = describeUnreadableTranscript(sourceTranscript.readError);
      this.log.warn(message);
      void vscode.window.showErrorMessage(`Claude Code: 分岐できません。${message}`);
      return undefined;
    }
    prepared ??= await this.local.prepareFork(sourceId, forkId, sourceTranscript.models);
    if (!prepared.ok) {
      this.teardown(entry);
      void vscode.window.showErrorMessage(
        `Claude Code: 分岐できません。${prepared.message}。元の会話を開いて確かめてください`,
      );
      return undefined;
    }
    if (prepared.launch !== undefined) {
      entry.modelSettings = localModelSettings(prepared.launch);
    }
    const transcript = cutTranscript(sourceTranscript, cut);
    // 最初のresultまで分岐先のtranscriptは無い。再読込で復元するときは元idから分岐し直す
    await this.savePendingFork(forkId, {
      sourceId,
      cwd: folder,
      permissionMode: entry.permissionMode,
      ...(cut === undefined ? {} : { cut }),
    });
    entry.session.onForkSettled = (id) => this.settleFork(sourceId, id);
    entry.session.onForkLaunch = onLaunch;
    // 元のタブがプロファイルの会話なら、分岐先も同じプロファイルで起動する（Issue #2427）
    entry.session.setProfile(source?.session.getProfile());
    this.refreshProfileUsage(entry);
    try {
      entry.session.start({
        cwd: folder,
        target: forkTarget(sourceId, cut),
        sessionId: forkId,
        config: this.configFor(entry),
        initialItems: transcript.items,
        initialTodos: transcript.todos,
        initialTodoHistory: transcript.todoHistory,
        // 途中からの分岐の`title`は「分岐」「修正」の見出しで、会話の名前ではない
        ...(cut === undefined ? { initialName: title } : {}),
      });
    } catch (e) {
      this.abandonLocalLaunch(entry, prepared.launch, e);
      await this.savePendingFork(forkId, undefined);
      return undefined;
    }
    if (prepared.launch !== undefined) {
      this.noteLocalLaunch(entry, prepared.launch);
    }
    this.noteUnreadableTranscript(entry, sourceTranscript.searchError);
    // 元のタブが開いていてplan中なら、分岐先もplan modeで始める（Issue #2217）。
    // 戻し先（`permissionMode`）は元のタブの値。元のタブが閉じていれば引き継がない
    if (source?.session.getState().planMode === true) {
      entry.session.setPlanMode(true, entry.permissionMode);
    }
    await this.persistModelSettings(entry, forkId);
    return { entry, forkId };
  }

  /**
   * 分岐先の会話ができた。未確定の分岐の記録を消し、分岐元との関係を残す（Issue #2399）。
   * 新しく開いた分岐と、再起動後に再開した分岐の両方から呼ぶ。
   */
  private settleFork(sourceId: string, forkId: string): void {
    void this.savePendingFork(forkId, undefined);
    reportForkLink('claude', sourceId, forkId);
  }

  /** 未確定の分岐の保存を直列化する鎖。読んで書き戻す更新が重ならないようにする。 */
  private pendingForkWrites: Promise<void> = Promise.resolve();

  /** 未確定の分岐（分岐先id → 元id・cwd・承認方法）の保存。`record`が`undefined`なら消す。 */
  private savePendingFork(forkId: string, record: PendingForkRecord | undefined): Promise<void> {
    const store = this.pendingForks;
    if (store === undefined) {
      return Promise.resolve();
    }
    const run = async (): Promise<void> => {
      const all = { ...store.get<Record<string, PendingForkRecord>>(PENDING_FORKS_KEY, {}) };
      if (record === undefined) {
        delete all[forkId];
      } else {
        all[forkId] = record;
      }
      await store.update(PENDING_FORKS_KEY, all);
    };
    const next = this.pendingForkWrites.then(run, run);
    this.pendingForkWrites = next.catch(() => undefined);
    return next;
  }

  /**
   * 会話の途中の発言から分岐する（issue #333、Issue #2210、design.md §14.61）。Codex画面の
   * 「ここから分岐」（`chatView.ts`の`forkFrom`）に相当する、Claude Code版の入口。
   *
   * 対象は`chatScript.ts`の`turnForkTarget`（`SHOW_TURN_FORK`）が渡す、押した発言自身のuuid。
   * `resendText`を渡すと「送った指示を書き直して送り直す」（issue #1073）になる。
   *
   * どう終わっても（成功・失敗・中止）、元のタブへ`forkFailed`を送って分岐ボタンを押せる状態に
   * 戻す。書き直しのときは`editResendResult`で成否を返し、送れなかったときは編集欄を本文入りの
   * まま残させる。
   */
  private async forkFromTurn(
    entry: ClaudePanel,
    targetUuid: string,
    resendText?: string,
    restoreFiles = false,
  ): Promise<void> {
    let sent = false;
    try {
      sent = await this.tryForkFromTurn(entry, targetUuid, resendText, restoreFiles);
    } catch (e) {
      this.reportError(e);
    }
    void entry.panel?.webview.postMessage({ type: 'forkFailed', turnId: targetUuid });
    if (resendText !== undefined) {
      void entry.panel?.webview.postMessage({ type: 'editResendResult', ok: sent });
    }
  }

  /**
   * 押したときの事前検証をして、分岐先を開く。開けたら`true`。
   *
   * 切る位置は元のtranscript（生のjsonl）で対象の発言の`parentUuid`を引いて決める
   * （`forkPoint.ts`）。compactより前の発言・見つからない発言・応答中にファイルも戻す修正では、タブを
   * 開かずに理由を出して止める。対象が会話の最初の発言なら、分岐ではなく新しい会話として開く。
   *
   * ファイルも戻す書き直しでは、ファイルを戻してから分岐先を開く（送った本文が戻した後の
   * ファイルで動くように）。分岐先を開けなければ、戻したファイルを元へ返す（Issue #2429）。
   */
  private async tryForkFromTurn(
    entry: ClaudePanel,
    targetUuid: string,
    resendText: string | undefined,
    restoreFiles: boolean,
  ): Promise<boolean> {
    const fail = (message: string): false => {
      void vscode.window.showErrorMessage(message);
      return false;
    };
    // 分岐は元のCLIプロセスへ何も送らず、別プロセスを起動するだけなので、応答中でも開ける
    // （Issue #2528）。止めるのはファイルも戻すときだけ。走っているターンがファイルを
    // 書き換えている最中に戻すと、どちらの変更が残るか決まらない
    if (restoreFiles && entry.session.getState().busy) {
      return fail('応答が終わってから分岐してください');
    }
    const threadId = entry.session.threadId;
    if (threadId === undefined) {
      return fail(
        'セッションidが確定していないため分岐できません。応答が始まってからやり直してください。',
      );
    }
    const point = await this.findForkPoint(threadId, targetUuid);
    if (point.kind === 'refused') {
      return fail(point.reason);
    }
    let undo: FileUndo | undefined;
    if (restoreFiles) {
      const rewound = await this.rewindFiles(entry, targetUuid, true);
      // 取り消し・失敗: 分岐は開かず、呼び出し側が編集欄を本文入りのまま残す
      if (rewound === undefined) return false;
      undo = rewound.undo;
    }
    // 起動の失敗は後から届くこともある。元へ返すのは1回だけにする
    let failed = false;
    const onFailed = (reason: string): void => {
      if (failed) return;
      failed = true;
      void vscode.window.showErrorMessage(
        undo === undefined ? reason : `${asSentence(reason)} ${undoNote(undo.undo())}`,
      );
    };
    const prefill = composerPrefillOf(entry.session.getState().items, targetUuid);
    const opened =
      point.kind === 'first'
        ? await this.openFromFirstTurn(entry, resendText, prefill)
        : await this.openForkFromTurn(
            threadId,
            resendText === undefined ? '分岐' : '修正',
            entry.cwd,
            { targetUuid, resumeAt: point.resumeAt },
            resendText,
            prefill,
            onFailed,
          );
    if (!opened && undo !== undefined) onFailed('分岐を開けませんでした。');
    return opened;
  }

  protected restoreBranching(entry: ClaudePanel): RestoreBranching {
    const find = async (messageId: string) => {
      const threadId = entry.session.threadId;
      const point: LocatedForkPoint =
        threadId === undefined
          ? { kind: 'refused', reason: FORK_POINT_REFUSALS.notFound }
          : await this.findForkPoint(threadId, messageId);
      return { threadId, point };
    };
    return {
      selectable: isSessionId,
      check: async (messageId) => {
        const { point } = await find(messageId);
        return point.kind === 'refused' ? point.reason : undefined;
      },
      branch: async (messageId) => {
        const { threadId, point } = await find(messageId);
        if (point.kind === 'refused') throw new Error(`${point.reason}。`);
        if (threadId === undefined) throw new Error(`${FORK_POINT_REFUSALS.notFound}。`);
        const prefill = composerPrefillOf(entry.session.getState().items, messageId);
        if (point.kind === 'first') {
          return {
            open: async () => {
              if (!(await this.openFromFirstTurn(entry, undefined, prefill)))
                throw new Error('新しい会話を開けませんでした。');
            },
          };
        }
        const cut = { targetUuid: messageId, resumeAt: point.resumeAt };
        return {
          open: (onFailed) => this.openRestoredFork(threadId, entry.cwd, cut, prefill, onFailed),
        };
      },
    };
  }

  /**
   * ファイルを戻した後の分岐先を開く（Issue #2429）。起動の失敗がすぐ届けば例外、後から届けば
   * `onFailed`で知らせる。
   */
  private async openRestoredFork(
    threadId: string,
    cwd: string,
    cut: ForkCut,
    prefill: ComposerPrefill,
    onFailed: (reason: string) => void,
  ): Promise<void> {
    let report: ((reason: string) => void) | undefined;
    const early = new Promise<string>((resolve) => {
      report = resolve;
    });
    const opened = await this.openForkFromTurn(
      threadId,
      '復元',
      cwd,
      cut,
      undefined,
      prefill,
      (reason) => report?.(reason),
    );
    if (!opened) throw new Error('分岐した会話を開けませんでした。');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        // 待ち終えた後の失敗は、呼び出し側へ直接知らせる
        report = onFailed;
        resolve(undefined);
      }, RESTORE_LAUNCH_WAIT_MS);
    });
    const reason = await Promise.race([early, waited]);
    clearTimeout(timer);
    if (reason !== undefined) throw new Error(reason);
  }

  /** 元のtranscriptで、対象の発言の切る位置を引く（Issue #2210）。 */
  private async findForkPoint(sessionId: string, targetUuid: string): Promise<LocatedForkPoint> {
    const finder = createForkPointFinder(targetUuid);
    const scan = await this.scanTranscript(sessionId, (line) => finder.push(line));
    if (scan.kind === 'unreadable' || scan.kind === 'unsearchable') {
      const reason = describeUnreadableTranscript(scan.reason);
      this.log.warn(reason);
      return { kind: 'refused', reason: `${reason}。分岐できません` };
    }
    const point: ForkPoint = scan.kind === 'read' ? finder.result() : { kind: 'notFound' };
    return point.kind === 'beforeCompact' || point.kind === 'notFound'
      ? { kind: 'refused', reason: FORK_POINT_REFUSALS[point.kind] }
      : point;
  }

  /**
   * 会話の最初の発言からの分岐・書き直し。引き継ぐ発言が無いので新しい会話として開く
   * （Codex画面の`editFromStart`と同じ考え方）。元のタブの承認方法・model・effortは引き継ぐ。
   */
  private async openFromFirstTurn(
    source: ClaudePanel,
    resendText: string | undefined,
    prefill: ComposerPrefill,
  ): Promise<boolean> {
    const inference = await this.successorInference(source);
    if (!inference.ok) {
      return false;
    }
    const sessionId = await this.openNew(
      source.cwd,
      undefined,
      { ...source.modelSettings },
      false,
      undefined,
      source.permissionMode,
      // 分岐と同じく、元のタブのプロファイルで起動する（Issue #2427）
      source.session.getProfile(),
      undefined,
      inference.launch,
      this.isLowResourceChat(source),
    );
    const opened = sessionId === undefined ? undefined : this.panels.get(sessionId);
    if (sessionId === undefined || opened === undefined) {
      return false;
    }
    if (resendText !== undefined) {
      this.inheritProfilePick(source, opened);
      return this.sendOutsideComposer(
        opened,
        resendText,
        () => this.dispatch(opened, resendText),
        () => this.postState(opened),
      );
    }
    this.prefillComposer(sessionId, opened, prefill);
    return true;
  }

  /**
   * 指定した発言の手前までを引き継いだ新しいセッションを、新しいタブで開く
   * （issue #333、Issue #2210、design.md §14.61）。
   *
   * `-r <元> --fork-session --session-id <新> --resume-session-at <切る位置>`で起動し、起動の時点で
   * 対象の発言の手前まで切り詰める。元のセッションへは何も送らず、ファイルも戻さない。
   * 1回の起動で済むので、途中まで戻った状態のタブはできない。
   *
   * 分岐のときは対象の発言の本文と画像を入力欄へ戻す。書き直しのときは書き直した本文を
   * 分岐先の最初の発言として送り、起動の成否（最初の`system/init`か、その前の失敗）が分かるまで
   * 待つ。起動に失敗したら分岐先のタブを閉じて理由を出す。古いCLIが引数を知らないときは
   * 更新が要ると伝える（`describeForkLaunchFailure`）。
   *
   * 開けて（書き直しは送れて）いれば`true`。起動の失敗は`onFailed`があればそこへ渡し、無ければ
   * 画面へ出す。
   */
  async openForkFromTurn(
    sessionId: string,
    title: string,
    cwd: string | undefined,
    cut: ForkCut,
    resendText: string | undefined,
    prefill: ComposerPrefill,
    onFailed: (reason: string) => void = (reason) => void vscode.window.showErrorMessage(reason),
  ): Promise<boolean> {
    let settle: (outcome: ForkLaunchOutcome) => void = () => undefined;
    const launched = new Promise<ForkLaunchOutcome>((resolve) => {
      settle = resolve;
    });
    const forked = await this.startForkedTab(sessionId, title, cwd, cut, (outcome) =>
      settle(outcome),
    );
    if (forked === undefined) {
      return false;
    }
    const { entry, forkId } = forked;
    const succeeded = launched.then((outcome) => {
      if (outcome.ok) {
        return true;
      }
      this.teardown(entry);
      void this.savePendingFork(forkId, undefined);
      onFailed(
        `この指示から${title}できませんでした: ${describeForkLaunchFailure(outcome.reason)}`,
      );
      return false;
    });
    if (resendText === undefined) {
      // 起動できたことは最初の発言を送るまで分からない。失敗は送る前に届くこともあり、届いたらタブを閉じる
      void succeeded;
      this.prefillComposer(forkId, entry, prefill);
      return true;
    }
    const source = this.panels.get(sessionId);
    if (source !== undefined) this.inheritProfilePick(source, entry);
    const delivered = await this.sendOutsideComposer(
      entry,
      resendText,
      () => this.dispatch(entry, resendText),
      () => this.postState(entry),
    );
    if (!delivered) {
      return false;
    }
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'この指示を書き直して送り直しています…',
      },
      () => waitForkLaunch(succeeded),
    );
  }

  /** 分岐先の入力欄へ、対象の発言の本文と画像を戻す（送信はしない）。 */
  private prefillComposer(sessionId: string, entry: ClaudePanel, prefill: ComposerPrefill): void {
    let added = false;
    prefill.images.forEach((dataUrl, index) => {
      const result = entry.attachments.add(`image-${index + 1}`, dataUrl);
      if ('reason' in result) {
        this.log.warn(`[claude fork] 画像を入力欄へ戻せませんでした: ${result.reason}`);
        return;
      }
      added = true;
    });
    if (added) {
      this.refreshSettings(entry);
    }
    if (prefill.text !== '') {
      this.insertComposerDraft(sessionId, prefill.text);
    }
  }

  /**
   * 擬似コマンドを実行する。CLIへは何も送らない（`chatView.ts`の`runPseudoCommand`と
   * 同じ考え方）。Claude Code画面は`CLAUDE_PSEUDO_COMMANDS`（`/btw`と`/clear`）しか
   * 候補に出さないため、ここへ来る要求はそのどちらかになる。
   */
  private async runPseudoCommand(entry: ClaudePanel, call: PseudoCommandCall): Promise<void> {
    if (call.action === 'clearConversation') {
      if (call.args !== '') {
        this.log.warn(`/${call.name} は引数を受け取らないため無視します: ${call.args}`);
      }
      // クリアアイコン（`claude.clearChat`）と同じ実処理。確認・タスク管理下の拒否も共通
      await this.clearEntry(entry);
      return;
    }
    if (call.action !== 'sideQuestion') {
      // CLAUDE_PSEUDO_COMMANDSに無い動作がここへ来ることは無いが、将来増えたときに
      // 黙って何も起きない状態を作らないよう、判る形で残す
      this.log.warn(`Claude Code画面が扱わない擬似コマンドです: ${call.name}`);
      return;
    }
    const question = trimmedArgsOrUndefined(call.args);
    if (question === undefined) {
      void vscode.window.showErrorMessage(
        '脇道の質問を入力してください（例: /btw 今のタイムゾーンは？）',
      );
      return;
    }
    await this.startSideQuestion(entry, question);
  }

  /** `extension.ts` から、セカンドオピニオンの依頼先（Codex側のホスト）を注入する。 */
  setSecondOpinionHost(host: TaskSessionHost): void {
    this.secondOpinionHost = host;
  }

  /** セカンドオピニオンでもう一方のCLI（Codex）を開く口（Issue #2925）。 */
  setSecondOpinionPeerHost(host: TaskSessionHost): void {
    this.secondOpinionPeerHost = host;
  }

  /** 場面の台帳で再考する（Issue #2065）。台帳が埋まっていなければ、作業中のAIへ差し込む。 */
  private async startReconsiderationFor(entry: ClaudePanel): Promise<void> {
    const host = this.secondOpinionHost;
    if (host === undefined) {
      void vscode.window.showErrorMessage('再考の依頼先（Claude Code）を利用できません');
      return;
    }
    await startSecondOpinion(
      this.secondOpinionPortFor(entry),
      host,
      this.secondOpinionRegistry,
      this.log,
      undefined,
      (model) => effortsFor(this.modelsFor(entry), model, CLAUDE_EFFORTS),
      this.advisorStore,
      { ledgers: this.ledgerStore },
    );
  }

  /**
   * セカンドオピニオン（Issue #894）を起動する。
   *
   * 脇道の質問（`startSideQuestion`）と違い、この会話は一切渡さない。独立したClaude Code
   * セッション（Issue #2923）が起動時点の成果物と依頼文だけを見て評価し、その結果をこの会話へ表示する
   * （この会話へ発言として送り返すことはしない）。
   */
  private async startSecondOpinionFor(entry: ClaudePanel): Promise<void> {
    const host = this.secondOpinionHost;
    if (host === undefined) {
      void vscode.window.showErrorMessage(
        'セカンドオピニオンの依頼先（Claude Code）を利用できません',
      );
      return;
    }
    await startSecondOpinion(
      this.secondOpinionPortFor(entry),
      host,
      this.secondOpinionRegistry,
      this.log,
      undefined,
      (model) => effortsFor(this.modelsFor(entry), model, CLAUDE_EFFORTS),
      this.advisorStore,
    );
  }

  /**
   * パネルが閉じたら相談相手も閉じる（Issue #929）。
   *
   * 会話が消えた後もセッションが生き残ると、誰にも見えないままCodexのプロセスと
   * ロールアウトだけが増える。
   */
  protected override onTeardown(entry: ClaudePanel): void {
    entry.advisor?.dispose();
    try {
      this.autoMcp.get(entry)?.close();
    } catch (error) {
      this.log.warn(
        `自動MCPを解放できませんでした: ${error instanceof Error ? error.message : String(error)}`,
      );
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
    if (entry.idleShutdownTimer !== undefined) {
      clearTimeout(entry.idleShutdownTimer);
      entry.idleShutdownTimer = undefined;
    }
    endSecondOpinionConsult(entry.secondOpinionKey, this.advisorStore, 'parentDisposed');
    this.ledgerStore.delete(entry.secondOpinionKey);
    this.handoffDrafts.delete(entry.secondOpinionKey);
    // 自動返信（Issue #1353）の返信役も同じ理由で残さない（元のタブを閉じたとき）
    entry.autoReplyAgent?.close('tabClosed');
    entry.autoReplyAgent = undefined;
    entry.autoReplyReflexAbort.abort();
  }

  /** 拡張機能の終了時に、残っている相談相手をすべて閉じる（Issue #929）。 */
  protected override onDispose(): void {
    this.advisorStore.closeAll('shutdown');
    this.handoffDrafts.clear();
    // 進行中のsandboxの確認が起動した子プロセスを残さない（Issue #1545）
    this.sandboxProbe.dispose();
    this.profileUsage?.disposeAll();
    if (this.accountPollTimer !== undefined) {
      clearInterval(this.accountPollTimer);
      this.accountPollTimer = undefined;
    }
    if (this.usageRetryTimer !== undefined) {
      clearTimeout(this.usageRetryTimer);
      this.usageRetryTimer = undefined;
    }
  }

  /**
   * 会話が動いていなくても稼働中のアカウントの使用率を見に行く（Issue #1924）。
   * 自動切り替えが無効でもサイドバーの使用率を古くしないため、常に回す（Issue #1955）。
   * 実際に`claude`を起動する間隔は`ClaudeUsageProbe`が使用率に応じて決める。
   */
  private startAccountPolling(): void {
    this.accountPollTimer = setInterval(() => {
      void this.pollAccounts();
    }, ACCOUNT_POLL_INTERVAL_MS);
    this.accountPollTimer.unref();
  }

  private async pollAccounts(): Promise<void> {
    await Promise.allSettled([
      this.refreshUsage(),
      // 待機中のアカウントの記録も古くしない（Issue #1943）。計測の間隔は60分。
      // 自動切り替えが無効なら`pollStandby`が何もしない
      this.accounts?.pollStandby(Date.now()),
    ]);
    // 他のウィンドウが記録した分も含めて、サイドバーの一覧を描き直す
    await this.accounts?.usageChanged();
  }

  /**
   * 稼働中のアカウントの使用率を、間隔に関わらず取り直す（Issue #1955）。
   * アカウントを切り替えた直後に呼ぶ。
   */
  async refreshUsageNow(): Promise<void> {
    const usage = await this.usageProbe.readFresh();
    if (usage !== undefined) {
      this.onUsage(usage);
      return;
    }
    // 取れなかったら、次のポーリングを待たずに1回だけ取り直す。取得権を持つ他のウィンドウがあれば
    // 再試行の間隔で`read`が何もしないので、`claude`の過剰な起動にはならない
    this.usageRetryTimer ??= setTimeout(() => {
      this.usageRetryTimer = undefined;
      void this.usageProbe.readFresh().then((retried) => {
        if (retried !== undefined) {
          this.onUsage(retried);
        }
      });
    }, USAGE_RETRY_DELAY_MS);
    this.usageRetryTimer.unref();
  }

  /**
   * アカウントを切り替えた後、休止できる会話のCLIを終了する。次の送信で新しい認証のまま
   * `--resume`して起動し直す。動いているターンは壊さない。
   */
  async restartIdleSessions(): Promise<void> {
    await Promise.all(
      // プロファイルの会話は全体のログインに依らないので、再起動しない（Issue #2427）
      [...this.allPanels()]
        // ローカルの会話はアカウントを使わない（Issue #2422）
        .filter((entry) => entry.session.profileId === undefined && !this.isModelFixed(entry))
        .map((entry) =>
          entry.session
            .suspend({ cwd: entry.cwd, config: () => this.configFor(entry) })
            .catch((e: unknown) => {
              this.log.warn(
                `アカウント切り替え後にCLIを終了できませんでした: ${e instanceof Error ? e.message : String(e)}`,
              );
              return false;
            }),
        ),
    );
  }

  /** 履歴が`<claudeHome>/profiles/<id>/projects/`にある会話の、プロファイル。 */
  private profileOwning(sessionId: string): TranscriptProfile | undefined {
    return profileLaunchFromTranscript(
      this.claudeHome,
      this.store.knownTranscriptPath(sessionId),
      this.profileNames,
      existsSync,
      readSettingsIfExistsSync,
    );
  }

  /**
   * その会話で選べるモデル一覧（Issue #2427）。プロファイルの会話は、自分のCLIが返した一覧
   * （無ければ同じプロファイルの別の会話の一覧）を優先し、届くまでは全体の一覧を使う。
   */
  private modelsFor(entry: ClaudePanel): ModelInfo[] {
    const id = entry.session.profileId;
    if (id !== undefined) {
      const own = entry.session.getAvailableModels() ?? this.profileModels.get(id);
      if (own !== undefined) return own;
    }
    return this.settings.claudeSnapshot().models;
  }

  /** 削除したプロファイルの表示名・モデル一覧・使用率を捨てる（Issue #2427）。 */
  forgetProfile(profileId: string): void {
    this.profileNames.delete(profileId);
    this.profileModels.delete(profileId);
    this.profileUsage?.dispose(profileId);
  }

  /** そのプロファイルで開いている会話の数（削除前の確認に使う。Issue #2427）。 */
  countOpenWithProfile(profileId: string): number {
    let count = 0;
    for (const entry of this.panels.values()) {
      if (!entry.disposed && entry.session.profileId === profileId) count += 1;
    }
    return count;
  }

  /** ログインのコマンド。設定のCLIのパスで組む。 */
  private loginCommandFor(configDir: string): string {
    return profileLoginCommand(configDir, this.claudePath());
  }

  /**
   * 工程の会話を開くプロファイルの起動情報を決める（Issue #2427）。通知は出さず、決められなければ
   * 例外を投げる。ここで既定のアカウントへ落とすと、別のアカウントの枠を黙って使ってしまう。
   */
  private async resolveProfileLaunchForTask(
    profileId: string,
    cwd: string,
  ): Promise<ClaudeProfileLaunch> {
    const decision = await decideProfileLaunch(profileId, cwd, {
      store: this.profileStore,
      claudeHome: this.claudeHome,
      ensureLayout: ensureProfileLayout,
      shareMemory: shareProjectMemory,
      readDefaultSettings: readSettingsIfExists,
      warn: (message) => this.log.warn(message),
    });
    if (decision.kind === 'error') {
      throw new Error(`runのプロファイルで会話を開けません: ${decision.message}`);
    }
    if (decision.kind === 'loginRequired') {
      throw new Error(
        `runのプロファイル「${sanitizeInlineText(decision.name, 60)}」はログインしていません。` +
          `ターミナルで次を実行してログインしてください: ${this.loginCommandFor(decision.configDir)}`,
      );
    }
    if (decision.launch.name !== undefined) {
      this.profileNames.set(decision.launch.id, decision.launch.name);
    }
    return decision.launch;
  }

  /**
   * runを開くプロファイルを、名前かIDから決めて起動してよいか確かめる（Issue #2427）。
   * 画面の通知は出さず、断る理由を返す（呼び出し元はエージェント）。既定のアカウントへは落とさない。
   */
  private async resolveProfileForRun(
    ref: string,
    folder: string | undefined,
  ): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
    if (this.profileStore === undefined) {
      return { ok: false, reason: 'プロファイルを使えません' };
    }
    if (folder === undefined) {
      return { ok: false, reason: 'このチャットのフォルダが決まっていないため起動できません' };
    }
    const resolved = resolveProfileRef(ref, await this.profileStore.list());
    if (!resolved.ok) return resolved;
    const decision = await decideProfileLaunch(resolved.id, folder, {
      store: this.profileStore,
      claudeHome: this.claudeHome,
      ensureLayout: ensureProfileLayout,
      shareMemory: shareProjectMemory,
      readDefaultSettings: readSettingsIfExists,
      warn: (message) => this.log.warn(message),
    });
    if (decision.kind === 'error') {
      return { ok: false, reason: sanitizeInlineText(decision.message, 300) };
    }
    if (decision.kind === 'loginRequired') {
      return {
        ok: false,
        reason:
          `プロファイル「${sanitizeInlineText(decision.name, 60)}」はログインしていません。` +
          `ターミナルで次を実行してログインしてから、もう一度起動してください: ${this.loginCommandFor(decision.configDir)}`,
      };
    }
    return { ok: true, id: resolved.id };
  }

  /** プロファイルの保存先を渡す（Issue #2427）。 */
  setProfileStore(store: ClaudeProfileStore): void {
    this.profileStore = store;
    if (this.globalStorageDir !== undefined) {
      this.profileUsage?.disposeAll();
      this.profileUsage = new ProfileUsageProbes(
        this.claudePath,
        this.log,
        store,
        join(this.globalStorageDir, 'claude-profile-usage'),
      );
    }
    // resumeの解決は同期なので、表示名は先に読んでおく（読めなければIDを出す）
    void store
      .list()
      .then((profiles) => {
        for (const p of profiles) this.profileNames.set(p.id, p.name);
      })
      .catch((e: unknown) => {
        // 表示名が出ないだけで、resumeはIDで続けられる
        this.log.warn(
          `Claudeのプロファイルを読めません: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
  }

  /**
   * プロファイルIDから起動情報を解決する（Issue #2427）。webviewから来たIDは信用せず、
   * 保存先に結び付け直してレイアウトを整える。失敗したら理由を出して`undefined`を返す。
   */
  private async resolveProfileLaunch(
    profileId: string,
    cwd: string,
  ): Promise<ClaudeProfileLaunch | undefined> {
    const decision = await decideProfileLaunch(profileId, cwd, {
      store: this.profileStore,
      claudeHome: this.claudeHome,
      ensureLayout: ensureProfileLayout,
      shareMemory: shareProjectMemory,
      readDefaultSettings: readSettingsIfExists,
      warn: (message) => this.log.warn(message),
    });
    if (decision.kind === 'error') {
      void vscode.window.showErrorMessage(decision.message);
      return undefined;
    }
    if (decision.kind === 'loginRequired') {
      const login = 'ターミナルでログイン';
      const command = this.loginCommandFor(decision.configDir);
      void vscode.window
        .showWarningMessage(
          `プロファイル「${decision.name}」はログインしていません。ログインしてから開き直してください。`,
          login,
        )
        .then((picked) => {
          if (picked === login) typeLoginCommand(command);
        });
      return undefined;
    }
    if (decision.launch.name !== undefined) {
      this.profileNames.set(decision.launch.id, decision.launch.name);
    }
    return decision.launch;
  }

  /**
   * プロファイルの会話が認証切れで落ちたら、その会話にだけ再ログインを案内する（Issue #2427）。
   * 既定のアカウントへは切り替えない。ログインのコマンドはプロファイルの設定ディレクトリを
   * 指すため、他のプロファイルや既定のアカウントの資格情報には触れない。
   */
  private maybeNoteProfileAuthExpired(
    entry: ClaudePanel,
    state: ChatState,
    turnFinished: boolean,
  ): void {
    const profile = entry.session.getProfile();
    if (
      profile === undefined ||
      !shouldNoteProfileAuthExpired({
        turnFinished,
        disposed: entry.disposed,
        hasProfile: true,
        turnFailed: state.turnFailed,
        turnAuthFailed: state.turnAuthFailed,
        turnCompletionSeq: state.turnCompletionSeq,
        lastNoticeSeq: entry.authNoticeSeq,
      })
    ) {
      return;
    }
    entry.authNoticeSeq = state.turnCompletionSeq;
    void this.noteProfileAuthExpired(entry, profile, state.turnCompletionSeq);
  }

  private async noteProfileAuthExpired(
    entry: ClaudePanel,
    profile: ClaudeProfileLaunch,
    seq: number,
  ): Promise<void> {
    const stored = await this.profileStore?.get(profile.id).catch(() => undefined);
    const name = stored?.name ?? profile.id;
    const command = this.loginCommandFor(profile.configDir);
    entry.session.noteLocalEvent(
      `profile-auth-expired-${String(seq)}`,
      `この会話のプロファイル（${name}）の認証が切れています。ターミナルで \`${command}\` を実行して再ログインし、もう一度送ってください。既定のアカウントには切り替えていません。`,
    );
    const login = 'ターミナルでログイン';
    void vscode.window
      .showWarningMessage(
        `「${entry.title}」のプロファイル（${name}）の認証が切れています。再ログインしてください。`,
        login,
      )
      .then((picked) => {
        if (picked === login) {
          typeLoginCommand(command);
        }
      });
  }

  /**
   * 上限で止まった会話の最終手段（Issue #1924）。アカウントを切り替え、切り替えられたときだけ
   * 止まった会話へ「続けて」を送る。同じ上限の通知で複数の会話が止まっても、切り替えは1回に
   * 揃え、残りの会話は切り替え済みのアカウントで続けるだけにする。
   */
  private maybeSwitchOnLimit(entry: ClaudePanel, state: ChatState, turnFinished: boolean): void {
    if (
      !turnFinished ||
      this.accounts === undefined ||
      entry.disposed ||
      entry.panel === undefined ||
      // プロファイルの会話は別アカウントなので、全体のアカウントへ切り替えても直らない（Issue #2427）
      entry.session.profileId !== undefined ||
      // ローカルの会話はアカウントを使わない（Issue #2422）
      this.isModelFixed(entry) ||
      entry.limitAutoResume.suppressed ||
      !stoppedByUsageLimit(state)
    ) {
      return;
    }
    const limitKey = String(state.usage?.resetsAt ?? 'unknown');
    if (entry.limitSwitchKey === limitKey) {
      return;
    }
    entry.limitSwitchKey = limitKey;
    void this.switchAndContinue(entry, limitKey, state.turnCompletionSeq, {
      limitLabel: state.usage?.limitLabel,
      resetsAt: state.usage?.resetsAt,
    });
  }

  private async switchAndContinue(
    entry: ClaudePanel,
    limitKey: string,
    turnCompletionSeq: number,
    hit: LimitHit,
  ): Promise<void> {
    const accounts = this.accounts;
    if (accounts === undefined) {
      return;
    }
    try {
      const recent = this.lastLimitSwitch;
      if (
        recent === undefined ||
        recent.key !== limitKey ||
        Date.now() - recent.at > LIMIT_SWITCH_MEMO_MS
      ) {
        const outcome = await accounts.switchOnLimit(hit);
        if (!outcome.switched) {
          return;
        }
        this.lastLimitSwitch = { key: limitKey, at: Date.now() };
      }
      const state = entry.session.getState();
      if (
        entry.disposed ||
        entry.panel === undefined ||
        entry.limitAutoResume.suppressed ||
        state.busy ||
        !state.turnFailed ||
        state.turnCompletionSeq !== turnCompletionSeq
      ) {
        return;
      }
      // 切り替えた後は、既存の「解除まで待つ」予約を畳んで、すぐ続ける
      this.cancelLimitAutoResume(entry);
      entry.session.noteLocalEvent(
        `accountSwitch:${Date.now()}`,
        'アカウントを切り替えたため自動で続行しています',
      );
      entry.session.send(LIMIT_AUTO_RESUME_INSTRUCTION);
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * セカンドオピニオンの差し込み口を1つ作る。
   *
   * 起動（`startSecondOpinion`）と追加の相談（`continueSecondOpinion`）で同じものを使う。
   */
  private secondOpinionPortFor(entry: ClaudePanel): SecondOpinionPanelPort {
    return {
      // 親のターンが走っている間は、セッションを開く直前で待たせる（Issue #949）
      ...secondOpinionParentPortFor(entry),
      provider: 'claude',
      claudeProfileId: entry.session.profileId,
      peerHost: this.secondOpinionPeerHost,
      parentSessionId: entry.secondOpinionKey,
      cwd: entry.cwd,
      reviewEvidenceStore: this.completionEvidenceStore,
      lastAssistantResponse: () => lastNonEmptyAgentMessageText(entry.session.getState().items),
      // 要約（Issue #903）の入力。画面が持っている項目から組み立てるだけで、
      // 親セッションへは何も送らない
      conversationTranscript: () =>
        buildTranscriptMarkdown(entry.session.getState().items, 'Claude Code'),
      executionRecords: () =>
        buildExecutionRecordMarkdown(entry.session.getState().items, 'Claude Code'),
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
        const outcome = entry.session.sendOrQueue(text, []);
        // 人が送った指示と同じ扱いで作業記録へ残す（Codex画面の `reportActivity` と揃える）。
        // 承認を経た本人の指示であり、記録から落とすと日報に穴が空く
        const sessionId = entry.session.threadId;
        if (sessionId !== undefined) {
          this.onActivity({ sessionId, cwd: entry.cwd, kind: 'prompt', text });
        }
        return Promise.resolve(outcome);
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
      // 要約の会話記録は親の会話の写しを含むので、終わったら消す（Issue #2923）
      discardClaudeRecord: (sessionId) =>
        removeClaudeTranscript((id) => this.store.resolveTranscriptPathOrThrow(id), sessionId),
    };
  }

  /**
   * 脇道の質問を送る（issue #334、design.md §14.62、Codexの `/btw` 相当）。
   *
   * Codex側（`chatView.ts`の`startSideQuestion`）は`thread/fork`で新しいタブを開き、
   * そこへ普通の会話として質問と応答を差し込む。Claude Codeの`side_question`は
   * 新しいセッションを作らない1往復の制御要求のため、同じタブの中に
   * `kind:'sideQuestion'`の1項目として残す（`ClaudeStreamSession.noteSideQuestion`）。
   * これは実際のCLIとのやり取り（transcript）には一切乗らない、拡張機能側だけの表示
   * （design.md §14.62で実測済み）。
   *
   * このタブで過去に送った脇道の質問（`entry.sideQuestionHistory`）を`history`として
   * 添え、`/btw`を連続で送ったときに前のやり取りを踏まえられるようにする
   * （本流の会話そのものは踏まえない。`control.ts`の`buildSideQuestionRequest`参照）。
   * `sideQuestionHistory`は無制限に伸びないよう`capSideQuestionHistory`で直近
   * `MAX_SIDE_QUESTION_HISTORY`件へ収める（`sideQuestion.ts`参照）。
   */
  private async startSideQuestion(entry: ClaudePanel, question: string): Promise<void> {
    const id = `sideQuestion:${randomUUID()}`;
    entry.session.noteSideQuestion(id, pendingSideQuestionDisplay(question));

    const result = await entry.session.askSideQuestion(
      question,
      entry.sideQuestionHistory,
      (progress) => {
        const display = progressSideQuestionDisplay(question, progress);
        if (display !== undefined) {
          entry.session.noteSideQuestion(id, display);
        }
      },
    );

    entry.session.noteSideQuestion(id, finishedSideQuestionDisplay(question, result));
    if (result.ok && result.response !== undefined) {
      const historyEntry: SideQuestionHistoryEntry = {
        question,
        response: result.response,
        fallbackNotice:
          result.refusalFallback === undefined
            ? undefined
            : `${result.refusalFallback.originalModel} が拒否したため ${result.refusalFallback.fallbackModel} が応答`,
      };
      entry.sideQuestionHistory = capSideQuestionHistory([
        ...entry.sideQuestionHistory,
        historyEntry,
      ]);
    }
  }

  /**
   * 統括ページから投げられた脇道の質問（Issue #1261）。
   *
   * タブ側の`/btw`（`startSideQuestion`）との違いは、`noteSideQuestion`を呼ばないこと。
   * 呼ぶと`kind:'sideQuestion'`の項目が会話へ積まれ、統括ページから投げた質問と回答が
   * タブに残ってしまう（受入基準「本流の会話に残さない」）。CLIとのやり取り
   * （transcript）にはもともと乗らない（design.md §14.62の実測）。
   *
   * 同じタブの過去の脇道の質問（`sideQuestionHistory`）は共有する。`/btw`と統括ページの
   * どちらから聞いても、前のやり取りを踏まえた続きを聞けるようにする。
   */
  protected override async runSideQuestion(
    entry: ClaudePanel,
    question: string,
    signal: AbortSignal,
  ): Promise<string> {
    // CLIが応答を返さないまま黙ると`askSideQuestion`は解決しない（解けるのはプロセスの
    // 破棄時だけ。`streamSession.ts`）。統括ページから投げた質問はタブを持たず、人が
    // タブを閉じて打ち切る逃げ道が無いため、待つ側をここで区切る。CLIへ送った要求
    // そのものは取り消せないので、後から応答が来ても捨てられるだけになる
    const result = await Promise.race([
      entry.session.askSideQuestion(question, entry.sideQuestionHistory),
      abortAsRejection(signal),
    ]);
    if (!result.ok || result.response === undefined) {
      throw new Error(describeSideQuestionError(result.error));
    }
    // 封筒は成功でも、モデルが文章で答えていないことがある（`synthetic`のJSDoc）。
    // CLIが生成した英語のプレースホルダをそのまま回答として出さない
    if (result.synthetic === true) {
      throw new Error(describeSyntheticSideQuestionResponse(result.response));
    }
    entry.sideQuestionHistory = capSideQuestionHistory([
      ...entry.sideQuestionHistory,
      {
        question,
        response: result.response,
        fallbackNotice:
          result.refusalFallback === undefined
            ? undefined
            : `${result.refusalFallback.originalModel} が拒否したため ${result.refusalFallback.fallbackModel} が応答`,
      },
    ]);
    return result.refusalFallback === undefined
      ? result.response
      : `${result.response}\n\n（${result.refusalFallback.originalModel} が拒否したため ${result.refusalFallback.fallbackModel} が応答しました）`;
  }

  /**
   * skillsを読み直す（issue #202、design.md TP-90）。設定パネルの「読み直す」ボタンから
   * `claude.reloadSkills` コマンド経由で呼ばれる（`newSession`と同じ、設定パネルの
   * webview→VS Codeコマンド→この画面の管理クラス、という橋渡し。設定パネルは
   * 単発プロセスの`ClaudeSkillsProbe`しか持たず、既に開いている会話のプロセスへは
   * 直接触れないため）。
   *
   * 開いている会話それぞれの生きているプロセスへ`reload_skills`を送り、結果を会話に
   * 1行残す。`entry.session.reloadSkills()`はプロセスが無ければ`undefined`を返すため、
   * タブを閉じている（プロセスが無い）会話には何も残さない（`undefined`を「対象外」と
   * 見なす。`checkMcpStatus`と対称の判断）。
   */
  async reloadSkillsForOpenSessions(): Promise<void> {
    for (const entry of this.panels.values()) {
      const result = await entry.session.reloadSkills();
      if (result === undefined) {
        continue;
      }
      entry.session.noteLocalEvent(
        `reloadSkills:${randomUUID()}`,
        result.ok
          ? `設定 ・ skillsを読み直しました（${result.skills.length}件）`
          : `設定 ・ skillsを読み直せませんでした: ${result.reason}`,
      );
    }
  }

  /**
   * `--resume` は過去のやり取りを流さないため、transcriptを読んで初期表示にする。
   * TODO一覧も同じtranscriptから最後の内容を拾い、専用表示の初期値に使う。
   */
  private async readTranscript(sessionId: string): Promise<{
    items: ChatState['items'];
    todos: ChatState['todos'];
    todoHistory: ChatState['todoHistory'];
    /** 応答に残っていたモデル（Issue #2422）。履歴を読めなければ、どのモデルの応答も無い扱い。 */
    models: TranscriptModels;
    /** 記録があるのに読めなかった理由（Issue #2824）。記録が無いと確かめられたときは付けない。 */
    readError?: string;
    /** 読めないフォルダーがあって、記録が無いと言い切れない理由（Issue #2824）。中身は空。 */
    searchError?: string;
  }> {
    const builder = createTranscriptBuilder();
    const scanner = new TranscriptModelScanner();
    const scan = await this.scanTranscript(sessionId, (line) => {
      builder.push(line);
      scanner.push(line);
    });
    if (scan.kind === 'read') {
      return { ...builder.result(), models: scanner.result() };
    }
    // 途中まで読めた分は、全部の履歴に見えるため出さない
    const empty = { items: [], todos: [], todoHistory: [], models: { hasCloud: false } };
    switch (scan.kind) {
      case 'missing':
        return empty;
      case 'unreadable':
        return { ...empty, readError: scan.reason };
      case 'unsearchable':
        return { ...empty, searchError: scan.reason };
    }
  }

  /** 会話の記録を探し、1行ずつ`push`へ流し込む。読めなかった理由と「無い」を分けて返す（Issue #2824）。 */
  private async scanTranscript(
    sessionId: string,
    push: (line: string) => void,
  ): Promise<TranscriptScan> {
    let filePath: string | undefined;
    try {
      filePath = await this.store.resolveTranscriptPathOrThrow(sessionId);
    } catch (e) {
      return { kind: 'unsearchable', reason: e instanceof Error ? e.message : String(e) };
    }
    if (filePath === undefined) {
      return { kind: 'missing' };
    }
    // 全文・行配列を経由せず1行ずつ流し込む。`forEachLine` を持たないポート（テストの
    // フェイク等）では `readTextFile` へ退避する（issue #1325）
    if (this.fs.forEachLine !== undefined) {
      if (await this.fs.forEachLine(filePath, push)) {
        return { kind: 'read' };
      }
    } else {
      const content = await this.fs.readTextFile(filePath);
      if (content !== undefined) {
        content.split('\n').forEach((line) => push(line));
        return { kind: 'read' };
      }
    }
    const failure = await this.fs.readFailure?.(filePath);
    return failure?.missing === true
      ? { kind: 'missing' }
      : { kind: 'unreadable', reason: failure?.reason ?? '読み取りに失敗しました' };
  }

  /**
   * オーケストレータモードのタブを表示専用で預かる（Issue #1775）。CLIは起動せず、transcriptから
   * 会話を表示するだけにする。続きは`openTaskSession`がこのタブを引き取って開く。
   * 引き取りと入れ違わないよう、`panels`への登録はtranscriptを読む前に済ませる。
   */
  private async holdTaskPanel(panel: vscode.WebviewPanel, sessionId: string): Promise<void> {
    // CLIを起動しないためcwdは使わないが、entryの組み立てに要る
    const cwd = currentWorkspaceFolder()?.uri.fsPath ?? '';
    const entry = this.buildEntry(cwd, panel.title, true, undefined, panel.title);
    this.holdRestoredTaskPanel(entry, sessionId, panel);
    const transcript = await this.readTranscript(sessionId);
    if (entry.disposed) {
      return;
    }
    entry.session.showReadOnly(sessionId, {
      initialItems: transcript.items,
      initialTodos: transcript.todos,
      initialTodoHistory: transcript.todoHistory,
    });
    entry.session.noteLocalEvent('held-task-panel', HELD_TASK_PANEL_NOTICE);
    this.noteUnreadableTranscript(entry, transcript.readError ?? transcript.searchError);
  }

  /**
   * リロード後にVSCodeが復元したパネルを引き取る。
   * webview側が `setState` で保持していたセッションidを使い、会話を読み直す。
   */
  async restorePanel(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
    const sessionId = readPersistedThreadId(state);
    if (sessionId === undefined || this.panels.has(sessionId)) {
      // どのセッションか判らないパネル、および二重に復元されたパネルは操作できない
      panel.dispose();
      return;
    }
    if (this.isTaskManagedThread(sessionId)) {
      if (this.holdsRestoredTaskPanel(sessionId)) {
        await this.holdTaskPanel(panel, sessionId);
        return;
      }
      // タスク管理下のセッション。汎用復元はここで手を引く（design.md §16.10の7）
      panel.dispose();
      return;
    }

    // 最初のresultの前に再読込された分岐。transcriptがまだ無いので元idから分岐し直す
    const pendingFork = this.pendingForks?.get<Record<string, PendingForkRecord | undefined>>(
      PENDING_FORKS_KEY,
      {},
    )[sessionId];
    if (pendingFork !== undefined) {
      await this.restorePendingFork(panel, sessionId, pendingFork);
      return;
    }

    // 復元されたパネルはcwdを保持していない。transcriptの素性から取り戻す
    const cwd = (await this.store.resolveCwd(sessionId)) ?? currentWorkspaceFolder()?.uri.fsPath;
    if (cwd === undefined) {
      const { readError, searchError } = await this.readTranscript(sessionId);
      const unreadable = readError ?? searchError;
      void vscode.window.showErrorMessage(
        `作業ディレクトリを特定できませんでした${unreadable === undefined ? '' : `。${describeUnreadableTranscript(unreadable)}`}`,
      );
      panel.dispose();
      return;
    }

    const entry = this.buildEntry(
      cwd,
      LABEL,
      false,
      undefined,
      undefined,
      this.initialModelSettings(undefined, sessionId),
    );
    this.attachPanel(entry, panel);
    this.panels.set(sessionId, entry);
    // 起動引数を組む`configFor`より前に割り当てる（Issue #1305）
    if (advisorEnabled()) await this.registerAdvisor(entry, sessionId);
    if (entry.disposed) return;
    this.registerSessionMessaging(entry, sessionId);
    await this.startFromTranscript(entry, sessionId, sessionId, async (transcript) => {
      // 記録を読めない間は作業ディレクトリも分からないことがある。やり直しで読めたら引き直す（Issue #2824）
      entry.cwd = (await this.store.resolveCwd(sessionId)) ?? entry.cwd;
      return {
        cwd: entry.cwd,
        target: { kind: 'resume', sessionId },
        sessionId: undefined,
        initialItems: transcript.items,
        initialTodos: transcript.todos,
        initialTodoHistory: transcript.todoHistory,
        // 人が付けた名前があれば開いた時点からタブ名に反映する（issue #199）
        initialName: this.store.getName(sessionId),
      };
    });
    if (entry.disposed) return;
    entry.limitAutoResume.restore(state);
  }

  /** 最初のresult前の分岐を、元idからの分岐で起動し直して復元する（Issue #2209）。 */
  private async restorePendingFork(
    panel: vscode.WebviewPanel,
    forkId: string,
    pending: PendingForkRecord,
  ): Promise<void> {
    const entry = this.buildEntry(
      pending.cwd,
      LABEL,
      false,
      undefined,
      undefined,
      this.initialModelSettings(undefined, forkId),
      false,
      pending.permissionMode,
    );
    this.attachPanel(entry, panel);
    this.panels.set(forkId, entry);
    if (advisorEnabled()) await this.registerAdvisor(entry, forkId);
    if (entry.disposed) return;
    this.registerSessionMessaging(entry, forkId);
    // 途中の発言からの分岐は、最初の起動と同じ位置で切って起動し直す（Issue #2210）
    const cut = readForkCut(pending.cut);
    entry.session.onForkSettled = (id) => this.settleFork(pending.sourceId, id);
    await this.startFromTranscript(entry, forkId, pending.sourceId, (source) => {
      const transcript = cutTranscript(source, cut);
      return {
        cwd: pending.cwd,
        target: forkTarget(pending.sourceId, cut),
        sessionId: forkId,
        initialItems: transcript.items,
        initialTodos: transcript.todos,
        initialTodoHistory: transcript.todoHistory,
        initialName: this.store.getName(forkId),
      };
    });
  }

  /**
   * 名前を変更する（issue #199、design.md §14.35）。Codex画面の `renameActive`
   * （`chatView.ts`）と同じ「アクティブなタブが対象」というUXに揃える。
   *
   * 表示用の名前は拡張機能側（`ClaudeSessionStore`）を正として持つ設計のため
   * （`control.ts` の `buildRenameSessionRequest` のJSDoc参照）、保存が先、CLIへの
   * 送信は`ClaudeStreamSession.setName`内でのベストエフォートな副送信という順序にする。
   * 保存に失敗した場合は画面へも反映しない（保存できていないのに変わったように見せない）。
   */
  async renameActive(): Promise<void> {
    const entry = this.active;
    const sessionId = entry?.session.threadId;
    if (entry === undefined || sessionId === undefined) {
      void vscode.window.showInformationMessage('名前を変更するClaude Code画面を開いてください');
      return;
    }

    const current = entry.session.getState().name ?? this.store.getName(sessionId) ?? '';
    const name = await vscode.window.showInputBox({
      prompt: 'このセッションの名前',
      value: current,
      validateInput: (v) => (v.trim() === '' ? '名前を入力してください' : undefined),
    });
    if (name === undefined || name.trim() === '' || name === current) {
      return;
    }

    try {
      await this.applyName(entry, sessionId, name.trim());
    } catch (e) {
      this.reportError(e);
    }
  }

  /** 名前を保存する。コマンドとMission Controlの名前の変更（Issue #2160）が通る。 */
  private async applyName(entry: ClaudePanel, sessionId: string, name: string): Promise<void> {
    // 手で付けた名前を自動の付け直し（Issue #1426）で上書きしない。要約を待っている
    // 付け直しが保存の直前に印を見るため、保存より先に付ける。起動前の要約は取り下げる
    entry.autoNameTarget?.cancel();
    await this.autoName?.marks.add(pinKeyFor({ provider: 'claude', id: sessionId }));
    await this.store.rename(sessionId, name);
    entry.session.setName(name);
  }

  /**
   * いまの会話を捨てて、同じ作業フォルダで新しい会話を始める（CLIの `/clear` 相当）。
   * Codex画面の `clearActive`（`chatView.ts`）と同じUX・同じ手順に揃える。
   *
   * 会話はtranscriptに残り履歴から開き直せるため、確認は進行中のターンがあるときだけ出す。
   * タブは作り直す（`teardown` がタブごと閉じ、`openNew` が同じ列へ開く）。既存のタブを
   * 使い回すと、webviewへ配線済みのハンドラが古いセッションを掴んだまま残るため。
   */
  async clearActive(): Promise<void> {
    const entry = this.active;
    if (entry === undefined) {
      void vscode.window.showInformationMessage('クリアするClaude Code画面を開いてください');
      return;
    }
    await this.clearEntry(entry);
  }

  /**
   * 指定した画面をクリアする（`clearActive` の実処理）。
   *
   * 入力欄の `/clear`（issue #1264）は打った画面そのものを対象にしたいため、`this.active`
   * ではなく送信元の `entry` を受け取れるようにここへ切り出してある（Codex画面の
   * `clearEntry`（`chatView.ts`）と同じ）。
   */
  private async clearEntry(entry: ClaudePanel): Promise<void> {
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
  private async resetEntry(entry: ClaudePanel): Promise<void> {
    const cwd = entry.cwd;
    // 会話を消しても、このタブで選んだ承認方法は持ち越す（Issue #1888）
    const permissionMode = entry.permissionMode;
    // ローカルの会話は、消した後も同じ推論先で始める。照合できなければ消さない（Issue #2422）
    const inference = await this.successorInference(entry);
    if (!inference.ok) {
      return;
    }
    // 照合を待つ間の切り替えも反映する
    const isLowResource = this.isLowResourceChat(entry);
    this.teardown(entry);
    await this.openNew(
      cwd,
      undefined,
      undefined,
      false,
      undefined,
      permissionMode,
      undefined,
      undefined,
      inference.launch,
      isLowResource,
    );
  }

  /**
   * Mission Controlからのクリア（Issue #2160）。確認は要求元が出し済みなので、ここでは
   * ダイアログを出さず、断る理由を返す（別ウィンドウから操作した人にも見えるように）。
   */
  protected override async clearFromHub(entry: ClaudePanel): Promise<string | undefined> {
    if (entry.taskManaged) {
      return 'タスクが動かしている画面はクリアできません';
    }
    await this.resetEntry(entry);
    return undefined;
  }

  /** Mission Controlからの名前の変更（Issue #2160）。 */
  protected override async renameEntry(
    entry: ClaudePanel,
    name: string,
  ): Promise<string | undefined> {
    const sessionId = entry.session.threadId;
    if (sessionId === undefined) {
      return 'まだ始まっていない会話には名前を付けられません';
    }
    await this.applyName(entry, sessionId, name);
    return undefined;
  }

  /** Mission Controlからの分岐（Issue #2160）。`-r <id> --fork-session`で会話全体を分岐する。 */
  protected override async forkEntry(entry: ClaudePanel): Promise<string | undefined> {
    const sessionId = entry.session.threadId;
    if (sessionId === undefined) {
      return 'まだ始まっていない会話は分岐できません';
    }
    const name =
      entry.session.getState().name ?? this.store.getName(sessionId) ?? sessionId.slice(0, 8);
    await this.openFork(sessionId, `${name} (fork)`, entry.cwd);
    return undefined;
  }

  /** Mission Controlからの引き継ぎ（Issue #2160）。押下元のentryを固定して渡す。 */
  protected override startHandoffFromHub(entry: ClaudePanel): string | undefined {
    if (this.handoffPreparing.has(entry)) {
      return '引き継ぎを準備しています。終わるまでお待ちください';
    }
    void this.requestHandoff(entry, { kind: 'manual' });
    return undefined;
  }

  /**
   * 巻き戻しで戻るファイル（Issue #2160）。会話の画面の巻き戻し（`rewindFiles`）と同じdry_runを
   * 使い、確認は要求元のMission Controlが出す。
   */
  protected override async previewRewind(
    entry: ClaudePanel,
    messageId: string,
  ): Promise<{ files: string[] } | { error: string }> {
    const preview = await entry.session.previewRewindFiles(messageId);
    return preview.ok
      ? { files: preview.filesChanged }
      : {
          error: `この発言まで戻せません: ${preview.error}（CLIのバージョンや実行環境によって使えないことがあります）`,
        };
  }

  /** ファイルを発言の直前まで戻す（Issue #2160。会話の履歴には触れない）。 */
  protected override async applyRewind(
    entry: ClaudePanel,
    messageId: string,
    files: readonly string[],
  ): Promise<string | undefined> {
    const result = await this.rewindWithUndo(entry, messageId, files);
    if ('error' in result) {
      return result.error;
    }
    entry.session.noteLocalEvent(
      `rewind:${randomUUID()}`,
      `Mission Controlからファイルを発言の直前まで戻しました（会話の履歴は変わりません）`,
    );
    return undefined;
  }

  /** セッションとループだけを組み立てる。パネルはまだ作らない。 */
  private buildEntry(
    cwd: string,
    title: string,
    taskManaged: boolean,
    taskConfig: ClaudeConfig | undefined,
    pinnedName?: string,
    modelSettings: SessionModelSettings = this.initialModelSettings(taskConfig),
    lowPriority = false,
    permissionMode: string = (taskConfig ?? readClaudeConfig().claude).permissionMode,
  ): ClaudePanel {
    // 統合テストがフェイクへ差し替えている間はその起動を変えない（niceを挟むとフェイクの外で動く）
    const override = this.resolveSpawn();
    const spawnPort =
      lowPriority && override === undefined
        ? lowPrioritySpawn((message) => this.log.warn(message))
        : override;
    const session = new ClaudeStreamSession(
      this.claudePath,
      this.log,
      (state) => this.onSessionChange(entry, state),
      () => this.warnApprovalsUnavailable(),
      // 起動直後と、セッション中に増減したときに届く
      () => void this.postCommands(entry),
      // entry.approvalHandlerはsetApprovalHandlerで後から差し込まれることがあるため、
      // 構築時に固定せず呼び出しのたびに読み直す（クロージャで参照するだけ）
      (approval, rawParams) =>
        entry.approvalHandler !== undefined
          ? entry.approvalHandler(approval, rawParams)
          : Promise.resolve({ kind: 'ask' as const }),
      // 統合テスト（Issue #186）が差し替えている間だけフェイクのプロセスになる。工程セッションは
      // 低い優先度で起動する（Issue #1807）
      spawnPort,
      // 自動引き継ぎの初期値（Issue #1091）。ClaudeStreamSessionはvscodeに依存しないため、
      // 設定の読み出しはここ（view層）で行う（下の`LoopController`と同じ）
      readAutoHandoffEnabled(),
      // 自動引き継ぎの自動承認の初期値（Issue #1350）。仕組みは上と同じ二段構え
      readAutoHandoffAutoApprove(),
      // 自動返信モードの初期値（Issue #1353）。同じ理由で値だけを渡す
      readAutoReplyConfig().enabled,
      this.createOutputOffload(),
      this.claudeHome,
    );

    // プロファイルの会話のCLIが返したモデル一覧を、同じプロファイルの会話へも配る（Issue #2427）。
    // CLIの起動は増やさない。届くまでは全体の一覧のまま
    session.setOnModels((models) => {
      const id = session.profileId;
      if (id === undefined) return;
      this.profileModels.set(id, models);
      for (const other of this.panels.values()) {
        if (!other.disposed && other.session.profileId === id) this.refreshSettings(other);
      }
    });

    // resume・分岐は、元の会話の履歴があるプロファイルで起動する（Issue #2427）
    // 再開したことは会話ごとに1回だけ残す（休止からの再開でも解決関数は呼ばれる）
    const notedResume = new Set<string>();
    let usageScheduled = false;
    session.setProfileResolver((sessionId) => {
      const owner = this.profileOwning(sessionId);
      if (owner === undefined) return undefined;
      // 削除済みのプロファイルでは、CLIは履歴を見つけられずに終わる。理由を残しておく
      const { launch, notes } = resumeProfileOutcome(owner);
      if (!notedResume.has(sessionId)) {
        notedResume.add(sessionId);
        notes.forEach((text, i) => {
          session.noteLocalEvent(`profile-resume-${sessionId}-${String(i)}`, text);
          // 開いたときの1つ目は事実の記録。それ以外（開けない理由、--settingsを渡さなかった理由）はログにも残す
          if (launch === undefined || i > 0) this.log.warn(text);
        });
      }
      // 再開した会話の使用率は、launch()が戻り値を`profile`へ入れた後に1回だけ測る
      if (launch !== undefined && owner.kind !== 'deleted' && !usageScheduled) {
        usageScheduled = true;
        queueMicrotask(() => this.refreshProfileUsage(entry));
      }
      return owner.kind === 'deleted' ? 'deleted' : launch;
    });

    session.sendGuard = () => entry.localHold ?? entry.recordHold ?? this.takeoverRefusal(entry);
    session.setLocalInferenceResolver(this.local.resolve);
    const loop = new LoopController(
      (text) => this.sendFromLoop(entry, text),
      (status) => this.onLoopStatus(entry, status),
      // 停滞判定のしきい値（design.md §16.27、Issue #336）。LoopControllerはvscodeに
      // 依存しないため、設定の読み出しはここ（view層）で行う
      readWorkflowsConfig().stallRepeatCount,
      undefined,
      // 背景タスクを待つ・待たないの判断（Issue #1676）。一覧を通知するのはClaude Codeだけ
      // なので、Codex側（`chatView.ts`）には渡さない
      (message) => this.log.info(message),
    );

    const entry: ClaudePanel = {
      panel: undefined,
      lastKnownViewColumn: undefined,
      session,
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
      permissionMode,
      secondOpinionKey: randomUUID(),
      lastTurnCompletionSeq: 0,
      wasLoopRunning: false,
      approvalHandler: undefined,
      promptTransform: undefined,
      stateListeners: [],
      finishedListeners: [],
      approvalResolvedListeners: [],
      notifiedApprovalRequestIds: new Set(),
      sideQuestionHistory: [],
      limitAutoResume: new LimitAutoResume({
        enabled: () =>
          !entry.disposed &&
          entry.panel !== undefined &&
          this.takeoverRefusal(entry) === undefined &&
          readChatLimitAutoResumeEnabled(),
        state: () => entry.session.getState(),
        post: () => this.postState(entry),
        send: () => {
          entry.session.noteLocalEvent(
            `limitAutoResume:${Date.now()}`,
            '使用量上限の解除後に自動続行しています',
          );
          return entry.session.send(LIMIT_AUTO_RESUME_INSTRUCTION);
        },
        reportError: (error) => this.reportError(error),
        store: taskManaged ? undefined : this.limitResumeStore,
        storeKey: () => {
          const threadId = entry.session.getState().threadId;
          return threadId === undefined ? undefined : `claude.limitAutoResume.${threadId}`;
        },
      }),
      limitSwitchKey: undefined,
      authNoticeSeq: undefined,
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
      autoReplyAskUserQuestionInFlight: new Set(),
      idleShutdownTimer: undefined,
    };
    session.setResumeListener((outcome) => this.onResumeOutcome(entry, outcome));
    return entry;
  }

  /** `BaseChatViewManager.showPanel`（基底クラス）が新規作成時に呼ぶ、Claude Code用のパネル生成。 */
  protected override createWebviewPanel(
    entry: ClaudePanel,
    preserveFocus: boolean,
    targetViewColumn: vscode.ViewColumn | undefined,
  ): vscode.WebviewPanel {
    return vscode.window.createWebviewPanel(
      VIEW_TYPE,
      entry.title,
      { viewColumn: targetViewColumn ?? vscode.ViewColumn.Active, preserveFocus },
      buildClaudeChatPanelOptions(!this.releasesHiddenWebview(entry)),
    );
  }

  protected override warnBackgroundTabRestoreFailed(message: string): void {
    this.log.warn(message);
  }

  /** `BaseChatViewManager.attachPanel`（基底クラス）が呼ぶ、Claude Code用のwebview HTML組み立て。 */
  protected override renderPanelHtml(entry: ClaudePanel, panel: vscode.WebviewPanel): string {
    // 入力欄アイコン列の表に出すボタン（設定 agent.chat.composerButtons、issue #296）。
    // chatView.ts（Codex）と同じ配線。検証・既定への丸めはreadChatComposerButtonsConfig
    // 側（normalizeComposerButtons）が行うため、ここは警告が有ればログへ出すだけ
    const composerButtonsConfig = readChatComposerButtonsConfig();
    if (composerButtonsConfig.warning !== undefined) {
      this.log.warn(composerButtonsConfig.warning);
    }
    return renderShell(panel.webview, {
      inputLock: entry.inputLock,
      restoreHiddenView: this.releasesHiddenWebview(entry),
      agentLabel: LABEL,
      provider: 'claude',
      approvalModes: CLAUDE_PERMISSION_MODES,
      approvalCycle: APPROVAL_LEVEL_CYCLE,
      showSettings: true,
      showAgentSelector: true,
      composerButtons: composerButtonsConfig.buttons,
      turnSummaryEnabled: readChatTurnSummaryConfig().enabled,
      prosConsEnabled: readChatProsConsConfig().enabled,
      endSummaryEnabled: readChatEndSummaryConfig().enabled,
      loopEngineeringEnabled: readChatLoopEngineeringConfig().enabled,
      loopAdvisorEnabled: readLoopAdvisorConfig().enabled,
      limitAutoResumeEnabled: readChatLimitAutoResumeEnabled(),
      claudeAutoSwitchEnabled: readClaudeAutoSwitchConfig().enabled,
      reflexEnabled: this.reflexEnabledFor(entry),
      skillConfirmBeforeSend: readSkillSelectConfig().confirmBeforeSend,
      taskProfileEnabled: readTaskProfileEnabled(),
      // effort・エージェントだけ扱いが違う。黙って効かないより、効くタイミングを書くほうがまし
      settingsNote:
        'モデルと承認は今の会話にすぐ効きます。Effortは送りますが、CLIが結果を返さないため反映は確かめられません。エージェントは起動引数でのみ決まるため、変更は次のセッションから効きます。「既定」へ戻す操作も次のセッションから効きます。',
      // /review は実在しない（実測で /code-review を確認済み）。一覧に無ければボタンを隠す
      review: { mode: 'command', commandName: 'code-review' },
      // ファイルの巻き戻し（design.md「Claude Codeの巻き戻し」）。Codexは分岐で代替する
      showRewind: true,
      // 会話の途中のターンから分岐（issue #333、design.md §14.61）。Codex画面の
      // 「ここから分岐」と同じボタンを、対象を発言自身のidへ切り替えて出す
      showTurnFork: true,
      // 行頭の ! の案内（issue #5、design.md §14.29）。CodexのTUIに無い挙動
      showInputModeHints: true,
      // 他エージェントからの設定インポート（issue #200）。Codexは別のコントロールパネル
      // UI（issue #36）を持つため、二重導線を避けてClaude Code画面にだけ出す
      showImport: true,
      // 会話の1行要約（issue #203）。`/recap` はTUI由来のローカルコマンドで、Codexに
      // この概念は無いため、二重導線を避けてClaude Code画面にだけ出す
      showRecap: true,
      // 自動圧縮の窓サイズ（issue #201）。`/autocompact` もTUI由来のローカルコマンドで、
      // Codexに対応する設定は無いため、二重導線を避けてClaude Code画面にだけ出す
      showAutocompact: true,
      // CLI側のデバッグログを開く／`/debug`で診断する導線（issue #205）。どちらも
      // Codexに対応する概念が無いため、二重導線を避けてClaude Code画面にだけ出す
      showDebug: true,
      // 応答本文のMarkdown描画（issue #290、設定 agent.chat.renderMarkdown）
      renderMarkdown: readChatRenderMarkdownConfig(),
      // 送信キー（issue #288、設定 agent.chat.sendOn）。chatView.ts（Codex）と同じ配線
      sendOn: readChatSendOnConfig(),
      // 表示密度（issue #718、設定 agent.chat.density）。chatView.ts（Codex）と同じ配線
      density: readChatDensityConfig(),
      // 外装（issue #1249、設定 agent.chat.skin）。density と同じく body のクラスにだけ効く
      skin: readChatSkinConfig(),
    });
  }

  /** `BaseChatViewManager.attachPanel`（基底クラス）が配線する、webviewからのメッセージの実処理。 */
  protected override dispatchMessage(entry: ClaudePanel, message: unknown): void {
    this.handleMessage(entry, message);
  }

  /**
   * `TaskSessionHost` が返す口の実体。
   *
   * `mcpRequested` は `openTaskSession` の `input.mcp !== undefined` をそのまま渡す。
   * `false` なら `checkMessagingToolVisible` は確認そのものを行わず常に `true` を返す
   * （`TaskSession.checkMessagingToolVisible` のJSDoc参照）。
   */
  private buildTaskSession(
    entry: ClaudePanel,
    sessionId: string,
    mcpRequested = false,
  ): TaskSession {
    return {
      sessionId,
      runLoop: (plan: LoopPlan) => {
        // ループと自動返信（Issue #1353）は排他。ループを始めるときは自動返信を切る
        this.stopAutoReply(entry, 'loopStarted');
        entry.loop.start(this.withLoopDoneCheck(entry, plan), entry.session.getState().items);
      },
      send: (text: string) => this.sendOnce(entry, text),
      setPromptTransform: (transform) => {
        entry.promptTransform = transform;
      },
      onFinished: (listener) => entry.finishedListeners.push(listener),
      onStateChanged: (listener) => entry.stateListeners.push(listener),
      setApprovalHandler: (handler) => {
        entry.approvalHandler = handler;
      },
      onApprovalResolved: (listener) => entry.approvalResolvedListeners.push(listener),
      interrupt: () => {
        entry.session.interrupt();
        return Promise.resolve();
      },
      reflexEnabled: () => this.reflexEnabledFor(entry),
      pauseLoop: () => entry.loop.pause(),
      resumeLoop: () => entry.loop.resume(),
      checkMessagingToolVisible: async () => {
        if (!mcpRequested) {
          return true;
        }
        // design.md §16.21「ツールの可視性の確認」。`mcp_status`の一覧に、拡張機能が
        // 渡した名前のサーバが`connected`として現れているかを見る（`streamSession.ts`の
        // `checkMcpStatus`のJSDoc参照）
        const servers = await entry.session.checkMcpStatus();
        const server = servers?.find((s) => s.name === MESSAGING_MCP_SERVER_NAME);
        return server?.state === 'connected';
      },
      stopLoop: () => entry.loop.stop('taskStopped'),
      decideApproval: (requestId, decision) => this.resolveApproval(entry, requestId, decision),
      // 無人実行の自動圧縮（Issue #1273）。`chatView.ts`（Codex）と同じ扱いで、画面の
      // 圧縮ボタン（`this.compact`）が通す確認と`loop.noteUserAction()`は通さない。
      // Claude側の`compact()`は同期（`/compact`の発言を書くだけ）なのでPromiseへ包む
      compact: () => {
        entry.session.compact();
        return Promise.resolve();
      },
      note: (id, text) => entry.session.noteLocalEvent(id, text),
      setCloseHint: (seq) => this.setCloseHint(entry, seq, () => this.postState(entry)),
      reveal: () => this.showPanel(entry, false),
      open: (options) => this.showPanel(entry, options.preserveFocus, options.viewColumn),
      onLockedAction: (listener) => entry.lockedActionListeners.push(listener),
      rearmAutoHandoff: () => this.rearmAutoHandoff(entry),
      processInfo: () => {
        const pid = entry.session.pid;
        return pid === undefined ? undefined : { pid, shared: false };
      },
      // 一時停止（Issue #1629）。CLIとその子プロセス（MCPサーバ・Bashの子など）を終わらせて
      // タブを閉じる。会話はtranscriptに残り、再開は`-r`で開き直す
      releaseForPause: async () => {
        const pid = entry.session.pid;
        if (pid !== undefined) {
          await terminateDescendants(pid).catch((e: unknown) => {
            this.log.warn(
              `[task pause] 子プロセスを止められませんでした: ${e instanceof Error ? e.message : String(e)}`,
            );
          });
        }
        this.teardown(entry);
        return { memoryFreed: true };
      },
      // 引き継ぎで前の世代を止める（Issue #2146）。進行中のターンを中断し、子孫（Bashなど）を
      // 終わらせてからCLIを止める。タブは残し、次の送信で`--resume`できる
      haltProcess: async ({ graceMs }) => {
        const pid = entry.session.pid;
        if (pid === undefined) {
          return undefined;
        }
        entry.session.interrupt();
        await terminateDescendants(pid).catch((e: unknown) => {
          this.log.warn(
            `[task handoff] 子プロセスを止められませんでした: ${e instanceof Error ? e.message : String(e)}`,
          );
        });
        return entry.session.halt({ cwd: entry.cwd, config: () => this.configFor(entry) }, graceMs);
      },
      dispose: () => this.teardown(entry),
      isDisposed: () => entry.disposed,
    };
  }

  protected startSessionPurpose(entry: ClaudePanel): void {
    this.requestSessionPurpose(
      entry,
      'claude',
      (provider) => (provider === 'claude' ? this.claudePath() : readConfig().executablePath),
      this.log,
    );
  }

  private onSessionChange(entry: ClaudePanel, state: ChatState): void {
    if (entry.disposed) {
      return;
    }
    entry.autoNameTarget?.leaveSession(entry.session.threadId);
    // 引き継いだ後に引き継ぎ元が自分で始めたターンは、引き継ぎ先と作業が重なるため止める
    // （Issue #1790）
    if (this.shouldStopTurnAfterHandoff(entry, state)) {
      this.log.info('引き継ぎ済みのため、引き継ぎ元が自分で始めたターンを止めます');
      entry.session.interrupt();
    }
    // ターンの結果が確定した瞬間に、待たせていた指示を1件送る（issue #939、
    // `chatView.ts`の`onSessionChange`と同じ扱い）。Claude Codeは`result`の1イベントで
    // `busy: false`と`turnResultText`を同時に決めるためCodexのような順序の食い違いは
    // 起きないが、境目の意味を両画面で揃える
    const turnFinished = entry.lastTurnCompletionSeq !== state.turnCompletionSeq;
    entry.lastTurnCompletionSeq = state.turnCompletionSeq;
    if (!state.busy) entry.advisor?.endTurn();
    const reportTurn = this.trackHtmlReportTurn(entry, state, turnFinished);
    // 会話の区切りの追跡（Issue #2123）。次の指示を送る前に、終わったターンを確定させる
    this.trackConversation(entry, state);
    if (turnFinished && state.queued.length > 0) {
      entry.session.sendNextQueued();
    }
    if (turnFinished) {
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
        'claude',
        (provider) => (provider === 'claude' ? this.claudePath() : readConfig().executablePath),
        this.log,
        (id, display) => entry.session.noteEndSummary(id, display),
      );
      this.recordSessionPurposeMaterial(entry, state);
    }
    const next = deriveTitle(state, entry.pinnedName);
    if (next !== undefined && entry.title !== next) {
      entry.title = next;
    }
    // 名前が変わっていなくても、実行中／承認待ちの状態は変わりうるので毎回適用する
    // （issue #286、design.md §14.55。`chatView.ts`の`onSessionChange`と同じ扱い）
    if (entry.panel !== undefined) {
      entry.panel.title = decoratePanelTitle(
        entry.title,
        // 引き継ぎ確認待ち（Issue #1280）は`ChatState`に現れないため別に渡す
        deriveSessionActivityState(state, entry.pendingHandoff?.active === true),
      );
    }
    this.notifyNewApprovals(entry, state);
    entry.autoModel?.observe(state);
    // AskUserQuestionの自動回答（Issue #1353）はCodexには無いClaude Code固有の経路。
    // 承認カードが増えるたびに判定する（ターン完了を待たない。ツール実行中に問い合わせが
    // 来ることがあるため）
    this.maybeAutoAnswerAskUserQuestion(entry, state);
    // プロファイルの会話は別アカウントなので、その利用枠を全体（既定のアカウント）の表示へ
    // 流さない。会話自身の`state.usage`には残るため、上限での自動再開は従来どおり効く（Issue #2427）
    const sharedAccount = entry.session.profileId === undefined;
    if (state.usage !== undefined && sharedAccount) {
      this.onUsage(state.usage);
    }
    if (turnFinished && sharedAccount) {
      void this.refreshUsage();
    }
    // プロファイルの会話は、そのプロファイルの使用率を状態欄だけに出す（全体へは流さない）
    if (turnFinished && !sharedAccount) {
      this.refreshProfileUsage(entry);
    }
    this.scheduleLimitAutoResume(entry, state, turnFinished);
    this.maybeSwitchOnLimit(entry, state, turnFinished);
    this.maybeNoteProfileAuthExpired(entry, state, turnFinished);
    this.maybeAutoHandoff(entry, state);
    // 自動返信（Issue #1353）もターン完了契機。ループへ渡す前に判定する
    // （`loop/start`とautoReplyは排他のため、どちらが先でも実害は無い）
    this.maybeAutoReply(entry, state, turnFinished);
    this.observeHtmlReport(entry, turnFinished, this.isTaskManagedThread, reportTurn);
    this.observeOrdinaryCloseHint(
      entry,
      turnFinished,
      this.isTaskManagedThread,
      () => this.claudePath(),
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
    this.scheduleIdleShutdown(entry);
  }

  /** 使っていないタブのCLIを終了してよいか（Issue #1808）。終了の直前にも呼び直す。 */
  private idleShutdownAllowed(entry: ClaudePanel): boolean {
    // 次の送信での再開は、モデルの中身と組織の管理設定を照合し直せない（Issue #2422）
    if (this.isModelFixed(entry)) {
      return false;
    }
    return canShutdownIdle({
      minutes: readIdleShutdownMinutes(),
      disposed: entry.disposed,
      taskManaged: entry.taskManaged,
      loopRunning: entry.loop.running,
      // `autoHandoffStarted`は見ない。二重の引き継ぎを防ぐ印で、引き継ぎが済んだ後も
      // 立ったままなので、残ったタブが休止しなくなる（Issue #2904）
      // 引き継ぎ先の応答を待つ間は休止してよい。元のタブは次の送信で再開できる
      handoffInProgress: this.handoffPreparing.has(entry) || entry.pendingHandoff?.active === true,
      autoReplyInFlight: entry.autoReplyTurnToken !== undefined,
      limitAutoResumePending: entry.limitAutoResume.pending,
      sessionIdle: entry.session.idleForSuspend,
    });
  }

  /**
   * 使っていない状態が続いたらCLIを終了する予約を、状態が変わるたびに付け直す（Issue #1808）。
   *
   * 終了してよい状態の間は最初に予約した時刻を保ち、外れたら予約を消す。終了は次の送信で
   * `--resume`して再開する（`ClaudeStreamSession.suspend`）。
   */
  private scheduleIdleShutdown(entry: ClaudePanel): void {
    if (!this.idleShutdownAllowed(entry)) {
      if (entry.idleShutdownTimer !== undefined) {
        clearTimeout(entry.idleShutdownTimer);
        entry.idleShutdownTimer = undefined;
      }
      return;
    }
    if (entry.idleShutdownTimer !== undefined) {
      return;
    }
    entry.idleShutdownTimer = setTimeout(() => {
      entry.idleShutdownTimer = undefined;
      // 待っている間に状態が変わっていたら終了しない
      if (!this.idleShutdownAllowed(entry)) {
        return;
      }
      if (this.autoMcp.get(entry)?.hasOpenBrowser()) {
        this.scheduleIdleShutdown(entry);
        return;
      }
      const pid = entry.session.pid;
      void entry.session
        .suspend({ cwd: entry.cwd, config: () => this.configFor(entry) })
        .then((suspended) => {
          if (suspended) {
            this.log.info(`[idle shutdown] 使っていないタブのCLIを終了しました (pid ${pid})`);
          }
        })
        .catch((e: unknown) => {
          this.log.warn(
            `[idle shutdown] CLIを終了できませんでした: ${e instanceof Error ? e.message : String(e)}`,
          );
        });
    }, readIdleShutdownMinutes() * 60_000);
  }

  /**
   * 休止からの再開の結果（Issue #1808）。失敗したら黙って新しい会話にせず、新しい会話として
   * 送り直すかを選ばせる。
   */
  private onResumeOutcome(entry: ClaudePanel, outcome: ResumeOutcome): void {
    if (outcome.kind !== 'failed' || entry.disposed) {
      return;
    }
    const NEW_CONVERSATION = '新しい会話で送る';
    void vscode.window
      .showWarningMessage(
        `Claude Code: 休止していた会話を再開できませんでした（${outcome.reason}）。新しい会話として始めますか？`,
        NEW_CONVERSATION,
      )
      .then(async (choice) => {
        if (choice !== NEW_CONVERSATION) {
          return;
        }
        const inference = await this.successorInference(entry);
        if (!inference.ok) {
          return;
        }
        // 承認方法は元のタブの値を持ち越す（Issue #1888）
        const sessionId = await this.openNew(
          entry.cwd,
          undefined,
          undefined,
          false,
          undefined,
          entry.permissionMode,
          // 元の会話と同じアカウントで続ける（Issue #2427）
          entry.session.getProfile(),
          undefined,
          inference.launch,
          this.isLowResourceChat(entry),
        );
        const next = sessionId === undefined ? undefined : this.panels.get(sessionId);
        if (next !== undefined && outcome.text !== '') {
          this.dispatch(next, outcome.text, [...outcome.attachments]);
        }
      });
  }

  private cancelLimitAutoResume(entry: ClaudePanel): void {
    entry.limitAutoResume.cancel();
  }

  /**
   * 人の操作で自動再開を打ち切る（Issue #1202。`chatView.ts`の同名メソッドと同じ扱い）。
   */
  private suppressLimitAutoResume(entry: ClaudePanel): void {
    this.cancelLimitAutoResume(entry);
    entry.limitAutoResume.suppressed = true;
  }

  /** 明示的な送信・再開操作で、手動中断による抑止を解く（Issue #1202）。 */
  private clearLimitAutoResumeSuppression(entry: ClaudePanel): void {
    entry.limitAutoResume.suppressed = false;
  }

  /**
   * 共通設定 `agent.chat.limitAutoResume.enabled` の現在値を、開いている全会話へ適用する
   * （Issue #1209。`chatView.ts`の同名メソッドと同じ扱い）。設定はCodex画面とClaude Code画面で
   * 共有する1つの値なので、どちらの画面で切り替えても両方のマネージャーが呼ばれる。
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

  /**
   * アカウントの自動切り替え（`claude.accounts.autoSwitch.enabled`）のトグル表示を全会話で揃える。
   * 設定の書き込み時は`extension.ts`の`onDidChangeConfiguration`から呼ばれる。ユーザー設定なので
   * 全ウィンドウ・全会話で1つの値を共有する。
   */
  refreshAutoSwitch(): void {
    const enabled = readClaudeAutoSwitchConfig().enabled;
    for (const entry of this.allPanels()) {
      void entry.panel?.webview.postMessage({ type: 'claudeAutoSwitch', enabled });
    }
  }

  private limitAutoResumeStatus(entry: ClaudePanel): Record<string, unknown> {
    return entry.limitAutoResume.status(readChatLimitAutoResumeEnabled());
  }

  private scheduleLimitAutoResume(
    entry: ClaudePanel,
    state: ChatState,
    turnFinished = false,
  ): void {
    entry.limitAutoResume.observe(state, turnFinished);
  }

  /**
   * ループの状態変化。停止（running: true→false）を検知して `onFinished` を1度だけ呼ぶ。
   *
   * 反復のたびに呼ばれるため、`refreshSettings`（間引き・差分を通さない全量送信）ではなく
   * `postState`（Codex側の`onLoopStatus`と同じ、`STATE_POST_INTERVAL_MS`の間引きに乗る
   * 経路）を呼ぶ（issue #420）。設定は`flushState`が毎回`settings`を載せるようにしたため、
   * この経路でも反映は途切れない。
   */
  private onLoopStatus(entry: ClaudePanel, status: LoopStatus): void {
    const stopped = entry.wasLoopRunning && !status.running;
    if (!entry.wasLoopRunning && status.running) {
      this.beginLoopCommandRecording(entry);
    }
    entry.wasLoopRunning = status.running;
    this.postState(entry);
    this.scheduleIdleShutdown(entry);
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

  /**
   * 承認レベル（3段階）を適用する。
   *
   * Claude Codeでは `permissionMode` 1項目へ展開される。変えるのはこのタブだけで、全体の
   * 設定（新規タブの既定値）は設定パネルからしか変えない（Issue #1888。以前はここで全体の
   * 設定を書き換えており、1つのタブでの変更が以降に開く全タブへ効いていた）。
   */
  private async applyApprovalLevel(entry: ClaudePanel, level: unknown): Promise<void> {
    if (!isApprovalLevel(level)) {
      this.log.warn(`承認レベルの変更要求が不正です: ${String(level)}`);
      return;
    }
    if (this.rejectResearchOnlyModeChange(entry)) {
      this.refreshSettings(entry);
      return;
    }
    // 取り消された場合も表示を現在値へ戻すため、結果によらず再送する
    if (!isUnsafeLevel(level) || (await this.settings.confirmClaudeFullApproval())) {
      await this.setTabPermissionMode(entry, claudePermissionModeForLevel(level));
    }
    this.refreshSettings(entry);
  }

  /** 調べるだけの会話なら、承認方法を変えられないことを知らせて`true`を返す（Issue #2622）。 */
  private rejectResearchOnlyModeChange(entry: ClaudePanel): boolean {
    if (entry.researchOnly !== true) {
      return false;
    }
    void vscode.window.showWarningMessage(
      'この会話はファイルを変更できない設定で開いています。承認方法は変えられません。',
    );
    return true;
  }

  /**
   * このタブの承認方法を変える（Issue #1888）。全体の設定は書き換えない。
   *
   * 全承認（`bypassPermissions`）へは実行中に上げられない。全承認を許して起動していない
   * セッションへ`set_permission_mode`を送ると、CLIは`Cannot set permission mode to
   * bypassPermissions because the session was not launched with ...`で拒否する（実測、
   * CLI 2.1.286）。そこで全承認へ上げるときはCLIを休止させ、次の送信で全承認の起動引数の
   * まま`--resume`で再開させる（Issue #1808の休止と同じ経路で、会話は続く）。起動時に
   * 「後から全承認へ上げてよい」フラグを全タブへ付ける方法は採らない。同意を取る前から、
   * どのタブも全承認へ上がりうる状態で動くことになるため。
   *
   * Plan mode中は戻し先を変えるだけにする。CLIへ送るとPlan modeを抜けてしまう。
   *
   * タスク単位の設定を持つタブは全承認へ上げない。タスク設定は安全側へ寄せてあり
   * （`orchestrator/taskConfig.ts`）、全承認では承認要求が来ず危険判定も働かなくなるため。
   */
  private async setTabPermissionMode(entry: ClaudePanel, mode: string): Promise<void> {
    if (mode === 'bypassPermissions' && entry.taskConfig !== undefined) {
      void vscode.window.showWarningMessage(
        'タスクの設定で起動したタブは全承認にできません。承認方法は変えていません。',
      );
      return;
    }
    const previous = entry.permissionMode;
    entry.permissionMode = mode;
    const state = entry.session.getState();
    if (state.processSuspension !== undefined) {
      // 休止中・休止の途中。再開するときに`configFor`がこの値を読む
      if (mode === 'bypassPermissions' && previous !== 'bypassPermissions') {
        // 全承認は起動引数でしか効かない。次の送信の再開で効くことを知らせる（Issue #1890）。
        // 既に全承認のタブで選び直したときは知らせ済みなので繰り返さない
        void vscode.window.showInformationMessage(
          'Claude Codeは休止中です。次の送信で全承認として起動し直します。',
        );
      }
      return;
    }
    if (mode !== 'bypassPermissions' || state.permissionMode === 'bypassPermissions') {
      if (state.permissionMode !== 'plan') {
        this.applyToSession(entry, 'permissionMode', mode);
      }
      return;
    }
    if (!entry.session.hasProcess) {
      // CLIが落ちている。今の会話へは効かせようがなく、次に起動する会話（新しい会話・
      // 引き継ぎ）がタブの値で起動する
      return;
    }
    const suspended = await entry.session.suspend({
      cwd: entry.cwd,
      config: () => this.configFor(entry),
    });
    if (suspended) {
      this.log.info('全承認で起動し直すため、Claude Codeを終了しました。次の送信で再開します');
      // 画面の休止表示は「使っていないため終了」の文面で、全承認で再開することは読み取れない
      // ため、休止中に全承認を選んだときと同じく画面でも知らせる（Issue #1892）
      void vscode.window.showInformationMessage(
        '全承認で起動し直すため、Claude Codeを終了しました。次の送信で全承認として再開します。',
      );
      return;
    }
    // 休止できなければ値を戻す。全承認のまま残すと、後の休止からの再開やPlan modeの戻し先で、
    // 選び直していないのに全承認になる（再開の起動引数は休止の時点でなく再開時に読むため、
    // 値は休止を頼む前に入れておく必要がある）
    entry.permissionMode = previous;
    void vscode.window.showWarningMessage(
      '作業中のため全承認にできませんでした。応答が終わってからもう一度「全承認」を選ぶと、Claude Codeを起動し直して全承認にします。',
    );
  }

  /**
   * 区切りでのmodel変更を、contextが軽いためその場で行う（Issue #1752）。引き継ぎは
   * しない。空のmodelは「既定へ戻す」で今の会話へ効かないため何もしない。
   */
  private async switchModelInPlace(entry: ClaudePanel, model: string): Promise<void> {
    if (model === '' || model === entry.modelSettings.model || this.isModelFixed(entry)) {
      return;
    }
    entry.trace.info(`contextが軽いため引き継がず、modelをその場で ${model} へ切り替える`);
    await this.applyConfig(entry, 'model', model, 'auto');
  }

  /**
   * model/effortを書き換え、永続化・実セッション・表示をそろえる。UIからの変更
   * （`applyConfig`）とエージェントのツール呼び出し（Issue #2053）の共通経路。
   * `send`に挙げたキーだけを実セッションへ送る。
   */
  private async updateModelSettings(
    entry: ClaudePanel,
    next: SessionProfile,
    send: readonly ('model' | 'effort')[],
    origin: 'hand' | 'agent' | 'auto',
  ): Promise<boolean> {
    if (origin === 'hand') {
      this.noteProfilePickedByHand(entry, next);
    }
    if (next.model !== entry.modelSettings.model) {
      this.noteModelChangedByHand(entry, next.model);
    }
    entry.modelSettings.model = next.model;
    entry.modelSettings.effort = next.effort;
    const saved = await this.persistModelSettings(entry);
    for (const key of send) {
      this.applyToSession(entry, key, key === 'model' ? next.model : next.effort);
    }
    this.refreshSettings(entry);
    return saved;
  }

  protected override autoModelPort(
    entry: ClaudePanel,
  ): ReturnType<BaseChatViewManager<ClaudePanel>['autoModelPort']> {
    return {
      currentModel: () => entry.modelSettings.model,
      isModelFixed: () => this.isModelFixed(entry),
      switchModel: (model) => this.switchAutoModel(entry, model),
      note: (text) => entry.session.noteLocalEvent(`autoModel:${randomUUID()}`, text),
      warn: (message) => this.log.warn(message),
      usedPercent: () => this.autoModelUsedPercent(entry),
      executable: () => this.claudePath(),
    };
  }

  /** 会話のアカウントの利用枠の使用率。古い値は返さない（Issue #2426）。 */
  private autoModelUsedPercent(entry: ClaudePanel): number | undefined {
    const id = entry.session.profileId;
    if (id === undefined) {
      return this.claudeUsedPercent();
    }
    const usage = this.profileUsage?.peek(id);
    const now = Date.now();
    if (usage?.status !== 'ok' || now - usage.readAt > AUTO_MODEL_USAGE_MAX_AGE_MS) {
      return undefined;
    }
    const isReset = usage.resetsAt !== undefined && usage.resetsAt <= now;
    const percents = [isReset ? undefined : usage.fiveHourPct, usage.weeklyPct].filter(
      (value): value is number => value !== undefined,
    );
    return percents.length === 0 ? undefined : Math.max(...percents);
  }

  /**
   * 自動で選んだモデルへ切り替える（Issue #2426）。CLIが受け付けるまで設定を書き換えない。
   * 応答が無いときは後から受け付けられうるため、CLIを休止し、次の起動で元のモデルに戻す。
   */
  private async switchAutoModel(entry: ClaudePanel, model: string): Promise<UndoSwitch> {
    const before = { ...entry.modelSettings };
    let applied: 'applied' | 'nextLaunch';
    try {
      applied = await entry.session.switchModel(model, AUTO_MODEL_SWITCH_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof ControlTimeoutError) {
        await this.restoreModelAfterTimeout(entry);
      }
      throw error;
    }
    if (entry.modelSettings.model !== before.model) {
      // 応答を待つ間に、利用者が別のモデルを選んだ。そちらを残す
      return () => Promise.resolve();
    }
    const heldBefore = entry.autoModelHeldEffort;
    const effort = this.effortForAutoModel(
      entry,
      before.effort,
      effortsFor(this.modelsFor(entry), model, CLAUDE_EFFORTS),
    );
    const apply = async (next: SessionModelSettings): Promise<void> => {
      const isEffortChanged = next.effort !== entry.modelSettings.effort;
      entry.modelSettings.model = next.model;
      entry.modelSettings.effort = next.effort;
      if (isEffortChanged && next.effort !== '' && applied === 'applied') {
        entry.session.setEffort(next.effort);
      }
      await this.persistModelSettings(entry);
      this.refreshSettings(entry);
    };
    await apply({ model, effort });
    return async () => {
      // 既定（空文字）へは、動いているCLIを戻す手段が無い。許可したモデルなのでそのまま残す
      if (entry.modelSettings.model !== model || (applied === 'applied' && before.model === '')) {
        return;
      }
      if (applied === 'applied') {
        entry.session.setModel(before.model);
      }
      entry.autoModelHeldEffort = heldBefore;
      await apply(before);
    };
  }

  protected override taskProfilePort(
    entry: ClaudePanel,
  ): ReturnType<BaseChatViewManager<ClaudePanel>['taskProfilePort']> {
    return {
      current: () => ({ model: entry.modelSettings.model, effort: entry.modelSettings.effort }),
      models: () => this.modelsFor(entry),
      fallbackEfforts: CLAUDE_EFFORTS,
      switchProfile: (next) => this.switchTaskProfile(entry, next),
      log: (text) => this.log.info(text),
    };
  }

  /**
   * 作業の変わり目でmodelとeffortを変える（Issue #2844）。CLIがmodelを受け付けるまで設定を
   * 書き換えない。応答が無いときは、CLIを休止して次の起動で元のmodelに戻す（#2426と同じ）。
   */
  private async switchTaskProfile(
    entry: ClaudePanel,
    next: SessionModelSettings,
  ): Promise<UndoSwitch> {
    const settingsBefore = { ...entry.modelSettings };
    // コマンドで直接指定された値は設定値に載っていない。戻すときはその値へ戻す
    const before = { ...settingsBefore, ...this.commandedProfile(entry) };
    const observed = entry.session.getState().observedModel;
    let applied: 'applied' | 'nextLaunch' = 'applied';
    if (next.model !== '') {
      try {
        applied = await entry.session.switchModel(next.model, AUTO_MODEL_SWITCH_TIMEOUT_MS);
      } catch (error) {
        if (error instanceof ControlTimeoutError) {
          await this.restoreModelAfterTimeout(entry);
        }
        throw error;
      }
      if (entry.modelSettings.model !== settingsBefore.model) {
        // 応答を待つ間に、利用者が別のmodelを選んだ。後から送られたそちらが効く
        return () => Promise.resolve();
      }
      if (entry.modelSettings.effort !== settingsBefore.effort) {
        // 選ばれたのはeffortだけで、CLIのmodelはもう変わっている。元のmodelへ戻す
        if (applied === 'applied') {
          await this.restoreModelKeepingEffort(
            entry,
            before.model || (observed?.model ?? ''),
            next.model,
          );
        }
        return () => Promise.resolve();
      }
    }
    const apply = async (settings: SessionModelSettings): Promise<void> => {
      entry.modelSettings.model = settings.model;
      entry.modelSettings.effort = settings.effort;
      if (applied === 'applied') {
        entry.session.setEffort(settings.effort, true);
      }
      await this.persistModelSettings(entry);
      this.refreshSettings(entry);
    };
    entry.autoModelHeldEffort = undefined;
    entry.profileByCommand = undefined;
    await apply(next);
    return async () => {
      // 切り替えた後に利用者が変えた値は、戻さない
      if (entry.modelSettings.model !== next.model || entry.modelSettings.effort !== next.effort) {
        return;
      }
      if (applied === 'nextLaunch') {
        await apply(before);
        return;
      }
      // 動いているCLIを「既定」へ戻す手段は無い。観測したmodelと、その既定のeffortを明示する
      const model = before.model || (observed?.model ?? '');
      if (model === '') {
        // 動いているCLIは戻せないが、保存した値は「既定」へ戻し、次の起動から元のとおりにする
        entry.modelSettings.model = before.model;
        entry.modelSettings.effort = before.effort;
        await this.persistModelSettings(entry);
        this.refreshSettings(entry);
        throw new Error('元のモデルが「既定」で、実際のモデルをまだ確かめられていません');
      }
      if (next.model !== '') {
        entry.session.setModel(model);
      }
      await apply({
        model: next.model === '' ? before.model : model,
        effort: before.effort || (observed?.effort ?? claudeDefaultEffort(model)),
      });
    };
  }

  /** 切り替えを待つ間に手で選ばれたeffortを残し、modelだけを元へ戻す（Issue #2844）。 */
  private async restoreModelKeepingEffort(
    entry: ClaudePanel,
    model: string,
    switchedTo: string,
  ): Promise<void> {
    if (model !== '') {
      entry.session.setModel(model);
    }
    // 元のmodelを確かめられないときは戻せない。設定を、CLIで動いているmodelに合わせる
    entry.modelSettings.model = model === '' ? switchedTo : model;
    await this.persistModelSettings(entry);
    this.refreshSettings(entry);
  }

  private async restoreModelAfterTimeout(entry: ClaudePanel): Promise<void> {
    const isSuspended = await entry.session
      .suspend({ cwd: entry.cwd, config: () => this.configFor(entry) })
      .catch((error: unknown) => {
        this.log.warn(`モデルの切り替えの後にCLIを休止できませんでした: ${String(error)}`);
        return false;
      });
    // 休止できなければ、元のモデルへの変更を後ろに積む。CLIは要求を順に処理する
    if (!isSuspended) {
      entry.session.setModel(entry.modelSettings.model);
      if (entry.modelSettings.model === '') {
        // 既定へは、動いているCLIを戻す手段が無い
        entry.session.noteLocalEvent(
          `autoModel:${randomUUID()}`,
          'モデルの切り替えを取り消せたか確かめられません。次の応答は、画面の表示と違うモデルになることがあります',
        );
      }
    }
  }

  /** プロファイルの表示名（無害化済み）。名前が分からなければID。 */
  private profileLabelOf(id: string): string {
    return sanitizeInlineText(this.profileNames.get(id) ?? id, 40);
  }

  /** エージェントが`start_roadmap_orchestrator`でロードマップのrunを起動する（Issue #2070）。 */
  private async startRoadmapOrchestratorFromTool(
    entry: ClaudePanel,
    args: StartRoadmapOrchestratorToolArgs,
  ): Promise<StartRoadmapOrchestratorToolResult> {
    const refusal = this.localTransferRefusal(entry, 'orchestrator');
    if (refusal !== undefined) return { accepted: false, reason: refusal };
    const folder = entry.cwd ?? currentWorkspaceFolder()?.uri.fsPath;
    let profileId: string | undefined;
    if (args.profile !== undefined) {
      const resolved = await this.resolveProfileForRun(args.profile, folder);
      if (!resolved.ok) return { accepted: false, reason: resolved.reason };
      profileId = resolved.id;
    }
    // 呼び出し元の会話と別のアカウントでrunを起こすときは、利用者に確かめる（Issue #2427）。
    // プロファイルの会話からprofileを省いて呼ぶと既定のアカウントで起動するので、それも含める
    const callerId = entry.session.profileId;
    if (profileId !== callerId) {
      const labelOf = (id: string | undefined): string =>
        id === undefined ? '既定のアカウント' : this.profileLabelOf(id);
      const callerLabel = labelOf(callerId);
      const runLabel = labelOf(profileId);
      const answer = await vscode.window.showWarningMessage(
        `この会話（${callerLabel}）とは別のアカウント「${runLabel}」で、オーケストレータのrunを起動します。` +
          'そのアカウントの使用量が使われます。',
        { modal: true },
        '起動する',
      );
      if (answer !== '起動する') {
        return { accepted: false, reason: '利用者が別のアカウントでの起動を取り消しました' };
      }
    }
    return startRoadmapOrchestratorFromTool(
      {
        engine: 'claude',
        ...(profileId === undefined
          ? {}
          : { profileId, profileLabel: this.profileLabelOf(profileId) }),
        folder: () => entry.cwd ?? currentWorkspaceFolder()?.uri.fsPath,
        note: (text) => entry.session.noteLocalEvent(`startRoadmap:${Date.now()}`, text),
        log: (text) => entry.trace.info(text),
      },
      args,
    );
  }

  /** エージェントが`set_session_profile`で自分のmodel/effortを変える（Issue #2053）。 */
  private setSessionProfileFromTool(
    entry: ClaudePanel,
    args: SessionProfileToolArgs,
  ): Promise<SessionProfileToolResult> {
    if (this.isModelFixed(entry)) {
      return Promise.resolve({ applied: false, message: LOCAL_MODEL_FIXED_MESSAGE });
    }
    return applySessionProfileTool(
      {
        current: () => ({ model: entry.modelSettings.model, effort: entry.modelSettings.effort }),
        models: () => this.modelsFor(entry),
        fallbackEfforts: CLAUDE_EFFORTS,
        apply: ({ next, modelChanged, effortChanged }) =>
          this.updateModelSettings(
            entry,
            next,
            [
              ...(modelChanged ? (['model'] as const) : []),
              // 既定（空文字）へ戻した分は実セッションへ送れない（`applyToSession`）
              ...(effortChanged && next.effort !== '' ? (['effort'] as const) : []),
            ],
            'agent',
          ),
        note: (text) => entry.session.noteLocalEvent(`sessionProfile:${Date.now()}`, text),
        log: (text) => entry.trace.info(text),
        effortUnverified: true,
        effortResetDeferred: true,
        // ターン中に`set_model`を送ると、ターンを壊さず同じターンの次のAPI呼び出しから
        // 新しいmodelで動く（Issue #2053で実測）。休止中なら`configFor`が`modelSettings`の
        // 値で次に起動する
        effectiveFrom: 'このツールの結果を受けた後の応答から効きます（同じターンの続きを含む）',
      },
      args,
    );
  }

  /**
   * 応答の「推奨: model=... / effort=...」行のボタンを押したとき、model/effortをその値へ
   * 切り替える（Issue #2056）。押されたときだけ呼ばれる。
   *
   * webviewから届くのは項目のidだけで、値は会話の状態にある本文から読み直す（画面から
   * 届いた値を信用しない）。modelは`set_model`、effortは`/effort <level>`で送る。
   * `apply_flag_settings`は効いたことを確かめられないため使わない（`setEffortBySlashCommand`）。
   */
  private async applyProfileRecommendation(entry: ClaudePanel, itemId: unknown): Promise<void> {
    if (typeof itemId !== 'string') {
      return;
    }
    if (this.isModelFixed(entry)) {
      void vscode.window.showInformationMessage(LOCAL_MODEL_FIXED_MESSAGE);
      return;
    }
    const state = entry.session.getState();
    const item = state.items.find((i) => i.id === itemId && i.kind === 'agentMessage');
    const rec = item === undefined ? undefined : extractProfileRecommendation(item.text);
    if (rec === undefined) {
      void vscode.window.showWarningMessage(
        '推奨の行が会話に見つからないため切り替えませんでした。',
      );
      return;
    }
    if (state.busy) {
      void vscode.window.showWarningMessage(
        '応答の途中のため切り替えませんでした。応答が終わってからもう一度押してください。',
      );
      return;
    }
    const allowed = effortsFor(this.modelsFor(entry), rec.model, CLAUDE_EFFORTS);
    if (!allowed.includes(rec.effort)) {
      void vscode.window.showWarningMessage(
        `${rec.model} では effort=${rec.effort} を選べないため切り替えませんでした。`,
      );
      return;
    }
    entry.trace.info(`推奨行のボタンで model=${rec.model} / effort=${rec.effort} へ切り替える`);
    await this.updateModelSettings(
      entry,
      { model: rec.model, effort: rec.effort },
      ['model'],
      'hand',
    );
    entry.session.setEffortBySlashCommand(rec.effort);
  }

  /** 設定行のキーはCodex画面と共通なので、Claude側のキーへ読み替える。 */
  private async applyConfig(
    entry: ClaudePanel,
    key: unknown,
    value: unknown,
    origin: 'hand' | 'auto' = 'hand',
  ): Promise<void> {
    if (typeof value !== 'string') {
      return;
    }
    const mapped: ClaudeEditableKey | undefined =
      key === 'model'
        ? 'model'
        : key === 'reasoningEffort'
          ? 'effort'
          : key === 'approvalMode'
            ? 'permissionMode'
            : key === 'agent'
              ? 'agent'
              : undefined;
    if (mapped === undefined) {
      this.log.warn(`変更を許可していないキーです: ${String(key)}`);
      return;
    }
    if (mapped === 'model' || mapped === 'effort') {
      if (this.isModelFixed(entry)) {
        void vscode.window.showInformationMessage(LOCAL_MODEL_FIXED_MESSAGE);
        // 選び直した表示を元へ戻す
        this.refreshSettings(entry);
        return;
      }
      let { model, effort } = entry.modelSettings;
      if (mapped === 'model') {
        model = value;
        const allowed = effortsFor(this.modelsFor(entry), value, CLAUDE_EFFORTS);
        if (effort !== '' && !allowed.includes(effort)) {
          effort = '';
        }
      } else {
        effort = value;
      }
      await this.updateModelSettings(entry, { model, effort }, [mapped], origin);
      return;
    }
    if (mapped === 'permissionMode') {
      // 承認方法もこのタブだけに効かせる（Issue #1888）。取り消された場合も表示を戻すため再送する。
      // webviewから来た値なので、CLIの受け付ける値か既定（空文字）以外は捨てる
      const known = value === '' || (CLAUDE_PERMISSION_MODES as readonly string[]).includes(value);
      if (!known || this.rejectResearchOnlyModeChange(entry)) {
        this.refreshSettings(entry);
        return;
      }
      if (value !== 'bypassPermissions' || (await this.settings.confirmClaudeFullApproval())) {
        if (value === '') {
          // 「既定」は今の会話へ送る手段が無い。次に起動し直したときから効く。設定行の表示は
          // CLIの通知した値のまま変わらないため、ログだけでなく画面でも知らせる（Issue #1890）。
          // 既に既定のタブで選び直したときと、CLIが停止中（次の起動がそのままタブの値で始まる）
          // ときは知らせない
          const previous = entry.permissionMode;
          entry.permissionMode = value;
          this.applyToSession(entry, mapped, value);
          if (previous !== '') {
            if (entry.session.getState().processSuspension !== undefined) {
              void vscode.window.showInformationMessage(
                '承認方法を既定へ戻しました。Claude Codeは休止中のため、次の送信で再開したときから効きます。',
              );
            } else if (entry.session.hasProcess) {
              // 全承認から戻したときは、安全側へ戻ったと読まれないよう全承認のままであることも書く
              void vscode.window.showInformationMessage(
                previous === 'bypassPermissions'
                  ? '承認方法を既定へ戻しました。今動いているClaude Codeは全承認のままで、次に起動したときから既定になります。'
                  : '承認方法を既定へ戻しました。今動いているClaude Codeには効かず、次に起動したときから効きます。',
              );
            }
          }
        } else {
          await this.setTabPermissionMode(entry, value);
        }
      }
      this.refreshSettings(entry);
      return;
    }
    // 取り消された場合も表示を現在値へ戻すため、結果によらず再送する
    try {
      const applied = await this.settings.updateClaude(mapped, value);
      if (applied) {
        this.applyToSession(entry, mapped, value);
      }
    } catch (e) {
      // 失敗を捨てると、変わったように見えたまま前の設定で動く（Issue #2848）
      this.reportError(e);
    }
    this.refreshSettings(entry);
  }

  /**
   * 変更を実行中のセッションへ流す。
   *
   * Codex画面はターンごとに設定を渡せるが、Claude Codeは1プロセス1セッションで
   * 起動引数が固定なので、control protocol で伝える。
   *
   * 「既定」（空文字）へ戻す操作は送らない。CLI側に元へ戻す手段が無く、
   * 何を送っても嘘になるため。次に開くセッションから効く。
   *
   * `agent` だけは値の有無によらず常にここで返す。エージェントは起動引数
   * （`--agent`）でのみ決まり、実行中のセッションへ切り替えを伝える制御要求が無い
   * （`set_agent` 等7種の候補を実測し、いずれも `Unsupported control request subtype`
   * で拒否されることを確認済み）。値を送っても効かないので、常に「次のセッションから」
   * と伝えるだけにする。
   */
  private applyToSession(entry: ClaudePanel, key: ClaudeEditableKey, value: string): void {
    if (key === 'agent') {
      this.log.info(
        value === ''
          ? 'agent を既定へ戻しました。セッション中は切り替えられないため、次のセッションから適用されます'
          : `agent を ${value} に変えました。セッション中は切り替えられないため、次のセッションから適用されます`,
      );
      return;
    }
    if (value === '') {
      this.log.info(
        `${key} を既定へ戻しました。今の会話には効かず、次のセッションから適用されます`,
      );
      return;
    }
    if (key === 'model') {
      entry.session.setModel(value);
      return;
    }
    if (key === 'effort') {
      entry.session.setEffort(value);
      return;
    }
    entry.session.setPermissionMode(value);
  }

  /**
   * 発言を送り、作業記録へ流す。手動でもループからでも通り道は同じにする。
   * 送信のたび毎回記録する。
   *
   * `logText` を渡した場合、作業記録にはそちらを残し、実際の送信は `text` を使う
   * （design.md §16.12。テンプレート展開前の文面を記録するため。`sendFromLoop` から使う）。
   */
  private dispatch(
    entry: ClaudePanel,
    text: string,
    withAttachments: boolean | Attachment[] = false,
    logText: string = text,
  ): 'sent' | 'queued' {
    const attachments = Array.isArray(withAttachments)
      ? withAttachments
      : withAttachments
        ? entry.attachments.take()
        : [];
    let result: 'sent' | 'queued';
    try {
      result = entry.session.sendOrQueue(text, attachments);
    } catch (e) {
      // 取り出したまま失わない。貼り直しを強いない
      entry.attachments.restore(attachments);
      throw e;
    }
    this.reportPromptActivity(entry, logText);
    return result;
  }

  private reportPromptActivity(entry: ClaudePanel, text: string): void {
    const sessionId = entry.session.threadId;
    if (sessionId !== undefined) {
      this.onActivity({ sessionId, cwd: entry.cwd, kind: 'prompt', text });
    }
  }

  private async chooseClaudeSkill(
    entry: ClaudePanel,
    text: string,
    settings: SkillSelectSettings,
    signal: AbortSignal,
  ): Promise<readonly string[] | null | undefined> {
    try {
      const skills = await entry.session.prepareSkillSelection();
      if (signal.aborted) return null;
      if (skills === undefined) {
        if (settings.confirmBeforeSend) throw new Error('skill一覧を取得できませんでした');
        return undefined;
      }
      const selected = await chooseChatSkills(
        text,
        toSkillCandidates(skills, false),
        settings,
        reflexJudgeDeps(
          'claude',
          this.conversationInferenceOf(entry),
          this.claudePath(),
          (message) => this.log.warn(message),
          this.skillJudgingSignal(entry, signal),
        ),
        signal,
        (message) => entry.session.noteLocalEvent(`skillSelect:${Date.now()}`, message),
      );
      return selected === null ? null : selected.map((skill) => skill.name);
    } catch (error) {
      if (settings.confirmBeforeSend) throw error;
      this.log.warn(`skill選択に失敗しました: ${error instanceof Error ? error.message : error}`);
      return undefined;
    }
  }

  /**
   * ループを介さずに本文を1回だけ送る（`TaskSession.send`。design.md §16.23）。
   *
   * `sendFromLoop` と違い `promptTransform` は通さず、`dispatch` も経由しない（`dispatch`
   * は必ず作業記録へ通知するため）。この口を使うのはオーケストレーターセッションだけで、
   * その会話本文は §16.12 の記録対象外にしてある。送信の失敗はループを止める理由に
   * ならないため、報告するだけで投げ直さない。
   */
  private sendOnce(entry: ClaudePanel, text: string): void {
    try {
      entry.session.sendOrQueue(text, []);
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * Diffで確定したレビュー指摘を、明示された会話へ1回だけ送る。
   *
   * 送信先が応答中なら待ち行列に積み、`queued` を返す。入力欄に貼られた添付は
   * 利用者が別の発言のために用意したものなので、指摘と一緒に送らずパネルに残す。
   */
  sendReviewFeedback(threadId: string, text: string): ReviewDeliveryResult {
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
      const result = this.dispatch(entry, sent, false, text);
      this.refreshSettings(entry);
      return result;
    } catch (e) {
      this.reportError(e);
      return 'deliveryFailed';
    }
  }

  /**
   * ループからの送信。失敗はループを止める理由になるため、報告したうえで投げ直す。
   *
   * `promptTransform` が設定されていれば、実際にCLIへ送る本文だけそちらを通す。
   * 作業記録には変換前の `text`（テンプレート展開前）を残す（design.md §16.12）。
   */
  private async sendFromLoop(entry: ClaudePanel, text: string): Promise<void> {
    const toSend = entry.promptTransform?.(text) ?? text;
    // CLIの初回通知より先にループを開始するときも、起動時に割り当てたIDを使う。
    const sessionId =
      entry.session.threadId ?? [...this.panels].find(([, panel]) => panel === entry)?.[0];
    try {
      await sendRecordedAutoPrompt(this.globalStorageDir, sessionId, toSend, () => {
        this.dispatch(entry, toSend, false, text);
      });
    } catch (e) {
      this.reportError(e);
      throw e;
    }
  }

  private reportError(e: unknown): void {
    const reason = e instanceof Error ? e.message : String(e);
    this.log.error(`Claude Code画面: ${reason}`);
    void vscode.window.showErrorMessage(`Claude Code: ${reason}`);
  }

  private handleMessage(entry: ClaudePanel, message: unknown): void {
    const m =
      typeof message === 'object' && message !== null ? (message as Record<string, unknown>) : {};
    const type = m['type'];

    try {
      if (type === 'send' && typeof m['text'] === 'string') {
        const text = m['text'];
        // 画像だけ送るのも許す。本文が無くても添付があれば送る意味がある
        if (text.trim() === '' && entry.attachments.list.length === 0) {
          return;
        }
        this.noteUserSendAfterHandoff(entry);
        // 入力欄からの発言には`fromUser`が無い。`false`は利用者の発言でない送信（Issue #2862）
        this.webGptToolRequests.noteSend(entry, m['fromUser'] !== false);
        this.cancelLimitAutoResume(entry);
        // 人が自分で送り直したら、中断で止めていた自動再開も再び有効にする（Issue #1202）
        this.clearLimitAutoResumeSuppression(entry);
        // 手動の発言はループへの割り込み。指示が交互に飛ぶ状態を作らない
        this.noteUserAction(entry);
        // 行頭が ! の入力はCLIへ送らず、拡張機能側の機能として扱う（issue #5、
        // design.md §14.29）。control_requestに相当する経路が無いため、Claudeへ発言として
        // 渡すとモデルのターンを消費して意図とずれる（design.mdの調査結果を参照）
        const inputMode = routeInputMode(text);
        if (inputMode !== undefined) {
          void this.runInputMode(entry, inputMode);
          return;
        }
        // `/btw`（脇道の質問、issue #334）はCLIへ送らず拡張機能側の機能として扱う。
        // CLIへ送っても普通の発言として素通しされるだけ（`pseudoCommands.ts`参照）
        const pseudo = routePseudoCommand(CLAUDE_PSEUDO_COMMANDS, text);
        if (pseudo !== undefined) {
          void this.runPseudoCommand(entry, pseudo);
          return;
        }
        // 手動の発言にだけメリデメ説明・要約の指示を足す（issue #1474・#709）。擬似コマンド・
        // 入力モードより後に置いてあるので、CLIへ送らない入力には付かない。ループの自動送信も対象外。
        // 作業記録には元の文面を残す（`logText`。テンプレート展開前を記録する§16.12と同じ扱い）
        const composed = this.composeRequest(
          entry,
          text,
          m['fromUser'] === undefined && m['fromButton'] !== true,
        );
        const sent = composed.sent;
        const skillSelect = readSkillSelectConfig(
          this.reflexEnabledFor(entry) && !this.isLowResourceChat(entry),
        );
        const select =
          skillSelect.enabled &&
          shouldSelectSkill(text, entry.attachments.list.length > 0, skillSelect.confirmBeforeSend)
            ? (signal: AbortSignal) => this.chooseClaudeSkill(entry, text, skillSelect, signal)
            : undefined;
        void this.runComposerSend(
          entry,
          text,
          skillSelect.enabled,
          select,
          async (attachments, skill) => {
            const prompt = skill === undefined ? sent : buildClaudeSkillPrompt(skill, sent);
            // 次の1件だけ待たずに送る（Issue #2400）。選択は会話の既定へ残さない
            const route =
              m['interrupt'] === true
                ? entry.session.sendInterrupting(prompt, attachments)
                : entry.session.sendOrQueue(prompt, attachments);
            if (route === 'queued') {
              composed.noteQueued(
                prompt,
                skill === undefined ? text : buildClaudeSkillPrompt(skill, text),
              );
            }
            return route;
          },
          () => this.postState(entry),
        )
          .then((delivered) => {
            if (delivered) {
              this.reportPromptActivity(entry, text);
              this.refreshSettings(entry);
            } else {
              composed.restore();
            }
          })
          .catch((error) => {
            composed.restore();
            this.reportError(error);
          });
        return;
      }
      if (type === 'requestFiles') {
        // タブが閉じている（タスク管理下でパネルが無い）間は送り先が無い
        if (entry.panel !== undefined) {
          void postFileMentions(entry.panel, this.mentions, entry.cwd, m['query']);
        }
        return;
      }
      if (type === 'requestImage') {
        if (entry.panel !== undefined) {
          void postImageData(entry.panel, this.fs, entry.session.getState().items, m['path']);
        }
        return;
      }
      if (type === 'openUrl' && typeof m['url'] === 'string') {
        const url = m['url'];
        const openAsSource = m['openAsSource'] === true;
        void openChatFileLink(url, entry.cwd, openAsSource).then((opened) => {
          if (!opened && !openAsSource && isOpenableSearchUrl(url)) {
            void vscode.env.openExternal(vscode.Uri.parse(url));
          }
        });
        return;
      }
      if (type === 'insertCode' && typeof m['code'] === 'string') {
        // コードブロックの「エディタへ挿入」。`chatView.ts` と共通の実装（issue #290）
        void insertCodeIntoEditor(m['code']);
        return;
      }
      if (type === 'openCodeFile' && typeof m['code'] === 'string') {
        // コードブロックの「新規ファイルで開く」（issue #290）
        void openCodeInNewFile(m['code'], typeof m['lang'] === 'string' ? m['lang'] : '');
        return;
      }
      if (type === 'openDiffFile') {
        // 差分の見出し行「エディタで開く」。`chatView.ts` と共通の実装（issue #291）
        void handleOpenDiffFile(
          entry.session.getState().items,
          m['itemId'],
          m['diffIndex'],
          entry.cwd,
        );
        return;
      }
      if (type === 'openDiffEditor') {
        // 差分の見出し行「差分を開く」。`chatView.ts` と共通の実装（issue #291）
        void handleOpenDiffEditor(
          this.fs,
          entry.session.getState().items,
          m['itemId'],
          m['diffIndex'],
          entry.cwd,
        ).then((opened) => {
          if (opened !== undefined && entry.session.threadId !== undefined) {
            void vscode.commands.executeCommand('agent.localReview.registerDiff', {
              provider: 'claude',
              threadId: entry.session.threadId,
              cwd: entry.cwd,
              ...opened,
            });
          }
        });
        return;
      }
      if (type === 'revertDiff') {
        // 差分の見出し行「この変更を戻す」。`chatView.ts` と共通の実装（issue #291）
        void handleRevertDiff(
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
        this.refreshSettings(entry);
        return;
      }
      if (type === 'dropRejected') {
        noteDropRejected(m['kind']);
        return;
      }
      if (handleAttachmentSelection(entry.attachments, m)) {
        this.refreshSettings(entry);
        return;
      }
      if (type === 'removeAttachment' && typeof m['id'] === 'string') {
        entry.attachments.remove(m['id']);
        this.refreshSettings(entry);
        return;
      }
      if (type === 'interrupt') {
        // `ClaudeStreamSession.interrupt`は`usage`を残したまま`busy:false`を通知する。
        // タイマーを消すだけでは、その通知から予約が作り直される（Issue #1202）
        this.suppressLimitAutoResume(entry);
        this.noteUserAction(entry);
        // skillの判定中・待機中の発言は送らずに入力欄へ戻す（issue #1451）
        entry.skillSelectGate?.abortAll();
        entry.session.interrupt();
        return;
      }
      if (type === 'compact') {
        void this.compact(entry);
        return;
      }
      if (type === 'claudeImport') {
        void this.importConfig(entry);
        return;
      }
      if (type === 'usageCreditsRequest') {
        void this.requestUsageCredits(entry);
        return;
      }
      if (type === 'recap') {
        this.recap(entry);
        return;
      }
      if (type === 'localReview') {
        const threadId = entry.session.threadId;
        if (threadId !== undefined) {
          void vscode.commands.executeCommand('agent.localReview.start', {
            provider: 'claude',
            threadId,
            cwd: entry.cwd,
          });
        }
        return;
      }
      if (type === 'autocompactWindow') {
        this.setAutocompactWindow(entry, typeof m['window'] === 'string' ? m['window'] : '');
        return;
      }
      if (type === 'openDebugLog') {
        void this.openDebugLog(entry);
        return;
      }
      if (type === 'debugCommand') {
        void this.sendDebugCommand(entry);
        return;
      }
      if (type === 'stopBackgroundTask' && typeof m['id'] === 'string') {
        void this.stopBackgroundTask(
          entry,
          m['id'],
          typeof m['command'] === 'string' ? m['command'] : m['id'],
        );
        return;
      }
      if (type === 'openItemOutput') {
        // ディスクへ退避したツール出力の全文を開く（issue #1325）。会話には触れないため
        // ループへの割り込み扱いにもしない
        const itemId = m['itemId'];
        if (typeof itemId === 'string') {
          void runOpenItemOutput(() => entry.session.loadOffloadedOutput(itemId));
        }
        return;
      }
      if (type === 'exportTranscript') {
        // 発言や中断とは独立した操作。ループへの割り込み扱いにはしない
        void runExportTranscript(entry.session.getState().items, LABEL);
        return;
      }
      if (type === 'workflowMenu') {
        // この会話とは関係のない全体の操作（issue #250）。`chatView.ts`と同じ扱いで、
        // 応答中でも押せる。QuickPickの組み立ては`extension.ts`側に一本化してある。
        // 生成（分解・ロードマップ）をこの画面と同じエージェントで走らせるため、
        // プロバイダを添えて渡す（issue #266。省略するとその場で選ばされる）
        void vscode.commands.executeCommand('agent.workflows.menu', 'claude');
        return;
      }
      if (type === 'teamWorkflow') {
        void vscode.commands.executeCommand('agent.workflows.team', 'claude');
        return;
      }
      if (type === 'workflowView') {
        void vscode.commands.executeCommand('agent.workflows.view');
        return;
      }
      if (type === 'missionControl') {
        void vscode.commands.executeCommand('agent.missionControl.open');
        return;
      }
      if (type === 'forgeHub') {
        void vscode.commands.executeCommand('agent.forgeHub', 'claude');
        return;
      }
      if (type === 'orchestratorMode') {
        void vscode.commands.executeCommand('agent.taskRun.start', 'claude');
        return;
      }
      if (type === 'openProgress') {
        void vscode.commands.executeCommand('agent.openProgress');
        return;
      }
      if (type === 'handoffToNewSession') {
        void this.requestHandoff(entry, { kind: 'manual' });
        return;
      }
      const transfer = typeof type === 'string' ? LOCAL_BLOCKED_MESSAGES.get(type) : undefined;
      if (transfer !== undefined && this.rejectLocalTransfer(entry, transfer)) {
        return;
      }
      if (type === 'secondOpinion') {
        void this.startSecondOpinionFor(entry);
        return;
      }
      if (type === 'reconsider') {
        void this.startReconsiderationFor(entry);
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
        void continueSecondOpinion(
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
      if (type === 'rewind' && typeof m['messageId'] === 'string') {
        this.noteUserAction(entry);
        void this.rewindFiles(entry, m['messageId']);
        return;
      }
      if (type === 'fork' && typeof m['turnId'] === 'string') {
        // 会話の途中のターンから分岐（issue #333、design.md §14.61）。新しいタブを
        // 開くだけで、この会話（entry）そのものには何も送らない
        void this.forkFromTurn(entry, m['turnId']);
        return;
      }
      if (
        type === 'editResend' &&
        typeof m['turnId'] === 'string' &&
        typeof m['text'] === 'string'
      ) {
        // 送った指示の書き直し（issue #1073）。分岐と同じく新しいタブを開くだけで、
        // この会話（entry）そのものには何も送らない。ファイルを戻さないときは元のタブの
        // 自動ループ・自動返信にも触れない（応答中の修正でループを止めない。Issue #2528）
        if (m['restoreFiles'] === true) {
          this.noteUserAction(entry);
        }
        void this.forkFromTurn(entry, m['turnId'], m['text'], m['restoreFiles'] === true);
        return;
      }
      if (type === 'planMode') {
        this.noteUserAction(entry);
        // 抜けるときはこのタブの承認方法へ戻す（Issue #1888）。タブの値はタスク単位の設定か
        // 全体の設定から始まる（design.md §16.10の5）。空なら既定=manual
        entry.session.setPlanMode(m['on'] === true, entry.permissionMode);
        return;
      }
      if (type === 'fastMode') {
        this.noteUserAction(entry);
        entry.session.setFastMode(m['on'] === true);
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
        // 設定を選ぶだけで会話へは何も送らない。ループへの割り込み扱いにはしない。
        // このハンドラは同期のため、QuickPickの完了は待たずに投げっぱなしにする
        void pickHandoffCostPreset('claude').catch((e: unknown) => {
          this.log.warn(`コスト方針の選択に失敗しました: ${String(e)}`);
        });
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
        entry.session.sendQueued(m['index']);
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
        entry.session.flushQueue();
        return;
      }
      if (type === 'loop/start') {
        // ループエンジニアリングの方針（issue #891）は設定から読んで渡す。webviewから
        // 届いた`plan`には含めない（`chatView.ts`側と同じ理由）
        // Advisor（issue #957）。設定で無効なら`undefined`が返り、計画にも載らない
        const advisor = createLoopAdvisorConfig(
          'claude',
          this.conversationInferenceOf(entry),
          this.log,
          (advice, iteration, runId) =>
            entry.session.noteSecondOpinion(
              // 実行ごとに別のidにする（issue #1009。`chatView.ts`側と同じ理由）
              `loopAdvisor:${runId}:${iteration}`,
              advisorDisplay(advice, iteration),
            ),
        );
        // 完了宣言の検証（issue #1447）。設定で無効なら`undefined`が返り、計画にも載らない
        const doneCheck = this.buildLoopDoneCheck(entry);
        const plan = normalizeLoopPlan(
          m['plan'],
          readChatLoopEngineeringConfig(),
          createGoalLoopOptions('claude', this.conversationInferenceOf(entry), this.log),
          advisor,
          doneCheck,
        );
        if (plan === undefined) {
          void vscode.window.showErrorMessage('ループの継続指示と最大回数を入力してください');
          return;
        }
        // 有効なのにゴールが無いループでは動かない（issue #1009。`chatView.ts`側と同じ）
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
        void this.planGoalDraftFor(entry, m['id'], m['text']);
        return;
      }
      if (type === 'loop/stop') {
        // 人が止めた自動送信を、上限の条件が残っているだけで再開しない（Issue #1202）
        this.suppressLimitAutoResume(entry);
        entry.loop.stop('manual');
        return;
      }
      if (type === 'refreshLoopEvidence') {
        void this.postLoopEvidence(entry);
        return;
      }
      if (type === 'stateFull') {
        // webview側が会話の取りこぼしに気付いたときの作り直し要求（issue #262、
        // `chatView.ts`の同名分岐と同じ理由）。間引きに巻き込むと戻りが遅れるため、
        // その場で送る
        entry.sentItems = undefined;
        this.flushState(entry);
        return;
      }
      if (type === 'ready') {
        // webviewを作り直した直後は会話項目の積み直し状態（`mergedItems`）が空に戻る。
        // 差し分ではなく全量から送り直す（issue #262、#356）
        entry.sentItems = undefined;
        if (this.releasesHiddenWebview(entry)) this.flushState(entry);
        else this.refreshSettings(entry);
        void entry.panel?.webview.postMessage({
          type: 'loopAutoGoal',
          enabled: readGoalDraftConfig().enabled,
        });
        // お気に入り（Issue #1366）も作り直したwebviewへ送り直す（前回値と同じでも送る）
        this.resendFavorite(entry);
        this.resendLineageOrigin(entry);
        void this.postCommands(entry);
        return;
      }
      if (type === 'approvalLevel') {
        void this.applyApprovalLevel(entry, m['level']);
        return;
      }
      if (type === 'applyProfileRecommendation') {
        void this.applyProfileRecommendation(entry, m['itemId']);
        return;
      }
      if (type === 'config') {
        void this.applyConfig(entry, m['key'], m['value']);
        return;
      }
      if (type === 'toggleTurnSummary') {
        const enabled = !readChatTurnSummaryConfig().enabled;
        void setChatTurnSummaryEnabled(enabled)
          .then(() => entry.panel?.webview.postMessage({ type: 'turnSummary', enabled }))
          .catch((e: unknown) => this.reportError(e));
        return;
      }
      if (type === 'toggleProsCons') {
        const enabled = !readChatProsConsConfig().enabled;
        void setChatProsConsEnabled(enabled)
          .then(() => entry.panel?.webview.postMessage({ type: 'prosCons', enabled }))
          .catch((e: unknown) => this.reportError(e));
        return;
      }
      if (type === 'toggleEndSummary') {
        const enabled = !readChatEndSummaryConfig().enabled;
        if (!enabled) {
          entry.endSummary?.cancel('要約エージェントを無効にしたため');
        }
        void setChatEndSummaryEnabled(enabled)
          .then(() => entry.panel?.webview.postMessage({ type: 'endSummary', enabled }))
          .catch((e: unknown) => this.reportError(e));
        return;
      }
      if (type === 'toggleLoopEngineering') {
        const enabled = !readChatLoopEngineeringConfig().enabled;
        void setChatLoopEngineeringEnabled(enabled)
          .then(() => entry.panel?.webview.postMessage({ type: 'loopEngineering', enabled }))
          .catch((e: unknown) => this.reportError(e));
        return;
      }
      if (type === 'toggleLimitAutoResume') {
        void setChatLimitAutoResumeEnabled(!readChatLimitAutoResumeEnabled())
          // 共通設定なので、操作したタブだけでなく全会話へ反映する（Issue #1209）。ここで
          // 届くのはClaude Code画面の会話だけで、Codex画面へは`extension.ts`の
          // `onDidChangeConfiguration`（設定の書き込みで発火する）経由で届く
          .then(() => this.refreshLimitAutoResume())
          .catch((e: unknown) => this.reportError(e));
        return;
      }
      if (type === 'toggleClaudeAutoSwitch') {
        void setClaudeAutoSwitchEnabled(!readClaudeAutoSwitchConfig().enabled)
          // 書き込みで実効値が変わらない場合（ワークスペース側の上書き）は設定変更が発火しないので、ここでも揃える
          .then(() => this.refreshAutoSwitch())
          .catch((e: unknown) => this.reportError(e));
        return;
      }
      if (type === 'toggleReflex') {
        // 工程セッションのタブはタブ単位の上書きだけを反転する（Issue #1714）
        if (this.toggleReflexOverride(entry)) {
          return;
        }
        void setReflexEnabled(!readReflexEnabled())
          // 共通設定なので、全会話の表示は`extension.ts`の`onDidChangeConfiguration`で揃える。
          // 書き込みで実効値が変わらなかった場合（ワークスペース側の上書き）は設定変更が発火しないので、ここでも揃える
          .then(() => this.refreshReflex())
          .catch((e: unknown) => this.reportError(e));
        return;
      }
      if (type === 'toggleLoopAdvisor') {
        void setLoopAdvisorEnabled(!readLoopAdvisorConfig().enabled)
          // 書いたのはGlobalだが、workspace側に上書きがあると実効値は動かない。要求値ではなく
          // 読み直した値を返し、表示と実際の動作を食い違わせない（issue #994）
          .then(() =>
            entry.panel?.webview.postMessage({
              type: 'loopAdvisor',
              enabled: readLoopAdvisorConfig().enabled,
            }),
          )
          .catch((e: unknown) => this.reportError(e));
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
      if (type === 'approve' && isApprovalDecision(m['decision'])) {
        const requestId = m['requestId'];
        if (typeof requestId === 'number' || typeof requestId === 'string') {
          this.resolveApproval(entry, requestId, m['decision']);
        }
        return;
      }
      // AskUserQuestion（issue #685）の選択送信。汎用の`approve`（4値decision）では
      // 選んだ回答を運べないため専用メッセージにしている（拒否は従来通り`approve`を使う）
      if (type === 'answerAskUserQuestion' && isAskUserQuestionSelections(m['answers'])) {
        const requestId = m['requestId'];
        if (typeof requestId === 'number' || typeof requestId === 'string') {
          entry.session.answerAskUserQuestion(requestId, m['answers']);
        }
      }
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * 会話を圧縮する。内容を不可逆に変えるため、実行前に必ず確認する。
   */
  private async compact(entry: ClaudePanel): Promise<void> {
    if (!(await confirmCompact())) {
      return;
    }
    try {
      // 圧縮は新しいターンを起こす。ループの指示と重ならないよう割り込み扱いにする
      this.noteUserAction(entry);
      entry.session.compact();
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * 他エージェント（Codex／Gemini）の設定インポートのプレビューを要求する
   * （issue #200、design.md TP-88）。
   *
   * ここで書き込みは起きない（`streamSession.ts` の `importConfig` 参照）。それでも
   * 「何を・どこから・どこへ」を確認してから送るのは、実際に取り込むまでの二段階目
   * （CLIが提示するダイジェスト付き確認コマンド）へ迷わず進めるようにするため。
   */
  private async importConfig(entry: ClaudePanel): Promise<void> {
    if (!(await confirmClaudeImport())) {
      return;
    }
    try {
      // compactと同じく新しいターンを起こす。ループの指示と重ならないよう割り込み扱いにする
      this.noteUserAction(entry);
      entry.session.importConfig();
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * 追加クレジット（usage credits）の設定・管理者への要求を送る
   * （issue #204、design.md §14.38）。
   *
   * `importConfig`と同じく外部（組織の管理者）へ影響しうる操作のため、必ず確認してから
   * 送る（`streamSession.ts` の `requestUsageCredits` 参照。実測ではこの拡張機能からの
   * 送信は管理ページへのURLを返すだけの見込みだが、安全側に倒して確認は省かない）。
   */
  private async requestUsageCredits(entry: ClaudePanel): Promise<void> {
    if (!(await confirmUsageCreditsRequest())) {
      return;
    }
    try {
      // compact/importConfigと同じく新しいターンを起こす。ループの指示と重ならないよう
      // 割り込み扱いにする
      this.noteUserAction(entry);
      entry.session.requestUsageCredits();
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * 会話の1行要約をその場で作る（issue #203、design.md §14.36）。
   *
   * `compact` / `importConfig` と違い、会話の中身を要約へ置き換えたり書き込みが起きたり
   * することはない（`streamSession.ts` の `recap` のJSDoc参照。実測では新しい発言が
   * 1件増えるだけ）。壊れる／戻せない操作ではないため、確認ダイアログは挟まない
   * （`planToggle` / `fastToggle` と同じ扱い）。
   */
  private recap(entry: ClaudePanel): void {
    try {
      this.noteUserAction(entry);
      entry.session.recap();
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * 自動圧縮の窓サイズを確認・変更する（issue #201、design.md §14.37）。
   *
   * 空文字なら現在値の問い合わせ、それ以外なら変更として扱う（`streamSession.ts` の
   * `setAutocompactWindow` 参照）。`recap`と同じく、壊れる・戻せない操作ではないため
   * 確認ダイアログは挟まない。
   */
  private setAutocompactWindow(entry: ClaudePanel, window: string): void {
    try {
      this.noteUserAction(entry);
      entry.session.setAutocompactWindow(window);
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * CLI側のデバッグログをエディタで開く（issue #205、design.md §14.39）。
   *
   * 本体の実測どおり、ログは`/debug`を送らなくても常時`~/.claude/debug/`配下に
   * 出ているため、**CLIへは何も送らず**ファイルを直接開くだけで済む（課金もツール
   * 実行も伴わない。壊れる・戻せない操作ではないため確認ダイアログも挟まない）。
   *
   * `debugLogCandidates`が返す候補（このセッション専用のログ→`latest`の順）を先頭から
   * 順に開けるか試す。`vscode.workspace.openTextDocument`はファイルが無いと reject
   * するため、候補ごとにtry/catchで次点へ進む。全滅した場合はログがまだ無い旨を案内する
   * （エラー扱いにはしない。CLIの初回起動直後などで実際に起こりうる）。
   *
   * 開けたら「どこを開いたか」を会話に1行残す（issue本文の受入基準「操作すると…会話に
   * 記録が残る」を、実際の中身に合わせて「ログを開いたこと」の記録として満たす。design.md
   * §14.39の設計判断を参照）。
   */
  private async openDebugLog(entry: ClaudePanel): Promise<void> {
    const candidates = debugLogCandidates(this.claudeHome, entry.session.threadId);
    for (const path of candidates) {
      try {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
        await vscode.window.showTextDocument(doc, { preview: false });
        entry.session.noteLocalEvent(
          `openDebugLog:${randomUUID()}`,
          `デバッグログを開きました（CLIへは何も送っていません）: ${path}`,
        );
        return;
      } catch {
        // 次の候補へ（ファイルが無い等）。最後まで開けなければループの外で案内する
      }
    }
    void vscode.window.showInformationMessage(
      'デバッグログがまだ見つかりません。セッションを開始した直後は書き込みが' +
        '間に合っていない可能性があります。少し待ってからもう一度お試しください。',
    );
  }

  /**
   * `/debug`を送り、実モデルにデバッグログを読ませて診断させる（issue #205、
   * design.md §14.39）。
   *
   * `requestUsageCredits`と同じく、実モデルが動き課金・ツール実行（承認カード）を
   * 伴いうる操作のため、必ず確認してから送る（`streamSession.ts`の`sendDebugCommand`
   * 参照）。
   */
  private async sendDebugCommand(entry: ClaudePanel): Promise<void> {
    if (!(await confirmDebugCommand())) {
      return;
    }
    try {
      // compact/importConfig/requestUsageCreditsと同じく新しいターンを起こす。
      // ループの指示と重ならないよう割り込み扱いにする
      this.noteUserAction(entry);
      entry.session.sendDebugCommand();
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * バックグラウンドタスクを止める（issue #33、design.md §14.23）。
   *
   * 実行中の処理を打ち切る破壊的な操作のため、必ず確認してから送る。止まったことは
   * `background_tasks_changed` 通知（一覧から消える）で画面に反映されるため、ここでは
   * 要求を出すだけでよい。
   */
  private async stopBackgroundTask(
    entry: ClaudePanel,
    taskId: string,
    command: string,
  ): Promise<void> {
    if (!(await confirmStopBackgroundTask(command))) {
      return;
    }
    try {
      entry.session.stopBackgroundTask(taskId);
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * 行頭が ! の入力を、拡張機能側の機能として実行する（issue #5、design.md §14.29）。
   * `routeInputMode` が「送るべきでない」と判定した時点で呼ばれるため、ここではCLIへは
   * 一切送らない。
   */
  private async runInputMode(entry: ClaudePanel, mode: InputModeCall): Promise<void> {
    await this.runShellInputMode(entry, mode.command);
  }

  /**
   * シェルコマンドを統合ターミナルへ入力する（issue #5）。
   *
   * **自動実行はしない**。CLIの承認設定（`claude.permissionMode`）はモデルがツールを
   * 呼ぶときの仕組みで、ここで打つコマンドはユーザーが自分で書いた文字列そのものであり、
   * その仕組みを経由しない。拡張機能が代わりに自動実行すると、CLIの承認・サンドボックスの
   * 外側で任意コマンドを実行する経路になってしまうため、`openLoginTerminal`
   * （`controlPanelView.ts`）と同じ流儀で「入力するだけ」に留める。実行するかどうかは
   * 開いたターミナルでユーザーが自分でEnterを押して決める。
   */
  private async runShellInputMode(entry: ClaudePanel, command: string): Promise<void> {
    if (!(await confirmRunShellCommand(command))) {
      return;
    }
    openShellCommandTerminal(entry.cwd, command);
    entry.session.noteLocalEvent(
      `shellCommand:${randomUUID()}`,
      `シェルコマンドを統合ターミナルへ入力しました（自動実行はしていません）: ${command}`,
    );
  }

  /**
   * ファイルを指定した発言の直前まで戻す。**会話の履歴には触れない**
   * （design.md「Claude Codeの巻き戻し」・Issue #21）。
   *
   * 手順: 1) dry_runで対象ファイルを確かめる（押しても何も起きないボタンにしない）
   * 2) 対象が無ければ、その旨を伝えて確認ダイアログは出さない
   * 3) 対象ファイルを列挙し「会話は変わらない」ことを明記した確認ダイアログ
   * 4) 承認されたら適用し、結果を必ず画面に返す（成功も失敗も黙って終わらせない）
   *
   * 書き直し送信（`resending`）では分岐より先に呼ばれ、戻せたときだけ分岐を開く（Issue #2211）。
   * 戻せたら、元へ返すための控えを返す（変更が無ければ控えも無い）。戻せなければ`undefined`。
   */
  private async rewindFiles(
    entry: ClaudePanel,
    userMessageId: string,
    resending = false,
  ): Promise<{ undo?: FileUndo } | undefined> {
    let preview: Awaited<ReturnType<ClaudeStreamSession['previewRewindFiles']>>;
    try {
      preview = await entry.session.previewRewindFiles(userMessageId);
    } catch (e) {
      this.reportError(e);
      return undefined;
    }
    if (!preview.ok) {
      void vscode.window.showErrorMessage(
        `この発言まで戻せません: ${preview.error}（CLIのバージョンや実行環境によって使えないことがあります）`,
      );
      return undefined;
    }
    if (preview.filesChanged.length === 0) {
      void vscode.window.showInformationMessage('戻すファイルの変更はありませんでした。');
      return {};
    }
    if (entry.session.getState().busy) {
      void vscode.window.showErrorMessage('実行中の会話を停止してからファイルを戻してください');
      return undefined;
    }
    const confirmed = resending
      ? (await vscode.window.showWarningMessage(
          '先にこのタブのファイルを戻し、成功したら新しいタブへ送り直しますか？',
          { modal: true, detail: preview.filesChanged.join('\n') },
          '戻して送信する',
        )) === '戻して送信する'
      : await confirmRewindFiles(preview.filesChanged);
    if (!confirmed || entry.session.getState().busy) {
      return undefined;
    }

    const result = await this.rewindWithUndo(entry, userMessageId, preview.filesChanged);
    if ('error' in result) {
      void vscode.window.showErrorMessage(result.error);
      return undefined;
    }
    void vscode.window.showInformationMessage(
      `${preview.filesChanged.length}件のファイルを戻しました: ${preview.filesChanged.join(', ')}`,
    );
    return { undo: result.undo };
  }

  /**
   * CLIにファイルを戻させる。失敗したら、CLIが途中まで書いた分を押す前の内容へ返し、理由を返す。
   * 空きが無くても返せるよう、先に今の内容の控えを書いておく（Issue #2849）。
   */
  private async rewindWithUndo(
    entry: ClaudePanel,
    messageId: string,
    files: readonly string[],
  ): Promise<{ undo: FileUndo } | { error: string }> {
    const undo = FileUndo.capture(entry.cwd, files);
    try {
      undo.reserve();
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      return { error: `今の内容の控えを書けないため、ファイルを戻していません: ${reason}` };
    }
    // CLIが書いている間に人が保存したファイルは、元へ返すときに上書きしない
    const saved = new Set<string>();
    const watching = vscode.workspace.onDidSaveTextDocument((doc) => saved.add(doc.uri.fsPath));
    let failure: string | undefined;
    try {
      const result = await entry.session.applyRewindFiles(messageId);
      if (!result.ok) failure = result.error ?? '理由は分かりません';
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    } finally {
      watching.dispose();
    }
    undo.seal(saved);
    // CLIが途中まで書いていることがある
    const note = failure === undefined ? '' : undoNote(undo.undo());
    const spares = undo.release();
    if (spares.length > 0) {
      void vscode.window.showWarningMessage(
        `控えの一時ファイルを消せませんでした。不要なら消してください: ${spares.join('、')}`,
      );
    }
    return failure === undefined
      ? { undo }
      : { error: `ファイルを戻せませんでした: ${asSentence(failure)} ${note}` };
  }

  /**
   * 承認要求を受け取れない構成だと判ったときの案内。
   * 会話自体は続くため、通知は一度だけにする。
   */
  private warnApprovalsUnavailable(): void {
    if (this.approvalWarned) {
      return;
    }
    this.approvalWarned = true;
    void vscode.window.showWarningMessage(
      'この画面ではツール実行の承認を受け取れませんでした。claude.permissionMode の設定に従って動作します。',
    );
  }
}

/**
 * タブ名。解決順は「**オーケストレータが指定した名前（`pinnedName`）** > 人が付けた名前
 * （`state.name`） > 最初の指示から作った名前」（issue #199の受入基準、Issue #599）。
 * Claude Codeは要約名をCLI側に持たないため、最後は最初のユーザー発言から作る。
 *
 * `pinnedName`を最優先にするのは、**ワークフローが並列に開いたタスクを見分けるため**。
 * これが無いと、`openTaskSession`が渡したタブ名は初回表示の一瞬しか生き残らない。
 */
export function deriveTitle(state: ChatState, pinnedName?: string): string | undefined {
  if (pinnedName !== undefined && pinnedName.trim() !== '') {
    return pinnedName;
  }
  if (state.name !== undefined && state.name.trim() !== '') {
    return `${LABEL}: ${state.name}`;
  }
  const first = state.items.find((i) => i.kind === 'userMessage' && i.text.trim() !== '');
  if (first === undefined) {
    return undefined;
  }
  const text = first.text.replace(/\s+/gu, ' ').trim();
  return `${LABEL}: ${text.length > 32 ? `${text.slice(0, 32)}…` : text}`;
}

function randomSessionId(): string {
  return randomUUID();
}
