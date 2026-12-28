import { SendOnceRegistry } from './sendOnce';
import {
  appendRequestInstructions,
  describeRequestInstructions,
  isRequestInstructionKey,
  restoreRequestInstructions,
  setRequestInstruction,
  type RequestInstructionOverrides,
  type RequestInstructionView,
} from './requestInstructions';
import { readRequestInstructionConfigs } from './requestInstructionConfigs';
import { trackWebviewInputFocus } from './chatInputFocus';
import type { SessionEndpoint } from './sessionOpening';
import { turnUsageRefFor } from '../provider/turnUsage';
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { UnreadNotifications } from './unreadNotifications';
import type { ApprovalDecision } from '../appserver/approvals';
import {
  CLI_INSERTED_KINDS,
  type ChatItem,
  type ChatState,
  type PendingApproval,
  type QueuedMessage,
} from '../appserver/chatState';
import type { PendingPrompt, PromptSubmission } from '../appserver/prompts';
import type { AskUserQuestionSelections } from '../claude/askUserQuestion';
import { toTrackedChatState, type ChatConversationTracker } from '../chat/chatConversationTracker';
import { toToolTiming, type ToolTiming } from '../chat/toolIntervals';
import { isRunningStatus, ToolTimeline } from '../chat/toolTimeline';
import { RunSpanRecorder } from '../telemetry/runSpans';
import { emitRunSpan, runSpanGeneration } from '../telemetry/runSpanSink';
import type { CheckpointView } from '../chat/checkpointView';
import { WorkspaceCheckpoints } from '../chat/workspaceCheckpoints';
import type { RestoreBranching, RestoreSource } from '../restore/restorer';
import {
  readAnswererJudgeConfig,
  readChatEndSummaryConfig,
  readNotificationsConfig,
  readReflexEnabled,
  readSkillSelectConfig,
  readAutoHandoffCostPreset,
  readTaskProfileEnabled,
  setSkillConfirmBeforeSend,
  setTaskProfileEnabled,
  readSessionAutoNameEnabled,
  readSessionPurposeConfig,
} from '../config';
import {
  captureHtmlReportTurn,
  reportAnswer,
  reportWaitsForReply,
  htmlReportEnabled,
  reportChat,
} from '../htmlReport';
import type { ConversationInference, HeadlessProvider } from '../loop/headlessCli';
import { localTransferMessage, type LocalBlockedTransfer } from '../localInference/transferGuard';
import { reflexJudgeDeps } from '../reflex/reflexJudge';
import type { Logger } from '../log';
import type { SessionModelSettings } from '../sessionModelSettings';
import type { LocalModelRef } from '../localInference/localSessions';
import type { LocalInferenceSessionStore } from '../localInference/sessionStore';
import type { LoopController } from '../loop/loopController';
import type {
  ApprovalOutcome,
  LockedTabAction,
  TaskHandoffDelegate,
  TaskSessionInput,
} from '../orchestrator/taskSession';
import { PinnedSessionStore, pinKeyFor } from '../util/pinnedSessions';
import type { AgentReportedRecorder } from '../verification/agentReported';
import {
  loadCompletionEvidence,
  type CompletionEvidenceView,
} from '../verification/completionEvidence';
import type { VerificationStore } from '../verification/store';
import { nextActivePanelSequence, type ActiveComposerTarget } from './activePanelSequence';
import { planBackgroundOpen, trackChatPanel } from './backgroundPanelTabs';
import {
  decideStopTurnAfterHandoff,
  needsAttentionAfterHandoff,
  resolveGitBranch,
  triggerLabel,
  type HandoffTrigger,
  type OldTabKeptReason,
} from './handoff';
import { screenRequestCandidates } from './handoffLineage';
import type { TakeoverOwners } from '../takeover/owners';
import type { TakeoverSource, TakeoverSuccessor } from '../takeover/transfer';
import { PendingHandoffChoice } from './handoffPending';
import { SkillSelectGate } from './skillSelectGate';
import type { AutoModelStore } from '../autoModelStore';
import { AutoModelRunner, type AutoModelHost, type AutoModelPreparation } from './autoModelRunner';
import {
  describeLowResource,
  type AuxiliaryStatus,
  type LowResourceSessionStore,
  type OptionalAuxiliary,
} from './lowResource';
import { isCliCommand, profileFromCommand } from './taskProfile';
import { TaskProfileRunner, type TaskProfileHost } from './taskProfileRunner';
import { parseTokenPrices } from './tokenHistory';
import { localDay } from './workUnits';
import { buildEndSummaryMaterial, EndSummaryRunner, type EndSummaryDisplay } from './endSummary';
import { playNotificationSound } from './notificationSound';
import { judgeOrdinaryChatCloseHint, ordinaryChatCloseHintMaterial } from './ordinaryChatCloseHint';
import type { SessionAutoNameTarget } from './sessionAutoName';
import { SessionPurposeRunner } from './sessionPurpose';
import {
  ALREADY_ANSWERED_MESSAGE,
  validateAskUserQuestionAnswers,
  promptDetail,
  promptAnswerBlockedReason,
} from './pendingItem';
import type { Attachment, AttachmentBox, AttachmentInput } from '../provider/attachments';
import type { SlashCommand } from '../provider/slashCommands';
import type { CapabilitiesView } from '../provider/capabilities';
import {
  childHistoryFailure,
  childHistoryPage,
  type ChildHistoryResult,
  type ChildItemsRead,
  type ChildParentView,
  capText,
  diffBodyOf,
  diffTitleOf,
  isToolTurnKind,
  isTurnItem,
  MAX_TITLE_CHARS,
  MAX_TOOL_CHARS,
  turnPrefixOf,
} from '../provider/childHistory';
import {
  sanitizeCapabilitiesView,
  sanitizeCapabilityReason,
} from '../provider/capabilitiesSanitize';
import type {
  SessionApprovalDetail,
  SessionChildRef,
  SessionHandoffDetail,
  SessionQueuedMessage,
  SessionRecentTurn,
  CliSessionSettingChange,
  SessionSettingChange,
  AutoModelRequest,
  SessionSettingsDetail,
  SessionSideQuestion,
  SharedApprovalDecision,
  SharedHandoffDecision,
} from './sessionHub';
import {
  inlineText,
  MAX_QUEUED_TEXT_CHARS,
  MAX_SHARED_BRANCH_CHARS,
  MAX_TURN_CHILDREN,
  parseTurnId,
} from './sessionHub';
import { isLineageFocus, LineageBanners, type LineageOriginReader } from './lineageBanner';
import type { McChildStatus } from '../webview/missionControl/protocol';
import { isClaudeAgentItem } from '../claude/transcript';
import {
  absorbRequested,
  applyDecision,
  configureCompaction,
  initialPanelCompaction,
  markFailed,
  observeTurn,
  withThreshold,
  type PanelCompaction,
} from './compactThreshold';
import type { SessionRoot } from '../session/rootGrants';
import {
  decoratePanelTitle,
  deriveSessionActivityState,
  sanitizeForNotification,
  type SessionActivityState,
} from './sessionActivity';

/**
 * `ChatSession`（chatView.ts）と`ClaudeStreamSession`（claudeChatView.ts）が
 * 共に持つ、この基底クラスが実際に使う最小の口（issue #410）。
 *
 * 両クラスは構造的にこれを満たすため、`ChatPanel.session` / `ClaudePanel.session`は
 * 追加のラップ無しでそのまま代入できる。
 */
export interface ChatSessionLike {
  readonly processIdentity?: object | undefined;
  /** 今は送らせない理由を返す（担当CLIの交代。Issue #2428）。 */
  sendGuard: (() => string | undefined) | undefined;
  readonly processEnded?: boolean;
  readonly threadId: string | undefined;
  getState(): ChatState;
  dispose(): void;
  decide(requestId: number | string, decision: ApprovalDecision): void;
  setAutoHandoff(on: boolean): void;
  setAutoHandoffAutoApprove(on: boolean): void;
  /** 工程セッションでpluginのStop hook（skill-retro）を止める。Claudeだけが持つ。 */
  setSuppressSkillRetro?(on: boolean): void;
  /** AskUserQuestionへの回答（Issue #2135で統括ページからも使う）。Claudeだけが持つ。 */
  answerAskUserQuestion?(requestId: number | string, selections: AskUserQuestionSelections): void;
  /** `requestUserInput`/elicitationへの回答（Issue #2135で統括ページからも使う）。Codexだけが持つ。 */
  answerPrompt?(requestId: number | string, submission: PromptSubmission): void;
}

interface ChatPosition {
  top: number;
  atBottom: boolean;
  anchor?: string;
  offset?: number;
}

type ChatFormValues = Array<string | boolean>;

type SecondOpinionViewMessage =
  | { type: 'secondOpinionRunning'; running: boolean }
  | { type: 'secondOpinionAdvisor'; itemId: string | undefined; canUpdateMaterial: boolean }
  | { type: 'secondOpinionHandoff'; hasDraft: boolean };

/** 待ち行列へ積んだ発言の控えの上限。同時に待つ件数より十分に大きくし、古い順に捨てる。 */
const MAX_QUEUED_REQUESTS = 200;

interface QueuedRequest {
  /** 待ち行列の項目のid。 */
  id: string;
  original: string;
  overrides: RequestInstructionOverrides;
}

interface ComposedRequest {
  sent: string;
  /** 送れずに本文を入力欄へ戻すとき、使った指定も戻す。 */
  restore: () => void;
  /** 待ち行列へ積んだとき、取り出して戻すための元の本文を控える。 */
  noteQueued: (prompt: string, original: string) => void;
}

/**
 * `ChatViewManager`（chatView.ts）と`ClaudeChatViewManager`（claudeChatView.ts）が
 * 共に持つパネルエントリの最小集合（issue #410）。両ファイルの`ChatPanel`/`ClaudePanel`は
 * これを含む形で拡張して定義する。
 *
 * 各フィールドの詳しい説明は、issue #420で`ChatPanel`/`ClaudePanel`側の重複宣言を
 * 消したときにここへ移設したもの（元は両サブクラスがほぼ同文のJSDocを重複して持っていた）。
 */
export interface BaseChatPanel {
  notifyUnread?: ReturnType<UnreadNotifications['bind']> | undefined;
  /**
   * 今そのタブが開いているか。`undefined` はタブが閉じられている状態を表す。
   *
   * タスク管理下のセッション（`taskManaged: true`）は、タブを閉じてもこのエントリ自体は
   * `panels` に残り続ける（design.md §16.10「セッションの寿命をパネルから切り離す」）。
   * `reveal()` / `open()` はこの値が `undefined` ならパネルを作り直す。
   */
  panel: vscode.WebviewPanel | undefined;
  /**
   * 最後に見えていた列。`panel.viewColumn` はタブが非表示（背面）のとき`undefined`に
   * なるため、自動引き継ぎ（背面タブでも発火する）が新パネルの列を決めるときの
   * フォールバックに使う。`attachPanel`の`onDidChangeViewState`で更新する。
   */
  lastKnownViewColumn: vscode.ViewColumn | undefined;
  /** セッションを開始した作業ディレクトリ。カンバンのワークスペース絞り込みに使う。 */
  cwd: string | undefined;
  session: ChatSessionLike;
  /** 送信前の添付。Mission Controlから画像を添えて送るときも、ここへ入れてから送る（Issue #2158）。 */
  attachments: AttachmentBox;
  /** この画面で走らせているループ。走っていなければ待機状態のまま。 */
  loop: LoopController;
  /**
   * 破棄済みか。
   *
   * 保留中の承認を解放すると、その結果の通知が破棄後に届くことがある。破棄済みの
   * セッションへ送るとVSCodeが例外を投げるため、ここで止める。`panel === undefined`
   * とは別の概念（タスク管理下のセッションはタブが閉じても破棄されない）。
   */
  disposed: boolean;
  /** 担当CLIの交代の後任で、受領を確かめるまで編集できない状態にしている（Issue #2428）。 */
  takeoverReceiving?: boolean | undefined;
  /** 交代の本文を送っている間だけ真。受領待ちの会話への送信の拒否を外す。 */
  takeoverDelivering?: boolean | undefined;
  /** 会話ごとの自動圧縮のしきい値と抑止状態（Issue #2417）。最初の判定で作る。 */
  compaction?: PanelCompaction | undefined;
  /** 会話に追加したリポジトリのルート（Issue #2420）。メモリだけに持ち、再起動で消える。 */
  roots?: readonly SessionRoot[] | undefined;
  /** パネルの見出し。タブが閉じている間もタイトルを見失わないよう、パネルとは別に保持する。 */
  title: string;
  /**
   * オーケストレータが指定したタブ名（Issue #599）。`openTaskSession`が
   * `buildSessionPanelTitle`で組み立てた値をそのまま持ち、**CLI側の要約名より優先する**
   * （`deriveTitle`の第2引数）。人が手で開いた画面では`undefined`。
   *
   * **`ChatState`ではなくここに持つ。**`ChatState`はapp-serverからの通知でまるごと
   * 組み替わる状態で、そこへ置くと「`thread/name/updated`はこの値を触らない」という
   * 禁止を規約で守ることになる。`ChatPanel`にはapp-serverから触れる経路が無いため、
   * 同じことを構造で守れる。
   *
   * **揮発してよい。**リロード後、タスク管理下のスレッドは`restorePanel`が拾わず
   * （`isTaskManagedThread`）、`runner.ts`が`openTaskSession`で開き直すため
   * （design.md §16.10の7）、この値も同じ経路で再び渡る。
   */
  pinnedName: string | undefined;
  /**
   * タスク（オーケストレータ）管理下のセッションか。
   *
   * `true` の場合だけタブを閉じてもセッションを維持する（design.md §16.10の4）。
   * 人が手で開いた画面（`false`）は従来通りタブを閉じたらセッションも終わる。
   */
  taskManaged: boolean;
  /**
   * VS Codeが復元したオーケストレータモードのタブを、CLIを起動せず会話の表示だけで預かっているか
   * （Issue #1775）。`openTaskSession`が同じ会話か後継の会話を開くと、このタブのパネルを引き取る。
   */
  displayOnly?: boolean;
  /** ローカルの推論先を照合できず、履歴だけを出している理由（Issue #2422）。送信を断る。 */
  localHold?: string | undefined;
  /** `attachPanel`がパネルへ張ったイベントの購読。パネルを別のentryへ付け替えるときに解く。 */
  panelSubscriptions?: vscode.Disposable[];
  /**
   * 入力欄を閉じたタブか（Issue #1465 分割案6b、`TaskSessionInput.inputLock`）。
   * `true`ならwebviewからの操作は`LOCKED_TAB_MESSAGE_TYPES`だけを通し、外からの送信・
   * 中断（`controlSession`等）も断る。
   */
  inputLock: boolean;
  /**
   * webviewが`ready`を送ってから、HTMLを入れ直すまでの間か（Issue #2180）。`false`の間に
   * 入力欄へ入れたい文は`pendingComposerText`に溜め、`ready`で送る（読み込み前に送ると消える）。
   */
  webviewReady?: boolean;
  /** 最後に同期した会話項目。画面を破棄したら差分の基準を解放する。 */
  sentItems?: readonly ChatItem[] | undefined;
  /** 未送信の入力はホストのメモリにだけ保持する。 */
  composerDraft?: string;
  chatPosition?: ChatPosition;
  chatFormDrafts?: Map<string, ChatFormValues>;
  loopDraftView?: Record<string, unknown>;
  loopDraftReply?: Record<string, unknown> | undefined;
  secondOpinionView?: Partial<Record<SecondOpinionViewMessage['type'], SecondOpinionViewMessage>>;
  /** webviewの表示と`ready`を待って入力欄へ入れる文（Issue #2180）。 */
  pendingComposerText?: string | undefined;
  /**
   * 自動引き継ぎを発火させないタブか（Issue #1465 分割案8b、`TaskSessionInput.disableAutoHandoff`）。
   * ロードマップ実行のOrchestratorは世代をKanbanから開き直すため、別タブへの引き継ぎを始めない。
   */
  autoHandoffDisabled: boolean;
  /**
   * 自動引き継ぎで新しいセッションを開く処理の委譲先（Issue #1505、
   * `TaskSessionInput.handoffDelegate`）。未設定なら従来どおりホストが通常のタブを開く。
   */
  handoffDelegate: TaskHandoffDelegate | undefined;
  /** 引き継ぎを始める前の委譲先の確認（Issue #1580、`TaskSessionInput.handoffPrecheck`）。 */
  handoffPrecheck: TaskSessionInput['handoffPrecheck'];
  /**
   * Reflexモードの親スイッチのタブ単位の上書き（Issue #1505、`TaskSessionInput.reflex`）。
   * 未設定ならグローバル設定（`readReflexEnabled`）に従う。
   */
  reflexOverride: boolean | undefined;
  /**
   * この会話の省リソース設定（Issue #2337）。未設定なら保存済みの印に従う。会話のIDが決まる前や
   * `/clear`でIDが替わった後も効くよう、画面側にも持つ。
   */
  isLowResource?: boolean;
  /**
   * skillの一覧をモデルへ渡さずに始めた会話か（Codexだけ）。skill選択を止めるとskillを使えなく
   * なるため、省リソースでも続ける（Issue #2337）。
   */
  isSkillListHidden?: boolean;
  /** 省リソースの値を保存した会話のキー。同じ会話へは、利用者が切り替えたときだけ書く。 */
  lowResourceSavedKey?: string | undefined;
  /** `TaskSession.onLockedAction` のリスナー。 */
  lockedActionListeners: Array<(action: LockedTabAction) => void>;
  /** skill選択（issue #1451）で人の発言を順に送る関門。初めて使うときに作る。 */
  skillSelectGate?: SkillSelectGate;
  /** skill選択の判定だけを止める口。送信の取り消し（`skillSelectGate`）とは分ける（Issue #2337）。 */
  skillJudging?: AbortController;
  /** モデルの自動選択（Issue #2426）。初めて使うときに作る。 */
  autoModel?: AutoModelRunner;
  /** 自動で選んだモデルで使えず外したeffort。使えるモデルへ戻ったら入れ直す（Issue #2426）。 */
  autoModelHeldEffort?: string | undefined;
  /** 作業の変わり目でのmodelとeffortの切り替え（Issue #2844）。初めて使うときに作る。 */
  taskProfile?: TaskProfileRunner;
  /** 手でmodelかeffortを変えてから、まだ1回も手動で送っていないか（Issue #2844）。 */
  isProfilePickedByHand?: boolean;
  /**
   * `/model`・`/effort`でCLIへ直接指定され、設定値に載っていない値（Issue #2844）。指定したときの
   * 設定値（`settings`）が後から変わったら、もう効いていないので使わない。
   */
  profileByCommand?:
    { settings: SessionModelSettings; value: Partial<SessionModelSettings> } | undefined;
  /** 次の送信だけの任意指示の指定（Issue #2340）。保存しない。 */
  requestInstructions?: RequestInstructionOverrides;
  /** 待ち行列へ積んだ発言の、任意指示を連結する前の形（Issue #2340）。 */
  queuedRequests?: readonly QueuedRequest[];
  composerSend?: {
    phase: 'checkingSkill' | 'choosingModel' | 'sending' | 'sent' | 'cancelled' | 'failed';
    attachmentCount: number;
  };
  /** 手動の指示を送り始めた回数。引き継ぎの準備中に送られたかを見分ける（Issue #2858）。 */
  userSendCount?: number;
  /** 要約エージェント（issue #1473）の実行役。初めて要約するときに作る。 */
  endSummary?: EndSummaryRunner;
  /** タブ名の自動付け直し（Issue #1426）の対象と進行中の要約。初めて付け直すときに作る。 */
  autoNameTarget?: SessionAutoNameTarget;
  /** セッションの目的の1文要約の実行役。最初の対象ターンで作る。 */
  sessionPurpose?: SessionPurposeRunner;
  /** セッションの目的の1文要約（Issue #2172）。まだ無ければ`undefined`。 */
  purpose?: string | undefined;
  /** 目的を要約したときの作業ディレクトリのブランチ名。似た要約を見分けるのに使う。 */
  purposeBranch?: string | undefined;
  /** `TaskSession.onApprovalResolved` のリスナー。 */
  approvalResolvedListeners: Array<(outcome: ApprovalOutcome) => void>;
  /**
   * 通知を出した承認要求の`requestId`（issue #286）。`String(requestId)`で持つ
   * （requestIdは`number | string`のどちらも来るため、Setのキーとして安定させる）。
   *
   * 一度でも通知の要否を判定した`requestId`はここへ積み、二度と判定し直さない
   * （タブの表示・非表示が何度切り替わっても、同じ承認要求で通知を重複させない）。
   * 「見えているか」は通知するかどうかを決めた**その瞬間**の`entry.panel?.visible`
   * だけを見る。後から可視性が変わっても、既に判定済みの要求を再評価しない
   * （`notifyNewApprovals`参照）。
   */
  notifiedApprovalRequestIds: Set<string>;
  /**
   * 引き継ぎ元として残されたときの理由（Issue #1165）。残っていなければ`undefined`。
   *
   * 引き継ぎ後に旧タブを閉じられなかったことは、これまでOutputへ1行出るだけで、
   * タブが増えていく側の人には見えなかった。Attention Indexへ投影するための印として
   * ここに持つ（`needsAttentionAfterHandoff`が対象を絞る）。
   *
   * 人が自分でタブを閉じればエントリごと消えるため、解除の操作は要らない。
   */
  handoffKept?: OldTabKeptReason | undefined;
  /**
   * `handoffKept`を立てた時点でのユーザー発言の数（Issue #1165）。
   *
   * 人がこのタブへ何か送ったら「気づいて使い始めた」ので、印を下げる判定に使う。
   * 印が立っていない間は`undefined`。
   */
  handoffKeptUserMessages?: number | undefined;
  /**
   * 前回`fireStateChanged`で見た活動状態（Issue #2171）。ターンの終わり（idle以外→idle）を
   * 見分けて未読の印を立てるのに使う。まだ見ていなければ`undefined`。
   */
  lastSeenActivity?: SessionActivityState | undefined;
  /**
   * 返事待ちの未読（Issue #2171）。ターンが終わったときにタブが見えていなければ立て、
   * タブを表示したとき・Mission Controlの詳細ペインで表示したとき（`markRead`）に下げる。
   */
  replyUnread?: boolean | undefined;
  /** ツール呼び出しの開始・終了と承認・回答待ちの記録（#2412）。状態の変化を初めて見たときに作る。 */
  toolTimeline?: ToolTimeline | undefined;
  /** 処理記録の出力へ渡すターンの区間（Issue #2433）。表示専用の会話では作らない */
  runSpans?: RunSpanRecorder | undefined;
  /**
   * ファイル編集の前後に作る復元点（#2419）。表示の間引き（50ms）より前に観測しないと
   * 短い編集の操作前を取り逃がすため、`postState`の入口で更新する。
   */
  checkpoints?: WorkspaceCheckpoints | undefined;
  /**
   * 自動引き継ぎで初回プロンプトを送り終えた引き継ぎ元の印（Issue #1790）。印が無ければ`undefined`。
   *
   * 引き継いだ後も、引き継ぎ元はバックグラウンド処理の完了通知などで自分からターンを始める
   * ことがあり、引き継ぎ先と同じ作業を並行して進めてしまう。印がある間は、そうしたターンを
   * 始まった時点で止める。利用者が旧タブから送ったら（`resumedByUser`）明示的な継続とみなし、
   * 以降は止めない。引き継ぎが失敗扱いになったときは印を外し、旧セッションを代わりに使わせる。
   */
  handedOff?: { resumedByUser: boolean; interrupting: boolean } | undefined;
  /**
   * 保留中の引き継ぎ確認（Issue #1280）。確認待ちでなければ`undefined`。
   *
   * 引き継ぎ先のmodel / effortの確認は人が答えるまで進まない。`ChatState`には現れない
   * 状態なので、セッションの活動状態（`handoffPending`）の判定材料としてここに持つ。
   */
  pendingHandoff?: PendingHandoffChoice | undefined;
  /** 応答中に一度でもOFFになった場合は、ONに戻しても保存しない。 */
  htmlReportTurn?: ReturnType<typeof captureHtmlReportTurn> | undefined;
  /** 自動返信の途中は最初の依頼のIDだけを保持し、最後の応答と組にする。 */
  pendingHtmlReport?:
    { seq: number; requestId: string; turn: ReturnType<typeof captureHtmlReportTurn> } | undefined;
  handoffHtmlReport?: string | undefined;
  closeHintTurnSeq?: number | undefined;
  refreshCloseHint?: (() => void) | undefined;
  ordinaryCloseHint?:
    | {
        seq: number;
        material: string;
        abort: AbortController;
        refresh: () => void;
        isOrdinaryChat: () => boolean;
        threshold: number;
        ready: boolean;
      }
    | undefined;
  /** 状態送信の間引き（issue #246）。予約中のタイマー。 */
  postTimer?: ReturnType<typeof setTimeout> | undefined;
}

/**
 * 直近のやり取りとして返す上限（Issue #1260）。
 *
 * 要求側が件数を指定するが、共有ディレクトリへ書くのは別プロセスなので、受信側で丸める。
 * 大きな値をそのまま通すと、会話全体を1回の応答へ載せることになる。
 *
 * Issue #2157で、Mission Controlが範囲指定（`before`）で会話の先頭まで遡れるようにした。
 * 1回の上限は残し、遡るときは要求側が何回かに分けて取る。
 */
const MAX_RECENT_TURNS = 50;

/**
 * 1件の本文の上限（Issue #2157で600字から引き上げた）。Mission Controlの詳細ペインで
 * 会話を読むため、発言はほぼ全文を載せる。それでも上限を外さないのは、応答ファイルが
 * 共有ディレクトリを経由するため。
 */
