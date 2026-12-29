import { randomUUID } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ActivityLogger, nodeClock, resolveBufferDir } from './activity/activityLogger';
import type { RecordRequest as ActivityRequest } from './activity/activityLogger';
import { nodeActivityAppender } from './activity/nodeAppender';
import { AccountAutoSwitcher } from './claude/accountAutoSwitch';
import { effectivePct } from './claude/accountPolicy';
import { ClaudeAccountStore } from './claude/accountStore';
import { StandbyUsageProbe } from './claude/standbyUsageProbe';
import { extractClaudeDefaults } from './claude/settingsJson';
import { extractDefaults } from './codex/configToml';
import { ClaudeAgentProbe } from './claude/agentProbe';
import { ClaudeAuthActions } from './claude/authActions';
import { ClaudeAuthProbe } from './claude/authProbe';
import { ClaudeProfileStore } from './claude/profileStore';
import { manageClaudeProfiles } from './view/claudeProfileCommands';
import { manageCodexProfiles } from './view/codexProfileCommands';
import { ensureCodexProfileLayout, readCredentialsStore } from './codex/profileLayout';
import type { AccountSnapshot } from './provider/account';
import { IdentityResolver } from './provider/identity';
import type { SessionProvider } from './orchestrator/sessionBridge';
import { claudePaths, resolveClaudeGlobalConfig, resolveClaudeHome } from './claude/cliLocator';
import { createProfileIdentifier } from './claude/oauthProfile';
import { ClaudeHooksProbe } from './claude/hooksProbe';
import { ClaudeMcpProbe } from './claude/mcpProbe';
import { ClaudeModelProbe } from './claude/modelProbe';
import { ClaudePluginActions } from './claude/pluginsActions';
import { ClaudePluginsProbe } from './claude/pluginsProbe';
import { ClaudeProvider } from './claude/provider';
import { ClaudeSessionNameStore, claudeSessionNamesFilePath } from './claude/sessionNames';
import { ClaudeSessionStore } from './claude/sessionStore';
import { ClaudeSessionIndex } from './claude/sessionIndex';
import { claudeSessionIndexFilePath } from './claude/sessionIndexFile';
import { ClaudeSkillsProbe } from './claude/skillsProbe';
import { ClaudeTranscriptWatcher } from './claude/transcriptWatcher';
import { CodexAccountActions } from './codex/accountActions';
import {
  AppServerConnection,
  type AppServerConnectionPort,
  type NotificationHandler,
  type ServerRequestHandler,
} from './appserver/connection';
import type { ClaudeSpawnPort } from './claude/streamSession';
import type { ClaudeConfig } from './claude/types';
import { AppServerClient } from './codex/appServerClient';
import {
  codexPaths,
  nodeLocatorDeps,
  resolveCodexHome,
  resolveExecutable,
} from './codex/cliLocator';
import { CodexProfileStore } from './codex/profileStore';
import { codexLoginCommand, codexSpawnEnv } from './codex/spawnEnv';
import { CodexProvider } from './codex/provider';
import type { CodexConfig, SessionMeta, SessionSummary } from './codex/types';
import {
  currentWorkspaceFolder,
  readActivityLogConfig,
  readAnswererJudgeConfig,
  readClaudeAutoSwitchConfig,
  readClaudeConfig,
  readClaudeStandbyUsageProbeEnabled,
  readConfig,
  readSessionMessagingEnabled,
  readWebGptImageGenerationMode,
  readPromptMetricsEnabled,
  readToolUsageMetricsEnabled,
  readSessionPresetsConfig,
  readWorkflowsConfig,
  workspaceFolderPaths,
  readLocalInferenceEndpoints,
  readLocalInferenceServerConfig,
} from './config';
import {
  nodeGitCommandRunner,
  nodeWorktreeFileSystem,
  WorktreeCreationQueue,
  type BranchNaming,
  type GitCommandRunner,
} from './orchestrator/worktree';
import {
  createIssue,
  detectForgeHost,
  nodeCliAvailability,
  nodeCliCommandRunner,
  nodeForgeFileSystem,
  parsePullRequestNumberFromUrl,
  type CliAvailabilityPort,
  type CliCommandRunner,
  type FinalMergeConfig,
  type ForgeHostConfig,
  type PullRequestLayerConfig,
} from './orchestrator/forge';
import { ForgeHubService } from './forge/hub';
import { ForgeOrchestrator } from './forge/orchestrator';
import { startHttpMcpTransport, type SessionLinkEvent } from './orchestrator/messaging';
import { startSessionMessagingHost } from './orchestrator/sessionMessagingHost';
import { DEFAULT_CDP_ENDPOINT } from './webGpt/discussion';
import {
  startImageGenerationMcpHost,
  type ImageGenerationMcpHost,
} from './webGpt/imageGenerationMcp';
import {
  formatSessionTarget,
  type SessionBridgePort,
  type SessionSummary as McpSessionSummary,
} from './orchestrator/sessionBridge';
import { nodePseudoWorktreeFileSystem } from './orchestrator/pseudoWorktree';
import {
  buildRoadmapPlanGoal,
  createCliIssueListPort,
  createTaskSessionRoadmapGenerationPort,
  convertMarkdownToRoadmap,
  generateRoadmap,
  nodeRoadmapFileSystem,
  parseRoadmapMarkdown,
  planWorkflowFromRoadmapPhases,
  splitRoadmapPhasesIntoChunks,
  type CorrectedIssue,
  type DroppedRoadmapDependency,
  type ParsedRoadmap,
  type RoadmapIssueEntry,
  type RoadmapPhase,
  withRoadmapReference,
  selectNextRoadmapPhase,
  validateRoadmap,
  type IssueListPort,
  type RoadmapIssueCreationPort,
  type RoadmapIssueSummary,
  type RoadmapItem,
  type GenerateRoadmapResult,
} from './orchestrator/roadmap';
import { sanitizeInlineText } from './orchestrator/untrustedText';
import { sanitizeForLog } from './orchestrator/sanitize';
import { purgeRoadmapRunSavedData } from './orchestrator/roadmapRunPurge';
import { purgeLegacyProgramState } from './orchestrator/programStatePurge';
import { WorkflowRunStore } from './orchestrator/runStore';
import { TaskRunStore } from './orchestrator/taskRunStore';
import { flushHtmlReports } from './htmlReport';
import { setupHtmlReport } from './view/htmlReportMenu';
import { WorkflowRunner, nodeWorkflowFilePort } from './orchestrator/runner';
import { RunNotesStore } from './orchestrator/runNotes';
import { nodeRunNotesFileSystem } from './orchestrator/nodeRunNotesFileSystem';
import {
  formatVerifyCommandForDisplay,
  type VerifyCommandConsentRequest,
} from './orchestrator/runnerVerifyCommands';
import { buildEffectiveTaskConfig, type ExtensionSafetyBaseline } from './orchestrator/taskConfig';
import type { TaskSessionHost } from './orchestrator/taskSession';
import {
  buildWorkspaceSummary,
  detectSecurityWarnings,
  maxAutoReviewRevisions,
  nodePlannerWorkspacePort,
  planWorkflow,
  providerHintToProvider,
  reviseWorkflowPlan,
  resolveUniqueFileName,
  reviewWorkflowPlan,
  slugifyGoal,
  validateSlugInput,
  locateSecurityWarningLine,
  type PlanWorkflowResult,
  type SecurityWarning,
} from './orchestrator/planner';
import {
  findMissingVerifyWarnings,
  MAX_PROMPT_LENGTH,
  MAX_TASK_COUNT,
  parseWorkflowYaml,
  withWorkflowReviewStatus,
  type WorkflowDefinition,
} from './orchestrator/workflow';
import type { Provider } from './orchestrator/workflow';
import { workflowRunLimits } from './orchestrator/retrospectiveMetrics/workflowRunMetrics';
import {
  formatResolutionFailureMessage,
  resolveSpawnPath,
  ResolutionNotificationTracker,
} from './provider/executableResolution';
import { ProviderRegistry } from './provider/registry';
import type { AgentProvider } from './provider/types';
import { createLogger, type Logger } from './log';
import {
  configureHeadlessCliCodexEnv,
  configureHeadlessCliLog,
  configureHeadlessCliSharedDir,
} from './loop/headlessCli';
import {
  buildSessionPresetQuickPickLabel,
  resolveWorkingDirectory,
  type SessionPreset,
} from './sessionPresets';
import { nodeCommandRunner as nodeAccountCommandRunner } from './process/commandRunner';
import { DevServers } from './process/devServers';
import { TakeoverOwners } from './takeover/owners';
import { Takeovers } from './takeover/transfer';
import type { TakeoverProvider } from './webview/missionControl/takeoverProtocol';
import { readUncommittedChanges } from './view/missionControlTakeover';
import { Restorer } from './restore/restorer';
import { removeStaleTempDirs } from './candidates/patch';
import {
  CandidateComparisons,
  candidateSessionOf,
  type CandidateSession,
} from './candidates/service';
import { runVerifyCommand } from './verification/commandRunner';
import { captureSourceIdentity } from './verification/sourceIdentity';
import { spawnDevServer } from './process/devServerSpawn';
import { groupListensOn } from './process/portOwner';
import { nodeFileSystem } from './session/nodeFileSystem';
import { nodeFileScan } from './session/nodeFileScan';
import { purgeStaleOutputOffload } from './session/nodeOutputOffload';
import { SessionModelSettingsStore, sessionModelSettingsFilePath } from './sessionModelSettings';
import { AutoModelStore, autoModelFilePath } from './autoModelStore';
import {
  LocalInferenceSessionStore,
  localInferenceSessionsFilePath,
} from './localInference/sessionStore';
import { FileMentionCatalog } from './provider/fileMentions';
import { InMemoryMetaCache } from './session/ports';
import { pruneMetaCacheOnStartup } from './session/pruneOnStartup';
import { resolveRepoRoots } from './session/repoRoots';
import { isWithinAny, SessionStore } from './session/sessionStore';
import { SessionActions, nodeCommandRunner, type SessionAction } from './session/sessionActions';
import { SessionWatcher } from './session/sessionWatcher';
import { UsageReader } from './session/usageReader';
import { PinnedSessionStore, pinKeyFor } from './util/pinnedSessions';
import { ManuallyNamedSessionStore } from './view/sessionAutoName';
import { LOW_RESOURCE_SETTINGS, LowResourceSessionStore } from './view/lowResource';
import {
  buildSelectionPayload,
  computeSelectionLineRange,
  selectionTextExceedsLimit,
  MAX_SELECTION_BYTES,
} from './util/editorSelection';
import { ChatViewManager } from './view/chatView';
import { registerDiagnosticDraft } from './view/diagnosticDraft';
import { isSameOnDisk } from './view/documentOnDisk';
import { UnreadNotifications } from './view/unreadNotifications';
import { AntigravityChats } from './antigravity/chat';
import { agyConversationsDir, readForkParents } from './antigravity/forkParents';
import { AgySessionRootStore, agySessionRootsDir } from './antigravity/sessionRootStore';
import {
  AgySessionSettingStore,
  agySessionSettingsFilePath,
} from './antigravity/sessionSettingStore';
import type { ActiveComposerTarget } from './view/activePanelSequence';
import { approvalPendingBadge, type ApprovalPendingSession } from './view/approvalPending';
import { ApprovalStatusBar, SHOW_APPROVAL_PENDING_COMMAND } from './view/approvalStatusBar';
import {
  AttentionIndexProvider,
  attentionBadge,
  buildAttentionItems,
  type AttentionTarget,
} from './view/attentionIndex';
import {
  isChangedLineSelection,
  noReviewCandidateMessage,
  PendingReviewFeedback,
  REVIEW_DISCARD_ACTION,
  REVIEW_PROVIDER_LABEL,
  REVIEW_QUEUED_MESSAGE,
  REVIEW_RETRY_ACTION,
  reviewCandidates,
  reviewDeliveryFailureMessage,
  reviewFailureOf,
  reviewMessages,
  reviewRetryPrompt,
  type LocalReviewProvider,
  type LocalReviewSession,
  type ReviewDeliveryResult,
  type ReviewFailureReason,
} from './view/localReview';
import {
  canTransition,
  failureState,
  reconcileQueuedFeedback,
  ReviewFeedbackStore,
  type ReconcileChatState,
} from './view/reviewFeedbackStore';
import {
  batchFileLabel,
  commonReviewCandidates,
  feedbackLocation,
  REVIEW_BATCH_DROP_ACTION,
  REVIEW_BATCH_RESTORE_ACTION,
  resolveUncertainBatch,
  diffRevisionOf,
  MAX_BATCH_DRAFTS,
  MAX_STORED_DRAFTS,
  ReviewDraftStore,
  settleDraftBatches,
  submitReview,
  type ReviewDraft,
} from './view/reviewBatch';
import { ClaudeChatViewManager } from './view/claudeChatView';
import { type ClaudeAccountDeps, ControlPanelViewProvider } from './view/controlPanelView';
import {
  configureExtensionSkillRoots,
  notifyExtensionSkillRootsChanged,
  resolvePluginRoots,
  UserSkillStore,
} from './provider/extensionSkills';
import { initNotificationSounds } from './view/notificationSound';
import { ConversationViewManager } from './view/conversationView';
import { ProgressViewManager } from './view/progressView';
import { formatRelativeTime } from './view/relativeTime';
import type { SessionControlAction, SessionControlResult } from './view/chatManagerBase';
import { registerMissionControlWeb, type WebMissionControlOpen } from './view/missionControlWeb';
import { WebMissionControlPanel } from './view/missionControlWebPanel';
import { ApprovalDisclosureLog } from './view/approvalDisclosure';
import {
  toReplyPayload,
  toSessionControlAction,
  type SessionControlTarget,
} from './view/sessionControlMessage';
import {
  fromRemoteReply,
  remoteReplyTimeoutMs,
  routeSessionControl,
  sendAgentMessage,
  toRemoteControlInput,
} from './view/sessionControlRouting';
import {
  ActivitySince,
  buildMissionControlSnapshot,
  createRepoResolver,
  lastOutputLine,
  LastOutputTracker,
  outputFingerprint,
} from './view/missionControlModel';
import { launchAntigravityCandidate, toBrowserLauncher } from './view/antigravityLaunch';
import {
  createMissionControlLauncher,
  readMissionControlReplyWaitMs,
  readMissionControlStallMs,
} from './view/missionControlLauncher';
import {
  MISSION_CONTROL_CLOSE_COMMAND,
  lineageTargetOf,
  MISSION_CONTROL_OPEN_COMMAND,
  MissionControlViewManager,
  type McHostPort,
} from './view/missionControlView';
import { GitChangeController } from './view/missionControlGitChange';
import { withSafeGitConfig } from './util/safeGit';
import { ReviewTracker } from './view/missionControlReview';
import {
  RUNNING_TURNS_KEY,
  RunningTurnJournal,
  type RunningTurnSession,
} from './view/missionControlResume';
import { createMissionControlHost, isRunningTurn, resumeKey } from './view/missionControlHost';
import { probeLoopbackPort } from './view/missionControlPreviews';
import {
  buildAllPeriodHistory,
  isLifecycleOp,
  LIFECYCLE_UNSUPPORTED_MESSAGE,
  mergeArchivedSessions,
  openHistoryTarget,
  resolveHistoryOpen,
  runLifecycle,
  supportsArchive,
  toHandoffListing,
  transcriptPathsToCheck,
  type McOffListSession,
} from './view/missionControlSessions';
import { resumeAntigravity, SessionOpenings } from './view/sessionOpening';
import type { HistoryBody } from './view/historyBodySearch';
import { readRecordBody, readWholeRecord } from './view/historyRecord';
import { HANDOFF_LEDGER_INDEX_FILE, HandoffLedger } from './view/handoffLedger';
import { collectIssueWork } from './view/issueWork';
import { readStateDbThreads } from './codex/stateDbThreads';
import {
  MC_HISTORY_LIST_MIN,
  missingFiles,
  SESSION_CATALOG_FILE,
  SessionCatalog,
} from './view/sessionCatalog';
import type { McHistoryItem, McLifecycleOp, McProvider } from './webview/missionControl/protocol';
import {
  previewPreset,
  type LaunchCatalog,
  type EffectiveLaunchSettings,
} from './view/missionControlLaunchOptions';
import { flushChatRetrospective } from './view/chatRetrospectiveSetup';
import { setupTaskRun, type SupersededSessionHolder } from './view/taskRunSetup';
import { createRestoredTaskPanelHold } from './orchestrator/restoredTaskPanelHold';
import type { TaskRunPendingPort } from './view/taskRunPending';
import type { McRunsPort } from './view/missionControlRuns';
import { openFailedConversation } from './view/failedConversationOpener';
import {
  ALREADY_ANSWERED_MESSAGE,
  AnsweredPendingIds,
  buildChatPendingItems,
  chatPendingId,
  PendingFirstSeen,
  type PendingItem,
} from './view/pendingItem';
import { MAX_USER_ANSWER_LENGTH, parseUserAnswer } from './orchestrator/roadmapQuestionMcp';
import {
  generateWindowId,
  sessionHubRoot,
  SessionHubReader,
  SessionHubRequestPort,
  SessionHubRequestWatcher,
  SessionHubWriter,
  LONG_REPLY_TIMEOUT_MS,
  collectSkillUses,
  type SharedSession,
} from './view/sessionHub';
import { ForgeHubViewManager } from './view/forgeHubView';
import type { ReviewDraftOpener } from './view/forgeReviewDraft';
import { SessionDecorationProvider } from './view/sessionDecorations';
import { defaultReviewBundleRoot, removeStaleReviewBundles } from './secondOpinion/reviewBundle';
import { SessionTreeProvider } from './view/sessionTreeProvider';
import { FavoritesTreeProvider } from './view/favoritesTreeProvider';
import { SettingsProvider } from './view/settingsProvider';
import { UsageStatusBar } from './view/usageStatusBar';
import { buildMcChatUsage, WindowChatUsage } from './view/missionControlChatUsage';
import { buildMcUsage, freshUsedPercent } from './view/missionControlUsage';
import { AUTO_MODEL_USAGE_MAX_AGE_MS } from './view/autoModel';
import { normalizeRetentionDays, readWorkHistory, WorkHistoryStore } from './view/workHistory';
import { setTurnUsageSink } from './provider/turnUsageSink';
import { setRunSpanSink } from './telemetry/runSpanSink';
import { SpanExporter } from './telemetry/spanExporter';
import {
  createSpanExportPort,
  readSpanExportConfig,
  SPAN_EXPORT_SECTION,
} from './view/missionControlSpanExport';
import { TurnUsageStore } from './view/turnUsageHistory';
import { parseTokenPrices } from './view/tokenHistory';
import { loadTokenHistory } from './view/tokenHistoryLoader';
import { UsageForecastStore } from './view/usageForecastStore';
import { loadUsageForecasts, UsageForecastRunner } from './view/usageForecastService';
import {
  backfillHandoffLinksFromWorkHistory,
  readRelationLinks,
  recordForkLinks,
  lineageRootOf,
  recordHandoffLinks,
  recordMessageLink,
} from './view/sessionLinks';
import type { LineageEntrySources } from './view/lineageEntries';
import { lineageEntrySources } from './view/lineageSources';
import {
  cleanLineageTitle,
  type LineageOriginSources,
  lineageOriginSources,
  readLineageOrigin,
} from './view/lineageOrigin';
import type { LineageOriginReader } from './view/lineageBanner';
import { recallLineage } from './view/lineageRecall';
import { withLoopbackNoProxy } from './localInference/cliLaunch';
import { listEndpointModels } from './localInference/endpointModels';
import { InferenceServers } from './localInference/server';
import {
  manageInferenceServers,
  runLocalServerRequest,
  serverSessions,
  toMcLocalServer,
} from './view/localInferenceServers';
import { ModelManager } from './localInference/modelManager';
import { manageLocalModels } from './view/localInferenceModels';
import { sanitize as sanitizeForSharing } from './advisor/consult';
import { parseDebateSettings } from './debate/members';
import { DebateService } from './debate/service';
import { parseDocReviewSettings } from './docReview/settings';
import { DocReviewService } from './docReview/service';
import { createDiscussionPortProvider, wrapRecordAsData } from './discussion/host';
import { roleDefaults } from './orchestrator/rolePresets';
import { configureCodexModelSource } from './codex/modelFamily';
import { debateUi, readRawDebateSettings } from './view/debateUi';
import { docReviewUi, readRawDocReviewSettings } from './view/docReviewUi';
import { loadUsageHistory } from './view/usageHistory';
import { aggregateWorkUnits } from './view/workUnits';
import { unitCost, unitCostTasks, usageByIssue } from './view/unitCost';
import { buildWorkCalendar } from './view/workCalendar';
import { TodoStore } from './view/missionControlTodos';
import { TemplateStore } from './view/missionControlTemplates';
import { SessionGroupStore } from './view/missionControlGroups';
import { handoffReferenceDraft, ReferenceStore } from './view/missionControlReferences';
import { openSessionWithDraft } from './view/missionControlLaunch';
import { prepareOnDemandMcpRelay } from './view/onDemandMcp';
import {
  setForkLinkSink,
  setWorkHistoryHandoffSink,
  WORK_HISTORY_OBSERVE_INTERVAL_MS,
  WorkHistoryRecorder,
} from './view/workHistoryRecorder';
import {
  createMcSettingsPort,
  readLaunchSettingLayers,
  watchLaunchSettingFiles,
} from './view/missionControlSettings';
import { createMcConfigSyncPort } from './view/missionControlConfigSync';
import { buildSyncPaths } from './configSync/reader';
import { buildWorkflowMenuEntries } from './view/workflowMenu';
import {
  WorkflowViewManager,
  type RoadmapViewPort,
  type RunNotesViewPort,
} from './view/workflowView';
import { isPathWithinRoot } from './orchestrator/escalation';
import {
  ANSWERER_USER_FALLBACK,
  judgeQuestionAnswerer,
  judgeTurnEndAnswerer,
} from './reflex/answererJudge';
import { reflexJudgeDeps, type ReflexJudgeDeps } from './reflex/reflexJudge';
import { AgentReportedRecorder } from './verification/agentReported';
import { VerificationStore } from './verification/store';

const META_CACHE_KEY = 'codex.metaCache.v1';
/** 担当CLIの交代の記録（Issue #2428）。 */
const TAKEOVER_OWNERS_KEY = 'agent.takeoverOwners.v1';

/** 利用量の履歴の保持日数の整理を試みる間隔（6時間。作業履歴と同じ）。 */
const TURN_USAGE_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 複数案の会話が止まったかを見に行く間隔（Issue #2439）。 */
const CANDIDATE_OBSERVE_INTERVAL_MS = 5_000;

/** Mission Controlから選んだセッションを変える操作（Issue #2160）。受け付けたら1行残す。 */
const SESSION_OP_KINDS: ReadonlySet<SessionControlAction['kind']> = new Set([
  'rename',
  'fork',
  'pin',
  'unpin',
  'clear',
  'handoff',
  'rewind',
]);

/** 受信側で`controlSessionAsync`を待つ操作（Issue #2158、#2159、#2160）。 */
const ASYNC_CONTROL_KINDS: ReadonlySet<SessionControlAction['kind']> = new Set([
  'fileCandidates',
  'commandCandidates',
  'capabilities',
  'childHistory',
  'changeSetting',
  'rename',
  'fork',
  'clear',
  'handoff',
  'rewindPreview',
  'rewind',
]);

/**
 * `test/integration/**` だけが使う内部参照。エンドユーザー向けの公開APIではない
 * （このプロジェクトは他拡張機能からの利用を想定しておらず、`extensionDependencies` も
 * 無い）。VSCodeに依存する層（`view/**`）はユニットテストから触れないため（設計書 §11）、
 * `SessionTreeProvider` の実インスタンスをテストへ渡す最小限の口として `activate` の
 * 戻り値に載せる。
 */
export interface ExtensionTestApi {
  readonly sessionTree: SessionTreeProvider;
  /**
   * ワークフロー（design.md §16）の統合テスト（`test/integration`）専用の口。
   * `AGENT_SESSIONS_INTEGRATION_TEST=1` が立っているときだけ実体が入り、それ以外では
   * `undefined` になる（Issue #158）。
   */
  readonly workflow?: WorkflowTestApi | undefined;
  /**
   * チャット画面（design.md §9.5 / §14.4）の統合テスト専用の口。`workflow` と同じく
   * `AGENT_SESSIONS_INTEGRATION_TEST=1` が立っているときだけ実体が入る（Issue #186）。
   */
  readonly chat?: ChatTestApi | undefined;
}

/**
 * 統合テストからチャット画面を動かすための口（Issue #186）。
 *
 * 実VSCode上でCLI（codex / claude）を起動することはできないため、**CLIとの境界だけ**を
 * フェイクへ差し替える。ワークフロー（`WorkflowTestApi`）が `TaskSessionHost` を差し替える
 * のに対し、こちらはもう1段下（Codexは`app-server`との接続、Claude Codeはプロセスの起動）を
 * 差し替える。会話の組み立て・承認の往復・状態遷移・パネルの復元は実物を通る。
 */
export interface ChatTestApi {
  /**
   * Codex画面が使う `app-server` との接続を差し替える。`undefined` で実物へ戻る。
   *
   * 引数のファクトリは、`ChatViewManager` が実物へ渡しているのと同じ通知・要求のハンドラを
   * 受け取る。フェイクはここへ通知（`item/*` など）や承認要求を流し込める。
   */
  setCodexConnection(
    factory:
      | ((
          onNotification: NotificationHandler,
          onServerRequest: ServerRequestHandler,
        ) => AppServerConnectionPort)
      | undefined,
  ): void;
  /**
   * Claude Code画面が使う `claude` プロセスの起動を差し替える。`undefined` で実物へ戻る。
   *
   * stream-json の組み立てとcontrol protocolの往復は実物（`ClaudeStreamSession`）を通るため、
   * 送っている中身と順序をフェイク側で観測できる。
   */
  setClaudeSpawn(spawn: ClaudeSpawnPort | undefined): void;
  /**
   * 統合テスト専用: 指定したスレッドのCodex画面へ、webviewから届いたふりをした
   * メッセージを流し込む（Issue #187、`ChatViewManager.simulateWebviewMessage` 参照）。
   * 承認カードの決定・発言の送信・分岐など、本来はwebview内のクリックでしか起こせない
   * 操作を、実VSCode上でも駆動するための入口。
   */
  simulateCodexWebviewMessage(threadId: string, message: unknown): Promise<void>;
  /**
   * 統合テスト専用: 指定したセッションのClaude Code画面へ、webviewから届いたふりをした
   * メッセージを流し込む（Issue #188、`ClaudeChatViewManager.simulateWebviewMessage` 参照）。
   * `simulateCodexWebviewMessage` のClaude Code版で、考え方は同じ。
   */
  simulateClaudeWebviewMessage(sessionId: string, message: unknown): Promise<void>;
}

/**
 * 統合テストからワークフローを動かすための口（Issue #158）。
 *
 * 実VSCode上でCLI（codex / claude）を起動することはできない（`test/integration/fixtures/setup.mjs`
 * が実行ファイルパスを存在しないパスへ固定している）。CLIとの境界は `TaskSessionHost` の
 * `openTaskSession` 1メソッドだけなので、**そこだけ**をフェイクへ差し替え、worktreeの作成・
 * スケジューリング・状態遷移・ワークフローView・workspaceStateへの保存は実物を通す。
 */
export interface WorkflowTestApi {
  readonly runner: WorkflowRunner;
  /**
   * `provider` のタスクセッションの開き方を差し替える。`undefined` を渡すと実物
   * （`ChatViewManager` / `ClaudeChatViewManager`）へ戻る。
   */
  setTaskSessionHost(provider: Provider, host: TaskSessionHost | undefined): void;
  /**
   * PR/MRまわり（design.md §16.18）の差し替え（Issue #169・#172）。`gh` / `glab` の
   * 実行と、その前提の判定に使う設定を差し替える。**渡した項目だけ**が差し替わり、
   * 省略した項目は実物のまま（`{}` や `undefined` を渡すと全て実物へ戻る）。
   *
   * `git` も差し替えられるが、これは**実gitへ委譲しつつ呼び出しを記録する**ための口で
   * （Issue #172。design.md §16.18「作る順序」はpushとPR/MR作成の順序なので、CLIの記録
   * だけでは順序を確かめられない）、gitの動作そのものを置き換える用途ではない。
   */
  setForgeOverrides(overrides: ForgeOverrides | undefined): void;
}

/**
 * `WorkflowTestApi.setForgeOverrides` が受け取る差し替え。`WorkflowRunnerForgeDeps` の
 * うち、統合テストが実物と入れ替えたい3つだけを任意項目として持つ。
 */
export interface ForgeOverrides {
  cli?: CliCommandRunner;
  cliAvailability?: CliAvailabilityPort;
  readConfig?: () => {
    host: ForgeHostConfig;
    pullRequest: PullRequestLayerConfig;
    finalMerge: FinalMergeConfig;
    branchNaming: BranchNaming;
    draftPullRequest: boolean;
    createTaskIssue: boolean;
    reviewTaskPullRequest: boolean;
  };
  /**
   * `WorkflowRunner` が使うgitコマンドの実行（`WorkflowRunnerDeps.git`）。forgeまわり
   * だけでなくworktreeの作成・統合のマージも同じポートを通るため、渡すものは実gitへ
   * 委譲する実装であることが前提（Issue #172のテストは記録のためだけに使う）。
   */
  git?: GitCommandRunner;
}

/**
 * 統合テスト用の差し替えを受け付けるかどうか。`.vscode-test.mjs` の `env` で立てる。
 * 立っていなければ `activate` は `workflow` を返さず、差し替えの経路そのものが無くなる。
 */
function isIntegrationTestMode(): boolean {
  return process.env.AGENT_SESSIONS_INTEGRATION_TEST === '1';
}

export function activate(context: vscode.ExtensionContext): ExtensionTestApi {
  const channel = vscode.window.createOutputChannel('Agent Sessions');
  const channelLog = createLogger(channel);
  const chatUsage = new WindowChatUsage();
  const chatUsageListener: { notify?: () => void } = {};
  const log: Logger = {
    ...channelLog,
    info: (message) => {
      channelLog.info(message);
      if (chatUsage.record(message)) {
        chatUsageListener.notify?.();
      }
    },
  };
  context.subscriptions.push(channel);
  // 短命CLIの呼び出し元ごとの回数と所要時間（Issue #1807）
  configureHeadlessCliLog((message) => log.info(message));
  context.subscriptions.push({ dispose: () => configureHeadlessCliLog(undefined) });
  // 短命CLIの同時実行をウィンドウの間でも1本に絞る（Issue #1912）
  configureHeadlessCliSharedDir(context.globalStorageUri.fsPath, (message) => log.warn(message));
  context.subscriptions.push({ dispose: () => configureHeadlessCliSharedDir(undefined) });

  // 通知音の音源置き場を覚えさせる（issue #1242）。`resources/`配下のWAVを鳴らすため、
  // 拡張機能のインストール先が要る
  initNotificationSounds(context.extensionUri, log);

  // 自動接続のMCPの中継を、更新で消えない場所へ複製しておく（Issue #2772）
  try {
    prepareOnDemandMcpRelay(context.globalStorageUri.fsPath);
  } catch (error) {
    log.warn(
      `自動接続のMCPの中継を複製できませんでした: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // 拡張機能が管理するskillを、起動するCLIへそのセッションだけ読み込ませる（Issue #1820）。
  // ホームのskillディレクトリには書き込まない。会話・一覧取得の経路は多いため、ここで1回
  // 配線して各経路から引かせる。ヘッドレス実行（`loop/headlessCli.ts`）には渡さない
  const skillLayout = {
    bundledRoot: vscode.Uri.joinPath(context.extensionUri, 'resources', 'skills-plugin').fsPath,
    userRoot: path.join(context.globalStorageUri.fsPath, 'skills-plugin'),
  };
  configureExtensionSkillRoots(() =>
    resolvePluginRoots(
      skillLayout,
      vscode.workspace.getConfiguration('agent').get<boolean>('bundledSkills.enabled', true),
    ),
  );
  const userSkills = new UserSkillStore(skillLayout.userRoot);

  // 前回の異常終了で残ったレビュー材料を回収する（Issue #926 E）。十分に古いものだけを
  // 消すので、別ウィンドウで使用中のものは巻き込まない。起動を待たせる必要は無い
  void removeStaleReviewBundles(defaultReviewBundleRoot(), Date.now(), undefined, log);

  // ロードマップ実行（Issue #1465）の廃止（Issue #1623）。残っている保存データ
  // （`workspaceState`の2キーと専有権ファイル）を消す。起動を待たせる必要は無い
  void purgeRoadmapRunSavedData(context.workspaceState, context.globalStorageUri.fsPath, log);

  // プログラム機能（複数runを束ねる層）の廃止（Issue #1679）。残っている保存データ
  // （`workspaceState`の1キー）を消す。起動を待たせる必要は無い
  void purgeLegacyProgramState(context.workspaceState, log);

  const home = resolveCodexHome(readConfig().codexHome, nodeLocatorDeps);
  const paths = codexPaths(home);
  log.info(`CODEX_HOME=${home}`);

  const cache = new InMemoryMetaCache(
    context.globalState.get<Record<string, SessionMeta>>(META_CACHE_KEY) ?? {},
  );
  const store = new SessionStore(nodeFileSystem, paths, cache);
  // 会話ごとのアカウントのプロファイル（Issue #2427）。保存先は既定のホームの下
  const codexProfiles = new CodexProfileStore(home);
  // 一覧のツールチップに出す名前。履歴を読むたびに索引から引き直す
  const codexProfileNames = new Map<string, string>();
  store.attachProfileHomes(
    async () => {
      const profiles = await codexProfiles.list();
      codexProfileNames.clear();
      for (const p of profiles) codexProfileNames.set(p.id, p.name);
      return profiles.map((p) => ({ id: p.id, homeDir: p.homeDir }));
    },
    (message) => log.warn(message),
  );
  // 会話の持ち主のプロファイルのホーム。プロファイルの会話を既定のホームで操作しない
  const profileHomeOfThread = async (threadId: string): Promise<string | undefined> => {
    const owner = await store.ownerOf(threadId);
    return owner === undefined ? undefined : codexProfiles.dirFor(owner);
  };

  const claudeHome = resolveClaudeHome(readClaudeConfig().configDir, nodeLocatorDeps);
  const claudeDirs = claudePaths(claudeHome);
  log.info(`CLAUDE_CONFIG_DIR=${claudeHome}`);
  // 人が付け直したセッション名（issue #199）。セッションidはワークスペースをまたいでも
  // 一意なため、ワークスペース別にしない。globalStateは全ウィンドウへ配信されるので、
  // 保存先は`globalStorageUri`配下のファイル（Issue #2006）
  const claudeSessionNames = new ClaudeSessionNameStore(
    claudeSessionNamesFilePath(context.globalStorageUri.fsPath),
    context.globalState,
    (error) => log.warn(`セッション名の移行に失敗しました（次回起動で再試行）: ${String(error)}`),
  );
  const claudeStore = new ClaudeSessionStore(
    nodeFileSystem,
    claudeDirs,
    claudeSessionNames,
    // 索引の保存先はウィンドウ間で配信されない`globalStorageUri`配下のファイル
    // （Issue #1460）。旧globalStateからの移行は`ClaudeSessionIndex`が起動をブロックせず行う
    new ClaudeSessionIndex(
      claudeSessionIndexFilePath(context.globalStorageUri.fsPath),
      context.globalState,
    ),
  );

  const codex = new CodexProvider(store);
  const claude = new ClaudeProvider(claudeStore);
  const providers = new ProviderRegistry([codex, claude]);
  /** Codex固有の機能（app-server・設定パネル・破壊操作）が使う実行ファイル。 */
  const codexPath = createExecutablePathResolver(codex, log);

  const activity = new ActivityLogger(
    nodeActivityAppender,
    () => {
      const config = readActivityLogConfig();
      return {
        enabled: config.enabled,
        dir: resolveBufferDir(config.dir, process.env, nodeLocatorDeps.homedir()),
      };
    },
    nodeClock,
  );
  const recordActivity = (request: ActivityRequest): void => {
    void activity.record(request);
  };

  /** Claude Code固有の機能（設定パネル・モデル一覧）が使う実行ファイル。 */
  const claudePath = createExecutablePathResolver(claude, log);

  // 単発の問い合わせ（fork・モデル一覧・エージェント一覧・MCP一覧・hooks一覧・ログイン状態）に
  // 使う。会話用の接続とは別プロセス
  // 起動のたびに設定`codexHome`を読む。空なら従来どおり拡張ホストの環境を継承する（Issue #2427）
  const codexEnv = (): NodeJS.ProcessEnv | undefined =>
    codexSpawnEnv({ configuredHome: readConfig().codexHome });
  configureHeadlessCliCodexEnv(codexEnv);
  const codexArgs = (): readonly string[] => readConfig().codex.additionalArgs;
  const appServer = new AppServerClient(codexPath, log, undefined, undefined, codexEnv, codexArgs);
  // 履歴の取得はまずthread/listを試し、空か失敗ならファイル読みへ退避する（issue #45）。
  // storeの構築時点ではcodexPath（codexの解決結果）がまだ無いため、appServerを作った
  // ここで事後に配線する
  store.attachThreadList((limit, archivedSessionsDir, consumePage) =>
    appServer.listThreads(limit, archivedSessionsDir, consumePage),
  );
  store.attachPersistedThreadLookup((threadId, profileId) =>
    appServer.hasPersistedThread(
      threadId,
      profileId === undefined ? undefined : codexProfiles.dirFor(profileId),
    ),
  );
  // プロファイルの会話は、持ち主のホームのapp-serverへ名前を書く（既定のホームには無いスレッド）
  store.attachThreadNameSetter(async (threadId, name) => {
    const owner = await store.ownerOf(threadId);
    return appServer.setThreadName(
      threadId,
      name,
      owner === undefined ? undefined : codexProfiles.dirFor(owner),
    );
  });
  const claudeModels = new ClaudeModelProbe(claudePath, log);
  const claudeAgents = new ClaudeAgentProbe(claudePath, log);
  const claudeMcp = new ClaudeMcpProbe(claudePath, log);
  const claudeHooks = new ClaudeHooksProbe(claudePath, log);
  const claudeSkills = new ClaudeSkillsProbe(claudePath, log, claudeHome);
  const claudeAuth = new ClaudeAuthProbe(claudePath, log);
  // ログイン/ログアウトの実行はCLIサブコマンドへ委譲する（issue #29、accountActions.ts参照）
  const codexAccountActions = new CodexAccountActions(
    nodeAccountCommandRunner,
    codexPath,
    codexEnv,
  );
  const claudeAuthActions = new ClaudeAuthActions(nodeAccountCommandRunner, claudePath);
  // 会話ごとに使うClaudeアカウント（プロファイル。Issue #2427）
  // 既定のアカウントの`.claude.json`も渡し、既定と同じアカウントをプロファイルへ入れさせない
  const claudeProfileStore = new ClaudeProfileStore(
    claudeHome,
    resolveClaudeGlobalConfig(claudeHome, nodeLocatorDeps),
  );
  // plugins/appsの一覧・操作（issue #32、design.md §14.20）
  const claudePlugins = new ClaudePluginsProbe(claudePath, log);
  const claudePluginActions = new ClaudePluginActions(nodeAccountCommandRunner, claudePath);

  // 会話ごとの実行先とアカウントの表示（Issue #2403）。アカウントはこの拡張ホストの実行環境で読んだもの
  // なので、別の実行環境の会話には使わない。認証の更新で世代を進め、古い読み取りの応答は捨てる
  const identity = new IdentityResolver();
  const hostEnvironmentId = vscode.env.remoteName ?? 'local';
  const republishConversations = (): void => {
    for (const manager of [missionControl, ...webMissionControls]) manager.conversations.publish();
  };
  const trackAccount =
    (provider: SessionProvider, read: () => Promise<AccountSnapshot>) =>
    (): Promise<AccountSnapshot> =>
      identity.track(provider, hostEnvironmentId, read, Date.now, republishConversations);
  const readCodexAccount = trackAccount('codex', () => appServer.readAccount());
  const readClaudeAccount = trackAccount('claude', () => claudeAuth.read());
  // 認証を変える操作の前後で世代を進め、終わったら読み直す（失敗しても旧アカウントを残さない）
  const aroundAuth = <T>(
    provider: SessionProvider,
    reread: () => Promise<AccountSnapshot>,
    action: () => Promise<T>,
  ): Promise<T> =>
    identity
      .around(provider, hostEnvironmentId, action, republishConversations)
      .finally(() => void reread().catch(() => undefined));
  const settings = new SettingsProvider(
    nodeFileSystem,
    paths.modelsCache,
    paths.configToml,
    `${claudeDirs.home}/settings.json`,
    () => appServer.listModels(),
    () => claudeModels.read(),
    () => claudeAgents.read(),
    () => appServer.listMcpServers(),
    () => claudeMcp.read(),
    (name, enabled) => appServer.setMcpServerEnabled(name, enabled),
    (name, enabled) => claudeMcp.toggle(name, enabled),
    // hooks/list はcwdを渡さないと単発起動時のセッション既定に委ねる形になるため、
    // ワークスペースフォルダを明示する（issue #28、`hooksStatus.ts` のコメント参照）
    () => appServer.listHooks(workspaceFolderPaths()),
    () => claudeHooks.read(),
    (key, currentHash) => appServer.setHookTrusted(key, currentHash),
    // skills/list もcwdを渡さないと単発起動時のセッション既定に委ねる形になるため、
    // hooks/list と同じくワークスペースフォルダを明示する（issue #35、design.md TP-56）
    () => appServer.listSkills(workspaceFolderPaths()),
    () => claudeSkills.read(),
    (path, enabled) => appServer.setSkillEnabled(path, enabled),
    readCodexAccount,
    readClaudeAccount,
    () => aroundAuth('codex', readCodexAccount, () => codexAccountActions.logout()),
    () => aroundAuth('claude', readClaudeAccount, () => claudeAuthActions.logout()),
    (apiKey) =>
      aroundAuth('codex', readCodexAccount, () => codexAccountActions.loginWithApiKey(apiKey)),
    () => appServer.listPlugins(),
    () => claudePlugins.read(),
    (pluginName, marketplace) => appServer.installPlugin(pluginName, marketplace),
    (pluginId) => appServer.uninstallPlugin(pluginId),
    (id, scope, enabled) =>
      enabled ? claudePluginActions.enable(id, scope) : claudePluginActions.disable(id, scope),
    (spec, scope) => claudePluginActions.install(spec, scope),
    (id, scope) => claudePluginActions.uninstall(id, scope),
    () => appServer.listApps(),
    // インポート候補の検出もcwdを渡さないと単発起動時のセッション既定に委ねる形になるため、
    // hooks/skillsと同じくワークスペースフォルダを明示する（issue #36、design.md TP-57）
    () => appServer.detectImportCandidates(workspaceFolderPaths()),
    () => appServer.readImportHistories(),
    (items) => appServer.runImport(items),
    log,
  );
  // Codexの系統名（`luna`など）を起動の直前に最新の版へ解決する（Issue #2923）
  configureCodexModelSource({
    list: () => settings.codexModelCandidates(),
    warn: (message) => log.warn(message),
  });
  context.subscriptions.push({ dispose: () => configureCodexModelSource(undefined) });
  // オーケストレータ（design.md §16）。`chat` / `claudeChat` は `WorkflowRunner` の
  // hostsとして要るため先に作れないが、`WorkflowRunner` は「このスレッドはタスク管理下か」を
  // `chat` / `claudeChat` へ答える口（`isTaskManagedThread`）を要求する（design.md §16.10の7）。
  // 循環しているため、書き換え可能な箱（`workflowRunnerRef`）を先に用意してクロージャに
  // 渡し、`WorkflowRunner` を実際に作った後で埋める
  // （レビュー指摘: critical 1。以前はこの口が一切結線されておらず、リロード後に
  // worktreeで走っていたタスクのタブが汎用復元へ拾われ、ワークスペース直下のcwdで
  // セッションが復活していた）。`workflowRunnerRef` 自体は再代入しないため `const`。
  const workflowRunnerRef: { current: WorkflowRunner | undefined } = { current: undefined };
  // オーケストレータモード（Issue #1505）の工程セッションとOrchestratorセッションも同じ口で
  // 答える（Issue #1491）。汎用復元に拾わせると、入力を閉じていたタブが通常のチャットとして
  // worktreeで戻るため
  const taskRunStore = new TaskRunStore(context.workspaceState, (message) => log.warn(message));
  const isTaskManagedThread = (id: string): boolean =>
    (workflowRunnerRef.current?.isTaskManagedSessionId(id) ?? false) ||
    taskRunStore.hasSessionRef(id);

  // 設定パネルを開かずCodex画面だけ使う場合でも選択肢が揃うよう、起動時に読む
  void settings.load();
  // `@` のファイル候補。両方の画面で同じ一覧とキャッシュを使う
  const mentions = new FileMentionCatalog(nodeFileScan);

  // Codex画面の統合テスト（Issue #186）。`app-server` との接続を差し替えるための包み。
  // `ChatViewManager` は構築時に接続を1つ作るため、`activate()` が終わってから差し替える
  // には、常に間へ1枚挟んでおく必要がある。差し替えが無ければ実物へそのまま委譲するので、
  // 本番の経路は包みが無かったときと変わらない（`forgeOverrides` と同じ設計判断）。
  const chatConnectionOverride: { port?: AppServerConnectionPort } = {};
  let chatConnectionHandlers:
    { onNotification: NotificationHandler; onServerRequest: ServerRequestHandler } | undefined;
  /** Claude Code画面のプロセス起動の差し替え（Issue #186）。空なら実物が起動する。 */
  const claudeSpawnOverride: { spawn?: ClaudeSpawnPort } = {};

  // 設定パネル。Codex画面のインポートボタン（issue #227、下の`chat`構築）がパネルを
  // 表示してセクションを展開する経路（`revealSection`）を使うため、`chat`より先に
  // 構築しておく（以前はセッション一覧まわりの構築の後段でまとめて作っていた）
  // 複数アカウントの切り替え（Issue #1921）。保存先は検証スクリプトと共通の `<claudeHome>/accounts/`
  const claudeAccounts: ClaudeAccountDeps = {
    store: new ClaudeAccountStore(
      claudeHome,
      createProfileIdentifier((message) => log.warn(message)),
      resolveClaudeGlobalConfig(claudeHome, nodeLocatorDeps),
    ),
    // 手動の切り替えでも、自動の切り替えと同じく前後の両アカウントを取り直す（Issue #1955）。
    // 切り替えの操作は`accountAutoSwitcher`の構築後にしか来ない
    beforeSwitch: async () => accountAutoSwitcher.measureBeforeSwitch(),
    onSwitched: async () => accountAutoSwitcher.measureAfterSwitch(),
  };
  const antigravity = new AntigravityChats(context, log);
  const panel = new ControlPanelViewProvider(
    settings,
    log,
    (context.extension.packageJSON as { version?: string }).version,
    userSkills,
    claudeAccounts,
    antigravity,
    () => {
      const configured = readConfig().codexHome.trim();
      return configured === '' ? undefined : configured;
    },
  );
  antigravity.onMcpChanged = () => panel.refreshAgyMcp();
  antigravity.showAccount = async () => {
    await vscode.commands.executeCommand('codex.controlPanel.focus');
    panel.revealSection('agyAccount');
  };
  let mcpFolder = currentWorkspaceFolder()?.uri.toString();
  const refreshMcpFolder = () => {
    const folder = currentWorkspaceFolder()?.uri.toString();
    if (folder !== mcpFolder) {
      mcpFolder = folder;
      panel.refreshAgyMcp();
    }
  };
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ControlPanelViewProvider.viewType, panel),
    vscode.window.onDidChangeActiveTextEditor(refreshMcpFolder),
    vscode.workspace.onDidChangeWorkspaceFolders(refreshMcpFolder),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme === 'file' && doc.uri.path.endsWith('/mcp_config.json'))
        panel.refreshAgyMcp();
    }),
  );
  const sessionModelSettings = new SessionModelSettingsStore(
    sessionModelSettingsFilePath(context.globalStorageUri.fsPath),
    context.globalState,
    (error) => log.warn(`モデル設定の移行に失敗しました（次回起動で再試行）: ${String(error)}`),
  );
  // お気に入り（Issue #1366）。履歴ツリー・お気に入りツリー・チャット画面の3箇所から
  // 参照するため、それらより前に生成する
  const pinnedSessions = new PinnedSessionStore(context.globalState);
  // 手で名前を変えたセッションの印（Issue #1426）。両画面で同じ保存先を使う
  const manuallyNamedSessions = new ManuallyNamedSessionStore(context.globalState);

  const chat = new ChatViewManager(
    codexPath,
    settings,
    home,
    nodeFileSystem,
    mentions,
    log,
    (activity) => recordActivity({ ...activity, source: 'codex' }),
    isTaskManagedThread,
    // インポートボタン（issue #227、design.md §14.42）。機能の実体は設定パネル側
    // （issue #36）にあるため、二重実装せずパネルを表示してセクションを展開するだけに
    // する（`codex.showUsage`コマンドと同じ、`codex.controlPanel.focus`で先に開く順序）
    async () => {
      await vscode.commands.executeCommand('codex.controlPanel.focus');
      panel.revealSection('codexImport');
    },
    (onNotification, onServerRequest, onDisconnect, profileHome) => {
      if (profileHome !== undefined) {
        // プロファイルの接続は`CODEX_HOME`を向け、認証の環境変数を外す（Issue #2427）。
        // テスト用の差し替えは既定の接続だけに効く
        return new AppServerConnection(
          codexPath,
          log,
          onNotification,
          onServerRequest,
          onDisconnect,
          undefined,
          () => withLoopbackNoProxy(codexSpawnEnv({ profileHome })),
          codexArgs,
        );
      }
      chatConnectionHandlers = { onNotification, onServerRequest };
      const real = new AppServerConnection(
        codexPath,
        log,
        onNotification,
        onServerRequest,
        onDisconnect,
        undefined,
        () => withLoopbackNoProxy(codexEnv()),
        codexArgs,
      );
      return {
        get pid() {
          return (chatConnectionOverride.port ?? real).pid;
        },
        get processIdentity() {
          return (chatConnectionOverride.port ?? real).processIdentity;
        },
        get launchArgs() {
          return (chatConnectionOverride.port ?? real).launchArgs;
        },
        ensureStarted: () => (chatConnectionOverride.port ?? real).ensureStarted(),
        request: (method, params) => (chatConnectionOverride.port ?? real).request(method, params),
        dispose: () => {
          real.dispose();
          chatConnectionOverride.port?.dispose();
        },
      };
    },
    store,
    sessionModelSettings,
    // 引き継ぎのポインタファイル（Issue #1079）の置き場所。リポジトリ外に置く
    context.globalStorageUri.fsPath,
    pinnedSessions,
    { marks: manuallyNamedSessions },
    context.workspaceState,
    // 会話ごとのアカウントのプロファイル（Issue #2427）。持ち主はrolloutの置き場所で決める
    { store: codexProfiles, ownerOf: (threadId) => store.ownerOf(threadId) },
  );
  context.subscriptions.push(chat);

  // 待機中のアカウントの使用率の計測（Issue #1943）。前回の計測の途中で拡張が落ちると、
  // 一時ディレクトリに認証の写しが残るので、起動時に消す
  const standbyUsage = new StandbyUsageProbe(
    claudeAccounts.store,
    claudePath,
    log,
    readClaudeStandbyUsageProbeEnabled,
  );
  void claudeAccounts.store
    .cleanupProbeDirs()
    .catch((e: unknown) => ({
      ok: false as const,
      reason: e instanceof Error ? e.message : String(e),
    }))
    .then((result) => {
      if (!result.ok) {
        log.warn(
          `待機中のアカウントの計測に使った一時ディレクトリを消せませんでした: ${result.reason}`,
        );
      } else if (result.warning !== undefined) {
        log.warn(result.warning);
      }
    });
  // 使用率に応じたアカウントの自動切り替え（Issue #1924）。切り替え後のCLIの入れ直しは
  // `claudeChat`の構築後でなければ呼べないため、呼び出し時に読み直す
  const accountAutoSwitcher = new AccountAutoSwitcher({
    probeStandby: (id, nowMs) => standbyUsage.probeAccount(id, nowMs),
    pollStandby: (nowMs) => standbyUsage.probeOne(nowMs),
    probeLive: (): Promise<void> => claudeChat.refreshUsageNow(),
    onUsageChanged: (): Promise<void> => panel.refreshClaudeAccounts(),
    store: claudeAccounts.store,
    config: readClaudeAutoSwitchConfig,
    notify: (message) => void vscode.window.showInformationMessage(message),
    onSwitched: async () => {
      await claudeChat.restartIdleSessions();
      await panel.refresh();
    },
    warn: (message) => log.warn(message),
  });
  registerDiagnosticDraft(context, chat);
  const claudeChat = new ClaudeChatViewManager(
    claudePath,
    nodeFileSystem,
    mentions,
    claudeHome,
    claudeStore,
    settings,
    log,
    (activity) => recordActivity({ ...activity, source: 'claude-code' }),
    (usage) => usageBar.updateClaude(usage),
    isTaskManagedThread,
    // Claude Code画面の統合テスト（Issue #186）。セッションを作るたびに読み直すため、
    // `activate()` が終わった後からでも差し替えられる。
    () => claudeSpawnOverride.spawn,
    sessionModelSettings,
    // 引き継ぎのポインタファイル（Issue #1079）の置き場所。リポジトリ外に置く
    context.globalStorageUri.fsPath,
    pinnedSessions,
    { marks: manuallyNamedSessions },
    accountAutoSwitcher,
    // 5時間枠と週次の使用率とリセット時刻（Issue #2174）。ステータスバーの表示には使わない
    (probed) => usageBar.updateClaudeSlots(probed),
    // 最初のresult前の分岐の保存先（Issue #2209）
    context.workspaceState,
    context.workspaceState,
  );
  context.subscriptions.push(claudeChat);
  // 担当CLIの交代（Issue #2428）。会話のタブを復元する前に渡し、担当を渡した会話へ送れないようにする
  const takeoverOwners = new TakeoverOwners(
    {
      get: () => context.workspaceState.get(TAKEOVER_OWNERS_KEY),
      update: (value) => context.workspaceState.update(TAKEOVER_OWNERS_KEY, value),
    },
    (error) => {
      log.warn(`担当CLIの交代の記録を保存できませんでした: ${String(error)}`);
      void vscode.window.showWarningMessage(
        '担当CLIの交代の記録を保存できませんでした。ウィンドウを再読み込みすると、担当を渡した会話にも送れるようになります。再読み込みの後は、元の会話へ指示を送らないでください。',
      );
    },
  );
  // 会話ごとのローカル推論（Issue #2422）。ローカルの会話の内容は、要約・判定の副次呼出しでも外部へ送らない
  const localInferenceSessions = new LocalInferenceSessionStore(
    localInferenceSessionsFilePath(context.globalStorageUri.fsPath),
  );
  if (localInferenceSessions.isUnreadable()) {
    log.warn(
      'ローカル推論の会話の記録を読めません。ローカルの会話を外部へ送らないよう、要約や判定などの補助機能を止めます',
    );
  }
  chat.setLocalInferenceSessions(localInferenceSessions);
  claudeChat.setLocalInferenceSessions(localInferenceSessions);
  antigravity.setLocalInferenceSessions(localInferenceSessions);
  /** Antigravityの会話の分岐元を読む。ローカルの会話は、DBの置き場所が会話ごとに違う。 */
  const readAntigravityForks = (sessionIds: readonly string[]) =>
    readForkParents(sessionIds, (id) =>
      antigravity.local ? antigravity.local.conversationsDirOf(id) : agyConversationsDir(),
    );
  antigravity.sessionRoots = new AgySessionRootStore(
    agySessionRootsDir(context.globalStorageUri.fsPath),
    (sessionId) => readAntigravityForks([sessionId]),
  );
  // 会話で最後に使ったモデルと実行モード（Issue #2882）
  const agySettingsPath = agySessionSettingsFilePath(context.globalStorageUri.fsPath);
  antigravity.sessionSettings = new AgySessionSettingStore(agySettingsPath);
  if (antigravity.sessionSettings.isUnreadable())
    log.warn(`Antigravityの会話ごとの設定を読めません。CLIの既定で開きます: ${agySettingsPath}`);
  // 会話ごとのモデルの自動選択（Issue #2426）
  const autoModel = {
    store: new AutoModelStore(autoModelFilePath(context.globalStorageUri.fsPath)),
    claudeUsedPercent: (): number | undefined => {
      const now = Date.now();
      return freshUsedPercent(
        buildMcUsage(usageBar.current(), now).claude,
        now,
        AUTO_MODEL_USAGE_MAX_AGE_MS,
      );
    },
  };
  // 会話の上部の帯に出す、前のセッションと世代番号（Issue #2742）
  const lineageOrigins: LineageOriginSources = {
    ...lineageOriginSources(context.globalStorageUri.fsPath),
    // 例外は「題名なし」に変えずに投げる。帯は題名の前まで分かった分を出し、後で読み直す
    title: async (provider, sessionId) => {
      const [found] = await (provider === 'claude' ? claudeStore : store).getSessions([sessionId]);
      return cleanLineageTitle(found?.threadName);
    },
  };
  const lineageOriginOf =
    (provider: 'codex' | 'claude'): LineageOriginReader =>
    (sessionId, onOrigin) =>
      readLineageOrigin(provider, sessionId, lineageOrigins, onOrigin).catch((e: unknown) => {
        log.warn(`前のセッションの記録を読めませんでした: ${String(e)}`);
        throw e;
      });
  chat.setLineageOriginReader(lineageOriginOf('codex'));
  claudeChat.setLineageOriginReader(lineageOriginOf('claude'));
  const reloadLineageOrigin = (provider: 'codex' | 'claude', sessionId: string): void =>
    (provider === 'codex' ? chat : claudeChat).reloadLineageOrigin(sessionId);
  const lowResourceSessions = new LowResourceSessionStore(context.globalState);
  chat.setLowResourceSessions(lowResourceSessions);
  claudeChat.setLowResourceSessions(lowResourceSessions);
  chat.setAutoModel(autoModel);
  claudeChat.setAutoModel(autoModel);
  antigravity.autoModelStore = autoModel.store;
  chat.setTakeoverOwners(takeoverOwners);
  claudeChat.setTakeoverOwners(takeoverOwners);
  antigravity.takeoverOwners = takeoverOwners;
  claudeChat.setProfileStore(claudeProfileStore);
  context.subscriptions.push(
    vscode.commands.registerCommand('claude.manageProfiles', () =>
      manageClaudeProfiles({
        store: claudeProfileStore,
        claudeHome,
        readAccount: (profile) => claudeAuth.read(profile),
        logout: (profile) => claudeAuthActions.logout(profile),
        claudePath,
        countOpenSessions: (profileId) => claudeChat.countOpenWithProfile(profileId),
        countUnfinishedRuns: (profileId) => taskRunStore.countUnfinishedWithProfile(profileId),
        onRemoved: (profileId) => claudeChat.forgetProfile(profileId),
      }),
    ),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('codex.manageProfiles', () =>
      manageCodexProfiles({
        store: codexProfiles,
        defaultHome: home,
        defaultCredentialsStore: async () => {
          try {
            return readCredentialsStore(
              await fsPromises.readFile(path.join(home, 'config.toml'), 'utf8'),
            );
          } catch (e) {
            // 無ければ既定（file）として扱う。読めない他の理由は追加を止めず、プロファイル側で固定される
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
            throw e;
          }
        },
        ensureLayout: (profileDir, defaultHome) =>
          ensureCodexProfileLayout(profileDir, defaultHome),
        // そのプロファイルのホームで実行する。既定のアカウントの環境には触れない
        logout: (profile) =>
          new CodexAccountActions(nodeAccountCommandRunner, codexPath, () =>
            codexSpawnEnv({ profileHome: profile.homeDir }),
          ).logout(),
        loginCommand: (profileHome) => codexLoginCommand(profileHome, codexPath()),
        readAllAccounts: () => chat.readAllProfileAccounts(),
        readDefaultAccount: () => chat.readDefaultAccount(),
        conversationCounts: () => chat.profileConversationCounts(),
        closeConnection: (profileId) => chat.closeProfileConnection(profileId),
        relogin: (profileId) => chat.reloginProfile(profileId),
      }),
    ),
  );
  const reportTarget = setupHtmlReport(context, home, chat, claudeChat, antigravity, taskRunStore);

  const workflowStore = new WorkflowRunStore(context.workspaceState);
  // 統合テスト（Issue #158）だけがここへフェイクを入れる。空のままなら常に実物へ委譲
  // するため、本番の経路は差し替え口が無かったときと変わらない。
  const taskSessionHostOverrides: Partial<Record<Provider, TaskSessionHost>> = {};
  const overridableHost = (provider: Provider, real: TaskSessionHost): TaskSessionHost => ({
    openTaskSession: (input) => (taskSessionHostOverrides[provider] ?? real).openTaskSession(input),
    closeHeldTaskPanels: (sessionIds) =>
      (taskSessionHostOverrides[provider] ?? real).closeHeldTaskPanels?.(sessionIds),
  });
  // PR/MRまわりの差し替え口（Issue #169・#172）。`gh` / `glab` の呼び出しと、その前提の
  // 判定に使う設定を統合テストから差し替えるためのもの。`taskSessionHostOverrides` と同じく
  // 空のままなら常に実物へ委譲するので、本番の経路は差し替え口が無かったときと変わらない。
  const forgeOverrides: ForgeOverrides = {};
  // セカンドオピニオン（Issue #894）は会話と同じCLIのセッションを開く（Issue #2923）。
  // 統合テストからの差し替えも効くよう`overridableHost`を通して注入する
  claudeChat.setSecondOpinionHost(overridableHost('claude', claudeChat));
  // もう一方のCLIへも聞けるように、互いの口を渡す（Issue #2925）
  claudeChat.setSecondOpinionPeerHost(overridableHost('codex', chat));
  chat.setSecondOpinionPeerHost(overridableHost('claude', claudeChat));
  // 新しい会話2つの議論（Issue #2622）。どちらの画面から始めても両方のCLIの会話を開くため、
  // ウィンドウに1つだけ作って両方へ渡す
  const debate = new DebateService({
    ui: debateUi,
    log,
    hosts: {
      codex: overridableHost('codex', chat),
      claude: overridableHost('claude', claudeChat),
    },
    readSettings: () => parseDebateSettings(readRawDebateSettings()),
    usableProviders: () =>
      new Set(
        [codex, claude]
          .filter((provider) => provider.locate().ok)
          .map((provider) => (provider === codex ? ('codex' as const) : ('claude' as const))),
      ),
    deepModels: {
      codex: roleDefaults('architect', 'codex').model,
      claude: roleDefaults('architect', 'claude').model,
    },
    isTrusted: () => vscode.workspace.isTrusted,
    mask: sanitizeForSharing,
    wrapRecord: wrapRecordAsData,
  });
  chat.setDebateService(debate);
  claudeChat.setDebateService(debate);
  context.subscriptions.push(debate);
  // 観点別の文書レビュー（Issue #2623）。議論と同じく両方の画面で1つを共有し、議論とは別に数える
  const docReview = new DocReviewService({
    ui: docReviewUi,
    log,
    hosts: {
      codex: overridableHost('codex', chat),
      claude: overridableHost('claude', claudeChat),
    },
    antigravity: {
      findProblem: (cwd) => antigravity.findReviewProblem(cwd),
      openSession: (input) => antigravity.openReview(input),
    },
    readSettings: () => parseDocReviewSettings(readRawDocReviewSettings()),
    usableProviders: () =>
      new Set(
        [codex, claude]
          .filter((provider) => provider.locate().ok)
          .map((provider) => (provider === codex ? ('codex' as const) : ('claude' as const))),
      ),
    deepModels: {
      codex: roleDefaults('architect', 'codex').model,
      claude: roleDefaults('architect', 'claude').model,
    },
    isTrusted: () => vscode.workspace.isTrusted,
    mask: sanitizeForSharing,
    wrapRecord: (record) => wrapRecordAsData(record, '文書レビューの報告'),
  });
  chat.setDocReviewService(docReview);
  claudeChat.setDocReviewService(docReview);
  context.subscriptions.push(docReview);
  // オーケストレータモードのタブは、ウィンドウを開き直したら閉じずに表示専用で預かる。
  // runの再開で同じ工程・Orchestratorを開き直すときに引き取らせる（Issue #1775）
  // 新しい世代のOrchestratorが開いている間は、前の世代のタブを預からずに閉じる（Issue #2225）
  const supersededSessions: SupersededSessionHolder = {};
  const holdsRestoredTaskPanel = createRestoredTaskPanelHold(supersededSessions, (id) =>
    taskRunStore.hasUnfinishedRunSessionRef(id),
  );
  chat.holdsRestoredTaskPanel = holdsRestoredTaskPanel;
  claudeChat.holdsRestoredTaskPanel = holdsRestoredTaskPanel;

  // 検証結果の来歴の保存先（Issue #1377）。複数ウィンドウで共有するため`globalStorageUri`
  // 配下に置く。ループのWorkerが会話中に実行したコマンドはチャット画面から、ワークフローの
  // タスクのものは`WorkflowRunner`から、信頼できない記録として残す（Issue #1379）。
  // 拡張機能自身が実行した`verify.commands`は、同じ保存先へ信頼できる記録として残す（Issue #1378）
  const verificationStore = new VerificationStore(context.globalStorageUri.fsPath, {
    homeDir: nodeLocatorDeps.homedir(),
    onError: (message) => log.warn(`[verification] ${message}`),
  });
  const loopCommandRecorder = new AgentReportedRecorder(verificationStore, {
    onError: (message) => log.warn(`[verification] ${message}`),
  });
  chat.setAgentReportedRecorder(loopCommandRecorder);
  claudeChat.setAgentReportedRecorder(loopCommandRecorder);
  // ループ終了表示の完了根拠（Issue #1380）。同じ保存先から読む
  chat.setCompletionEvidenceStore(verificationStore);
  claudeChat.setCompletionEvidenceStore(verificationStore);

  /**
   * エージェント向けのセッション宛の口（design.md §16.21、Issue #1274）。
   *
   * 実体は`SessionHub`一式を作り終えたところ（このあと）で入れる。`WorkflowRunner`の
   * ほうが先に組み立てられるため、ここでは入れ物だけ用意し、`messaging.sessionBridge`
   * には毎回`current`を読む関数を渡す。
   */
  const sessionBridgeHolder: { current: SessionBridgePort | undefined } = { current: undefined };
  // セッション間メッセージのつながり記録（Issue #2372）。失敗しても送受信は止めない
  const recordSessionLink = (event: SessionLinkEvent): void => {
    void recordMessageLink(context.globalStorageUri.fsPath, event);
  };
  // 起動時に1回、work-historyの引き継ぎの親子をつながり記録へ書き写す（冪等。Issue #2372）
  void backfillHandoffLinksFromWorkHistory(context.globalStorageUri.fsPath)
    .then((written) => {
      if (written === 0) return;
      chat.reloadLineageOrigin();
      claudeChat.reloadLineageOrigin();
    })
    .catch((error: unknown) => {
      log.warn(
        `引き継ぎの親子の書き写しに失敗しました: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  // worktreeの作成はワークフローとオーケストレータモードで同じ列に並べる
  const worktreeQueue = new WorktreeCreationQueue();
  // runをまたいで教訓を蓄積する仕組み（Issue #1599）。拡張機能全体で1インスタンスを
  // 共有し、workflow / taskRunの2種のオーケストレーターへ同じものを配る
  // （`onDidChange`購読者がワークフローViewだけに閉じないようにするため。`runNotes.ts`
  // の`RunNotesStore`のJSDoc参照）
  const runNotes = new RunNotesStore(nodeRunNotesFileSystem, {
    warn: (message) => log.warn(message),
  });
  // ワークフローのオーケストレーターの回答者判定（Issue #1708）が使うReflexの呼び出し口
  const answererJudgeDeps = (provider: 'codex' | 'claude'): ReflexJudgeDeps =>
    reflexJudgeDeps(
      provider,
      // オーケストレータの工程の判定で、特定の会話の内容は送らない
      'cloud',
      provider === 'claude' ? readClaudeConfig().executablePath : readConfig().executablePath,
      (message) => log.warn(`[workflow] ${message}`),
      undefined,
    );
  const logAnswererVerdict = (message: string): void => log.info(`[workflow] ${message}`);
  const workflowRunner = new WorkflowRunner({
    hosts: {
      codex: overridableHost('codex', chat),
      claude: overridableHost('claude', claudeChat),
    },
    worktreeQueue,
    // `verify.commands` の実行（Issue #1378）。Workspace Trustが有効で、runごとの確認で
    // 許可されたときだけ実行する
    verifyCommands: {
      isWorkspaceTrusted: () => vscode.workspace.isTrusted,
      confirm: confirmVerifyCommands,
      store: verificationStore,
    },
    git: {
      run: (args, cwd) => (forgeOverrides.git ?? nodeGitCommandRunner).run(args, cwd),
    },
    fs: nodeWorktreeFileSystem,
    filePort: nodeWorkflowFilePort,
    store: workflowStore,
    log,
    // `planWorkflowCommand`（#58）も同じ基準を使う。#52セキュリティ監査指摘の
    // クランプ入口を1つに保つのと同じ理由で、baselineの読み方も1箇所にまとめる
    readBaseline: readSafetyBaseline,
    // 送信本文の計測（Issue #1320）。既定は無効で、有効にしたときだけターンごとに1行
    // 出力パネルへ出す。記録ファイル（Codexのrollout・Claude Codeのtranscript）は
    // 実行契約が会話履歴に積み上がるかを数えるために読む
    promptMetrics: {
      enabled: readPromptMetricsEnabled,
      sessionFileDirs: {
        codex: [paths.sessions, paths.archivedSessions],
        claude: [claudeDirs.projects],
      },
    },
    // メッセージング用MCPツールの実利用率の計測（Issue #1324）。既定は無効で、有効にした
    // ときだけrunの終わりに接続ごとへ1行出力パネルへ出す。ツールの見え方は変えない
    toolUsageMetrics: {
      enabled: readToolUsageMetricsEnabled,
    },
    verificationStore,
    runNotes,
    // PR/MRの作成（design.md §16.18、Issue #105）。`agent.workflows.forge` は既定の
    // `auto`のままだと、`origin` remote・`gh`/`glab`の有無を実行のたびに確かめたうえで
    // 対応するホストへPR/MRを作る。前提が欠けていれば`runner.ts`側が警告のうえ
    // ローカルのマージだけへ倒す（`checkForgePrerequisites`。ワークフロー自体は止めない）
    forge: {
      cli: {
        run: (command, args, cwd, signal) =>
          (forgeOverrides.cli ?? nodeCliCommandRunner).run(command, args, cwd, signal),
      },
      cliAvailability: {
        isOnPath: (command) =>
          (forgeOverrides.cliAvailability ?? nodeCliAvailability).isOnPath(command),
      },
      fs: nodeForgeFileSystem,
      readConfig: () => {
        const c = readWorkflowsConfig();
        const actual = {
          host: c.forge,
          pullRequest: c.pullRequest,
          finalMerge: c.finalMerge,
          branchNaming: c.branchNaming,
          draftPullRequest: c.draftPullRequest,
          createTaskIssue: c.createTaskIssue,
          reviewTaskPullRequest: c.reviewTaskPullRequest,
        };
        return forgeOverrides.readConfig?.() ?? actual;
      },
    },
    // 疑似worktree（design.md §16.20、Issue #105）。gitの作業ツリーでないワークスペースで
    // `isolation: worktree`のタスクを走らせるときの隔離手段。`decideWorkingDirectory`の
    // `sharedFallback`から`resolveWorkingDirectory`が呼ぶ
    // ロードマップの更新（design.md §16.19、Issue #173）。runが終わったとき、`done`に
    // なったタスクに対応する項目のチェックを定義の`roadmap`が指すファイルへ書き戻す。
    roadmap: { fs: nodeRoadmapFileSystem },
    pseudoWorktree: {
      fs: nodePseudoWorktreeFileSystem,
      exclude: readWorkflowsConfig().pseudoWorktreeExclude,
    },
    // タスク間メッセージング（design.md §16.21、Issue #105・#123）。runごとにMCPサーバ
    // （HTTP。`messaging.ts`の`startHttpMcpTransport`のJSDoc参照）を立て、CLIの起動設定へ
    // 反映する配線・waitingReplyへの遷移は`src/view/`側と`runner.ts`で完結している
    // （`WorkflowRunnerMessagingDeps`のJSDoc参照）
    messaging: {
      startTransport: startHttpMcpTransport,
      readReplyTimeoutSec: () => readWorkflowsConfig().replyTimeoutSec,
      // 別ウィンドウを含むセッションへの宛先解決（design.md §16.21、Issue #1274）。
      // 実体はこの下で`SessionHub`一式を作り終えてから入る
      sessionBridge: () => sessionBridgeHolder.current,
      recordSessionLink,
    },
    // 衝突解決セッションの承認待ちアイドルタイムアウト（design.md §16.17「承認待ちの
    // アイドルタイムアウト」、Issue #413 PR5）。`messaging`（省略可能な機能）とは無関係に
    // 常に効かせるため、トップレベルへ配線する（`WorkflowRunnerDeps.readMergeApprovalTimeoutSec`
    // のJSDoc参照）
    readMergeApprovalTimeoutSec: () => readWorkflowsConfig().mergeApprovalTimeoutSec,
    // 通常タスクの承認待ちアイドルタイムアウト（design.md §16.39、Issue #579）。
    // `readMergeApprovalTimeoutSec`とは別のキーを読む（`mergeApprovalTimeoutSec`は
    // 衝突解決セッション専用）。`messaging`（省略可能な機能）とは無関係に常に効かせるため、
    // 同じくトップレベルへ配線する
    readTaskApprovalTimeoutSec: () => readWorkflowsConfig().taskApprovalTimeoutSec,
    // 残量対策の閾値（Issue #1273）。設定を変えたら次のターンから効くよう毎回読み直す
    readContextLowPercent: () => readWorkflowsConfig().contextLowPercent,
    // 最終マージの判断待ち（design.md §16.26、`finalMerge: orchestrator`）。オーケストレーターが
    // `decide_final_merge`で応答しない場合に自動的に`hold`へ倒すまでの秒数。`messaging`とは
    // 無関係に常に効かせるため、`readMergeApprovalTimeoutSec`と同じくトップレベルへ配線する
    readFinalMergeDecisionTimeoutSec: () => readWorkflowsConfig().finalMergeDecisionTimeoutSec,
    // CIの完了待ち・baseの取り込み直し（design.md §16.36、Issue #556）。`readMergeApprovalTimeoutSec`
    // と同じくトップレベルへ配線し、`performFinalMerge`が呼ぶたびに現在値を読み直す
    readCiWaitTimeoutSec: () => readWorkflowsConfig().ciWaitTimeoutSec,
    readCiUpdateBranchMaxRetries: () => readWorkflowsConfig().ciUpdateBranchMaxRetries,
    // レビューコメントの取得間隔（design.md §16.30、roadmap W5、Issue #339）。他のreadXxxと
    // 同じくトップレベルへ配線し、`finalizeForge`が呼ぶたびに現在値を読み直す
    readReviewCommentPollIntervalSec: () => readWorkflowsConfig().reviewCommentPollIntervalSec,
    // 変更ファイルの交差の実測（Issue #1469）。周期の開始時と判定のたびに現在値を読み直す
    readOverlapCheckIntervalSec: () => readWorkflowsConfig().overlapCheckIntervalSec,
    readOverlapIgnore: () => readWorkflowsConfig().overlapIgnore,
    readSplitSuggestThresholds: () => readWorkflowsConfig().splitSuggestThresholds,
    // ask_user（design.md §16.33、Issue #583）の呼び出し上限。他のreadXxxと同じく
    // トップレベルへ配線し、`buildOrchestratorControlPort`が呼ぶたびに現在値を読み直す
    readMaxAskUserPerRun: () => readWorkflowsConfig().maxAskUserPerRun,
    // 回答者判定（Issue #1708）。無効ならすべてユーザーへ回す。判定のたびに設定を読み直す
    // 判定結果は出力へ1行ずつ残す（Issue #1819）
    judgeAskUserAnswerer: async (provider, question) => {
      const settings = readAnswererJudgeConfig();
      return settings.enabled
        ? judgeQuestionAnswerer(
            answererJudgeDeps(provider),
            question,
            settings.threshold,
            logAnswererVerdict,
          )
        : ANSWERER_USER_FALLBACK;
    },
    judgeTurnEndAnswerer: async (provider, lastMessage) => {
      const settings = readAnswererJudgeConfig();
      return settings.enabled
        ? judgeTurnEndAnswerer(
            answererJudgeDeps(provider),
            lastMessage,
            settings.threshold,
            logAnswererVerdict,
          )
        : ANSWERER_USER_FALLBACK;
    },
    // 自動再開（design.md §16.35、roadmap W10、Issue #584）。他のreadXxxと同じく
    // トップレベルへ配線し、`restoreRunsForView`が呼ぶたびに現在値を読み直す
    readAutoResume: () => readWorkflowsConfig().autoResume,
    readMaxAutoResumeAttempts: () => readWorkflowsConfig().maxAutoResumeAttempts,
    // オーケストレーターの無応答判定と立て直しの上限（Issue #1513）。判定・立て直しのたびに
    // 現在値を読み直す
    readOrchestratorUnresponsiveSec: () => readWorkflowsConfig().orchestratorUnresponsiveSec,
    readMaxOrchestratorRespawns: () => readWorkflowsConfig().maxOrchestratorRespawns,
  });
  // isTaskManagedThreadのクロージャが参照する箱を埋める。以降の`workflowRunner`
  // （コマンド登録などで使う）はこの束縛を指し、常にWorkflowRunnerとして扱える
  workflowRunnerRef.current = workflowRunner;
  // 生成したDisposableは生成直後にcontext.subscriptionsへ登録する（規約）。
  // `WorkflowRunner.dispose()`はオーケストレーターセッションを解放する契約（design.md
  // §16.23「セッションの生成と寿命」）だが、ここで登録し忘れると拡張機能の終了時に
  // 一度も呼ばれない（Issue #363）。`dispose()`は複数回呼ばれても安全
  // （`disposeOrchestrator`が`live.orchestrator`をundefinedへ戻すため冪等）。
  context.subscriptions.push({ dispose: () => workflowRunner.dispose() });

  // このウィンドウ（拡張ホストの起動）の識別子。セッション統括（下の`sessionHubRootDir`）で使うため先に作る
  const windowId = generateWindowId();
  const unread = new UnreadNotifications(windowId);
  chat.unreadNotifications = unread;
  claudeChat.unreadNotifications = unread;
  antigravity.unreadNotifications = unread;
  context.subscriptions.push(
    vscode.commands.registerCommand('agent.attention.openUnread', () =>
      unread.openUnread(windowId),
    ),
  );
  // task runの質問をsession-hubへ公開する口（Issue #2135）。実体は`setupTaskRun`が入れる
  const taskRunPendingHolder: { current?: TaskRunPendingPort | undefined } = {};
  // Mission ControlのRunsタブ（Issue #2150）の口。実体は`setupTaskRun`が入れる
  const missionControlRunsHolder: { current?: McRunsPort | undefined } = {};

  // オーケストレータモード（Issue #1505）
  context.subscriptions.push(
    ...setupTaskRun({
      reportTarget,
      store: taskRunStore,
      // start_roadmap_orchestratorのprofile指定を、起動の直前に確かめ直す（Issue #2427）
      claudeProfileExists: async (id) => (await claudeProfileStore.get(id)) !== undefined,
      windowId,
      pendingPort: taskRunPendingHolder,
      missionControlRuns: missionControlRunsHolder,
      checklistState: context.workspaceState,
      // 失敗した実行回の会話へ戻る（Issue #2413）。工程はrunのエンジンのCLIで動く
      openFailedConversation: (target) =>
        openFailedConversation(
          {
            codex: {
              revealSession: (id) => chat.revealSession(id),
              resolveRecord: (id) => store.resolveRolloutPath(id),
              openThread: (id, title, cwd) => chat.openThread(id, title, cwd),
            },
            claude: {
              revealSession: (id) => claudeChat.revealSession(id),
              resolveRecord: (id) => claudeStore.resolveTranscriptPath(id),
              openThread: (id, title, cwd) => claudeChat.openThread(id, title, cwd),
            },
          },
          target,
          (message) => log.warn(`[task run] ${message}`),
        ),
      supersededSessions,
      globalStorageDir: context.globalStorageUri.fsPath,
      extensionVersion:
        (context.extension.packageJSON as { version?: string }).version ?? 'unknown',
      hosts: {
        codex: overridableHost('codex', chat),
        claude: overridableHost('claude', claudeChat),
      },
      worktreeQueue,
      git: { run: (args, cwd) => (forgeOverrides.git ?? nodeGitCommandRunner).run(args, cwd) },
      cli: {
        run: (command, args, cwd, signal) =>
          (forgeOverrides.cli ?? nodeCliCommandRunner).run(command, args, cwd, signal),
      },
      sessionConfig: (engine) => {
        const effective = buildEffectiveTaskConfig(
          {
            provider: engine,
            model: '',
            effort: '',
            approvalMode: '',
            sandbox: '',
            autoApprove: false,
          },
          readSafetyBaseline(),
        );
        return { config: effective.config, sandbox: effective.sandbox };
      },
      readBaseline: readSafetyBaseline,
      settings,
      log,
      runNotes,
      chatConversationHosts: [chat, claudeChat],
      extensionRepositoryUrl: (context.extension.packageJSON as { repository?: { url?: string } })
        .repository?.url,
      // 自律改善の予算（Issue #2084）。Claudeは稼働中のアカウントの週次の記録から見積もる。
      // Codexの週次は取る口がここに無いため分からない扱い（止めない）
      weeklyUsagePct: async (engine) => {
        if (engine !== 'claude') {
          return undefined;
        }
        const snapshot = await claudeAccounts.store.list();
        const weekly = snapshot.ok
          ? snapshot.accounts.find((a) => a.current)?.usage?.weekly
          : undefined;
        return weekly === undefined ? undefined : effectivePct(weekly, Date.now());
      },
      // ワークフローのrunの振り返り（Issue #2122）
      workflowRuns: {
        store: workflowStore,
        providers: (runId) =>
          workflowRunner.getSnapshot(runId)?.tasks.map((task) => task.provider) ?? [],
        limits: () => workflowRunLimits(readWorkflowsConfig().maxAutoResumeAttempts),
      },
    }),
  );

  // 教訓欄（Issue #1599）のワークスペースルート。表示中のワークフローrunの`repoRoot`に
  // 依存させず、全ワークスペースフォルダを呼ぶたびに解決する（`RunNotesViewPort`のJSDoc
  // 参照）。フォルダの増減でも欄を送り直すため、`onDidChange`にフォルダ変更を重ねる。
  // 同じパスが重なると同じ教訓・残件を二重に出すため、重複を除いてから返す（Issue #1613）
  const runNotesViewPort: RunNotesViewPort = {
    getWorkspaceRoots: () => [
      ...new Set((vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath)),
    ],
    listLessons: runNotes.listLessons.bind(runNotes),
    deleteLesson: runNotes.deleteLesson.bind(runNotes),
    listRemaining: runNotes.listRemaining.bind(runNotes),
    markRemainingDone: runNotes.markRemainingDone.bind(runNotes),
    onDidChange: (listener) => {
      const unsubscribe = runNotes.onDidChange(listener);
      const folderSubscription = vscode.workspace.onDidChangeWorkspaceFolders(() => listener());
      return () => {
        unsubscribe();
        folderSubscription.dispose();
      };
    },
  };

  // ワークフローView（#57）。`restoreRunsForView`がworkspaceStateのreconcileと
  // メモリ上への復元（design.md §16.11「リロード後の実行再開」）を両方行う
  const workflowView = new WorkflowViewManager(
    workflowRunner,
    log,
    createRoadmapViewPort(),
    // 完了根拠の列（Issue #1380）。上で作った唯一の保存先から読む
    verificationStore,
    // 教訓欄（Issue #1599）。workflow / taskRunの2種で共有する唯一のインスタンス
    runNotesViewPort,
  );
  context.subscriptions.push(workflowView);

  // ロードマップの分割runを自動で繋ぐ（Issue #1549）。直前のチャンクが`succeeded`で
  // 終わったら、同じ`batch`の次の`index`のYAMLを探して起動する。`onChanged`は状態が
  // 変わるたびに何度も呼ばれるため、1つのrunIdにつき一度しか処理しない
  // （`succeeded`と判定した直後、awaitより前に印を付けて二重起動を防ぐ）
  const roadmapChunkContinued = new Set<string>();
  context.subscriptions.push({
    dispose: workflowRunner.onChanged((runId) => {
      if (roadmapChunkContinued.has(runId)) {
        return;
      }
      const live = workflowRunner.listLive().find((run) => run.runId === runId);
      if (live === undefined || live.outcome !== 'succeeded') {
        return;
      }
      roadmapChunkContinued.add(runId);
      void continueNextRoadmapChunk(workflowRunner, workflowView, log, live.defPath);
    }),
  });

  // 要対応は会話とワークフローが既に持つ状態（承認待ちと、引き継ぎ元として残ったタブ。
  // Issue #1165）を横断表示する。ここでは状態を保存・更新しないため、元の画面で解決すれば
  // 次の更新で自然に消える。
  const reviewFeedbackStore = new ReviewFeedbackStore(context.workspaceState);
  const reviewDraftStore = new ReviewDraftStore(context.workspaceState);
  // 送信中のまま終了したまとまりは復元時に失敗になる。会話へ届いたかが分からないため
  // 下書きを自動では戻さず、利用者が会話を確かめてから戻すか破棄するかを選ぶ（Issue #2407）
  const resolveUncertainReviewBatch = (batchId: string, choice: string | undefined): void => {
    if (resolveUncertainBatch(reviewFeedbackStore, reviewDraftStore, batchId, choice)) {
      refreshAttention();
    }
  };
  const uncertainBatchMessage = (batchId: string): string => {
    const record = reviewFeedbackStore.list().find((r) => r.batchId === batchId);
    const count = reviewDraftStore.list().filter((d) => d.batchId === batchId).length;
    return `${record?.file ?? 'レビュー指摘'}への${count}件の指摘のまとまりは、送信中に終了しました。会話へ届いていないかを確かめてから選んでください`;
  };
  const restoredBatches = settleDraftBatches(reviewDraftStore.list(), reviewFeedbackStore.list());
  reviewDraftStore.settle(restoredBatches);
  for (const batchId of restoredBatches.uncertain) {
    void vscode.window
      .showWarningMessage(
        uncertainBatchMessage(batchId),
        REVIEW_BATCH_RESTORE_ACTION,
        REVIEW_BATCH_DROP_ACTION,
      )
      .then((choice) => resolveUncertainReviewBatch(batchId, choice));
  }
  // 待ち項目（Issue #2135）を最初に見た時刻。状態側に発生時刻が無いため、ここで覚える
  const pendingFirstSeen = new PendingFirstSeen();
  const attentionChats = (provider: 'codex' | 'claude') => {
    const manager = provider === 'codex' ? chat : claudeChat;
    return manager.managedSessions().map((session) => {
      const state = manager.getChatState(session.threadId);
      const pending =
        state === undefined
          ? undefined
          : buildChatPendingItems(
              state,
              {
                windowId,
                provider,
                threadId: session.threadId,
                cwd: session.cwd,
                handoffPending: false,
              },
              pendingFirstSeen,
            );
      return { ...session, provider, pending };
    });
  };
  const attention = new AttentionIndexProvider(() =>
    buildAttentionItems(
      [...attentionChats('codex'), ...attentionChats('claude')],
      workflowRunner.listLive().flatMap((run) => {
        const snapshot = workflowRunner.getSnapshot(run.runId);
        return snapshot === undefined ? [] : [snapshot];
      }),
      reviewFeedbackStore.list(),
    ),
  );
  const attentionView = vscode.window.createTreeView('agent.attention', {
    treeDataProvider: attention,
    showCollapseAll: false,
  });
  // キュー待ちの指摘は、待ち行列から消えたら送られたもの（利用者の取り消しは会話が記録する）、
  // 会話が閉じていたら失敗とする
  const reviewQueueStates: Readonly<
    Record<
      LocalReviewProvider,
      (threadId: string, queuedId: string | undefined) => ReconcileChatState | undefined
    >
  > = {
    codex: (threadId) => chat.getChatState(threadId),
    claude: (threadId) => claudeChat.getChatState(threadId),
    antigravity: (threadId, queuedId) => antigravity.reviewQueueState(threadId, queuedId),
  };
  const reconcileQueuedReviewFeedback = (): void => {
    for (const { id, to } of reconcileQueuedFeedback(
      reviewFeedbackStore.list(),
      (provider, threadId, queuedId) => reviewQueueStates[provider](threadId, queuedId),
    )) {
      const moved = reviewFeedbackStore.transition(id, to);
      // まとめて送った指摘が会話の終了で届かなかった場合は、下書きが送り直しの経路になる
      if (to === 'failed' && moved.batchId !== undefined) {
        reviewFeedbackStore.transition(id, 'discarded');
      }
    }
    // まとめて送った下書きは送信済みで消し、届かなかったものは下書きへ戻す（Issue #2407）
    reviewDraftStore.settle(
      settleDraftBatches(reviewDraftStore.list(), reviewFeedbackStore.list()),
    );
  };
  const refreshAttention = (): void => {
    attention.refresh();
    attentionView.badge = attentionBadge(attention.getChildren().length);
  };
  refreshAttention();

  // Diffを開いた会話と変更後側の行範囲を固定する。通常エディタやSCMが開いた別の
  // Diffへは送らず、送信先は都度、実行中の別会話から利用者が選ぶ。
  let localReviewContext:
    | {
        source: { provider: 'codex' | 'claude'; threadId: string; cwd: string | undefined };
        original: vscode.Uri;
        modified: vscode.Uri;
        after: string;
        changedLineRanges: readonly { start: number; end: number }[];
      }
    | undefined;
  // 送れなかった指摘はメモリ上に1件だけ持つ。永続化と一覧表示はA1（Issue #1381）の範囲。
  const pendingReviewFeedback = new PendingReviewFeedback<{ threadId: string; payload: string }>();
  const isActiveReviewDiff = (): boolean => {
    const editor = vscode.window.activeTextEditor;
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    return (
      localReviewContext !== undefined &&
      editor !== undefined &&
      tab?.input instanceof vscode.TabInputTextDiff &&
      tab.input.original.toString() === localReviewContext.original.toString() &&
      tab.input.modified.toString() === localReviewContext.modified.toString() &&
      editor.document.uri.toString() === localReviewContext.modified.toString()
    );
  };
  const refreshLocalReviewContext = (): void => {
    void vscode.commands.executeCommand(
      'setContext',
      'agent.localReviewActive',
      isActiveReviewDiff(),
    );
  };
  // 拡張機能が開いたDiffの変更後側で、保存済みかつ開いた時点のままの変更行を選んでいるか。
  // 1件送信と下書きへの追加で同じ条件を使う。
  const checkedReviewSelection = ():
    | {
        review: NonNullable<typeof localReviewContext>;
        editor: vscode.TextEditor;
        selectionEnd: number;
      }
    | undefined => {
    const review = localReviewContext;
    const editor = vscode.window.activeTextEditor;
    if (
      review === undefined ||
      editor === undefined ||
      editor.selection.isEmpty ||
      !isActiveReviewDiff()
    ) {
      void vscode.window.showWarningMessage('拡張機能が開いたDiffの変更後側で選択してください');
      return undefined;
    }
    if (editor.document.uri.scheme !== 'file' || editor.document.isDirty) {
      void vscode.window.showWarningMessage('保存済みのファイルだけをレビュー指摘として送れます');
      return undefined;
    }
    if (editor.document.getText() !== review.after) {
      void vscode.window.showWarningMessage(
        'Diffを開いた後にファイル内容が変わりました。差分を開き直してください',
      );
      return undefined;
    }
    const selectionEnd =
      editor.selection.end.character === 0 &&
      editor.selection.end.line > editor.selection.start.line
        ? editor.selection.end.line - 1
        : editor.selection.end.line;
    if (
      !isChangedLineSelection(editor.selection.start.line, selectionEnd, review.changedLineRanges)
    ) {
      void vscode.window.showWarningMessage('変更後の行だけを選択してください');
      return undefined;
    }
    return { review, editor, selectionEnd };
  };
  const allLocalReviewSessions = (): LocalReviewSession[] => [
    ...chat.managedSessions().map((session) => ({ ...session, provider: 'codex' as const })),
    ...claudeChat.managedSessions().map((session) => ({ ...session, provider: 'claude' as const })),
    ...antigravity.reviewSessions(),
  ];
  // 指摘の本文を会話へ送る。応答中なら待ち行列に積まれ、取り消しの照合用に項目idを控える。
  const deliverReviewPayload = async (
    target: { provider: LocalReviewProvider; threadId: string },
    payload: string,
  ): Promise<{
    failure: ReviewFailureReason | undefined;
    queued: boolean;
    queuedId: string | undefined;
  }> => {
    if (target.provider === 'antigravity') {
      const { result, queuedId } = await antigravity.sendReviewFeedback(target.threadId, payload);
      const queued = result === 'queued';
      if (queued) void vscode.window.showInformationMessage(REVIEW_QUEUED_MESSAGE);
      return { failure: reviewFailureOf(result), queued, queuedId };
    }
    let sent: ReviewDeliveryResult;
    try {
      sent =
        target.provider === 'codex'
          ? await chat.sendReviewFeedback(target.threadId, payload)
          : claudeChat.sendReviewFeedback(target.threadId, payload);
    } catch {
      // 送信中のまま残さない（Issue #1381）
      sent = 'deliveryFailed';
    }
    if (sent !== 'queued') {
      return { failure: reviewFailureOf(sent), queued: false, queuedId: undefined };
    }
    // 取り消しを照合できるよう、積まれた項目のidを控える（同じ本文なら最後のもの）
    const queuedState =
      target.provider === 'codex'
        ? chat.getChatState(target.threadId)
        : claudeChat.getChatState(target.threadId);
    const queuedId = queuedState?.queued.filter((m) => m.text.includes(payload)).at(-1)?.id;
    void vscode.window.showInformationMessage(REVIEW_QUEUED_MESSAGE);
    return { failure: undefined, queued: true, queuedId };
  };
  // 下書きの各ファイルを読み直して今の版を求める。未保存の変更がある・読めない・VS Codeの外で
  // 変わって文書へまだ反映されていないものは版なし。
  const readDraftRevisions = async (
    drafts: readonly ReviewDraft[],
  ): Promise<Map<string, string | undefined>> => {
    const result = new Map<string, string | undefined>();
    for (const uri of new Set(drafts.map((d) => d.uri))) {
      try {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
        const isCurrent = await isSameOnDisk(doc);
        result.set(uri, !isCurrent || doc.isDirty ? undefined : diffRevisionOf(doc.getText()));
      } catch {
        result.set(uri, undefined);
      }
    }
    return result;
  };
  const showDraftRange = async (draft: ReviewDraft): Promise<void> => {
    const start = Math.max(0, draft.startLine - 1);
    const end = Math.max(start, draft.endLine - 1);
    await vscode.window.showTextDocument(vscode.Uri.parse(draft.uri), {
      selection: new vscode.Range(start, 0, end, Number.MAX_SAFE_INTEGER),
      preview: false,
    });
  };
  // 版が変わった下書きがあれば、一部だけ送らずに止め、選び直すか削除するかを選ばせる
  const handleStaleDrafts = async (
    stale: readonly ReviewDraft[],
    stalePaths: readonly string[],
  ): Promise<void> => {
    const reopen = '失効した指摘を開く';
    const remove = '失効した指摘を削除';
    const choice = await vscode.window.showWarningMessage(
      `下書きの後に次のファイルが変わったため、どの指摘も送っていません: ${stalePaths.join(', ')}。` +
        '失効した指摘は、会話から差分を開き直して行を選び直し、下書きに追加し直してください',
      reopen,
      remove,
    );
    if (choice === remove) {
      reviewDraftStore.remove(stale.map((d) => d.id));
      return;
    }
    if (choice !== reopen) return;
    // 複数ある場合は、選び直す指摘を利用者が選ぶ
    const target =
      stale.length === 1
        ? stale[0]
        : (
            await vscode.window.showQuickPick(
              stale.map((draft) => ({
                label: `$(warning) ${draft.file}:${draft.startLine}-${draft.endLine}`,
                detail: draft.comment,
                draft,
              })),
              { title: '選び直す失効した指摘' },
            )
          )?.draft;
    if (target !== undefined) await showDraftRange(target);
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('agent.localReview.start', async (target: unknown) => {
      if (
        typeof target !== 'object' ||
        target === null ||
        !('provider' in target) ||
        !('threadId' in target) ||
        ((target as { provider: unknown }).provider !== 'codex' &&
          (target as { provider: unknown }).provider !== 'claude') ||
        typeof (target as { threadId: unknown }).threadId !== 'string'
      ) {
        return;
      }
      void vscode.window.showInformationMessage(
        'この会話が表示した差分を開き、変更後の行を選択して右クリックから「レビュー指摘をAgentへ送る」を選んでください',
      );
    }),
    vscode.commands.registerCommand('agent.localReview.registerDiff', (value: unknown) => {
      if (
        typeof value !== 'object' ||
        value === null ||
        !('provider' in value) ||
        !('threadId' in value) ||
        !('original' in value) ||
        !('modified' in value) ||
        !('after' in value) ||
        !('changedLineRanges' in value) ||
        ((value as { provider: unknown }).provider !== 'codex' &&
          (value as { provider: unknown }).provider !== 'claude') ||
        typeof (value as { threadId: unknown }).threadId !== 'string' ||
        !((value as { original: unknown }).original instanceof vscode.Uri) ||
        !((value as { modified: unknown }).modified instanceof vscode.Uri) ||
        typeof (value as { after: unknown }).after !== 'string' ||
        !Array.isArray((value as { changedLineRanges: unknown }).changedLineRanges)
      )
        return;
      const review = value as {
        provider: 'codex' | 'claude';
        threadId: string;
        cwd?: unknown;
        original: vscode.Uri;
        modified: vscode.Uri;
        after: string;
        changedLineRanges: Array<{ start: unknown; end: unknown }>;
      };
      const ranges = review.changedLineRanges.filter(
        (range): range is { start: number; end: number } =>
          typeof range.start === 'number' &&
          Number.isInteger(range.start) &&
          typeof range.end === 'number' &&
          Number.isInteger(range.end) &&
          range.start <= range.end,
      );
      localReviewContext = {
        source: {
          provider: review.provider,
          threadId: review.threadId,
          cwd: typeof review.cwd === 'string' ? review.cwd : undefined,
        },
        original: review.original,
        modified: review.modified,
        after: review.after,
        changedLineRanges: ranges,
      };
      refreshLocalReviewContext();
    }),
    vscode.commands.registerCommand('agent.localReview.send', async () => {
      const checked = checkedReviewSelection();
      if (checked === undefined) return;
      const { review, editor } = checked;
      const allReviewCandidates = allLocalReviewSessions;
      const candidates = () =>
        reviewCandidates(
          allReviewCandidates(),
          review.source,
          workspaceFolderPaths(),
          editor.document.uri.fsPath,
        );
      const availableCandidates = candidates();
      if (availableCandidates.length === 0) {
        void vscode.window.showWarningMessage(
          noReviewCandidateMessage(allReviewCandidates(), review.source, workspaceFolderPaths()),
        );
        return;
      }
      const target = await vscode.window.showQuickPick(
        availableCandidates.map((session) => ({
          label: session.title,
          description: REVIEW_PROVIDER_LABEL[session.provider],
          session,
        })),
        { title: 'レビュー指摘の送信先', placeHolder: '実行中の対象エージェント会話を選択' },
      );
      if (target === undefined) return;
      const comment = await vscode.window.showInputBox({
        title: 'レビュー指摘をAgentへ送る',
        prompt: 'この範囲についてエージェントへ依頼する内容を書いてください',
        placeHolder: '例: nullの場合の挙動を確認して修正してください',
        validateInput: (value) => (value.trim() === '' ? '指摘を入力してください' : undefined),
      });
      if (comment === undefined) return;
      const selected = editor.document.getText(editor.selection);
      if (selected.length > 8_000) {
        void vscode.window.showWarningMessage('選択範囲は8,000文字以下にしてください');
        return;
      }
      const range = editor.selection;
      const { payload, confirmation } = reviewMessages({
        provider: target.session.provider,
        file: workspaceRelativeDisplayPath(editor.document.uri),
        startLine: range.start.line + 1,
        endLine: range.end.line + 1,
        comment: comment.trim(),
        selected,
      });
      const confirmed = await vscode.window.showWarningMessage(
        confirmation,
        { modal: true },
        '送信',
      );
      if (confirmed !== '送信') return;
      // 入力・確認中や送り直しまでの間にファイル、Diff、セッション状態、worktreeが
      // 変わった場合もfail closedにする。送り直しでは開き直したDiffを見るため、
      // エディタは都度アクティブなものを取り直し、範囲は送信を決めた時点のものを使う。
      const stillEligible = (): boolean => {
        const current = vscode.window.activeTextEditor;
        return (
          isActiveReviewDiff() &&
          current !== undefined &&
          current.document.uri.toString() === editor.document.uri.toString() &&
          !current.document.isDirty &&
          current.document.getText() === review.after &&
          current.document.getText(range) === selected &&
          candidates().some(
            (candidate) =>
              candidate.provider === target.session.provider &&
              candidate.threadId === target.session.threadId,
          )
        );
      };
      // 状態はworkspaceStateへ保存する（Issue #1381）。draftからだけsendingへ進めるため、
      // 同じ指摘は二重に送られない。
      const record = reviewFeedbackStore.add({
        provider: target.session.provider,
        threadId: target.session.threadId,
        file: workspaceRelativeDisplayPath(editor.document.uri),
        startLine: range.start.line + 1,
        endLine: range.end.line + 1,
        comment: comment.trim(),
        payload,
      });
      const attempt = async (): Promise<ReviewFailureReason | undefined> => {
        reviewFeedbackStore.transition(record.id, 'sending');
        let failure: ReviewFailureReason | undefined;
        let queued = false;
        let queuedId: string | undefined;
        // 文書へまだ反映されていない外部の変更も見る。待つ間に変わりうるので、文書の検査は後に行う
        const isCurrent = await isSameOnDisk(editor.document);
        if (!isCurrent || !stillEligible()) {
          failure = 'stale';
        } else {
          ({ failure, queued, queuedId } = await deliverReviewPayload(target.session, payload));
        }
        reviewFeedbackStore.transition(
          record.id,
          failure === undefined ? (queued ? 'queued' : 'sent') : failureState(failure),
          queuedId,
        );
        reconcileQueuedReviewFeedback();
        refreshAttention();
        return failure;
      };
      // 送れなかった指摘は書き直させずに保持し、同じ内容で再検査して送り直すか破棄するかを選ばせる。
      const feedback = { threadId: target.session.threadId, payload };
      let failure = await attempt();
      while (failure !== undefined) {
        pendingReviewFeedback.hold(feedback);
        const choice = await vscode.window.showWarningMessage(
          reviewRetryPrompt(failure, target.session.provider),
          REVIEW_RETRY_ACTION,
          REVIEW_DISCARD_ACTION,
        );
        const decision = pendingReviewFeedback.decide(feedback, choice);
        if (decision === 'superseded') {
          void vscode.window.showWarningMessage(
            '後から送れなかった指摘を保持したため、この指摘は破棄しました',
          );
          return;
        }
        if (decision === 'discard') {
          reviewFeedbackStore.transition(record.id, 'discarded');
          refreshAttention();
          return;
        }
        // 見直してから再検査を通す。失敗・古いは下書きへ戻してから送信へ進む
        reviewFeedbackStore.transition(record.id, 'draft');
        failure = await attempt();
      }
      pendingReviewFeedback.release(feedback);
    }),
    vscode.commands.registerCommand('agent.localReview.list', async () => {
      const records = reviewFeedbackStore.list();
      if (records.length === 0) {
        void vscode.window.showInformationMessage('保存したレビュー指摘はありません');
        return;
      }
      const labels: Record<string, string> = {
        draft: '下書き',
        sending: '送信中',
        sent: '送信済み',
        queued: 'キュー待ち',
        stale: '古い',
        failed: '失敗',
        discarded: '破棄',
      };
      await vscode.window.showQuickPick(
        [...records].reverse().map((r) => ({
          label: `${labels[r.state] ?? r.state}  ${feedbackLocation(r)}`,
          description: new Date(r.updatedAt).toLocaleString(),
          detail: r.comment,
        })),
        { title: 'ローカルレビュー指摘の一覧' },
      );
    }),
    // 複数ファイルの指摘を下書きにためて、1件のレビューとして送る（Issue #2407）
    vscode.commands.registerCommand('agent.localReview.addDraft', async () => {
      const checked = checkedReviewSelection();
      if (checked === undefined) return;
      const { review, editor, selectionEnd } = checked;
      const comment = await vscode.window.showInputBox({
        title: 'レビュー指摘を下書きに追加',
        prompt: 'この範囲への指摘を書いてください。下書きは後でまとめて1件の依頼として送ります',
        placeHolder: '例: nullの場合の挙動を確認して修正してください',
        validateInput: (value) => (value.trim() === '' ? '指摘を入力してください' : undefined),
      });
      if (comment === undefined) return;
      const range = editor.selection;
      const selected = editor.document.getText(range);
      if (selected.length > 8_000) {
        void vscode.window.showWarningMessage('選択範囲は8,000文字以下にしてください');
        return;
      }
      // 入力中にファイルが変わっていれば、古い行に指摘を付けない
      if (editor.document.isDirty || editor.document.getText() !== review.after) {
        void vscode.window.showWarningMessage(
          'Diffを開いた後にファイル内容が変わりました。差分を開き直してください',
        );
        return;
      }
      const draft = reviewDraftStore.add({
        source: review.source,
        uri: editor.document.uri.toString(),
        file: workspaceRelativeDisplayPath(editor.document.uri),
        side: 'modified',
        diffRevision: diffRevisionOf(review.after),
        startLine: range.start.line + 1,
        // 次の行の先頭で終わる選択は、その行を含めない（変更行の判定と同じ範囲にする）
        endLine: selectionEnd + 1,
        selected,
        comment: comment.trim(),
      });
      if (draft === undefined) {
        void vscode.window.showWarningMessage(
          `下書きは${MAX_STORED_DRAFTS}件までです。送るか削除してから追加してください`,
        );
        return;
      }
      const sendNow = 'まとめて送る';
      const choice = await vscode.window.showInformationMessage(
        `レビュー指摘を下書きに追加しました（${reviewDraftStore.available().length}件）`,
        sendNow,
      );
      if (choice === sendNow) await vscode.commands.executeCommand('agent.localReview.sendDrafts');
    }),
    vscode.commands.registerCommand('agent.localReview.sendDrafts', async () => {
      const available = reviewDraftStore.available();
      if (available.length === 0) {
        void vscode.window.showInformationMessage('送れるレビュー指摘の下書きはありません');
        return;
      }
      const revisions = await readDraftRevisions(available);
      const picked = await vscode.window.showQuickPick(
        available.map((draft) => ({
          label: `${revisions.get(draft.uri) === draft.diffRevision ? '' : '$(warning) 失効  '}${draft.file}:${draft.startLine}-${draft.endLine}`,
          detail: draft.comment,
          picked: true,
          draft,
        })),
        {
          title: '1件のレビューにまとめて送る下書きを選択',
          canPickMany: true,
        },
      );
      if (picked === undefined || picked.length === 0) return;
      if (picked.length > MAX_BATCH_DRAFTS) {
        void vscode.window.showWarningMessage(
          `1回に送れる指摘は${MAX_BATCH_DRAFTS}件までです。選ぶ数を減らしてください`,
        );
        return;
      }
      const drafts = picked.map((item) => item.draft);
      // 送信先を選ぶ前に版を照合し、失効があれば一部だけ送らずに止める
      const precheck = submitReview(revisions, drafts, { provider: 'codex' }, '');
      if (precheck.state === 'stale') {
        const staleIds = new Set(precheck.staleDraftIds);
        await handleStaleDrafts(
          drafts.filter((d) => staleIds.has(d.id)),
          precheck.stalePaths,
        );
        return;
      }
      // 送信先は、全下書きの差分元と同じworktreeで動いている別会話のうち、全件に共通するもの
      const commonCandidates = (): LocalReviewSession[] =>
        commonReviewCandidates(
          allLocalReviewSessions(),
          drafts,
          workspaceFolderPaths(),
          (uri) => vscode.Uri.parse(uri).fsPath,
        );
      const destinations = commonCandidates();
      const firstSource = drafts[0]?.source;
      if (destinations.length === 0 || firstSource === undefined) {
        void vscode.window.showWarningMessage(
          firstSource === undefined
            ? '送れるレビュー指摘の下書きはありません'
            : noReviewCandidateMessage(
                allLocalReviewSessions(),
                firstSource,
                workspaceFolderPaths(),
              ),
        );
        return;
      }
      const target = await vscode.window.showQuickPick(
        destinations.map((session) => ({
          label: session.title,
          description: REVIEW_PROVIDER_LABEL[session.provider],
          session,
        })),
        { title: 'レビューの送信先', placeHolder: '実行中の対象エージェント会話を選択' },
      );
      if (target === undefined) return;
      const batchId = `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const plan = submitReview(revisions, drafts, target.session, batchId);
      if (plan.state !== 'ready' || plan.confirmation === undefined) return;
      const confirmed = await vscode.window.showWarningMessage(
        plan.confirmation,
        { modal: true },
        '送信',
      );
      if (confirmed !== '送信') return;
      // 確認中に差分や送信先が変わっていないかを、全ファイル読み直して確かめる
      const fresh = submitReview(await readDraftRevisions(drafts), drafts, target.session, batchId);
      if (fresh.state === 'stale') {
        const staleIds = new Set(fresh.staleDraftIds);
        await handleStaleDrafts(
          drafts.filter((d) => staleIds.has(d.id)),
          fresh.stalePaths,
        );
        return;
      }
      const stillTarget = commonCandidates().some(
        (c) => c.provider === target.session.provider && c.threadId === target.session.threadId,
      );
      if (fresh.payload === undefined || !stillTarget) {
        void vscode.window.showWarningMessage(
          '送信先の会話が終了したか、送れる状態ではありません。下書きは残しています',
        );
        return;
      }
      // 同じ下書きを2つのまとまりで送らない（確認中に別の送信が始まった場合も含む）
      if (
        !reviewDraftStore.lock(
          drafts.map((d) => d.id),
          batchId,
        )
      ) {
        void vscode.window.showWarningMessage(
          '下書きが変わったか、別の送信に含まれています。もう一度選び直してください',
        );
        return;
      }
      const first = drafts[0];
      const record = reviewFeedbackStore.add({
        provider: target.session.provider,
        threadId: target.session.threadId,
        file: batchFileLabel(drafts),
        startLine: first?.startLine ?? 0,
        endLine: first?.endLine ?? 0,
        comment: `${drafts.length}件: ${drafts.map((d) => d.comment).join(' / ')}`,
        payload: fresh.payload,
        batchId,
      });
      reviewFeedbackStore.transition(record.id, 'sending');
      const { failure, queued, queuedId } = await deliverReviewPayload(
        target.session,
        fresh.payload,
      );
      reviewFeedbackStore.transition(
        record.id,
        failure === undefined ? (queued ? 'queued' : 'sent') : failureState(failure),
        queuedId,
      );
      if (failure !== undefined) {
        // 下書きが送り直しの経路なので、失敗の記録は要対応一覧に残さない
        reviewFeedbackStore.transition(record.id, 'discarded');
      }
      reconcileQueuedReviewFeedback();
      refreshAttention();
      if (failure !== undefined) {
        void vscode.window.showWarningMessage(
          `${failure === 'stale' ? '対象のDiffまたは送信先の状態が変わりました' : reviewDeliveryFailureMessage(failure, target.session.provider)}。下書きは残しています。もう一度「まとめて送る」を実行してください`,
        );
      } else if (!queued) {
        void vscode.window.showInformationMessage(
          `${drafts.length}件の指摘を1件のレビューとして送りました`,
        );
      }
    }),
    vscode.commands.registerCommand('agent.localReview.drafts', async () => {
      const drafts = reviewDraftStore.list();
      if (drafts.length === 0) {
        void vscode.window.showInformationMessage('レビュー指摘の下書きはありません');
        return;
      }
      const revisions = await readDraftRevisions(drafts);
      const item = await vscode.window.showQuickPick(
        drafts.map((draft) => ({
          label: `${draft.batchId !== undefined ? '送信中  ' : revisions.get(draft.uri) === draft.diffRevision ? '' : '$(warning) 失効  '}${draft.file}:${draft.startLine}-${draft.endLine}`,
          detail: draft.comment,
          draft,
        })),
        { title: 'レビュー指摘の下書き' },
      );
      if (item === undefined) return;
      const open = '開く';
      const remove = '削除';
      const choice = await vscode.window.showInformationMessage(
        `${item.draft.file}:${item.draft.startLine}-${item.draft.endLine}\n${item.draft.comment}`,
        open,
        ...(item.draft.batchId === undefined ? [remove] : []),
      );
      if (choice === open) await showDraftRange(item.draft);
      if (choice === remove) reviewDraftStore.remove([item.draft.id]);
    }),
    vscode.window.onDidChangeActiveTextEditor(refreshLocalReviewContext),
  );
  context.subscriptions.push(
    attention,
    attentionView,
    chat.onDidChangeState(() => {
      reconcileQueuedReviewFeedback();
      refreshAttention();
    }),
    claudeChat.onDidChangeState(() => {
      reconcileQueuedReviewFeedback();
      refreshAttention();
    }),
    chat.onDidChangePanels(refreshAttention),
    claudeChat.onDidChangePanels(refreshAttention),
    { dispose: workflowRunner.onChanged(refreshAttention) },
    vscode.commands.registerCommand('agent.attention.open', (target: AttentionTarget) => {
      if (target.kind === 'review') {
        const item = reviewFeedbackStore.get(target.id);
        if (item === undefined) {
          refreshAttention();
          return;
        }
        // まとめて送った指摘は下書きが送り直しの経路になる（Issue #2407）
        const batchId = item.batchId;
        if (batchId !== undefined) {
          void vscode.window
            .showWarningMessage(
              uncertainBatchMessage(batchId),
              REVIEW_BATCH_RESTORE_ACTION,
              REVIEW_BATCH_DROP_ACTION,
            )
            .then((choice) => resolveUncertainReviewBatch(batchId, choice));
          return;
        }
        // 再読込後は送り直しの経路が無いため、破棄できないと要対応一覧に残り続ける
        void vscode.window
          .showWarningMessage(
            `${item.file}:${item.startLine}-${item.endLine}のレビュー指摘は${item.state === 'stale' ? '古くなりました' : '送れませんでした'}。Diffを開き直して選択し直してください\n${item.comment}`,
            REVIEW_DISCARD_ACTION,
          )
          .then((choice) => {
            if (choice !== REVIEW_DISCARD_ACTION) return;
            const latest = reviewFeedbackStore.get(target.id);
            if (latest === undefined || !canTransition(latest.state, 'discarded')) return;
            reviewFeedbackStore.transition(target.id, 'discarded');
            refreshAttention();
          });
        return;
      }
      if (target.kind === 'workflow') {
        const snapshot = workflowRunner.getSnapshot(target.runId);
        if (
          snapshot?.tasks.some(
            (task) => task.id === target.taskId && task.state === 'waitingApproval',
          ) !== true
        ) {
          refreshAttention();
          return;
        }
        workflowView.show(target.runId);
        return;
      }
      const sessions =
        target.provider === 'claude' ? claudeChat.managedSessions() : chat.managedSessions();
      if (
        sessions.some(
          (session) =>
            session.threadId === target.threadId && session.activity === 'approvalPending',
        )
      ) {
        const opened =
          target.provider === 'claude'
            ? claudeChat.revealSession(target.threadId)
            : chat.revealSession(target.threadId);
        if (opened) return;
      }
      refreshAttention();
    }),
  );
  void workflowRunner.restoreRunsForView().then(() => {
    const interrupted = workflowStore
      .list()
      .filter((r) => Object.values(r.tasks).some((t) => t.failure?.kind === 'reloadInterrupted'));
    if (interrupted.length > 0) {
      log.info(
        `リロードにより中断扱いにしたワークフロー実行: ${interrupted.map((r) => r.runId).join(', ')}`,
      );
    }
  });

  // ロードマップ（design.md §16.19、#95・配線はIssue #105）。既存Issueの取得は
  // `git remote` + `gh`/`glab` をポート越しに呼ぶだけなので、ここで実装を組み立てて渡す。
  const roadmapIssuePort = createCliIssueListPort(nodeGitCommandRunner, nodeCliCommandRunner);

  const conversations = new ConversationViewManager(nodeFileSystem, store, log, (session, turnId) =>
    forkFromTurn(codex, appServer, chat, tree, log, session, turnId, async (target) => {
      const id = target.profileId ?? (await store.ownerOf(target.id));
      return id === undefined ? undefined : { id, home: codexProfiles.dirFor(id) };
    }),
  );
  context.subscriptions.push(conversations);

  // 進捗画面（issue #721）。チャットの状態を読むだけで、こちらから会話を操作することは無い
  const progress = new ProgressViewManager(
    (threadId) => chat.getChatState(threadId) ?? claudeChat.getChatState(threadId),
    log,
  );
  context.subscriptions.push(
    progress,
    chat.onDidChangeState((change) => progress.notify(change)),
    claudeChat.onDidChangeState((change) => progress.notify(change)),
  );

  // セッション統括（issue #811、全ウィンドウ横断化はIssue #1244）。履歴ファイルではなく、
  // 両チャットマネージャーが現在管理している会話（自ウィンドウ）と、共有ファイル経由で
  // 届く他ウィンドウの会話を合わせて読むため、外部ターミナルの状態を推測して表示しない。
  //
  // 共有ディレクトリは`~/.codex` / `~/.claude`とは別（`globalStorageUri`配下）にし、
  // CLI側の領域を汚さない。`windowId`（上で作成）はこの拡張ホストの起動ごとに生成し、
  // プロセスidは再利用されるため使わない。
  // 前回の実行が残したツール出力の退避ファイル（issue #1325）を掃除する。退避は会話が
  // 生きている間の控えで、通常は`session.dispose()`で消える。異常終了した分だけが残る
  void purgeStaleOutputOffload(context.globalStorageUri.fsPath);
  const sessionHubRootDir = sessionHubRoot(context.globalStorageUri.fsPath);
  // 共有ファイルへ出す項目はここで明示的に選ぶ。`...session`のままだと
  // `ManagedChatSession`へ項目が増えるたびに、意図しない値が共有ファイルへ流れ出す
  // 出力が最後に動いた時刻（Issue #2137の5、停滞の判定）。状態が変わるたびにここが呼ばれる
  const lastOutputTracker = new LastOutputTracker();
  const toSharedSessions = (provider: 'codex' | 'claude'): SharedSession[] => {
    const manager = provider === 'codex' ? chat : claudeChat;
    return manager.managedSessions().map((session) => {
      const state = manager.getChatState(session.threadId);
      return {
        threadId: session.threadId,
        title: session.title,
        cwd: session.cwd,
        activity: session.activity,
        loop: session.loop,
        provider,
        lastOutput: state === undefined ? undefined : lastOutputLine(state.items),
        lastOutputAt:
          state === undefined
            ? undefined
            : lastOutputTracker.observe(
                `${provider}:${session.threadId}`,
                outputFingerprint(state.items),
              ),
        // カード表示（Issue #2151）。取れないものは載せない（0や-を出さない）
        model: state?.observedModel?.model,
        tokens: state?.sessionTokens,
        costUsd: state?.sessionCost?.totalCostUsd,
        // 返事待ちの判定と未読（Issue #2171）。立っていなければ載せない
        taskManaged: session.taskManaged === true ? true : undefined,
        handoffKept: session.handoffKept !== undefined ? true : undefined,
        unread: session.replyUnread === true ? true : undefined,
        // セッションの目的の1文要約（Issue #2172）。まだ無ければ載せない
        purpose: session.purpose,
        branch: session.branch,
        // 推論サーバーを使う会話を全ウィンドウで数える（Issue #2435）。クラウドの会話には無い
        localBaseUrl: session.localModel?.baseUrl,
        // 起動したskill（Issue #2173）。Codexは起動を見分けるイベントが無いので集まらない
        skills: state === undefined ? undefined : collectSkillUses(state.items),
        // モデルの自動選択の履歴が増えたことを設定欄へ伝える（Issue #2761）
        autoModelAt: autoModel.store.lastRecordedAt(provider, session.threadId),
        pending:
          state === undefined
            ? []
            : buildChatPendingItems(
                state,
                {
                  windowId,
                  threadId: session.threadId,
                  provider,
                  cwd: session.cwd,
                  handoffPending: session.activity === 'handoffPending',
                },
                pendingFirstSeen,
              ),
      };
    });
  };
  const currentWindowSessions = (): SharedSession[] => {
    const sessions = [...toSharedSessions('codex'), ...toSharedSessions('claude')];
    lastOutputTracker.retain(
      new Set(sessions.map((session) => `${session.provider}:${session.threadId}`)),
    );
    pendingFirstSeen.retain(
      new Set(sessions.flatMap((session) => (session.pending ?? []).map((item) => item.id))),
    );
    return sessions;
  };
  const currentWindowPending = (): PendingItem[] =>
    taskRunPendingHolder.current?.list(windowId) ?? [];
  const sessionHubWriter = new SessionHubWriter(
    sessionHubRootDir,
    windowId,
    currentWindowSessions,
    log,
    currentWindowPending,
    () => chatUsage.rows(),
    () => antigravity.localSessions(),
  );
  sessionHubWriter.start();
  const sessionHubReader = new SessionHubReader(sessionHubRootDir, windowId, log);
  sessionHubReader.start();
  /** 全ウィンドウの開いている会話と、その接続先・モデル。 */
  const localInferenceUsers = () =>
    serverSessions(
      [
        {
          windowId,
          sessions: currentWindowSessions(),
          localSessions: antigravity.localSessions(),
        },
        ...sessionHubReader.getOthers(),
      ],
      localInferenceSessions,
      readLocalInferenceEndpoints().endpoints,
    );
  // ローカルの推論サーバー（Issue #2435）。ウィンドウを閉じても動き続け、全ウィンドウで共有する
  const inferenceServers = new InferenceServers({
    dir: path.join(context.globalStorageUri.fsPath, 'local-inference-servers'),
    locate: () =>
      resolveExecutable(readLocalInferenceServerConfig().ollamaPath, 'ollama', nodeLocatorDeps),
    contextLength: () => readLocalInferenceServerConfig().contextLength,
    sessions: localInferenceUsers,
  });
  const modelManager = new ModelManager({
    dir: path.join(context.globalStorageUri.fsPath, 'local-inference-models'),
    endpoints: () => readLocalInferenceEndpoints().endpoints,
    sessions: localInferenceUsers,
    isSessionStoreUnreadable: () => localInferenceSessions.isUnreadable(),
  });
  const openModelManager = (endpointId?: string): void => {
    manageLocalModels(modelManager, readLocalInferenceEndpoints().endpoints, endpointId).catch(
      (error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        log.warn(`ローカルのモデルの管理: ${reason}`);
        void vscode.window.showErrorMessage(`モデルの管理に失敗しました（${reason}）`);
      },
    );
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('agent.localInference.manageServer', () =>
      manageInferenceServers(inferenceServers, readLocalInferenceEndpoints().endpoints),
    ),
    vscode.commands.registerCommand('agent.localInference.manageModels', () => openModelManager()),
  );
  const sessionHubRequestPort = new SessionHubRequestPort(sessionHubRootDir, windowId, log);
  // 統括ページからの操作は、自ウィンドウ分も要求ファイル経由で届いた分もここを通す
  // （Issue #1258）。どちらの入口でも同じ判定・同じ副作用になる
  // 中身を渡した相手と要求を覚えておき、取り寄せていない要求への決定を受信側でも弾く
  // （Issue #1259）。画面側だけの約束にすると、統括ページを経由しない経路で素通りする
  const approvalDisclosure = new ApprovalDisclosureLog();
  // archive・delete（Codex CLIのサブコマンド）。セッション一覧の右クリックとMission Control
  // （Issue #2149）が同じものを使う。別ウィンドウからの要求を受ける前に作っておく
  const actions = new SessionActions(nodeCommandRunner, codexPath, codexEnv, profileHomeOfThread);
  /**
   * 会話を閉じる・archive・deleteする（Issue #2149の1）。自ウィンドウのMission Controlからも、
   * 別ウィンドウから要求ファイルで届いた分からも、ここを通す。確認は要求元が済ませている。
   *
   * archive・deleteはCodexだけ（Claude Codeにはarchiveの仕組みが無い）。開いている会話は
   * 先に閉じる。プロセスが動いたままだとロールアウトへ書き続けるため。
   */
  const lifecycleSession = async (
    provider: 'codex' | 'claude',
    threadId: string,
    op: McLifecycleOp,
    from: string,
  ): Promise<SessionControlResult> => {
    const manager = provider === 'claude' ? claudeChat : chat;
    let result: SessionControlResult;
    if (op === 'close') {
      result = await manager.closeSession(threadId);
    } else if (!supportsArchive(provider)) {
      result = { ok: false, error: LIFECYCLE_UNSUPPORTED_MESSAGE };
    } else {
      const closed = manager.hasOpenSession(threadId)
        ? await manager.closeSession(threadId)
        : { ok: true };
      if (!closed.ok) {
        result = closed;
      } else {
        try {
          const run = await actions.run(op, threadId);
          if (run.code === 0) {
            if (op === 'delete') {
              await sessionModelSettings.delete('codex', threadId);
              await autoModel.store.delete('codex', threadId);
            }
            result = { ok: true };
          } else {
            result = { ok: false, error: `${op}に失敗しました: ${run.stderr.trim()}` };
          }
        } catch (e: unknown) {
          // `buildActionArgs`がidの形を確かめて投げる
          result = { ok: false, error: `${op}に失敗しました: ${String(e)}` };
        }
      }
    }
    // 閉じる・archive・deleteは成否によらず1行残す。どのウィンドウから止めたかを後から追う
    log.info(
      `セッション統括: ${op}を受け付けました（要求元 ${from}、${provider}/${threadId}、` +
        `結果 ${result.ok ? '実行' : (result.error ?? '失敗')}）`,
    );
    return result;
  };
  // 回答済みの待ち項目（Issue #2135）。同じ項目に2箇所から答えても二重に送らない
  const answeredPending = new AnsweredPendingIds();
  /**
   * 履歴のピン留め / 解除（Issue #2160）。印は全ウィンドウ共通の`globalState`にあり会話に
   * 属さないため、会話が開いているかを問わずこのウィンドウで済ませる。
   */
  const setSessionPinned = async (
    provider: 'codex' | 'claude',
    threadId: string,
    pinned: boolean,
  ): Promise<SessionControlResult> => {
    const session = { provider, id: threadId };
    await (pinned ? tree.pin(session) : tree.unpin(session));
    return { ok: true };
  };
  const controlSession = async (
    provider: 'codex' | 'claude',
    threadId: string,
    action: SessionControlAction,
    /** 要求元のwindowId。自ウィンドウのカードからの操作なら自分自身のid */
    from: string,
  ): Promise<SessionControlResult> => {
    const target = { from, provider, threadId };
    const pendingId =
      action.kind === 'answerQuestion'
        ? chatPendingId(provider, threadId, 'askUserQuestion', action.pendingRequestId)
        : action.kind === 'answerPrompt'
          ? chatPendingId(provider, threadId, 'codexPrompt', action.pendingRequestId)
          : undefined;
    const result: SessionControlResult =
      pendingId !== undefined && answeredPending.has(pendingId)
        ? { ok: false, error: ALREADY_ANSWERED_MESSAGE }
        : (action.kind === 'approvalDecision' &&
              !approvalDisclosure.consume(target, action.approvalRequestId)) ||
            ((action.kind === 'answerQuestion' || action.kind === 'answerPrompt') &&
              !approvalDisclosure.consume(target, action.pendingRequestId))
          ? { ok: false, error: '承認の内容を表示してから操作してください' }
          : action.kind === 'pin' || action.kind === 'unpin'
            ? await setSessionPinned(provider, threadId, action.kind === 'pin')
            : // 候補の取り寄せ・設定の変更（Issue #2159）・セッション操作（Issue #2160）だけ待つ。
              // 回答は待ちを挟まず、二重送信の判定（answeredPending）から記録までを同期で済ませる
              ASYNC_CONTROL_KINDS.has(action.kind)
              ? await (provider === 'claude' ? claudeChat : chat).controlSessionAsync(
                  threadId,
                  action,
                )
              : (provider === 'claude' ? claudeChat : chat).controlSession(threadId, action);
    // Claudeの名前は拡張機能側の保存が正。履歴の一覧へすぐ出す（`claude.renameChat`と同じ）
    if (action.kind === 'rename' && provider === 'claude' && result.ok) {
      tree.refresh();
    }
    // 会話を変える操作（Issue #2160）は1行残す。どのウィンドウから変えたかを後から追えるように
    if (SESSION_OP_KINDS.has(action.kind)) {
      log.info(
        `セッション統括: ${action.kind}を受け付けました` +
          `（要求元 ${from}、${provider}/${threadId}、` +
          `結果 ${result.ok ? '実行' : (result.error ?? '失敗')}）`,
      );
    }
    if (pendingId !== undefined && result.ok) {
      answeredPending.add(pendingId);
    }
    if (pendingId !== undefined) {
      // 回答の中身は残さない（伏せ字の欄・会話本文に準じる内容を含みうる）
      log.info(
        `セッション統括: 質問への回答を受け付けました` +
          `（要求元 ${from}、${provider}/${threadId}、項目 ${pendingId}、` +
          `結果 ${result.ok ? '送信' : (result.error ?? '失敗')}）`,
      );
    }
    if (action.kind === 'approvalDetail' && result.approvals !== undefined) {
      approvalDisclosure.record(
        target,
        result.approvals.map((approval) => approval.requestId),
      );
    }
    // 承認・拒否だけは、成否によらず必ず1行残す（Issue #1259）。誰がどの会話の
    // どの要求を承認したのかを、後からOutputだけで追えるようにする
    if (action.kind === 'approvalDecision') {
      log.info(
        `セッション統括: 承認の決定（${action.decision}）を受け付けました` +
          `（要求元 ${from}、${provider}/${threadId}、承認要求 ${action.approvalRequestId}、` +
          `結果 ${result.ok ? '実行' : (result.error ?? '失敗')}）`,
      );
    }
    // 引き継ぎの決定も1行残す（Issue #1280）。引き継ぎ先のmodel / effortは会話の中身では
    // ないが、どのウィンドウから引き継ぎを進めた・止めたのかを後から追えるようにする
    if (action.kind === 'handoffDecision') {
      log.info(
        `セッション統括: 引き継ぎの決定（${action.decision}）を受け付けました` +
          `（要求元 ${from}、${provider}/${threadId}、` +
          `結果 ${result.ok ? '実行' : (result.error ?? '失敗')}）`,
      );
    }
    return result;
  };
  /**
   * task runの質問への回答（Issue #2135）。自ウィンドウが公開している項目だけを受け付け、
   * 既存の回答経路（`TaskRunController.answerQuestion`）へ渡す。
   */
  const answerTaskRunPending = async (
    pendingId: string,
    text: string | undefined,
    from: string,
  ): Promise<SessionControlResult> => {
    const port = taskRunPendingHolder.current;
    const item = port?.list(windowId).find((candidate) => candidate.id === pendingId);
    const { runId, taskId, questionId } = item?.payload ?? {};
    let result: SessionControlResult;
    if (answeredPending.has(pendingId)) {
      result = { ok: false, error: ALREADY_ANSWERED_MESSAGE };
    } else if (
      port === undefined ||
      runId === undefined ||
      taskId === undefined ||
      questionId === undefined
    ) {
      result = { ok: false, error: ALREADY_ANSWERED_MESSAGE };
    } else {
      const answer = parseUserAnswer(text);
      if (answer === undefined) {
        result = {
          ok: false,
          error: `回答は1〜${String(MAX_USER_ANSWER_LENGTH)}文字で入力してください`,
        };
      } else {
        const outcome = await port.answer(runId, taskId, questionId, answer);
        result = outcome.ok ? { ok: true } : { ok: false, error: outcome.message };
      }
    }
    if (result.ok) {
      answeredPending.add(pendingId);
    }
    log.info(
      `セッション統括: task runの質問への回答を受け付けました` +
        `（要求元 ${from}、項目 ${pendingId}、結果 ${result.ok ? '送信' : (result.error ?? '失敗')}）`,
    );
    return result;
  };
  const sessionHubRequestWatcher = new SessionHubRequestWatcher(
    sessionHubRootDir,
    windowId,
    async (request) => {
      if (request.kind === 'answerTaskRunQuestion') {
        const answered = await answerTaskRunPending(
          request.pendingId ?? '',
          request.text,
          request.from,
        );
        return { ok: answered.ok, error: answered.error };
      }
      if (isLifecycleOp(request.kind)) {
        const done = await lifecycleSession(
          request.provider,
          request.threadId,
          request.kind,
          request.from,
        );
        return { ok: done.ok, error: done.error };
      }
      const action = toSessionControlAction(request);
      if (action === undefined) {
        // 版が違うウィンドウから知らない操作が届いた。黙って捨てると相手が待つ
        return { ok: false, error: `この版のウィンドウは${request.kind}を扱えません` };
      }
      const result = await controlSession(request.provider, request.threadId, action, request.from);
      if (!result.ok) {
        log.info(`セッション統括: 要求を実行できませんでした（${result.error ?? '理由は不明'}）`);
      }
      // 取り寄せた中身は応答にだけ載せる。共有ファイルへ常駐させない（Issue #1259、#1260）
      const payload = toReplyPayload(result);
      return payload === undefined
        ? { ok: result.ok, error: result.error }
        : { ok: result.ok, error: result.error, payload };
    },
    log,
  );
  sessionHubRequestWatcher.start();
  /** 閉じる・archive・deleteを宛先のウィンドウで行う（Issue #2149の1）。 */
  const lifecycleSessionAnywhere = async (
    target: SessionControlTarget,
    op: McLifecycleOp,
  ): Promise<SessionControlResult> => {
    if (target.windowId === windowId) {
      return lifecycleSession(target.provider, target.threadId, op, windowId);
    }
    const reply = await sessionHubRequestPort.request(
      target.windowId,
      { kind: op, provider: target.provider, threadId: target.threadId },
      // archive・deleteは相手のウィンドウでCLIを起動するため、既定の5秒では足りない
      LONG_REPLY_TIMEOUT_MS,
    );
    return { ok: reply.ok, error: reply.error };
  };
  /**
   * 宛先のウィンドウを問わず、セッション1件へ操作を1つ届ける（Issue #1258、#1274）。
   *
   * 自ウィンドウなら`controlSession`を直接呼び、別ウィンドウなら要求ファイル経由で流す。
   * Mission Control（`MissionControlViewManager`）と、エージェント向けのMCPの口
   * （`SessionBridgePort`。Issue #1274）が同じこの関数を通る——宛先解決を1箇所へ
   * 集めるため、入口ごとに分岐を持たせない。
   */
  const controlSessionAnywhere = async (
    target: SessionControlTarget,
    action: SessionControlAction,
  ): Promise<SessionControlResult> => {
    // 振り分けと要求の組み立ては`sessionControlRouting.ts`に置き、unitテストで確かめる
    const route = routeSessionControl(target, action, windowId);
    if (route === 'taskRunQuestion' && action.kind === 'answerTaskRunQuestion') {
      return answerTaskRunPending(action.pendingId, action.text, windowId);
    }
    if (route === 'local') {
      return controlSession(target.provider, target.threadId, action, windowId);
    }
    const reply = await sessionHubRequestPort.request(
      target.windowId,
      toRemoteControlInput(target, action),
      remoteReplyTimeoutMs(action.kind),
    );
    return fromRemoteReply(reply);
  };
  // ブラウザー版MCの画面を開く口（Issue #2517）。Managerは後で組み立てるので入れ物で渡す
  const openWebMissionControl: { current?: WebMissionControlOpen } = {};
  registerMissionControlWeb(
    context,
    log,
    () =>
      [{ windowId, sessions: currentWindowSessions() }, ...sessionHubReader.getOthers()].flatMap(
        (owner) =>
          owner.sessions.map(({ provider, threadId, handoffKept }) => ({
            windowId: owner.windowId,
            provider,
            threadId,
            handoffKept,
          })),
      ),
    controlSessionAnywhere,
    () => openWebMissionControl.current,
  );
  // エージェント向けの口（design.md §16.21「宛先解決の統合」、Issue #1274）。
  // `WorkflowRunner`はこれより前に作られるため、`messaging.sessionBridge`は毎回
  // この変数を読む関数として渡してある（値そのものではなく）
  // 一覧には会話の内容から付けたタイトルが載るため、ローカルの会話は他の会話のモデルへ見せない（Issue #2422）
  const isLocalConversation = (session: SharedSession): boolean =>
    session.provider === 'claude'
      ? claudeChat.mustStayLocal(session.threadId)
      : chat.mustStayLocal(session.threadId);
  sessionBridgeHolder.current = {
    listSessions: () => [
      ...antigravity.messagingSessions(windowId),
      ...currentWindowSessions()
        .filter((session) => !isLocalConversation(session))
        .map((session) => toSessionSummary(windowId, session, windowId)),
      ...sessionHubReader
        .getOthers()
        .flatMap((other) =>
          other.sessions
            .filter((session) => !isLocalConversation(session))
            .map((session) => toSessionSummary(other.windowId, session, windowId)),
        ),
    ],
    send: async (target, body) => {
      if (target.provider === 'antigravity')
        return antigravity.receiveMessage(
          target.windowId === windowId ? target.threadId : '',
          body,
        );
      return sendAgentMessage(
        controlSessionAnywhere,
        { ...target, provider: target.provider },
        body,
      );
    },
    ask: async (target, question) => {
      if (target.provider === 'antigravity')
        return { ok: false, error: 'Antigravityにはsend_messageを使ってください。' };
      const result = await controlSessionAnywhere(
        { ...target, provider: target.provider },
        { kind: 'sideQuestion', text: question },
      );
      return { ok: result.ok, error: result.error, questionId: result.sideQuestion?.id };
    },
    askResult: async (target, questionId) => {
      if (target.provider === 'antigravity')
        return { ok: false, error: 'Antigravityのサイド質問には対応していません。' };
      const result = await controlSessionAnywhere(
        { ...target, provider: target.provider },
        {
          kind: 'sideQuestionResult',
          sideQuestionId: questionId,
        },
      );
      const side = result.sideQuestion;
      if (!result.ok || side === undefined) {
        return { ok: false, error: result.error ?? '問いの進み具合を読めませんでした' };
      }
      return { ok: true, status: side.status, answer: side.answer, reason: side.error };
    },
  };
  // 通常の会話（`codex.newChat` / `claude.newChat`）にもメッセージング用のMCPサーバを
  // 見せる（Issue #1305）。ウィンドウにつき1つのHTTPサーバを立て、セッションごとに
  // トークン付きのURLを発行する。立ち上がりは非同期で、完了前に開かれた会話には
  // サーバが渡らない（その会話は従来どおり他セッションと話せないまま動く）
  if (readSessionMessagingEnabled()) {
    // 複数セッションの議論（Issue #2418）。拡張の終了時に実行中の議論を中断する
    const discussionHost = createDiscussionPortProvider({
      windowId,
      bridge: () => sessionBridgeHolder.current,
      antigravitySideAsk: (threadId, text, signal, timeoutMs) =>
        antigravity.sideAsk(threadId, text, signal, timeoutMs),
      log: { info: (message) => log.info(message), warn: (message) => log.warn(message) },
    });
    context.subscriptions.push({ dispose: () => discussionHost.dispose() });
    void startSessionMessagingHost({
      windowId,
      sessionBridge: () => sessionBridgeHolder.current,
      recordSessionLink,
      recallLineage: (args) =>
        recallLineage(
          context.globalStorageUri.fsPath,
          args,
          (id) =>
            claudeChat.mustStayLocal(id) ||
            chat.mustStayLocal(id) ||
            antigravity.local?.mustStayLocal(id) === true,
        ),
      discussion: discussionHost.get,
      logPort: { error: (message) => log.error(message) },
      toolUsageMetrics: { enabled: readToolUsageMetricsEnabled, log: (line) => log.info(line) },
      configDir: path.join(context.globalStorageUri.fsPath, 'session-messaging-mcp'),
    })
      .then((host) => {
        chat.setSessionMessaging(host);
        claudeChat.setSessionMessaging(host);
        antigravity.messaging = host;
        context.subscriptions.push({ dispose: () => void host.close() });
        log.info('セッション間メッセージングのMCPサーバを起動しました');
      })
      .catch((e: unknown) => {
        log.warn(
          `セッション間メッセージングのMCPサーバを起動できませんでした: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
  }
  // ChatGPT（Web）で画像を生成するMCPサーバ（Issue #1901）。設定がoffでなければ
  // ウィンドウにつき1つ起動し、以後に開く会話へURLを渡す。無効へ戻した後や信頼されて
  // いないワークスペースでは、新しく開く会話へ渡さない
  let imageGenerationHost: Promise<ImageGenerationMcpHost> | undefined;
  let imageGenerationReady: ImageGenerationMcpHost | undefined;
  let imageGenerationDisposed = false;
  // `ask`で「このウィンドウ中は許可」を選んだ後は確認しない
  let imageGenerationAllowedForWindow = false;
  let imageGenerationConsent: Promise<boolean> | undefined;
  const askImageGenerationConsent = async (prompt: string): Promise<boolean> => {
    const once = '今回だけ許可';
    const forWindow = 'このウィンドウ中は許可';
    // 指示文は外部由来。改行で本文を偽装されないよう1行にする
    const shown = sanitizeInlineText(prompt, 200);
    const choice = await vscode.window.showWarningMessage(
      `エージェントがChatGPT（Web）で画像を生成しようとしています。ログイン中のChromeを操作し、生成枠を使います。\n指示: ${shown}`,
      { modal: true },
      once,
      forWindow,
    );
    if (choice === forWindow) imageGenerationAllowedForWindow = true;
    return choice === once || choice === forWindow;
  };
  const ensureImageGenerationHost = (): void => {
    if (imageGenerationHost !== undefined || readWebGptImageGenerationMode() === 'off') {
      return;
    }
    imageGenerationHost = startImageGenerationMcpHost({
      readEndpoint: () =>
        vscode.workspace
          .getConfiguration('agent.webGpt')
          .get<string>('cdpEndpoint', DEFAULT_CDP_ENDPOINT),
      outputDir: path.join(context.globalStorageUri.fsPath, 'webgpt-images'),
      configDir: path.join(context.globalStorageUri.fsPath, 'webgpt-image-mcp'),
      checkAvailable: async (prompt) => {
        const mode = readWebGptImageGenerationMode();
        if (mode === 'off') {
          return 'WebGPTでの画像生成は設定agent.webGpt.imageGeneration.modeでoffになっています';
        }
        if (!vscode.workspace.isTrusted) {
          return 'WebGPTでの画像生成には信頼済みワークスペースが必要です';
        }
        if (mode === 'always' || imageGenerationAllowedForWindow) {
          return undefined;
        }
        // 同時に複数の呼び出しが来ても、確認は1回にまとめる
        imageGenerationConsent ??= askImageGenerationConsent(prompt).finally(() => {
          imageGenerationConsent = undefined;
        });
        return (await imageGenerationConsent) ? undefined : '利用者が画像生成を許可しませんでした';
      },
      logWarn: (message) => log.warn(message),
      logInfo: (message) => log.info(message),
    });
    imageGenerationHost
      .then((host) => {
        // 起動の完了より先に止まった場合は、閉じたホストを会話へ渡さない
        if (!imageGenerationDisposed) imageGenerationReady = host;
        log.info('WebGPT画像生成のMCPサーバを起動しました');
      })
      .catch((e: unknown) => {
        // 次に設定を切り替えたときに起動し直せるようにする
        imageGenerationHost = undefined;
        log.warn(
          `WebGPT画像生成のMCPサーバを起動できませんでした: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
  };
  const imageGenerationMcp = (): ImageGenerationMcpHost | undefined =>
    readWebGptImageGenerationMode() !== 'off' && vscode.workspace.isTrusted
      ? imageGenerationReady
      : undefined;
  chat.setImageGenerationMcp(imageGenerationMcp);
  claudeChat.setImageGenerationMcp(imageGenerationMcp);
  // 起動の完了より先に拡張機能が止まっても閉じられるよう、起動前に登録しておく
  context.subscriptions.push({
    dispose: () => {
      // 閉じた後に開く会話へ、消した設定ファイルのパスを渡さない
      imageGenerationDisposed = true;
      imageGenerationReady = undefined;
      void imageGenerationHost?.then((host) => host.close()).catch(() => undefined);
    },
  });
  ensureImageGenerationHost();
  // Mission Control（Issue #2136）。全ウィンドウのセッションと待ち項目
  // から1画面を作り、操作も同じ`controlSessionAnywhere`を通す
  const missionControlRepoResolver = createRepoResolver();
  const missionControlActivitySince = new ActivitySince();
  // レビュー待ち（Issue #2138の1）。gitは裏で1件ずつ走らせ、結果が変わったら画面を更新する
  const missionControlReview = new ReviewTracker(withSafeGitConfig(nodeGitCommandRunner), () =>
    refreshMissionControls(),
  );
  // Reloadで切れた会話（Issue #2138の3）。前回の起動で実行中だった分を読み出して「再開待ち」にする
  const runningTurnJournal = new RunningTurnJournal({
    get: () => context.workspaceState.get(RUNNING_TURNS_KEY),
    update: (value) => context.workspaceState.update(RUNNING_TURNS_KEY, value),
  });
  const missionControlResumable = new Map(
    runningTurnJournal.takePrevious().map((entry) => [resumeKey(entry), entry] as const),
  );
  /** このウィンドウの会話（再開待ち・Reloadの確認に使う軽い一覧）。 */
  const currentWindowManagedSessions = (): RunningTurnSession[] => [
    ...chat.managedSessions().map((session) => ({ ...session, provider: 'codex' as const })),
    ...claudeChat.managedSessions().map((session) => ({ ...session, provider: 'claude' as const })),
  ];
  // 画面ごとに作る。読み込み直しや選択の切り替えで、別の画面の待ち合わせを取り消さないため
  // （ブラウザーのタブ、Issue #2517）
  const createGitChangeController = () =>
    new GitChangeController(nodeGitCommandRunner, (root) =>
      vscode.workspace.textDocuments.some(
        (doc) => doc.isDirty && doc.uri.scheme === 'file' && isPathWithinRoot(doc.uri.fsPath, root),
      ),
    );
  // 会話より長く残るので、画面や会話とは別に持つ（Issue #2430）
  const devServers = new DevServers({
    spawn: spawnDevServer,
    probe: (port) => probeLoopbackPort(port),
    owns: (group, port) => groupListensOn(group, port),
  });
  context.subscriptions.push(devServers);
  // 画面を閉じても交代を続けるので、画面とは別に持つ（Issue #2428）
  const takeoverGit = withSafeGitConfig(nodeGitCommandRunner);
  const takeoverManager = (provider: TakeoverProvider) =>
    provider === 'codex' ? chat : provider === 'claude' ? claudeChat : antigravity;
  const takeovers = new Takeovers({
    owners: takeoverOwners,
    source: ({ provider, sessionId }) => takeoverManager(provider).takeoverSource(sessionId),
    open: (provider, cwd, onRef) => takeoverManager(provider).openTakeoverSuccessor(cwd, onRef),
    isOpen: ({ provider, sessionId }) =>
      takeoverManager(provider).hasOpenSession(sessionId) ||
      (provider === 'codex' && chat.hasMissionControlSession(sessionId)) ||
      (provider === 'antigravity' &&
        missionControl.conversations
          .sessionEndpoints()
          .some(
            (endpoint) => endpoint.provider === 'antigravity' && endpoint.threadId === sessionId,
          )),
    capture: captureSourceIdentity,
    changes: (cwd) => readUncommittedChanges(takeoverGit, cwd),
    notify: (outcome) => void vscode.window.showInformationMessage(`担当CLIの交代: ${outcome}`),
    log,
  });
  // 画面を閉じた後に分岐先の起動が失敗しても元へ返すので、画面とは別に持つ（Issue #2429）
  const restorer = new Restorer({
    source: ({ provider, sessionId }) =>
      provider === 'antigravity'
        ? antigravity.restoreSource(sessionId)
        : (provider === 'codex' ? chat : claudeChat).restoreSource(sessionId),
    running: () => [
      ...currentWindowManagedSessions()
        .filter((session) => session.activity !== 'idle')
        .map(({ provider, threadId, cwd, title }) => ({
          provider,
          sessionId: threadId,
          cwd: cwd ?? '',
          title,
        })),
      // 共通画面だけで開いている会話とAntigravityは、上の一覧に出ない。
      // Antigravityは待機中に空文字を返すので、空も動いていない扱いにする
      ...[...tabSessionEndpoints(), ...missionControl.conversations.sessionEndpoints()]
        .filter((endpoint) => !!endpoint.request)
        .map(({ provider, threadId, cwd, title }) => ({
          provider,
          sessionId: threadId,
          cwd,
          title,
        })),
    ],
    unsaved: (files) => {
      const targets = new Set(files);
      return vscode.workspace.textDocuments
        .filter((doc) => doc.isDirty && targets.has(doc.uri.fsPath))
        .map((doc) => vscode.workspace.asRelativePath(doc.uri));
    },
    backupRoot: path.join(context.globalStorageUri.fsPath, 'restore-backups'),
    notify: (message) => void vscode.window.showErrorMessage(message),
    log,
  });
  const missionControlHost = createMissionControlHost({
    restorer,
    review: missionControlReview,
    devServers,
    takeover: {
      takeovers,
      identify: (provider) =>
        identity.resolveIdentity({ provider, environmentId: hostEnvironmentId }),
      // Antigravityの詳細は別の画面なので、タブと作業フォルダーをここで確かめる
      antigravityPlace: (sessionId) => {
        if (!vscode.workspace.isTrusted) return undefined;
        const cwd = antigravity.takeoverPlace(sessionId);
        return cwd !== undefined &&
          vscode.workspace.workspaceFolders?.some(
            ({ uri }) => uri.scheme === 'file' && uri.fsPath === cwd,
          )
          ? cwd
          : undefined;
      },
    },
    conversationCwd: (target) =>
      target.provider === 'claude' ? claudeChat.gitSession(target.sessionId)?.cwd : target.rootId,
    gitScreen: {
      controller: createGitChangeController(),
      resolve: (target) => {
        if (!vscode.workspace.isTrusted || target.windowId !== windowId) return undefined;
        if ('sessionId' in target) {
          // ClaudeのrootIdは不透明な登録ID。通常タブが起動したプロセスのcwdだけを使う。
          // CodexとACPは登録時の作業フォルダーをそのままrootIdにしている。
          const session =
            target.provider === 'claude'
              ? claudeChat.gitSession(target.sessionId)
              : { cwd: target.rootId, session: target };
          if (
            !session ||
            !vscode.workspace.workspaceFolders?.some(
              ({ uri }) => uri.scheme === 'file' && uri.fsPath === session.cwd,
            )
          )
            return undefined;
          return target.provider === 'codex'
            ? { ...session, verify: () => chat.matchesThreadRoot(target.sessionId, session.cwd) }
            : session;
        }
        if (target.provider === 'codex') return chat.gitSession(target.threadId);
        if (target.provider === 'claude') return claudeChat.gitSession(target.threadId);
        return undefined;
      },
    },
    git: withSafeGitConfig(nodeGitCommandRunner),
    windowId,
    resumable: missionControlResumable,
    forgetResumable: (entry) => runningTurnJournal.forget(entry),
    openThread: (provider, threadId, title, cwd) =>
      (provider === 'codex' ? chat : claudeChat).openThread(threadId, title, cwd),
    runningTurnCount: () =>
      currentWindowManagedSessions().filter((session) => isRunningTurn(session.activity)).length,
    showMissionControl: () => showMissionControl(),
    log,
  });
  context.subscriptions.push(
    ...missionControlHost.disposables,
    { dispose: () => missionControlReview.dispose() },
    { dispose: () => runningTurnJournal.dispose() },
  );
  /**
   * Mission Controlへ最後に渡した履歴。開き直す要求の突き合わせに使う。画面ごと（VS Code版と
   * ブラウザーのタブごと。Issue #2518）に持ち、別の画面の読み込みで照合先を差し替えない。
   */
  interface McHistoryCache {
    /** 一覧に載せた履歴（Issue #2149の3）。 */
    sessions: SessionSummary[];
    /** 一覧に無い（目録・handoffだけで知っている）履歴（Issue #2178）。 */
    offList: McOffListSession[];
    /** 直前の履歴で、件数の上限により載せなかった古いセッションの数（Issue #2178）。 */
    omitted: number;
  }
  const newHistoryCache = (): McHistoryCache => ({ sessions: [], offList: [], omitted: 0 });
  const missionControlHistoryCache = newHistoryCache();
  const resumeHistoryIn =
    (cache: McHistoryCache) => async (provider: 'codex' | 'claude', threadId: string) => {
      // webviewから届いたidは、直前に渡した履歴に載っていたものだけを開く
      const target = resolveHistoryOpen(cache.sessions, cache.offList, provider, threadId);
      return openHistoryTarget(target, {
        unarchive: (id) => actions.run('unarchive', id),
        unarchived: (session) => {
          log.info(`Mission Control: 履歴から再開するためarchiveを解除しました（${session.id}）`);
          cache.sessions = cache.sessions.map((s) =>
            s === session ? { ...s, archived: false } : s,
          );
          cache.offList = cache.offList.map((s) =>
            s.provider === session.provider && s.threadId === session.id
              ? { ...s, archived: false }
              : s,
          );
        },
        open: (session) => openSession(chat, claudeChat, log, session),
      });
    };
  // 履歴を読むだけでthread/listやタイトル補完用のapp-serverを起動しない。
  const historyProviders = new ProviderRegistry([
    new CodexProvider(new SessionStore(nodeFileSystem, paths, cache)),
    claude,
  ]);
  // 通常タブの会話はどの画面からも照合する。共通画面の会話は、その画面のManagerの分だけを
  // 照合する（別の画面のendpointをrevealすると、その画面の側で会話が選ばれるため）
  const tabSessionEndpoints = () => [
    ...chat.sessionEndpoints(),
    ...claudeChat.sessionEndpoints(),
    ...antigravity.sessionEndpoints(),
  ];
  const readHistoryIn =
    (cache: McHistoryCache) =>
    async (item: McHistoryItem, whole = false): Promise<HistoryBody> => {
      const unrecorded = (text: string): HistoryBody => ({ text, recorded: false, complete: true });
      if (item.provider === 'antigravity') return unrecorded('');
      const session = cache.sessions.find(
        (s) =>
          s.provider === item.provider && s.id === item.threadId && (s.cwd ?? '') === item.cwdFull,
      );
      const listed = session
        ? item.provider === 'claude'
          ? session.transcriptPath
          : session.rolloutPath
        : cache.offList.find(
            (s) =>
              s.provider === item.provider &&
              s.threadId === item.threadId &&
              (s.cwd ?? '') === item.cwdFull,
          )?.transcriptPath;
      if (whole) {
        return readWholeRecord(
          item.provider,
          listed,
          () =>
            item.provider === 'claude'
              ? claudeStore.resolveTranscriptPathOrThrow(item.threadId)
              : store.resolveRolloutPathOrThrow(item.threadId),
          (message) => log.warn(message),
        );
      }
      const file =
        listed ??
        (session
          ? item.provider === 'claude'
            ? await claudeStore.resolveTranscriptPath(item.threadId)
            : await store.resolveRolloutPath(item.threadId)
          : undefined);
      if (!file) return unrecorded(item.firstPrompt ?? item.handoffRequest ?? '');
      return readRecordBody(item.provider, file);
    };
  const resumeOpeningIn =
    (cache: McHistoryCache) =>
    async (item: McHistoryItem): Promise<string | undefined> => {
      if (!vscode.workspace.isTrusted) return '信頼済みのワークスペースで再開してください';
      if (item.provider === 'antigravity') {
        return resumeAntigravity(antigravity, item);
      }
      const target = resolveHistoryOpen(
        cache.sessions,
        cache.offList,
        item.provider,
        item.threadId,
      );
      if (target.kind === 'error') return target.message;
      if ((target.session.cwd ?? '') !== item.cwdFull)
        return '作業場所が変わりました。履歴を開き直してください';
      return resumeHistoryIn(cache)(item.provider, item.threadId);
    };
  const openings = new SessionOpenings(
    windowId,
    () => [...tabSessionEndpoints(), ...missionControl.conversations.sessionEndpoints()],
    readHistoryIn(missionControlHistoryCache),
    resumeOpeningIn(missionControlHistoryCache),
  );
  antigravity.onSessionEnded = openings.ended;
  // 状態の通知は間引かれ、閉じると待っていた分が捨てられる。一覧から消える前に最後の費用を記録する
  // （Issue #2819）
  chat.onSessionEnded = claudeChat.onSessionEnded = (endpoint) => {
    workHistory.observeSessions(currentWindowSessions());
    openings.ended(endpoint);
  };
  const missionControlStateDir = path.join(context.globalStorageUri.fsPath, 'mission-control');
  const handoffLedger = new HandoffLedger(
    path.join(context.globalStorageUri.fsPath, 'handoff'),
    path.join(missionControlStateDir, HANDOFF_LEDGER_INDEX_FILE),
    log,
  );
  /** 申し送りの先頭を読む。台帳に載っているファイルだけを読む（webviewの名前でパスを組ませない。Issue #2416）。 */
  const readHandoffHead = async (name: string): Promise<string | undefined> => {
    const file = handoffLedger.pathOf(name);
    if (file === undefined) return undefined;
    // 台帳のディレクトリの外を指すsymlinkは辿らない（Windowsには無いので0）
    const flags = fsPromises.constants.O_RDONLY | (fsPromises.constants.O_NOFOLLOW ?? 0);
    const handle = await fsPromises.open(file, flags);
    try {
      // 参照資料の本文の上限（2万字）に足りる分だけ読む
      const buffer = Buffer.alloc(128 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      // 途中で切れた末尾のマルチバイト文字は捨てる（streamにすると次の呼出し待ちで出さない）
      return new TextDecoder().decode(buffer.subarray(0, bytesRead), { stream: true });
    } finally {
      await handle.close();
    }
  };
  /** 系列の年表が読む記録（Issue #2742）。会話記録の場所は、履歴の一覧にあればそれを使う。 */
  const lineageSourcesIn = (
    cache: McHistoryCache,
  ): Omit<LineageEntrySources, 'relations' | 'title'> =>
    lineageEntrySources({
      storage: context.globalStorageUri.fsPath,
      ledger: handoffLedger,
      readNote: readHandoffHead,
      listedPath: (provider, sessionId) => {
        const listed = cache.sessions.find((s) => s.provider === provider && s.id === sessionId);
        return (
          (provider === 'claude' ? listed?.transcriptPath : listed?.rolloutPath) ??
          cache.offList.find((s) => s.provider === provider && s.threadId === sessionId)
            ?.transcriptPath
        );
      },
      claudeStore,
      codexStore: store,
      warn: (message) => log.warn(message),
    });
  const sessionCatalog = new SessionCatalog(
    path.join(missionControlStateDir, SESSION_CATALOG_FILE),
    log,
  );
  antigravity.onHistoryNote = (note) => {
    void sessionCatalog.noteAntigravity(note).catch((e: unknown) => {
      log.warn(`Antigravityの会話を目録へ書き留められませんでした: ${String(e)}`);
    });
  };
  // 全期間の履歴は件数が多く、ライブの一覧の解決結果（上限256件）を押し出さないよう別に持つ
  const missionControlHistoryRepoResolver = createRepoResolver(undefined, 5_000);
  // 利用枠はステータスバーとMission Control（Issue #2162）が同じ値を読む。MCのタブはReload後に
  // 早く復元されうるので、MCより先に作っておく
  const usageBar = new UsageStatusBar();
  context.subscriptions.push(usageBar);
  // 作業履歴（Issue #2175）。自ウィンドウのセッションのイベントと、利用枠の値を取得のたびに残す
  const workHistory = new WorkHistoryRecorder({
    store: new WorkHistoryStore(context.globalStorageUri.fsPath, (message) => log.warn(message)),
    windowId,
    retentionDays: () =>
      normalizeRetentionDays(
        vscode.workspace
          .getConfiguration('agent')
          .get<unknown>('missionControl.historyRetentionDays'),
      ),
    issueWorkOf: (provider, threadId) => {
      const state = (provider === 'codex' ? chat : claudeChat).getChatState(threadId);
      return state === undefined ? undefined : collectIssueWork(state);
    },
    lineageIdOf: (threadId) =>
      lineageRootOf(context.globalStorageUri.fsPath, threadId, (message) => log.warn(message)),
  });
  void workHistory.pruneIfDue(true);
  stopWorkHistoryOnDeactivate = () => workHistory.stop();
  // ターンごとの利用量（Issue #2432）。作業履歴とは別のファイルへ、1ターン1行で残す。
  // 保持日数は作業履歴と同じ設定。ターンの終了時に1行書くだけなので同期で書き、閉じる直前の分を落とさない
  const turnUsage = new TurnUsageStore(context.globalStorageUri.fsPath, (message) =>
    log.warn(message),
  );
  const turnUsageRetentionDays = (): number =>
    normalizeRetentionDays(
      vscode.workspace
        .getConfiguration('agent')
        .get<unknown>('missionControl.historyRetentionDays'),
    );
  // 会話の終了時の予測（Issue #2440）。利用量の追記の後に、非同期で計算して別のファイルへ残す。
  // 失敗はログに残すだけで、ターンの処理も利用量の記録も止めない。保持日数は利用量の履歴と同じ
  const usageForecastStore = new UsageForecastStore(context.globalStorageUri.fsPath, (message) =>
    log.warn(message),
  );
  const usageForecastSettings = () => ({
    prices: parseTokenPrices(
      vscode.workspace.getConfiguration('agent').get<unknown>('missionControl.tokenPrices'),
    ),
    retentionDays: turnUsageRetentionDays(),
  });
  const usageForecastRunner = new UsageForecastRunner({
    globalStorageDir: context.globalStorageUri.fsPath,
    store: usageForecastStore,
    settings: usageForecastSettings,
    onError: (message) => log.warn(message),
  });
  const pruneTurnUsage = (): void => {
    void turnUsage.prune(Date.now(), turnUsageRetentionDays()).catch((e: unknown) => {
      log.warn(`利用量の履歴を整理できませんでした: ${e instanceof Error ? e.message : String(e)}`);
    });
    void usageForecastStore.prune(Date.now(), turnUsageRetentionDays()).catch((e: unknown) => {
      log.warn(`終了時の予測を整理できませんでした: ${e instanceof Error ? e.message : String(e)}`);
    });
  };
  setTurnUsageSink((report) => {
    turnUsage.appendSync(report);
    usageForecastRunner.enqueue(report);
    candidates.recordUsage(report);
  });
  pruneTurnUsage();
  const turnUsagePruneTimer = setInterval(pruneTurnUsage, TURN_USAGE_PRUNE_INTERVAL_MS);
  setWorkHistoryHandoffSink((provider, parentThreadId, childThreadId, detail) => {
    workHistory.recordHandoff(provider, parentThreadId, childThreadId, detail);
    // セッションごとのつながり記録へも親子を残す（Issue #2372）。失敗は握りつぶして引き継ぎを止めない
    void recordHandoffLinks(context.globalStorageUri.fsPath, {
      provider,
      parent: parentThreadId,
      child: childThreadId,
      ...detail,
    }).then(() => reloadLineageOrigin(provider, childThreadId));
  });
  // 分岐の親子も残す（Issue #2399）。書けなければ記録へ残し、分岐そのものは止めない
  setForkLinkSink((provider, parentThreadId, childThreadId) => {
    void recordForkLinks(context.globalStorageUri.fsPath, {
      provider,
      parent: parentThreadId,
      child: childThreadId,
    }).then((written) => {
      if (!written) log.warn(`[sessionLinks] ${provider}の分岐の記録を書けませんでした`);
      // 会話の上部の帯は、Antigravityの画面には無い
      else if (provider !== 'antigravity') reloadLineageOrigin(provider, childThreadId);
    });
  });
  // 処理記録の出力（Issue #2433）。既定は無効で、設定の変更は開いている全ウィンドウへ届く
  const spanExporter = new SpanExporter({
    fetch: (url, init) => fetch(url, init),
    now: Date.now,
    warn: (message) => log.warn(message),
  });
  spanExporter.configure(readSpanExportConfig());
  setRunSpanSink(spanExporter);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(SPAN_EXPORT_SECTION)) {
        spanExporter.configure(readSpanExportConfig());
      }
    }),
    {
      dispose: () => {
        setRunSpanSink(undefined);
        spanExporter.dispose();
      },
    },
  );
  const workHistoryTimer = setInterval(() => {
    workHistory.observeSessions(currentWindowSessions());
  }, WORK_HISTORY_OBSERVE_INTERVAL_MS);
  context.subscriptions.push(
    usageBar.onDidChange(() => {
      workHistory.observeUsage(buildMcUsage(usageBar.current(), Date.now()));
    }),
    // 保持日数を縮めたら、6時間ごとの削除を待たずに消す
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('agent.missionControl.historyRetentionDays')) {
        void workHistory.pruneIfDue(true);
        pruneTurnUsage();
      }
    }),
    {
      dispose: () => {
        clearInterval(workHistoryTimer);
        clearInterval(turnUsagePruneTimer);
        setTurnUsageSink(undefined);
        usageForecastRunner.stop();
        setWorkHistoryHandoffSink(undefined);
        setForkLinkSink(undefined);
        workHistory.stop();
      },
    },
  );
  /** Mission Controlからの新規起動で会話を開く（Issue #2137。`prompt`が空なら開くだけ）。 */
  const startMissionControlChat = (
    provider: McProvider,
    cwd: string,
    prompt: string,
    launchSettings: EffectiveLaunchSettings | undefined,
    background = false,
  ): Promise<string | undefined> => {
    // 起動オプション（Issue #2149の2）は`agent.openPresetChat`と同じく`taskConfig`で渡す
    if (provider === 'codex') {
      const config: CodexConfig | undefined =
        launchSettings === undefined
          ? undefined
          : {
              ...readConfig().codex,
              model: launchSettings.model,
              reasoningEffort: launchSettings.effort,
              approvalMode: launchSettings.approvalMode,
              sandbox: launchSettings.sandbox || readConfig().codex.sandbox,
            };
      // プロファイルのIDは起動の検証で一覧と照合済み。会話側でも保存先から引き直し、解決できなければ
      // 既定のアカウントでは開かない（Issue #2427）
      const profileId = launchSettings?.profile;
      return prompt.trim() === ''
        ? launchSettings?.local === undefined
          ? chat.openNew(cwd, config, undefined, false, undefined, profileId)
          : chat.openNewLocal(cwd, launchSettings.local, config)
        : chat.openNewWithPrompt(
            cwd,
            prompt,
            undefined,
            config,
            launchSettings?.confirmSend,
            profileId,
            launchSettings?.local,
            background,
            launchSettings?.isProfilePicked,
          );
    }
    const config: ClaudeConfig | undefined =
      launchSettings === undefined
        ? undefined
        : {
            ...readClaudeConfig().claude,
            model: launchSettings.model,
            effort: launchSettings.effort,
            permissionMode: launchSettings.approvalMode,
          };
    // プロファイルのIDは拡張側で保存先と照合して解決する（Issue #2427）
    return prompt.trim() === ''
      ? launchSettings?.local === undefined
        ? claudeChat.openNewWithProfile(cwd, config, launchSettings?.profile)
        : claudeChat.openNewLocal(cwd, launchSettings.local, config)
      : claudeChat.openNewWithPrompt(
          cwd,
          prompt,
          config,
          launchSettings?.confirmSend,
          launchSettings?.profile,
          launchSettings?.local,
          background,
          launchSettings?.isProfilePicked,
        );
  };
  const openMissionControlChat = async (
    ...args: Parameters<typeof startMissionControlChat>
  ): Promise<string | undefined> => {
    const [provider, , prompt, launchSettings] = args;
    const id = await startMissionControlChat(...args);
    // 入力欄に下書きを残して開いたときも、選んだmodelとeffortで最初の指示を送る（Issue #2844）
    if (prompt.trim() === '' && launchSettings?.isProfilePicked === true) {
      (provider === 'codex' ? chat : claudeChat).notePickedAtLaunch(id);
    }
    return id;
  };
  // 起動値に効くCLIの設定ファイル（採用元を開く・確認のやり直し。Issue #2405）
  const launchSettingFiles = (): { claude: string; codex: string } => ({
    claude: `${claudeDirs.home}/settings.json`,
    codex: paths.configToml,
  });
  let lastEndpointWarnings = '';
  const launchCatalog = async (): Promise<LaunchCatalog> => {
    const [toml, json] = await Promise.all([
      nodeFileSystem.readTextFile(paths.configToml),
      nodeFileSystem.readTextFile(`${claudeDirs.home}/settings.json`),
    ]);
    const codexConfig = readConfig().codex;
    const claudeConfig = readClaudeConfig().claude;
    const { presets, invalidFields } = readSessionPresetsConfig();
    return {
      models: {
        codex: settings.cachedModelCandidates('codex'),
        claude: settings.cachedModelCandidates('claude'),
      },
      presets,
      invalidFields,
      bypass: codexConfig.bypassApprovalsAndSandbox === true,
      claudeArgs: claudeConfig.additionalArgs,
      codexDefaults: extractDefaults(toml ?? ''),
      claudeDefaults: extractClaudeDefaults(json ?? ''),
      baseline: readSafetyBaseline(),
      localEndpoints: readLocalInferenceEndpoints().endpoints,
      // 索引が壊れていても起動の設定は出す（プロファイルの選択だけを空にし、理由はログへ）
      claudeProfiles: (
        await claudeProfileStore.list().catch((e: unknown) => {
          log.warn(
            `Claudeのプロファイルを読めません: ${e instanceof Error ? e.message : String(e)}`,
          );
          return [];
        })
      ).map((p) => ({ id: p.id, name: p.name })),
      codexProfiles: (
        await codexProfiles.list().catch((e: unknown) => {
          log.warn(
            `Codexのプロファイルを読めません: ${e instanceof Error ? e.message : String(e)}`,
          );
          return [];
        })
      ).map((p) => ({ id: p.id, name: p.name })),
      settingLayers: readLaunchSettingLayers(),
      current: {
        codex: {
          model: codexConfig.model,
          effort: codexConfig.reasoningEffort,
          approval: codexConfig.approvalMode,
        },
        claude: {
          model: claudeConfig.model,
          effort: claudeConfig.effort,
          approval: claudeConfig.permissionMode,
        },
      },
    };
  };
  const missionControlLauncher = createMissionControlLauncher({
    resolveRepo: missionControlRepoResolver,
    globalState: context.globalState,
    openFolders: () =>
      (vscode.workspace.workspaceFolders ?? [])
        .filter((folder) => folder.uri.scheme === 'file')
        .map((folder) => folder.uri.fsPath),
    sessionCwds: () => [
      ...currentWindowSessions().map((session) => session.cwd),
      ...sessionHubReader
        .getOthers()
        .flatMap((window) => window.sessions.map((session) => session.cwd)),
    ],
    historyCwds: async () =>
      (await store.list({ scope: 'all', workspaceFolders: [], maxEntries: 200 })).sessions.map(
        (session) => session.cwd,
      ),
    // Todoからの起動（Issue #2180）は送らずに入力欄へ入れる。先に会話を開いてから入れる
    open: (provider, cwd, prompt, launchSettings, draft, background) =>
      openSessionWithDraft(
        {
          open: (p, dir, text, settings) =>
            openMissionControlChat(p, dir, text, settings, background),
          insertDraft: (p, id, text) =>
            (p === 'codex' ? chat : claudeChat).insertComposerDraft(id, text),
          warn: (message) => log.warn(message),
        },
        provider,
        cwd,
        prompt,
        launchSettings,
        draft,
      ),
    loadModels: async () => {
      await Promise.all([settings.modelCandidates('codex'), settings.modelCandidates('claude')]);
    },
    catalog: launchCatalog,
    localEndpoints: async () => {
      const { endpoints, warnings } = readLocalInferenceEndpoints();
      // 画面の表示中は繰り返し呼ばれるため、同じ警告を何度も残さない（Issue #2436）
      const joined = warnings.join('\n');
      if (joined !== lastEndpointWarnings) {
        for (const warning of warnings) {
          log.warn(warning);
        }
      }
      lastEndpointWarnings = joined;
      const [models, servers] = await Promise.all([
        listEndpointModels(endpoints),
        Promise.all(endpoints.map(({ baseUrl }) => inferenceServers.describe(baseUrl))),
      ]);
      return models.map((endpoint, index) => {
        const server = servers[index];
        return server === undefined ? endpoint : { ...endpoint, server: toMcLocalServer(server) };
      });
    },
    localServer: (request) =>
      runLocalServerRequest(inferenceServers, readLocalInferenceEndpoints().endpoints, request),
    manageModels: openModelManager,
    settingFiles: launchSettingFiles,
    antigravity,
    log,
  });
  /** 案の状態を決めるのに使う、開いている会話。共通画面だけで開いている会話も含める。 */
  const candidateSessions = (): CandidateSession[] => [
    ...currentWindowManagedSessions().map(({ provider, threadId, cwd, activity }) => ({
      provider,
      threadId,
      cwd: cwd ?? '',
      busy: activity !== 'idle',
      needsReply: activity === 'approvalPending',
      costUsd:
        provider === 'claude'
          ? claudeChat.getChatState(threadId)?.sessionCost?.totalCostUsd
          : undefined,
    })),
    ...[...tabSessionEndpoints(), ...missionControl.conversations.sessionEndpoints()].map(
      candidateSessionOf,
    ),
  ];
  // 画面を閉じても案の順番を進めるので、画面とは別に持つ（Issue #2439）
  void removeStaleTempDirs(Date.now()).catch((error: unknown) => {
    log.warn(`複数案の比較: 一時フォルダーを片付けられませんでした: ${String(error)}`);
  });
  const candidates = new CandidateComparisons({
    git: withSafeGitConfig(nodeGitCommandRunner),
    memento: context.workspaceState,
    sessions: candidateSessions,
    createWorktree: async (cwd, baseCommit) =>
      (await missionControlLauncher.createWorktree?.(cwd, baseCommit)) ?? {
        ok: false,
        error: '作業フォルダーを作れません。',
      },
    // 案の作業フォルダーと設定は、次の新規起動の候補や既定値にしない。待っていた案が後から
    // 始まっても、見ているタブを隠さない
    launch: async (request) => {
      const result = await missionControlLauncher.launch(request, {
        remember: false,
        background: true,
      });
      if (!result.ok) return result;
      return result.threadId === undefined
        ? { ok: false, error: '会話を開けませんでした。' }
        : { ok: true, threadId: result.threadId };
    },
    launchAntigravity: (request) => launchAntigravityCandidate(missionControlLauncher, request),
    confirm: async ({ message, detail, button }) =>
      (await vscode.window.showWarningMessage(message, { modal: true, detail }, button)) === button,
    unsaved: (root) =>
      vscode.workspace.textDocuments
        .filter(
          (doc) =>
            doc.isDirty && doc.uri.scheme === 'file' && isPathWithinRoot(doc.uri.fsPath, root),
        )
        .map((doc) => vscode.workspace.asRelativePath(doc.uri)),
    capture: captureSourceIdentity,
    runCommand: runVerifyCommand,
    realpath: (target) => fsPromises.realpath(target),
    now: Date.now,
    homeDir: nodeLocatorDeps.homedir(),
    log,
  });
  const observeCandidates = (): void => candidates.observe();
  // 一度も動かないまま止まった会話と、共通画面だけの会話は、状態の変化が届かないので見に行く
  const candidateTimer = setInterval(observeCandidates, CANDIDATE_OBSERVE_INTERVAL_MS);
  context.subscriptions.push(
    candidates,
    { dispose: () => clearInterval(candidateTimer) },
    chat.onDidChangeState(observeCandidates),
    claudeChat.onDidChangeState(observeCandidates),
  );
  // ブラウザー版のタブ（Issue #2517）。接続ごとにManagerを1つ作り、更新を全部へ配る
  const webMissionControls = new Set<MissionControlViewManager>();
  // ブラウザーのタブ用（Issue #2517）は`webOpenings`（タブ用の履歴の照合表）を渡す。履歴の一覧・
  // 読み込みの番号・照合表は画面ごとに持ち（Issue #2518）、別の画面の読み込みで巻き戻さない
  const createMissionControlManager = (
    hostPort: McHostPort,
    webOpenings?: (manager: MissionControlViewManager, history: McHistoryCache) => SessionOpenings,
  ): MissionControlViewManager => {
    const web = webOpenings !== undefined;
    const history = web ? newHistoryCache() : missionControlHistoryCache;
    let historyRequest = 0;
    let viewOpenings = openings;
    const manager: MissionControlViewManager = new MissionControlViewManager(
      () => {
        const otherWindows = sessionHubReader.getOthers();
        const sessions = [
          ...currentWindowSessions().map((session) => ({ ...session, windowId })),
          ...otherWindows.flatMap((window) =>
            window.sessions.map((session) => ({ ...session, windowId: window.windowId })),
          ),
        ];
        const snapshot = buildMissionControlSnapshot({
          sessions,
          reviews: missionControlReview.observe(
            sessions.map((session) => ({
              key: formatSessionTarget(session),
              cwd: session.cwd,
              activity: session.activity,
            })),
          ),
          resumable: [...missionControlResumable.values()],
          antigravitySessions: antigravity.missionControlSessions(),
          conversationPending: manager.conversations.pendingItems(),
          windowPending: [
            ...currentWindowPending(),
            ...otherWindows.flatMap((window) => window.pending ?? []),
          ],
          currentWindowId: windowId,
          resolveRepo: missionControlRepoResolver,
          activitySince: missionControlActivitySince,
          now: Date.now(),
          stallMs: readMissionControlStallMs(),
          replyWaitMs: readMissionControlReplyWaitMs(),
          // ピン留めの印は全ウィンドウ共通（Issue #2160）。他ウィンドウのセッションもここで引く
          isPinned: (provider, threadId) =>
            pinnedSessions.isPinned(pinKeyFor({ provider, id: threadId })),
        });
        const runsPort = missionControlRunsHolder.current;
        const withUsage = {
          ...snapshot,
          usage: buildMcUsage(usageBar.current(), snapshot.now),
          chatUsage: buildMcChatUsage([
            chatUsage.rows(),
            ...otherWindows.map((window) => window.chatUsage),
          ]),
        };
        return runsPort === undefined
          ? withUsage
          : { ...withUsage, runs: runsPort.snapshot(workspaceFolderPaths()) };
      },
      controlSessionAnywhere,
      context.extensionUri,
      log,
      {
        ...(web ? toBrowserLauncher(missionControlLauncher) : missionControlLauncher),
        candidates,
      },
      hostPort,
      {
        lifecycle: (op, targets) => {
          const snapshot = manager.lastSnapshot();
          return runLifecycle(op, targets, {
            describe: (target) => {
              const session = snapshot?.sessions.find(
                (s) =>
                  s.windowId === target.windowId &&
                  s.provider === target.provider &&
                  s.threadId === target.threadId,
              );
              return session === undefined
                ? undefined
                : {
                    title: session.title,
                    provider: session.provider,
                    running: session.activity !== 'idle',
                  };
            },
            // ブラウザーのタブからの操作では、VS Codeに確認を出しても見ている人に届かない。
            // 確認が要るもの（実行中の会話を閉じる・archiveする）は取りやめる
            confirm: async (confirmation) =>
              !web &&
              (await vscode.window.showWarningMessage(
                confirmation.message,
                { modal: true },
                confirmation.button,
              )) === confirmation.button,
            dispatch: (target, lifecycleOp) => lifecycleSessionAnywhere(target, lifecycleOp),
          });
        },
        history: async () => {
          const request = ++historyRequest;
          const options = {
            scope: 'all' as const,
            workspaceFolders: workspaceFolderPaths(),
            maxEntries: readConfig().historyMaxEntries,
          };
          // 履歴一覧の件数制限で古いarchive済みの会話が落ちないよう、別枠で重ねる
          // 全期間を探すため（Issue #2178）、Claude Codeは索引から多めに読む（読むだけで軽い）。
          // ここで読んだ分は目録へ書き留めるので、transcriptが消えた後も引ける。Codexの
          // ファイル一覧はrolloutが残るスレッドしか返さないので、状態DBのthreadsから読んで
          // 目録へだけ入れる（一覧には混ぜない。rolloutの有無は目録の側でstatして確かめる）
          const [listed, archived, claudeMore, codexStateDb] = await Promise.all([
            historyProviders.listSessions(options, log),
            store.listArchived(options).catch((e: unknown) => {
              log.warn(`Mission Control: archive済みのセッションを読めませんでした: ${String(e)}`);
              return [];
            }),
            claudeStore
              .list({ ...options, maxEntries: MC_HISTORY_LIST_MIN })
              .then((r) => r.sessions)
              .catch(() => []),
            // プロファイルの会話も同じ目録へ書き留める（Issue #2427）。目録の項目は
            // プロファイルIDを持たないが、開くときはrolloutの置き場所から持ち主を決める
            readStateDbThreads(paths.home, log).then(async (base) => [
              ...base,
              ...(
                await Promise.all(
                  (await codexProfiles.list().catch(() => [])).map((p) =>
                    readStateDbThreads(p.homeDir, log)
                      .then((rows) => rows.map((r) => ({ ...r, profileId: p.id })))
                      .catch(() => []),
                  ),
                )
              ).flat(),
            ]),
          ]);
          // 補った分岐元を次の起動でも使えるように残す（Issue #2686）
          if (cache.takeChanged()) {
            void persistCache(context, cache);
          }
          const sessions = mergeArchivedSessions(listed, [...archived, ...claudeMore]);
          // 全期間（Issue #2178）: 一覧で見かけたセッションを目録へ書き留め、目録とhandoffに
          // 残ったセッション（transcriptが消えたものを含む）を重ねる
          const [catalog, handoffs] = await Promise.all([
            // 一覧の値を後に置き、同じセッションでは一覧の値を残す
            sessionCatalog.merge([...codexStateDb, ...sessions]).catch((e: unknown) => {
              log.warn(`Mission Control: セッション目録を読めませんでした: ${String(e)}`);
              return [];
            }),
            handoffLedger
              .refresh()
              .then(() => handoffLedger.list())
              .catch((e: unknown) => {
                log.warn(`Mission Control: handoffを読めませんでした: ${String(e)}`);
                return [];
              }),
          ]);
          const missing = await missingFiles(transcriptPathsToCheck(sessions, catalog, handoffs));
          const built = buildAllPeriodHistory({
            listed: sessions,
            catalog,
            handoffs,
            missing,
            resolveRepo: missionControlHistoryRepoResolver,
          });
          if (request !== historyRequest) return [];
          history.sessions = sessions;
          history.offList = built.offList;
          history.omitted = built.omitted;
          if (built.omitted > 0) {
            log.info(
              `Mission Control: 履歴は新しい${String(built.items.length)}件だけ渡しました（古い${String(built.omitted)}件は載せていません）`,
            );
          }
          return viewOpenings.list(built.items);
        },
        historyOmitted: () => history.omitted,
        workUnits: async (days) => {
          // 作業履歴は全ウィンドウが同じ保存領域へ書くので、ここで読めば全ウィンドウ分になる
          const since = days > 0 ? Date.now() - days * 24 * 60 * 60 * 1000 : undefined;
          // 費用・トークンはセッションの累計値なので、期間より前の記録も読んで差し引きに使う
          // （期間の境界をまたぐセッションの、期間前の分を数えないため）
          const records = await readWorkHistory(context.globalStorageUri.fsPath);
          return aggregateWorkUnits(records, { since });
        },
        unitCost: async (days) => {
          // 使用量は全期間の作業単位から引き、完了は期間（完了時刻）で絞る（Issue #2411）
          const records = await readWorkHistory(context.globalStorageUri.fsPath);
          const usage = usageByIssue(aggregateWorkUnits(records, {}));
          const tasks = taskRunStore.list().flatMap((run) => unitCostTasks(run));
          const from = days > 0 ? Date.now() - days * 24 * 60 * 60 * 1000 : undefined;
          return unitCost({ tasks, usageByIssue: usage, from });
        },
        todos: new TodoStore(context.globalState),
        templates: new TemplateStore(context.globalState),
        groups: new SessionGroupStore(context.globalState),
        relations: (sessionId) => readRelationLinks(context.globalStorageUri.fsPath, sessionId),
        antigravityForks: readAntigravityForks,
        references: new ReferenceStore(context.globalState),
        lineageSources: lineageSourcesIn(history),
        handoffReference: async (name) => {
          const entry = handoffLedger.list().find((e) => e.name === name);
          try {
            const text = await readHandoffHead(name);
            if (text === undefined || entry === undefined) {
              return 'handoffが見つかりません。台帳を開き直してください';
            }
            return handoffReferenceDraft(entry, text);
          } catch (e: unknown) {
            return `handoffを読めませんでした: ${String(e)}`;
          }
        },
        workCalendar: async (year, month) => {
          // 費用・トークンの差し引きのため、その月より前の記録も読む（workUnitsと同じ）
          const records = await readWorkHistory(context.globalStorageUri.fsPath, {
            until: new Date(year, month, 1).getTime(),
          });
          return buildWorkCalendar(records, year, month);
        },
        historyOpen: resumeHistoryIn(history),
        resetOpenings: () => {
          historyRequest++;
          viewOpenings.reset();
        },
        openSession: (windowId, sessionId, generation, mode) =>
          viewOpenings.openSession(windowId, sessionId, generation, mode),
        historySearch: (query, cursor, generation) =>
          viewOpenings.searchBodies(query, cursor, generation),
        handoffLedger: async (query) =>
          toHandoffListing(await handoffLedger.search(query), missionControlHistoryRepoResolver),
        handoffOpen: async (name) => {
          // webviewから届いた名前は、台帳に載っているファイルだけを開く（パスを組ませない）
          const file = handoffLedger.pathOf(name);
          if (file === undefined) {
            return 'handoffが見つかりません。台帳を開き直してください';
          }
          try {
            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
            await vscode.window.showTextDocument(doc, { preview: true });
            return undefined;
          } catch (e: unknown) {
            return `handoffを開けませんでした: ${String(e)}`;
          }
        },
      },
      () => missionControlRunsHolder.current,
      createMcSettingsPort(context.globalState, () => Object.values(launchSettingFiles())),
      // 利用枠の推移（Issue #2176）。作業履歴（Issue #2175）から読む
      () => loadUsageHistory(context.globalStorageUri.fsPath, Date.now()),
      // 3つのCLIの間の設定の同期（Issue #2414）
      createMcConfigSyncPort(() => ({
        paths: buildSyncPaths({
          homedir: nodeLocatorDeps.homedir(),
          claudeHome,
          claudeConfigFile: resolveClaudeGlobalConfig(claudeHome, nodeLocatorDeps),
          codexHome: home,
        }),
        codex: appServer,
        cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? nodeLocatorDeps.homedir(),
        backupRoot: path.join(context.globalStorageUri.fsPath, 'config-sync-backups'),
        now: () => new Date(),
      })),
      // 期間別のトークン・費用（Issue #2432）。ターンごとの利用量の履歴から読む
      (query) => {
        const config = vscode.workspace.getConfiguration('agent');
        return loadTokenHistory(
          context.globalStorageUri.fsPath,
          query,
          parseTokenPrices(config.get<unknown>('missionControl.tokenPrices')),
          Date.now(),
          normalizeRetentionDays(config.get<unknown>('missionControl.historyRetentionDays')),
        );
      },
      // 会話の終了時の予測（Issue #2440）。進行中は計算し直し、終わった会話は保存した予測を返す
      () =>
        loadUsageForecasts(context.globalStorageUri.fsPath, usageForecastSettings(), Date.now()),
      createSpanExportPort(() => spanExporter.status()),
    );
    if (webOpenings) viewOpenings = webOpenings(manager, history);
    return manager;
  };
  const missionControlPort: McHostPort = {
    ...missionControlHost.port,
    antigravityControl: (request, prepareSend) => antigravity.controlFromList(request, prepareSend),
    antigravityCapabilities: (target) => antigravity.capabilitiesFromList(target),
    antigravityTurns: (target) => antigravity.turnsFromList(target),
    antigravityChild: (target) => antigravity.childFromList(target),
  };
  const missionControl = createMissionControlManager(missionControlPort);
  function refreshMissionControls(): void {
    missionControl.refresh();
    for (const manager of webMissionControls) manager.refresh();
  }
  openWebMissionControl.current = (send) => {
    // 通知はVS Code側のMCだけが出す。ブラウザーのタブごとに重ねない
    const webHostPort: McHostPort = { ...missionControlPort };
    delete webHostPort.observe;
    const gitScreen = missionControlHost.port.gitScreen;
    if (gitScreen)
      webHostPort.gitScreen = { ...gitScreen, controller: createGitChangeController() };
    // 作った順に積み、閉じるとき（途中で失敗したときも）は逆順に片付ける
    const parts: { dispose(): void }[] = [];
    const close = () => {
      for (const part of parts.splice(0).reverse()) part.dispose();
    };
    try {
      const manager = createMissionControlManager(webHostPort, (target, history) => {
        const view = openings.forView(
          () => [...tabSessionEndpoints(), ...target.conversations.sessionEndpoints()],
          readHistoryIn(history),
          resumeOpeningIn(history),
        );
        parts.push(view);
        return view;
      });
      parts.push(manager);
      // ブラウザーで終えた会話も、履歴で「終了」として控える
      manager.conversations.onSessionEnded = openings.ended;
      manager.conversations.identityFor = (target) => identity.resolveIdentity(target);
      const panel = new WebMissionControlPanel(MissionControlViewManager.viewType, send);
      parts.push(panel);
      parts.push(claudeChat.registerConversations(manager.conversations, windowId));
      parts.push(antigravity.registerConversations(manager, windowId));
      webMissionControls.add(manager);
      parts.push({ dispose: () => webMissionControls.delete(manager) });
      manager.restore(panel);
      return { receive: (message) => panel.receive(message), close };
    } catch (error) {
      close();
      throw error;
    }
  };
  missionControl.conversations.onSessionEnded = openings.ended;
  missionControl.conversations.identityFor = (target) => identity.resolveIdentity(target);
  // 設定画面を開く前でも表示名を出せるよう、起動時に1回読む。失敗しても未確認のまま
  void readCodexAccount().catch(() => undefined);
  void readClaudeAccount().catch(() => undefined);
  // ターミナルなど拡張の外でログインやアカウントが変わった場合に備え、ウィンドウに戻ったときも読み直す
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((state) => {
      if (!state.focused) return;
      void readCodexAccount().catch(() => undefined);
      void readClaudeAccount().catch(() => undefined);
    }),
  );
  reportTarget.missionControl = () => missionControl.activeReportTarget();
  antigravity.onSessionsChanged = () => {
    // 待ち行列に積んだレビュー指摘が送られたか、取り消されたかを照合する（Issue #2718）
    reconcileQueuedReviewFeedback();
    refreshAttention();
    refreshMissionControls();
    // ローカルのモデルで動く会話（Issue #2434）を、heartbeatを待たず他ウィンドウの使用中の判定へ伝える
    sessionHubWriter.requestWrite();
  };
  // 自動選択の履歴は、会話の状態が変わらないまま増えることがある（Issue #2761）
  autoModel.store.onDidChange = () => {
    refreshMissionControls();
    sessionHubWriter.requestWrite();
  };
  context.subscriptions.push(antigravity.registerConversations(missionControl, windowId));
  context.subscriptions.push(
    claudeChat.registerConversations(missionControl.conversations, windowId),
  );
  // CLIの設定ファイルが変わったら起動値の確認をやり直させる（Issue #2405）
  context.subscriptions.push(
    watchLaunchSettingFiles(Object.values(launchSettingFiles()), () => refreshMissionControls()),
  );
  // 利用枠と、MCから変えられる設定（Issue #2162）が変わったら画面へ反映する。設定はMCの外
  // （設定エディタ・別ウィンドウ）で変わることもある
  context.subscriptions.push(
    usageBar.onDidChange(() => refreshMissionControls()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration('agent.missionControl') ||
        event.affectsConfiguration('agent.notifications') ||
        // 起動値の採用経路（Issue #2405）。外した設定の次の層で確認をやり直す
        event.affectsConfiguration('codex') ||
        event.affectsConfiguration('claude') ||
        event.affectsConfiguration('agent.sessionPresets')
      ) {
        refreshMissionControls();
      }
    }),
  );
  // runの変化（Issue #2150）はセッションの状態変化とは別に届くため、ここでRunsタブへ反映する
  const missionControlRunsSubscription = missionControlRunsHolder.current?.onDidChange(() =>
    refreshMissionControls(),
  );
  if (missionControlRunsSubscription !== undefined) {
    context.subscriptions.push(missionControlRunsSubscription);
  }
  // PRの差分と指摘を、カードの作業場所で開いた新しい会話の入力欄へ入れる（Issue #2408）。
  // Mission ControlのTodoからの起動（`openSessionWithDraft`）と同じく、空の指示で開いてから
  // 入力欄へ入れるだけで、送信はしない
  const reviewDraftOpener: ReviewDraftOpener = {
    pickProvider: pickProviderForNewChat,
    open: async (provider, cwd, draft) => {
      if (provider === 'antigravity') {
        // Antigravityは新しいタブを作り、そのタブの生成時に下書きを渡す。既存の会話へは
        // 入れないので、会話IDの照合は要らない。入力欄へ入ったかは戻り値で確かめられない
        try {
          antigravity.open(cwd, undefined, draft);
          return true;
        } catch (error) {
          log.warn(`[forge-hub] Antigravityの会話を開けませんでした: ${String(error)}`);
          return false;
        }
      }
      const opened = await openMissionControlChat(provider, cwd, '', undefined);
      return (
        opened !== undefined &&
        (provider === 'codex' ? chat : claudeChat).insertComposerDraft(opened, draft)
      );
    },
  };
  const forgeHub = new ForgeHubViewManager(
    new ForgeHubService({
      git: nodeGitCommandRunner,
      cli: nodeCliCommandRunner,
      cliAvailability: nodeCliAvailability,
      fs: nodeForgeFileSystem,
      worktreeFs: nodeWorktreeFileSystem,
      memento: context.workspaceState,
      readBranchNaming: () => readWorkflowsConfig().branchNaming,
    }),
    () => currentWorkspaceFolder()?.uri.fsPath,
    new ForgeOrchestrator(
      { codex: chat, claude: claudeChat },
      readSafetyBaseline,
      (provider, sessionId) =>
        provider === 'claude' ? claudeChat.revealSession(sessionId) : chat.revealSession(sessionId),
    ),
    log,
    // GitLab側の`gitlab-*` skillを呼べるかを、依頼先のCLIと作業場所で調べる（Issue #1814）
    (provider, cwd) =>
      provider === 'claude' ? claudeSkills.read(cwd) : appServer.listSkills([cwd]),
    reviewDraftOpener,
  );
  chatUsageListener.notify = () => {
    refreshMissionControls();
    sessionHubWriter.requestWrite();
  };
  const onSessionHubRelevantChange = (): void => {
    // 実行中のターンを書き残し、走り出した会話は再開待ちから外す（Issue #2138の3）
    const managed = currentWindowManagedSessions();
    runningTurnJournal.observe(managed);
    workHistory.observeSessions(currentWindowSessions());
    for (const session of managed) {
      if (isRunningTurn(session.activity)) {
        missionControlResumable.delete(resumeKey(session));
      }
    }
    refreshMissionControls();
    // heartbeat（15秒）を待たず、状態が変わった時点で他ウィンドウへも反映させる
    // （実際の書き込みはWriter側でまとめる）
    sessionHubWriter.requestWrite();
  };
  // CORE（#2384）と並行して統合する。登録口のない版ではCLIを起動しない。
  function registerCodexConversations(): void {
    if (!vscode.workspace.isTrusted || !('conversations' in missionControl) || !codex.locate().ok)
      return;
    const host = missionControl.conversations as Parameters<
      typeof chat.conversations.registerRoots
    >[0];
    void chat.conversations
      .registerRoots(host, workspaceFolderPaths, windowId, vscode.env.remoteName ?? 'local')
      .catch(() => log.warn('共通画面にCodexの会話を登録できませんでした'));
  }
  function showMissionControl(target?: unknown): void {
    missionControl.show(lineageTargetOf(target));
    registerCodexConversations();
  }
  context.subscriptions.push(
    forgeHub,
    vscode.workspace.onDidChangeWorkspaceFolders(({ removed }) => {
      for (const folder of removed) chat.conversations.removeRoot(folder.uri.fsPath);
    }),
    sessionHubReader,
    sessionHubRequestWatcher,
    { dispose: () => void sessionHubWriter.dispose() },
    chat.onDidChangeState(onSessionHubRelevantChange),
    claudeChat.onDidChangeState(onSessionHubRelevantChange),
    chat.onDidChangePanels(onSessionHubRelevantChange),
    claudeChat.onDidChangePanels(onSessionHubRelevantChange),
    sessionHubReader.onDidChange(() => {
      refreshMissionControls();
    }),
    missionControl,
    vscode.commands.registerCommand(MISSION_CONTROL_OPEN_COMMAND, showMissionControl),
    vscode.commands.registerCommand(MISSION_CONTROL_CLOSE_COMMAND, () => missionControl.close()),
    // Reload後にタブを復元する（Issue #2136）
    vscode.window.registerWebviewPanelSerializer(MissionControlViewManager.viewType, {
      deserializeWebviewPanel: (panel: vscode.WebviewPanel) => {
        missionControl.restore(panel);
        registerCodexConversations();
        return Promise.resolve();
      },
    }),
  );
  // task runの質問が出た・答えられた（Issue #2135）。会話の状態変化とは別に届くため、ここで
  // 統括ページと共有ファイルへ反映する。runの変化は頻繁なので、待ち項目のidが変わったときだけ
  let lastTaskRunPendingIds = '';
  const taskRunPendingSubscription = taskRunPendingHolder.current?.onDidChange(() => {
    const ids = currentWindowPending()
      .map((item) => item.id)
      .join('\n');
    if (ids === lastTaskRunPendingIds) {
      return;
    }
    lastTaskRunPendingIds = ids;
    onSessionHubRelevantChange();
  });
  if (taskRunPendingSubscription !== undefined) {
    context.subscriptions.push(taskRunPendingSubscription);
  }

  // ピン留め＝お気に入り（issue #293、Issue #1366）。セッションidはワークスペースを
  // またいでも一意なため、`ClaudeSessionNameStore`と同じくglobalStateへ持たせる
  // （生成自体は`chat` / `claudeChat`の生成前、`pinnedSessions`変数として上で行っている）
  // 開いているかどうかはチャット画面が持つ
  // 開いているか・実行中か・承認待ちかはチャット画面（`chat` / `claudeChat`）が持つ
  // （issue #286、design.md §14.55）。providerでどちらのマネージャへ引くかを決める
  const getSessionActivity = (session: SessionSummary) =>
    session.provider === 'claude'
      ? claudeChat.getActivityState(session.id)
      : chat.getActivityState(session.id);
  const tree = new SessionTreeProvider(
    providers,
    getSessionActivity,
    log,
    pinnedSessions,
    (session) =>
      session.provider === 'codex' && session.profileId !== undefined
        ? codexProfileNames.get(session.profileId)
        : undefined,
  );
  // 索引の照合が終わったとき。ファイル監視に付いた取り直しと同じく後で実施ビューは動かさない
  claudeStore.setOnRefreshed(() => tree.refreshSoon());
  const sessionsView = vscode.window.createTreeView('codex.sessions', {
    treeDataProvider: tree,
    showCollapseAll: false,
  });
  // 見えていない間は一覧を取り直さない（Issue #1402）。取り直すたびにapp-serverを起動する
  tree.setVisible(sessionsView.visible);
  context.subscriptions.push(
    tree,
    sessionsView,
    sessionsView.onDidChangeVisibility((e) => tree.setVisible(e.visible)),
  );

  // お気に入りビュー（Issue #1366）。履歴ツリーと同じ`SessionSummary`をそのまま
  // 葉にするため、コマンド引数の互換性（issue #236）も同様に保たれる
  const favoritesTree = new FavoritesTreeProvider(
    providers,
    getSessionActivity,
    log,
    pinnedSessions,
    () => resolveRepoRoots(workspaceFolderPaths(), nodeGitCommandRunner),
  );
  const favoritesView = vscode.window.createTreeView('agent.favorites', {
    treeDataProvider: favoritesTree,
    showCollapseAll: false,
  });
  favoritesTree.setVisible(favoritesView.visible);
  context.subscriptions.push(
    favoritesTree,
    favoritesView,
    favoritesView.onDidChangeVisibility((e) => favoritesTree.setVisible(e.visible)),
    // 開いているリポジトリだけに絞るため、フォルダの増減で求め直す（Issue #1406）
    vscode.workspace.onDidChangeWorkspaceFolders(() => favoritesTree.refreshRepoRoots()),
  );
  // 履歴ツリーの取り直しを依頼された契機（手動更新・設定変更・名前変更・アーカイブなど）で
  // お気に入りも引き直し、タイトルと状態のアイコンを揃える（Issue #1366）。
  // `onDidChangeTreeData`は受けない。ファイル監視に付いた取り直しのたびに後で実施の
  // 一覧まで読み直していたため（Issue #1402）。監視の契機は下の各watcherで個別に判断する
  context.subscriptions.push(tree.onDidRequestRefresh(() => favoritesTree.refresh()));

  // お気に入りの追加・解除は履歴ツリー／お気に入りツリー／開いているチャット画面の
  // 3箇所に反映する必要がある（Issue #1366）。お気に入りツリーは履歴の取り直し
  // （数秒かかることがある）を待たずに取り直す（Issue #1396）。`tree.refresh`が
  // `onDidRequestRefresh`を先に発火するので、ここで直接呼ぶと二重になる（Issue #1402）
  context.subscriptions.push(
    pinnedSessions.onDidChange(() => {
      tree.refresh();
      chat.refreshFavorites();
      claudeChat.refreshFavorites();
    }),
  );

  // 初回の履歴表示と同時に全ロールアウトを走査しない。掃除は表示が落ち着いた後に行う。
  const pruneTimer = setTimeout(() => {
    void pruneMetaCacheOnStartup(
      store,
      (removed) => {
        log.info(`起動時にメタキャッシュを${removed}件掃除しました`);
        return persistCache(context, cache);
      },
      log,
    );
  }, 3_000);
  context.subscriptions.push(new vscode.Disposable(() => clearTimeout(pruneTimer)));

  // 履歴の行末に状態のバッジを出す（issue #735）。ツリーの更新イベントを装飾側が
  // 購読しているので、`tree.refresh()` を呼ぶ既存の経路がそのまま装飾の更新にもなる
  const sessionDecorations = new SessionDecorationProvider(tree);
  context.subscriptions.push(
    sessionDecorations,
    vscode.window.registerFileDecorationProvider(sessionDecorations),
  );

  // 承認待ちをAgentsビューのバッジ（issue #734）とステータスバー（issue #755）へ出す。
  // 一覧の作り方と文言は`approvalPending.ts`に寄せてあり、件数は一覧の長さで導く
  // （数える口と開く口を分けると、バッジは1なのに開ける先が0件、という食い違いが起こる）。
  // 契機は活動状態の変化（`onDidChangeState`）と、開いているセッションの増減
  // （`onDidChangePanels`）の両方。承認待ちのままタブを閉じた場合は前者が出ないため
  // （`teardown`のJSDoc参照）、後者が無いと表示が減らないまま残る。履歴の再読込
  // （`tree.refresh`）は一覧の中身が変わったときに走るもので、承認要求の増減とは別の出来事。
  const approvalBar = new ApprovalStatusBar();
  context.subscriptions.push(approvalBar);
  const listApprovalPending = (): ApprovalPendingSession[] => [
    ...chat.approvalPendingSessions().map((s) => ({ ...s, provider: 'codex' as const })),
    ...claudeChat.approvalPendingSessions().map((s) => ({ ...s, provider: 'claude' as const })),
  ];
  const updateApprovalPending = (): void => {
    const pending = listApprovalPending();
    sessionsView.badge = approvalPendingBadge(pending.length);
    approvalBar.update(pending);
  };
  updateApprovalPending();
  context.subscriptions.push(
    chat.onDidChangeState(() => updateApprovalPending()),
    claudeChat.onDidChangeState(() => updateApprovalPending()),
    chat.onDidChangePanels(() => updateApprovalPending()),
    claudeChat.onDidChangePanels(() => updateApprovalPending()),
    // ステータスバーを押したとき（issue #755）。1件ならそのまま開き、複数なら選ばせる。
    // 押した時点で数え直す（表示から時間が経って解決済みになっていることがある）
    vscode.commands.registerCommand(SHOW_APPROVAL_PENDING_COMMAND, async () => {
      const pending = listApprovalPending();
      const target = pending.length === 1 ? pending[0] : await pickApprovalPending(pending);
      if (target === undefined) {
        return;
      }
      const revealed =
        target.provider === 'claude'
          ? claudeChat.revealSession(target.threadId)
          : chat.revealSession(target.threadId);
      if (!revealed) {
        // 選んでいる間に閉じられた場合。表示も数え直して合わせる
        updateApprovalPending();
      }
    }),
  );

  void tree.setScope(readConfig().historyScope);
  // プリセットが空のときはコマンドを出さない（issue #295、design.md §14.56）
  void updateSessionPresetsContext(log);

  // 絞り込み中はタイトルバーにその旨を出す（issue #293）。`setFilter`/`clearFilter`は
  // それぞれ`refresh()`まで済ませるので、ここでは表示テキストだけ合わせる
  const updateSessionFilterDescription = (): void => {
    // `TreeView.description`はexactOptionalPropertyTypesの都合でundefinedを明示代入できない
    // （vscode.d.tsの宣言が`description?: string`のため）。絞り込み無しは空文字で表す
    sessionsView.description = tree.filterActive ? `絞り込み中: "${tree.filterQuery}"` : '';
  };

  const usageReader = new UsageReader(nodeFileSystem, paths);

  const readUsage = async (): Promise<void> => {
    // app-serverに聞ければ現在値が返る。繋がっていないときだけロールアウトを読む
    const usageSnapshot = (await chat.readUsage()) ?? (await usageReader.read());
    usageBar.update(usageSnapshot);
    panel.setUsage(usageSnapshot);
  };
  // 会話中は追記が頻発するため間引く
  const readUsageDebounced = debounce(() => void readUsage(), 1_500);
  // 残り時間の表記を進めるだけの再描画は `UsageStatusBar` が自前のtickerで行う。ここに
  // 置いていたときはCodex側しか描き直せず、Claudeの表示が固まっていた（issue #1224）
  void readUsage();

  const watcher = new SessionWatcher(paths, {
    onRolloutCreated: () => {
      store.invalidateFileFallback();
      tree.refresh();
    },
    onRolloutChanged: () => readUsageDebounced(),
    onIndexChanged: () => {
      store.invalidateFileFallback();
      tree.refreshSoon();
      // 名前変更は索引にだけ現れる。後で実施のタイトルも揃える
      favoritesTree.refresh();
      void persistCache(context, cache);
    },
  });
  context.subscriptions.push(watcher);

  // Claude Codeには索引が無いため、transcriptの作成・追記を一覧更新の契機にする。
  // 追記は会話中ずっと続き、別リポジトリのセッションも同じ場所へ書くため、一覧に出る
  // セッションのときだけ、間引いて取り直す（Issue #1402）
  const claudeWatcher = new ClaudeTranscriptWatcher(claudeDirs, {
    onTranscriptChanged: (filePath) => {
      void claudeStore.refreshFile(filePath).then((change) => {
        if (change === undefined) {
          return;
        }
        const listed =
          tree.scope === 'all' ||
          change.cwds.some((cwd) => isWithinAny(cwd, workspaceFolderPaths()));
        if (listed) {
          tree.refreshSoon(CLAUDE_TRANSCRIPT_REFRESH_DELAY_MS);
        }
        if (pinnedSessions.isPinned(pinKeyFor({ provider: 'claude', id: change.sessionId }))) {
          favoritesTree.refreshSoon(CLAUDE_TRANSCRIPT_REFRESH_DELAY_MS);
        }
      });
    },
  });
  context.subscriptions.push(claudeWatcher);
  // 索引の書き出しは間引かれているため、破棄時に即時flushしておく（Issue #1460）。
  // あくまで最適化で、失敗・未実行でも次回起動時の照合で回復する
  context.subscriptions.push({ dispose: () => void claudeStore.flushIndex() });

  // リロード後にチャット画面のタブを復元する
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer('codex.chat', {
      deserializeWebviewPanel: (panel, state) => chat.restorePanel(panel, state),
    }),
    vscode.window.registerWebviewPanelSerializer('claude.chat', {
      deserializeWebviewPanel: (panel, state) => claudeChat.restorePanel(panel, state),
    }),
  );

  // CLIが返すモデル候補を更新し、開いている画面へ反映する。
  let modelRefreshDisposed = false;
  const refreshModelCatalog = async (): Promise<void> => {
    await settings.refreshModels();
    if (modelRefreshDisposed) {
      return;
    }
    await panel.refreshModelCatalog();
    chat.refreshSettings();
    claudeChat.refreshModelCatalog();
  };
  // 1回ごとに`claude`を起動してモデル一覧を聞くため、ウィンドウ数だけ起動が重なる。
  // 一覧はCLIの更新でしか変わらないので、アイドル時の負荷を抑えて30分ごとにする（Issue #1809）
  const modelRefreshTimer = setInterval(() => {
    void refreshModelCatalog().catch(() => log.warn('モデル候補の表示を更新できませんでした'));
  }, 30 * 60_000);
  context.subscriptions.push({
    dispose: () => {
      modelRefreshDisposed = true;
      clearInterval(modelRefreshTimer);
    },
  });
  void refreshModelCatalog().catch(() => log.warn('モデル候補の表示を更新できませんでした'));

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('codex') || e.affectsConfiguration('claude')) {
        void panel.refresh();
        chat.refreshSettings();
        tree.refresh();
      }
      if (e.affectsConfiguration('agent.sessionPresets')) {
        void updateSessionPresetsContext(log);
      }
      if (e.affectsConfiguration('agent.webGpt.imageGeneration.mode')) {
        ensureImageGenerationHost();
      }
      // 同梱skillの有効・無効（Issue #1820）。常駐しているCodexのapp-serverへ送り直し、
      // 設定パネルの一覧も読み直す。Claude Codeは次に起動する会話から効く
      if (e.affectsConfiguration('agent.bundledSkills.enabled')) {
        notifyExtensionSkillRootsChanged();
        void panel.refresh();
      }
      // 自動再開の設定はCodex・Claude Codeの全会話で共有する1つの値。設定画面から直接
      // 書き換えた場合も、開いている会話の予約と表示を揃える（Issue #1209）
      if (e.affectsConfiguration('agent.chat.limitAutoResume.enabled')) {
        chat.refreshLimitAutoResume();
        claudeChat.refreshLimitAutoResume();
      }
      // アカウントの自動切り替えのトグルの表示を、設定画面から直接書き換えた場合も含めて揃える
      if (e.affectsConfiguration('claude.accounts.autoSwitch.enabled')) {
        claudeChat.refreshAutoSwitch();
      }
      if (
        e.affectsConfiguration('agent.chat.prosCons') ||
        e.affectsConfiguration('agent.chat.turnSummary')
      ) {
        chat.refreshRequestInstructions();
        claudeChat.refreshRequestInstructions();
      }
      if (e.affectsConfiguration('agent.chat.taskProfile.enabled')) {
        chat.refreshTaskProfile();
        claudeChat.refreshTaskProfile();
      }
      // 省リソースの会話の状態行は、止めている補助処理を設定の実効値で出す（Issue #2337）
      if (LOW_RESOURCE_SETTINGS.some((key) => e.affectsConfiguration(key))) {
        chat.refreshLowResource();
        claudeChat.refreshLowResource();
      }
      if (e.affectsConfiguration('agent.chat.skillSelect.confirmBeforeSend')) {
        chat.refreshSkillConfirmation();
        claudeChat.refreshSkillConfirmation();
      }
      // Reflexモード（issue #1455）の親スイッチも両画面で共有する。「…」メニューのトグルの
      // 表示を、設定画面から直接書き換えた場合も含めて揃える
      if (
        e.affectsConfiguration('agent.chat.reflex.enabled') ||
        e.affectsConfiguration('agent.chat.answererJudge')
      ) {
        chat.refreshReflex();
        claudeChat.refreshReflex();
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'codex.openSession',
      withSession(log, 'codex.openSession', (s) => openSession(chat, claudeChat, log, s)),
    ),
    vscode.commands.registerCommand('codex.resumeSession', () =>
      pickAndResume(providers, chat, claudeChat, tree, log),
    ),
    vscode.commands.registerCommand('codex.resumeLast', () =>
      resumeLast(providers, chat, claudeChat, tree, log),
    ),
    vscode.commands.registerCommand('codex.refreshSessions', () => tree.refresh()),
    vscode.commands.registerCommand('codex.showAllSessions', () => tree.setScope('all')),
    vscode.commands.registerCommand('codex.showWorkspaceSessions', () =>
      tree.setScope('workspace'),
    ),
    // 履歴の絞り込み（issue #293）。セッション名・作業ディレクトリに対する部分一致
    vscode.commands.registerCommand('codex.filterSessions', async () => {
      const value = await vscode.window.showInputBox({
        title: '履歴を絞り込む',
        prompt: 'セッション名・作業ディレクトリに対して部分一致で絞り込みます',
        placeHolder: '例: 認証まわり, my-project',
        value: tree.filterQuery,
      });
      // Escでのキャンセルはundefinedが返る。空文字での確定（クリア相当）とは区別し、
      // キャンセル時は現在の絞り込みを変えない
      if (value === undefined) {
        return;
      }
      await tree.setFilter(value);
      updateSessionFilterDescription();
    }),
    vscode.commands.registerCommand('codex.clearSessionFilter', async () => {
      await tree.clearFilter();
      updateSessionFilterDescription();
    }),
    // ピン留め（issue #293）。globalStateへ保存し、先頭のグループへ出す
    vscode.commands.registerCommand(
      'codex.pinSession',
      withSession(log, 'codex.pinSession', (s) => void tree.pin(s)),
    ),
    vscode.commands.registerCommand(
      'codex.unpinSession',
      withSession(log, 'codex.unpinSession', (s) => void tree.unpin(s)),
    ),
    vscode.commands.registerCommand('codex.showUsage', async () => {
      await vscode.commands.executeCommand('codex.controlPanel.focus');
      await readUsage();
    }),
    vscode.commands.registerCommand('claude.disconnectMcpServer', () => claudeChat.disconnectMcp()),
    vscode.commands.registerCommand('codex.disconnectMcpServer', () => chat.disconnectMcp()),
    vscode.commands.registerCommand('codex.newChat', () => chat.openNew()),
    vscode.commands.registerCommand('claude.newChat', () => claudeChat.openNew()),
    // セッション引き継ぎ（issue #694）。現在開いているセッションのtranscriptを新セッションへ渡す
    vscode.commands.registerCommand('codex.handoffToNewSession', () => chat.handoffToNewSession()),
    vscode.commands.registerCommand('claude.handoffToNewSession', () =>
      claudeChat.handoffToNewSession(),
    ),
    // セッションの進捗を別タブで開く（issue #721）。Codex・Claude Codeで同じコマンドを使う
    // （画面の中身は`ChatState`だけで決まり、プロバイダごとの分岐が無いため）
    vscode.commands.registerCommand('agent.openProgress', () =>
      openProgress(chat, claudeChat, progress),
    ),
    // プリセットを選んで新しい会話を開く（issue #295、design.md §14.56）。既存の
    // `codex.newChat` / `claude.newChat` は変えず、別コマンドとして追加する
    vscode.commands.registerCommand('agent.openPresetChat', () =>
      openPresetChat(chat, claudeChat, log, launchCatalog),
    ),
    vscode.commands.registerCommand(
      'claude.openChat',
      withSession(log, 'claude.openChat', (s) => {
        void claudeChat.openThread(s.id, s.threadName ?? s.id.slice(0, 8), s.cwd);
      }),
    ),
    // 設定パネルの「読み直す」から会話中のセッションへ橋渡しする（issue #202、
    // design.md TP-90）。`newSession` と同じ、webview→VS Codeコマンド→この画面の
    // 管理クラス、という経路
    vscode.commands.registerCommand('claude.reloadSkills', () =>
      claudeChat.reloadSkillsForOpenSessions(),
    ),
    // 会話をクリアして同じフォルダで開き直す（TUI/CLIの `/clear` 相当）。対象は
    // 名前変更と同じく最後にアクティブだったチャット画面
    vscode.commands.registerCommand('codex.clearChat', () => chat.clearActive()),
    vscode.commands.registerCommand('claude.clearChat', () => claudeChat.clearActive()),
    vscode.commands.registerCommand('codex.renameChat', () => chat.renameActive()),
    // 保存後にツリーへ即時反映させる（issue #199）。転記漏れ防止のため、
    // キャンセル時も含めて常に呼ぶ（`codex.refreshSessions` と同じく副作用が無いため安全）
    vscode.commands.registerCommand('claude.renameChat', async () => {
      await claudeChat.renameActive();
      tree.refresh();
    }),
    vscode.commands.registerCommand(
      'codex.openChat',
      withSession(log, 'codex.openChat', (s) => {
        void chat.openThread(s.id, s.threadName ?? s.id.slice(0, 8), s.cwd);
      }),
    ),
    vscode.commands.registerCommand(
      'codex.openConversation',
      withSession(log, 'codex.openConversation', (s) => {
        void conversations.open(s);
      }),
    ),
    // `codex.forkSession` / `claude.forkSession` はコマンド自体を分ける（`codex.openChat` /
    // `claude.openChat` と同じ、プロバイダ別にコマンドを分ける慣習。package.jsonのメニューの
    // `when` 句で対象セッションを絞り込む）が、実処理の `forkSession` 関数は共通化する
    // （issue #218）
    vscode.commands.registerCommand(
      'codex.forkSession',
      withSession(log, 'codex.forkSession', (s) => {
        void forkSession(providers, chat, claudeChat, log, s);
      }),
    ),
    vscode.commands.registerCommand(
      'claude.forkSession',
      withSession(log, 'claude.forkSession', (s) => {
        void forkSession(providers, chat, claudeChat, log, s);
      }),
    ),
    vscode.commands.registerCommand(
      'codex.archiveSession',
      withSession(log, 'codex.archiveSession', (s) => {
        void runAction(actions, tree, log, [sessionModelSettings, autoModel.store], 'archive', s);
      }),
    ),
    vscode.commands.registerCommand(
      'codex.unarchiveSession',
      withSession(log, 'codex.unarchiveSession', (s) => {
        void runAction(actions, tree, log, [sessionModelSettings, autoModel.store], 'unarchive', s);
      }),
    ),
    vscode.commands.registerCommand(
      'codex.deleteSession',
      withSession(log, 'codex.deleteSession', (s) => {
        void runAction(actions, tree, log, [sessionModelSettings, autoModel.store], 'delete', s);
      }),
    ),
    vscode.commands.registerCommand('codex.showLog', () => log.show()),
    vscode.commands.registerCommand('agent.webGpt.discuss', () => {
      const codex = chat.getActiveComposerTarget();
      const claude = claudeChat.getActiveComposerTarget();
      if (
        claude !== undefined &&
        (codex === undefined || claude.activeSequence > codex.activeSequence)
      ) {
        return claudeChat.discussWithWebGpt();
      }
      return chat.discussWithWebGpt();
    }),
    // エディタの選択範囲をチャットへ送る（issue #292、design.md §14.57）。
    // 送信はしない（入力欄へ挿すだけ）
    vscode.commands.registerCommand('agent.sendSelectionToChat', () =>
      sendEditorSelectionToChat(chat, claudeChat, antigravity),
    ),
    vscode.commands.registerCommand('agent.workflows.run', () =>
      runWorkflow(workflowRunner, workflowView, log),
    ),
    vscode.commands.registerCommand('agent.workflows.stop', () => stopWorkflow(workflowRunner)),
    vscode.commands.registerCommand('agent.workflows.view', () => workflowView.show()),
    // 旧セッション統括ページ（Issue #2138で廃止）のコマンドは、Mission Controlを開く別名として残す
    vscode.commands.registerCommand('agent.sessionKanban', showMissionControl),
    vscode.commands.registerCommand('agent.forgeHub', (providerHint?: unknown) =>
      forgeHub.show(providerHint === 'claude' ? 'claude' : 'codex'),
    ),
    vscode.commands.registerCommand('agent.workflows.plan', (providerHint?: unknown) =>
      planWorkflowCommand(chat, claudeChat, workflowView, log, providerHint),
    ),
    vscode.commands.registerCommand('agent.workflows.review', (fileArg?: unknown) =>
      reviewWorkflowFileCommand(chat, claudeChat, workflowView, log, fileArg),
    ),
    vscode.commands.registerCommand('agent.workflows.team', (providerHint?: unknown) =>
      planTeamWorkflowCommand(chat, claudeChat, workflowView, log, providerHint),
    ),
    vscode.commands.registerCommand('agent.workflows.roadmap', (providerHint?: unknown) =>
      runRoadmap(roadmapIssuePort, chat, claudeChat, log, providerHint),
    ),
    vscode.commands.registerCommand('agent.workflows.convertRoadmap', (providerHint?: unknown) =>
      convertMarkdownFileToRoadmap(chat, claudeChat, log, providerHint),
    ),
    vscode.commands.registerCommand('agent.workflows.menu', (providerHint?: unknown) =>
      showWorkflowMenu(workflowRunner, providerHint),
    ),
  );

  return {
    sessionTree: tree,
    chat: isIntegrationTestMode()
      ? {
          setCodexConnection: (factory) => {
            chatConnectionOverride.port?.dispose();
            if (factory === undefined) {
              delete chatConnectionOverride.port;
              return;
            }
            if (chatConnectionHandlers === undefined) {
              // `ChatViewManager` は構築時に接続を1つ作るため、ここへ来る時点で必ず埋まっている
              throw new Error('Codex画面の接続がまだ作られていません');
            }
            chatConnectionOverride.port = factory(
              chatConnectionHandlers.onNotification,
              chatConnectionHandlers.onServerRequest,
            );
          },
          setClaudeSpawn: (spawnPort) => {
            if (spawnPort === undefined) {
              delete claudeSpawnOverride.spawn;
              return;
            }
            claudeSpawnOverride.spawn = spawnPort;
          },
          simulateCodexWebviewMessage: (threadId, message) =>
            chat.simulateWebviewMessage(threadId, message),
          simulateClaudeWebviewMessage: (sessionId, message) =>
            claudeChat.simulateWebviewMessage(sessionId, message),
        }
      : undefined,
    workflow: isIntegrationTestMode()
      ? {
          runner: workflowRunner,
          setTaskSessionHost: (provider, host) => {
            if (host === undefined) {
              delete taskSessionHostOverrides[provider];
              return;
            }
            taskSessionHostOverrides[provider] = host;
          },
          setForgeOverrides: (overrides) => {
            delete forgeOverrides.cli;
            delete forgeOverrides.cliAvailability;
            delete forgeOverrides.readConfig;
            delete forgeOverrides.git;
            if (overrides === undefined) {
              return;
            }
            if (overrides.cli !== undefined) {
              forgeOverrides.cli = overrides.cli;
            }
            if (overrides.cliAvailability !== undefined) {
              forgeOverrides.cliAvailability = overrides.cliAvailability;
            }
            if (overrides.readConfig !== undefined) {
              forgeOverrides.readConfig = overrides.readConfig;
            }
            if (overrides.git !== undefined) {
              forgeOverrides.git = overrides.git;
            }
          },
        }
      : undefined,
  };
}

/** `workflowRunner` / `planWorkflowCommand` が共通して使うクランプ基準（design.md §16.16）。 */
function readSafetyBaseline(): ExtensionSafetyBaseline {
  return {
    codexSandbox: readConfig().codex.sandbox,
    codexApprovalMode: readConfig().codex.approvalMode,
    claudePermissionMode: readClaudeConfig().claude.permissionMode,
    allowAutoApprove: readWorkflowsConfig().allowAutoApprove,
    allowClaudeBypassPermissions: readWorkflowsConfig().allowClaudeBypassPermissions,
    fullAutoApprove: readWorkflowsConfig().fullAutoApprove,
  };
}

/**
 * `agent.hasSessionPresets` コンテキストキーを更新する（issue #295、design.md §14.56）。
 *
 * `package.json`の`menus.commandPalette`・`view/title`の`when`句がこれを見て、プリセットが
 * 空（既定）のときは「プリセットから新しい会話を開く」を出さない。検証で無視した項目が
 * あればここでログにも残す（活性化のたび・設定変更のたびに呼ぶため、ここで
 * `showWarningMessage`は出さない。実際に選ぶ操作をしたときの`openPresetChat`側で通知する）。
 */
async function updateSessionPresetsContext(log: Logger): Promise<void> {
  const { presets, warnings } = readSessionPresetsConfig();
  for (const w of warnings) {
    log.warn(w);
  }
  await vscode.commands.executeCommand('setContext', 'agent.hasSessionPresets', presets.length > 0);
}

interface SessionPresetPick extends vscode.QuickPickItem {
  preset: SessionPreset;
}

/**
 * プリセットを選んで新しい会話を開く（issue #295、design.md §14.56）。
 *
 * QuickPickの表示文字列の組み立ては`buildSessionPresetQuickPickLabel`（`src/sessionPresets.ts`）
 * へ切り出した。実際に会話を開く処理は`applyPresetChat`が担う。
 */
async function openPresetChat(
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  log: Logger,
  catalog: () => Promise<LaunchCatalog>,
): Promise<void> {
  const { presets, warnings: parseWarnings } = readSessionPresetsConfig();
  for (const w of parseWarnings) {
    log.warn(w);
  }
  // `when`句（`agent.hasSessionPresets`）で通常は出ないはずだが、コマンドパレットの
  // 直接実行など`when`句を経由しない呼び出しに備えて実行時にも防御する
  if (presets.length === 0) {
    void vscode.window.showInformationMessage(
      'プリセットが設定されていません（設定 agent.sessionPresets）',
    );
    return;
  }

  const baseline = readSafetyBaseline();
  const items: SessionPresetPick[] = presets.map((preset) => ({
    ...buildSessionPresetQuickPickLabel(preset, baseline),
    preset,
  }));
  const picked = await vscode.window.showQuickPick(items, { placeHolder: 'プリセットを選択' });
  if (picked === undefined) {
    return;
  }

  await applyPresetChat(picked.preset, catalog, chat, claudeChat, log);
}

/**
 * 選んだプリセットの実効値（`buildEffectivePresetConfig`、拡張機能側の現在の設定より
 * 緩めない）を組み立て、作業ディレクトリを解決してから会話を開く。
 *
 * `chat.openNew` / `claudeChat.openNew` は`cwd`/`taskConfig`を渡せる既存のAPI
 * （`src/view/chatView.ts` / `src/view/claudeChatView.ts`。ワークフローのタスクセッションが
 * 使っているのと同じ経路）にそのまま乗せる。`chatView.ts` / `claudeChatView.ts` 自体は
 * 変更しない。
 */
async function applyPresetChat(
  preset: SessionPreset,
  catalog: () => Promise<LaunchCatalog>,
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  log: Logger,
): Promise<void> {
  const resolve = async () => {
    const current = await catalog();
    // QuickPickの空欄は従来どおりCLIの設定に委ねる。
    current.current[preset.provider] = {
      ...current.current[preset.provider],
      model: '',
      effort: '',
    };
    const selected = current.presets.find((p) => p.name === preset.name);
    if (JSON.stringify(selected) !== JSON.stringify(preset))
      return { error: 'プリセットが変わりました。選び直してください。' };
    return previewPreset(preset.name, {}, preset.provider, current);
  };
  const effective = await resolve();
  if ('error' in effective) {
    void vscode.window.showWarningMessage(effective.error);
    return;
  }
  const warnings = [...effective.warnings];

  const resolvedCwd = await resolveWorkingDirectory(
    preset.workingDirectory,
    workspaceFolderPaths(),
  );
  if (resolvedCwd.warning !== undefined) {
    warnings.push(resolvedCwd.warning);
  }
  // 出力チャネルへは、この後フォルダ選択をキャンセルして会話を開かなかった場合でも残す
  // （設定の異常はキャンセルの有無に関わらず記録しておく価値があるため）
  for (const w of warnings) {
    log.warn(w);
  }

  let cwd = resolvedCwd.path;
  if (cwd === undefined) {
    // マルチルートのときだけ作業ディレクトリを選ばせる（issue #295の受入基準。
    // フォルダが1つのときは毎回1択を選ばせず、`openNew`の既定（`currentWorkspaceFolder`）に委ねる）
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length > 1) {
      const pickedFolder = await vscode.window.showQuickPick(
        folders.map((f) => ({ label: f.name, description: f.uri.fsPath, folder: f })),
        { placeHolder: '作業ディレクトリを選択' },
      );
      if (pickedFolder === undefined) {
        return;
      }
      cwd = pickedFolder.folder.uri.fsPath;
    }
  }

  const changes = effective.preview.rows
    .filter((row) => row.reason)
    .map(
      (row) =>
        `${row.key}：${row.requested || '未指定'} → ${row.effective || 'CLIの設定'}（${row.reason}、${row.source}）`,
    );
  if (resolvedCwd.warning) changes.push(resolvedCwd.warning);
  if (
    changes.length &&
    (await vscode.window.showWarningMessage(
      'プリセット「' + preset.name + '」の起動値を確認してください',
      { modal: true, detail: changes.join('\n') },
      '起動',
    )) !== '起動'
  )
    return;
  const latest = await resolve();
  if ('error' in latest || latest.preview.revision !== effective.preview.revision) {
    void vscode.window.showWarningMessage(
      '権限またはプリセットが変わったため起動を中止しました。プリセットを選び直してください。',
    );
    return;
  }

  // プリセットで選んだmodelとeffortは、最初の指示までそのまま使う（Issue #2844）
  const picksProfile = preset.model !== '' || preset.effort !== '';
  if (preset.provider === 'codex') {
    const base = readConfig().codex;
    const config: CodexConfig = {
      ...base,
      model: effective.model,
      reasoningEffort: effective.effort,
      approvalMode: effective.approvalMode,
      sandbox: effective.sandbox,
    };
    const id = await chat.openNew(cwd, config);
    if (picksProfile) chat.notePickedAtLaunch(id);
  } else {
    const base = readClaudeConfig().claude;
    const config: ClaudeConfig = {
      ...base,
      model: effective.model,
      effort: effective.effort,
      permissionMode: effective.approvalMode,
    };
    const id = await claudeChat.openNew(cwd, config);
    if (picksProfile) claudeChat.notePickedAtLaunch(id);
  }
}

/**
 * 定義ファイルを選んで実行し、ワークフローViewを開く（design.md §16.8）。
 *
 * `allow` を含むタスクがあれば、`runner.start` が `needsAllowConfirmation` を返す
 * （design.md §16.7「実行開始時に...確認を取る」）。ここで確認し、了承が得られたときだけ
 * `allowConfirmed: true` を付けて呼び直す。
 */
/**
 * `verify.commands` を実行してよいかを利用者に確かめる（Issue #1378）。runごとに1回だけ
 * 呼ばれる。コマンドは実行する文字列そのままを見せるため、切り詰めずに、
 * 制御文字・不可視文字をエスケープして見える形にしてから並べる。
 */
async function confirmVerifyCommands(request: VerifyCommandConsentRequest): Promise<boolean> {
  const lines = request.commands.map(formatVerifyCommandForDisplay);
  const choice = await vscode.window.showWarningMessage(
    `ワークフロー「${request.workflowName}」の検証コマンドを実行しますか？`,
    {
      modal: true,
      detail:
        '各タスクのworktreeで、次のコマンドをシェル経由で実行します。' +
        'AIのサンドボックスの外で、拡張機能の権限で動きます。' +
        'コマンドが読むファイル（package.jsonのscriptなど）はタスクのAIが書き換えている場合があります。\n' +
        '許可はこの実行（run）の間だけ有効です。許可しない場合は実行せず、' +
        'ファイル・diffの検査と意味レビューだけを行います。\n\n' +
        lines.join('\n'),
    },
    '実行を許可',
  );
  return choice === '実行を許可';
}

function formatWorkflowMtime(mtime: number): string {
  const d = new Date(mtime);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}`
  );
}

/**
 * ワークフロー定義ファイルを実際に起動する（QuickPickで選んだあと、または分割ロードマップ
 * runの続きを自動起動するときの共通処理。Issue #1549）。allow確認モーダル・エラー表示・
 * View表示まで含めて`runWorkflow`と自動起動の両方から呼べるようにここへ切り出した。
 */
async function startWorkflowFile(
  runner: WorkflowRunner,
  view: WorkflowViewManager,
  log: Logger,
  fileFsPath: string,
  workspaceRootFsPath: string,
  label: string,
): Promise<void> {
  let result = await runner.start(fileFsPath, workspaceRootFsPath);
  if (!result.ok && result.needsAllowConfirmation === true) {
    const ids = (result.allowTaskIds ?? []).join(', ');
    const choice = await vscode.window.showWarningMessage(
      `このワークフローは既定の危険操作チェックを解除しているタスクがあります（${ids}）。` +
        'これらのタスクでは allow に一致する操作が承認なしで実行されます。実行しますか？',
      { modal: true },
      '実行する',
    );
    if (choice !== '実行する') {
      return;
    }
    // 確認したのは、確認時に読んだ内容そのもの。呼び直しの時点で定義が書き換わっていれば
    // ダイジェストが食い違い、`runner.start` がもう一度確認を求める（Issue #1107）
    result = await runner.start(fileFsPath, workspaceRootFsPath, {
      allowConfirmed: true,
      ...(result.allowDigest === undefined ? {} : { allowConfirmedDigest: result.allowDigest }),
    });
  }
  if (!result.ok && result.needsReview === true) {
    // 自動レビューが上限で止まった定義は、ここで先へ進む手段を出す（Issue #1654）
    const detail = (result.errors ?? []).map((e) => e.message).join('\n');
    log.warn(`ワークフローを開始できません:\n${detail}`);
    const choice = await vscode.window.showErrorMessage(
      `ワークフローを開始できません: ${detail}`,
      CONTINUE_REVIEW_ACTION,
      APPROVE_AND_RUN_ACTION,
    );
    if (choice === CONTINUE_REVIEW_ACTION) {
      await vscode.commands.executeCommand('agent.workflows.review', fileFsPath);
    } else if (choice === APPROVE_AND_RUN_ACTION) {
      const doc = await vscode.workspace.openTextDocument(fileFsPath);
      if (await approveWorkflowReview(doc, fileFsPath, log)) {
        await startWorkflowFile(runner, view, log, fileFsPath, workspaceRootFsPath, label);
      }
    }
    return;
  }
  if (!result.ok) {
    const detail = (result.errors ?? []).map((e) => e.message).join('\n');
    log.error(`ワークフローを開始できません:\n${detail}`);
    void vscode.window.showErrorMessage(`ワークフローを開始できません: ${detail}`);
    return;
  }
  void vscode.window.showInformationMessage(`ワークフローを開始しました: ${label}`);
  view.show(result.runId);
}

/**
 * ロードマップ分割の次のチャンクを自動起動する（Issue #1549）。終わったrunの定義ファイルを
 * 読み直して`roadmapChunk`を取り出し、同じ`batch`で`index + 1`のYAMLを
 * `readWorkflowsConfig().dir`配下から探して起動する。
 *
 * `WorkflowRunSnapshot`/`LiveRunSummary`はどちらも`roadmapChunk`を運ばないため
 * （Viewが必要とする形に絞ってある）、ここでは`defPath`から`parseWorkflowYaml`で読み直す。
 * 見つからない・読めない場合はrunそのものは既に成功しているため、エラーではなく
 * 情報メッセージに留めて処理を止める。
 */
async function continueNextRoadmapChunk(
  runner: WorkflowRunner,
  view: WorkflowViewManager,
  log: Logger,
  defPath: string,
): Promise<void> {
  let finished: WorkflowDefinition;
  try {
    finished = parseWorkflowYaml(await fsPromises.readFile(defPath, 'utf8'));
  } catch (err) {
    log.warn(
      `[roadmap] 完了したワークフロー定義を読み直せませんでした（${defPath}）: ${sanitizeForLog(String(err))}`,
    );
    return;
  }
  const chunk = finished.roadmapChunk;
  if (chunk === undefined || chunk.index >= chunk.total) {
    return;
  }
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(defPath));
  if (folder === undefined) {
    log.warn(
      '[roadmap] ワークフロー定義がワークスペース外にあるため、次のチャンクを自動起動できません',
    );
    return;
  }
  const dir = readWorkflowsConfig().dir;
  const pattern = new vscode.RelativePattern(folder, `${dir}/**/*.{yaml,yml}`);
  const files = await vscode.workspace.findFiles(pattern, undefined, 200);
  for (const file of files) {
    let candidate: WorkflowDefinition;
    try {
      candidate = parseWorkflowYaml(await fsPromises.readFile(file.fsPath, 'utf8'));
    } catch {
      continue;
    }
    if (
      candidate.roadmapChunk?.batch === chunk.batch &&
      candidate.roadmapChunk.index === chunk.index + 1
    ) {
      await startWorkflowFile(
        runner,
        view,
        log,
        file.fsPath,
        folder.uri.fsPath,
        path.basename(file.fsPath),
      );
      return;
    }
  }
  void vscode.window.showInformationMessage(
    `ロードマップの分割runが完了しましたが、続き（${chunk.index + 1}/${chunk.total}）の` +
      `ワークフロー定義が見つかりませんでした（${dir} 配下を確認してください）`,
  );
}

/** ワークフロー定義フォルダ配下のYAMLを、更新日時の新しい順に並べて選ばせる。 */
async function pickWorkflowFile(
  folder: vscode.WorkspaceFolder,
  placeHolder: string,
): Promise<{ label: string; file: vscode.Uri } | undefined> {
  const dir = readWorkflowsConfig().dir;
  const pattern = new vscode.RelativePattern(folder, `${dir}/**/*.{yaml,yml}`);
  const files = await vscode.workspace.findFiles(pattern, undefined, 200);
  if (files.length === 0) {
    void vscode.window.showInformationMessage(
      `ワークフロー定義が見つかりません（${dir} 配下に .yaml / .yml を置いてください）`,
    );
    return undefined;
  }
  // レビューで定義が増えても最新を選べるよう、更新日時の新しい順に並べて日時を添える（Issue #1547）
  const entries = await Promise.all(
    files.map(async (f) => {
      const mtime = await vscode.workspace.fs.stat(f).then(
        (s) => s.mtime,
        () => 0,
      );
      return { file: f, mtime };
    }),
  );
  entries.sort((a, b) => b.mtime - a.mtime);
  return vscode.window.showQuickPick(
    entries.map(({ file, mtime }) => ({
      label: path.basename(file.fsPath),
      description: mtime > 0 ? `更新 ${formatWorkflowMtime(mtime)}` : '',
      detail: vscode.workspace.asRelativePath(file),
      file,
    })),
    { placeHolder: `${placeHolder}（更新日時の新しい順）`, matchOnDetail: true },
  );
}

async function runWorkflow(
  runner: WorkflowRunner,
  view: WorkflowViewManager,
  log: Logger,
): Promise<void> {
  const folder = currentWorkspaceFolder();
  if (folder === undefined) {
    void vscode.window.showErrorMessage('ワークフローを実行するにはフォルダを開いてください');
    return;
  }
  const picked = await pickWorkflowFile(folder, '実行するワークフロー定義を選択');
  if (picked === undefined) {
    return;
  }

  await startWorkflowFile(runner, view, log, picked.file.fsPath, folder.uri.fsPath, picked.label);
}

/** 実行中のワークフローを選んで停止する。 */
async function stopWorkflow(runner: WorkflowRunner): Promise<void> {
  const live = runner.listLive().filter((r) => r.outcome === 'running');
  if (live.length === 0) {
    void vscode.window.showInformationMessage('実行中のワークフローはありません');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    live.map((r) => ({
      label: r.name === '' ? r.runId : r.name,
      description: r.defPath,
      runId: r.runId,
    })),
    { placeHolder: '停止するワークフロー実行を選択' },
  );
  if (picked === undefined) {
    return;
  }
  runner.stop(picked.runId);
}

/**
 * ワークフローの操作をまとめたQuickPick（issue #250、design.md §16.22）。
 *
 * サイドパネル（Agentsビューのタイトル行）とチャット画面（`#composer` のアイコン）の
 * どちらから押してもこれが開く。項目の組み立ては `buildWorkflowMenuEntries` にあり、
 * ここは実行中の件数を数えて選ばれたコマンドへ渡すだけにしてある。
 *
 * `providerHint` はチャット画面から押されたときだけ入る（その画面のプロバイダ）。生成系の
 * コマンドへそのまま素通しし、どのエージェントで生成するかの判断は受け手に委ねる。
 */
async function showWorkflowMenu(runner: WorkflowRunner, providerHint?: unknown): Promise<void> {
  const runningCount = runner.listLive().filter((r) => r.outcome === 'running').length;
  const picked = await vscode.window.showQuickPick(buildWorkflowMenuEntries(runningCount), {
    placeHolder: 'ワークフロー（複数タスクの並列実行）の操作を選択',
  });
  if (picked === undefined) {
    return;
  }
  await vscode.commands.executeCommand(picked.command, providerHint);
}

/**
 * 生成セッション（分解・ロードマップ）を走らせるプロバイダを決める（issue #266）。
 *
 * チャット画面のアイコンから起動したときは、その画面のプロバイダをそのまま使う
 * （Claude Codeの画面から押したらClaude Codeで生成する）。サイドパネルやコマンド
 * パレットのように起動元が特定できないときだけ、その場で選んでもらう。
 *
 * `hint` は `executeCommand` の引数、つまり拡張機能の外からも渡せる値なので、
 * `isProvider` を通してから使う（未知の文字列は「指定なし」と同じ扱いにする）。
 * 選択せずに閉じたときは `undefined` を返し、呼び出し側は何もしない。
 */
async function resolvePlannerProvider(hint: unknown): Promise<Provider | undefined> {
  const fromHint = providerHintToProvider(hint);
  if (fromHint !== undefined) {
    return fromHint;
  }
  const picked = await vscode.window.showQuickPick(
    [
      { label: 'Codex', description: 'codex CLIで生成します', provider: 'codex' as const },
      {
        label: 'Claude Code',
        description: 'claude CLIで生成します',
        provider: 'claude' as const,
      },
    ],
    { placeHolder: '生成に使うエージェントを選択', ignoreFocusOut: true },
  );
  return picked?.provider;
}

/**
 * エディタの選択範囲をチャットの入力欄へ送る（issue #292、design.md §14.57）。
 *
 * 「パス:開始行-終了行」を見出し行にした本文を、直近にアクティブだったタブの入力欄へ
 * 挿すだけで、**送信はしない**（人が指示を書き足してから自分で送る。受入基準）。
 * メニューの`when`句（`editorHasSelection`）で選択が空のときは通常出ないが、
 * コマンドパレット経由の直接実行に備えて実行時にも防御する。
 */
async function sendEditorSelectionToChat(
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  antigravity: AntigravityChats,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (editor === undefined || editor.selection.isEmpty) {
    return;
  }

  const text = editor.document.getText(editor.selection);
  if (selectionTextExceedsLimit(text)) {
    void vscode.window.showWarningMessage(
      `選択範囲が大きすぎるため送れません（上限${MAX_SELECTION_BYTES}バイト）`,
    );
    return;
  }

  const range = computeSelectionLineRange(
    editor.selection.start.line,
    editor.selection.end.line,
    editor.selection.end.character,
  );
  const payload = buildSelectionPayload(
    workspaceRelativeDisplayPath(editor.document.uri),
    range,
    text,
  );

  // 複数開いているときは直近にアクティブだったタブを使う（3種類の会話を横断して
  // `activeSequence`で比べる。`ChatViewManager.getActiveComposerTarget`のJSDoc参照）
  const target = pickActiveComposerTarget(chat, claudeChat);
  const agy = antigravity.getActiveComposerTarget();
  if (agy && (!target || agy.activeSequence > target.activeSequence)) {
    agy.insert(payload);
    return;
  }
  if (target !== undefined) {
    target.insert(payload);
    return;
  }

  // チャットタブが1枚も無いときは、新しい会話を開いてから挿入する（受入基準）。
  // 起動元がエディタのため、どちらのエージェントを使うかは選んでもらう
  // （`resolvePlannerProvider`と同じ形だが、文言が「生成」専用のため使い回さない）
  const provider = await pickProviderForNewChat();
  if (provider === undefined) {
    return;
  }
  if (provider === 'antigravity') {
    antigravity.open(undefined, undefined, payload);
    return;
  }
  const manager = provider === 'codex' ? chat : claudeChat;
  await manager.openNew();
  manager.getActiveComposerTarget()?.insert(payload);
}

/**
 * 進捗画面を開く（issue #721）。対象は、より最近アクティブだったチャットのスレッド
 * （選択範囲の送り先と同じ決め方。`pickActiveComposerTarget`のJSDoc参照）。
 */
function openProgress(
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  progress: ProgressViewManager,
): void {
  const codex = chat.getActiveProgressTarget();
  const claude = claudeChat.getActiveProgressTarget();
  const target =
    codex === undefined
      ? claude
      : claude === undefined
        ? codex
        : codex.activeSequence >= claude.activeSequence
          ? codex
          : claude;
  if (target === undefined) {
    void vscode.window.showInformationMessage('進捗を出せるチャットが開かれていません');
    return;
  }
  progress.open(target);
}

/** Codex/Claude Codeのうち、より最近アクティブだった方の挿入先を返す。両方無ければ`undefined`。 */
function pickActiveComposerTarget(
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
): ActiveComposerTarget | undefined {
  const codex = chat.getActiveComposerTarget();
  const claude = claudeChat.getActiveComposerTarget();
  if (codex === undefined) {
    return claude;
  }
  if (claude === undefined) {
    return codex;
  }
  return codex.activeSequence >= claude.activeSequence ? codex : claude;
}

/**
 * 選択範囲を送るための新しい会話を、どちらのエージェントで開くか選ばせる（issue #292）。
 * `resolvePlannerProvider`（issue #266）と同じ形のQuickPickだが、あちらの文言は
 * 「生成」専用（ワークフローの分解・ロードマップ生成）のためこの用途では使い回さない。
 */
async function pickProviderForNewChat(): Promise<Provider | 'antigravity' | undefined> {
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: 'Codex',
        description: 'codex CLIで新しい会話を開きます',
        provider: 'codex' as const,
      },
      {
        label: 'Claude Code',
        description: 'claude CLIで新しい会話を開きます',
        provider: 'claude' as const,
      },
      {
        label: 'Antigravity',
        description: 'agy CLIで新しい会話を開きます',
        provider: 'antigravity' as const,
      },
    ],
    { placeHolder: '新しい会話を開くエージェントを選択', ignoreFocusOut: true },
  );
  return picked?.provider;
}

/**
 * 見出し行に使うパスの表示形式（issue #292）。ワークスペース直下からの相対パスにする。
 *
 * ワークスペース外のファイル（別フォルダを直接開いている等）は、ホームディレクトリ等の
 * 絶対パスをそのまま会話へ流し込まないよう、ファイル名だけを返す（会話はCLIプロセスへ
 * 送られ、記録にも残るため。design.md §14.57の判断）。
 */
function workspaceRelativeDisplayPath(uri: vscode.Uri): string {
  if (vscode.workspace.getWorkspaceFolder(uri) === undefined) {
    return path.basename(uri.fsPath);
  }
  return vscode.workspace.asRelativePath(uri, false);
}

/** ワークスペース直下の構成（ファイル・ディレクトリ名。隠しファイルは除く）。取得できなければ空配列。 */
async function listWorkspaceSummary(folder: vscode.WorkspaceFolder): Promise<string[]> {
  try {
    const entries = await vscode.workspace.fs.readDirectory(folder.uri);
    return entries
      .filter(([name]) => !name.startsWith('.'))
      .slice(0, 50)
      .map(([name, type]) => (type === vscode.FileType.Directory ? `${name}/` : name));
  } catch {
    return [];
  }
}

/** ワークスペース直下に指定した名前のファイルがあるか。 */
async function fileExists(folder: vscode.WorkspaceFolder, name: string): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(vscode.Uri.joinPath(folder.uri, name));
    return true;
  } catch {
    return false;
  }
}

/**
 * ロードマップ検証の警告（`RoadmapValidationResult.warnings`）をログ表示用の1行にまとめる
 * （Issue #427）。`errors`の組み立て方（メッセージを`separator`でつなげるだけ）に揃える。
 *
 * `RoadmapIssueEntry.message`は`roadmap.ts`側で組み立てる時点で既にid等を`sanitizeForLog`
 * 済み（#424）のため、ここでの再無害化は不要。
 */
export function formatRoadmapWarningsDetail(
  warnings: readonly RoadmapIssueEntry[],
  separator: string,
): string {
  return warnings.map((w) => w.message).join(separator);
}

/**
 * `correctedIssues`をログ表示用の1行にまとめる（Issue #427）。`itemId`はロードマップ
 * Markdown・LLM生成YAML由来で、双方向制御文字等を含みうるため`sanitizeForLog`を通す。
 *
 * 要素ごとに無害化してから連結する（`roadmap.ts`の配列連結箇所と同じ流儀）。文字列へ
 * まとめてから1回だけ`sanitizeForLog`を通すと、`SANITIZE_MAX_LEN`（200文字）で切り詰め
 * られたとき件数が多い場合に後続の要素が丸ごと失われるため、この順序は選ばない。
 */
export function formatCorrectedIssuesDetail(issues: readonly CorrectedIssue[]): string {
  return issues
    .map((c) => `${sanitizeForLog(c.itemId)}: ${c.actual ?? 'なし'} → ${c.expected ?? 'なし'}`)
    .join(', ');
}

/**
 * `droppedDependencies`をログ表示用の1行にまとめる（Issue #427）。
 * `formatCorrectedIssuesDetail`と同じ理由で要素ごとに`sanitizeForLog`を通す。
 */
export function formatDroppedDependenciesDetail(deps: readonly DroppedRoadmapDependency[]): string {
  return deps
    .map((d) => `${sanitizeForLog(d.itemId)} → ${sanitizeForLog(d.dependsOnId)}`)
    .join(', ');
}

/** `warnWithLogLink`が出す通知のボタンの文言（Issue #524）。 */
export const OPEN_LOG_ACTION = 'ログを開く';

/**
 * 「詳しくはログ」と書いてある警告通知を、ログを開くボタン付きで出す（Issue #524）。
 *
 * 文面はログを見ろと言っているのに、出力チャネルを開く導線はコマンドパレットの
 * `Codex: ログを表示`しかなく、通知からは辿れなかった。ボタンが押されたときだけ
 * `log.show()`を呼ぶ。
 *
 * 呼び出し側は返り値を待たない（`void`を付ける）。元の
 * `void vscode.window.showWarningMessage(...)`と同じく、通知の表示で後続の処理を
 * 止めない。Promiseを返しているのはテストからボタンの選択後まで進めるためで、
 * 呼び出し側で待つためではない。
 */
export async function warnWithLogLink(log: Logger, message: string): Promise<void> {
  const picked = await vscode.window.showWarningMessage(message, OPEN_LOG_ACTION);
  if (picked === OPEN_LOG_ACTION) {
    log.show();
  }
}

/**
 * ロードマップの生成・変換の失敗を人へ伝える（Issue #1442）。
 *
 * 通知には1行の要約だけを出し、検証エラー・レビュー指摘の本文は1件1行でログへ書く。
 * 本文を通知へ連結すると長すぎて読めなかった。生の応答があればエディタで開く。
 * 利用者が中断した場合は、中断した時点の候補を開くだけでエラー扱いしない。
 */
async function reportRoadmapFailure(
  result: Extract<GenerateRoadmapResult, { ok: false }>,
  prefix: string,
  log: Logger,
): Promise<void> {
  const details = result.details ?? [];
  const detailText = details.map((detail) => `\n- ${detail}`).join('');
  if (result.reason === 'cancelled') {
    log.info(`${prefix}: ${result.message}${detailText}`);
  } else {
    log.error(`${prefix}: ${result.message}${detailText}`);
  }
  if (result.rawResponse !== undefined) {
    const doc = await vscode.workspace.openTextDocument({
      content: result.rawResponse,
      language: 'markdown',
    });
    await vscode.window.showTextDocument(doc, { preview: false });
  }
  if (result.reason === 'cancelled') {
    void vscode.window.showInformationMessage(`${prefix}: ${result.message}`);
    return;
  }
  const picked = await vscode.window.showErrorMessage(
    `${prefix}: ${result.message}`,
    ...(details.length > 0 ? [OPEN_LOG_ACTION] : []),
  );
  if (picked === OPEN_LOG_ACTION) {
    log.show();
  }
}

/**
 * ロードマップの生成・変換を、取消ボタン付きの進捗通知の下で走らせる（Issue #1442）。
 * 意味レビューの反復に回数の上限が無いため、利用者が止められるようにする。取消は
 * `AbortSignal`へ写し、実行中のターンと次のパスの両方を止める。
 */
function withCancellableRoadmapProgress<T>(
  title: string,
  task: (signal: AbortSignal) => Promise<T>,
): Thenable<T> {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title, cancellable: true },
    (_progress, token) => {
      const controller = new AbortController();
      const subscription = token.onCancellationRequested(() => controller.abort());
      return task(controller.signal).finally(() => subscription.dispose());
    },
  );
}

function buildRoadmapTaskIssueBody(item: RoadmapItem): string {
  const dependencies = item.dependsOn.length > 0 ? item.dependsOn.join(', ') : 'なし';
  return [
    '## 機能',
    '',
    item.text,
    '',
    '## 完了条件',
    '',
    item.acceptance ?? '要確認',
    '',
    '## 根拠',
    '',
    item.evidence?.map((value) => `- ${value}`).join('\n') ?? '要確認',
    '',
    '## リスク・要確認',
    '',
    item.risks ?? 'なし',
    '',
    '## 依存',
    '',
    dependencies,
    '',
    '## ロードマップ',
    '',
    `- id: ${item.id}`,
  ].join('\n');
}

/**
 * ワークフローViewのロードマップ欄（Issue #1257）の口を組み立てる。
 *
 * 読み取りは最初のワークスペースフォルダ基準で解決し、**解決結果がそのフォルダの配下に
 * 収まっていることを確かめてから**読む（`roadmap`は`validateWorkflow`の`isSafeRoadmapPath`で
 * 検証済みだが、定義ファイルは外部から来るものなので読む直前にも確かめる。`worktree.ts`と
 * 同じ多層防御）。Issue一覧はクローズ済みも含めて取る（完了済みかどうかを出すため）。
 */
function createRoadmapViewPort(): RoadmapViewPort {
  const issuePort = createCliIssueListPort(nodeGitCommandRunner, nodeCliCommandRunner, {
    state: 'all',
  });
  return {
    async readRoadmap(relativePath: string): Promise<string | undefined> {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (root === undefined) {
        return undefined;
      }
      const target = path.resolve(root, relativePath);
      if (!isPathWithinRoot(target, root)) {
        return undefined;
      }
      return nodeRoadmapFileSystem.readTextFile(target);
    },
    async listIssues(): Promise<readonly RoadmapIssueSummary[] | undefined> {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (root === undefined) {
        return undefined;
      }
      return issuePort.listIssues(root);
    },
    async getIssueUrl(issue: number): Promise<string | undefined> {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (root === undefined) {
        return undefined;
      }
      return issuePort.getIssueUrl?.(root, issue);
    },
  };
}

/** ロードマップ生成時に未紐付けタスクをGitHub/GitLab Issueへ起票する。 */
function createRoadmapIssueCreationPort(): RoadmapIssueCreationPort {
  return {
    async createIssues(workspaceRoot, items) {
      const remote = await nodeGitCommandRunner.run(['remote', 'get-url', 'origin'], workspaceRoot);
      if (remote.code !== 0) {
        return { ok: false, message: 'originリモートを取得できませんでした' };
      }
      const forgeHost = detectForgeHost(remote.stdout.trim());
      if (forgeHost === undefined) {
        return { ok: false, message: 'GitHubまたはGitLabのoriginリモートが必要です' };
      }

      const issueNumbers = new Map<string, number>();
      for (const item of items) {
        const result = await createIssue(
          { cli: nodeCliCommandRunner, fs: nodeForgeFileSystem },
          {
            host: forgeHost,
            cwd: workspaceRoot,
            title: `${item.id}: ${item.text}`,
            body: buildRoadmapTaskIssueBody(item),
          },
        );
        if (!result.ok || result.url === undefined) {
          return {
            ok: false,
            message: result.ok ? `${item.id}のIssue URLを取得できませんでした` : result.message,
          };
        }
        const number = parsePullRequestNumberFromUrl(result.url);
        if (number === undefined) {
          return { ok: false, message: `${item.id}のIssue番号をURLから取得できませんでした` };
        }
        issueNumbers.set(item.id, number);
      }
      return { ok: true, issues: issueNumbers };
    },
  };
}

/**
 * ゴールの文からロードマップを生成する（design.md §16.19、#95・配線はIssue #105）。
 *
 * 生成セッションの起動は `roadmap.ts` の `createTaskSessionRoadmapGenerationPort` に委ねる。
 * `planWorkflowCommand`（分解セッション）と同じく、プロバイダは起動元のチャット画面から
 * 受け取り、特定できないときは `resolvePlannerProvider` が選ばせる（issue #266）。
 */
async function runRoadmap(
  issues: IssueListPort,
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  log: Logger,
  providerHint?: unknown,
): Promise<void> {
  const folder = currentWorkspaceFolder();
  if (folder === undefined) {
    void vscode.window.showErrorMessage('ロードマップを生成するにはフォルダを開いてください');
    return;
  }
  const goal = await vscode.window.showInputBox({
    prompt: 'ロードマップを生成するゴールを入力してください',
    ignoreFocusOut: true,
  });
  if (goal === undefined || goal.trim() === '') {
    return;
  }

  const provider = await resolvePlannerProvider(providerHint);
  if (provider === undefined) {
    return;
  }
  const workspaceRoot = folder.uri.fsPath;
  const host = provider === 'claude' ? claudeChat : chat;
  const [workspaceSummary, hasAgentsFile, hasClaudeFile] = await Promise.all([
    listWorkspaceSummary(folder),
    fileExists(folder, 'AGENTS.md'),
    fileExists(folder, 'CLAUDE.md'),
  ]);

  const roadmapDir = readWorkflowsConfig().roadmapDir;
  const fileName = await askOutputFileName(goal, roadmapDir, '.md');
  if (fileName === undefined) {
    log.info('ロードマップの生成を取り消しました');
    return;
  }

  const result = await withCancellableRoadmapProgress('ロードマップを生成しています…', (signal) => {
    const generation = createTaskSessionRoadmapGenerationPort(
      host,
      provider,
      workspaceRoot,
      signal,
    );
    return generateRoadmap(
      {
        generation,
        review: generation,
        issues,
        fs: nodeRoadmapFileSystem,
        issueCreation: createRoadmapIssueCreationPort(),
        log: (message) => log.info(message),
        signal,
      },
      {
        goal,
        workspaceRoot,
        roadmapDir,
        workspaceSummary,
        hasAgentsFile,
        hasClaudeFile,
        slug: fileName,
      },
    );
  });

  if (!result.ok) {
    await reportRoadmapFailure(result, 'ロードマップを生成できません', log);
    return;
  }

  if (result.validation.warnings.length > 0) {
    const detail = formatRoadmapWarningsDetail(result.validation.warnings, '\n');
    log.warn(`生成されたロードマップに警告があります:\n${detail}`);
    // Issue #427: この通知（showWarningMessage）を消すと、警告の握り潰しが再発する。
    // 呼び出し側のこの配線は自動テストでは検出できない（純粋関数側はユニットテストで担保）。
    void warnWithLogLink(
      log,
      `生成されたロードマップに警告が${result.validation.warnings.length}件あります。内容を確認してください（詳しくはログ）`,
    );
  }

  const doc = await vscode.workspace.openTextDocument(result.path);
  await vscode.window.showTextDocument(doc);
}

/** ワークスペース内の任意Markdownを、ワークフロー用ロードマップへ変換する。 */
async function convertMarkdownFileToRoadmap(
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  log: Logger,
  providerHint?: unknown,
): Promise<void> {
  const folder = currentWorkspaceFolder();
  if (folder === undefined) {
    void vscode.window.showErrorMessage('ロードマップを作成するにはフォルダを開いてください');
    return;
  }

  const files = await vscode.workspace.findFiles(
    new vscode.RelativePattern(folder, '**/*.md'),
    new vscode.RelativePattern(folder, '**/{node_modules,.git}/**'),
    500,
  );
  if (files.length === 0) {
    void vscode.window.showInformationMessage('変換できるMarkdownファイルが見つかりません');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    files.map((file) => ({ label: vscode.workspace.asRelativePath(file), file })),
    { placeHolder: 'ワークフロー用ロードマップへ変換するMarkdownを選択', ignoreFocusOut: true },
  );
  if (picked === undefined) {
    return;
  }

  const provider = await resolvePlannerProvider(providerHint);
  if (provider === undefined) {
    return;
  }
  const source = await vscode.workspace.openTextDocument(picked.file);
  const workspaceRoot = folder.uri.fsPath;
  const roadmapDir = readWorkflowsConfig().roadmapDir;
  const sourcePath = vscode.workspace.asRelativePath(picked.file, false);
  const fileName = await askOutputFileName(
    path.basename(sourcePath, path.extname(sourcePath)),
    roadmapDir,
    '.md',
  );
  if (fileName === undefined) {
    log.info('ロードマップへの変換を取り消しました');
    return;
  }

  const host = provider === 'claude' ? claudeChat : chat;
  const result = await withCancellableRoadmapProgress('ロードマップへ変換しています…', (signal) => {
    const generation = createTaskSessionRoadmapGenerationPort(
      host,
      provider,
      workspaceRoot,
      signal,
    );
    return convertMarkdownToRoadmap(
      {
        generation,
        review: generation,
        fs: nodeRoadmapFileSystem,
        log: (message) => log.info(message),
        signal,
      },
      {
        workspaceRoot,
        roadmapDir,
        slug: fileName,
        sourcePath,
        sourceMarkdown: source.getText(),
      },
    );
  });
  const savedPath = await finishRoadmapConversion(result, log);
  if (savedPath === undefined) {
    return;
  }
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(savedPath));
}

/**
 * ロードマップへの変換結果を人へ伝え、保存できたときだけ保存先を返す。
 *
 * 失敗時は`reportRoadmapFailure`で要約を通知し、成功時は検証の警告をログへ残す。
 * ファイルからの変換（`convertMarkdownFileToRoadmap`）とIssueからの変換
 * （`planWorkflowFromRoadmapIssueCommand`）で扱いを揃えるために共有する。
 */
async function finishRoadmapConversion(
  result: GenerateRoadmapResult,
  log: Logger,
): Promise<string | undefined> {
  if (!result.ok) {
    await reportRoadmapFailure(result, 'ロードマップへ変換できません', log);
    return undefined;
  }
  if (result.validation.warnings.length > 0) {
    log.warn(
      `変換したロードマップに警告があります:\n${formatRoadmapWarningsDetail(result.validation.warnings, '\n')}`,
    );
  }
  return result.path;
}

/**
 * ワークフロー定義（YAML）を生成する（design.md §16.9・§16.19、`agent.workflows.plan`）。
 *
 * 入力の経路を2つ持つ（design.md §16.19 2段目「ゴール文に加えて、ロードマップのファイルを
 * 取れるようにする」）。ゴール文からの直接生成はこれまでどおり、ロードマップからの生成は
 * `planWorkflowFromRoadmapCommand` に委ねる。
 */
async function planWorkflowCommand(
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  view: WorkflowViewManager,
  log: Logger,
  providerHint?: unknown,
): Promise<void> {
  const folder = currentWorkspaceFolder();
  if (folder === undefined) {
    void vscode.window.showErrorMessage('ワークフローを生成するにはフォルダを開いてください');
    return;
  }

  const source = await vscode.window.showQuickPick(
    [
      { label: 'ゴール文から生成', sourceKind: 'goal' as const },
      {
        label: 'ロードマップから生成',
        description: '既存のロードマップの1フェーズをタスクへ変換する（design.md §16.19）',
        sourceKind: 'roadmap' as const,
      },
      {
        label: 'ロードマップIssueから生成',
        description: 'roadmapラベルのIssueをロードマップへ変換してから生成する（Issue #1419）',
        sourceKind: 'roadmapIssue' as const,
      },
    ],
    { placeHolder: 'ワークフローの生成方法を選択', ignoreFocusOut: true },
  );
  if (source === undefined) {
    return;
  }
  const provider = await resolvePlannerProvider(providerHint);
  if (provider === undefined) {
    return;
  }
  if (source.sourceKind === 'roadmap') {
    await planWorkflowFromRoadmapCommand(chat, claudeChat, view, log, folder, provider);
    return;
  }
  if (source.sourceKind === 'roadmapIssue') {
    await planWorkflowFromRoadmapIssueCommand(chat, claudeChat, view, log, folder, provider);
    return;
  }
  await planWorkflowFromGoalCommand(chat, claudeChat, view, log, folder, provider, false);
}

/**
 * チームモードでワークフローを生成する（design.md §16.44、issue #693、`agent.workflows.team`）。
 *
 * 生成経路は`planWorkflowFromGoalCommand`と同じで、違いはタスクへ`role`を書かせることだけ。
 * この入口はゴール文からの生成に限る——ロードマップからチームモードで生成する経路は
 * `agent.workflows.plan`（`planWorkflowFromRoadmapCommand`）のモード選択に置いた
 * （Issue #1034）。同じことを2つの入口から選べるようにすると、どちらを使えばよいかが
 * 分からなくなるため、ここには足さない。ここでも実行はせず、YAMLを作ってViewを開くところで止める。
 */
async function planTeamWorkflowCommand(
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  view: WorkflowViewManager,
  log: Logger,
  providerHint?: unknown,
): Promise<void> {
  const folder = currentWorkspaceFolder();
  if (folder === undefined) {
    void vscode.window.showErrorMessage('チームモードを使うにはフォルダを開いてください');
    return;
  }
  const provider = await resolvePlannerProvider(providerHint);
  if (provider === undefined) {
    return;
  }
  await planWorkflowFromGoalCommand(chat, claudeChat, view, log, folder, provider, true);
}

/**
 * ゴール文からワークフロー定義（YAML）を生成する（design.md §16.9）。
 *
 * `planWorkflow`（`planner.ts`）はYAML文字列を作るだけで、実行は一切行わない。
 * ここではその結果を保存し、エディタとワークフローViewを開くところまでを担う。
 * `WorkflowRunner.start` は呼ばない — 生成したワークフローを走らせるのは、人が
 * ワークフローViewから明示的に「実行」を選んだとき（design.md §16.13）。
 */
async function planWorkflowFromGoalCommand(
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  view: WorkflowViewManager,
  log: Logger,
  folder: vscode.WorkspaceFolder,
  provider: Provider,
  /** チームモードか（issue #693）。trueならタスクへ`role`を書かせる。 */
  team: boolean,
): Promise<void> {
  const goal = await vscode.window.showInputBox({
    title: team ? 'チームで達成したいゴール' : 'ワークフローのゴール',
    prompt:
      '達成したいことを文章で入力してください（例: 認証機能を追加してテストとレビューまで終える）',
    ignoreFocusOut: true,
    // `workflow.ts`のprompt/done等と同じ上限を流用する（design.md §16.9セキュリティ監査
    // low「ゴール入力に長さ上限が無い」）。ここで拒否しておけば、プロンプトへ埋め込んだ
    // 結果生成されるYAMLがMAX_PROMPT_LENGTHで弾かれる事態を入力時点で避けられる
    validateInput: (value) =>
      value.length > MAX_PROMPT_LENGTH
        ? `ゴールが長すぎます（上限${MAX_PROMPT_LENGTH}文字）: ${value.length}文字`
        : undefined,
  });
  if (goal === undefined || goal.trim() === '') {
    return;
  }

  const host = provider === 'claude' ? claudeChat : chat;
  const workspaceRoot = folder.uri.fsPath;

  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'ワークフローを生成しています…' },
    async () => {
      const workspaceSummary = await buildWorkspaceSummary(workspaceRoot, nodePlannerWorkspacePort);
      return planWorkflow({
        goal,
        workspaceSummary,
        provider,
        host,
        cwd: workspaceRoot,
        baseline: readSafetyBaseline(),
        team,
        log,
      });
    },
  );

  if (result.ok) {
    await handlePlanSuccess(result, goal, workspaceRoot, view, log, provider, host, false);
    return;
  }
  await handlePlanFailure(result, log);
}

/**
 * ロードマップの1フェーズから、ワークフロー定義（YAML）を生成する（design.md §16.19
 * 2段目、`agent.workflows.plan`のロードマップ入力経路）。
 *
 * 材料の組み立てと分解セッションの起動は`roadmap.ts`の`planWorkflowFromRoadmapPhase`に
 * 委ねる。ここではロードマップファイルの選択・フェーズの選択（design.md §16.19「1回の
 * ワークフローで扱うのはロードマップの一部でよい」「次のフェーズだけYAMLにするを選べる
 * ようにする」）・結果の保存とView表示（`handlePlanSuccess`/`handlePlanFailure`をゴール文
 * 経路と共通で使う）を担う。
 */
async function planWorkflowFromRoadmapCommand(
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  view: WorkflowViewManager,
  log: Logger,
  folder: vscode.WorkspaceFolder,
  provider: Provider,
): Promise<void> {
  const roadmapDir = readWorkflowsConfig().roadmapDir;
  const pattern = new vscode.RelativePattern(folder, `${roadmapDir}/**/*.md`);
  const files = await vscode.workspace.findFiles(pattern, undefined, 200);
  if (files.length === 0) {
    void vscode.window.showInformationMessage(
      `ロードマップが見つかりません（${roadmapDir} 配下に .md を置いてください。先に「ロードマップの生成」を実行してください）`,
    );
    return;
  }
  const pickedFile = await vscode.window.showQuickPick(
    files.map((f) => ({ label: vscode.workspace.asRelativePath(f), file: f })),
    { placeHolder: '元にするロードマップを選択', ignoreFocusOut: true },
  );
  if (pickedFile === undefined) {
    return;
  }

  await planWorkflowFromRoadmapFile(chat, claudeChat, view, log, folder, provider, pickedFile.file);
}

/** QuickPickに出すIssueタイトルの上限文字数。 */
const ROADMAP_ISSUE_TITLE_MAX_LENGTH = 200;

/**
 * ロードマップIssueを選び、ロードマップへ変換してからワークフロー定義を生成する（Issue #1419）。
 *
 * `gh`/`glab`でのIssue取得は、人がこの経路を選んだ後にだけ行う。起動時やメニュー表示時に
 * 先回りして取得したり、キャッシュを事前に埋めたりしない。変換結果は`roadmapDir`へ保存し、
 * 以降はファイルを選んだ場合と同じ`planWorkflowFromRoadmapFile`で進める。
 */
async function planWorkflowFromRoadmapIssueCommand(
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  view: WorkflowViewManager,
  log: Logger,
  folder: vscode.WorkspaceFolder,
  provider: Provider,
): Promise<void> {
  const workspaceRoot = folder.uri.fsPath;
  const { roadmapDir, roadmapIssueLabel } = readWorkflowsConfig();
  // ラベルはCLI側でも絞る。一覧の上限の外にあるロードマップIssueを取りこぼさないため（Issue #1701）
  const issuePort = createCliIssueListPort(nodeGitCommandRunner, nodeCliCommandRunner, {
    label: roadmapIssueLabel,
  });
  const issues = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'ロードマップIssueを取得しています…' },
    () => issuePort.listIssues(workspaceRoot),
  );
  if (issues === undefined) {
    void vscode.window.showErrorMessage(
      'Issueを取得できません（originがGitHub/GitLabでない、またはgh/glabが使えない可能性があります）',
    );
    return;
  }
  const wantedLabel = roadmapIssueLabel.toLowerCase();
  const roadmapIssues = issues.filter((issue) =>
    (issue.labels ?? []).some((label) => label.toLowerCase() === wantedLabel),
  );
  if (roadmapIssues.length === 0) {
    void vscode.window.showInformationMessage(
      `「${roadmapIssueLabel}」ラベルの付いたopenのIssueが見つかりません`,
    );
    return;
  }
  const picked = await vscode.window.showQuickPick(
    roadmapIssues.map((issue) => ({
      label: `#${issue.number} ${sanitizeInlineText(issue.title, ROADMAP_ISSUE_TITLE_MAX_LENGTH)}`,
      issue,
    })),
    { placeHolder: 'ワークフローの元にするロードマップIssueを選択', ignoreFocusOut: true },
  );
  if (picked === undefined) {
    return;
  }
  const body = picked.issue.body ?? '';
  if (body.trim() === '') {
    void vscode.window.showErrorMessage(`#${picked.issue.number} の本文が空のため変換できません`);
    return;
  }

  const fileName = await askOutputFileName(picked.issue.title, roadmapDir, '.md');
  if (fileName === undefined) {
    log.info('ロードマップIssueからの生成を取り消しました');
    return;
  }

  const host = provider === 'claude' ? claudeChat : chat;
  const result = await withCancellableRoadmapProgress('ロードマップへ変換しています…', (signal) => {
    const generation = createTaskSessionRoadmapGenerationPort(
      host,
      provider,
      workspaceRoot,
      signal,
    );
    return convertMarkdownToRoadmap(
      {
        generation,
        review: generation,
        fs: nodeRoadmapFileSystem,
        log: (message) => log.info(message),
        signal,
      },
      {
        workspaceRoot,
        roadmapDir,
        slug: fileName,
        sourcePath: picked.issue.url ?? `Issue #${picked.issue.number}`,
        sourceIssue: picked.issue.number,
        sourceMarkdown: body,
      },
    );
  });
  const savedPath = await finishRoadmapConversion(result, log);
  if (savedPath === undefined) {
    return;
  }
  const savedUri = vscode.Uri.file(savedPath);
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(savedUri), {
    preview: false,
  });
  await planWorkflowFromRoadmapFile(chat, claudeChat, view, log, folder, provider, savedUri);
}

/**
 * 選んだロードマップファイルから、フェーズ選択・YAML生成・保存までを進める。
 *
 * ファイル選択からの経路（`planWorkflowFromRoadmapCommand`）と、ロードマップIssueを
 * 変換して保存した直後の経路（`planWorkflowFromRoadmapIssueCommand`、Issue #1419）が共有する。
 */
async function planWorkflowFromRoadmapFile(
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  view: WorkflowViewManager,
  log: Logger,
  folder: vscode.WorkspaceFolder,
  provider: Provider,
  roadmapFile: vscode.Uri,
): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(roadmapFile);
  const parsed = parseRoadmapMarkdown(doc.getText());
  if (parsed.phases.length === 0) {
    void vscode.window.showErrorMessage('選択したロードマップにフェーズ・項目がありません');
    return;
  }
  const validation = validateRoadmap(parsed);
  if (validation.errors.length > 0) {
    log.error(
      `[planner] 選択したロードマップに問題があります: ${validation.errors
        .map((e) => e.message)
        .join(' / ')}`,
    );
    void warnWithLogLink(
      log,
      '選択したロードマップに問題があります。内容を確認してください（詳しくはログ）',
    );
    return;
  }

  if (validation.warnings.length > 0) {
    log.warn(
      `[planner] 選択したロードマップに警告があります: ${formatRoadmapWarningsDetail(
        validation.warnings,
        ' / ',
      )}`,
    );
    // Issue #427: この通知（showWarningMessage）を消すと、警告の握り潰しが再発する。
    // 呼び出し側のこの配線は自動テストでは検出できない（純粋関数側はユニットテストで担保）。
    void warnWithLogLink(
      log,
      `選択したロードマップに警告が${validation.warnings.length}件あります。内容を確認してください（詳しくはログ）`,
    );
  }

  const pickedPhases = await pickRoadmapPhases(parsed);
  if (pickedPhases === undefined) {
    return;
  }

  const team = await pickWorkflowTeamMode();
  if (team === undefined) {
    return;
  }

  // 選んだフェーズをまとめて1本のYAMLにする。合計がタスク数の上限を超える選択では
  // フェーズ単位で複数のYAMLへ分ける（design.md §16.19 2段目）
  const chunks = splitRoadmapPhasesIntoChunks(pickedPhases);
  // 分割したYAML群を束ねる識別子（Issue #1549）。複数チャンクのときだけ発行し、
  // `withRoadmapReference`経由で各YAMLの`roadmapChunk`へ書き込む。runが`succeeded`で
  // 終わるたびに、この`batch`が一致する次の`index`のYAMLを`extension.ts`側が自動実行する
  const roadmapChunkBatch = chunks.length > 1 ? randomUUID() : undefined;
  if (chunks.length > 1) {
    void vscode.window.showInformationMessage(
      `選んだフェーズの項目数がタスク数の上限（${MAX_TASK_COUNT}件）を超えるため、` +
        `${chunks.length}個のワークフローへ分けて生成します。` +
        '前のrunが成功すると、次のrunを自動的に開始します。',
    );
  }

  const host = provider === 'claude' ? claudeChat : chat;
  const workspaceRoot = folder.uri.fsPath;
  const roadmapPath = vscode.workspace.asRelativePath(roadmapFile, false);
  let failed = 0;

  for (const [index, chunk] of chunks.entries()) {
    const progressTitle =
      chunks.length > 1
        ? `ワークフローを生成しています…（${index + 1}/${chunks.length}）`
        : 'ワークフローを生成しています…';
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: progressTitle },
      async () => {
        const workspaceSummary = await buildWorkspaceSummary(
          workspaceRoot,
          nodePlannerWorkspacePort,
        );
        return planWorkflowFromRoadmapPhases({
          roadmapTitle: parsed.title,
          chunk,
          workspaceSummary,
          provider,
          host,
          cwd: workspaceRoot,
          baseline: readSafetyBaseline(),
          log,
          team,
        });
      },
    );

    if (!result.ok) {
      failed += 1;
      await handlePlanFailure(result, log);
      continue;
    }

    // 生成した定義に「どのロードマップから作ったか」を残す（design.md §16.19）。runが
    // 終わったとき、この値を頼りにチェックを書き戻す。
    const withRoadmap = withRoadmapReference(
      result.yaml,
      result.definition,
      roadmapPath,
      roadmapChunkBatch === undefined
        ? undefined
        : { batch: roadmapChunkBatch, index: index + 1, total: chunks.length },
    );
    const resultWithRoadmap = {
      ...result,
      yaml: withRoadmap.yaml,
      definition: withRoadmap.definition,
    };

    if (result.correctedIssues.length > 0) {
      const detail = formatCorrectedIssuesDetail(result.correctedIssues);
      log.warn(`[planner] issueをロードマップの値へ直しました: ${detail}`);
      void vscode.window.showWarningMessage(
        `生成されたワークフローのissueがロードマップと違っていたため、${result.correctedIssues.length}件を` +
          'ロードマップの値へ直しました（誤った番号のままだとPR/MRのマージで無関係のIssueが閉じるため）',
      );
    }

    if (result.roadmapMismatches.length > 0) {
      log.warn(
        `[planner] ロードマップの材料が正しく転記されていない可能性があります: ${result.roadmapMismatches
          .map((m) => m.message)
          .join(' / ')}`,
      );
      void warnWithLogLink(
        log,
        '生成されたワークフローが、ロードマップの内容（id・依存・Issue）と一致しない箇所があります' +
          `（${result.roadmapMismatches.length}件）。内容を確認してください（詳しくはログ）`,
      );
    }

    if (result.droppedDependencies.length > 0) {
      const detail = formatDroppedDependenciesDetail(result.droppedDependencies);
      log.warn(`[planner] 分割によりYAMLをまたぐ依存を落としました: ${detail}`);
      void warnWithLogLink(
        log,
        `分割したため、このワークフローでは表現できない依存を${result.droppedDependencies.length}件` +
          '落としました。落とした依存の順序は、runを実行する順で守ってください（詳しくはログ）',
      );
    }

    if (chunk.overCapacity) {
      log.warn(
        `[planner] 1フェーズだけでタスク数の上限を超えています（${chunk.phaseNames.join(', ')}: ${chunk.items.length}件）`,
      );
      void vscode.window.showWarningMessage(
        `「${chunk.phaseNames.join('」「')}」は1フェーズだけでタスク数の上限（${MAX_TASK_COUNT}件）を超えています。` +
          'ロードマップ側でフェーズを分けてください',
      );
    }

    await handlePlanSuccess(
      resultWithRoadmap,
      buildRoadmapPlanGoal(parsed.title, chunk.phaseNames),
      workspaceRoot,
      view,
      log,
      provider,
      host,
      true,
    );
  }

  if (failed > 0) {
    void vscode.window.showErrorMessage(
      `${chunks.length}個のうち${failed}個のワークフローを生成できませんでした（開いたエディタの内容を確認してください）`,
    );
  }
}

/**
 * ロードマップ経路の生成モードを選ばせる（design.md §16.44、Issue #1034）。
 *
 * キャンセル（Escape）と選択を区別するため、選ばれなかった場合は`undefined`を返す。
 * 通常モードを先頭に置いて既定の挙動（`team: false`）を保つ。設定で既定を持たせないのは、
 * 選択状態が画面に出ないまま意図せずチームモードになるのを避けるため（Issue #1034の方針）。
 *
 * `export`しているのはテストから直接呼ぶため。コマンド本体（`planWorkflowFromRoadmapCommand`）は
 * 分解セッションまで動かさないと通せず、キャンセルでYAMLを作らないことだけを確かめられない。
 */
export async function pickWorkflowTeamMode(): Promise<boolean | undefined> {
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: '通常モード',
        description: '役割を付けずにタスクへ分解する（従来どおり）',
        team: false,
      },
      {
        label: 'チームモード',
        description: '各タスクへ役割を付け、役割ごとのmodel/effortで実行する（design.md §16.44）',
        team: true,
      },
    ],
    { placeHolder: '生成モードを選択', ignoreFocusOut: true },
  );
  return picked?.team;
}

/**
 * YAML化するフェーズを選ばせる（design.md §16.19 2段目）。
 *
 * 複数選択できる。フェーズをまたいで1本のYAMLにできるため、「全フェーズ」を先頭に置いて
 * ワンクリックで全体を選べるようにする（1つも選ばずに閉じた場合と、キャンセルした場合は
 * どちらも `undefined`）。返す順はロードマップ上の並び順に揃える（選んだ順ではない）。
 */
async function pickRoadmapPhases(parsed: ParsedRoadmap): Promise<RoadmapPhase[] | undefined> {
  const nextPhase = selectNextRoadmapPhase(parsed);
  const allPick = {
    label: `$(check-all) 全フェーズ（${parsed.phases.length}件）`,
    phase: undefined,
    description: 'ロードマップ全体を対象にします',
  };
  const phasePicks: { label: string; phase: RoadmapPhase | undefined; description?: string }[] = [
    allPick,
    ...parsed.phases.map((phase) => ({
      label: phase.name === '' ? '(無題のフェーズ)' : phase.name,
      phase,
      // `exactOptionalPropertyTypes`下では`description: undefined`を明示できないため、
      // 次のフェーズでなければキー自体を持たせない
      ...(phase === nextPhase ? { description: '次に着手すべきフェーズ' } : {}),
    })),
  ];

  const picked = await vscode.window.showQuickPick(phasePicks, {
    placeHolder: '変換するフェーズを選択（複数選べます。まとめて1本のYAMLにします）',
    ignoreFocusOut: true,
    canPickMany: true,
  });
  if (picked === undefined || picked.length === 0) {
    return undefined;
  }
  if (picked.some((item) => item.phase === undefined)) {
    return [...parsed.phases];
  }
  const selected = new Set(picked.map((item) => item.phase));
  return parsed.phases.filter((phase) => selected.has(phase));
}

/**
 * 生成物の保存先ファイル名（拡張子なし）を利用者に確認してもらう。
 *
 * 既定値は `slugifyGoal` がゴール文から機械的に作るが、ゴールにファイルパスや指示の
 * 言い回しが混ざっているとそのまま読みにくい名前になる。保存の直前に一度見せて直せる
 * ようにする（Enterでそのまま採用できるので、既定で良ければ操作は増えない）。
 *
 * 取り消し（Escape）は `undefined` を返す。呼び出し側は保存を中止する。
 */
async function askOutputFileName(
  goal: string,
  relativeDir: string,
  extension: string,
): Promise<string | undefined> {
  const value = await vscode.window.showInputBox({
    prompt: `保存先のファイル名（${relativeDir}/<名前>${extension}）`,
    value: slugifyGoal(goal),
    ignoreFocusOut: true,
    validateInput: (input) => validateSlugInput(input),
  });
  return value === undefined ? undefined : value.trim();
}

/**
 * 一覧取得と書き込みの間に別の生成が割り込んでも上書きしないよう、排他フラグ（`wx`）で
 * 書き込む（design.md §16.9セキュリティ監査 low）。`EEXIST`（他プロセス・他コマンド
 * 呼び出しが同名で先に作っていた）なら、その名前を候補集合へ足して連番を1つ進め、
 * 空いている名前が見つかるまで再試行する。
 */
async function writeUniqueWorkflowFile(
  dirAbs: string,
  slug: string,
  existingBaseNames: Set<string>,
  yaml: string,
): Promise<string> {
  for (;;) {
    const baseName = resolveUniqueFileName(slug, existingBaseNames);
    const filePath = path.join(dirAbs, `${baseName}.yaml`);
    try {
      await fsPromises.writeFile(filePath, yaml, { encoding: 'utf8', flag: 'wx' });
      return filePath;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw e;
      }
      existingBaseNames.add(baseName);
    }
  }
}

/**
 * 生成が検証を通ったときの後処理。`agent.workflows.dir`へ保存し、エディタとワークフロー
 * Viewを開く（design.md §16.9手順4）。セキュリティ警告があれば、該当行へ移動したうえで
 * 強調して知らせる（design.md §16.9「多数のタスクに紛れた1件のallowを人が見落とすのを
 * 防ぐ」）。
 *
 * 保存の後、別の読み取り専用セッションでタスク分解の妥当性をレビューする
 * （design.md §16.28、roadmap W3）。ゴール文からの生成（`planWorkflowFromGoalCommand`）と
 * ロードマップからの生成（`planWorkflowFromRoadmapCommand`）の両方がこの関数を通るため、
 * ここに置くことでどちらの起点で生成しても同じくレビューがかかる（片方だけ塞ぐ実装に
 * しない）。
 *
 * **エディタとワークフローViewの表示は、レビューの完了を待たない。** レビューは
 * `PLANNER_TURN_TIMEOUT_MS`（既定5分）までかかりうるため、表示までそれだけ人を待たせる
 * と「保存は妨げない」という受入基準の実質を損なう。表示はまず`securityWarnings`だけで
 * 出し、レビューはバックグラウンドで走らせる。指摘があれば修正セッションへ渡して検証済み
 * YAMLだけを適用し、再レビューで指摘が消えるまで最大3回繰り返す（design.md §16.28）。
 * このもう一度の呼び出しは無条件——ユーザーが既に別のrunの表示へ切り替えていた場合、
 * その表示がレビュー結果の到着で差し替わりうる（フォーカスは奪わない。W3の受入基準の
 * 対象外として許容している）。
 *
 * レビューを追いかける処理はバックグラウンドの`void`な即時実行関数（IIFE）の中にあり、
 * この関数自体は先に`resolve`済みのため、IIFE内で投げた例外を受け取る呼び出し元が無い。
 * `reviewWorkflowPlan`自体は例外を投げない設計だが、IIFE内の他の呼び出し
 * （`withProgress`・`previewDefinition`・`showWarningMessage`・エディタ保存）は投げうるため、
 * **IIFE全体を`try/catch`で囲み、失敗しても`log.warn`に留めて保存済みのYAMLを壊さない。**
 */
async function handlePlanSuccess(
  result: Extract<PlanWorkflowResult, { ok: true }>,
  goal: string,
  workspaceRoot: string,
  view: WorkflowViewManager,
  log: Logger,
  provider: Provider,
  host: TaskSessionHost,
  /**
   * ロードマップIssueから生成したか（Issue #1652）。trueならレビュー観点を絞り、自動修正を
   * 1回までにする。タスクの分け方・依存・Issue番号はロードマップで決まっているため。
   */
  fromRoadmap: boolean,
): Promise<void> {
  const dirConfig = readWorkflowsConfig().dir;
  const dirAbs = path.join(workspaceRoot, dirConfig);
  await fsPromises.mkdir(dirAbs, { recursive: true });

  const pattern = new vscode.RelativePattern(dirAbs, '*.{yaml,yml}');
  const existingFiles = await vscode.workspace.findFiles(pattern, undefined, 500);
  const existingBaseNames = new Set(
    existingFiles.map((f) => path.basename(f.fsPath).replace(/\.ya?ml$/i, '')),
  );
  const fileName = await askOutputFileName(goal, dirConfig, '.yaml');
  if (fileName === undefined) {
    log.info('ワークフロー定義の保存を取り消しました');
    return;
  }
  const plannerModel =
    provider === 'codex' ? readConfig().codex.model : readClaudeConfig().claude.model;
  const pendingReview = withWorkflowReviewStatus(result.yaml, result.definition, 'reviewing', {
    provider,
    model: plannerModel,
    revision: 0,
    findingCount: 0,
    findingsResolved: 0,
  });
  const filePath = await writeUniqueWorkflowFile(
    dirAbs,
    fileName,
    existingBaseNames,
    pendingReview.yaml,
  );

  // 生成直後の表示はレビューの完了を待たない（design.md §16.28「表示は保存直後に出す。
  // レビューは後追いで警告欄へ足す」）。エディタより先にViewを開く。エディタの
  // `showTextDocument`が最後に呼ばれるほうへフォーカスが残るようにするため（Viewの
  // パネル作成自体はフォーカスを奪う作りのため）
  view.previewDefinition(
    filePath,
    pendingReview.definition,
    result.securityWarnings.map((w) => ({
      kind: 'plannerSecurity' as const,
      taskId: w.taskId,
      message: w.message,
    })),
  );

  const doc = await vscode.workspace.openTextDocument(filePath);
  const editor = await vscode.window.showTextDocument(doc, { preview: false });

  if (result.droppedTemplateRefs.length > 0) {
    const detail = result.droppedTemplateRefs.map((r) => `${r.taskId}: ${r.ref}`).join(', ');
    log.warn(`[planner] dependsOnに無いタスクを参照するテンプレート変数を落としました: ${detail}`);
    void warnWithLogLink(
      log,
      `dependsOnに挙げていないタスクを参照していたテンプレート変数を${result.droppedTemplateRefs.length}件` +
        '落としました（そのままでは検証を通らないため）。参照が消えて文意が通らないタスクがないか確認してください（詳しくはログ）',
    );
  }

  const verifyWarnings = findMissingVerifyWarnings(pendingReview.definition.tasks);
  if (verifyWarnings.length > 0) {
    log.warn(
      `[planner] verify.commands の無いコード変更タスクがあります: ${verifyWarnings
        .map((w) => w.message)
        .join(' / ')}`,
    );
    void warnWithLogLink(
      log,
      `verify.commands の無いコード変更タスクが${verifyWarnings.length}件あります。` +
        'これらの完了は自己申告だけで確定します（詳しくはログ）',
    );
  }

  if (result.securityWarnings.length > 0) {
    const first = result.securityWarnings[0];
    if (first !== undefined) {
      const line = locateSecurityWarningLine(pendingReview.yaml, first.taskId, first.kind);
      if (line !== undefined) {
        const pos = new vscode.Position(Math.max(0, line - 1), 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
    }
    log.warn(
      `[planner] 生成されたワークフローは既定の安全設定を上書きしています: ${result.securityWarnings
        .map((w) => w.message)
        .join(' / ')}`,
    );
    void vscode.window.showWarningMessage(
      `生成されたワークフローは既定の安全設定を上書きする指定を含んでいます（${result.securityWarnings.length}件）。` +
        '内容を確認してから実行してください。',
    );
  } else {
    void vscode.window.showInformationMessage(
      `ワークフローを生成しました: ${path.relative(workspaceRoot, filePath)}` +
        (result.attempts > 1 ? '（検証エラーを踏まえて再生成しました）' : ''),
    );
  }

  // 保存済みYAMLを別セッションでレビューし、指摘があれば修正セッションへ戻してから
  // 再レビューする。各セッションは読み取り専用で、ファイルへの反映はこのUI層だけが行う。
  // 利用者が開いたエディタを編集した場合は、内容を上書きせず警告を残して止める。
  void runWorkflowReviewLoop({
    doc,
    filePath,
    goal,
    workspaceRoot,
    view,
    log,
    provider,
    plannerModel,
    host,
    fromRoadmap,
    yaml: pendingReview.yaml,
    definition: pendingReview.definition,
    securityWarnings: result.securityWarnings,
    startRevision: 0,
    findingsResolved: 0,
  });
}

/** `runWorkflowReviewLoop`の入力。生成直後と、利用者が再レビューを指示したときの両方から渡す。 */
interface WorkflowReviewLoopInput {
  doc: vscode.TextDocument;
  filePath: string;
  goal: string;
  workspaceRoot: string;
  view: WorkflowViewManager;
  log: Logger;
  provider: Provider;
  plannerModel: string;
  host: TaskSessionHost;
  fromRoadmap: boolean;
  yaml: string;
  definition: WorkflowDefinition;
  securityWarnings: readonly SecurityWarning[];
  /** 通算の修正回数。上限を超えて続けるときは、前回までの回数から数え続ける（Issue #1654）。 */
  startRevision: number;
  /** これまでに修正へ回した指摘の通算件数。 */
  findingsResolved: number;
}

/**
 * 保存済みワークフローYAMLのレビューと修正を回す（Issue #1654で生成直後の処理から切り出した）。
 * 指摘0件になったときだけ`reviewStatus: ready`を書く。自動修正の上限到達とレビュー失敗では
 * `reviewing`のまま止め、レビューを続けるか、確認済みとして実行可にするかを利用者に選ばせる。
 */
async function runWorkflowReviewLoop(input: WorkflowReviewLoopInput): Promise<void> {
  const {
    doc,
    filePath,
    goal,
    workspaceRoot,
    view,
    log,
    provider,
    plannerModel,
    host,
    fromRoadmap,
  } = input;
  try {
    let yaml = input.yaml;
    let definition = input.definition;
    let securityWarnings = input.securityWarnings;
    let totalReviewFindings = input.findingsResolved;
    const maxRevisions = maxAutoReviewRevisions(fromRoadmap);
    const firstRevision = input.startRevision;
    for (let revision = firstRevision; revision <= firstRevision + maxRevisions; revision += 1) {
      const step = revision - firstRevision;
      const review = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title:
            revision === 0
              ? 'ワークフローをレビューしています…'
              : step === 0
                ? 'ワークフローを再レビューしています…'
                : `ワークフローを再レビューしています…（${step}/${maxRevisions}）`,
        },
        () =>
          reviewWorkflowPlan({
            goal,
            yaml,
            provider,
            host,
            cwd: workspaceRoot,
            log,
            fromRoadmap,
          }),
      );

      // 失敗したレビューは指摘0件を意味しない。readyへ書き換えず、利用者に判断を委ねる
      if (review.error !== undefined) {
        log.warn(`[planner] ワークフローのレビューに失敗しました: ${sanitizeForLog(review.error)}`);
        await offerWorkflowReviewOverride(
          input,
          'ワークフローのレビューに失敗したため、レビュー完了状態にしていません',
          { revision, findingsResolved: totalReviewFindings, remainingFindings: undefined },
        );
        return;
      }

      if (review.findings.length === 0) {
        if (doc.isDirty || doc.getText() !== yaml) {
          log.warn(
            '[planner] 利用者によるYAML編集を検出したため、reviewStatusをreadyへ変更しませんでした',
          );
          void warnWithLogLink(
            log,
            '開いたワークフローYAMLが編集されたため、レビュー完了状態を自動反映しませんでした（詳しくはログ）',
          );
          return;
        }
        const ready = withWorkflowReviewStatus(yaml, definition, 'ready', {
          provider,
          model: plannerModel,
          revision,
          findingCount: 0,
          findingsResolved: totalReviewFindings,
        });
        const readyEdit = new vscode.WorkspaceEdit();
        readyEdit.replace(
          doc.uri,
          new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)),
          ready.yaml,
        );
        if (!(await vscode.workspace.applyEdit(readyEdit)) || !(await doc.save())) {
          void warnWithLogLink(
            log,
            'レビュー完了状態を保存できなかったため、ワークフローは実行待ちのままです（詳しくはログ）',
          );
          return;
        }
        yaml = ready.yaml;
        definition = ready.definition;
        view.previewDefinition(
          filePath,
          definition,
          securityWarnings.map((warning) => ({
            kind: 'plannerSecurity' as const,
            taskId: warning.taskId,
            message: warning.message,
          })),
        );
        log.info(
          revision === 0
            ? '[planner] ワークフローのレビューが完了しました（指摘なし）'
            : `[planner] ワークフローのレビューが完了しました（${revision}回修正後に指摘なし）`,
        );
        if (revision > 0) {
          void vscode.window.showInformationMessage(
            `レビュー指摘を反映し、ワークフローの再レビューを通過しました（${revision}回修正）。`,
          );
        }
        return;
      }

      const warnings = [
        ...securityWarnings.map((w) => ({
          kind: 'plannerSecurity' as const,
          taskId: w.taskId,
          message: w.message,
        })),
        ...review.findings.map((finding) => ({
          kind: 'plannerReview' as const,
          taskId: finding.taskIds[0],
          message:
            finding.taskIds.length > 0
              ? `[${finding.taskIds.join(', ')}] ${finding.message}`
              : finding.message,
        })),
      ];
      totalReviewFindings += review.findings.length;
      view.previewDefinition(filePath, definition, warnings);

      if (step === maxRevisions) {
        log.warn(
          `[planner] タスク分解レビューの自動修正が上限${maxRevisions}回に達しました: ${review.findings
            .map((finding) => sanitizeForLog(finding.message))
            .join(' / ')}`,
        );
        await offerWorkflowReviewOverride(
          input,
          `タスク分解レビューの自動修正が上限${maxRevisions}回に達しました（指摘${review.findings.length}件）`,
          {
            revision,
            findingsResolved: totalReviewFindings - review.findings.length,
            remainingFindings: review.findings.length,
          },
        );
        return;
      }

      const revised = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `レビュー指摘を反映しています…（${step + 1}/${maxRevisions}）`,
        },
        () =>
          reviseWorkflowPlan({
            goal,
            yaml,
            findings: review.findings,
            provider,
            host,
            cwd: workspaceRoot,
            baseline: readSafetyBaseline(),
            log,
            fromRoadmap,
          }),
      );
      if (!revised.ok) {
        void warnWithLogLink(
          log,
          `レビュー指摘を反映したYAMLを適用できなかったため、自動修正を中止しました: ${sanitizeForLog(revised.error)}`,
        );
        return;
      }
      if (revised.droppedTemplateRefs.length > 0) {
        log.warn(
          `[planner] レビュー指摘の修正時にdependsOnに無いテンプレート変数を落としました: ${revised.droppedTemplateRefs
            .map((reference) => `${reference.taskId}: ${reference.ref}`)
            .join(', ')}`,
        );
      }

      // ファイルを開いてから利用者が編集していれば、その編集を上書きしない。修正案は
      // エージェントではなくこのUI層が適用するため、保存前の本文比較をここで行う。
      if (doc.isDirty || doc.getText() !== yaml) {
        log.warn(
          '[planner] 利用者によるYAML編集を検出したため、レビュー指摘の自動反映を中止しました',
        );
        void warnWithLogLink(
          log,
          '開いたワークフローYAMLが編集されたため、レビュー指摘の自動反映を中止しました（詳しくはログ）',
        );
        return;
      }
      const revisedReviewing = withWorkflowReviewStatus(
        revised.yaml,
        revised.definition,
        'reviewing',
        {
          provider,
          model: plannerModel,
          revision: revision + 1,
          findingCount: review.findings.length,
          findingsResolved: totalReviewFindings,
        },
      );
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        doc.uri,
        new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)),
        revisedReviewing.yaml,
      );
      if (!(await vscode.workspace.applyEdit(edit)) || !(await doc.save())) {
        void warnWithLogLink(
          log,
          'レビュー指摘を反映したYAMLを保存できなかったため、自動修正を中止しました（詳しくはログ）',
        );
        return;
      }

      yaml = revisedReviewing.yaml;
      definition = revisedReviewing.definition;
      securityWarnings = revised.securityWarnings;
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    log.warn(
      `[planner] タスク分解のレビュー表示中にエラーが発生しました: ${sanitizeForLog(message)}`,
    );
  }
}

const CONTINUE_REVIEW_ACTION = 'レビューを続ける';
const APPROVE_REVIEW_ACTION = '確認済みとして実行可にする';
const APPROVE_AND_RUN_ACTION = '確認済みとして実行する';

/**
 * 自動レビューが指摘0件で終わらなかったときに、次の手を利用者に選ばせる（Issue #1654）。
 * 選ばなければ`reviewing`のまま残る。実行時にも同じ選択肢を出す（`startWorkflowFile`）。
 */
async function offerWorkflowReviewOverride(
  input: WorkflowReviewLoopInput,
  message: string,
  state: { revision: number; findingsResolved: number; remainingFindings: number | undefined },
): Promise<void> {
  const choice = await vscode.window.showWarningMessage(
    `${message}。レビューを続けるか、内容を確認のうえ実行可にしてください（詳しくはログ）`,
    CONTINUE_REVIEW_ACTION,
    APPROVE_REVIEW_ACTION,
    OPEN_LOG_ACTION,
  );
  if (choice === OPEN_LOG_ACTION) {
    input.log.show();
    return;
  }
  if (choice === CONTINUE_REVIEW_ACTION) {
    const current = readWorkflowDocForReview(input.doc);
    if (current === undefined) return;
    await runWorkflowReviewLoop({
      ...input,
      yaml: current.yaml,
      definition: current.definition,
      securityWarnings: detectSecurityWarnings(current.definition, readSafetyBaseline()),
      startRevision: state.revision,
      findingsResolved: state.findingsResolved,
    });
    return;
  }
  if (choice === APPROVE_REVIEW_ACTION) {
    await approveWorkflowReview(input.doc, input.filePath, input.log, {
      view: input.view,
      remainingFindings: state.remainingFindings,
    });
  }
}

/**
 * レビューを始め直す・承認する前に、エディタ上の現在の内容を読む。利用者が編集していれば
 * その内容を正とする（保存前の編集は上書きしてしまうため、保存を求めて止める）。
 */
function readWorkflowDocForReview(
  doc: vscode.TextDocument,
): { yaml: string; definition: WorkflowDefinition } | undefined {
  if (doc.isDirty) {
    void vscode.window.showWarningMessage(
      'ワークフローYAMLに未保存の編集があります。保存してからやり直してください',
    );
    return undefined;
  }
  const yaml = doc.getText();
  try {
    return { yaml, definition: parseWorkflowYaml(yaml) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    void vscode.window.showErrorMessage(`ワークフローYAMLを解析できません: ${message}`);
    return undefined;
  }
}

/**
 * 利用者の確認をもって`reviewStatus: ready`を書く（Issue #1654）。自動レビューが指摘0件で
 * 通過したのと区別できるよう、残った指摘の件数は`reviewFindingCount`へ残す。
 */
async function approveWorkflowReview(
  doc: vscode.TextDocument,
  filePath: string,
  log: Logger,
  options: { view?: WorkflowViewManager; remainingFindings?: number | undefined } = {},
): Promise<boolean> {
  const current = readWorkflowDocForReview(doc);
  if (current === undefined) return false;
  const findingCount = options.remainingFindings ?? current.definition.reviewFindingCount;
  const ready = withWorkflowReviewStatus(
    current.yaml,
    current.definition,
    'ready',
    findingCount === undefined ? {} : { findingCount },
  );
  const edit = new vscode.WorkspaceEdit();
  edit.replace(
    doc.uri,
    new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)),
    ready.yaml,
  );
  if (!(await vscode.workspace.applyEdit(edit)) || !(await doc.save())) {
    void warnWithLogLink(log, 'レビュー完了状態を保存できませんでした（詳しくはログ）');
    return false;
  }
  log.info(
    `[planner] 利用者の確認でワークフローを実行可にしました（未解決の指摘${findingCount ?? 0}件）: ${filePath}`,
  );
  options.view?.previewDefinition(
    filePath,
    ready.definition,
    detectSecurityWarnings(ready.definition, readSafetyBaseline()).map((warning) => ({
      kind: 'plannerSecurity' as const,
      taskId: warning.taskId,
      message: warning.message,
    })),
  );
  return true;
}

/**
 * 保存済みのワークフローYAMLをレビューし直す（コマンド`agent.workflows.review`。Issue #1654）。
 * 自動修正の上限に達したあとや、実行時に`reviewing`で止められたときに使う。
 */
async function reviewWorkflowFileCommand(
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  view: WorkflowViewManager,
  log: Logger,
  fileArg?: unknown,
): Promise<void> {
  const folder = currentWorkspaceFolder();
  if (folder === undefined) {
    void vscode.window.showErrorMessage('ワークフローをレビューするにはフォルダを開いてください');
    return;
  }
  const workspaceRoot = folder.uri.fsPath;
  let filePath = typeof fileArg === 'string' ? fileArg : undefined;
  if (filePath === undefined) {
    const active = vscode.window.activeTextEditor?.document;
    const dirAbs = path.join(workspaceRoot, readWorkflowsConfig().dir);
    const relative = active === undefined ? undefined : path.relative(dirAbs, active.uri.fsPath);
    if (
      active !== undefined &&
      relative !== undefined &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      /\.ya?ml$/iu.test(active.uri.fsPath)
    ) {
      filePath = active.uri.fsPath;
    } else {
      filePath = (await pickWorkflowFile(folder, 'レビューするワークフロー定義を選択'))?.file
        .fsPath;
    }
  }
  if (filePath === undefined) return;

  const doc = await vscode.workspace.openTextDocument(filePath);
  await vscode.window.showTextDocument(doc, { preview: false });
  const current = readWorkflowDocForReview(doc);
  if (current === undefined) return;
  const { definition } = current;

  let provider = definition.plannerProvider;
  if (provider === undefined) {
    const picked = await vscode.window.showQuickPick(
      [
        { label: 'Codex', provider: 'codex' as const },
        { label: 'Claude', provider: 'claude' as const },
      ],
      { placeHolder: 'レビューに使うエージェントを選択' },
    );
    if (picked === undefined) return;
    provider = picked.provider;
  }
  const plannerModel =
    definition.plannerModel ??
    (provider === 'codex' ? readConfig().codex.model : readClaudeConfig().claude.model);

  await runWorkflowReviewLoop({
    doc,
    filePath,
    goal: definition.goal ?? definition.name,
    workspaceRoot,
    view,
    log,
    provider,
    plannerModel,
    host: provider === 'claude' ? claudeChat : chat,
    fromRoadmap: definition.roadmap !== undefined,
    yaml: current.yaml,
    definition,
    securityWarnings: detectSecurityWarnings(definition, readSafetyBaseline()),
    startRevision: definition.reviewRevision ?? 0,
    findingsResolved: definition.reviewFindingsResolved ?? 0,
  });
}

/**
 * 2回とも検証を通らなかったときの後処理（design.md §16.9「生の返答をエディタで開いて
 * 人に委ねる」）。ワークフロー定義として保存はしない（無効なYAMLをそのまま
 * `agent.workflows.dir`へ置くと、他の一覧処理を壊しうるため）。
 */
async function handlePlanFailure(
  result: Extract<PlanWorkflowResult, { ok: false }>,
  log: Logger,
): Promise<void> {
  log.error(
    `[planner] 2回の生成でもワークフロー定義の検証を通せませんでした: ${result.lastErrors
      .map((e) => e.message)
      .join(' / ')}`,
  );
  const doc = await vscode.workspace.openTextDocument({
    content: result.rawResponse,
    language: 'yaml',
  });
  await vscode.window.showTextDocument(doc, { preview: false });
  void vscode.window.showErrorMessage(
    'ワークフロー定義の生成に失敗しました（検証エラーを踏まえた再生成でも通りませんでした）。' +
      '開いたエディタの内容を確認し、必要なら手で直してから保存してください。',
  );
}

/**
 * 指定した指示までを引き継いだ新しいセッションを作って開く。
 *
 * CLIの `codex fork` はターンを指定できないため、この操作だけ app-server の
 * `thread/fork` を使う。元のセッションは変更されない。
 */
async function forkFromTurn(
  codex: AgentProvider,
  appServer: AppServerClient,
  chat: ChatViewManager,
  tree: SessionTreeProvider,
  log: Logger,
  session: SessionSummary,
  turnId: string,
  ownerOf: (target: SessionSummary) => Promise<{ id: string; home: string } | undefined>,
): Promise<boolean> {
  // プロファイルの会話は、持ち主のホームで分岐する。既定のホームでは見つからず失敗する（Issue #2427）
  let owner: { id: string; home: string } | undefined;
  try {
    owner = await ownerOf(session);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    log.error(`分岐に失敗しました: ${reason}`);
    void vscode.window.showErrorMessage(`分岐に失敗しました: ${reason}`);
    return false;
  }
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'この指示から分岐しています…' },
    () => appServer.forkThread(session.id, turnId, owner?.home),
  );

  if (!result.ok) {
    log.error(`分岐に失敗しました: ${result.error}`);
    void vscode.window.showErrorMessage(`分岐に失敗しました: ${result.error}`);
    // 呼び出し元（会話閲覧画面）が押したボタンを戻せるよう、失敗を返す（Issue #1156）
    return false;
  }

  log.info(`分岐しました: ${session.id} → ${result.threadId}`);
  await chat.openThread(
    result.threadId,
    `${codex.tabTitle(session)} (分岐)`,
    session.cwd,
    owner?.id ?? null,
  );
  tree.refresh();
  return true;
}

/**
 * セッション全体を分岐する。`codex.forkSession` / `claude.forkSession` の共通処理
 * （`openSession` と同じ、プロバイダで分岐して各画面へ委譲する形。issue #218）。
 *
 * Codexはapp-server経由で新しいスレッドを作れる（ターンを指定しない分岐は、会話の
 * 末尾から分岐するのと同じ）。Claude Codeは`-r <id> --fork-session`で分岐するが、
 * 新しいidをCLIが振るため拡張機能側からは指定できず、分岐先の紐付けは確定しないまま開く
 * （`ClaudeChatViewManager.openFork`のJSDoc、design.md §14.40参照）。
 */
async function forkSession(
  providers: ProviderRegistry,
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  log: Logger,
  session: SessionSummary,
): Promise<void> {
  const provider = providers.get(session.provider);
  if (provider === undefined || !provider.capabilities.fork) {
    void vscode.window.showInformationMessage('このセッションは分岐に対応していません');
    return;
  }
  log.info(`セッションを分岐します: ${session.id}`);
  if (session.provider === 'claude') {
    await claudeChat.openFork(session.id, `${provider.tabTitle(session)} (fork)`, session.cwd);
    return;
  }
  // ターンを指定しない分岐は、会話の末尾から分岐するのと同じ
  await chat.openThread(session.id, `${provider.tabTitle(session)} (fork)`, session.cwd);
}

const ACTION_LABELS: Record<SessionAction, string> = {
  archive: 'アーカイブ',
  unarchive: 'アーカイブ解除',
  delete: '削除',
};

async function runAction(
  actions: SessionActions,
  tree: SessionTreeProvider,
  log: Logger,
  /** 会話を消したときに、その会話の分も消す保存先。 */
  sessionStores: readonly Pick<SessionModelSettingsStore, 'delete'>[],
  action: SessionAction,
  session: SessionSummary,
): Promise<void> {
  const label = ACTION_LABELS[action];
  const name = session.threadName ?? session.id;

  // 取り消せるarchiveと違い、deleteは元に戻せないため必ず確認する
  if (action === 'delete') {
    const choice = await vscode.window.showWarningMessage(
      `セッション「${name}」を完全に削除します。元に戻せません。`,
      { modal: true },
      '削除する',
    );
    if (choice !== '削除する') {
      return;
    }
  }

  const result = await actions.run(action, session.id);
  if (result.code === 0) {
    if (action === 'delete') {
      for (const store of sessionStores) {
        await store.delete('codex', session.id);
      }
    }
    log.info(`${label}しました: ${name}`);
  } else {
    log.error(`${label}に失敗しました (exit ${result.code}): ${result.stderr.trim()}`);
    void vscode.window.showErrorMessage(`${label}に失敗しました: ${result.stderr.trim()}`);
  }
  tree.refresh();
}

/**
 * Claude Codeのtranscriptの追記を受けて一覧を取り直す間隔（Issue #1402）。短いと
 * 間引きの効果が薄く、長いと新しいセッションが一覧に出るのが遅れる。
 */
const CLAUDE_TRANSCRIPT_REFRESH_DELAY_MS = 2_000;

function debounce(fn: () => void, delayMs: number): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return () => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(fn, delayMs);
  };
}

export async function deactivate(): Promise<void> {
  // subscriptions で破棄されるため個別の後始末は不要。ただし作業履歴（Issue #2175）は、
  // チャットの管理が破棄されてセッションが一覧から消える（`closed`として記録される）より前に
  // 止めて`shutdown`を書く。VS Codeは`deactivate`をsubscriptionsの破棄より先に呼ぶ
  stopWorkHistoryOnDeactivate?.();
  stopWorkHistoryOnDeactivate = undefined;
  // 片方が失敗しても、もう片方の書き込みを待ってから終える（Issue #2892）
  const chatRecorded = flushChatRetrospective();
  try {
    await flushHtmlReports();
  } finally {
    await chatRecorded;
  }
}

/** `deactivate`で作業履歴の記録係を止める口（Issue #2175）。`activate`が設定する。 */
let stopWorkHistoryOnDeactivate: (() => void) | undefined;

/**
 * CLIの実行ファイルを解決するクロージャを作る（issue #305）。
 *
 * 明示指定（`codex.executablePath` / `claude.executablePath`）が壊れていても、
 * 黙って別のバイナリ（PATH上の裸のコマンド名）へすり替えない。解決結果は
 * `resolveSpawnPath`が決め、失敗時は「実際に試したパスや名前」をそのまま返すため、
 * 明示指定の失敗はspawn自体の失敗（ENOENT等）として利用者に伝わる。指定が無い場合は
 * 従来通りその名前をspawnのPATH解決に委ねる。
 *
 * 通知（`showErrorMessage`）は`ResolutionNotificationTracker`により同じ失敗の間は
 * 一度だけに絞る。ログ（`log.error`）は毎回出す（診断用途で、通知ほど煩わしくないため）。
 */
function createExecutablePathResolver(provider: AgentProvider, log: Logger): () => string {
  const tracker = new ResolutionNotificationTracker();

  return (): string => {
    const located = provider.locate();
    const spawnPath = resolveSpawnPath(located);
    if (located.ok) {
      tracker.shouldNotify(located);
      return spawnPath;
    }

    const message = formatResolutionFailureMessage(provider, located);
    log.error(message);

    if (tracker.shouldNotify(located)) {
      void vscode.window
        .showErrorMessage(message, 'インストール手順', '設定を開く')
        .then((choice) => {
          if (choice === 'インストール手順') {
            void vscode.env.openExternal(vscode.Uri.parse(provider.installUrl));
          } else if (choice === '設定を開く') {
            void vscode.commands.executeCommand(
              'workbench.action.openSettings',
              provider.executableSettingKey,
            );
          }
        });
    }
    return spawnPath;
  };
}

/**
 * 承認待ちが複数あるときに、どれへ戻るか選ばせる（issue #755）。
 *
 * 0件で押されることもある（表示から時間が経って全て解決済みになった場合）。
 * 空のQuickPickを開くと「選ぶものが無い」のか「壊れている」のか分からないため、
 * その旨を出して何も開かない。
 */
async function pickApprovalPending(
  pending: readonly ApprovalPendingSession[],
): Promise<ApprovalPendingSession | undefined> {
  if (pending.length === 0) {
    void vscode.window.showInformationMessage('承認待ちの会話はありません。');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    pending.map((session) => ({
      label: session.title,
      description: session.provider === 'claude' ? 'Claude Code' : 'Codex',
      session,
    })),
    { placeHolder: '承認待ちの会話を選ぶ' },
  );
  return picked?.session;
}

/**
 * セッションツリーの要素を引数に取るコマンドを包む共通ガード（issue #236）。
 *
 * `view/item/context`（インラインアイコン・右クリックメニュー）から呼ばれるコマンドは、
 * VS Codeがツリーの要素を復元できないと引数が `undefined` のまま届く。素通しすると
 * `Cannot read properties of undefined` で落ちるため、ここで受け止めてログだけ残す。
 * 復元が壊れる原因自体は `SessionTreeProvider.getTreeItem` の `id` で塞いであり、
 * これはメニュー定義を増やしたときの再発に備えた防御。
 */
function withSession(
  log: Logger,
  command: string,
  run: (session: SessionSummary) => void,
): (session?: SessionSummary) => void {
  return (session) => {
    if (session === undefined) {
      log.warn(`${command}: 対象のセッションを受け取れませんでした`);
      return;
    }
    run(session);
  };
}

/**
 * 履歴からセッションを開く。既に開いているタブがあれば新規に開かず、そのタブへ移る
 * （ファイルタブと同じ挙動）。
 *
 * 履歴から開く。プロバイダに応じたチャット画面へ渡す。
 */
function openSession(
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  log: Logger,
  session: SessionSummary,
): void {
  if (session.provider === 'claude') {
    void claudeChat.openThread(session.id, session.threadName ?? 'Claude Code', session.cwd);
    return;
  }
  if (session.provider === 'codex') {
    void chat.openThread(session.id, session.threadName ?? 'Codex', session.cwd);
    return;
  }
  log.error(`未知のCLIのセッションです: ${session.provider}`);
}

async function listSessions(
  providers: ProviderRegistry,
  tree: SessionTreeProvider,
  log: Logger,
): Promise<SessionSummary[]> {
  const config = readConfig();
  return providers.listSessions(
    {
      scope: tree.scope,
      workspaceFolders: workspaceFolderPaths(),
      maxEntries: config.historyMaxEntries,
    },
    log,
  );
}

interface SessionPick extends vscode.QuickPickItem {
  session: SessionSummary;
}

async function pickAndResume(
  providers: ProviderRegistry,
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  tree: SessionTreeProvider,
  log: Logger,
): Promise<void> {
  const sessions = await listSessions(providers, tree, log);
  if (sessions.length === 0) {
    void vscode.window.showInformationMessage('再開できるセッションがありません');
    return;
  }

  const now = Date.now();
  const items: SessionPick[] = sessions.map((s) => ({
    label: s.threadName ?? '(名称未設定)',
    description: `${providers.get(s.provider)?.label ?? s.provider}  ${formatRelativeTime(s.updatedAt, now)}`,
    ...(s.cwd === undefined ? {} : { detail: s.cwd }),
    session: s,
  }));
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: '再開するセッションを選択',
  });

  if (picked !== undefined) {
    openSession(chat, claudeChat, log, picked.session);
  }
}

async function resumeLast(
  providers: ProviderRegistry,
  chat: ChatViewManager,
  claudeChat: ClaudeChatViewManager,
  tree: SessionTreeProvider,
  log: Logger,
): Promise<void> {
  const sessions = await listSessions(providers, tree, log);
  const latest = sessions[0];
  if (latest === undefined) {
    void vscode.window.showInformationMessage('再開できるセッションがありません');
    return;
  }
  openSession(chat, claudeChat, log, latest);
}

async function persistCache(
  context: vscode.ExtensionContext,
  cache: InMemoryMetaCache,
): Promise<void> {
  await context.globalState.update(META_CACHE_KEY, cache.toRecord());
}

/**
 * 操作の結果のうち、応答へ載せる分だけを取り出す（Issue #1259、#1260）。
 *
 * 載せるものが無ければ`undefined`を返し、`payload`そのものを書かない。空の入れ物を
 * 書いても読む側の分岐が増えるだけで、意味が変わらない。
 */
/**
 * 共有ファイルのセッション1件を、MCPの`list_sessions`が返す形へ直す（Issue #1274）。
 *
 * 会話本文は元々含まれない（`SharedSession`のJSDoc）。`cwd`が無いセッション
 * （ワークスペースを開いていない等）は空文字にして、項目そのものは落とさない。
 */
function toSessionSummary(
  ownerWindowId: string,
  session: SharedSession,
  selfWindowId: string,
): McpSessionSummary {
  return {
    ref: formatSessionTarget({
      windowId: ownerWindowId,
      provider: session.provider,
      threadId: session.threadId,
    }),
    provider: session.provider,
    title: session.title,
    cwd: session.cwd ?? '',
    activity: session.activity,
    sameWindow: ownerWindowId === selfWindowId,
  };
}