const MAX_RECENT_TURN_CHARS = 8_000;

/**
 * 1回の応答に載せる本文の合計の上限（Issue #2157）。長い発言が続く範囲では件数を減らして
 * 返す（要求側は返ってきた`turnStart`から続きを取る）。1件目は上限を超えても必ず載せる。
 */
const MAX_RECENT_PAGE_CHARS = 120_000;

/**
 * 脇道の質問の回答を返すときの上限（Issue #1261）。
 *
 * 直近のやり取り（`MAX_RECENT_TURN_CHARS`）より大きくとる。やり取りは流れを掴むための
 * 抜粋だが、回答はそれ自体が読みたいもので、途中で切れると用を成さない。それでも
 * 上限を外さないのは、応答ファイルが共有ディレクトリを経由するため（会話1本ぶんの
 * 長文をそのまま載せない）。
 */
const MAX_SIDE_QUESTION_ANSWER_CHARS = 6_000;

/** 質問文の上限。長文を投げる用途なら本流の会話（`send`）を使う。 */
const MAX_SIDE_QUESTION_CHARS = 2_000;

/**
 * 回答を待つ上限（Issue #1261）。
 *
 * 要求と応答の共通タイムアウト（`sessionHub.ts`の`REPLY_TIMEOUT_MS` = 5秒）とは別物。
 * 脇道の質問はモデルの応答を待つため5秒では終わらず、要求（投げる）と結果の取得を
 * 分けている。これは「投げたきり終わらない質問」を片付けるための上限で、これを過ぎた
 * 質問は`failed`にして画面の待機表示を解く（受入基準「待機表示のまま固まらない」）。
 */
const SIDE_QUESTION_TIMEOUT_MS = 180_000;

/**
 * 終わった質問を保持しておく時間。
 *
 * 統括ページは3秒ごとに結果を取りに来るため、これだけあれば読み切れる。統括ページを
 * 閉じた後に誰も取りに来なかった分も、この時間で消える。
 */
const SIDE_QUESTION_TTL_MS = 300_000;

/** 同時に覚えておく質問の数。超えたら古いものから捨てる。 */
const MAX_SIDE_QUESTIONS = 20;

/** セッション統括ページから1つのセッションへ行える操作（Issue #1258）。 */
export type SessionControlAction =
  | { kind: 'open' }
  | { kind: 'interrupt' }
  | { kind: 'pauseLoop' }
  | { kind: 'resumeLoop' }
  /**
   * 発言を送る。`fromUser`は、利用者が画面から送ったときだけ付ける（Issue #2862）。付いていない
   * 送信は利用者の発言として数えない。付け忘れや古い版のウィンドウからの要求では、確認を省かない
   * 側へ倒れる。
   */
  | {
      kind: 'send';
      text: string;
      interrupt?: boolean | undefined;
      sendId?: string | undefined;
      fromUser?: boolean | undefined;
    }
  /** 承認待ちの中身を取り寄せる（Issue #1259）。カードを展開したときだけ送る。 */
  | { kind: 'approvalDetail' }
  /** 取り寄せた中身に対する承認・拒否（Issue #1259）。 */
  | { kind: 'approvalDecision'; approvalRequestId: string; decision: SharedApprovalDecision }
  /**
   * 会話の直近のやり取りを取り寄せる（Issue #1260）。カードを展開している間だけ送る。
   * `before`を付けると、その件数目より前を取る（Issue #2157。古いやり取りを遡る）。
   */
  | { kind: 'recentTurns'; limit: number; before?: number | undefined }
  | { kind: 'sessionPurpose' }
  /** 脇道の質問を投げる（Issue #1261）。回答を待たず、受け付けたことだけを返す。 */
  | { kind: 'sideQuestion'; text: string }
  /** 投げた脇道の質問の進み具合を取りに行く（Issue #1261）。 */
  | { kind: 'sideQuestionResult'; sideQuestionId: string }
  /** 保留中の引き継ぎ確認の中身を取り寄せる（Issue #1280）。カードを展開したときだけ送る。 */
  | { kind: 'handoffDetail' }
  /**
   * 取り寄せた保留に対する決定（Issue #1280）。
   *
   * `model` / `effort`は`decision === 'repick'`のときだけ意味を持つ。値の妥当性は
   * 保留を持っている側（`PendingHandoffChoice`）が、公開した候補と突き合わせて確かめる。
   */
  | {
      kind: 'handoffDecision';
      handoffRequestId: string;
      decision: SharedHandoffDecision;
      model?: string | undefined;
      effort?: string | undefined;
    }
  /**
   * AskUserQuestionへの回答（Issue #2135）。`answers`は質問文→選んだラベル。
   * 受け取った側が質問と突き合わせて確かめる。
   */
  | { kind: 'answerQuestion'; pendingRequestId: string; answers: Record<string, string[]> }
  /** Codexの`requestUserInput`/elicitationへの回答（Issue #2135）。 */
  | { kind: 'answerPrompt'; pendingRequestId: string; submission: PromptSubmission }
  /**
   * task runの質問への回答（Issue #2135）。会話への操作ではなく、`extension.ts`の
   * `controlSessionAnywhere`が宛先ウィンドウのtask runへ回す。ここへ届いたら断る。
   */
  | { kind: 'answerTaskRunQuestion'; pendingId: string; text: string }
  /**
   * 画像を添えて送る（Issue #2158）。`send`へ添付を足さず別の種別にするのは、古い版の
   * ウィンドウが知らないフィールドを落として画像なしで送らないようにするため。
   */
  | { kind: 'sendWithAttachments'; text: string; attachments: AttachmentInput[] }
  /** `@`の補完に使う、会話の作業ディレクトリのファイル候補（Issue #2158）。 */
  | { kind: 'fileCandidates'; query: string }
  /** `/`の補完に使う、その会話で使えるスラッシュコマンド（Issue #2158）。 */
  | { kind: 'commandCandidates' }
  /** 会話で使えるスキル・MCPサーバー・ツール・プラグインの一覧（Issue #2404）。 */
  | { kind: 'capabilities' }
  /**
   * 親の会話が起動した子（subagent）の会話の全文を、末尾からページ単位で読む（Issue #2438）。
   * 読み取りだけなので、入力欄を閉じた会話でも使える。`cursor`は前のページの`nextCursor`。
   */
  | { kind: 'childHistory'; childId: string; cursor?: string | undefined; limit: number }
  /** 送信キュー（応答中に送って待たせている指示）を取り寄せる（Issue #2158）。 */
  | { kind: 'queuedMessages' }
  /**
   * 送信キューの1件を取り消す（Issue #2158）。位置や本文では、取り寄せてから押すまでに
   * キューが進んだり同じ本文の指示が並んだりして別の指示を消すため、項目のidで照合する。
   * 位置は補助で、idの項目が動いていてもidで見つけ直す。
   */
  | { kind: 'cancelQueued'; index: number; queuedId: string }
  /** 今のmodel・effort・承認レベル・plan/fast modeを取り寄せる（Issue #2159）。 */
  | { kind: 'sessionSettings' }
  /**
   * 設定を1つ変える（Issue #2159）。全承認の同意ダイアログを待つため非同期で、
   * `controlSessionAsync`が扱う。
   */
  | { kind: 'changeSetting'; change: SessionSettingChange }
  // Issue #2160: 選んだセッションへのrename・fork・pin・clear・引き継ぎ・巻き戻し。
  // 確認（clear・巻き戻し）はMission Controlが出してから送る。受信側はダイアログを出さない
  /** 名前を変える。`name`は`parseSessionName`で確かめた値。 */
  | { kind: 'rename'; name: string }
  /** 会話全体を分岐して新しいタブで開く（宛先のウィンドウに開く）。 */
  | { kind: 'fork' }
  /**
   * 履歴のピン留め / 解除。印は全ウィンドウ共通の`globalState`にあり会話に属さないため、
   * `extension.ts`が要求元のウィンドウで済ませる。ここへ届いたら断る。
   */
  | { kind: 'pin' }
  | { kind: 'unpin' }
  /**
   * 返事待ちの未読を既読にする（Issue #2171）。Mission Controlが詳細ペインでその会話を
   * 表示したときに送る。会話を持つウィンドウで下げ、共有ファイル経由で全ウィンドウへ伝わる。
   */
  | { kind: 'markRead' }
  /** 会話を捨てて同じフォルダで新しい会話を始める（`/clear`相当）。 */
  | { kind: 'clear' }
  /** 新しいセッションへの引き継ぎを始める（コマンドの「引き継ぎ」と同じ手動の契機）。 */
  | { kind: 'handoff' }
  /**
   * 巻き戻しで戻るファイルを確かめる（Claudeだけ）。`messageId`は人の発言の固定のid
   * （`SessionRecentTurn.id`）。位置や本文では、選ぶまでに会話が進むと別の発言を指すため。
   */
  | { kind: 'rewindPreview'; messageId: string }
  /** ファイルを指定した発言の直前まで戻す（Claudeだけ。会話の履歴には触れない）。 */
  | { kind: 'rewind'; messageId: string };

/** 操作の結果。`error`は統括ページにそのまま出すため、人に読める文にする。 */
export interface SessionControlResult {
  ok: boolean;
  error?: string | undefined;
  /** `kind === 'approvalDetail'`のときだけ入る、承認待ちの中身（Issue #1259）。 */
  approvals?: SessionApprovalDetail[] | undefined;
  /** `kind === 'recentTurns'`のときだけ入る、直近のやり取り（Issue #1260）。 */
  turns?: SessionRecentTurn[] | undefined;
  /** `turns`を作った時刻（Issue #1260）。 */
  capturedAt?: number | undefined;
  /** `turns`の先頭が会話の何件目か（0始まり）と、会話全体の件数（Issue #2157）。 */
  turnStart?: number | undefined;
  turnTotal?: number | undefined;
  /** `kind === 'sideQuestion'` / `'sideQuestionResult'`のときだけ入る（Issue #1261）。 */
  sideQuestion?: SessionSideQuestion | undefined;
  /** `kind === 'handoffDetail'`のときだけ入る、保留中の引き継ぎ確認（Issue #1280）。 */
  handoff?: SessionHandoffDetail | undefined;
  /** `kind === 'fileCandidates'`のときだけ入る、作業ディレクトリからの相対パス（Issue #2158）。 */
  files?: string[] | undefined;
  /** `kind === 'commandCandidates'`のときだけ入る（Issue #2158）。 */
  commands?: SlashCommand[] | undefined;
  /** `kind === 'capabilities'`のときだけ入る（Issue #2404）。 */
  capabilities?: CapabilitiesView | undefined;
  /** `kind === 'childHistory'`のときだけ入る（Issue #2438）。拒否・失敗も`code`付きでここへ入る。 */
  childHistory?: ChildHistoryResult | undefined;
  /** `kind === 'queuedMessages'`のときだけ入る（Issue #2158）。 */
  queued?: SessionQueuedMessage[] | undefined;
  /** `kind === 'sessionSettings'` / `'changeSetting'`のときだけ入る（Issue #2159）。 */
  settings?: SessionSettingsDetail | undefined;
  /** `kind === 'rewindPreview'`のときだけ入る、戻すと変わるファイル（Issue #2160）。 */
  rewindFiles?: string[] | undefined;
}

/** Mission Controlからの操作のうち、待ちを伴うため`controlSessionAsync`が扱うもの（Issue #2160）。 */
const ASYNC_SESSION_OPS: ReadonlySet<SessionControlAction['kind']> = new Set([
  'rename',
  'fork',
  'clear',
  'handoff',
  'rewindPreview',
  'rewind',
]);

/**
 * 投げた脇道の質問1件の状態（Issue #1261）。
 *
 * `SessionSideQuestion`（統括ページへ運ぶ形）に、掃除のための`finishedAt`を足したもの。
 */
interface SideQuestionRun extends SessionSideQuestion {
  /** どの会話へ投げた質問か。同じ会話への連投を止める判定に使う。 */
  threadId: string | undefined;
  /** 終わった時刻。走っている間は`undefined`で、掃除の対象にしない。 */
  finishedAt: number | undefined;
  /**
   * 時間切れと管理クラスの破棄を実装側（`runSideQuestion`）へ伝える口。
   *
   * 待つのをやめるだけでは、Codexはforkしたスレッドとエントリが、Claude Codeは
   * 応答待ちが残る。打ち切りをそこまで届かせる。
   */
  abort: AbortController;
}

/**
 * `AbortSignal`が発火したら`reject`するだけのPromise（Issue #1261）。
 *
 * 打ち切れない待ち（Claude Codeの`side_question`のように、送った要求を取り消す口が
 * 無いもの）を`Promise.race`で区切るのに使う。相手が後から応答しても、待っていた側は
 * 既に離れているだけで、要求そのものは止まっていない。
 */
export function abortAsRejection(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    const fail = (): void => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason)));
    };
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener('abort', fail, { once: true });
  });
}

/** モデルの自動選択の依頼を断る理由（Issue #2426）。単価は`AutoModelRunner.enable`が確かめる。 */
function rejectAutoModel(
  current: SessionSettingsDetail,
  request: AutoModelRequest | null,
): string | undefined {
  if (current.autoModel === undefined) {
    return 'この会話ではモデルを自動で選べません';
  }
  if (request === null) {
    return undefined;
  }
  const { light, heavy } = request;
  const unknown = [light, heavy].find((slug) => !current.models.some((m) => m.slug === slug));
  if (unknown !== undefined) {
    return `${unknown} はこのセッションで選べるmodelにありません`;
  }
  return light === heavy ? '軽い作業用と重い作業用には、違うモデルを選んでください' : undefined;
}

/**
 * 設定の変更を、今の設定と候補に照らして断る（Issue #2159）。通せるなら`undefined`。
 *
 * model・effortは画面（別ウィンドウのこともある）から届いた値なので、候補に無いものは捨てる。
 * effortは変更後のmodelで選べる値か既定（空文字）だけを通す。
 */
export function rejectSettingChange(
  current: SessionSettingsDetail,
  change: SessionSettingChange,
): string | undefined {
  switch (change.setting) {
    case 'model':
      return change.value === current.model || current.models.some((m) => m.slug === change.value)
        ? undefined
        : `${change.value} はこのセッションで選べるmodelにありません`;
    case 'effort': {
      const efforts = current.models.find((m) => m.slug === current.model)?.efforts ?? [];
      return change.value === '' || efforts.includes(change.value)
        ? undefined
        : `今のmodelでは effort=${change.value} を選べません`;
    }
    case 'approvalLevel':
      return current.approvalScope === 'task'
        ? 'タスクの設定で起動したセッションの承認レベルは変えられません（Codex全体の設定を変えても効きません）'
        : undefined;
    case 'planMode':
      return undefined;
    case 'fastMode':
      return current.fastMode === undefined ? 'このセッションではfast modeを使えません' : undefined;
    case 'compactThreshold':
      // 基底クラスの経路は常に`compaction`を埋める。この関数は外からも呼べるので念のため見る
      return current.compaction === undefined
        ? 'このセッションでは自動圧縮のしきい値を使えません'
        : undefined;
    case 'roots':
      return current.roots === undefined
        ? 'この会話ではリポジトリを追加できません（タスクの会話・Antigravityは未対応です）'
        : undefined;
    case 'autoModel':
      return rejectAutoModel(current, change.value);
  }
}

/** 送信キューの1件を運ぶ形にする（Issue #2158）。本文は上限で切り詰め、画像は枚数だけ。 */
function toQueuedView(
  id: string,
  text: string,
  attachments: readonly unknown[],
): SessionQueuedMessage {
  const truncated = text.length > MAX_QUEUED_TEXT_CHARS;
  return {
    id,
    text: truncated ? text.slice(0, MAX_QUEUED_TEXT_CHARS) : text,
    truncated,
    attachments: attachments.length,
  };
}

function toSideQuestionView(run: SideQuestionRun): SessionSideQuestion {
  return {
    id: run.id,
    status: run.status,
    question: run.question,
    answer: run.answer,
    error: run.error,
  };
}

/**
 * 承認待ちの中身を、統括ページへ運べる形にする（Issue #1259）。
 *
 * `fileChange`の要求は変更内容を持たず、同じidの項目側に入っている
 * （`PendingApproval.itemId`のJSDoc）。差分の有無にかかわらず項目のパス一覧を使う。
 */
function describePendingApprovals(
  state: Pick<ChatState, 'approvals' | 'items' | 'prompts'>,
): SessionApprovalDetail[] {
  const approvals = state.approvals.map((approval): SessionApprovalDetail => ({
    requestId: String(approval.requestId),
    kind: approval.kind,
    title: approval.title,
    detail: approval.detail,
    paths: readApprovalPaths(state, approval),
    // 選択式の問い合わせは4値（accept/acceptForSession/decline/cancel）では答えられない。
    // `decidable`は承認・拒否のボタンを出してよいかの意味のまま残す（古い版の統括ページが
    // `true`を見て「承認」を出すと、答えの無い拒否が送られるため）。回答は`answer`で示す
    decidable: approval.kind !== 'askUserQuestion',
    answer: approval.kind === 'askUserQuestion' ? 'choices' : 'decision',
    questions:
      approval.kind === 'askUserQuestion'
        ? (approval.questions ?? []).map((q) => ({
            question: q.question,
            header: q.header,
            options: q.options.map((o) => ({ label: o.label, description: o.description })),
            multiSelect: q.multiSelect,
          }))
        : undefined,
  }));
  // Codexの問い合わせ（Issue #2135）。伏せ字の値は共有ディレクトリを通さない
  return [...approvals, ...state.prompts.map(promptDetail)];
}

function readApprovalPaths(state: Pick<ChatState, 'items'>, approval: PendingApproval): string[] {
  if (approval.itemId === undefined) {
    return approval.fileChangePaths ?? [];
  }
  const item = state.items.find((i) => i.id === approval.itemId);
  return item?.fileChangePaths ?? [];
}

/**
 * 統括ページのカードへ出す、直近のやり取り（Issue #1260）。
 *
 * 人の発言とエージェントの応答だけを新しい順の末尾から拾う。コマンド実行・思考・
 * ファイル変更を混ぜると、カードの高さがターンの中身で決まってしまい、会話の流れを
 * 掴むという用途から外れる（詳細はタブ側で読む）。
 *
 * `ChatItem`は項目ごとの時刻を持たないため、1件ずつの時刻は返せない。呼び出し側が
 * `capturedAt`（いつ時点の内容か）を添える。
 *
 * 件数の丸めと切り詰めの境界を直接試せるよう、純粋関数としてexportする。
 */
export function readRecentTurns(
  state: Pick<ChatState, 'items'>,
  limit: number,
): SessionRecentTurn[] {
  return readTurnPage(state, limit).turns;
}

/** `readTurnPage`の結果（Issue #2157）。 */
export interface TurnPage {
  turns: SessionRecentTurn[];
  /** `turns[0]`が会話の何件目か（0始まり）。 */
  start: number;
  /** 会話全体の件数。 */
  total: number;
}

/**
 * 記録からやり取り1件の実行時間を作る（#2412）。時間を数える種類なのに記録が無い項目は
 * 「記録なし」にする（Issue #2700）。時間を数えない種類は`undefined`。
 */
export function toolTimingOf(
  timeline: ToolTimeline | undefined,
  item: ChatItem,
  now: number,
): ToolTiming | undefined {
  if (!isToolTurnKind(item)) {
    return undefined;
  }
  const result = timeline?.timingFor(item.id, now);
  return result === undefined
    ? { state: 'unrecorded' }
    : toToolTiming(result, isRunningStatus(item.status));
}

/** 会話の項目1件を、やり取り1件へ変える（Issue #2157）。載せない項目は`undefined`。 */
function toRecentTurn(
  item: ChatItem,
  timingOf?: (item: ChatItem) => ToolTiming | undefined,
  checkpointOf?: (item: ChatItem) => CheckpointView | undefined,
): SessionRecentTurn | undefined {
  if (!isTurnItem(item)) {
    return undefined;
  }
  if (item.kind === 'userMessage' || item.kind === 'agentMessage') {
    const text = item.text.trim();
    return {
      role: item.kind === 'userMessage' ? 'user' : 'agent',
      ...capText(text, MAX_RECENT_TURN_CHARS),
      // 巻き戻しの起点の指定に使う（Issue #2160）。会話の画面の巻き戻しボタンと同じ値
      ...(item.kind === 'userMessage' && item.id !== '' ? { id: item.id } : {}),
    };
  }
  if (item.kind === 'fileChange') {
    const title = diffTitleOf(item);
    const body = diffBodyOf(item);
    const timing = timingOf?.(item);
    const checkpoint = checkpointOf?.(item);
    // 子（subagent）のEdit・Writeも子の履歴に載せるため、toolと同じく印を付ける（Issue #2424）
    const diffChildren = childRefsOf(item);
    return {
      role: 'diff',
      ...capText(body, MAX_TOOL_CHARS),
      title: capText(title, MAX_TITLE_CHARS).text,
      ...(timing !== undefined ? { timing } : {}),
      ...(checkpoint !== undefined ? { checkpoint } : {}),
      ...(diffChildren !== undefined ? { children: diffChildren } : {}),
    };
  }
  const prefix = turnPrefixOf(item.kind) ?? '';
  const output = capText(item.text, MAX_TOOL_CHARS);
  const timing = timingOf?.(item);
  const children = childRefsOf(item);
  return {
    role: 'tool',
    text: output.text,
    // 退避した出力（issue #1325）は`text`が末尾のプレビューだけなので、続きがあるものとして扱う
    truncated: output.truncated || item.truncated === true || item.outputOffloaded === true,
    title: capText(`${prefix}${item.detail}`, MAX_TITLE_CHARS).text,
    ...(timing !== undefined ? { timing } : {}),
    ...(children !== undefined ? { children } : {}),
  };
}

/**
 * Claudeの親側itemのstatusを子の状態へ写す。
 * undefined→unknown（状態を持たない）、running→進行中、completed→完了、他→停止。
 * `background`はコマンド実行（Bash）にしか付かず、Agent・Taskの項目には現れない
 * （`isBackgroundCommand`・`claudeToolResultStatus`、src/claude/transcript.ts）。
 */
function claudeChildStatus(status: string | undefined): McChildStatus {
  if (status === undefined) {
    return 'unknown';
  }
  if (status === 'running') {
    return 'running';
  }
  return status === 'completed' ? 'completed' : 'stopped';
}

/** Codexの子threadのstatus（CollabAgentStatus）を子の状態へ写す。 */
function codexChildStatus(status: string | undefined): McChildStatus {
  switch (status) {
    case 'pendingInit':
    case 'running':
      return 'running';
    case 'completed':
    case 'shutdown':
      return 'completed';
    case 'interrupted':
    case 'errored':
    case 'notFound':
      return 'stopped';
    default:
      return 'unknown';
  }
}

/**
 * Codexの`subAgentActivity`のkindを子の状態へ写す（Issue #2438）。started→進行中、
 * completed→完了、interrupted→停止。`interacted`（親からの追加の連絡）は状態を変えないので
 * `undefined`を返し、直前の状態を保たせる。
 */
function subAgentActivityChildStatus(kind: string | undefined): McChildStatus | undefined {
  switch (kind) {
    case 'started':
      return 'running';
    case 'completed':
      return 'completed';
    case 'interrupted':
      return 'stopped';
    case 'interacted':
      return undefined;
    default:
      return 'unknown';
  }
}

/** 項目に付ける子（subagent）の印を作る（Issue #2424）。子に関わらなければ`undefined`。 */
export function childRefsOf(item: ChatItem): SessionChildRef[] | undefined {
  // 受信側（parseChildRefs）はid・eventIdをparseTurnIdで確かめて捨てる。送信側でも同じ基準で落とす
  if (parseTurnId(item.id) === undefined) {
    return undefined;
  }
  if (item.agents !== undefined && item.agents.length > 0) {
    // 受信側（parseChildRefs）が捨てるidは、送信側でも載せない（表示の食い違いを防ぐ）
    const refs = item.agents
      .filter((agent) => parseTurnId(agent.threadId) !== undefined)
      .slice(0, MAX_TURN_CHILDREN)
      .map((agent) => {
        const status =
          item.kind === 'subAgentActivity'
            ? subAgentActivityChildStatus(agent.status)
            : codexChildStatus(agent.status);
        return {
          id: agent.threadId,
          eventId: item.id,
          root: true as const,
          ...(status !== undefined ? { status } : {}),
        };
      });
    return refs.length === 0 ? undefined : refs;
  }
  if (item.parentToolUseId !== undefined) {
    return parseTurnId(item.parentToolUseId) === undefined
      ? undefined
      : [{ id: item.parentToolUseId, eventId: item.id }];
  }
  if (isClaudeAgentItem(item)) {
    return [{ id: item.id, eventId: item.id, root: true, status: claudeChildStatus(item.status) }];
  }
  return undefined;
}

/**
 * 会話のやり取りを範囲指定で取る（Issue #2157）。
 *
 * `before`（0始まり・含まない）より前の`limit`件を返す。`before`を省くと末尾から取る。
 * 件数は`MAX_RECENT_TURNS`、本文の合計は`MAX_RECENT_PAGE_CHARS`で頭打ちにする。
 * 要求側は返ってきた`start`を次の`before`にして先頭まで遡る。
 */
export function readTurnPage(
  state: Pick<ChatState, 'items'>,
  limit: number,
  before?: number,
  timingOf?: (item: ChatItem) => ToolTiming | undefined,
  checkpointOf?: (item: ChatItem) => CheckpointView | undefined,
): TurnPage {
  // NaN・Infinityは丸めを素通りして件数の比較を常に偽にする（1件も返らない）。
  // 呼び出し側が形だけ確かめて渡すため、ここで使える値へ倒しておく
  const count = Number.isFinite(limit)
    ? Math.min(Math.max(Math.trunc(limit), 1), MAX_RECENT_TURNS)
    : 1;
  // 位置を数えるため、載せる項目は全件たどる（変換は範囲に入った分だけ）
  const eligible = state.items.filter(isTurnItem);
  const total = eligible.length;
  const end =
    before !== undefined && Number.isFinite(before)
      ? Math.min(Math.max(Math.trunc(before), 0), total)
      : total;
  const turns: SessionRecentTurn[] = [];
  let chars = 0;
  let start = end;
  while (start > 0 && turns.length < count) {
    const turn = toRecentTurn(eligible[start - 1] as ChatItem, timingOf, checkpointOf);
    if (turn === undefined) {
      break;
    }
    const size = turn.text.length + (turn.title?.length ?? 0);
    if (turns.length > 0 && chars + size > MAX_RECENT_PAGE_CHARS) {
      break;
    }
    chars += size;
    turns.push(turn);
    start -= 1;
  }
  return { turns: turns.reverse(), start, total };
}

/**
 * カードから開いたときにエディタグループを広げる（Issue #1258）。
 *
 * 統括ページは`ViewColumn.Beside`で開くため、そのままだと開いた会話が半分の幅に
 * 収まってしまう。最大化の切り替え（`toggleMaximizeEditorGroup`）は、続けて開くと解除になる
 * （最大化中かどうかを取るAPIも無い）。何度呼んでも広がったままになる「広げる」を使う（Issue #2825）。
 * 失敗しても会話は開けているので、警告を出さず黙って諦める。
 */
async function expandEditorGroup(): Promise<void> {
  try {
    await vscode.commands.executeCommand('workbench.action.minimizeOtherEditors');
  } catch {
    // コマンドが無い版・実行できない配置でも、開く操作自体は成立している
  }
}

/** ユーザーが送った発言の数。引き継ぎ元のタブを人が使い直したかの判定に使う。 */
function countUserMessages(state: ChatState): number {
  return state.items.filter((item) => item.kind === 'userMessage').length;
}

/** 状態が変わったことの通知の中身（issue #721）。 */
export interface ChatStateChange {
  threadId: string;
  state: ChatState;
  /**
   * そのときのチャットの表示名（issue #1013）。進捗画面はタブのタイトルへ使う。
   *
   * `open`のときに一度読んだ値を持ち続けると、`deriveTitle`が名前を作り直しても
   * （`chatView.ts`の`onSessionChange`、`claudeChatView.ts`の`applyTitle`）進捗タブだけ
   * 古い名前のまま残る。状態と同じ経路で毎回渡して追随させる。
   */
  title: string;
}

/**
 * 進捗画面を開く対象（issue #721）。`activeSequence`はプロバイダをまたいで
 * 「どちらのタブがより最近アクティブだったか」を比べるためだけに使う
 * （`ActiveComposerTarget`と同じ流儀）。
 */
export interface ProgressTarget {
  threadId: string;
  title: string;
  activeSequence: number;
}

/** 開いている会話の一覧へ公開する最小の状態（Issue #811）。 */
export interface ManagedChatSession {
  threadId: string;
  title: string;
  cwd: string | undefined;
  activity: SessionActivityState;
  /**
   * この画面で走らせているループの状態（Issue #1258）。セッション統括ページが
   * 一時停止と再開のボタンを出し分けるのに使う。
   */
  loop: { running: boolean; paused: boolean };
  /**
   * 引き継ぎ元として残されたときの理由（Issue #1165）。残っていなければ`undefined`。
   * Attention Indexが「引き継いだはずのタブが残っている」項目を作るのに使う。
   */
  handoffKept: OldTabKeptReason | undefined;
  /** オーケストレータ配下の子セッションか（Issue #2171。返事待ちに出さない）。 */
  taskManaged?: boolean | undefined;
  /** 返事待ちのまま、まだ人が見ていないか（Issue #2171）。 */
  replyUnread?: boolean | undefined;
  /** セッションの目的の1文要約（Issue #2172）。まだ無ければ`undefined`。 */
  purpose?: string | undefined;
  /** 目的を要約したときのブランチ名（Issue #2172）。取れなければ`undefined`。 */
  branch?: string | undefined;
  /** ローカルの会話の接続先とモデル（Issue #2435）。クラウドの会話なら`undefined`。 */
  localModel?: LocalModelRef | undefined;
}

/**
 * 入力欄を閉じたタブ（`BaseChatPanel.inputLock`）でも通すwebviewの操作（Issue #1465 分割案6b）。
 *
 * 閲覧（描画の要求、リンク・差分・出力・進捗を開く、書き出し）と、承認・質問カードへの応答
 * だけを通す。承認や質問への応答を捨てると、ロードマップ実行は承認の代行をしないため
 * セッションが止まったままになる。送信・中断・ループ・設定・分岐などは許可しない
 * （許可リストにしてあるのは、webviewに操作を足したときに黙って通さないため）。
 */
const LOCKED_TAB_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  'ready',
  'stateFull',
  'openUrl',
  'insertCode',
  'openCodeFile',
  'openDiffFile',
  'openDiffEditor',
  'openItemOutput',
  'exportTranscript',
  'openProgress',
  'refreshLoopEvidence',
  'approve',
  'prompt',
  'answerAskUserQuestion',
]);

/**
 * 入力欄を閉じたタブ（Issue #1465 分割案6b）でも、統括ページから通す操作（Issue #2135）。
 * 開くことと、承認・質問への応答（とその中身の取り寄せ）だけ。
 */
const LOCKED_TAB_HUB_ACTIONS: ReadonlySet<SessionControlAction['kind']> = new Set([
  'open',
  'approvalDetail',
  'approvalDecision',
  'answerQuestion',
  'answerPrompt',
  // 見るだけ。変更（`changeSetting`）は断り、応答の`editable`でも変えられないと伝える（Issue #2159）
  'sessionSettings',
] as const);

/**
 * 担当CLIの交代（Issue #2428）で止めている会話へ、統括ページから通さない操作。会話を進めるか、
 * 作業フォルダーを変えるもの。見るだけの操作と中断は通す。
 */
const TAKEOVER_REFUSED_HUB_ACTIONS: ReadonlySet<SessionControlAction['kind']> = new Set([
  'send',
  'sendWithAttachments',
  'sideQuestion',
  'resumeLoop',
  'handoffDecision',
  'changeSetting',
  'capabilities',
  'fork',
  'clear',
  'handoff',
  'rewindPreview',
  'rewind',
] as const);

/**
 * 履歴を読み込み終えていない会話（`restore`がある状態）へ、統括ページから送ろうとしたときの案内。
 * 送る処理はこの状態の指示を黙って捨てるので、先に断って下書きを残させる（Issue #2754）。
 */
const NOT_LOADED_MESSAGE =
  'この会話はまだ読み込まれていないため、送っていません。会話のタブで「会話を読み込む」を押してから送ってください';
const LOADING_MESSAGE =
  'この会話は読み込み中のため、送っていません。読み込みが終わってから送ってください';

/** 入力欄を閉じたタブへの操作を断るときの案内。 */
export const INPUT_LOCKED_MESSAGE =
  'ロードマップ実行のIssueセッションには直接入力できません。タブの「Orchestrator経由で指示」かKanbanから指示してください';

/** 表示専用で預かったタブ（Issue #1775）の会話の末尾に足す注記。 */
export const HELD_TASK_PANEL_NOTICE =
  'ウィンドウを開き直したため、会話の表示だけを戻しました（CLIは起動していません）。続きはrunを再開すると開きます。不要なタブは閉じてかまいません';

/** 入力欄を閉じたタブから送れる指示の最大文字数（Kanbanの回答欄と揃える）。 */
const MAX_LOCKED_INSTRUCTION_LENGTH = 2000;

/**
 * `ChatViewManager`（Codex、chatView.ts）と`ClaudeChatViewManager`（Claude Code、
 * claudeChatView.ts）の重複を抽出した基底クラス（issue #410）。
 *
 * パネルのライフサイクル管理（表示・アタッチ・破棄）と、承認待ち・ターン完了の通知判定を
 * ここへ集める。`handleMessage`の分岐、`onSessionChange`の中身、`buildTaskSession`、
 * 各種`open*`メソッドはプロバイダごとに大きく異なるため（design.md §16.10）、
 * 引き続き各サブクラスに残す。
 *
 * 挙動差の扱い（自己レビュー、issue #410の指示）:
 * - Codex（`ChatViewManager`）は`AppServerConnection`を全スレッドで共有するため、
 *   接続断（`handleConnectionLost`）と`pendingStarts`（`thread/start`応答待ち）を持つ。
 *   Claude Code（`ClaudeStreamSession`）はセッションごとに別プロセスで、この概念が無い。
 *   この非対称は実装のズレではなく、プロバイダのアーキテクチャそのものの違いなので
 *   基底クラスへは引き上げず、`allPanels()`のオーバーライドと`onTeardown`/`onDispose`
 *   フックだけをCodex側に残す
 * - `settings`はCodex・Claude Codeどちらも`flushState`が毎回載せて送る（issue #420で
 *   揃えた。以前はClaude Code側だけ`refreshSettings`という別経路でしか設定を送れず、
 *   `onLoopStatus`がその別経路を呼ぶことで間引きを迂回していた問題があった）。
 *   残る違いは`refreshSettings`（Claude Codeのみ）が、設定パネルでの変更など人の操作へ
 *   即座に反映したい場面で`postState`の間引きを迂回して即時送信する点だけ。会話項目は
 *   全量を送るが`items`キーを付けないため、webview側の差し分の積み先
 *   （`chatScript.ts`の`mergedItems`）には影響しない（`entry.sentItems`を書き換えては
 *   ならない理由も同じ。`claudeChatView.ts`の`refreshSettings`のJSDoc参照）
 */
export abstract class BaseChatViewManager<TPanel extends BaseChatPanel>
  implements vscode.Disposable
{
  unreadNotifications?: UnreadNotifications;
  protected readonly panels = new Map<string, TPanel>();
  /**
   * 統括ページから投げられた脇道の質問（Issue #1261）。
   *
   * 回答は本流の会話に残さないため、届いた回答をここで預かり、要求元が
   * `sideQuestionResult`で取りに来るまで持つ。会話（`panels`）ではなくこの管理クラスが
   * 持つのは、質問を投げたタブが閉じた後でも投げた側が結果を読めるようにするため。
   */
  private readonly sideQuestions = new Map<string, SideQuestionRun>();
  /** 受け付けた送信ID。同じIDの再送を1通にする（Issue #2400）。 */
  private readonly sendOnceRegistry = new SendOnceRegistry();
  /** 名前変更・クリア・エディタ選択範囲挿入の対象。最後にアクティブだった画面。 */
  protected active: TPanel | undefined;
  /**
   * `active` が（再）設定されるたびに進む採番（issue #292）。プロバイダをまたいだ比較に
   * 使う（`getActiveComposerTarget` 参照）。
   */
  protected activeSequence = 0;

  /**
   * 状態が変わったことの通知（issue #721）。進捗画面がこれを購読して描き直す。
   *
   * 発火するのは各サブクラスの`postState`（間引き済みの経路）からで、webviewへ送るのと
   * 同じ頻度になる。生の状態変化ごとに投げると、応答中は毎デルタで発火してしまう。
   */
  protected readonly stateChanged = new vscode.EventEmitter<ChatStateChange>();
  readonly onDidChangeState = this.stateChanged.event;
  private readonly panelsChanged = new vscode.EventEmitter<void>();
  /**
   * 開いているセッションの集合が変わった（issue #734）。
   *
   * `teardown`は`onDidChangeState`を出さない（`entry.disposed`を先に立ててから
   * `session.dispose()`で保留中の承認を解放するため、`onSessionChange`が
   * `entry.disposed`の早期returnで止まる）。承認待ちのままタブを閉じた分を
   * 数え直す契機が他に無いので、集合の変化として別に出す。
   */
  readonly onDidChangePanels = this.panelsChanged.event;

  /**
   * お気に入り（Issue #1366）の直近送信値。webviewへ送るのは値が変わったときだけに
   * 絞り、応答中の毎デルタで`postMessage`しないようにする（`postFavorite`参照）。
   */
  private readonly lastFavoriteSent = new WeakMap<TPanel, boolean | null>();

  constructor(
    /**
     * お気に入り（旧ピン留め）の永続化先（Issue #1366）。既定は何も永続化しないno-opの
     * ストア（構築時に渡さない統合テスト等でも壊れないよう、他の任意依存と同じ流儀）。
     */
    private readonly favoriteStore: PinnedSessionStore = new PinnedSessionStore(),
    /** `pinKeyFor`に渡すプロバイダ名。サブクラスごとに固定値を渡す。 */
    private readonly favoriteProvider: 'codex' | 'claude' = 'codex',
  ) {}

  /**
   * 進捗画面（issue #721）が開く対象。表に出ているチャットが無い・スレッドがまだ
   * 始まっていない（`thread/start`の応答待ち）ときは`undefined`。
   */
  getActiveProgressTarget(): ProgressTarget | undefined {
    const entry = this.active;
    if (entry === undefined || entry.disposed) {
      return undefined;
    }
    const threadId = entry.session.threadId;
    if (threadId === undefined) {
      return undefined;
    }
    return { threadId, title: entry.title, activeSequence: this.activeSequence };
  }

  /**
   * 指定したスレッドの現在の状態（issue #721）。進捗画面が開いた直後の初期表示に使う。
   * 既に閉じられているスレッドでは`undefined`。
   */
  getChatState(threadId: string): ChatState | undefined {
    const entry = this.panels.get(threadId);
    return entry === undefined || entry.disposed ? undefined : entry.session.getState();
  }

  private lowResourceSessions: LowResourceSessionStore | undefined;

  /** 会話ごとの省リソース設定の保存先（Issue #2337）。渡さなければ画面を閉じるまで覚える。 */
  setLowResourceSessions(store: LowResourceSessionStore): void {
    this.lowResourceSessions = store;
  }

  private takeoverOwners: TakeoverOwners | undefined;
  private localInferenceSessions: LocalInferenceSessionStore | undefined;

  /** 会話ごとのローカル推論の保存先（Issue #2422）。渡さなければ全ての会話をクラウドとみなす。 */
  setLocalInferenceSessions(store: LocalInferenceSessionStore): void {
    this.localInferenceSessions = store;
  }

  private lineageBanners: LineageBanners<TPanel> | undefined;

  /** 会話の上部の帯に出す、前のセッションの読み取り（Issue #2742）。渡さなければ帯を出さない。 */
  setLineageOriginReader(read: LineageOriginReader): void {
    this.lineageBanners = new LineageBanners<TPanel>(read, (entry, origin) => {
      void entry.panel?.webview.postMessage({ type: 'lineageOrigin', origin });
    });
  }

  /** つながりの記録が書かれた。`sessionId`を省くと、開いている全部の会話を読み直す。 */
  reloadLineageOrigin(sessionId?: string): void {
    for (const entry of this.allPanels()) {
      if (sessionId === undefined || entry.session.threadId === sessionId) {
        this.lineageBanners?.reload(entry);
      }
    }
  }

  protected resendLineageOrigin(entry: TPanel): void {
    this.lineageBanners?.resend(entry, entry.session.threadId);
  }

  /** 帯の入口から、この会話の系列の年表をMission Controlで開く。 */
  protected openLineage(entry: TPanel, focus: unknown): void {
    const threadId = entry.session.threadId;
    if (threadId === undefined || !isLineageFocus(focus)) return;
    void vscode.commands.executeCommand('agent.missionControl.open', {
      ref: `${this.favoriteProvider}:${threadId}`,
      focus,
    });
  }

  private autoModelDeps:
    { store: AutoModelStore; claudeUsedPercent: () => number | undefined } | undefined;

  /**
   * モデルの自動選択の保存先と、既定のアカウントのClaude Codeの利用枠（Issue #2426）。
   * 渡さなければ自動選択は使えない。
   */
  setAutoModel(deps: { store: AutoModelStore; claudeUsedPercent: () => number | undefined }): void {
    this.autoModelDeps = deps;
  }

  protected claudeUsedPercent(): number | undefined {
    return this.autoModelDeps?.claudeUsedPercent();
  }

  /** 会話の自動選択の、CLIごとに違う部分。 */
  protected abstract autoModelPort(
    entry: TPanel,
  ): Pick<
    AutoModelHost,
    'currentModel' | 'isModelFixed' | 'switchModel' | 'note' | 'warn' | 'usedPercent'
  > & { executable: () => string };

  protected autoModelOf(entry: TPanel): AutoModelRunner | undefined {
    if (entry.autoModel === undefined && this.autoModelDeps !== undefined) {
      const { executable, ...port } = this.autoModelPort(entry);
      entry.autoModel = new AutoModelRunner(
        {
          ...port,
          stopped: (text) => {
            port.note(text);
            void this.warnStoppedSend(entry, text);
          },
          provider: this.favoriteProvider,
          sessionId: () => entry.session.threadId,
          state: () => entry.session.getState(),
          prices: () =>
            parseTokenPrices(
              vscode.workspace.getConfiguration('agent').get<unknown>('missionControl.tokenPrices'),
            ),
          today: () => localDay(Date.now()),
          classifier: (signal) =>
            this.reflexEnabledFor(entry)
              ? reflexJudgeDeps(
                  this.favoriteProvider,
                  this.conversationInferenceOf(entry),
                  executable(),
                  port.warn,
                  signal,
                )
              : 'disabled',
        },
        this.autoModelDeps.store,
      );
    }
    return entry.autoModel;
  }

  /**
   * Mission Controlから送った指示を止めたことは、会話タブの案内だけでは見えない。タブが
   * 出ていなければ通知でも知らせる（Issue #2426）。
   */
  private async warnStoppedSend(entry: TPanel, text: string): Promise<void> {
    if (entry.panel?.visible === true) {
      return;
    }
    const open = '会話タブを開く';
    const choice = await vscode.window.showWarningMessage(text, open);
    if (choice === open && !entry.disposed) {
      this.showPanel(entry, false);
    }
  }

  /** 自動選択以外の経路でモデルを変える直前に呼ぶ（Issue #2426）。 */
  protected noteModelChangedByHand(entry: TPanel, model: string): void {
    entry.autoModelHeldEffort = undefined;
    void this.autoModelOf(entry)?.changedByHand(model);
  }

  /** 作業の変わり目での切り替えの、CLIごとに違う部分（Issue #2844）。 */
  protected abstract taskProfilePort(
    entry: TPanel,
  ): Pick<TaskProfileHost, 'current' | 'models' | 'fallbackEfforts' | 'switchProfile' | 'log'>;

  /**
   * 作業の変わり目での切り替えが、この会話で働くか（Issue #2844）。タスク用の会話は工程の設定を、
   * ローカルの推論先の会話は始めたときのモデルを、#2426が有効な会話はその選択を優先する。
   */
  protected taskProfileApplies(entry: TPanel): boolean {
    return (
      readTaskProfileEnabled() &&
      !entry.taskManaged &&
      !this.autoModelPort(entry).isModelFixed() &&
      this.conversationInferenceOf(entry) !== 'local' &&
      this.autoModelOf(entry)?.isActive !== true
    );
  }

  protected taskProfileOf(entry: TPanel): TaskProfileRunner {
    if (entry.taskProfile === undefined) {
      const { executable, note, warn } = this.autoModelPort(entry);
      entry.taskProfile = new TaskProfileRunner({
        ...this.taskProfilePort(entry),
        provider: this.favoriteProvider,
        // 引き継ぎの条件も`taskProfileApplies`を読む。省リソースをそちらへ混ぜると、逆に
        // 引き継ぎの判定が増えるため、ここだけで止める（Issue #2337）
        applies: () => !this.isLowResourceChat(entry) && this.taskProfileApplies(entry),
        isPickedByHand: () => entry.isProfilePickedByHand === true,
        state: () => entry.session.getState(),
        preset: () => readAutoHandoffCostPreset(this.favoriteProvider),
        judgeDeps: (signal) =>
          reflexJudgeDeps(
            this.favoriteProvider,
            this.conversationInferenceOf(entry),
            executable(),
            warn,
            signal,
          ),
        note,
        warn,
      });
    }
    return entry.taskProfile;
  }

  /** 手でmodelかeffortを変えたときに呼ぶ。次の手動の送信は、判定せずその値で送る（Issue #2844）。 */
  protected noteProfilePickedByHand(entry: TPanel, next: SessionModelSettings): void {
    entry.isProfilePickedByHand = true;
    entry.profileByCommand = undefined;
    this.taskProfileOf(entry).changedByHand(next);
  }

  /** CLIへ直接指定され、今も効いている値。無ければ空。 */
  protected commandedProfile(entry: TPanel): Partial<SessionModelSettings> {
    const commanded = entry.profileByCommand;
    const current = this.taskProfilePort(entry).current();
    return commanded?.settings.model === current.model &&
      commanded.settings.effort === current.effort
      ? commanded.value
      : {};
  }

  /** 送る指示のskillかモデルを判定している途中か。 */
  protected isPreparingSend(entry: TPanel): boolean {
    const phase = entry.composerSend?.phase;
    return phase === 'checkingSkill' || phase === 'choosingModel';
  }

  /**
   * 利用者の操作でこの会話へ指示を送り始めたことを記録する（Issue #2858）。入力欄を通らない送信も、
   * 利用者が始めたものなら呼ぶ。呼ばないと、引き継ぎの準備中の指示が元の会話に取り残される。
   */
  protected noteUserSent(entry: TPanel): void {
    entry.userSendCount = (entry.userSendCount ?? 0) + 1;
  }

  /**
   * 今から後に、利用者がこの会話へ指示を送ったかを答える関数を返す。判定の途中の指示も数える
   * （Issue #2858）。ループ・自動返信・背景タスクの通知で始まったターンは数えない。
   */
  protected watchUserSend(entry: TPanel): () => boolean {
    const before = entry.userSendCount ?? 0;
    return () => this.isPreparingSend(entry) || (entry.userSendCount ?? 0) !== before;
  }

  /** 手で選んだ値のまま別の会話で送り直すとき、その値で送る印を引き継ぐ（Issue #2844）。 */
  protected inheritProfilePick(from: TPanel, to: TPanel): void {
    if (from.isProfilePickedByHand === true) {
      to.isProfilePickedByHand = true;
    }
  }

  /** modelかeffortを選んで開いた会話に付ける印（Issue #2844）。最初の指示をその値で送る。 */
  notePickedAtLaunch(id: string | undefined): void {
    const entry = id === undefined ? undefined : this.panels.get(id);
    if (entry !== undefined) {
      entry.isProfilePickedByHand = true;
    }
  }

  /**
   * 自動で選んだモデルで使うeffort。使えなければ既定（空文字）にし、外した値は覚えておいて、
   * 使えるモデルへ戻ったときに入れ直す（Issue #2426）。
   */
  protected effortForAutoModel(entry: TPanel, effort: string, allowed: readonly string[]): string {
    const wanted = effort === '' ? (entry.autoModelHeldEffort ?? '') : effort;
    const isUsable = wanted === '' || allowed.includes(wanted);
    entry.autoModelHeldEffort = isUsable ? undefined : wanted;
    return isUsable ? wanted : '';
  }

  /** 複数の会話の内容を使う副次呼出しへ渡す推論先。1つでもローカルなら`local`。 */
  protected conversationInferenceOfEntries(...entries: readonly TPanel[]): ConversationInference {
    return entries.some((e) => this.conversationInferenceOf(e) === 'local') ? 'local' : 'cloud';
  }

  /**
   * 開いている会話の推論先。起動した直後はセッションのIDがまだ無いため、`panels`のキーで引く
   * （Claude CodeはIDを起動前に決めて登録する）。
   */
  protected conversationInferenceOf(entry: TPanel): ConversationInference {
    const id =
      entry.session.threadId ??
      [...this.panels.entries()].find(([, candidate]) => candidate === entry)?.[0];
    return this.conversationInferenceFor(id);
  }

  /**
   * 会話の内容を使う副次呼出し（要約・判定など）へ渡す推論先。保存値があるか、保存ファイルを
   * 読めなければ`local`。
   * IDが未確定（`undefined`）の会話は保存値を引けず、`cloud`になる。開いている会話には
   * `conversationInferenceOf`を使う。
   */
  protected conversationInferenceFor(sessionId: string | undefined): ConversationInference {
    if (sessionId === undefined) {
      return 'cloud';
    }
    return this.localInferenceSessions?.mustStayLocal(this.favoriteProvider, sessionId) === true
      ? 'local'
      : 'cloud';
  }

  /** 会話の内容を別のモデルへ渡す操作を、ローカルの会話で断る理由。渡してよければ`undefined`。 */
  protected localTransferRefusal(
    entry: TPanel,
    transfer: LocalBlockedTransfer,
  ): string | undefined {
    return this.conversationInferenceOf(entry) === 'local'
      ? localTransferMessage(transfer)
      : undefined;
  }

  /** 内容を外部へ渡す操作をローカルの会話で断り、理由を知らせる（Issue #2422）。 */
  protected rejectLocalTransfer(entry: TPanel, transfer: LocalBlockedTransfer): boolean {
    const refusal = this.localTransferRefusal(entry, transfer);
    if (refusal === undefined) {
      return false;
    }
    void vscode.window.showInformationMessage(refusal);
    return true;
  }

  setTakeoverOwners(owners: TakeoverOwners): void {
    this.takeoverOwners = owners;
  }

  /** 担当CLIの交代（Issue #2428）で、この会話へ送らせない理由。送ってよければ`undefined`。 */
  protected takeoverRefusal(entry: TPanel): string | undefined {
    const sessionId = entry.session.threadId;
    return sessionId === undefined || entry.takeoverDelivering === true
      ? undefined
      : this.takeoverRefusalFor(sessionId);
  }

  protected takeoverRefusalFor(sessionId: string): string | undefined {
    return this.takeoverOwners?.refusal({ provider: this.favoriteProvider, sessionId });
  }

  /** 交代の前任として使う会話。タブで開いていなければ`undefined`。 */
  takeoverSource(threadId: string): TakeoverSource | undefined {
    const entry = this.panels.get(threadId);
    if (entry?.cwd === undefined || entry.disposed) return undefined;
    return {
      cwd: entry.cwd,
      items: () => entry.session.getState().items,
      blocked: () => this.localTransferRefusal(entry, 'takeover') ?? this.takeoverBlocked(entry),
    };
  }

  /** 前任が区切りまで進んでいない理由。直前のターンの失敗（使用量の上限など）は妨げない。 */
  private takeoverBlocked(entry: TPanel, action = '交代'): string | undefined {
    const state = entry.session.getState();
    if (entry.disposed) return 'この会話は既に閉じられています';
    if (entry.taskManaged || entry.inputLock || entry.displayOnly)
      return `タスクが管理している会話は${action}できません`;
    if (entry.handoffKept !== undefined) return 'この会話は新しいセッションへ引き継ぎ済みです';
    if (entry.pendingHandoff !== undefined || this.handoffPreparing.has(entry))
      return `別セッションへの引き継ぎを準備しています。終わってから${action}してください`;
    if (entry.loop.running) return `ループの実行中です。止めてから${action}してください`;
    if (state.approvals.length > 0 || state.prompts.length > 0)
      return `承認か質問への回答を待っています。答えてから${action}してください`;
    if (state.busy) return `応答中です。終わるか中断してから${action}してください`;
    if (state.queued.length > 0 || state.held.length > 0)
      return `送信待ちの指示があります。送るか取り消してから${action}してください`;
    const sendPhase = entry.composerSend?.phase;
    if (sendPhase === 'checkingSkill' || sendPhase === 'choosingModel' || sendPhase === 'sending')
      return `指示を送っている途中です。終わってから${action}してください`;
    if (state.backgroundTerminals.length > 0)
      return `バックグラウンドの処理が動いています。終わるか止めてから${action}してください`;
    return undefined;
  }

  /** 会話とファイルをまとめて戻す対象（Issue #2429）。タブで開いていなければ`undefined`。 */
  restoreSource(threadId: string): RestoreSource | undefined {
    const entry = this.panels.get(threadId);
    if (entry?.cwd === undefined || entry.disposed) return undefined;
    return {
      ...this.restoreBranching(entry),
      cwd: entry.cwd,
      items: () => entry.session.getState().items,
      blocked: () => this.takeoverRefusal(entry) ?? this.takeoverBlocked(entry, '復元'),
      stateOf: (id) => entry.checkpoints?.stateOf(id, Date.now()),
      bodyOf: (hash) => entry.checkpoints?.bodyOf(hash),
    };
  }

  /** 会話を途中の発言で切る方法。 */
  protected abstract restoreBranching(entry: TPanel): RestoreBranching;

  /** 編集できない状態で開いた後任を、交代の進行役へ渡す形にする。 */
  protected takeoverSuccessor(
    entry: TPanel,
    sessionId: string,
    ports: Pick<TakeoverSuccessor, 'prepare' | 'activate' | 'stop'> & {
      send(text: string): Promise<void>;
    },
  ): TakeoverSuccessor {
    return {
      ref: { provider: this.favoriteProvider, sessionId },
      state: () => (entry.disposed ? undefined : entry.session.getState()),
      deliver: async (text) => {
        // 拒否を外すのは、送信の呼び出しが同期で進む間だけ。待っている間の他の送信は通さない
        entry.takeoverDelivering = true;
        let sent: Promise<void>;
        try {
          sent = ports.send(text);
        } finally {
          entry.takeoverDelivering = false;
        }
        await sent;
      },
      prepare: ports.prepare,
      activate: () => {
        entry.takeoverReceiving = false;
        ports.activate();
      },
      stop: ports.stop,
    };
  }

  /** 引き継ぎを準備している最中のentry。手動と自動で共用し、二重起動を止める。 */
  protected readonly handoffPreparing = new Set<TPanel>();

  /** 引き継ぎの準備中に自動圧縮が走ったentry。準備を取りやめた後の判定で契機に数える（Issue #2735）。 */
  protected readonly compactedWhilePreparing = new WeakSet<TPanel>();

  /** 登録時のcwdとセッションの同一性はホスト内だけで照合する。 */
  gitSession(threadId: string):
    | {
        cwd: string;
        session: object;
        roots?: readonly { path: string; access: 'read' | 'write' }[];
      }
    | undefined {
    const entry = this.panels.get(threadId);
    if (!entry?.cwd || entry.disposed || entry.session.threadId !== threadId) return undefined;
    const roots = entry.roots;
    return {
      cwd: entry.cwd,
      session: entry.session,
      ...(roots === undefined || roots.length === 0 ? {} : { roots }),
    };
  }

  /** この拡張機能が現在管理している会話だけを返す。履歴だけの会話は含めない。 */
  managedSessions(): ManagedChatSession[] {
    const sessions: ManagedChatSession[] = [];
    for (const entry of this.allPanels()) {
      const threadId = entry.session.threadId;
      if (entry.disposed || threadId === undefined) {
        continue;
      }
      sessions.push({
        threadId,
        title: entry.title,
        cwd: entry.cwd,
        activity: this.activityStateOf(entry),
        loop: { running: entry.loop.running, paused: entry.loop.isPaused },
        handoffKept: entry.handoffKept,
        taskManaged: entry.taskManaged,
        replyUnread: entry.replyUnread === true,
        purpose: entry.purpose,
        branch: entry.purposeBranch,
        localModel: this.localModelRef(entry),
      });
    }
    return sessions;
  }

  /** 会話が使うローカルのモデル。クラウドの会話なら`undefined`。 */
  protected abstract localModelRef(entry: TPanel): LocalModelRef | undefined;

  onSessionEnded?: (endpoint: SessionEndpoint) => void;

  private endpoint(entry: TPanel): SessionEndpoint | undefined {
    const { session } = entry;
    const threadId = session.threadId;
    if (!threadId || entry.disposed || this.panels.get(threadId) !== entry) return;
    const state = session.getState();
    return {
      provider: this.favoriteProvider,
      threadId,
      cwd: entry.cwd ?? '',
      title: entry.title,
      session,
      process:
        this.favoriteProvider === 'codex' && state.busy && !state.turnId
          ? undefined
          : session.processIdentity,
      ended: session.processEnded === true,
      request: state.turnId,
      history: () =>
        state.items
          .filter((i) => i.kind === 'userMessage' || i.kind === 'agentMessage')
          .map((i) => (i.kind === 'userMessage' ? '利用者' : '応答') + '\n' + i.text)
          .join('\n\n'),
      reveal: () => this.showPanel(entry, false),
    };
  }

  sessionEndpoints(): SessionEndpoint[] {
    return Array.from(this.panels.values()).flatMap((entry) => this.endpoint(entry) ?? []);
  }

  /**
   * 返事待ちの未読を下げる（Issue #2171）。Mission Controlの詳細ペインで表示したときに
   * `markRead`の操作から、タブを表示したときに`attachPanel`から呼ぶ。変わったら一覧を数え直させる。
   */
  protected markReplyRead(entry: TPanel): void {
    if (entry.replyUnread !== true) {
      return;
    }
    entry.replyUnread = false;
    this.panelsChanged.fire();
  }

  /**
   * ターンの終わり（idle以外→idle）を見て、返事待ちの未読を立てる（Issue #2171）。
   * タブが見えていれば人が見ているので立てない。次のターンが始まったら下げる（返事待ちでなくなる）。
   * オーケストレータ配下と引き継ぎ元として残ったタブは返事待ちに出さないので立てない。
   */
  private trackReplyUnread(entry: TPanel): void {
    const activity = this.activityStateOf(entry);
    const previous = entry.lastSeenActivity;
    entry.lastSeenActivity = activity;
    if (activity !== 'idle') {
      entry.replyUnread = false;
      return;
    }
    if (previous === undefined || previous === 'idle') {
      return;
    }
    entry.replyUnread =
      !entry.taskManaged && entry.handoffKept === undefined && entry.panel?.visible !== true;
  }

  /**
   * サブクラスの`postState`の入口（間引きより前）から呼ぶ。ファイル編集の操作前・操作後を
   * 復元点として保存する（#2419）。作業ディレクトリの無い会話は記録しない。
   * 記録の失敗で画面の更新を止めないよう、例外はログに残して続ける。
   */
  protected observeCheckpoints(entry: TPanel, log: Pick<Logger, 'warn'>): void {
    if (entry.disposed || entry.cwd === undefined) return;
    try {
      const state = entry.session.getState();
      const errors = (entry.checkpoints ??= new WorkspaceCheckpoints()).observe(
        entry.cwd,
        { items: state.items, busy: state.busy },
        Date.now(),
      );
      for (const message of errors) log.warn(`復元点を記録できませんでした: ${message}`);
    } catch (error) {
      log.warn(
        `復元点を記録できませんでした: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** サブクラスの`postState`から呼ぶ。webviewへ送るのと同じ内容を進捗画面へも配る。 */
  protected fireStateChanged(entry: TPanel, state: ChatState): void {
    (entry.toolTimeline ??= new ToolTimeline(isToolTurnKind)).observe(state, Date.now());
    if (entry.displayOnly !== true) {
      (entry.runSpans ??= new RunSpanRecorder(
        this.favoriteProvider,
        isToolTurnKind,
        emitRunSpan,
      )).observe(state, Date.now(), runSpanGeneration());
    }
    this.clearHandoffKeptIfReused(entry, state);
    this.trackReplyUnread(entry);
    // お気に入り（Issue #1366）はスレッドIDが未確定の間`null`（メニュー非表示）、
    // 確定したタイミングで実値を送りたいので、下の早期returnより前に置く
    this.postFavorite(entry);
    const threadId = entry.session.threadId;
    this.lineageBanners?.observe(entry, threadId);
    if (threadId === undefined) {
      return;
    }
    this.stateChanged.fire({ threadId, state, title: entry.title });
  }

  /**
   * お気に入り（Issue #1366）のキー。`pinnedSessions.ts`の`pinKeyFor`と同じ形
   * （`<provider>:<threadId>`）にする——履歴ビューの`getActivityState`もthreadIdで
   * 引いており、セッションid=threadIdという前提を揃える。スレッドがまだ始まっていない
   * （`threadId`未確定）間は`undefined`（メニュー自体を出さない、Issue #1366の受入基準）。
   */
  private favoriteKeyFor(entry: TPanel): string | undefined {
    const threadId = entry.session.threadId;
    return threadId === undefined
      ? undefined
      : pinKeyFor({ provider: this.favoriteProvider, id: threadId });
  }

  /** `null`はスレッド未確定（メニュー非表示）を表す。真偽値はお気に入りの現在値。 */
  protected favoriteStateFor(entry: TPanel): boolean | null {
    const key = this.favoriteKeyFor(entry);
    return key === undefined ? null : this.favoriteStore.isPinned(key);
  }

  /** 会話画面の「…」メニューの`toggleFavorite`から呼ぶ（Issue #1366）。 */
  protected toggleFavorite(entry: TPanel): void {
    const key = this.favoriteKeyFor(entry);
    if (key === undefined) {
      return;
    }
    const next = !this.favoriteStore.isPinned(key);
    void (next ? this.favoriteStore.pin(key) : this.favoriteStore.unpin(key));
    this.postFavorite(entry);
  }

  /**
   * webviewへお気に入りの現在値を送る（Issue #1366）。前回送った値と同じときは送らない
   * （応答中は`fireStateChanged`が毎デルタで呼ばれるため、間引かないと無駄なpostMessageが
   * 積み重なる）。webview再生成時（`ready`）は`resendFavorite`で強制的に送り直す。
   */
  protected postFavorite(entry: TPanel): void {
    const value = this.favoriteStateFor(entry);
    if (this.lastFavoriteSent.get(entry) === value) {
      return;
    }
    this.lastFavoriteSent.set(entry, value);
    void entry.panel?.webview.postMessage({ type: 'favorite', favorite: value });
  }

  /** webviewを作り直した直後（`ready`）用。前回値と同じでもキャッシュを捨てて送り直す。 */
  protected resendFavorite(entry: TPanel): void {
    this.lastFavoriteSent.delete(entry);
    this.postFavorite(entry);
  }

  /**
   * ストア側の変更（他ビューでの切替）を、開いている全パネルへ反映する（Issue #1366）。
   * `extension.ts`が`PinnedSessionStore.onDidChange`から呼ぶ。
   */
  refreshFavorites(): void {
    for (const entry of this.allPanels()) {
      this.postFavorite(entry);
    }
  }

  /**
   * 引き継ぎ元として残ったタブへ人が何か送ったら、Attention Indexの印を下げる（Issue #1165）。
   *
   * 残っていること自体が問題なのではなく、残っていることに気づかれないのが問題なので、
   * 人が使い始めた時点で役目が終わる。ターンの実行や完了では下げない——引き継ぎの時点で
   * 既に走っていたターン（`oldBusy`）が終わっただけでは、人が気づいた証拠にならない。
   */
  private clearHandoffKeptIfReused(entry: TPanel, state: ChatState): void {
    if (entry.handoffKept === undefined) {
      return;
    }
    if (countUserMessages(state) <= (entry.handoffKeptUserMessages ?? 0)) {
      return;
    }
    entry.handoffKept = undefined;
    entry.handoffKeptUserMessages = undefined;
    this.panelsChanged.fire();
  }

  /**
   * 開いている（開始待ちも含む）全パネル。既定は`panels`の値のみ。Codex側は
   * `pendingStarts`（`thread/start`応答待ち）も含めてオーバーライドする。
   */
  protected allPanels(): TPanel[] {
    return [...this.panels.values()];
  }

  /**
   * 実際のwebviewパネルを新規作成する。viewTypeとパネルオプションはプロバイダごとに異なる。
   *
   * `targetViewColumn`が未指定なら`ViewColumn.Active`にフォールバックする（従来通り）。
   */
  protected abstract createWebviewPanel(
    entry: TPanel,
    preserveFocus: boolean,
    targetViewColumn: vscode.ViewColumn | undefined,
  ): vscode.WebviewPanel;

  /** webviewへ渡すHTML本体を組み立てる。`renderShell`へ渡すオプションはプロバイダごとに異なる。 */
  protected abstract renderPanelHtml(entry: TPanel, panel: vscode.WebviewPanel): string;

  /** webviewから届いたメッセージを実際に処理する（`handleMessage`）。 */
  protected abstract dispatchMessage(entry: TPanel, message: unknown): void;

  protected releasesHiddenWebview(entry: TPanel): boolean {
    return (
      !entry.taskManaged &&
      entry.displayOnly !== true &&
      entry.panel?.options.retainContextWhenHidden !== true
    );
  }

  protected canPostChatState(entry: TPanel): boolean {
    const panel = entry.panel;
    return (
      panel !== undefined &&
      (!this.releasesHiddenWebview(entry) || (panel.visible && entry.webviewReady === true))
    );
  }

  /**
   * webviewから届いたメッセージの入口。入力欄を閉じたタブ（`inputLock`）では、タブ専用の
   * 操作（指示・即時停止）をここで受け、それ以外は`LOCKED_TAB_MESSAGE_TYPES`に載る操作だけを
   * `dispatchMessage`へ渡す。画面で隠すだけだと、古いwebviewや細工したメッセージで送れてしまう。
   */
  private receiveWebviewMessage(entry: TPanel, message: unknown): void {
    const data =
      typeof message === 'object' && message !== null ? (message as Record<string, unknown>) : {};
    const type = data['type'];
    if (type === 'ready') {
      if (this.releasesHiddenWebview(entry) && entry.panel?.visible !== true) return;
      entry.webviewReady = true;
      this.postSkillConfirmation(entry);
      if (this.releasesHiddenWebview(entry)) {
        const forms = entry.chatFormDrafts;
        if (forms !== undefined) {
          const state = entry.session.getState();
          const pending = new Set([
            ...state.approvals.map((request) => `approval:${request.requestId}`),
            ...state.prompts.map((request) => `prompt:${request.requestId}`),
          ]);
          for (const key of forms.keys()) {
            if (!pending.has(key)) forms.delete(key);
          }
        }
        void entry.panel?.webview.postMessage({
          type: 'restoreChatView',
          draft: entry.composerDraft,
          position: entry.chatPosition,
          forms: forms === undefined ? undefined : Object.fromEntries(forms),
          loopDraft: entry.loopDraftView,
        });
        if (entry.loopDraftReply !== undefined) {
          // 復元時は結果を表示し、利用者が開始するまでループを起動しない。
          void entry.panel?.webview.postMessage({ ...entry.loopDraftReply, start: false });
        }
        const secondOpinion = entry.secondOpinionView;
        for (const status of [
          secondOpinion?.secondOpinionAdvisor,
          secondOpinion?.secondOpinionHandoff,
          secondOpinion?.secondOpinionRunning,
        ]) {
          if (status !== undefined) void entry.panel?.webview.postMessage(status);
        }
      }
      this.postTaskProfile(entry);
      this.postLowResource(entry);
      this.flushPendingComposerText(entry);
    }
    if (!entry.inputLock) {
      if (type === 'saveComposerDraft' && typeof data['text'] === 'string') {
        entry.composerDraft = data['text'];
        return;
      }
      if (type === 'setSkillConfirmBeforeSend' && typeof data['enabled'] === 'boolean') {
        void setSkillConfirmBeforeSend(data['enabled'])
          .then(() => this.postSkillConfirmation(entry))
          .catch((error: unknown) =>
            vscode.window.showErrorMessage(
              `skillの送信前確認を変更できませんでした: ${String(error)}`,
            ),
          );
        return;
      }
      if (
        type === 'setRequestInstruction' &&
        isRequestInstructionKey(data['key']) &&
        (typeof data['value'] === 'boolean' || data['value'] === null)
      ) {
        entry.requestInstructions = setRequestInstruction(
          entry.requestInstructions ?? {},
          data['key'],
          data['value'],
        );
        this.postRequestInstructions(entry);
        return;
      }
      if (type === 'setLowResource' && typeof data['enabled'] === 'boolean') {
        this.setLowResource(entry, data['enabled']);
        return;
      }
      if (type === 'setTaskProfile' && typeof data['enabled'] === 'boolean') {
        void setTaskProfileEnabled(data['enabled'])
          .then(() => this.postTaskProfile(entry))
          .catch((error: unknown) =>
            vscode.window.showErrorMessage(
              `作業でのモデル切替を変更できませんでした: ${String(error)}`,
            ),
          );
        return;
      }
      if (type === 'cancelSkillSelection') {
        const phase = entry.composerSend?.phase;
        if (phase === 'checkingSkill' || phase === 'choosingModel') {
          entry.skillSelectGate?.abortAll();
        }
        return;
      }
      if (this.releasesHiddenWebview(entry)) {
        if (type === 'saveChatForm') {
          const key = data['key'];
          const values = data['values'];
          if (
            typeof key === 'string' &&
            Array.isArray(values) &&
            values.every((value) => typeof value === 'string' || typeof value === 'boolean')
          ) {
            (entry.chatFormDrafts ??= new Map()).set(key, values);
          }
          return;
        }
        if (type === 'saveLoopDraftView') {
          entry.loopDraftView = data;
          if (data['request'] === undefined) entry.loopDraftReply = undefined;
          return;
        }
        if (type === 'saveChatPosition') {
          const top = data['top'];
          const anchor = data['anchor'];
          const offset = data['offset'];
          const atBottom = data['atBottom'];
          if (typeof top === 'number' && Number.isFinite(top) && typeof atBottom === 'boolean') {
            entry.chatPosition =
              typeof anchor === 'string' && typeof offset === 'number' && Number.isFinite(offset)
                ? { top, atBottom, anchor, offset }
                : { top, atBottom };
          }
          return;
        }
      }
      const refusal = this.takeoverRefusal(entry);
      if (
        refusal !== undefined &&
        type !== 'interrupt' &&
        !(typeof type === 'string' && LOCKED_TAB_MESSAGE_TYPES.has(type))
      ) {
        // 入力欄は送った時点で空になるので、書いた文を戻す
        if (type === 'send' && typeof data['text'] === 'string')
          this.restoreQueuedText(entry, data['text']);
        // ファイル候補や画像の取り寄せは画面が自動で送るので、案内は出さない
        if (type !== 'requestFiles' && type !== 'requestImage')
          void vscode.window.showInformationMessage(refusal);
        return;
      }
      this.dispatchMessage(entry, message);
      return;
    }
    if (type === 'lockedInstruct') {
      void this.promptLockedInstruction(entry);
      return;
    }
    if (type === 'lockedStop') {
      void this.confirmLockedStop(entry);
      return;
    }
    if (typeof type === 'string' && LOCKED_TAB_MESSAGE_TYPES.has(type)) {
      this.dispatchMessage(entry, message);
    }
  }

  /**
   * 工程セッション（Issue #1505 仕様6）の設定を`openTaskSession`の入力からタブへ写す。
   * パネルを作る前、`buildEntry`の直後に呼ぶ。指定の無い項目は`buildEntry`がグローバル設定から
   * 決めた値のまま残す。
   */
  protected applyTaskSessionSwitches(entry: TPanel, input: TaskSessionInput): void {
    if (input.forceAutoHandoff === true && !entry.autoHandoffDisabled) {
      entry.session.setAutoHandoff(true);
    }
    if (input.autoHandoffAutoApprove === true) {
      entry.session.setAutoHandoffAutoApprove(true);
    }
    if (input.suppressSkillRetro === true) {
      entry.session.setSuppressSkillRetro?.(true);
    }
    entry.reflexOverride = input.reflex;
    entry.handoffDelegate = input.handoffDelegate;
    entry.handoffPrecheck = input.handoffPrecheck;
  }

  /**
   * 委譲先が今回の引き継ぎを受けないと先に答えたか（Issue #1580）。受けないと分かっている
   * 引き継ぎのために、引き継ぎ文書の作成とModel/Effortの選択を走らせないため`startHandoff`の
   * 冒頭で見る。見送りのログはここで出す（`delegateHandoff`と同じ文言。Issue #1594で
   * 呼び出し側の重複を解消し、判定とログを1か所へ寄せた）。
   */
  protected handoffDeclinedByDelegate(
    entry: TPanel,
    trigger: HandoffTrigger,
    log: Pick<Logger, 'info'>,
  ): boolean {
    if (entry.handoffDelegate === undefined || entry.handoffPrecheck === undefined) {
      return false;
    }
    if (entry.handoffPrecheck(trigger.kind === 'manual' ? 'manual' : 'auto')) {
      return false;
    }
    log.info('引き継ぎは呼び出し側が見送りました（旧タブはそのまま続きます）');
    return true;
  }

  /**
   * 自動引き継ぎの新しいセッションを開く処理を、`TaskSessionInput.handoffDelegate`へ委ねる
   * （Issue #1505 仕様6）。引き継ぎ文書の作成とModel/Effortの選択が済んだ後、ホストが
   * `openNew`で通常のタブを開く代わりに呼ぶ。引き継ぎ元の停止の確認は出さない（後始末は
   * 委譲先が行う）。委譲先が見送ったか失敗したときは`false`を返し、引き継ぎ元はそのまま続く。
   */
  protected async delegateHandoff(
    delegate: TaskHandoffDelegate,
    settings: SessionModelSettings,
    prompt: string,
    trigger: HandoffTrigger,
    log: Pick<Logger, 'info' | 'warn'>,
  ): Promise<boolean> {
    try {
      const handedOff = await delegate({
        model: settings.model,
        effort: settings.effort,
        prompt,
        trigger: trigger.kind === 'manual' ? 'manual' : 'auto',
      });
      if (!handedOff) {
        log.info('引き継ぎは呼び出し側が見送りました（旧タブはそのまま続きます）');
      }
      return handedOff;
    } catch (e) {
      log.warn(
        `引き継ぎの委譲先が失敗しました（旧タブはそのまま続きます）: ${e instanceof Error ? e.message : String(e)}`,
      );
      return false;
    }
  }

  /**
   * このタブで効くReflexモードの親スイッチ。タブ単位の上書き（`TaskSessionInput.reflex`、
   * Issue #1505）があればそれを、無ければグローバル設定を返す。
   */
  protected reflexEnabledFor(entry: TPanel): boolean {
    return entry.reflexOverride ?? readReflexEnabled();
  }

  private postSkillConfirmation(entry: TPanel): void {
    void entry.panel?.webview.postMessage({
      type: 'skillConfirmBeforeSend',
      enabled: readSkillSelectConfig().confirmBeforeSend,
    });
  }

  private postTaskProfile(entry: TPanel): void {
    void entry.panel?.webview.postMessage({
      type: 'taskProfile',
      enabled: readTaskProfileEnabled(),
    });
  }

  /** この会話が省リソースか（Issue #2337）。任意の補助処理を起動する前に見る。 */
  protected isLowResourceChat(entry: TPanel): boolean {
    if (entry.isLowResource !== undefined) {
      return entry.isLowResource;
    }
    const key = this.lowResourceKey(entry);
    if (key === undefined || this.lowResourceSessions?.has(key) !== true) {
      return false;
    }
    // 復元した会話でも、`/clear`でIDが替わった後まで効かせる
    entry.isLowResource = true;
    entry.lowResourceSavedKey = key;
    return true;
  }

  /** skillの一覧をモデルへ渡していない会話か。一覧を外せるCodexだけが上書きする。 */
  protected isSkillListHidden(_entry: TPanel): boolean {
    return false;
  }

  /**
   * skill選択の判定へ渡す中止の合図。送信の取り消しに加え、省リソースへの切り替えでも止まる。
   * 切り替えで止めたときは送信を取り消さず、skillを推薦せずに進む。
   */
  protected skillJudgingSignal(entry: TPanel, sending: AbortSignal): AbortSignal {
    const judging = new AbortController();
    entry.skillJudging = judging;
    // 前の送信を待つ間に切り替わっていたら、判定を始めない
    if (this.isLowResourceChat(entry) && !this.isSkillListHidden(entry)) judging.abort();
    return AbortSignal.any([sending, judging.signal]);
  }

  private lowResourceKey(entry: TPanel): string | undefined {
    // 復元や分岐の直後はCLIからIDが届いておらず、一覧のキーだけが分かる
    const id =
      entry.session.threadId ?? [...this.panels].find(([, candidate]) => candidate === entry)?.[0];
    return id === undefined ? undefined : pinKeyFor({ provider: this.favoriteProvider, id });
  }

  /** 次の送信に付く任意指示の表示（Issue #2340）。 */
  protected requestInstructionView(entry: TPanel): RequestInstructionView {
    return describeRequestInstructions(
      entry.requestInstructions ?? {},
      readRequestInstructionConfigs(),
    );
  }

  private postRequestInstructions(entry: TPanel): void {
    void entry.panel?.webview.postMessage({
      type: 'requestInstructions',
      view: this.requestInstructionView(entry),
    });
  }

  /**
   * 手動の発言へ任意指示を連結する（Issue #2340）。依頼単位の指定は入力欄からの発言だけが使い切り、
   * 一覧など外からの送信は設定に従う。
   */
  protected composeRequest(entry: TPanel, text: string, isFromComposer: boolean): ComposedRequest {
    // 画像だけの送信と`/compact`などは依頼ではないので、指定を次の依頼まで残す
    const usesOverrides = isFromComposer && text.trim() !== '' && !isCliCommand(text);
    const taken = (usesOverrides ? entry.requestInstructions : undefined) ?? {};
    const sent = appendRequestInstructions(text, taken, readRequestInstructionConfigs());
    if (usesOverrides) {
      delete entry.requestInstructions;
      this.postRequestInstructions(entry);
    }
    return {
      sent,
      restore: () => this.restoreRequest(entry, taken),
      noteQueued: (prompt, original) => {
        const { queued } = entry.session.getState();
        const id = queued.filter((item) => item.text === prompt).at(-1)?.id;
        if (id === undefined) return;
        // 送信中の項目は、失敗すると同じidで待ち行列へ戻る。今の行列に無くても控えは残す
        entry.queuedRequests = [
          ...(entry.queuedRequests ?? []),
          { id, original, overrides: taken },
        ].slice(-MAX_QUEUED_REQUESTS);
      },
    };
  }

  private restoreRequest(entry: TPanel, taken: RequestInstructionOverrides): void {
    if (entry.disposed) return;
    entry.requestInstructions = restoreRequestInstructions(entry.requestInstructions ?? {}, taken);
    this.postRequestInstructions(entry);
  }

  /** 待ち行列から取り出した発言を、指示を連結する前の本文と指定に分けて入力欄へ戻す。 */
  protected restorePoppedRequest(entry: TPanel, popped: QueuedMessage): void {
    const request = entry.queuedRequests?.find(({ id }) => id === popped.id);
    this.restoreQueuedText(entry, request?.original ?? popped.text);
    if (request !== undefined) this.restoreRequest(entry, request.overrides);
  }

  /** 省リソースを切り替え、ONなら動いている任意の補助処理も止める。 */
  protected setLowResource(entry: TPanel, enabled: boolean): void {
    entry.isLowResource = enabled;
    entry.lowResourceSavedKey = undefined;
    if (enabled) {
      entry.endSummary?.cancel('省リソースを有効にしたため');
      entry.sessionPurpose?.cancel();
      entry.autoNameTarget?.cancel();
      if (!this.isSkillListHidden(entry)) entry.skillJudging?.abort();
      this.clearOrdinaryCloseHint(entry);
    }
    this.saveLowResource(entry);
    this.postLowResource(entry);
  }

  /**
   * 画面で選んだ値を、今の会話のIDで保存する。IDが未定なら、決まった後のターン完了時に保存する。
   * 保存済みの会話へは書かない。別のウィンドウで切り替えた値を、ターンのたびに戻さないため。
   */
  protected saveLowResource(entry: TPanel): void {
    const key = this.lowResourceKey(entry);
    if (
      key === undefined ||
      entry.isLowResource === undefined ||
      entry.lowResourceSavedKey === key
    ) {
      return;
    }
    entry.lowResourceSavedKey = key;
    const enabled = entry.isLowResource;
    this.storeLowResource(key, enabled, () => {
      // 次のターンの完了時に書き直す。その間に選び直した値や別の会話の印は消さない
      if (entry.lowResourceSavedKey === key && entry.isLowResource === enabled) {
        entry.lowResourceSavedKey = undefined;
      }
    });
  }

  /** 元の会話の省リソースを、続きとして開く別のID（分岐先）へ持ち越す。タブを開く前に呼ぶ。 */
  protected inheritLowResource(sourceId: string, successorId: string): void {
    const source = this.panels.get(sourceId);
    const isLowResource =
      source === undefined
        ? this.lowResourceSessions?.has(
            pinKeyFor({ provider: this.favoriteProvider, id: sourceId }),
          ) === true
        : this.isLowResourceChat(source);
    if (isLowResource) {
      this.storeLowResource(pinKeyFor({ provider: this.favoriteProvider, id: successorId }), true);
    }
  }

  private storeLowResource(key: string, enabled: boolean, onFailed?: () => void): void {
    this.lowResourceSessions?.set(key, enabled).catch((error: unknown) => {
      onFailed?.();
      void vscode.window.showErrorMessage(
        `省リソースの設定を保存できませんでした: ${String(error)}`,
      );
    });
  }

  /** 省リソースの会話での、補助処理ごとの実際の扱い。状態行の表示に使う。 */
  private auxiliaryStatuses(entry: TPanel): Record<OptionalAuxiliary, AuxiliaryStatus> {
    const statusOf = (isConfigured: boolean): AuxiliaryStatus => (isConfigured ? 'stopped' : 'off');
    const isCloud = this.conversationInferenceOf(entry) !== 'local';
    const canRun = isCloud && !entry.taskManaged;
    const canUseReflex = isCloud && this.reflexEnabledFor(entry);
    const selectsSkill = readSkillSelectConfig(canUseReflex).enabled;
    return {
      autoName: statusOf(canRun && readSessionAutoNameEnabled()),
      endSummary: statusOf(canRun && readChatEndSummaryConfig().enabled),
      sessionPurpose: statusOf(canRun && readSessionPurposeConfig().enabled),
      skillSelect: selectsSkill && this.isSkillListHidden(entry) ? 'kept' : statusOf(selectsSkill),
      taskProfile: statusOf(this.taskProfileApplies(entry)),
      closeHint: statusOf(!entry.taskManaged && readAnswererJudgeConfig(canUseReflex).enabled),
    };
  }

  protected postLowResource(entry: TPanel): void {
    const enabled = this.isLowResourceChat(entry);
    void entry.panel?.webview.postMessage({
      type: 'lowResource',
      enabled,
      text: enabled ? describeLowResource(this.auxiliaryStatuses(entry)) : '',
    });
  }

  /** 補助処理の設定が変わったときに、省リソースの会話の状態行を描き直す。 */
  refreshLowResource(): void {
    for (const entry of this.allPanels()) this.postLowResource(entry);
  }

  /** 任意指示の設定が変わったときに、次の送信に付く指示の表示を直す（Issue #2340）。 */
  refreshRequestInstructions(): void {
    for (const entry of this.allPanels()) this.postRequestInstructions(entry);
  }

  refreshTaskProfile(): void {
    for (const entry of this.allPanels()) this.postTaskProfile(entry);
  }

  refreshSkillConfirmation(): void {
    for (const entry of this.allPanels()) this.postSkillConfirmation(entry);
  }

  /**
   * タブ単位の上書きを持つタブ（工程セッション）のReflexボタンは、そのタブの上書きだけを
   * 反転し、表示も描き直す（Issue #1714）。グローバル設定を反転しても上書きが優先され、
   * ボタンの表示とタブの実際の状態が食い違うため。上書きが無いタブでは何もせず`false`を
   * 返すので、呼び出し側でグローバル設定を反転する。
   */
  protected toggleReflexOverride(entry: TPanel): boolean {
    if (entry.reflexOverride === undefined) {
      return false;
    }
    entry.reflexOverride = !entry.reflexOverride;
    void entry.panel?.webview.postMessage({ type: 'reflex', enabled: entry.reflexOverride });
    return true;
  }

  /** 入力欄を閉じたタブへの操作なら案内を出して`true`を返す。コマンド経由の入口で使う。 */
  protected rejectIfInputLocked(entry: TPanel): boolean {
    const reason = entry.inputLock ? INPUT_LOCKED_MESSAGE : this.takeoverRefusal(entry);
    if (reason === undefined) {
      return false;
    }
    void vscode.window.showInformationMessage(reason);
    return true;
  }

  private async promptLockedInstruction(entry: TPanel): Promise<void> {
    const text = await vscode.window.showInputBox({
      title: `${entry.title}: Orchestrator経由で指示`,
      prompt:
        'Issueセッションへ渡す指示。次の指示の頭に添えて届けます（実行中のターンには割り込みません）',
      ignoreFocusOut: true,
      validateInput: (value) =>
        value.trim() === '' || value.length > MAX_LOCKED_INSTRUCTION_LENGTH
          ? `1〜${String(MAX_LOCKED_INSTRUCTION_LENGTH)}文字で入力してください`
          : undefined,
    });
    if (text === undefined || text.trim() === '' || text.length > MAX_LOCKED_INSTRUCTION_LENGTH) {
      return;
    }
    if (this.emitLockedAction(entry, { kind: 'instruct', text })) {
      void vscode.window.showInformationMessage(
        `${entry.title}への指示を受け付けました。次の指示の頭に添えて届けます`,
      );
    }
  }

  private async confirmLockedStop(entry: TPanel): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
      `${entry.title}を停止しますか？ worktreeとブランチは残り、後で再実行できます。`,
      { modal: true },
      '停止する',
    );
    if (choice === '停止する') {
      this.emitLockedAction(entry, { kind: 'stop' });
    }
  }

  /** タブの操作をロードマップ実行へ渡す。渡し先が無ければ案内を出して`false`。 */
  private emitLockedAction(entry: TPanel, action: LockedTabAction): boolean {
    if (entry.disposed) {
      return false;
    }
    if (entry.lockedActionListeners.length === 0) {
      void vscode.window.showWarningMessage(
        'このセッションはロードマップ実行から外れています。Kanbanから操作してください',
      );
      return false;
    }
    for (const listener of entry.lockedActionListeners) {
      listener(action);
    }
    return true;
  }

  /**
   * パネルを表に出す。既にタブがあれば `reveal`、閉じていれば作り直す
   * （design.md §16.10の4「reveal()でパネルを作り直し、ChatStateから会話を描き直す」）。
   * 会話の再描画は、webview起動時の `ready` 通知への応答（`postState`）に任せる。
   */
  protected showPanel(
    entry: TPanel,
    preserveFocus: boolean,
    targetViewColumn?: vscode.ViewColumn,
  ): void {
    if (entry.disposed) {
      return;
    }
    if (entry.panel !== undefined) {
      entry.panel.reveal(undefined, preserveFocus);
      if (!preserveFocus) {
        this.active = entry;
        this.activeSequence = nextActivePanelSequence();
      }
      return;
    }
    if (!preserveFocus) {
      this.attachPanel(entry, this.createWebviewPanel(entry, false, targetViewColumn));
      return;
    }
    // 背面で開くタブが人の見ていたタブを隠さないよう、作成直後に表示し直す（Issue #1699）
    const plan = planBackgroundOpen(targetViewColumn);
    const previousActive = this.active;
    const previousActiveSequence = this.activeSequence;
    this.attachPanel(entry, this.createWebviewPanel(entry, true, plan.viewColumn));
    if (plan.restore === undefined) {
      return;
    }
    // 作成直後はグループの表示中タブになり`panel.active`が立つことがあるが、人が見ているのは
    // 表示し直すタブの方。`attachPanel`が移した`active`を戻す
    this.active = previousActive;
    this.activeSequence = previousActiveSequence;
    plan.restore().then(undefined, (e: unknown) => {
      this.warnBackgroundTabRestoreFailed(
        `背面で開いたタブの裏になったタブを表示し直せませんでした: ${e instanceof Error ? e.message : String(e)}`,
      );
    });
  }

  /** `showPanel`が見ていたタブを表示し直せなかったときの記録。 */
  protected abstract warnBackgroundTabRestoreFailed(message: string): void;

  /**
   * 実際のパネルへ表示を結び付け、イベントを配線する。
   *
   * `panel.webview.options`（`enableScripts`等）はここで入れ直すが、`enableFindWidget`
   * （design.md §14.48、issue #287）は`WebviewPanel.options`側の値で読み取り専用のため、
   * ここから再設定する手段が無い。`restorePanel`経由（タブ復元）で渡ってくるパネルは
   * VSCode本体が新規に構築したもので、`enableFindWidget`を含む`WebviewPanelOptions`は
   * 生成時にしか指定できない。
   */
  protected attachPanel(entry: TPanel, panel: vscode.WebviewPanel): void {
    entry.panel = panel;
    entry.notifyUnread = this.unreadNotifications?.bind(
      panel,
      this.favoriteProvider,
      entry.cwd ?? 'workspace',
      () => entry.session.threadId,
    );
    trackWebviewInputFocus(panel);
    trackChatPanel(panel);
    if (panel.visible) {
      entry.lastKnownViewColumn = panel.viewColumn;
    }
    panel.title = entry.title;
    panel.webview.options = { enableScripts: true };
    entry.webviewReady = false;
    panel.webview.html = this.renderPanelHtml(entry, panel);
    const onMessage = panel.webview.onDidReceiveMessage((message: unknown) =>
      this.receiveWebviewMessage(entry, message),
    );
    let wasVisible = panel.visible;
    const onViewState = panel.onDidChangeViewState(() => {
      const becameVisible = !wasVisible && panel.visible;
      wasVisible = panel.visible;
      if (panel.visible) {
        entry.lastKnownViewColumn = panel.viewColumn;
        this.flushPendingComposerText(entry);
        // 通知から移動中は該当行の表示を待つ。通常のタブ切替は従来どおり。
        if (becameVisible && !this.unreadNotifications?.moving(panel)) {
          this.unreadNotifications?.clear(panel);
          this.markReplyRead(entry);
        }
      } else if (this.releasesHiddenWebview(entry)) {
        entry.webviewReady = false;
        entry.sentItems = undefined;
      }
      if (panel.active) {
        this.active = entry;
        this.activeSequence = nextActivePanelSequence();
      }
    });
    const onDispose = panel.onDidDispose(() => {
      entry.notifyUnread = undefined;
      entry.panel = undefined;
      if (entry.displayOnly === true) {
        // 預かっていた表示専用のタブ（Issue #1775）は、人が閉じたら預かりも終える
        this.teardown(entry);
        return;
      }
      if (!entry.taskManaged) {
        // 人が手で開いた画面は、これまで通りタブを閉じたらセッションも終わる
        this.teardown(entry);
        return;
      }
      if (this.active === entry) {
        this.active = undefined;
      }
    });
    entry.panelSubscriptions = [onMessage, onViewState, onDispose];
    // showPanelのreveal分岐（既存タブ）はpreserveFocusを見てactiveを更新するのに、
    // 新規作成のこの分岐だけ無条件にactiveを奪っていた（レビュー指摘: critical 2）。
    // タスクは必ずpreserveFocus: trueで背面に開く（design.md §16.10の2）ため、
    // 無条件のままだと背面のタスクが「名前変更」等の対象を奪ってしまう。
    // 実際にフォーカスが当たっているか（panel.active）を見て決める
    if (panel.active) {
      this.active = entry;
      this.activeSequence = nextActivePanelSequence();
    }
  }

  /**
   * VS Codeが復元したタブのうち、オーケストレータモードの会話として表示専用で預かるものか
   * （Issue #1775）。`extension.ts`がrunの記録を引く判定を入れる。既定は預からない
   * （`isTaskManagedThread`に当たるタブは今までどおり閉じる）。
   */
  holdsRestoredTaskPanel: (sessionId: string) => boolean = () => false;

  /**
   * 復元したタブを表示専用で預かる（Issue #1775）。CLIは起動しない。会話の読み込みは
   * 呼び出し側が`entry.session`へ行う。タブ名はVS Codeが復元したタブ名をそのまま使う。
   */
  protected holdRestoredTaskPanel(
    entry: TPanel,
    sessionId: string,
    panel: vscode.WebviewPanel,
  ): void {
    entry.displayOnly = true;
    entry.inputLock = true;
    entry.autoHandoffDisabled = true;
    this.attachPanel(entry, panel);
    this.panels.set(sessionId, entry);
    this.panelsChanged.fire();
  }

  /**
   * 表示専用で預かっているタブのうち、`sessionIds`のものを閉じる（`TaskSessionHost`。
   * Issue #2225）。操作できるタブは閉じない。
   */
  closeHeldTaskPanels(sessionIds: readonly string[]): void {
    for (const id of sessionIds) {
      const held = this.panels.get(id);
      if (held?.displayOnly === true) {
        held.panel?.dispose();
      }
    }
  }

  /**
   * `openTaskSession`が引き取る表示専用のタブ（Issue #1775）。同じ会話を開き直す
   * `resume.sessionId`を先に、次に`adoptPanelOf`の新しい方（末尾）から探す。
   * `panels`の同じキーを新しいentryへ差し替える前に呼ぶ。
   */
  protected findHeldTaskPanel(input: TaskSessionInput): TPanel | undefined {
    const candidates = [
      ...(input.resume === undefined ? [] : [input.resume.sessionId]),
      ...[...(input.adoptPanelOf ?? [])].reverse(),
    ];
    for (const id of candidates) {
      const held = this.panels.get(id);
      if (held?.displayOnly === true && held.panel !== undefined) {
        return held;
      }
    }
    return undefined;
  }

  /**
   * 預かっていた表示専用のタブのパネルを、`openTaskSession`が開いたセッションへ付け替える
   * （Issue #1775）。預かっていた側はパネルを閉じずに片付ける。引き取った後は`TaskSession.open`が
   * 新しいタブを作らず、このパネルを前へ出す。
   */
  protected adoptHeldTaskPanel(held: TPanel | undefined, entry: TPanel): void {
    const panel = held?.panel;
    if (held === undefined || held === entry || held.disposed || panel === undefined) {
      return;
    }
    for (const subscription of held.panelSubscriptions ?? []) {
      subscription.dispose();
    }
    held.panelSubscriptions = [];
    held.panel = undefined;
    // 同じ会話を開き直す場合、呼び出し側が`panels`の同じキーを新しいentryへ差し替え済み。
    // `teardown`は預かっていたentryを指すキーだけを消す
    this.teardown(held);
    this.attachPanel(entry, panel);
  }

  /**
   * そのセッションの活動状態（issue #286、design.md §14.55）。
   *
   * 開いていなければ`undefined`（履歴ツリーの印に使う。タスク管理下のセッションは
   * タブを閉じても`panels`に残り続けるため、タブが閉じていても実行中のタスクは
   * `undefined`にならない）。
   */
  getActivityState(id: string): SessionActivityState | undefined {
    const entry = this.panels.get(id);
    return entry === undefined ? undefined : this.activityStateOf(entry);
  }

  /**
   * 1つの画面の活動状態。`ChatState`に現れない引き継ぎ確認待ち（Issue #1280）を含める。
   *
   * タブ名の印・履歴ツリー・統括ページが同じ判定を通るよう、状態を引く口をここへ揃える。
   */
  protected activityStateOf(entry: TPanel): SessionActivityState {
    return deriveSessionActivityState(
      entry.session.getState(),
      entry.pendingHandoff?.active === true,
    );
  }

  /**
   * 引き継ぎ確認の保留を作り、この画面の状態として公開する（Issue #1280）。
   *
   * 保留の有無が変わるたびにタブ名の印を付け直し、`onDidChangePanels`で統括ページと
   * 履歴ツリーを数え直させる。`onDidChangeState`は確認待ちの間`ChatState`が動かない
   * ため出ない（引き継ぎ元として残ったタブの印（Issue #1165）と同じ事情）。
   *
   * 音もここで鳴らす（Issue #1313）。引き継ぎが確定した後ではなく、確認で止まった
   * 時点が人に気付いてほしい瞬間であるため。手動の引き継ぎは利用者自身の操作なので
   * 鳴らさない（Issue #1246からの引き継ぎ）。
   */
  protected beginPendingHandoff(entry: TPanel, trigger: HandoffTrigger): PendingHandoffChoice {
    let wasActive = false;
    const pending = new PendingHandoffChoice(triggerLabel(trigger), () => {
      // 触るのは自分がこの画面の保留でいる間だけ。引き継ぎを続けて始めたとき（手動と
      // 自動が重なる等）に、先に始まった方の再判定や後始末が、後から始まった保留を
      // 追い出したり消したりしないようにする
      if (entry.pendingHandoff !== undefined && entry.pendingHandoff !== pending) {
        return;
      }
      const nowActive = pending.active;
      // 確認待ちが立ち上がった1回だけ鳴らす。「再判定」で提案が差し替わる間は保留が
      // 立ったままなので、ここは通らない（連打にならない）
      if (nowActive && !wasActive && trigger.kind !== 'manual') {
        playNotificationSound('handoff', entry.panel?.visible === true);
      }
      wasActive = nowActive;
      entry.pendingHandoff = nowActive ? pending : undefined;
      if (nowActive) {
        this.clearOrdinaryCloseHint(entry);
      }
      this.refreshPanelTitle(entry);
      entry.refreshCloseHint?.();
      this.panelsChanged.fire();
    });
    entry.pendingHandoff = pending;
    return pending;
  }

  protected setCloseHint(entry: TPanel, turnSeq: number | undefined, refresh: () => void): void {
    if (entry.closeHintTurnSeq === turnSeq) {
      return;
    }
    entry.closeHintTurnSeq = turnSeq;
    entry.refreshCloseHint = turnSeq === undefined ? undefined : refresh;
    refresh();
  }

  protected shouldShowCloseHint(entry: TPanel, state: ChatState): boolean {
    if (entry.closeHintTurnSeq === state.turnCompletionSeq) {
      return this.canShowCloseHint(entry, state);
    }
    const check = entry.ordinaryCloseHint;
    if (check?.ready !== true || check.seq !== state.turnCompletionSeq || !check.isOrdinaryChat()) {
      return false;
    }
    return (
      this.canShowCloseHint(entry, state) &&
      this.ordinaryCloseHintSettingsMatch(entry, check.threshold) &&
      ordinaryChatCloseHintMaterial(state, this.favoriteProvider) === check.material
    );
  }

  private hasFinishedChatWork(entry: TPanel, state: ChatState): boolean {
    if (
      state.successfulTurnSeq !== state.turnCompletionSeq ||
      state.turnId !== undefined ||
      state.restore !== undefined ||
      this.activityStateOf(entry) !== 'idle' ||
      state.turnFailed ||
      state.reviewing ||
      state.autoReply ||
      state.autoHandoffBackgroundWait ||
      entry.loop.running ||
      state.queued.length > 0 ||
      state.held.length > 0 ||
      state.todos.some((todo) => todo.status !== 'completed')
    ) {
      return false;
    }
    const latestPlan = [...state.items]
      .reverse()
      .find((item) => item.kind === 'plan' && item.id.startsWith('plan:'));
    return latestPlan === undefined || latestPlan.planCompleted === true;
  }

  private canShowCloseHint(entry: TPanel, state: ChatState): boolean {
    return (
      this.hasFinishedChatWork(entry, state) &&
      !state.items.some(
        (item) =>
          (item.kind === 'secondOpinion' && item.status === 'inProgress') ||
          item.interruptedWhileRunning === true ||
          // Claude Codeのこの2種類の台帳はチャット状態では追跡していない。
          (item.kind === 'mcpToolCall' &&
            (item.detail === 'TaskCreate' || item.detail === 'CronCreate')),
      )
    );
  }

  /** 生成した引き継ぎ文と人の依頼を分け、引き継ぎ先の初回回答も同じ報告に残す。 */
  protected prepareHandoffReport(
    destination: TPanel,
    prompt: string,
    requests: readonly string[] | undefined,
  ): void {
    if (!htmlReportEnabled()) return;
    const request = requests?.[0] ?? '';
    if (request.startsWith('[HTML報告の仕上げ]')) return;
    // 過去の依頼を送った時点の設定は復元できない。引き継ぎ文の識別だけに使う。
    destination.handoffHtmlReport = prompt.trim();
  }

  // 待機指示の送信は同期的に次の状態通知を発生させる。その前に終了分を切り離す。
  protected trackHtmlReportTurn(entry: TPanel, state: ChatState, turnFinished: boolean) {
    if (turnFinished) {
      const turn = entry.htmlReportTurn;
      entry.htmlReportTurn = undefined;
      return turn;
    }
    if (state.busy || state.turnId !== undefined) entry.htmlReportTurn ??= captureHtmlReportTurn();
    // turn/start失敗時は完了通知が来ない。開始済みのターンはidle通知では捨てない。
    else entry.htmlReportTurn = undefined;
    return entry.htmlReportTurn;
  }

  /** 成功を確定した応答だけを対象にする。履歴表示やidleへの遷移だけでは報告を作らない。 */
  protected observeHtmlReport(
    entry: TPanel,
    turnFinished: boolean,
    isTaskManagedThread: (id: string) => boolean,
    turn: BaseChatPanel['htmlReportTurn'],
  ): void {
    const pending = entry.pendingHtmlReport;
    if (!turnFinished && pending === undefined) return;
    const state = entry.session.getState();
    const sessionId = entry.session.threadId;
    const seq = state.turnCompletionSeq;
    // 自動継続中のストリーム通知では設定やタスク一覧を読み直さない。
    if (state.successfulTurnSeq !== seq) {
      if (turnFinished || !state.autoReply) entry.pendingHtmlReport = undefined;
      return;
    }
    if (
      entry.disposed ||
      entry.taskManaged ||
      entry.displayOnly ||
      entry.inputLock ||
      entry.loop.running ||
      sessionId === undefined ||
      state.turnFailed ||
      state.restore !== undefined ||
      !htmlReportEnabled() ||
      // 報告の仕上げは記録を外部のモデルへ渡す。ローカルの会話は記録の時点で外す（Issue #2422）
      this.conversationInferenceFor(sessionId) === 'local' ||
      this.takeoverRefusal(entry) !== undefined ||
      turn?.enabled() === false ||
      pending?.turn.enabled() === false ||
      isTaskManagedThread(sessionId)
    ) {
      entry.pendingHtmlReport = undefined;
      return;
    }
    if (turnFinished) {
      const user = [...state.items].reverse().find((item) => item.kind === 'userMessage');
      if (user === undefined || state.queued.length > 0 || state.held.length > 0) {
        entry.pendingHtmlReport = undefined;
        return;
      }
      entry.pendingHtmlReport = {
        seq,
        // 開始時の設定が分からない場合は依頼文を残さない。
        turn:
          state.autoReply && pending
            ? pending.turn
            : (turn ?? { ...captureHtmlReportTurn(), includeRequest: () => false }),
        requestId: state.autoReply && pending !== undefined ? pending.requestId : user.id,
      };
    }
    const candidate = entry.pendingHtmlReport;
    if (
      candidate === undefined ||
      candidate.seq !== seq ||
      !this.hasFinishedChatWork(entry, state) ||
      state.items.some((item) => item.kind === 'secondOpinion' && item.status === 'inProgress')
    ) {
      return;
    }
    entry.pendingHtmlReport = undefined;
    const user = state.items.find(
      (item) => item.kind === 'userMessage' && item.id === candidate.requestId,
    );
    if (user === undefined) return;
    // 申し送りの再掲や別セッションの連絡を人の指示として保存しない。
    const handoff = entry.handoffHtmlReport;
    entry.handoffHtmlReport = undefined;
    const inherited = handoff !== undefined && user.text.trim() === handoff;
    const request = inherited ? '' : screenRequestCandidates({ ...state, items: [user] }, [])[0];
    if (request?.trimStart().startsWith('[HTML報告の仕上げ]')) return;
    if (!inherited && !request && (user.text.trim() || !user.images?.length)) return;
    const codex = this.favoriteProvider === 'codex';
    const last = codex
      ? reportAnswer(
          state.items.filter(
            (item) =>
              item.kind === 'agentMessage' &&
              state.completedReportTurnId !== undefined &&
              item.turnId === state.completedReportTurnId,
          ),
        )
      : [...state.items]
          .reverse()
          .find((item) => item.kind === 'userMessage' || item.kind === 'agentMessage');
    if (last?.kind !== 'agentMessage') return;
    const response = (codex ? last.text : state.turnResultText).trimEnd();
    if (!response || !state.turnResultText.trim() || reportWaitsForReply(response)) return;
    reportChat({
      provider: this.favoriteProvider,
      sessionId,
      turnId: last.turnId ?? last.id,
      request: candidate.turn.includeRequest() ? (request ?? '') : '',
      response,
    });
  }

  protected observeOrdinaryCloseHint(
    entry: TPanel,
    turnFinished: boolean,
    isTaskManagedThread: (id: string) => boolean,
    executable: () => string,
    refresh: () => void,
    log: Logger,
  ): void {
    const previous = entry.ordinaryCloseHint;
    if (!turnFinished && previous === undefined) return;
    const threadId = entry.session.threadId;
    const isOrdinaryChat = (): boolean =>
      threadId !== undefined &&
      entry.session.threadId === threadId &&
      !entry.disposed &&
      !entry.taskManaged &&
      !entry.displayOnly &&
      !entry.inputLock &&
      !this.isLowResourceChat(entry) &&
      !isTaskManagedThread(threadId);
    if (!isOrdinaryChat()) {
      this.clearOrdinaryCloseHint(entry);
      return;
    }

    const state = entry.session.getState();
    const settings = readAnswererJudgeConfig(this.reflexEnabledFor(entry));
    const material =
      settings.enabled && this.canShowCloseHint(entry, state)
        ? ordinaryChatCloseHintMaterial(state, this.favoriteProvider)
        : undefined;
    if (
      previous?.seq === state.turnCompletionSeq &&
      previous.threshold === settings.threshold &&
      previous.material === material
    ) {
      return;
    }
    this.clearOrdinaryCloseHint(entry);
    if (!turnFinished || material === undefined) return;

    const seq = state.turnCompletionSeq;
    const abort = new AbortController();
    const check = {
      seq,
      material,
      abort,
      refresh,
      isOrdinaryChat,
      threshold: settings.threshold,
      ready: false,
    };
    entry.ordinaryCloseHint = check;
    const warn = (message: string): void => log.warn(message);
    // CLIパス取得時の同期例外も、判定の失敗と同じ経路で扱う。
    void Promise.resolve()
      .then(() =>
        abort.signal.aborted
          ? false
          : judgeOrdinaryChatCloseHint(
              reflexJudgeDeps(
                this.favoriteProvider,
                this.conversationInferenceOf(entry),
                executable(),
                warn,
                abort.signal,
              ),
              material,
              settings.threshold,
            ),
      )
      .then((complete) => {
        if (entry.disposed || entry.ordinaryCloseHint !== check || abort.signal.aborted) return;
        const current = entry.session.getState();
        if (
          !complete ||
          !check.isOrdinaryChat() ||
          !this.ordinaryCloseHintSettingsMatch(entry, check.threshold) ||
          current.turnCompletionSeq !== seq ||
          !this.canShowCloseHint(entry, current) ||
          ordinaryChatCloseHintMaterial(current, this.favoriteProvider) !== material
        ) {
          this.clearOrdinaryCloseHint(entry);
          return;
        }
        check.ready = true;
        refresh();
      })
      .catch(() => {
        if (entry.ordinaryCloseHint === check) {
          this.clearOrdinaryCloseHint(entry);
          warn('通常チャットの終了案内を判定できませんでした');
        }
      });
  }

  private clearOrdinaryCloseHint(entry: TPanel): void {
    const check = entry.ordinaryCloseHint;
    if (check === undefined) return;
    entry.ordinaryCloseHint = undefined;
    check.abort.abort();
    if (check.ready) check.refresh();
  }

  private ordinaryCloseHintSettingsMatch(entry: TPanel, threshold: number): boolean {
    const settings = readAnswererJudgeConfig(this.reflexEnabledFor(entry));
    return settings.enabled && settings.threshold === threshold;
  }

  protected cancelOrdinaryCloseHintOnSettingsChange(entry: TPanel): void {
    const check = entry.ordinaryCloseHint;
    if (check !== undefined && !this.ordinaryCloseHintSettingsMatch(entry, check.threshold)) {
      this.clearOrdinaryCloseHint(entry);
    }
  }

  /** タブ名の印を今の活動状態で付け直す（Issue #1280）。 */
  protected refreshPanelTitle(entry: TPanel): void {
    if (entry.panel !== undefined && !entry.disposed) {
      entry.panel.title = decoratePanelTitle(entry.title, this.activityStateOf(entry));
    }
  }

  /**
   * 承認待ちのセッション（issue #734・#755）。バッジの件数とステータスバーから開く先の
   * 両方がこれを母数にする。
   *
   * 母数は`getActivityState`と同じ`panels`にする（`allPanels()`ではない）。
   * `allPanels()`が追加で含むCodex側の`pendingStarts`は`thread/start`の応答待ちで、
   * まだセッションが無く承認要求も出ないため、含めても結果は変わらないが、
   * 履歴ツリーの印（`getActivityState`）と母数がずれる分だけ食い違いの元になる。
   */
  approvalPendingSessions(): Array<{ threadId: string; title: string }> {
    const pending: Array<{ threadId: string; title: string }> = [];
    for (const [threadId, entry] of this.panels) {
      if (deriveSessionActivityState(entry.session.getState()) === 'approvalPending') {
        pending.push({ threadId, title: entry.title });
      }
    }
    return pending;
  }

  /**
   * 開いているセッションを表に出す（issue #755）。ステータスバーから承認待ちの画面へ
   * 戻るのに使う。既に閉じられていれば何もせず`false`を返す。
   *
   * タブを閉じたタスク管理下のセッション（`panel === undefined`）も対象で、
   * `showPanel`がパネルを作り直す（design.md §16.10の4）。
   */
  revealSession(threadId: string): boolean {
    const entry = this.panels.get(threadId);
    if (entry === undefined || entry.disposed) {
      return false;
    }
    this.showPanel(entry, false);
    return true;
  }

  /**
   * Mission Controlから会話を閉じる（Issue #2149の1）。実行中のターンを止めてから、タブを
   * 閉じたときと同じ`teardown`を通す。確認は呼び出し側（Mission Control）が済ませている。
   *
   * `teardown`だけではCodexのターンは止まらない（app-serverは共有で、会話を閉じても
   * `turn/interrupt`を送らない）。止める処理は`stopTurnBeforeClose`がproviderごとに持つ。
   *
   * タスクの会話（オーケストレータ・ワークフローが管理）と入力欄を閉じたタブは閉じさせない。
   * 管理側が会話の続きを待っているため、外から止めると工程が宙に浮く。
   */
  async closeSession(threadId: string): Promise<SessionControlResult> {
    const entry = this.panels.get(threadId);
    if (entry === undefined || entry.disposed) {
      return { ok: false, error: 'この会話は既に閉じられています' };
    }
    if (entry.taskManaged || entry.inputLock) {
      return {
        ok: false,
        error: 'タスクの会話は閉じられません（管理しているタスク側で止めてください）',
      };
    }
    await this.stopTurnBeforeClose(entry);
    this.teardown(entry);
    return { ok: true };
  }

  /**
   * `closeSession`が`teardown`の前に呼ぶ、実行中のターンを止める処理。既定は何もしない
   * （Claude Codeは`teardown`の`session.dispose()`がCLIのプロセスを止める）。
   */
  protected async stopTurnBeforeClose(_entry: TPanel): Promise<void> {
    // 既定は何もしない
  }

  /** 会話がこのウィンドウで開いているか。 */
  hasOpenSession(threadId: string): boolean {
    const entry = this.panels.get(threadId);
    return entry !== undefined && !entry.disposed;
  }

  /**
   * セッション統括ページ（`sessionKanbanView.ts`）からの操作（Issue #1258）。
   *
   * 自ウィンドウのカードからも、別ウィンドウから要求ファイルで届いた分
   * （`extension.ts`の`SessionHubRequestWatcher`）からも、同じここを通す。
   *
   * 中断と送信は`dispatchMessage`（webviewの操作と同じ入口）へ流す。ループへの割り込み
   * 扱い・上限による自動再開の抑止・擬似コマンドの扱いは各サブクラスの`send` /
   * `interrupt`の分岐が持っているため、ここで作り直すと画面からの操作と挙動がずれる。
   */
  controlSession(threadId: string, action: SessionControlAction): SessionControlResult {
    // 結果の取得だけは会話の有無より先に見る（Issue #1261）。回答が返る前にタブが
    // 閉じても、投げた側は結果を読めるようにする（預かっているのはこの管理クラス）
    if (action.kind === 'sideQuestionResult') {
      const run = this.sideQuestions.get(action.sideQuestionId);
      return run === undefined
        ? { ok: false, error: 'この脇道の質問は見つかりませんでした' }
        : { ok: true, sideQuestion: toSideQuestionView(run) };
    }
    const entry = this.panels.get(threadId);
    if (entry === undefined || entry.disposed) {
      return { ok: false, error: 'この会話は既に閉じられています' };
    }
    // 入力欄を閉じたタブ（Issue #1465 分割案6b）は、統括ページからも開くことしか許さない
    // ただし承認・質問への応答は、タブ側（`LOCKED_TAB_MESSAGE_TYPES`）と同じく通す。捨てると
    // ロードマップ実行のセッションが止まったままになる（Issue #2135）
    if (entry.inputLock && !LOCKED_TAB_HUB_ACTIONS.has(action.kind)) {
      return { ok: false, error: INPUT_LOCKED_MESSAGE };
    }
    const refusal = this.takeoverRefusal(entry);
    if (refusal !== undefined && TAKEOVER_REFUSED_HUB_ACTIONS.has(action.kind)) {
      return { ok: false, error: refusal };
    }
    const restore = entry.session.getState().restore;
    if (
      restore !== undefined &&
      (action.kind === 'send' || action.kind === 'sendWithAttachments')
    ) {
      return {
        ok: false,
        error: restore.state === 'loading' ? LOADING_MESSAGE : NOT_LOADED_MESSAGE,
      };
    }
    switch (action.kind) {
      case 'open':
        this.showPanel(entry, false);
        void expandEditorGroup();
        return { ok: true };
      case 'interrupt':
        this.dispatchMessage(entry, { type: 'interrupt' });
        return { ok: true };
      case 'send':
        if (action.text.trim() === '') {
          return { ok: false, error: '送る内容がありません' };
        }
        // 同じ送信IDは1通しか送らない（停止応答や再送が重なっても二重にしない。Issue #2400）
        if (!this.sendOnceRegistry.claim(action.sendId)) {
          return { ok: true };
        }
        this.dispatchMessage(entry, {
          type: 'send',
          text: action.text,
          fromUser: action.fromUser === true,
          ...(action.interrupt === true ? { interrupt: true } : {}),
        });
        return { ok: true };
      case 'pauseLoop':
        if (!entry.loop.running || entry.loop.isPaused) {
          return { ok: false, error: '一時停止できるループが走っていません' };
        }
        entry.loop.pause();
        return { ok: true };
      case 'resumeLoop':
        if (!entry.loop.running || !entry.loop.isPaused) {
          return { ok: false, error: '再開できる一時停止中のループがありません' };
        }
        entry.loop.resume();
        return { ok: true };
      case 'sideQuestion': {
        // 他の会話の`ask_session`も同じ操作で届き、回答はその会話のモデルへ渡る。見分けられないため
        // 統括ページからの質問も断る（会話のタブからは質問できる。Issue #2422）
        const localRefusal = this.localTransferRefusal(entry, 'sideQuestion');
        if (localRefusal !== undefined) {
          return { ok: false, error: localRefusal };
        }
        const question = action.text.trim();
        if (question === '') {
          return { ok: false, error: '質問の内容がありません' };
        }
        if (question.length > MAX_SIDE_QUESTION_CHARS) {
          return { ok: false, error: '質問が長すぎます（会話のタブから送ってください）' };
        }
        // 同じ会話へ重ねて投げさせない。1件ごとにCodexはforkスレッド、Claude Codeは
        // 制御要求を1本使うため、連打でいくらでも並行に走らせられる形にしない
        if (this.hasRunningSideQuestion(threadId)) {
          return { ok: false, error: 'この会話は前の脇道の質問の回答待ちです' };
        }
        return {
          ok: true,
          sideQuestion: toSideQuestionView(this.beginSideQuestionRun(entry, question)),
        };
      }
      case 'sessionPurpose':
        this.startSessionPurpose(entry);
        return { ok: true };
      case 'approvalDetail':
        return { ok: true, approvals: describePendingApprovals(entry.session.getState()) };
      case 'recentTurns': {
        const now = Date.now();
        const timeline = entry.toolTimeline;
        const checkpoints = entry.checkpoints;
        const page = readTurnPage(
          entry.session.getState(),
          action.limit,
          action.before,
          (item) => toolTimingOf(timeline, item, now),
          checkpoints === undefined ? undefined : (item) => checkpoints.viewFor(item.id, now),
        );
        return {
          ok: true,
          turns: page.turns,
          capturedAt: Date.now(),
          turnStart: page.start,
          turnTotal: page.total,
        };
      }
      case 'approvalDecision': {
        const state = entry.session.getState();
        // 取り寄せてから押すまでの間に、タブ側やTUIで解決されていることがある。
        // 残っている要求だけを対象にし、消えていれば失敗として返す（黙って握りつぶさない）
        const approval = state.approvals.find(
          (a) => String(a.requestId) === action.approvalRequestId,
        );
        if (approval === undefined) {
          return { ok: false, error: 'この承認要求は既に解決されています' };
        }
        // AskUserQuestionは拒否だけを通す（承認では選んだ答えを運べない）。答えは`answerQuestion`で送る
        if (approval.kind === 'askUserQuestion' && action.decision !== 'decline') {
          return { ok: false, error: '選択肢を選んで回答してください' };
        }
        this.resolveApproval(entry, approval.requestId, action.decision);
        return { ok: true };
      }
      case 'answerQuestion':
        return this.answerQuestionFromHub(entry, action.pendingRequestId, action.answers);
      case 'answerPrompt':
        return this.answerPromptFromHub(entry, action.pendingRequestId, action.submission);
      case 'answerTaskRunQuestion':
        return { ok: false, error: 'task runの質問は会話への操作として扱えません' };
      case 'handoffDetail': {
        const handoff = entry.pendingHandoff?.detail();
        return handoff === undefined
          ? { ok: false, error: 'この会話は引き継ぎの確認待ちではありません' }
          : { ok: true, handoff };
      }
      case 'handoffDecision': {
        const pending = entry.pendingHandoff;
        if (pending === undefined) {
          return { ok: false, error: 'この引き継ぎ確認は既に解決されています' };
        }
        const settings =
          action.model === undefined
            ? undefined
            : { model: action.model, effort: action.effort ?? '' };
        return pending.decide(action.handoffRequestId, action.decision, settings);
      }
      case 'sendWithAttachments':
        return this.sendWithAttachmentsFromHub(entry, action.text, action.attachments);
      case 'queuedMessages':
        return {
          ok: true,
          queued: entry.session
            .getState()
            .queued.map((q) => toQueuedView(q.id ?? '', q.text, q.attachments)),
        };
      case 'cancelQueued': {
        // 取り寄せてから押すまでにキューが進んでいても、idで同じ項目を探す。見つからなければ断る
        const list = entry.session.getState().queued;
        const hinted = list[action.index];
        const at =
          hinted !== undefined && hinted.id === action.queuedId
            ? action.index
            : list.findIndex((q) => q.id === action.queuedId);
        if (action.queuedId === '' || at < 0) {
          return { ok: false, error: 'この指示は既に送られたか、取り消されています' };
        }
        this.dispatchMessage(entry, { type: 'cancelQueued', index: at });
        return { ok: true };
      }
      case 'fileCandidates':
      case 'commandCandidates':
      case 'capabilities':
      case 'childHistory':
        // 候補の取り寄せは非同期（ファイルの走査・CLIへの問い合わせ）。`controlSessionAsync`が扱う
        return { ok: false, error: 'この操作は候補の取り寄せ口から呼んでください' };
      case 'sessionSettings':
        return { ok: true, settings: this.sharedSettingsOf(entry) };
      case 'changeSetting':
        // 全承認の同意ダイアログを待つため非同期。`controlSessionAsync`が扱う
        return { ok: false, error: 'この操作は設定変更の口から呼んでください' };
      case 'pin':
      case 'unpin':
        // 履歴の印は会話に属さない。`extension.ts`が要求元のウィンドウで済ませる
        return { ok: false, error: 'ピン留めは会話への操作として扱えません' };
      case 'markRead':
        if (entry.panel) this.unreadNotifications?.clear(entry.panel, (row) => row.kind === 'item');
        this.markReplyRead(entry);
        return { ok: true };
      case 'rename':
      case 'fork':
      case 'clear':
      case 'handoff':
      case 'rewindPreview':
      case 'rewind':
        // 保存・分岐・CLIへの問い合わせを待つため非同期。`controlSessionAsync`が扱う
        return { ok: false, error: 'この操作はセッション操作の口から呼んでください' };
    }
  }

  /**
   * `controlSession`の非同期版（Issue #2158、#2159）。候補の取り寄せ（`fileCandidates` /
   * `commandCandidates`）と設定の変更（`changeSetting`）をここで扱い、ほかは`controlSession`へ回す。
   */
  async controlSessionAsync(
    threadId: string,
    action: SessionControlAction,
  ): Promise<SessionControlResult> {
    if (
      action.kind !== 'fileCandidates' &&
      action.kind !== 'commandCandidates' &&
      action.kind !== 'capabilities' &&
      action.kind !== 'childHistory' &&
      action.kind !== 'changeSetting' &&
      !ASYNC_SESSION_OPS.has(action.kind)
    ) {
      return this.controlSession(threadId, action);
    }
    // 読み取りだけなので、入力欄を閉じた会話（`inputLock`）でも通す。照合は中で行う（Issue #2438）
    if (action.kind === 'childHistory') {
      return this.childHistoryFromHub(threadId, action);
    }
    const entry = this.panels.get(threadId);
    if (entry === undefined || entry.disposed) {
      return { ok: false, error: 'この会話は既に閉じられています' };
    }
    if (entry.inputLock) {
      return { ok: false, error: INPUT_LOCKED_MESSAGE };
    }
    const refusal = this.takeoverRefusal(entry);
    if (refusal !== undefined && TAKEOVER_REFUSED_HUB_ACTIONS.has(action.kind)) {
      return { ok: false, error: refusal };
    }
    if (action.kind === 'changeSetting') {
      return this.changeSettingFromHub(entry, action.change);
    }
    if (ASYNC_SESSION_OPS.has(action.kind)) {
      try {
        return await this.sessionOpFromHub(entry, action);
      } catch (e: unknown) {
        return {
          ok: false,
          error: `操作に失敗しました: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
    }
    if (action.kind === 'capabilities') {
      try {
        return {
          ok: true,
          capabilities: sanitizeCapabilitiesView(await this.capabilitiesOf(entry)),
        };
      } catch (e: unknown) {
        return {
          ok: false,
          error: `使えるスキル・ツールを取り寄せられませんでした: ${sanitizeCapabilityReason(e instanceof Error ? e.message : String(e))}`,
        };
      }
    }
    try {
      if (action.kind === 'fileCandidates') {
        return { ok: true, files: await this.listFileCandidates(entry, action.query) };
      }
      return { ok: true, commands: await this.listSlashCommands(entry) };
    } catch (e: unknown) {
      return { ok: false, error: `候補を取り寄せられませんでした: ${String(e)}` };
    }
  }

  /**
   * 子（subagent）の会話の全文を1ページ読む（Issue #2438）。
   *
   * 画面から届いた子IDだけでは読まない。会話が開いていて、親の会話の項目が指す子だけを通し、
   * 読み取りの後にも同じ照合をやり直す（読んでいる間に会話が閉じたときに本文を返さない）。
   * 失敗の理由は定型文で、本文・パス・例外の生の文は載せない。
   */
  private async childHistoryFromHub(
    threadId: string,
    action: Extract<SessionControlAction, { kind: 'childHistory' }>,
  ): Promise<SessionControlResult> {
    const childId = parseTurnId(action.childId);
    const cursor = action.cursor === undefined ? undefined : parseTurnId(action.cursor);
    if (childId === undefined || (action.cursor !== undefined && cursor === undefined)) {
      return { ok: true, childHistory: childHistoryFailure('denied') };
    }
    const entry = this.panels.get(threadId);
    if (entry === undefined || entry.disposed || this.parentViewOf(entry, childId) === undefined) {
      return { ok: true, childHistory: childHistoryFailure('denied') };
    }
    let read: ChildItemsRead;
    try {
      read = await this.readChildItems(entry, childId);
    } catch {
      read = { ok: false, code: 'failed' };
    }
    // 読んでいる間に会話が閉じられたり、子が親の項目から外れたりしていないか確かめ直す
    const parent =
      this.panels.get(threadId) === entry && !entry.disposed
        ? this.parentViewOf(entry, childId)
        : undefined;
    if (parent === undefined) {
      return { ok: true, childHistory: childHistoryFailure('denied') };
    }
    const childHistory: ChildHistoryResult = read.ok
      ? childHistoryPage(read.items, cursor, action.limit, parent)
      : childHistoryFailure(read.code);
    return { ok: true, childHistory };
  }

  /**
   * 親の会話の項目から、この子についての材料を集める。親の項目が子を指していなければ`undefined`
   * （=読ませない）。`rootTexts`は子を起動した項目の本文、`itemIds`は親の項目のid。
   */
  private parentViewOf(entry: TPanel, childId: string): ChildParentView | undefined {
    const items = entry.session.getState().items;
    const rootTexts: string[] = [];
    let found = false;
    for (const item of items) {
      const refs = childRefsOf(item);
      if (refs === undefined) {
        continue;
      }
      for (const ref of refs) {
        if (ref.id !== childId) {
          continue;
        }
        found = true;
        // Codexの項目の本文には、ほかの子の報告や状態の文字も入る。この子の報告だけを材料にする
        const reported =
          item.agents === undefined
            ? item.text
            : item.agents.find((agent) => agent.threadId === childId)?.message;
        if (ref.root === true && reported !== undefined && reported !== '') {
          rootTexts.push(reported);
        }
      }
    }
    return found ? { itemIds: new Set(items.map((item) => item.id)), rootTexts } : undefined;
  }

  /**
   * Mission Controlからの設定変更（Issue #2159）。model・effortは今の候補にある値だけを通し、
   * 適用はタブの設定行と同じ経路（各サブクラスの`applySessionSetting`）へ回す。
   * 応答には変更後の設定を載せる（取り消し・作業中で変わらなかったことも画面が読み取れる）。
   */
  private async changeSettingFromHub(
    entry: TPanel,
    change: SessionSettingChange,
  ): Promise<SessionControlResult> {
    const before = this.sharedSettingsOf(entry);
    const rejected = rejectSettingChange(before, change);
    if (rejected !== undefined) {
      return { ok: false, error: rejected, settings: before };
    }
    if (change.setting === 'compactThreshold') {
      this.setCompactThreshold(entry, change.value ?? undefined);
      return { ok: true, settings: this.sharedSettingsOf(entry) };
    }
    try {
      const error =
        change.setting === 'autoModel'
          ? await this.changeAutoModel(entry, change.value)
          : await this.applySessionSetting(entry, change);
      const settings = this.sharedSettingsOf(entry);
      return error === undefined ? { ok: true, settings } : { ok: false, error, settings };
    } catch (e: unknown) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        settings: this.sharedSettingsOf(entry),
      };
    }
  }

  /** モデルの自動選択を有効にするか解除する（Issue #2426）。できなければ理由を返す。 */
  private async changeAutoModel(
    entry: TPanel,
    request: AutoModelRequest | null,
  ): Promise<string | undefined> {
    const runner = this.autoModelOf(entry);
    if (runner === undefined) {
      return 'この会話ではモデルを自動で選べません';
    }
    return request === null
      ? runner.disable('設定欄で解除されたため')
      : runner.enable(request.light, request.heavy, request.amount);
  }

  /** CLIごとの設定に、両CLI共通の自動圧縮のしきい値（Issue #2417）と自動選択（Issue #2426）を足す。 */
  private sharedSettingsOf(entry: TPanel): SessionSettingsDetail {
    const compaction = this.compactionOf(entry);
    const decision = configureCompaction({
      thresholdPercent: compaction.thresholdPercent,
      usage: entry.session.getState().context,
      turnId: compaction.completedTurns,
      latch: compaction.latch,
      // 表示のための判定なので要求はさせない
      busy: true,
      backgroundRunning: false,
      handoffStarted: false,
    });
    return {
      ...this.sessionSettingsOf(entry),
      autoModel: this.autoModelOf(entry)?.view(),
      compaction: {
        thresholdPercent: compaction.thresholdPercent,
        usedPercent: decision.usedPercent,
        nativePercent: decision.nativePercent,
        effective: decision.effective,
        lastFailure: compaction.lastFailure,
      },
    };
  }

  private compactionOf(entry: TPanel): PanelCompaction {
    entry.compaction ??= initialPanelCompaction();
    return entry.compaction;
  }

  /** しきい値を変える。外したとき・変えたときは抑止も消す（Issue #2417）。 */
  private setCompactThreshold(entry: TPanel, thresholdPercent: number | undefined): void {
    entry.compaction = withThreshold(this.compactionOf(entry), thresholdPercent);
  }

  /**
   * ターン後にしきい値を見て、越えていれば圧縮を1回だけ要求する（Issue #2417）。
   * 要求したら`true`を返す。呼び出し側はそのターンの自動引き継ぎの判定を飛ばす
   * （圧縮と引き継ぎを同じターンで両方始めない）。
   *
   */
  protected maybeCompactAtThreshold(
    entry: TPanel,
    state: ChatState,
    options: {
      handoffStarted: boolean;
      compact: () => Promise<void> | void;
      log: { info(message: string): void; warn(message: string): void };
    },
  ): boolean {
    const observed = observeTurn(this.compactionOf(entry), state.turnCompletionSeq);
    const decision = configureCompaction({
      thresholdPercent: observed.thresholdPercent,
      usage: state.context,
      turnId: observed.completedTurns,
      latch: observed.latch,
      busy: state.busy,
      backgroundRunning: state.backgroundTerminals.length > 0,
      handoffStarted: options.handoffStarted,
    });
    const applied = applyDecision(observed, decision);
    entry.compaction = applied;
    if (!decision.triggered) {
      return false;
    }
    const requestedUntil = applied.pendingUntilTurn ?? applied.completedTurns + 1;
    options.log.info(`自動圧縮のしきい値で圧縮を要求する: ${decision.reason}`);
    const failed = (e: unknown): void => {
      const reason = e instanceof Error ? e.message : String(e);
      entry.compaction = markFailed(this.compactionOf(entry), reason, requestedUntil);
      options.log.warn(`自動圧縮のしきい値による圧縮に失敗した: ${reason}`);
    };
    try {
      void Promise.resolve(options.compact()).catch(failed);
    } catch (e: unknown) {
      failed(e);
    }
    return true;
  }

  /**
   * 自動引き継ぎの「自動圧縮が走った」契機から、拡張が要求した圧縮を除く（Issue #2417）。
   */
  protected absorbRequestedCompaction(entry: TPanel, compacted: boolean): boolean {
    if (entry.compaction === undefined) {
      return compacted;
    }
    const absorbed = absorbRequested(entry.compaction, compacted);
    entry.compaction = absorbed.state;
    return absorbed.compacted;
  }

  /**
   * Mission Controlで選んだセッションへのrename・fork・clear・引き継ぎ・巻き戻し（Issue #2160）。
   *
   * 確認（clear・巻き戻し）は要求元のMission Controlが出し済み。受信側のウィンドウにダイアログを
   * 出すと、別ウィンドウから操作した人には見えないまま止まるため、ここでは出さずに結果を返す。
   */
  private async sessionOpFromHub(
    entry: TPanel,
    action: SessionControlAction,
  ): Promise<SessionControlResult> {
    const done = (error: string | undefined): SessionControlResult =>
      error === undefined ? { ok: true } : { ok: false, error };
    switch (action.kind) {
      case 'rename':
        return done(await this.renameEntry(entry, action.name));
      case 'fork':
        return done(await this.forkEntry(entry));
      case 'clear':
        return done(await this.clearFromHub(entry));
      case 'handoff':
        return done(this.startHandoffFromHub(entry));
      case 'rewindPreview':
      case 'rewind': {
        // 起点は人の発言の固定のidで指す。今の会話に無いidは、取り寄せた後に会話が
        // 作り直された（clear等）か別の会話のidなので、近い発言へ倒さずに断る
        const found = entry.session
          .getState()
          .items.some((item) => item.kind === 'userMessage' && item.id === action.messageId);
        if (!found) {
          return {
            ok: false,
            error: 'この発言は会話に見つかりませんでした（会話が変わった可能性があります）',
          };
        }
        if (action.kind === 'rewindPreview') {
          const preview = await this.previewRewind(entry, action.messageId);
          if ('error' in preview) {
            this.rewindPreviews.delete(entry);
            return { ok: false, error: preview.error };
          }
          this.rewindPreviews.set(entry, { messageId: action.messageId, files: preview.files });
          return { ok: true, rewindFiles: preview.files };
        }
        return done(await this.rewindFromHub(entry, action.messageId));
      }
      default:
        return { ok: false, error: 'この操作は扱えません' };
    }
  }

  /**
   * Mission Controlで確かめた巻き戻しの内容（Issue #2160）。entryごとに最後の1件だけ持つ。
   * 確かめてから押すまでに会話が進むと戻るファイルが増えるため、押したときに見せた一覧と
   * 突き合わせる。
   */
  private readonly rewindPreviews = new WeakMap<
    TPanel,
    { messageId: string; files: readonly string[] }
  >();

  /**
   * Mission Controlからの巻き戻しの適用（Issue #2160）。確かめた発言・ファイルと今の状態が
   * 食い違うときは戻さずに断る（人が見ていないファイルまで戻さないように）。
   */
  private async rewindFromHub(entry: TPanel, messageId: string): Promise<string | undefined> {
    const confirmed = this.rewindPreviews.get(entry);
    if (confirmed?.messageId !== messageId) {
      return '戻るファイルを確かめてから巻き戻してください';
    }
    if (entry.session.getState().busy) {
      return '実行中の会話は戻せません。中断してから戻してください';
    }
    const current = await this.previewRewind(entry, messageId);
    if ('error' in current) {
      this.rewindPreviews.delete(entry);
      return current.error;
    }
    const before = [...confirmed.files].sort();
    const after = [...current.files].sort();
    if (before.length !== after.length || before.some((file, i) => file !== after[i])) {
      this.rewindPreviews.set(entry, { messageId, files: current.files });
      return '確かめた後に戻るファイルが変わりました。確かめ直してください';
    }
    if (current.files.length === 0) {
      return '戻すファイルの変更はありません';
    }
    // 確かめた後に会話が動き出していないか、問い合わせを待った後にもう一度見る
    if (entry.session.getState().busy) {
      return '実行中の会話は戻せません。中断してから戻してください';
    }
    this.rewindPreviews.delete(entry);
    return this.applyRewind(entry, messageId, current.files);
  }

  /** 名前を変える（Issue #2160）。値は確かめ済み。変えられなかったときは理由の文を返す。 */
  /** 非同期の質問への回答を利用者入力として送る（Issue #2533）。Codexだけが実装する。 */
  protected answerAsyncPrompt(
    _entry: TPanel,
    _requestId: number | string,
    _submission: PromptSubmission,
  ): Promise<boolean> {
    return Promise.resolve(false);
  }

  protected abstract renameEntry(entry: TPanel, name: string): Promise<string | undefined>;

  /** 会話全体を分岐して新しいタブで開く（Issue #2160）。 */
  protected abstract forkEntry(entry: TPanel): Promise<string | undefined>;

  /** 確認なしでクリアする（Issue #2160。確認は要求元が出し済み）。 */
  protected abstract clearFromHub(entry: TPanel): Promise<string | undefined>;

  /** 手動の引き継ぎを始める（Issue #2160）。完了は待たない。始められなければ理由の文を返す。 */
  protected abstract startHandoffFromHub(entry: TPanel): string | undefined;

  /** 巻き戻しで戻るファイル（Issue #2160）。既定は扱えない（Claudeだけが上書きする）。 */
  protected previewRewind(
    _entry: TPanel,
    _messageId: string,
  ): Promise<{ files: string[] } | { error: string }> {
    return Promise.resolve({ error: '巻き戻しはClaudeのセッションだけで使えます' });
  }

  /** ファイルを発言の直前まで戻す（Issue #2160）。既定は扱えない（Claudeだけが上書きする）。 */
  protected applyRewind(
    _entry: TPanel,
    _messageId: string,
    _files: readonly string[],
  ): Promise<string | undefined> {
    return Promise.resolve('巻き戻しはClaudeのセッションだけで使えます');
  }

  /** 今のmodel・effort・承認レベル・plan/fast mode（Issue #2159）。 */
  protected abstract sessionSettingsOf(entry: TPanel): SessionSettingsDetail;

  /**
   * 設定を1つ変える（Issue #2159）。値の形と候補は呼び出し側が確かめ済み。
   * 変えられなかったときは理由の文を返す。
   */
  protected abstract applySessionSetting(
    entry: TPanel,
    change: CliSessionSettingChange,
  ): Promise<string | undefined>;

  /** `@`の候補（チャットタブの入力欄と同じ絞り込み。Issue #2158）。 */
  protected abstract listFileCandidates(entry: TPanel, query: string): Promise<string[]>;

  /** `/`の候補（チャットタブの入力欄と同じ一覧。Issue #2158）。 */
  protected abstract listSlashCommands(entry: TPanel): Promise<SlashCommand[]>;

  /** 会話で使えるスキル・MCPサーバー・ツール・プラグインを集める（Issue #2404）。 */
  protected abstract capabilitiesOf(entry: TPanel): Promise<CapabilitiesView>;

  /**
   * 子（subagent）の会話の項目をCLIの記録から読む（Issue #2438）。子IDが親の会話の項目に
   * あることは呼び出し側が確かめ済み。読めなければ失敗の種類を返す。本文はログへ出さない。
   */
  protected abstract readChildItems(entry: TPanel, childId: string): Promise<ChildItemsRead>;

  /**
   * Mission Controlから画像を添えて送る（Issue #2158）。
   *
   * タブの入力欄と同じく、添付箱（`entry.attachments`）へ入れてから`send`を流す（空のときだけ）。1枚でも
   * 受け付けられなければ、入れた分を戻して何も送らない。擬似コマンドなど添付を使わない送信で
   * 箱に残った分も戻す（残すと、次にタブから送った発言へ黙って付いてしまう）。
   */
  private sendWithAttachmentsFromHub(
    entry: TPanel,
    text: string,
    inputs: readonly AttachmentInput[],
  ): SessionControlResult {
    // タブで付けて未送信の画像があると、送信で一緒に取り出され、枚数・合計の上限も合算される。
    // 利用者の意図しない画像を送らないよう、混ぜずに断る
    if (entry.attachments.list.length > 0) {
      return {
        ok: false,
        error: 'この会話のタブに未送信の画像があります（タブで送るか外してから送ってください）',
      };
    }
    const added: string[] = [];
    const rollback = (): void => {
      for (const id of added) {
        entry.attachments.remove(id);
      }
    };
    for (const input of inputs) {
      const result = entry.attachments.add(input.name, input.dataUrl);
      if ('reason' in result) {
        rollback();
        return { ok: false, error: `${input.name}: ${result.reason}` };
      }
      added.push(result.attachment.id);
    }
    // 送る処理は添付箱から同期に取り出す（`take`より前に待ちが無い）。ここで残っていれば使われていない
    // この操作を作るのは画面だけなので、利用者の発言として送る（Issue #2862）
    this.dispatchMessage(entry, { type: 'send', text, fromUser: true });
    const left = new Set(entry.attachments.list.map((a) => a.id));
    if (added.some((id) => left.has(id))) {
      rollback();
      return { ok: false, error: 'この指示には画像を添えられません（画像を外して送ってください）' };
    }
    return { ok: true };
  }

  /**
   * 統括ページからのAskUserQuestionへの回答（Issue #2135）。チャットタブの選択UIと同じ
   * `answerAskUserQuestion`を呼ぶ。
   *
   * 既にタブ側・他のウィンドウで答えられていれば、セッションの承認一覧から消えている。
   * そのときは送らずに「既に回答済み」を返す（二重に送らない）。
   */
  private answerQuestionFromHub(
    entry: TPanel,
    pendingRequestId: string,
    answers: Record<string, string[]>,
  ): SessionControlResult {
    const approval = entry.session
      .getState()
      .approvals.find(
        (a) => a.kind === 'askUserQuestion' && String(a.requestId) === pendingRequestId,
      );
    if (approval === undefined) {
      return { ok: false, error: ALREADY_ANSWERED_MESSAGE };
    }
    const answer = entry.session.answerAskUserQuestion;
    if (answer === undefined) {
      return { ok: false, error: 'この会話は質問への回答を受け付けません' };
    }
    const selections = validateAskUserQuestionAnswers(approval.questions ?? [], answers);
    if (typeof selections === 'string') {
      return { ok: false, error: selections };
    }
    answer.call(entry.session, approval.requestId, selections);
    return { ok: true };
  }

  /**
   * 統括ページからのCodexの問い合わせへの回答（Issue #2135）。チャットタブのフォームと同じ
   * `answerPrompt`を呼ぶ。制約に反する回答はセッション側が差し戻し、問い合わせを残す。
   */
  private answerPromptFromHub(
    entry: TPanel,
    pendingRequestId: string,
    submission: PromptSubmission,
  ): SessionControlResult {
    const findPrompt = (): PendingPrompt | undefined =>
      entry.session.getState().prompts.find((p) => String(p.requestId) === pendingRequestId);
    const prompt = findPrompt();
    if (prompt === undefined) {
      return { ok: false, error: ALREADY_ANSWERED_MESSAGE };
    }
    const answer = entry.session.answerPrompt;
    if (answer === undefined) {
      return { ok: false, error: 'この会話は問い合わせへの回答を受け付けません' };
    }
    // 断る・取り消すは値を運ばないため、欄の種類によらず通す
    const blocked = submission.action === 'submit' ? promptAnswerBlockedReason(prompt) : undefined;
    if (blocked !== undefined) {
      return { ok: false, error: blocked };
    }
    if (prompt.asyncItemId !== undefined) {
      // 非同期の質問（Issue #2533）。答えは利用者入力として送るため、設定を持つ側へ任せる。
      // 問い合わせの取り外しと差し戻しは送信より前に同期で済む。送信に失敗すると問い合わせが戻る
      this.answerAsyncPrompt(entry, prompt.requestId, submission).catch(() => undefined);
    } else {
      answer.call(entry.session, prompt.requestId, submission);
    }
    // 差し戻されたら問い合わせは残り、欄ごとの理由が付く
    const after = findPrompt();
    if (after !== undefined) {
      const reasons = Object.values(after.errors);
      return {
        ok: false,
        error: reasons.length > 0 ? reasons.join(' / ') : '回答を受け付けられませんでした',
      };
    }
    return { ok: true };
  }

  /**
   * 脇道の質問を投げ、回答を預かる（Issue #1261）。
   *
   * 回答は待たずに戻る。統括ページは`sessionHubRequestPort`の5秒のタイムアウトの中で
   * 「受け付けた」ことだけを受け取り、以降は`sideQuestionResult`で進み具合を取りに来る。
   *
   * 回答は`sideQuestions`にだけ置く。`runSideQuestion`の実装（Codexはephemeralな
   * forkスレッド、Claude Codeは`side_question`の制御要求）はどちらも本流の会話
   * （`entry.session`の`items`）へ項目を積まないため、統括ページから投げた質問と回答は
   * 会話のタブ側には現れない（受入基準）。
   */
  private beginSideQuestionRun(entry: TPanel, question: string): SideQuestionRun {
    this.sweepSideQuestions();
    const abort = new AbortController();
    const run: SideQuestionRun = {
      id: randomUUID(),
      threadId: entry.session.threadId,
      question,
      status: 'running',
      answer: undefined,
      error: undefined,
      finishedAt: undefined,
      abort,
    };
    this.sideQuestions.set(run.id, run);
    // 時間切れは表示だけの問題ではない。Codexはforkしたスレッドとエントリを、
    // Claude Codeは応答待ちを抱えたままになるため、`signal`で実装側にも知らせて
    // 後始末（中断・破棄）まで届かせる
    const timer = setTimeout(
      () => abort.abort(new Error('回答が返ってきませんでした（時間切れ）')),
      SIDE_QUESTION_TIMEOUT_MS,
    );
    void this.runSideQuestion(entry, question, abort.signal)
      .finally(() => {
        clearTimeout(timer);
      })
      .then(
        (answer) => {
          run.status = 'done';
          run.answer =
            answer.length > MAX_SIDE_QUESTION_ANSWER_CHARS
              ? answer.slice(0, MAX_SIDE_QUESTION_ANSWER_CHARS)
              : answer;
          run.finishedAt = Date.now();
        },
        (e: unknown) => {
          run.status = 'failed';
          run.error = e instanceof Error ? e.message : String(e);
          run.finishedAt = Date.now();
        },
      );
    return run;
  }

  /** その会話に回答待ちの質問が残っているか。連投を止めるのに使う。 */
  private hasRunningSideQuestion(threadId: string): boolean {
    for (const run of this.sideQuestions.values()) {
      if (run.status === 'running' && run.threadId === threadId) {
        return true;
      }
    }
    return false;
  }

  /**
   * 終わってから時間が経った質問と、溢れた古い質問を捨てる。
   *
   * 走っている質問（`finishedAt`が無い）は件数の溢れでも消さない。消すと、その質問の
   * 結果を取りに来た統括ページが「見つかりません」を受け取ったまま待ち続ける。
   */
  private sweepSideQuestions(): void {
    const now = Date.now();
    for (const [id, run] of this.sideQuestions) {
      if (run.finishedAt !== undefined && now - run.finishedAt > SIDE_QUESTION_TTL_MS) {
        this.sideQuestions.delete(id);
      }
    }
    // `Map`は挿入順に回るため、先頭が最も古い
    for (const [id, run] of this.sideQuestions) {
      if (this.sideQuestions.size <= MAX_SIDE_QUESTIONS) {
        break;
      }
      if (run.finishedAt !== undefined) {
        this.sideQuestions.delete(id);
      }
    }
  }

  /**
   * 脇道の質問を実際に投げて、回答本文を返す（Issue #1261）。
   *
   * Codexは`thread/fork`（ephemeral）、Claude Codeは`side_question`の制御要求と、
   * 経路がまるごと違うためサブクラスが持つ。どちらも本流の会話へ項目を積まないこと、
   * 失敗は`throw`で伝えること（画面へそのまま出る文言にする）を約束とする。
   *
   * `signal`は時間切れ（`SIDE_QUESTION_TIMEOUT_MS`）と管理クラスの破棄で発火する。
   * これを受けたら待つのをやめるだけでなく、確保した資源（Codexのforkスレッドと
   * エントリ）をそこで手放すところまで行う。放っておくと、応答を返さない相手ほど
   * 積み上がっていく。
   */
  protected abstract runSideQuestion(
    entry: TPanel,
    question: string,
    signal: AbortSignal,
  ): Promise<string>;

  /**
   * `id`の会話の入力欄へ`text`を入れる（送信しない。Issue #2180のTodoからの起動）。
   * webviewが非表示または読み込み中なら、表示されて`ready`が届いてから入れる。会話が無い・入力欄を
   * 閉じたタブなら`false`。
   */
  insertComposerDraft(id: string, text: string): boolean {
    const entry = this.panels.get(id);
    if (
      entry === undefined ||
      entry.panel === undefined ||
      entry.inputLock ||
      this.takeoverRefusal(entry) !== undefined
    ) {
      return false;
    }
    this.queueComposerText(entry, text);
    return true;
  }

  private queueComposerText(entry: TPanel, text: string): void {
    entry.pendingComposerText =
      entry.pendingComposerText === undefined ? text : `${entry.pendingComposerText}\n${text}`;
    this.flushPendingComposerText(entry);
  }

  private flushPendingComposerText(entry: TPanel): void {
    const text = entry.pendingComposerText;
    if (text === undefined || entry.webviewReady !== true || entry.panel?.visible !== true) {
      return;
    }
    entry.pendingComposerText = undefined;
    const draft = entry.composerDraft ?? '';
    const separator = draft.length > 0 && !draft.endsWith('\n') ? '\n' : '';
    entry.composerDraft = draft + separator + text;
    void entry.panel.webview.postMessage({ type: 'insertComposerText', text });
  }

  protected restoreQueuedText(entry: TPanel, text: string): void {
    entry.composerDraft = text;
    void entry.panel?.webview.postMessage({ type: 'restoreQueuedText', text });
  }

  protected async runComposerSend<T>(
    entry: TPanel,
    text: string,
    useSkillGate: boolean,
    select: ((signal: AbortSignal) => Promise<T | null | undefined>) | undefined,
    send: (attachments: Attachment[], selection: T | undefined) => Promise<'sent' | 'queued'>,
    postState: () => void,
    /** 取り消しを「判定をやめて今の設定で送る」と扱うか。入力欄を通らない指示に使う。 */
    sendsWhenCancelled = false,
  ): Promise<boolean> {
    const attachments = entry.attachments.take();
    let currentStatus: BaseChatPanel['composerSend'];
    const setStatus = (phase?: NonNullable<BaseChatPanel['composerSend']>['phase']): void => {
      if (
        phase === 'checkingSkill' ||
        phase === 'choosingModel' ||
        phase === 'sending' ||
        entry.composerSend === currentStatus
      ) {
        currentStatus =
          phase === undefined ? undefined : { phase, attachmentCount: attachments.length };
        if (currentStatus === undefined) {
          delete entry.composerSend;
        } else {
          entry.composerSend = currentStatus;
        }
      }
      postState();
    };
    const restore = (): void => {
      if (entry.disposed) {
        if (text !== '') this.offerUnsentText(text);
        return;
      }
      entry.attachments.restore(attachments);
      if (text !== '') {
        const draft = entry.composerDraft ?? '';
        this.restoreQueuedText(entry, draft === '' ? text : `${draft}\n\n${text}`);
      }
    };
    const deliver = async (selection: T | undefined): Promise<'sent' | 'queued'> => {
      this.noteUserSent(entry);
      setStatus('sending');
      let result: 'sent' | 'queued';
      // 手で選んだ値は、この1回の送信で使う。送る間に選び直されたら、次の送信まで残す
      const isPicked = entry.isProfilePickedByHand === true;
      // `/compact`などは作業の指示ではないので、手で選んだ値を使ったことにしない
      if (!isCliCommand(text)) entry.isProfilePickedByHand = false;
      try {
        result = await send(attachments, selection);
      } catch (error) {
        if (isPicked) entry.isProfilePickedByHand = true;
        restore();
        setStatus('failed');
        throw error;
      }
      // 待ち行列は既存の一覧に表示する。入力欄に追加結果を残すと、取り消しや送信後も表示が残る。
      setStatus(result === 'sent' ? 'sent' : undefined);
      const commanded = this.favoriteProvider === 'claude' ? profileFromCommand(text) : undefined;
      if (commanded !== undefined) {
        entry.isProfilePickedByHand = true;
        entry.profileByCommand = {
          settings: this.taskProfilePort(entry).current(),
          value: { ...this.commandedProfile(entry), ...commanded },
        };
        this.taskProfileOf(entry).changedByCommand();
      }
      return result;
    };
    const autoModel = this.autoModelOf(entry);
    const taskProfile = this.taskProfileOf(entry);
    if (
      !useSkillGate &&
      autoModel?.isActive !== true &&
      !taskProfile.wants(text) &&
      !entry.skillSelectGate?.busy
    ) {
      await deliver(undefined);
      return true;
    }

    const isCancelled = (signal: AbortSignal): boolean =>
      entry.disposed || (signal.aborted && !sendsWhenCancelled);
    const gate = (entry.skillSelectGate ??= new SkillSelectGate());
    return gate.run(async (signal) => {
      let selection: T | null | undefined;
      if (select !== undefined && !signal.aborted) {
        setStatus('checkingSkill');
        try {
          selection = await gate.waitForSelection(select, signal);
        } catch (error) {
          restore();
          setStatus('failed');
          throw error;
        }
      }
      if (isCancelled(signal) || selection === null) {
        restore();
        if (currentStatus !== undefined) setStatus('cancelled');
        else postState();
        return false;
      }
      // 前の送信が済んでから選ぶ。動いているターンのモデルは変えない（Issue #2426）
      const chooser = signal.aborted
        ? undefined
        : autoModel?.isActive === true
          ? autoModel
          : taskProfile.wants(text)
            ? taskProfile
            : undefined;
      if (chooser === undefined) {
        await deliver(selection);
        return true;
      }
      setStatus('choosingModel');
      let prepared: AutoModelPreparation;
      try {
        prepared = await chooser.prepare(text, attachments.length, signal);
      } catch (error) {
        restore();
        setStatus('failed');
        throw error;
      }
      if (prepared.kind === 'stop' || signal.aborted || entry.disposed) {
        if (prepared.kind === 'send') await prepared.onFailed();
        if (signal.aborted && !isCancelled(signal)) {
          await deliver(selection);
          return true;
        }
        restore();
        setStatus('cancelled');
        return false;
      }
      let route: 'sent' | 'queued';
      try {
        route = await deliver(selection);
      } catch (error) {
        await prepared.onFailed();
        throw error;
      }
      await prepared.onSent(route);
      return true;
    });
  }

  /**
   * 入力欄を通らない手動の指示（新しい会話の最初の指示、書き直しての送り直し）を送る。作業の
   * 変わり目で切り替える会話では、入力欄からの送信と同じ関所を通す（Issue #2844）。
   *
   * 呼び出し側は、送れた前提でファイルを戻したり編集欄を閉じたりする。途中で送るのをやめると
   * 元の会話と新しい会話の両方に指示が残るので、取り消しでは判定だけをやめて送る。
   *
   * @returns 判定を待つ間に会話が閉じられ、送らなかったときは`false`
   */
  protected async sendOutsideComposer(
    entry: TPanel,
    text: string,
    send: () => 'sent' | 'queued' | Promise<'sent' | 'queued'>,
    postState: () => void,
  ): Promise<boolean> {
    if (!this.taskProfileOf(entry).wants(text)) {
      this.noteUserSent(entry);
      await send();
      if (!isCliCommand(text)) entry.isProfilePickedByHand = false;
      return true;
    }
    return this.runComposerSend(entry, text, false, undefined, async () => send(), postState, true);
  }

  /** 送る前に会話が閉じられ、入力欄へ戻せない指示を、写し取れるようにする。 */
  private offerUnsentText(text: string): void {
    const copy = '指示をコピー';
    void vscode.window
      .showWarningMessage('送る前に会話が閉じられたため、指示を送っていません', copy)
      ?.then((choice) => (choice === copy ? vscode.env.clipboard.writeText(text) : undefined));
  }

  protected postSecondOpinionView(entry: TPanel, message: SecondOpinionViewMessage): void {
    if (this.releasesHiddenWebview(entry)) {
      const view = (entry.secondOpinionView ??= {});
      if (message.type === 'secondOpinionAdvisor') delete view.secondOpinionHandoff;
      view[message.type] = message;
    }
    void entry.panel?.webview.postMessage(message);
  }

  protected postLoopDraftReply(entry: TPanel, reply: Record<string, unknown>): void {
    if (this.releasesHiddenWebview(entry)) {
      entry.loopDraftReply = reply;
      if (!this.canPostChatState(entry)) return;
    }
    void entry.panel?.webview.postMessage(reply);
  }

  /**
   * エディタの選択範囲（issue #292）を送る先。最後にアクティブだった画面を返す
   * （`this.active`。名前変更・クリアと同じ対象）。開いているタブが無ければ`undefined`。
   *
   * Codex/Claude Codeそれぞれの`activeSequence`を比べて、呼び出し側（`extension.ts`）が
   * どちらへ挿すかを決める。ここではプロバイダ内の判定だけを行い、実際の送り先の決定・
   * パスの組み立て・0件時の新規会話は行わない。
   */
  getActiveComposerTarget(): ActiveComposerTarget | undefined {
    const entry = this.active;
    if (entry === undefined || entry.panel === undefined || entry.inputLock) {
      return undefined;
    }
    return {
      activeSequence: this.activeSequence,
      insert: (text: string) => {
        if (entry.panel === undefined) {
          return;
        }
        if (this.releasesHiddenWebview(entry)) {
          this.queueComposerText(entry, text);
        } else {
          void entry.panel.webview.postMessage({ type: 'insertComposerText', text });
        }
        this.showPanel(entry, false);
      },
    };
  }

  /** 非同期の下書き作成中にタブが切り替わっても、最初の会話を追記先にする。 */
  getActiveComposerDraftTarget(
    cwd: string,
  ): { title: string; insert: (text: string) => boolean } | undefined {
    const entry = this.active;
    if (entry === undefined || entry.cwd !== cwd || entry.panel === undefined || entry.inputLock) {
      return undefined;
    }
    return {
      title: entry.panel.title,
      insert: (text) => {
        if (entry.disposed || entry.cwd !== cwd || entry.panel === undefined || entry.inputLock) {
          return false;
        }
        if (this.active === entry) {
          this.showPanel(entry, false);
        }
        this.queueComposerText(entry, text);
        return true;
      },
    };
  }

  /**
   * 承認要求を決定する。webviewの承認カード（`approve`メッセージ）とワークフローViewの
   * 「承認」操作（`TaskSession.decideApproval`）の両方から呼ばれる共通経路にしておくことで、
   * どちらの入口から決定しても `onApprovalResolved` のリスナーへ同じ通知が届く。
   */
  protected resolveApproval(
    entry: TPanel,
    requestId: number | string,
    decision: ApprovalDecision,
  ): void {
    entry.session.decide(requestId, decision);
    for (const listener of entry.approvalResolvedListeners) {
      listener({ requestId, decision });
    }
  }

  /**
   * 承認待ちの通知（issue #286、design.md §14.55）。
   *
   * `state.approvals`に新しく現れた要求ごとに1回だけ判定する。`entry.notifiedApprovalRequestIds`
   * へ積んだ要求は、設定で無効・タブが見えている等の理由で通知を出さなかった場合も含めて
   * 二度と判定し直さない（同じ要求で通知を重複させないため）。
   */
  protected notifyNewApprovals(entry: TPanel, state: ChatState): void {
    if (entry.panel && entry.notifyUnread) {
      this.unreadNotifications?.clear(entry.panel, (row) => {
        if (row.kind === 'approval')
          return !state.approvals.some((a) => String(a.requestId) === row.id);
        if (row.kind === 'prompt')
          return !state.prompts.some((p) => String(p.requestId) === row.id);
        return false;
      });
      for (const prompt of state.prompts) {
        entry.notifyUnread({ kind: 'prompt', id: String(prompt.requestId) });
      }
    }
    let firstNew: PendingApproval | undefined;
    for (const approval of state.approvals) {
      const key = String(approval.requestId);
      if (entry.notifiedApprovalRequestIds.has(key)) {
        continue;
      }
      entry.notifiedApprovalRequestIds.add(key);
      firstNew ??= approval;
      entry.notifyUnread?.({ kind: 'approval', id: key });
      this.notifyApprovalPending(entry, approval);
    }
    // 音は1回だけ（issue #1242）。1ターンで複数の承認要求が同時に現れることがあり、
    // 要求ごとに鳴らすと連打になる。通知の可否（設定・可視性）とは独立に判定する
    if (firstNew !== undefined) {
      playNotificationSound('approvalPending', entry.panel?.visible === true);
    }
  }

  /**
   * 承認待ちの通知を実際に出す。
   *
   * 「見えているか」は`WebviewPanel.visible`で判定する（`active`＝フォーカスが
   * 当たっているかとは別物。分割表示やSide-by-Sideで前面に見えていればフォーカスが
   * 無くても通知を出す必要は無い、という判断）。判定は呼び出された瞬間の一度きりで、
   * 後から可視性が変わっても再評価しない（`notifyNewApprovals`のJSDoc参照）。
   */
  protected notifyApprovalPending(entry: TPanel, approval: PendingApproval): void {
    if (!readNotificationsConfig().approvalPending) {
      return;
    }
    if (entry.panel !== undefined && entry.panel.visible) {
      return;
    }
    const sessionLabel = sanitizeForNotification(entry.title);
    const approvalLabel = sanitizeForNotification(approval.title);
    void vscode.window
      .showInformationMessage(`${sessionLabel} が承認待ちです（${approvalLabel}）`, '開く')
      .then((choice) => {
        if (choice === '開く') {
          this.showPanel(entry, false);
        }
      });
  }

  /**
   * ループのWorkerが会話中に実行したコマンドを、信頼できない検証記録として残す口（issue #1379）。
   * 渡されていなければ記録しない。
   */
  private agentReported: AgentReportedRecorder | undefined;

  setAgentReportedRecorder(recorder: AgentReportedRecorder): void {
    this.agentReported = recorder;
  }

  /**
   * 通常チャットの会話を区切って振り返りへ渡す口（Issue #2123）。渡されていなければ追わない。
   * Codex・Claudeの両画面で同じ追跡器を共有する（鍵はタブのエントリ）。
   */
  private conversationTracker: ChatConversationTracker | undefined;

  setConversationTracker(tracker: ChatConversationTracker): void {
    this.conversationTracker = tracker;
  }

  /**
   * 状態が変わるたびに呼ぶ（`onSessionChange`）。ターンの開始・終了から会話の区切りを追う。
   * 渡すのは件数・真偽値・区分・コストだけで、会話本文と編集したファイルのパスは渡さない。
   */
  protected trackConversation(entry: TPanel, state: ChatState): void {
    this.conversationTracker?.observe(entry, {
      engine: this.favoriteProvider,
      cwd: entry.cwd,
      taskManaged: entry.taskManaged,
      state: toTrackedChatState(state),
    });
  }

  /**
   * ループ終了表示の完了根拠（Issue #1380）を読む口。渡されていなければ表示しない。
   */
  protected completionEvidenceStore: Pick<VerificationStore, 'list'> | undefined;

  /**
   * 直近のループを始めた時刻。同じ会話の前のループの記録を完了根拠へ混ぜないために使う
   * （記録の紐付けは会話のidだけで、ループの回を区別しない）。
   */
  private readonly loopStartedAt = new WeakMap<TPanel, string>();

  setCompletionEvidenceStore(store: Pick<VerificationStore, 'list'>): void {
    this.completionEvidenceStore = store;
  }

  /**
   * ループ終了表示の完了根拠を導き直してwebviewへ送る（Issue #1380）。ループの停止時と、
   * webviewからの `refreshLoopEvidence`（起動時・「再確認」ボタン）で呼ぶ。区分は保存せず、
   * 毎回記録と表示時点のソースから導く。
   *
   * タスク管理下の会話はワークフローのタスク行に出すため、ここでは扱わない。
   */
  protected async postLoopEvidence(entry: TPanel): Promise<void> {
    const store = this.completionEvidenceStore;
    const since = this.loopStartedAt.get(entry);
    const sessionId = entry.session.threadId;
    if (
      store === undefined ||
      since === undefined ||
      sessionId === undefined ||
      entry.taskManaged ||
      entry.loop.getStatus().running
    ) {
      return;
    }
    let evidence: CompletionEvidenceView;
    try {
      evidence = await loadCompletionEvidence(store, { sessionId }, entry.cwd, { since });
    } catch {
      return;
    }
    if (entry.disposed || entry.panel === undefined || entry.loop.getStatus().running) {
      return;
    }
    void entry.panel.webview.postMessage({ type: 'loopEvidence', evidence });
  }

  /**
   * ループが始まった瞬間に呼ぶ。それまでの会話で実行されたコマンドは記録しない。
   *
   * タスク管理下のセッションは`WorkflowRunner`がタスクとして記録するため、ここでは扱わない
   * （同じ項目を二重に記録しない）。
   */
  protected beginLoopCommandRecording(entry: TPanel): void {
    this.loopStartedAt.set(entry, new Date().toISOString());
    if (this.agentReported === undefined || entry.taskManaged || entry.cwd === undefined) {
      return;
    }
    this.agentReported.begin(entry, entry.session.getState().items, entry.cwd);
  }

  /**
   * ターンが確定した瞬間に呼ぶ。ループの走行中のターンで終わったコマンドを記録する。
   * 最後のターンも記録するため、`LoopController.observe`（ループを止めうる）より前に呼ぶ。
   */
  protected recordLoopCommands(entry: TPanel, state: ChatState): void {
    if (
      this.agentReported === undefined ||
      entry.taskManaged ||
      entry.cwd === undefined ||
      !entry.loop.running
    ) {
      return;
    }
    const threadId = entry.session.threadId;
    void this.agentReported.record(entry, state.items, {
      provider: this.favoriteProvider,
      cwd: entry.cwd,
      link: {
        ...(threadId === undefined ? {} : { sessionId: threadId }),
        iteration: entry.loop.getStatus().iteration,
      },
    });
  }

  /**
   * ターン完了の通知（issue #286、design.md §14.55、既定オフ）。
   *
   * 承認待ちの通知と違い`requestId`のような一意な識別子が無いが、呼び出し元
   * （各サブクラスの`onSessionChange`）が`busy`の立ち下がり（`true→false`）を検知した
   * 1回だけ呼ぶ作りにより、同じターンで重複して呼ばれることは無い。
   *
   * @param state ターンが確定した時点の会話の状態。音を鳴らすかの判定にだけ使う
   */
  protected notifyTurnComplete(entry: TPanel, state: ChatState): void {
    // hookの差し戻しは応答の終わりに届くので、手前の応答がこのターンの応答になる。別のセッション
    // からの連絡は応答より先に届くので、末尾に残ったら応答が無かったとみなし、前のターンの応答を
    // 新着として知らせない（Issue #2833）
    const item = [...state.items].reverse().find(({ kind }) => kind !== 'hookFeedback');
    const seq = state.turnCompletionSeq;
    // 中断時にも完了連番は進む。成功が確定したターンだけを移動先にする。
    if (
      state.successfulTurnSeq === seq &&
      item &&
      item.kind !== 'userMessage' &&
      item.kind !== 'skillContext' &&
      !CLI_INSERTED_KINDS.has(item.kind) &&
      !entry.handoffKept
    ) {
      entry.notifyUnread?.(
        { kind: 'item', id: item.id },
        () => {
          if (entry.session.getState().turnCompletionSeq === seq) {
            this.markReplyRead(entry);
          }
        },
        item.turnId ?? String(seq),
      );
    }
    // 音は通知（`agent.notifications.turnComplete`、既定オフ）とは別の設定で判定する
    // （issue #1242）。通知を出さずに音だけ鳴らしたい場合があるため、先に鳴らす。
    // ただしバックグラウンド実行だけが残る状態（会話画面の外周が黄枠、issue #905）では
    // 鳴らさない（Issue #1313）。裏の作業はまだ続いており、区切りとして知らせる意味が
    // 薄いため。判定材料は黄枠・`deriveSessionActivityState`と同じ`backgroundTerminals`
    if (state.backgroundTerminals.length === 0) {
      playNotificationSound('turnComplete', entry.panel?.visible === true);
    }
    if (!readNotificationsConfig().turnComplete) {
      return;
    }
    if (entry.panel !== undefined && entry.panel.visible) {
      return;
    }
    const sessionLabel = sanitizeForNotification(entry.title);
    void vscode.window
      .showInformationMessage(`${sessionLabel} の応答が終わりました`, '開く')
      .then((choice) => {
        if (choice === '開く') {
          this.showPanel(entry, false);
        }
      });
  }

  /**
   * エントリを完全に破棄する。ループを止め、セッションを解放し（保留中の承認は拒否される）、
   * パネルが開いていれば閉じ、全ての管理表から取り除く。
   *
   * 二重に呼んでも安全（`disposed` で早期return）。タブを閉じたことによる破棄と、
   * 明示的な `dispose()` 呼び出しの両方から通る。
   *
   * `entry.disposed` を先に立ててから `session.dispose()` を呼ぶため、そこで解放される
   * 保留中の承認は `onSessionChange`（`entry.disposed` で早期return）に届かず、
   * `onDidChangeState` も出ない。承認待ちを数えている側（issue #734）が取り残されないよう、
   * 管理表から取り除いた後に `onDidChangePanels` を出す。
   */
  protected teardown(entry: TPanel): void {
    if (entry.disposed) {
      return;
    }
    if (this.onSessionEnded) {
      const endpoint = this.endpoint(entry);
      if (endpoint) this.onSessionEnded(endpoint);
    }
    entry.disposed = true;
    entry.checkpoints?.dispose();
    entry.checkpoints = undefined;
    entry.ordinaryCloseHint?.abort.abort();
    if (entry.postTimer !== undefined) {
      clearTimeout(entry.postTimer);
      entry.postTimer = undefined;
    }
    entry.loop.stop('manual');
    // 会話の区切り（Issue #2123）。無入力で既に区切った分は追跡器が二重に渡さない
    this.conversationTracker?.end(entry);
    // 引き継ぎの確認待ちのままタブを閉じた分を中止する（Issue #1280）。放っておくと
    // 誰も答えない確認を`chooseHandoffModelSettings`が待ち続ける
    entry.pendingHandoff?.cancelForTeardown();
    // skill選択（issue #1451）の判定中に閉じたら、判定のプロセスも止める
    entry.skillSelectGate?.abortAll();
    // 要約エージェント（issue #1473）の実行中に閉じたら、要約のプロセスも止める
    entry.endSummary?.dispose();
    entry.sessionPurpose?.dispose();
    entry.autoNameTarget?.cancel();
    entry.session.dispose();
    entry.panel?.dispose();
    entry.panel = undefined;
    if (this.active === entry) {
      this.active = undefined;
    }
    this.onTeardown(entry);
    for (const [id, value] of this.panels) {
      if (value === entry) {
        this.panels.delete(id);
      }
    }
    this.panelsChanged.fire();
  }

  /**
   * 要約エージェント（issue #1473）の発火判定。ターン完了時に呼ぶ。
   *
   * 無効のときは何も起動しない。ループ・ワークフロー（タスク管理下のセッション）・
   * 自動返信の実行中は、人が1ターンずつ読む場面ではないため要約しない。擬似コマンドと
   * 入力モードはCLIへ送らずターンが進まないため、ここへは来ない。
   */
  protected maybeEndSummary(
    entry: TPanel,
    state: ChatState,
    host: HeadlessProvider,
    executableFor: (provider: HeadlessProvider) => string,
    log: Logger,
    note: (id: string, display: EndSummaryDisplay) => void,
  ): void {
    const settings = readChatEndSummaryConfig();
    if (
      !settings.enabled ||
      this.isLowResourceChat(entry) ||
      entry.taskManaged ||
      entry.loop.running ||
      state.autoReply
    ) {
      return;
    }
    const material = buildEndSummaryMaterial(
      state.items,
      state.turnResultText,
      state.turnEditedFiles,
    );
    if (material === undefined) {
      return;
    }
    entry.endSummary ??= new EndSummaryRunner();
    entry.endSummary.start({
      settings,
      host,
      conversationInference: this.conversationInferenceOf(entry),
      executableFor,
      material,
      turnUsageRef: turnUsageRefFor(state),
      note,
      logWarn: (message) => log.warn(message),
      logInfo: (message) => log.info(message),
    });
  }

  private canSummarizePurpose(entry: TPanel, state: ChatState): boolean {
    return (
      !this.isLowResourceChat(entry) &&
      !entry.taskManaged &&
      !entry.loop.running &&
      !state.autoReply
    );
  }

  /** ターン終了時に材料だけ更新し、前の材料の結果を一覧から外す。 */
  protected recordSessionPurposeMaterial(entry: TPanel, state: ChatState): void {
    if (!readSessionPurposeConfig().enabled || !this.canSummarizePurpose(entry, state)) {
      // 除外ターンでの再起動と未反映の応答を防ぎ、表示済みの結果は保持する。
      entry.sessionPurpose?.updateMaterial([]);
      return;
    }
    entry.sessionPurpose ??= new SessionPurposeRunner();
    if (entry.sessionPurpose.updateMaterial(state.items) && entry.purpose !== undefined) {
      entry.purpose = undefined;
      entry.purposeBranch = undefined;
      this.panelsChanged.fire();
    }
  }

  protected abstract startSessionPurpose(entry: TPanel): void;

  /** 詳細からの要求を所有ウィンドウで受け、結果はセッションの一覧へ反映する。 */
  protected requestSessionPurpose(
    entry: TPanel,
    host: HeadlessProvider,
    executableFor: (provider: HeadlessProvider) => string,
    log: Logger,
  ): void {
    const runner = entry.sessionPurpose;
    const settings = readSessionPurposeConfig();
    if (
      runner === undefined ||
      !settings.enabled ||
      !this.canSummarizePurpose(entry, entry.session.getState())
    ) {
      return;
    }
    const revision = runner.materialRevision;
    runner.maybeStart({
      settings,
      host,
      conversationInference: this.conversationInferenceOf(entry),
      executableFor,
      onPurpose: (purpose) => {
        if (entry.purpose === purpose) {
          return;
        }
        // Gitの結果待ち中にも、材料が変わったりセッションが閉じられたりする。
        void this.resolvePurposeBranch(entry.cwd).then((branch) => {
          if (
            entry.disposed ||
            runner.materialRevision !== revision ||
            entry.purpose === purpose ||
            !readSessionPurposeConfig().enabled
          ) {
            return;
          }
          entry.purpose = purpose;
          // gitのブランチ名に含まれる双方向制御文字も除く。
          entry.purposeBranch = inlineText(branch, MAX_SHARED_BRANCH_CHARS);
          this.panelsChanged.fire();
        });
      },
      logWarn: (message) => log.warn(message),
      logInfo: (message) => log.info(message),
    });
  }

  /** 目的の要約に添えるブランチ名を取る（Issue #2172）。テストで差し替える。 */
  protected resolvePurposeBranch(cwd: string | undefined): Promise<string | undefined> {
    return resolveGitBranch(cwd);
  }

  /**
   * 引き継ぎ元として残ったことを記録し、Attention Indexへ反映させる（Issue #1165）。
   *
   * 人へ見せない理由（`disposed` / `userDismissed`）は印を付けない。
   * `onDidChangeState`は旧セッションが idle のまま残るときに出ないため、集合の変化と
   * 同じ経路（`onDidChangePanels`）で一覧を数え直させる。
   */
  /**
   * 引き継ぎ済みの旧セッションが自分で始めたターンを止めるべきかを返す（Issue #1790）。
   *
   * 止める操作（`interrupt`）はCodexとClaude Codeで形が違うため、呼び出し側が行う。同じターンで
   * 何度も止めにいかないよう、止めにいったことを`interrupting`に持ち、ターンが終われば戻す。
   * `canStop`が偽（Codexでturn id未確定など）の間は止めにいかず、印も立てない（Issue #1793）。
   */
  protected shouldStopTurnAfterHandoff(entry: TPanel, state: ChatState, canStop = true): boolean {
    return decideStopTurnAfterHandoff(entry.handedOff, state.busy, canStop);
  }

  /** 利用者が旧タブから送ったことを記録する（Issue #1790）。以降は旧セッションを止めない。 */
  protected noteUserSendAfterHandoff(entry: TPanel): void {
    if (entry.handedOff !== undefined) {
      entry.handedOff.resumedByUser = true;
    }
  }

  protected markHandoffKept(entry: TPanel, reason: OldTabKeptReason): void {
    if (!needsAttentionAfterHandoff(reason)) {
      return;
    }
    entry.handoffKept = reason;
    entry.handoffKeptUserMessages = countUserMessages(entry.session.getState());
    this.panelsChanged.fire();
  }

  /**
   * `teardown`の拡張フック。管理表からの削除の直前に呼ぶ。既定は何もしない。
   * Codex側は`pendingStarts`（`thread/start`応答待ち登録）からの除去に使う。
   */
  protected onTeardown(_entry: TPanel): void {
    // 既定では何もしない
  }

  protected disposing = false;

  dispose(): void {
    this.disposing = true;
    // 走っている脇道の質問も打ち切る（Issue #1261）。待ち続けている実装側へ伝えないと、
    // forkしたスレッドや応答待ちが解けないまま残る
    for (const run of this.sideQuestions.values()) {
      run.abort.abort(new Error('拡張機能が終了しました'));
    }
    this.sideQuestions.clear();
    for (const entry of this.allPanels()) {
      this.teardown(entry);
    }
    this.panels.clear();
    this.stateChanged.dispose();
    this.panelsChanged.dispose();
    this.onDispose();
  }

  /**
   * `dispose()`の拡張フック。既定は何もしない。Codex側は全スレッドで共有する
   * `AppServerConnection`の解放に使う。
   */
  protected onDispose(): void {
    // 既定では何もしない
  }
}
