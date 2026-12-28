import { trackWebviewInputFocus } from '../view/chatInputFocus';
import { planBackgroundOpen, trackChatPanel } from '../view/backgroundPanelTabs';
import { openAntigravityAdvisor, type Advisor } from '../advisor/advisor';
import type { RegisteredConversation } from '../view/missionControlConversations';
import type { AntigravityCatalogNote } from '../view/sessionCatalog';
import type { SessionEndpoint } from '../view/sessionOpening';
import type { SharedLocalSession } from '../view/sessionHub';
import { isValidSessionId } from '../view/sessionLinks';
import { reportForkLink } from '../view/workHistoryRecorder';
import type { LocalReviewSession, ReviewDeliveryResult } from '../view/localReview';
import type { ReconcileChatState } from '../view/reviewFeedbackStore';
import * as vscode from 'vscode';
import { modelUsageFromTokens } from '../provider/turnUsageReport';
import { emitTurnUsage } from '../provider/turnUsageSink';
import { AcpRunSpans } from '../telemetry/acpRunSpans';
import type { UnreadNotifications } from '../view/unreadNotifications';
import type {
  SessionMessagingHost,
  SessionMessagingRegistration,
} from '../orchestrator/sessionMessagingHost';
import { formatSessionTarget, type SessionSummary } from '../orchestrator/sessionBridge';
import { MESSAGING_MCP_SERVER_NAME } from '../orchestrator/messaging';
import { randomBytes, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import {
  currentWorkspaceFolder,
  readSessionMessagingEnabled,
  readAutoHandoffEnabled,
  readAutoHandoffAutoApprove,
  readChatSendOnConfig,
  readChatProsConsConfig,
  readChatLoopEngineeringConfig,
  setChatLoopEngineeringEnabled,
  readChatTurnSummaryConfig,
  setChatProsConsEnabled,
  setChatTurnSummaryEnabled,
  readChatRenderMarkdownConfig,
  readLocalInferenceEndpoints,
} from '../config';
import type { LocalInferenceEndpoint } from '../localInference/endpoint';
import type { LocalInferenceChoice } from '../localInference/launch';
import type { LocalInferenceSessionStore } from '../localInference/sessionStore';
import { localModelRefOf, type LocalModelRef } from '../localInference/localSessions';
import {
  AntigravityLocalSessions,
  describeAntigravityLocal,
  describeLocalFailure,
  type AntigravityLocalPlan,
} from './localChat';
import type { GitMask } from './gitRemoteMask';
import type { AgyLocalRuntime } from './localRuntime';
import { localTransferMessage } from '../localInference/transferGuard';
import { captureHtmlReportTurn, linkReportSession, reportChat } from '../htmlReport';
import {
  AttachmentBox,
  toDataUrl,
  type Attachment,
  type AttachmentInput,
} from '../provider/attachments';
import { nextActivePanelSequence, type ActiveComposerTarget } from '../view/activePanelSequence';
import { RECAP_INSTRUCTION } from '../appserver/chatSession';
import {
  REQUEST_INSTRUCTION_KEYS,
  appendRequestInstructions,
  describeRequestInstructions,
  restoreRequestInstructions,
  setRequestInstruction,
  type RequestInstructionOverrides,
  type RequestInstructionView,
} from '../view/requestInstructions';
import { readRequestInstructionConfigs } from '../view/requestInstructionConfigs';
import { chatCsp } from '../view/chatCsp';
import { chatStyles } from '../view/chatStyles';
import { pickAttachmentFiles } from '../view/missionControlAttachments';
import {
  sameConversationTarget,
  type ConversationFailure,
  type ConversationState,
} from '../provider/conversation';
import type { MissionControlViewManager } from '../view/missionControlView';
import type { McAntigravitySource, McAntigravityWaiting } from '../view/missionControlModel';
import type { McAntigravityAction, McAntigravityControl } from '../webview/missionControl/protocol';
import { AntigravityConversation } from './conversation';
import {
  Acp,
  cliModels,
  executable,
  loginHint,
  nestWraps,
  record,
  rows,
  str,
  type Fields,
} from './acp';
import { Automation, restoreHandoffSettings, type Handoff } from './automation';
import type { Logger } from '../log';
import { confirmGoal } from './goal';
import { restoreEdit } from './restore';
import { AntigravityRestoreTrack, forkAtMeta, verifiedState } from './restoreTrack';
import { AntigravityChildRecords } from './childRecords';
import { readAntigravityChild, type AntigravityChildRead } from './childTranscript';
import { nodeFileSystem } from '../session/nodeFileSystem';
import { lowStorageWarning } from './storageSpace';
import { AntigravityTurnLog, type AntigravityTurnSource } from './turnLog';
import { WorkspaceCheckpoints } from '../chat/workspaceCheckpoints';
import type { RestoreSource } from '../restore/restorer';
import {
  loginAgy,
  pickMode,
  resolveSidebarSettings,
  sidebarModels,
  sidebarAccount,
} from './sidebar';
import {
  describeSaveFailure,
  restoreSavedSettings,
  UNREADABLE_SETTINGS_NOTE,
  type AgySessionSettings,
  type AgySessionSettingStore,
} from './sessionSettingStore';
import { changeSidebarMcp, McpActivity, sidebarMcp } from './sidebarMcp';
import { LAUNCH_TIMEOUT_MS, LaunchDeadline, type AntigravityLaunch } from './launch';
import { SendLog, type ListControlOutcome } from './listControl';
import { refuseCitations, type PrepareSend } from '../view/antigravityControl';
import { AgyAutoModel, agyTurnTokens } from './autoModel';
import { AgyCompaction, COMPACT_PROMPT, findCompactProblem } from './compaction';
import type { AutoModelStore } from '../autoModelStore';
import type { UndoSwitch } from '../view/autoModelRunner';
import type { AutoModelRequest } from '../view/autoModel';
import { readAntigravityCapabilities } from './capabilitiesSource';
import type { CapabilitiesView } from '../provider/capabilities';
import { check, recordWorktree, trusted, useWorktreeState } from './workFolder';
import { pickSkill, pickPersonalInstruction } from './skills';
import { ChatQuestions } from './questions';
import { ConversationContent, permission } from './content';
import { BRANCH_DRAFT_LIMIT, isBrowserAgyMode, type State, type Event } from './protocol';
import {
  EMPTY_SETTING_TRAIL,
  recordReached,
  recordSetting,
  settingOrigins,
  startTrail,
  type AgySettingTrail,
} from './settingOrigin';
import { additionalDirectoriesOf, pinRoots, prepareRootGuard, type RootGuard } from './rootGuard';
import {
  type AgySessionRootStore,
  ForkParentsUnsupportedError,
  type PinnedRoot,
} from './sessionRootStore';
import { runSideAsk, type SideAskResult } from './sideAsk';
import {
  AntigravityReadOnlySession,
  AntigravityUnavailableError,
  REVIEW_MODE,
} from './readOnlySession';
import {
  createReviewJail,
  findJailProblem,
  findPermissionGrant,
  type ReviewJail,
} from './reviewJail';
import { createRootJail, findReadOnlyWrite, findRootJailProblem } from './rootJail';
import { TakeoverTranscript } from './takeoverTranscript';
import { initialChatState, type ChatState } from '../appserver/chatState';
import type { TakeoverOwners, TakeoverRef } from '../takeover/owners';
import type { TakeoverSource, TakeoverSuccessor } from '../takeover/transfer';
import { readOnlyRealPaths, type RootGrant, type SessionRoot } from '../session/rootGrants';

/** 任意指示を足す入力か。コマンドの引数は変えない。 */
function isOrdinaryRequest(text: string): boolean {
  return !/^[/!#]/u.test(text.trimStart());
}

const viewType = 'antigravity.chat';
/** 追加するリポジトリを変えて開き直すときに、前のagyの終了を待つ上限（Issue #2420）。 */
const REOPEN_EXIT_WAIT_MS = 5000;
/** 控えるコマンド名の上限。実測では34件で、画面側も500件で切る。 */
const MAX_AVAILABLE_COMMANDS = 1000;
/** 文書レビューの会話で断る操作。承認の求め方を変えるか、隔離の無い会話へ移る。 */
const REVIEW_BLOCKED_ACTIONS: ReadonlySet<string> = new Set([
  'mode',
  'startLoop',
  'autoHandoff',
  'autoApprove',
  'fork',
  'branch',
  'handoff',
  'cli',
]);

/** CLIが見出しを付けるまでの仮の見出し。 */
const DEFAULT_TITLE = 'Antigravity';

type Action =
  | { type: 'answer'; id: string; submission: unknown }
  | {
      type:
        | 'ready'
        | 'account'
        | 'history'
        | 'options'
        | 'personal'
        | 'skill'
        | 'handoff'
        | 'recap'
        | 'review'
        | 'new'
        | 'stop'
        | 'fork'
        | 'attach'
        | 'preview'
        | 'pauseLoop'
        | 'resumeLoop'
        | 'stopLoop';
    }
  | { type: 'startLoop'; plan: unknown }
  | { type: 'autoHandoff' | 'autoApprove'; enabled: boolean }
  | { type: 'model' | 'mode' | 'remove' | 'cli'; id: string; fromList?: true }
  | { type: 'paste'; name: string; url: string }
  | { type: 'branch'; text: string }
  | { type: 'save' | 'unqueue' | 'restore'; index: number }
  | ({ type: 'queue' } & Outgoing)
  | ({ type: 'send' } & Outgoing);

interface Outgoing {
  text: string;
  model: string;
  mode: string;
  /** 受け付けたときに取った依頼単位の指定（Issue #2340）。画面からは届かない。 */
  overrides?: RequestInstructionOverrides;
}

function action(value: unknown): Action | undefined {
  const { type, id, name, url, index, text, model, mode } = record(value);
  switch (type) {
    case 'answer':
      if (str(id)) return { type, id: str(id), submission: record(value).submission };
      break;
    case 'startLoop':
      return { type, plan: record(value).plan };
    case 'autoHandoff':
    case 'autoApprove': {
      const { enabled } = record(value);
      if (typeof enabled === 'boolean') return { type, enabled };
      break;
    }
    case 'pauseLoop':
    case 'resumeLoop':
    case 'stopLoop':
    case 'ready':
    case 'handoff':
    case 'review':
    case 'recap':
    case 'personal':
    case 'skill':
    case 'options':
    case 'account':
    case 'history':
    case 'new':
    case 'stop':
    case 'fork':
    case 'preview':
    case 'attach':
      return { type };
    case 'model':
    case 'mode':
    case 'remove':
    case 'cli':
      if (str(id)) return { type, id: str(id) };
      break;
    case 'paste':
      if (str(url)) return { type, name: str(name), url: str(url) };
      break;
    case 'branch':
      if (str(text).trim() && str(text).length <= BRANCH_DRAFT_LIMIT)
        return { type, text: str(text) };
      break;
    case 'restore':
    case 'unqueue':
    case 'save':
      if (typeof index === 'number' && Number.isSafeInteger(index)) return { type, index };
      break;
    case 'queue':
    case 'send':
      if (str(text).trim()) return { type, text: str(text), model: str(model), mode: str(mode) };
      break;
  }
  return undefined;
}
type Preferences = Pick<State, 'autoHandoff' | 'autoApprove'>;
type Continuation = Pick<State, 'model' | 'mode'> & {
  text: string;
  reportRequest: string | undefined;
  claim: (sessionId: string) => boolean;
};
type Source = (
  | {
      kind: 'new';
      messaging?: boolean;
      continuation?: Continuation;
      sidebar?: Pick<State, 'model' | 'mode'>;
      /** 文書レビューの会話（Issue #2636）。隔離の中で動かし、承認の要求をすべて断る。 */
      review?: { modelId: string; title: string };
      /** 起動画面から始める会話（Issue #2653）。 */
      launch?: AntigravityLaunch;
      /** ローカルのモデルで動かす会話（Issue #2671）。照合を済ませた推論先。 */
      local?: AntigravityLocalPlan;
      /** 元の会話から引き継ぐリポジトリ（Issue #2776）。既にある会話の分は`sessionRoots`から引く。 */
      roots?: readonly PinnedRoot[];
    }
  | { kind: 'load'; sessionId: string }
  | {
      kind: 'fork';
      sessionId: string;
      /** このIDの応答を含むターンの直後で分岐する。省くと全体を写す（Issue #2429）。 */
      at?: string;
    }
) &
  Partial<Preferences> & {
    /**
     * 元の会話から引き継ぐモデルと実行モード。agyは`session/fork`・`session/load`で開いた会話を
     * 既定の値で始めるので、開いた後に適用する（Issue #2696）。
     */
    settings?: Pick<State, 'model' | 'mode'>;
    /** 担当CLIの交代先として開く段階（Issue #2428）。`Chat.takeoverPhase`を参照。 */
    takeover?: TakeoverPhase;
    /** 同じ会話を開き直すときに保つ、自動圧縮のしきい値（Issue #2720）。 */
    compactThreshold?: number | undefined;
    /**
     * 系列の親として残す分岐元（Issue #2721）。「ここから分岐」で本文を写した元の会話と、残す前に
     * 開き直した会話で渡す。`fork`では`sessionId`が分岐元なので要らない。
     */
    branchedFrom?: string | undefined;
  };

type TakeoverPhase = 'receiving' | 'prepared';

/** 今のモデルと実行モードが、会話の候補にあるか。変更に失敗した後は空になる。 */
function hasUsableSettings({ models, modes, model, mode }: State): boolean {
  return (
    models.some(({ id }) => id === model) && (!modes.length || modes.some(({ id }) => id === mode))
  );
}

/** この会話から開く会話へ引き継ぐ設定。 */
function inheritedFrom(state: State): Pick<Source, 'settings'> & Preferences {
  const { model, mode, autoHandoff, autoApprove } = state;
  return { settings: { model, mode }, autoHandoff, autoApprove };
}

/** ローカルの会話のモデルを決めた経路。CLIは決めない。 */
function localModelOrigin(source: Source): 'launch' | 'branch' | 'local' {
  if (source.kind !== 'new') return 'local';
  if (source.launch) return 'launch';
  return source.settings ? 'branch' : 'local';
}

/** 足したリポジトリを付けずに会話を開く操作の名前。 */
const DROP_ROOTS = '外して開く';

function reason(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

/** `promise`が`ms`以内に終われば真。 */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = await Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms))),
  ]);
  clearTimeout(timer);
  return done;
}

/** レビュー指摘を送った結果（Issue #2718）。`queuedId`は待ち行列に積んだときだけ付く。 */
interface ReviewFeedbackDelivery {
  readonly result: ReviewDeliveryResult;
  readonly queuedId?: string;
}

/** 照合用に覚えておく、送らずに取り除いた項目の数。 */
const MAX_CANCELLED_QUEUED = 20;

/** 依頼がCLIに届いて応答が始まったと分かる通知。 */
const ANSWER_STARTED_UPDATES: ReadonlySet<string> = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'plan',
]);

/** CLIへ渡したが、届いたかがまだ分からない1件（Issue #2718）。 */
interface PendingDelivery {
  readonly id: number;
  readonly text: string;
  readonly isReview?: boolean;
  readonly overrides?: RequestInstructionOverrides;
  /** 届いたか、届かずに終わったかが決まったときに呼ぶ。 */
  readonly onSettled?: (isDelivered: boolean) => void;
}

const REVIEW_DELIVERED_NOTICE =
  'レビュー指摘は会話に届いているため、入力欄には戻していません。続ける場合は、続きを指示してください。';
const REVIEW_RETURNED_NOTICE =
  'レビュー指摘を送らずに入力欄に戻しました。まとめて送った指摘は下書きにも戻るので、どちらか一方から送ってください。';

export class AntigravityChats {
  /** モデルの自動選択の保存先（Issue #2426）。無ければ自動選択を使えない。 */
  autoModelStore?: AutoModelStore;
  onMcpChanged?: () => void;
  showAccount?: () => Promise<void>;
  unreadNotifications?: UnreadNotifications;
  /** 担当CLIの交代（Issue #2428）の記録。送信を断るときに見る。 */
  takeoverOwners?: TakeoverOwners;
  /** ローカルのモデルで動かす会話の推論先（Issue #2671）。記録先を渡すまでは使えない。 */
  local?: AntigravityLocalSessions;
  /** 会話に足したリポジトリの記録（Issue #2776）。渡すまでは足せない。 */
  sessionRoots?: AgySessionRootStore;
  /** 会話で最後に使ったモデルと実行モード（Issue #2882）。渡すまでは残さない。 */
  sessionSettings?: AgySessionSettingStore;
  private readonly tabs = new Set<Chat>();

  setLocalInferenceSessions(store: LocalInferenceSessionStore): void {
    const local = new AntigravityLocalSessions({
      endpoints: () => readLocalInferenceEndpoints().endpoints,
      storageDir: this.context.globalStorageUri.fsPath,
    });
    local.setStore(store);
    this.local = local;
  }
  private readonly conversations = new Set<AntigravityConversation>();

  /** 画面（VS Code版・ブラウザーのタブ）ごとに呼ぶ。返り値を破棄すると、その画面の会話を閉じる。 */
  registerConversations(
    host: Pick<MissionControlViewManager, 'conversations'>,
    windowId: string,
  ): vscode.Disposable {
    const registry = host.conversations;
    const folders = new Map<string, Set<vscode.Disposable>>();
    const register = (
      cwd: string,
      state: ConversationState,
      seen = new Set<string>(),
      resume = false,
      budget = { used: 0 },
    ) => {
      const entries = folders.get(cwd);
      if (!entries) return;
      let connection: AntigravityConversation | undefined;
      const onClose = (failure?: ConversationFailure) => {
        if (!connection) return;
        this.conversations.delete(connection);
        this.onSessionsChanged?.();
        if (!entries.delete(entry)) return;
        registration.dispose(failure);
        if (failure?.reason === 'unauthenticated') void this.offerLogin();
        const latest = connection.state;
        const loaded = resume || latest.target.sessionId !== state.target.sessionId;
        if (trusted(cwd) && (!loaded || connection.capabilities.resume !== 'unsupported'))
          register(
            cwd,
            {
              target: { ...latest.target, generation: latest.target.generation + 1 },
              revision: latest.revision,
            },
            seen,
            loaded,
            budget,
          );
      };
      // 一時IDでは開始だけを受け付け、ユーザーが操作するまでCLIを起動しない。
      const adapter: RegisteredConversation = {
        endpoint: (target) =>
          connection && trusted(cwd) && sameConversationTarget(target, connection.state.target)
            ? connection.endpoint()
            : undefined,
        provider: 'antigravity',
        get capabilities() {
          if (connection) return connection.capabilities;
          return resume ? { resume: 'supported' as const } : { start: 'supported' as const };
        },
        execute: async (request, emit) => {
          if (!connection) {
            const stale = {
              feature: request.feature,
              requestId: request.requestId,
              ...state,
              ok: false,
              reason: 'stale',
              recovery: 'reload',
            } as const;
            if (
              !entries.has(entry) ||
              !sameConversationTarget(request.target, state.target) ||
              request.feature !== (resume ? 'resume' : 'start') ||
              request.expectedRevision !== state.revision
            )
              return stale;
            check(cwd);
            const assertNoTab = () => {
              const { sessionId } = state.target;
              if (resume && [...this.tabs].some((t) => t.cwd === cwd && t.sessionId === sessionId))
                throw new Error('この会話はAntigravityのタブで開いています。');
            };
            assertNoTab();
            let guard: RootGuard | undefined;
            if (resume) {
              // タブで足したリポジトリがあれば、同じ守りの中で再開する（Issue #2776）
              try {
                const roots = (await this.sessionRoots?.resolve(state.target.sessionId)) ?? [];
                guard = await prepareRootGuard(roots, cwd, this.sessionRoots);
              } catch (e) {
                // 共通画面は例外の文を表示しない
                const hint =
                  e instanceof ForkParentsUnsupportedError
                    ? '。更新できないときは、Antigravityのタブで開いてください'
                    : '';
                void vscode.window.showWarningMessage(`会話を再開できません。${reason(e)}${hint}`);
                throw e;
              }
              // 確かめている間に、別の要求が接続したか、登録が消えたかもしれない
              if (connection || !entries.has(entry) || !trusted(cwd)) return stale;
              assertNoTab();
            }
            connection = new AntigravityConversation(
              state,
              cwd,
              () => trusted(cwd),
              onClose,
              seen,
              budget,
              (id) => registration.isPending(id),
              (id) =>
                // この経路はクラウドのagyで会話を開くので、ローカルの会話へは送らない（Issue #2671）
                this.local?.mustStayLocal(id) === true
                  ? 'ローカルのモデルの会話は、この画面からは送れません。会話のタブから送ってください'
                  : (this.takeoverOwners?.refusal({ provider: 'antigravity', sessionId: id }) ??
                    this.refuseStaleConversation(cwd, id, guard?.roots ?? [])),
              (threadId, firstPrompt) =>
                this.onHistoryNote?.({ threadId, cwd, firstPrompt, updatedAt: Date.now() }),
              guard,
              this.sessionSettings,
              // 共通画面は失敗の理由を表示しない
              (text) => {
                this.log.warn(text);
                void vscode.window.showWarningMessage(text);
              },
            );
            this.conversations.add(connection);
          }
          const live = await connection.ready;
          const result = await live.execute(request, emit);
          if (result.ok && result.feature === 'start') register(cwd, initial(cwd));
          if (result.ok && (result.feature === 'start' || result.feature === 'resume'))
            this.onSessionsChanged?.();
          return result;
        },
      };
      const registration = registry.register(state, adapter, (target) => {
        const current = connection?.state ?? state;
        if (!sameConversationTarget(current.target, target))
          throw new Error('接続先が変更されました。');
        return current.revision;
      });
      const entry = {
        dispose() {
          entries.delete(entry);
          registration.dispose();
          connection?.dispose();
        },
      };
      entries.add(entry);
    };
    const initial = (cwd: string): ConversationState => ({
      target: {
        provider: 'antigravity',
        windowId,
        environmentId: vscode.env.remoteName ?? 'local',
        accountRef: 'agy-default',
        rootId: cwd,
        generation: 1,
        sessionId: randomUUID(),
      },
      revision: 0,
    });
    const refresh = () => {
      for (const [cwd, entries] of folders) {
        if (trusted(cwd)) continue;
        for (const entry of entries) entry.dispose();
        folders.delete(cwd);
      }
      for (const { uri } of vscode.workspace.workspaceFolders ?? []) {
        const cwd = uri.fsPath;
        if (folders.has(cwd) || !trusted(cwd)) continue;
        try {
          executable();
        } catch {
          return; // CLI未導入なら登録しない。
        }
        folders.set(cwd, new Set());
        register(cwd, initial(cwd));
      }
    };
    const listeners = [
      vscode.workspace.onDidChangeWorkspaceFolders(refresh),
      vscode.workspace.onDidGrantWorkspaceTrust(refresh),
    ];
    refresh();
    return {
      dispose() {
        for (const listener of listeners) listener.dispose();
        for (const entries of folders.values()) for (const entry of entries) entry.dispose();
        folders.clear();
      },
    };
  }

  messaging?: SessionMessagingHost;
  messagingSessions(windowId: string): SessionSummary[] {
    return [...this.tabs].flatMap((t) => t.summary(windowId) ?? []);
  }
  /**
   * ローカルのモデルで動く会話のタブ（Issue #2434）。モデルの削除と推論サーバーの停止で、使用中に
   * 数える。接続の前後や待機中も、タブが開いていれば数える。
   */
  localSessions(): SharedLocalSession[] {
    const endpoints = readLocalInferenceEndpoints().endpoints;
    return [...this.tabs].flatMap((t) => t.localUse(endpoints) ?? []);
  }
  async receiveMessage(id: string, body: string) {
    const tab = [...this.tabs].find((t) => t.messagingId === id);
    if (!tab || !id) return { ok: false, error: '連携中の会話がありません。' };
    return tab.receiveMessage(body);
  }
  /**
   * 議論（Issue #2418）用の一時質問。本流の会話に残さないよう、対象タブの会話を`session/fork`で
   * 複製し、複製側へだけ問う。一時のAcpプロセスを立て、権限要求はすべて拒否し、終わったら破棄する。
   * このウィンドウのタブだけが対象。`fork`に対応しないCLIは`unsupported`で返す。
   * 権限要求を断っても、承認なしの設定があれば書き込めるので、読み取り専用で足したリポジトリが
   * あれば元の会話と同じ隔離に入れる（Issue #2776）。
   * ACPには会話を消す要求が無く、複製した会話はAntigravityの履歴に残り得る。
   */
  async sideAsk(
    threadId: string,
    text: string,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<SideAskResult> {
    const tab = [...this.tabs].find((t) => t.messagingId === threadId);
    if (!tab || !threadId || !tab.sessionId || !trusted(tab.cwd))
      return { ok: false, error: '連携中の会話がありません。', unsupported: true };
    // 問いの答えは議論の相手（クラウドのモデル）へ渡る
    if (tab.isLocal) return { ok: false, error: localTransferMessage('debate'), unsupported: true };
    const { cwd, sessionId, roots, rootsUnverified } = tab;
    let guard: RootGuard;
    try {
      check(cwd);
      const refusal = this.rootsRefusal(sessionId, roots);
      if (refusal !== undefined) throw new Error(refusal);
      guard = await prepareRootGuard(roots, cwd, this.sessionRoots);
    } catch (e) {
      return { ok: false, error: reason(e) };
    }
    return runSideAsk({
      sourceId: sessionId,
      cwd,
      text,
      signal,
      timeoutMs,
      additionalDirectories: additionalDirectoriesOf(guard.grants),
      create: (events) => new Acp(executable(), cwd, events, guard.jail?.wrap),
      // 複製はAntigravityの履歴に残り得るので、そこから開いても守れるようにする
      // 分岐元を確かめられないまま開いた会話では残さない。空の記録があると、VS Codeを更新しても
      // 分岐元の守りを引き継がない（Issue #2859）
      onForked: async (forkedId) => {
        if (!rootsUnverified) await this.saveRoots(forkedId, guard.roots);
      },
      describeError: reason,
    });
  }
  /** 会話に足したリポジトリを記録する（Issue #2776）。記録できなければ例外を投げる。 */
  async saveRoots(sessionId: string, roots: readonly PinnedRoot[]): Promise<void> {
    if (!this.sessionRoots) {
      if (!roots.length) return;
      throw new Error('会話に足したリポジトリの記録先がありません。');
    }
    await this.sessionRoots.set(sessionId, roots);
  }
  /**
   * 会話の記録が、開いたときの`roots`と変わっていれば、続けさせない理由を返す（Issue #2776）。
   * 別のウィンドウで足されると、このウィンドウで動いているagyには新しい守りが付いていない。
   */
  rootsRefusal(sessionId: string, roots: readonly PinnedRoot[]): string | undefined {
    try {
      return isDeepStrictEqual(this.sessionRoots?.readSync(sessionId) ?? [], roots)
        ? undefined
        : '別の画面でこの会話のリポジトリが変わっています。会話を開き直してください。';
    } catch (e) {
      return reason(e);
    }
  }
  /**
   * 共通画面からの送信を断る理由を返す。断るときは、再開すると新しい守りが付くように接続を閉じる。
   * 共通画面は断った理由を表示しないので、ここで伝える。
   */
  private refuseStaleConversation(
    cwd: string,
    sessionId: string,
    roots: readonly PinnedRoot[],
  ): string | undefined {
    const refusal = this.rootsRefusal(sessionId, roots);
    if (refusal === undefined) return undefined;
    this.closeConversations(cwd, sessionId);
    void vscode.window.showWarningMessage(`送信しませんでした。${refusal}`);
    return refusal;
  }
  /**
   * 共通画面で開いている同じ会話を閉じる（Issue #2776）。守りは起動時にしか付けられず、つないだ
   * ままだと、後から足した読み取り専用のリポジトリへ書けてしまう。再開すると新しい守りが付く。
   */
  closeConversations(cwd: string, sessionId: string): void {
    for (const conversation of [...this.conversations])
      if (conversation.cwd === cwd && conversation.state.target.sessionId === sessionId)
        conversation.dispose();
  }
  constructor(
    private readonly context: vscode.ExtensionContext,
    readonly log: Logger,
  ) {
    useWorktreeState(context.workspaceState);
    context.subscriptions.push(
      vscode.commands.registerCommand('antigravity.newChat', () => this.open()),
      vscode.commands.registerCommand('antigravity.history', () => this.history()),
      vscode.window.registerWebviewPanelSerializer(viewType, {
        deserializeWebviewPanel: async (panel, data) => {
          const { cwd, sessionId, autoHandoff, autoApprove, branchedFrom } = record(data);
          if (!trusted(str(cwd)) || !str(sessionId)) {
            panel.dispose();
            void vscode.window.showWarningMessage(
              'Antigravityの作業フォルダーか会話IDを復元できません。',
            );
            return;
          }
          this.attach(
            panel,
            str(cwd),
            {
              kind: 'load',
              sessionId: str(sessionId),
              ...(typeof autoHandoff === 'boolean' ? { autoHandoff } : {}),
              ...(typeof autoApprove === 'boolean' ? { autoApprove } : {}),
              ...(isValidSessionId(str(branchedFrom)) ? { branchedFrom: str(branchedFrom) } : {}),
            },
            '',
          );
        },
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration('agent.sessions.messaging') &&
          !readSessionMessagingEnabled()
        ) {
          for (const tab of this.tabs) tab.disconnectMessaging();
        }
        if (event.affectsConfiguration('agent.chat')) {
          for (const tab of this.tabs) tab.postSettings();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        for (const tab of this.tabs) if (!trusted(tab.cwd)) tab.panel.dispose();
      }),
      {
        dispose: () => {
          for (const tab of this.tabs) tab.dispose();
        },
      },
    );
  }
  onSessionsChanged?: () => void;
  /** 発話のある会話を、再読み込みの後も履歴とグループから開けるよう書き留める（Issue #2688）。 */
  onHistoryNote?: (note: AntigravityCatalogNote) => void;
  onSessionEnded?: (endpoint: SessionEndpoint) => void;
  sessionEndpoints(): SessionEndpoint[] {
    return [...this.tabs].flatMap((tab) => tab.endpoint() ?? []);
  }
  // 連携用IDや接続候補を含めず、ACPが開始・再開を確定した会話だけを返す。
  missionControlSessions(): McAntigravitySource[] {
    const sessions: McAntigravitySource[] = [];
    for (const owner of [...this.tabs, ...this.conversations]) {
      const endpoint = owner.endpoint();
      if (!endpoint?.process || endpoint.ended || !trusted(endpoint.cwd)) continue;
      const { threadId, cwd, title, request } = endpoint;
      sessions.push({ threadId, cwd, title, running: !!request, ...owner.listState() });
    }
    return sessions;
  }
  /** レビュー指摘の送り先にできる会話（Issue #2718）。承認か回答を待つ会話は応答中に数えない。 */
  reviewSessions(): LocalReviewSession[] {
    return [...this.tabs].flatMap((tab) => tab.reviewSession() ?? []);
  }
  /** 差分で確定したレビュー指摘を、明示された会話へ1回だけ送る（Issue #2718）。 */
  async sendReviewFeedback(sessionId: string, text: string): Promise<ReviewFeedbackDelivery> {
    return (
      (await this.tabOf(sessionId)?.sendReviewFeedback(text)) ?? { result: 'sessionUnavailable' }
    );
  }
  /** 待ち行列に積んだ指摘の照合に使う状態。その項目を積んだタブがもう無ければ`undefined`。 */
  reviewQueueState(
    sessionId: string,
    queuedId: string | undefined,
  ): ReconcileChatState | undefined {
    return this.tabOf(sessionId)?.reviewQueueState(queuedId);
  }
  private readonly listSends = new SendLog();
  /**
   * 一覧からの操作（Issue #2654）。受け付けた時点で返り、断るときは理由の文で例外にする。
   * 送信は、初めて届いたときだけ`prepareSend`で引用を照合してから送る（Issue #2716）。
   */
  async controlFromList(
    { threadId, cwd, ...action }: McAntigravityControl,
    prepareSend: PrepareSend = refuseCitations,
  ): Promise<{ outcome: ListControlOutcome; isRepeat: boolean }> {
    const run = async (): Promise<ListControlOutcome> => {
      const tab = [...this.tabs].find((t) => t.cwd === cwd && t.sessionId === threadId);
      if (!tab) throw new Error('この会話のタブが見つかりません。閉じていないか確かめてください。');
      return tab.controlFromList(
        action.action === 'send' ? { ...action, text: prepareSend(action.text) } : action,
      );
    };
    if (action.action !== 'send') return { outcome: await run(), isRepeat: false };
    const { isRepeat, outcome } = this.listSends.once(
      JSON.stringify([threadId, cwd, action.operationId]),
      run,
    );
    return { outcome: await outcome, isRepeat };
  }
  /** 一覧から、会話で使えるスキル・MCPを照会する（Issue #2404）。見つからなければ理由の文で例外にする。 */
  async capabilitiesFromList({
    threadId,
    cwd,
  }: Pick<McAntigravityControl, 'threadId' | 'cwd'>): Promise<CapabilitiesView> {
    const tab = [...this.tabs].find((t) => t.cwd === cwd && t.sessionId === threadId);
    if (!tab) throw new Error('この会話のタブが見つかりません。閉じていないか確かめてください。');
    return tab.capabilities();
  }
  /** 一覧から、会話のやり取りを読む（Issue #2712）。見つからなければ理由の文で例外にする。 */
  async turnsFromList({
    threadId,
    cwd,
  }: Pick<McAntigravityControl, 'threadId' | 'cwd'>): Promise<AntigravityTurnSource> {
    const tab = [...this.tabs].find((t) => t.cwd === cwd && t.sessionId === threadId);
    if (!tab) throw new Error('この会話のタブが見つかりません。閉じていないか確かめてください。');
    return tab.turnSource();
  }
  /** 一覧から、子の会話の全文を読む（Issue #2714）。読んでいる間にタブが閉じたら本文を返さない。 */
  async childFromList({
    threadId,
    cwd,
    childId,
  }: Pick<McAntigravityControl, 'threadId' | 'cwd'> & {
    childId: string;
  }): Promise<AntigravityChildRead> {
    const find = (): Chat | undefined =>
      [...this.tabs].find((t) => t.cwd === cwd && t.sessionId === threadId);
    const tab = find();
    const read = await tab?.readChild(childId);
    return read === undefined || find() !== tab ? { ok: false, code: 'denied' } : read;
  }
  getActiveComposerTarget() {
    return [...this.tabs].sort((a, b) => b.activeSequence - a.activeSequence)[0];
  }

  private tabOf(sessionId: string): Chat | undefined {
    return sessionId === '' ? undefined : [...this.tabs].find((t) => t.sessionId === sessionId);
  }

  /** 会話がこのウィンドウのタブで開いているか（Issue #2428）。 */
  hasOpenSession(sessionId: string): boolean {
    return this.tabOf(sessionId) !== undefined;
  }

  /** 交代元として使う会話。タブで開いていなければ`undefined`（Issue #2428）。 */
  takeoverSource(sessionId: string): TakeoverSource | undefined {
    return this.tabOf(sessionId)?.takeoverSource();
  }

  /** 会話とファイルをまとめて戻す対象。タブで開いていなければ`undefined`（Issue #2429）。 */
  restoreSource(sessionId: string): RestoreSource | undefined {
    return this.tabOf(sessionId)?.restoreSource();
  }

  /**
   * 途中から分岐した会話をタブで開き、履歴を読み込んで選んだ位置で切れたと確かめるまで待つ
   * （Issue #2429）。開けなければタブを閉じて例外を投げる。`draft`は入力欄へ入れる（送らない）。
   */
  async openRestored(
    cwd: string,
    source: Extract<Source, { kind: 'fork' }>,
    draft: string,
  ): Promise<void> {
    check(cwd);
    const panel = vscode.window.createWebviewPanel(
      viewType,
      'Antigravity',
      vscode.ViewColumn.Active,
      {
        retainContextWhenHidden: true,
      },
    );
    const chat = this.attach(panel, cwd, source, draft);
    try {
      await chat.startRestored();
    } catch (error) {
      panel.dispose();
      throw error;
    }
  }

  /** 交代を始められる会話の作業フォルダー。信頼済みでなければ`undefined`（Issue #2428）。 */
  takeoverPlace(sessionId: string): string | undefined {
    const tab = this.tabOf(sessionId);
    return tab && trusted(tab.cwd) ? tab.cwd : undefined;
  }

  /**
   * 交代先を、受領を確かめるまで何も変えられない状態で開く（Issue #2428）。隔離して承認をすべて
   * 断るので、承認なしで通す許可の設定があれば開かない。`onRef`は送信を受け付ける前に呼ぶ。
   */
  async openTakeoverSuccessor(
    cwd: string,
    onRef: (ref: TakeoverRef) => void,
  ): Promise<TakeoverSuccessor> {
    const problem = await this.findReviewProblem(cwd);
    if (problem !== undefined) throw new Error(`Antigravityを交代先にできません: ${problem}`);
    const sessionId = await this.openTakeoverTab(cwd, {
      kind: 'new',
      takeover: 'receiving',
      autoHandoff: false,
      autoApprove: false,
    });
    onRef({ provider: 'antigravity', sessionId });
    const tab = (): Chat | undefined => this.tabOf(sessionId);
    const closed = (): Error => new Error('交代先の会話が閉じられました');
    /** 閉じたタブのagyのうち、終わったと確かめられていないもの。 */
    const lingering: Promise<unknown>[] = [];
    return {
      ref: { provider: 'antigravity', sessionId },
      state: () => tab()?.receiptState(),
      deliver: async (text) => {
        const current = tab();
        if (!current) throw closed();
        current.deliverTakeover(text);
      },
      // 隔離は起動時にしか外せないので、同じ会話を隔離なしで開き直す。送信と承認は断ったまま
      prepare: async () => {
        const current = tab();
        if (!current) throw closed();
        const exited = current.agyExited;
        try {
          await current.closeForTakeover();
        } catch (error) {
          if (exited) lingering.push(exited);
          throw error;
        }
        await this.openTakeoverTab(cwd, { kind: 'load', sessionId, takeover: 'prepared' }, (p) =>
          lingering.push(p),
        );
      },
      activate: () => tab()?.activateTakeover(),
      // 開き直しで閉じたタブのagyも、終わったと確かめられるまで「止めた」としない
      stop: async () => {
        const stopped = (await tab()?.stopTakeover()) ?? true;
        const waits = lingering.splice(0);
        const gone = await Promise.all(waits.map((p) => settlesWithin(p, REOPEN_EXIT_WAIT_MS)));
        lingering.push(...waits.filter((_, i) => !gone[i]));
        return stopped && lingering.length === 0;
      },
    };
  }

  /** 開けなかったときは、タブを閉じ、起動しかけたagyの終わりを`onLingering`へ渡す。 */
  private async openTakeoverTab(
    cwd: string,
    source: Source,
    onLingering?: (exited: Promise<unknown>) => void,
  ): Promise<string> {
    const panel = vscode.window.createWebviewPanel(
      viewType,
      'Antigravity',
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: true },
      { retainContextWhenHidden: true },
    );
    const chat = this.attach(panel, cwd, source, '');
    try {
      return await chat.startTakeover();
    } catch (error) {
      const exited = chat.agyExited;
      panel.dispose();
      if (exited) onLingering?.(exited);
      throw error;
    }
  }
  open(
    cwd = currentWorkspaceFolder()?.uri.fsPath ?? '',
    source: Source = { kind: 'new' },
    draft = '',
  ) {
    check(cwd);
    if (source.kind === 'load') {
      if (
        [...this.conversations].some(
          (c) => c.cwd === cwd && c.state.target.sessionId === source.sessionId,
        )
      ) {
        void vscode.window.showInformationMessage('共通画面でこの会話を開いています。');
        return;
      }
      const existing = [...this.tabs].find(
        (t) => t.cwd === cwd && t.sessionId === source.sessionId,
      );
      if (existing) {
        existing.panel.reveal();
        return;
      }
    }
    const panel = vscode.window.createWebviewPanel(
      viewType,
      'Antigravity',
      vscode.ViewColumn.Active,
      { retainContextWhenHidden: true },
    );
    this.attach(panel, cwd, source, draft);
  }
  private readonly launchModelRequests = new Map<string, ReturnType<typeof sidebarModels>>();
  /** 起動画面から始められない理由（Issue #2653）。始められるなら`undefined`。 */
  findLaunchProblem(cwd: string): string | undefined {
    if (!trusted(cwd))
      return 'Antigravityを始められるのは、このウィンドウで開いている信頼済みの作業フォルダーと、起動画面で作ったworktreeだけです。';
    try {
      executable();
    } catch (e) {
      return reason(e);
    }
    return undefined;
  }
  /** モデルの候補。取得中に同じフォルダーで呼ばれたら、CLIを増やさず同じ結果を返す。 */
  launchModels(cwd: string): ReturnType<typeof sidebarModels> {
    check(cwd);
    const running = this.launchModelRequests.get(cwd);
    if (running) return running;
    const request = sidebarModels(cwd, new AbortController().signal).finally(() =>
      this.launchModelRequests.delete(cwd),
    );
    this.launchModelRequests.set(cwd, request);
    return request;
  }
  recordWorktree(cwd: string): Promise<string> {
    return recordWorktree(cwd);
  }
  /**
   * 起動画面から会話を始める（Issue #2653）。モデルと実行モードを適用し、会話が使える状態に
   * なってからIDを返す。始められなければタブを閉じ、理由を例外で返す。
   * `background`なら、見ているタブからフォーカスを奪わずに開く（複数案の比較。Issue #2439）。
   */
  async launch(
    input: AntigravityLaunch & {
      cwd: string;
      draft: string;
      background?: boolean;
      /** ローカルのモデルで動かすときの推論先（Issue #2671）。 */
      local?: LocalInferenceChoice;
    },
  ): Promise<string> {
    const { cwd, draft, background, local: choice, ...launch } = input;
    const problem = this.findLaunchProblem(cwd);
    if (problem !== undefined) throw new Error(problem);
    let local: AntigravityLocalPlan | undefined;
    if (choice !== undefined) {
      if (this.local === undefined) throw new Error('ローカル推論の会話の記録先がありません');
      // 照合できなければ、クラウドの既定へ切り替えずに断る
      const prepared = await this.local.prepareNew(choice);
      if (!prepared.ok) throw new Error(prepared.message);
      local = prepared.local;
    }
    // `preserveFocus`だけでは作ったタブがグループの表示中になり、見ていたタブが隠れる。
    // Codex・Claudeの背面起動と同じく、作成直後に見ていたタブを表示し直す（Issue #1699）
    const plan = background === true ? planBackgroundOpen(vscode.ViewColumn.Active) : undefined;
    const panel = vscode.window.createWebviewPanel(
      viewType,
      'Antigravity',
      plan === undefined
        ? vscode.ViewColumn.Active
        : { viewColumn: plan.viewColumn ?? vscode.ViewColumn.Active, preserveFocus: true },
      { retainContextWhenHidden: true },
    );
    trackChatPanel(panel);
    plan?.restore?.().then(undefined, (e: unknown) => {
      this.log.warn(
        `Antigravityのタブを背面で開いた後、見ていたタブを表示し直せませんでした: ${e instanceof Error ? e.message : String(e)}`,
      );
    });
    const chat = this.attach(
      panel,
      cwd,
      { kind: 'new', launch, ...(local === undefined ? {} : { local }) },
      draft,
    );
    try {
      return await chat.startLaunch();
    } catch (error) {
      panel.dispose();
      throw error;
    }
  }
  /** 文書レビューの会話に使えない理由（Issue #2636）。使えるなら`undefined`。 */
  async findReviewProblem(cwd: string): Promise<string | undefined> {
    if (!trusted(cwd)) return '作業フォルダーが、信頼済みで開いている場所ではない';
    try {
      executable();
    } catch {
      return 'AntigravityのCLIが見つからない';
    }
    return findPermissionGrant(homedir()) ?? (await findJailProblem(homedir(), cwd));
  }
  /**
   * 変更を拒否する会話をタブで開く（Issue #2636）。元の会話のフォーカスは奪わない。依頼を送る前に
   * 使えないと分かったときは{@link AntigravityUnavailableError}を投げる。
   */
  async openReview(input: {
    cwd: string;
    modelId: string;
    title: string;
  }): Promise<AntigravityReadOnlySession> {
    // 担当を決めた後に、許可が足されたりCLIが消えたりしていることがある
    const problem = await this.findReviewProblem(input.cwd);
    if (problem !== undefined) throw new AntigravityUnavailableError(problem);
    const panel = vscode.window.createWebviewPanel(
      viewType,
      input.title,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: true },
      { retainContextWhenHidden: true },
    );
    const { modelId, title } = input;
    const source: Source = {
      kind: 'new',
      autoHandoff: false,
      autoApprove: false,
      review: { modelId, title },
    };
    const chat = this.attach(panel, input.cwd, source, '');
    try {
      return await chat.startReview();
    } catch (error) {
      panel.dispose();
      throw error;
    }
  }
  private attach(panel: vscode.WebviewPanel, cwd: string, source: Source, draft: string): Chat {
    const chat = new Chat(panel, cwd, source, draft, this, this.context.extensionUri);
    this.tabs.add(chat);
    panel.onDidDispose(() => {
      const endpoint = chat.endpoint();
      if (endpoint) this.onSessionEnded?.(endpoint);
      this.tabs.delete(chat);
      if (chat.mcp.latest.size) this.onMcpChanged?.();
      chat.dispose();
      this.onSessionsChanged?.();
    });
    // 接続前のローカルの会話も使用中に数えるため、開いた時点で他ウィンドウへ伝える（Issue #2434）。
    // 通知が投げてもタブを片付けられるよう、閉じたときの処理を登録してから呼ぶ
    this.onSessionsChanged?.();
    return chat;
  }
  sidebarData(section: 'agyModels' | 'agyAccount' | 'agyMcp', signal: AbortSignal) {
    const cwd = currentWorkspaceFolder()?.uri.fsPath ?? '';
    check(cwd);
    if (section === 'agyAccount') return sidebarAccount(cwd, signal);
    if (section === 'agyMcp')
      return sidebarMcp(
        cwd,
        [...this.tabs].filter((tab) => tab.cwd === cwd).map((tab) => tab.mcp),
      );
    return sidebarModels(cwd, signal);
  }
  async sidebarAction(message: Record<string, unknown>, signal: AbortSignal) {
    const cwd = currentWorkspaceFolder()?.uri.fsPath ?? '';
    check(cwd);
    if (message['type'] === 'agyLogin') return loginAgy(signal);
    if (message['type'] === 'agyChangeMcp') {
      await changeSidebarMcp(
        cwd,
        message,
        () => !signal.aborted && trusted(cwd) && currentWorkspaceFolder()?.uri.fsPath === cwd,
      );
    }
  }
  private async offerLogin() {
    if (!this.showAccount) return;
    if (await vscode.window.showErrorMessage(loginHint, 'アカウントを開く')) {
      try {
        await this.showAccount();
      } catch {
        void vscode.window.showErrorMessage('アカウント画面を開けませんでした。' + loginHint);
      }
    }
  }
  async history(cwd = currentWorkspaceFolder()?.uri.fsPath ?? '') {
    check(cwd);
    const acp = new Acp(executable(), cwd, {
      update: () => {},
      permission: async () => undefined,
      closed: () => {},
    });
    try {
      const caps = await acp.initialize();
      if (!record(caps.sessionCapabilities).list || !caps.loadSession)
        throw new Error('このCLIは会話の一覧と再開に対応していません。');
      const items: vscode.QuickPickItem[] = [];
      const seen = new Set<string>();
      let cursor = '';
      for (;;) {
        const page = await acp.request('session/list', { cwd, ...(cursor ? { cursor } : {}) });
        for (const row of rows(page.sessions)) {
          const id = str(row.sessionId);
          if (id && row.cwd === cwd)
            items.push({
              label: str(row.title) || id,
              description: str(row.updatedAt),
              detail: id,
            });
        }
        cursor = str(page.nextCursor);
        if (!cursor || seen.has(cursor)) break;
        seen.add(cursor);
      }
      if (!items.length) {
        void vscode.window.showInformationMessage(
          'このフォルダーにはAntigravityの会話がありません。',
        );
        return;
      }
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: 'Antigravityの会話を再開',
      });
      if (picked?.detail) this.open(cwd, { kind: 'load', sessionId: picked.detail });
    } catch (e) {
      if (!reason(e).includes(loginHint) || !this.showAccount) throw e;
      await this.offerLogin();
    } finally {
      acp.dispose();
    }
  }
}

class Chat implements ActiveComposerTarget {
  activeSequence = nextActivePanelSequence();
  sessionId = '';
  private acp?: Acp;
  private registration: SessionMessagingRegistration | undefined;
  private advisor: Advisor | undefined;
  readonly messagingId = randomUUID();

  private review: AntigravityReadOnlySession | undefined;
  private jail: ReviewJail | undefined;
  /** 会話に追加したリポジトリ（Issue #2420）。接続するときに記録から引く。 */
  roots: readonly PinnedRoot[] = [];
  /** 守れなくなったリポジトリを、利用者が外すと選んだか。会話IDが決まったら記録する。 */
  private rootsDropped = false;
  /**
   * 分岐元を読めないVS Codeで、守りを確かめないまま開くと利用者が選んだか（Issue #2859）。
   * VS Codeを更新して開き直せば守りを引き継げるよう、この会話と分岐先には記録を残さない。
   */
  rootsUnverified = false;
  /** 追加したリポジトリの許可（Issue #2420）。接続するたびに実パスを確かめ直す。 */
  private rootGrants: readonly RootGrant[] = [];
  /** 隔離の中で書けなくする場所（Issue #2776）。リモートを隠す隔離へ組み直すときにも使う。 */
  private protectedPaths: readonly string[] = [];
  /** CLIが`additionalDirectories`を受けるか。接続するまで分からない。 */
  private rootsSupported = false;
  /** 追加するリポジトリを変えて開き直している途中か。重ねて開き直さないため。 */
  private reopening = false;
  private autoModelHelper: AgyAutoModel | undefined;
  /** ローカルのモデルで動いている会話の推論先（Issue #2671）。モデルの切り替えと外部連携を止める。 */
  private localPlan: AntigravityLocalPlan | undefined;
  /** 「新しい会話」「ここから分岐」のために推論先を照合し直している途中か（Issue #2676）。 */
  private openingLocal = false;
  /**
   * 内容を外部（クラウドのモデル・他の会話）へ渡してはならない会話か（Issue #2671）。照合の前や、
   * 接続が切れた後も、記録が残っていれば真。
   */
  get isLocal(): boolean {
    return (
      this.localPlan !== undefined ||
      (this.source.kind === 'new' && this.source.local !== undefined) ||
      (this.sessionId !== '' && this.manager.local?.mustStayLocal(this.sessionId) === true)
    );
  }
  /** 画面の準備ができるまでの通知。レビューの会話は画面を待たずに始めるため、溜めて後で渡す。 */
  private beforeReady: Event[] | undefined;
  private get reviewSource() {
    return this.source.kind === 'new' ? this.source.review : undefined;
  }

  private historyTitle = DEFAULT_TITLE;
  /** このタブで最初に応答のあった依頼文。 */
  private firstPrompt: string | undefined;
  /** このタブから送った依頼に応答があった。 */
  private answered = false;
  /**
   * 履歴とグループに残すため、会話を書き留める（Issue #2688）。開いただけでは、発話の無い会話や
   * 文書レビューの会話を開き直したものと区別できないので、送った依頼に応答があってから残す。
   */
  private noteForHistory(): void {
    if (!this.answered || !this.sessionId || this.reviewSource || !trusted(this.cwd)) return;
    this.manager.onHistoryNote?.({
      threadId: this.sessionId,
      cwd: this.cwd,
      // 仮の見出しで、記録済みの見出しを上書きしない
      title: this.historyTitle === DEFAULT_TITLE ? undefined : this.historyTitle,
      firstPrompt: this.firstPrompt,
      updatedAt: Date.now(),
    });
    this.noteFork(this.sessionId);
  }
  /**
   * この会話を分岐で開いたなら、分岐元を1回だけ残す（Issue #2721）。履歴に載らない会話は系列で
   * 「未解決」になるため、履歴へ書き留めるときに合わせる。
   */
  private noteFork(sessionId: string): void {
    const { state } = this;
    const parent = state?.branchedFrom;
    if (!state || parent === undefined) return;
    delete state.branchedFrom;
    this.post({ type: 'forkNoted' });
    reportForkLink('antigravity', parent, sessionId);
  }
  private noteAnswered(): void {
    if (this.answered) return;
    this.answered = true;
    this.noteForHistory();
  }
  endpoint(): SessionEndpoint | undefined {
    if (!this.sessionId || !trusted(this.cwd)) return;
    return {
      provider: 'antigravity',
      threadId: this.sessionId,
      cwd: this.cwd,
      title: this.historyTitle,
      session: this,
      process:
        this.live && this.acp?.running && this.state?.sessionId === this.sessionId
          ? this.acp
          : undefined,
      ended: this.acp?.running === false,
      request: this.acp?.activeRequests,
      history: () => this.automation.recentHistory(),
      historyScope: () => this.automation.historyScope(),
      reveal: () => this.panel.reveal(),
    };
  }

  /**
   * 利用者の回答か承認を待っている項目（Issue #2877）。応答を止めた後も確認画面だけは
   * 残ることがあるが、答えても使われないので出さない。
   */
  private waitingItems(): McAntigravityWaiting[] {
    if (!this.turns || this.stopping) return [];
    return [
      ...this.questions.list().map((item) => ({ ...item, kind: 'codexPrompt' as const })),
      ...Array.from(this.permissions)
        .filter(([, { generation }]) => generation === this.generation)
        .map(([id, { summary, createdAt }]) => ({
          id,
          kind: 'toolApproval' as const,
          summary,
          createdAt,
        })),
    ];
  }

  /** 一覧の行に出す、タブだけが持つ状態（Issue #2654）。 */
  listState(): Pick<McAntigravitySource, 'running' | 'waiting' | 'model' | 'mode' | 'tab'> {
    const { state } = this;
    const toOption = ({ id, name }: { id: string; name: string }) => ({ id, label: name || id });
    return {
      running: this.turns > 0,
      waiting: this.waitingItems(),
      model: state?.model ?? '',
      mode: state?.mode ?? '',
      tab: {
        models: (state?.models ?? []).map(toOption),
        modes: (state?.modes ?? []).map(toOption),
        queued: this.queue.length,
        isStopping: this.stopping,
        hasInterrupt: this.interruptNext !== undefined,
        acceptsImages: state?.image === true,
        turnsRevision: this.turnLog.revision,
        autoModel: this.autoModel()?.runner.view(),
        ...(this.reviewSource
          ? {}
          : {
              compaction: this.compaction.view(),
              compactionProblem: findCompactProblem(this.availableCommands),
            }),
        roots: this.canChangeRoots()
          ? this.roots.map(({ path, access }) => ({ path, access }))
          : undefined,
        localModel: this.localModelRef(),
      },
    };
  }

  /**
   * 設定欄で使用量と解放予定を調べるモデル（Issue #2437）。照合前は記録から取る。
   * 記録の隔離HOMEの名前は画面へ渡さない。
   */
  private localModelRef(): LocalModelRef | undefined {
    if (!this.isLocal) return undefined;
    const plan = this.localPlan ?? (this.source.kind === 'new' ? this.source.local : undefined);
    const stored = this.sessionId ? this.manager.local?.selectionOf(this.sessionId) : undefined;
    const ref = localModelRefOf(plan?.launch, stored);
    return (
      ref && {
        endpointId: ref.endpointId,
        modelId: ref.modelId,
        modelDigest: ref.modelDigest,
        ...(ref.baseUrl === undefined ? {} : { baseUrl: ref.baseUrl }),
      }
    );
  }

  /** 会話にリポジトリを追加できるか（Issue #2420）。文書レビューと連携中の会話は対象外。 */
  private canChangeRoots(): boolean {
    // 確かめないまま開いた会話で足すと、引き継ぐはずだった守りの無い記録が残る（Issue #2859）
    return this.rootsSupported && !this.rootsUnverified && !this.reviewSource && !this.registration;
  }

  /**
   * 追加するリポジトリを変える（Issue #2420）。隔離と`additionalDirectories`は起動時にしか
   * 決められないので、このタブを閉じ、同じ会話を新しいタブで開き直す。応答中は断る。
   */
  private async reopenWithRoots(state: State, roots: readonly SessionRoot[]): Promise<void> {
    if (this.rootsUnverified)
      throw new Error(
        '分岐元を確かめないまま開いた会話では、リポジトリを変えられません。VS Codeを更新して開き直してください。',
      );
    if (!this.canChangeRoots()) throw new Error('この会話ではリポジトリを追加できません。');
    if (this.reopening)
      throw new Error('リポジトリを変えている途中です。終わってから変えてください。');
    const busy = (): boolean =>
      this.turns > 0 || this.queue.length > 0 || this.interruptNext !== undefined;
    if (busy()) throw new Error('応答中は変えられません。応答が終わってから変えてください。');
    this.reopening = true;
    try {
      await this.reopen(state, roots, busy);
    } finally {
      this.reopening = false;
    }
  }

  private async reopen(
    state: State,
    roots: readonly SessionRoot[],
    busy: () => boolean,
  ): Promise<void> {
    // 前から足してあるものは、足したときの場所のまま引き継ぐ
    const before = new Map(this.roots.map((root) => [root.path, root.realPath]));
    const pinned = pinRoots(
      roots.map((root) => {
        const realPath = before.get(root.path);
        return realPath === undefined ? root : { ...root, realPath };
      }),
      this.cwd,
    );
    const readOnly = readOnlyRealPaths(pinned.grants);
    if (readOnly.length) {
      const problem = await findRootJailProblem(readOnly);
      if (problem !== undefined)
        throw new Error(
          `${problem}。読み取り専用では追加できません（編集もできるリポジトリは追加できます）。`,
        );
    }
    const assertUnchanged = () => {
      if (!this.live || busy() || this.locked || this.stopping)
        throw new Error('会話の状態が変わりました。確かめてから変え直してください。');
    };
    // 確かめている間に応答が始まったり、接続が切れたりしていれば開き直さない
    assertUnchanged();
    // 開き直した会話へ渡せない設定なら、タブを閉じる前に断る
    if (!hasUsableSettings(state)) throw new Error('モデルとモードを選択し直してください。');
    const { sessionId, cwd } = this;
    // 開き直す会話は記録からリポジトリを引く（Issue #2776）。記録できなければ、今の会話を閉じない
    // 別のウィンドウで同じ会話に足した分を、このタブの古い一覧で消さない
    const refusal = this.manager.rootsRefusal(sessionId, this.roots);
    if (refusal !== undefined) throw new Error(refusal);
    await this.manager.saveRoots(sessionId, pinned.roots);
    try {
      assertUnchanged();
    } catch (e) {
      await this.manager.saveRoots(sessionId, this.roots);
      throw e;
    }
    this.manager.closeConversations(cwd, sessionId);
    const inherited = inheritedFrom(state);
    const compactThreshold = this.compaction.thresholdPercent;
    const exited = this.acp?.exited;
    this.panel.dispose();
    // 前のagyが終わってから開き直す。同じ会話の記録を2つのプロセスが同時に触らないように。
    // 強制終了（`KILL_ESCALATION_DELAY_MS`）より少し長く待ち、それでも終わらなければ開き直す
    if (exited) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        exited,
        new Promise((resolve) => (timer = setTimeout(resolve, REOPEN_EXIT_WAIT_MS))),
      ]);
      clearTimeout(timer);
    }
    this.manager.open(cwd, {
      kind: 'load',
      sessionId,
      compactThreshold,
      branchedFrom: state.branchedFrom,
      ...inherited,
    });
  }

  /**
   * モデルの自動選択（Issue #2426）。文書レビューの会話はモデルを固定するので使えない。
   * 保存先が無ければ`undefined`。
   */
  private autoModel(): AgyAutoModel | undefined {
    const store = this.manager.autoModelStore;
    if (!store || this.reviewSource || this.localPlan) return undefined;
    this.autoModelHelper ??= new AgyAutoModel(
      {
        sessionId: () => this.sessionId,
        currentModel: () => this.state?.model ?? '',
        busy: () => this.turns > 0,
        switchModel: (model) => this.switchModelAuto(model),
        note: (text) => this.post({ type: 'status', text }),
        isVisible: () => this.panel.visible,
        reveal: () => this.panel.reveal(),
        log: this.manager.log,
      },
      store,
    );
    return this.autoModelHelper;
  }

  /** 自動選択を有効にするか（`null`は解除）。できなければ理由を返す。 */
  private async changeAutoModel(
    state: State,
    request: AutoModelRequest | null,
  ): Promise<string | undefined> {
    const runner = this.autoModel()?.runner;
    if (!runner) return 'この会話ではモデルを自動で選べません';
    if (request !== null) {
      const missing = [request.light, request.heavy].find(
        (model) => !state.models.some((choice) => choice.id === model),
      );
      if (missing !== undefined) return `「${missing}」はこの会話で使えるモデルの一覧にありません`;
    }
    const error = await (request === null
      ? runner.disable('設定欄で解除されたため')
      : runner.enable(request.light, request.heavy, request.amount));
    this.manager.onSessionsChanged?.();
    return error;
  }

  /** 自動圧縮のしきい値を変える（Issue #2720）。`null`はCLIの既定へ戻す。 */
  private changeCompactThreshold(value: number | null): void {
    if (this.reviewSource) throw new Error('文書レビューの会話では、しきい値を指定できません。');
    const problem = value === null ? undefined : findCompactProblem(this.availableCommands);
    if (problem !== undefined) throw new Error(problem);
    this.compaction.setThreshold(value ?? undefined);
    this.manager.onSessionsChanged?.();
  }

  /**
   * ターンが終わったときに使用率を見て、しきい値を越えていれば圧縮を1回だけ頼む（Issue #2720）。
   * 続けて送る指示や引き継ぎがあれば頼まず、次のターンの終わりに見直す。頼んだら`true`を返す。
   */
  private compactAtThreshold(
    state: State,
    acp: Acp,
    turn: { success: boolean; handoffStarted: boolean },
  ): boolean {
    if (this.reviewSource || findCompactProblem(this.availableCommands) !== undefined) return false;
    const why = this.compaction.request({
      busy:
        !turn.success ||
        this.turns > 0 ||
        this.locked ||
        this.queue.length > 0 ||
        this.takeoverRefusal() !== undefined,
      handoffStarted: turn.handoffStarted,
    });
    if (why === undefined) return false;
    this.manager.log.info(`自動圧縮のしきい値で圧縮を要求する: ${why}`);
    const { model, mode } = state;
    void this.send(
      state,
      acp,
      { type: 'send', text: COMPACT_PROMPT, model, mode },
      'compact',
    ).catch((e: unknown) => {
      this.noteCompaction(this.compaction.fail(reason(e)));
      // 送る前に断られたときは圧縮のターンが無いので、ここでループを続ける
      this.automation.loop.release();
    });
    // 送信の通知で状態文が消えるので、送った後に出す
    if (this.compaction.running)
      this.post({ type: 'status', text: `${why}になったため、圧縮しています。` });
    return true;
  }

  /** 頼んだ圧縮の結果を会話に出す。 */
  private noteCompaction(failure: string | undefined): void {
    if (failure !== undefined)
      this.manager.log.warn(`自動圧縮のしきい値による圧縮に失敗した: ${failure}`);
    this.manager.onSessionsChanged?.();
    // 会話ごと止まったときは、止まった理由と続け方が既に出ている
    if (!this.live) return;
    this.post({
      type: 'status',
      text: failure === undefined ? '圧縮が終わりました。使用率は次の応答から下がります。' : '',
    });
    // 状態文は、続けて送る指示の通知で消える。失敗の理由は、利用者が次に操作するまで残す
    if (failure !== undefined)
      this.post({
        type: 'error',
        text: `圧縮できませんでした。使用率が下がるまで頼み直しません: ${failure}`,
      });
  }

  /** 自動選択でモデルを変える。戻す関数は、変えた後に利用者が別のモデルを選んでいれば何もしない。 */
  private async switchModelAuto(model: string): Promise<UndoSwitch> {
    const { state, acp } = this;
    if (!state || !acp || !this.live) throw new Error('CLIとつながっていません');
    if (!state.models.some((choice) => choice.id === model))
      throw new Error('この会話で使えるモデルの一覧にありません');
    if (this.locked) throw new Error('設定の変更中です');
    const previous = state.model;
    await this.changeSetting(state, acp, 'model', model, 'autoModel');
    return async () => {
      if (this.state !== state || this.acp !== acp || !this.live || state.model !== model) return;
      if (this.turns || this.locked || previous === '') return;
      await this.changeSetting(state, acp, 'model', previous, 'autoModel');
    };
  }

  /**
   * 手動の送信を、自動選択を通してから送る（Issue #2426）。止めたときは本文を入力欄へ戻す。
   * `listImages`は一覧から届いた画像（Issue #2717）で、送らなかったときは本文と一緒に戻す。
   * 待ち行列・割り込み・自動の送信は、応答中のターンのモデルを変えないため選び直さない。
   */
  private async sendChosen(
    state: State,
    acp: Acp,
    m: Extract<Action, { type: 'send' }>,
    source: 'manual' | 'list',
    listImages: readonly Attachment[] = [],
    delivery?: PendingDelivery,
  ): Promise<Fields | undefined> {
    const runner = this.autoModel()?.runner;
    if (!runner?.isActive) return this.send(state, acp, m, source, undefined, listImages, delivery);
    // 画面が古い値を見ていたら、切り替える前に断る
    this.checkSend(state, m);
    const before = state.model;
    const attachments = source === 'manual' ? this.box.snapshot().length : listImages.length;
    /** 送らなかった指示を入力欄へ戻す。 */
    const giveBack = (): void => {
      if (this.abort.signal.aborted) return;
      this.post({ type: 'insert', text: m.text });
      this.giveBackInstructions(m.overrides);
      const lost = this.returnImages(listImages);
      if (lost !== '') this.post({ type: 'error', text: lost });
    };
    // 一覧へは受け付けたと返した後なので、送る前の失敗でも一覧の下書きはもう無い
    const giveBackToTab = (): void => {
      if (source === 'list') giveBack();
    };
    const prepared = await runner
      .prepare(m.text, attachments, this.abort.signal)
      .catch((e: unknown) => {
        this.giveBackInstructions(m.overrides);
        giveBackToTab();
        throw e;
      });
    if (prepared.kind === 'stop') {
      giveBack();
      return undefined;
    }
    // 自動で切り替えたときだけ、切り替えた後のモデルで送る。`send`の照合は画面が見ていた値を比べる
    const message = state.model !== before ? { ...m, model: state.model } : m;
    let result: Fields | undefined;
    try {
      // 待つ間に設定などが変わっていれば送らない。`send`の中の失敗は`send`が戻す
      try {
        this.checkSend(state, message);
        if (delivery && this.turns)
          throw new Error(
            'モデルを選ぶ間に別の応答が始まったため、レビュー指摘を送りませんでした。',
          );
      } catch (e) {
        giveBackToTab();
        throw e;
      }
      result = await this.send(state, acp, message, source, undefined, listImages, delivery);
    } catch (e) {
      await prepared.onFailed();
      throw e;
    }
    await (result === undefined ? prepared.onFailed() : prepared.onSent('sent'));
    return result;
  }

  private childRecordsIn(home: string): AntigravityChildRecords {
    return new AntigravityChildRecords(nodeFileSystem, home, (m) => this.manager.log.warn(m));
  }

  /** 会話詳細に出すやり取り（Issue #2712）。 */
  async turnSource(): Promise<AntigravityTurnSource> {
    check(this.cwd);
    if (!this.turnLog.hasLaunches) return this.turnLog.source();
    return this.turnLog.source(await this.childRecords.read(this.sessionId));
  }

  private readonly childReads = new Map<string, Promise<AntigravityChildRead>>();

  /** この会話の子の全文（Issue #2714）。同じ子を読んでいる間の要求は、その結果を共有する。 */
  readChild(childId: string): Promise<AntigravityChildRead> {
    const running = this.childReads.get(childId);
    if (running !== undefined) return running;
    const read = this.readChildOnce(childId).finally(() => this.childReads.delete(childId));
    this.childReads.set(childId, read);
    return read;
  }

  /** 読む前と後に、この会話の子かを確かめる。 */
  private async readChildOnce(childId: string): Promise<AntigravityChildRead> {
    const { sessionId } = this;
    // 信頼が外れたときも例外にせず`denied`で返し、画面に表示済みの本文を閉じさせる
    const isOwn = async (): Promise<boolean> =>
      trusted(this.cwd) &&
      this.sessionId === sessionId &&
      this.turnLog.hasChild(childId, await this.childRecords.read(sessionId));
    if (!(await isOwn())) return { ok: false, code: 'denied' };
    const read = await readAntigravityChild(
      nodeFileSystem,
      this.childRecords.home,
      sessionId,
      childId,
    );
    return (await isOwn()) ? read : { ok: false, code: 'denied' };
  }

  /**
   * 一覧に出すユーザーの設定を読むHOME（Issue #2875）。端末のモデルの会話は隔離HOMEで動き、利用者の
   * HOMEのスキル・MCPを読まない。隔離HOMEが決まる前は`null`。
   */
  private capabilitiesHome(): string | null {
    if (!this.isLocal) return homedir();
    const home = this.localPlan?.homeDir ?? this.agyHome;
    return home === homedir() ? null : home;
  }

  /** 会話で使えるスキル・MCPの一覧（Issue #2404）。CLIへは問い合わせず、控えた材料と設定から作る。 */
  capabilities(): Promise<CapabilitiesView> {
    check(this.cwd);
    return readAntigravityCapabilities({
      cwd: this.cwd,
      home: this.capabilitiesHome(),
      injectedMcp: this.injectedMcp,
      availableCommands: this.availableCommands,
    });
  }

  /**
   * 一覧からの操作（Issue #2654）。断るときは理由を例外で返し、タブの入力欄には触れない。
   * 受け付けた後に送信が失敗したときは、一覧へはもう結果を返しているので、タブから送ったときと
   * 同じく本文をタブの入力欄へ戻す（`send`のcatch）。
   */
  async controlFromList(m: McAntigravityAction): Promise<ListControlOutcome> {
    check(this.cwd);
    // つながっていないときに確かめる先がタブなので、表示だけは接続の確認より先に通す
    if (m.action === 'reveal') {
      this.panel.reveal();
      return 'done';
    }
    const { state, acp } = this;
    if (!state || !acp || !this.endpoint()?.process)
      throw new Error('CLIとつながっていません。タブを確かめてください。');
    if (this.stopping) throw new Error('停止の処理中です。終わってから操作してください。');
    if (m.action === 'interrupt') {
      if (!this.turns) throw new Error('応答していないので、中断するものがありません。');
      await this.handle({ type: 'stop' });
      return 'done';
    }
    // CLIへは何も送らず、次の手動の送信から効くので、応答中でも変えられる
    if (m.action === 'changeSetting' && m.setting === 'autoModel') {
      const error = await this.changeAutoModel(state, m.value);
      if (error !== undefined) throw new Error(error);
      return 'done';
    }
    if (m.action === 'changeSetting' && m.setting === 'compactThreshold') {
      this.changeCompactThreshold(m.value);
      return 'done';
    }
    if (this.locked) throw new Error('設定の変更中です。終わってから操作してください。');
    if (this.automation.loop.running)
      throw new Error('ループの実行中です。タブでループを止めてから操作してください。');
    if (m.action === 'changeSetting' && m.setting === 'roots') {
      await this.reopenWithRoots(state, m.value);
      return 'done';
    }
    if (m.action === 'changeSetting') {
      if (this.turns || this.queue.length)
        throw new Error('応答中は変えられません。応答が終わってから変えてください。');
      const choices = m.setting === 'model' ? state.models : state.modes;
      if (!choices.some((choice) => choice.id === m.value))
        throw new Error('この会話では選べない値です。一覧を確かめてください。');
      await this.handle({ type: m.setting, id: m.value, fromList: true });
      return 'done';
    }
    const { text, model, mode } = m;
    if (model !== state.model || mode !== state.mode)
      throw new Error(
        'モデルか実行モードがタブ側で変わりました。今の設定を確かめてから送り直してください。',
      );
    if (this.review?.busy) throw new Error('文書レビューの応答が終わってから送ってください。');
    const attachments = m.attachments ?? [];
    if (this.turns) {
      // 待ち行列と割り込みの1件は画像を持てない。断れば、本文と添付は一覧の下書きに残る
      if (attachments.length)
        throw new Error('応答中は画像を付けて送れません。応答が終わってから送ってください。');
      if (this.box.snapshot().length)
        throw new Error(
          'タブの入力欄に未送信の画像があるため、待ち行列へ入れられません。応答が終わってから送ってください。',
        );
      if (m.sendMode === 'interrupt')
        return this.interruptWith(state, { type: 'send', text, model, mode });
      await this.handle({ type: 'queue', text, model, mode, overrides: {} });
      return 'queued';
    }
    const message = { type: 'send' as const, text, model, mode };
    this.checkSend(state, message);
    const images = this.readListImages(state, attachments);
    this.automation.interrupt();
    // 応答の終わりは待たない。受け付けた後の失敗は、タブから送ったときと同じくタブに出す。
    void this.sendChosen(state, acp, message, 'list', images).catch((e) =>
      this.post({ type: 'error', text: reason(e) }),
    );
    return 'sent';
  }

  /** 一覧から届いた画像を、タブの入力欄と同じ上限で確かめる（Issue #2717）。1枚でも駄目なら送らない。 */
  private readListImages(state: State, inputs: readonly AttachmentInput[]): Attachment[] {
    if (inputs.length > 0 && !state.image)
      throw new Error('この会話は画像を受け取れません。画像を外してから送ってください。');
    const box = new AttachmentBox();
    for (const { name, dataUrl } of inputs) {
      const added = box.add(name, dataUrl);
      if ('reason' in added) throw new Error(`${name}: ${added.reason}`);
    }
    return box.take();
  }

  /**
   * レビュー指摘の送り先としての会話（Issue #2718）。文書レビューの会話は編集できないので外す。
   * ループの実行中や停止の途中など、送っても必ず断る間も候補に出さない。
   */
  reviewSession(): LocalReviewSession | undefined {
    const endpoint = this.endpoint();
    if (!endpoint?.process || endpoint.ended || this.reviewSource || !trusted(this.cwd))
      return undefined;
    // 応答が始まる前に届くのを待つ1件があるのは、モデルの自動選択の途中。重ねて送らない
    const isPreparing = this.deliveries.length > 0 && !this.turns;
    if (this.locked || this.stopping || this.automation.loop.running || isPreparing)
      return undefined;
    // 許可の拒否などで中断扱いになった応答の後は、待ち行列を進めずに戻す。積んでも届かない
    if (this.turns > 0 && !this.automation.canSendQueued) return undefined;
    if (!this.state || !hasUsableSettings(this.state) || this.takeoverRefusal() !== undefined)
      return undefined;
    const isWaiting = this.pendingPermissions > 0 || this.questions.size > 0;
    return {
      provider: 'antigravity',
      threadId: this.sessionId,
      title: this.historyTitle,
      cwd: this.cwd,
      activity: isWaiting ? 'approvalPending' : this.turns > 0 ? 'running' : 'idle',
    };
  }

  /**
   * レビュー指摘を送る（Issue #2718）。応答中なら待ち行列に積み、照合用の項目idを返す。
   * 応答中でなければその場で送り、CLIに届いたか、届かずに終わったかが決まるまで待つ。
   * 入力欄の画像は利用者が別の発言のために用意したものなので、一緒に送らず残す。
   */
  async sendReviewFeedback(text: string): Promise<ReviewFeedbackDelivery> {
    const { state, acp } = this;
    if (!state || !acp || !this.reviewSession()) return { result: 'sessionUnavailable' };
    const message = { type: 'send' as const, text, model: state.model, mode: state.mode };
    try {
      this.checkSend(state, message);
      if (this.turns) {
        const id = this.enqueue({ ...message, type: 'queue' }, true);
        return { result: 'queued', queuedId: this.queuedIdOf(id) };
      }
      this.automation.interrupt();
    } catch (e) {
      this.post({ type: 'error', text: reason(e) });
      return { result: 'deliveryFailed' };
    }
    const isDelivered = await new Promise<boolean>((resolve) => {
      const item = { id: ++this.queueId, text, isReview: true, onSettled: resolve };
      this.deliveries = [...this.deliveries, item];
      // 応答の終わりは待たない。届いた後の失敗は、一覧からの送信と同じくタブに出す
      void this.sendChosen(state, acp, message, 'list', [], item)
        .then((result) => this.settleDelivery(item, result !== undefined))
        .catch((e: unknown) => {
          this.settleDelivery(item, false);
          this.post({ type: 'error', text: reason(e) });
        });
    });
    return { result: isDelivered ? 'sent' : 'deliveryFailed' };
  }

  /** 渡した1件が届いたか、届かずに終わったかを決める。先に決まっていれば何もしない。 */
  private settleDelivery(item: PendingDelivery | undefined, isDelivered: boolean): void {
    if (item === undefined || !this.deliveries.includes(item)) return;
    this.deliveries = this.deliveries.filter((other) => other !== item);
    if (!isDelivered) this.noteCancelled([item]);
    item.onSettled?.(isDelivered);
    this.manager.onSessionsChanged?.();
  }

  /**
   * 待ち行列と、送らずに取り除いた項目（Issue #2718）。待ち行列はタブのメモリにしか無いので、
   * 別のタブ（再読み込みの前など）が積んだ項目には`undefined`を返す。空の待ち行列を返すと、
   * 届いていない指摘が送信済みになる。CLIへ渡した直後の1件も、届くまでは待ち行列にあるものとする。
   */
  reviewQueueState(queuedId: string | undefined): ReconcileChatState | undefined {
    if (!queuedId?.startsWith(this.queueKey)) return undefined;
    const waiting = [...this.deliveries, ...this.queue];
    return {
      queued: waiting.map(({ id, text }) => ({ id: this.queuedIdOf(id), text })),
      cancelledQueued: this.cancelledQueue,
    };
  }

  private queuedIdOf(id: number): string {
    return this.queueKey + id;
  }

  private enqueue(m: Extract<Action, { type: 'queue' }>, isReview = false): number {
    const id = ++this.queueId;
    this.queue.push({ ...m, id, isReview });
    this.postQueue();
    return id;
  }

  /** 届かなかった項目を控える。一度に戻す分は、照合が済むまで上限を超えても捨てない。 */
  private noteCancelled(items: readonly PendingDelivery[]): void {
    this.cancelledQueue = [
      ...this.cancelledQueue,
      ...items.map(({ id, text }) => ({ id: this.queuedIdOf(id), text })),
    ].slice(-Math.max(MAX_CANCELLED_QUEUED, items.length));
    if (items.some(({ isReview }) => isReview))
      this.post({ type: 'status', text: REVIEW_RETURNED_NOTICE });
  }

  /**
   * 待ち行列から送らずに取り除いた項目を控え、本文を入力欄へ戻す。まとめて戻すと1つの発言になるので、
   * 依頼単位の指定も合わせる。同じ指示の指定が食い違うときは、先に積んだ項目のものを残す。
   */
  private returnQueued(items: readonly PendingDelivery[]): void {
    this.noteCancelled(items);
    for (const { text, overrides } of items) {
      this.post({ type: 'insert', text });
      this.giveBackInstructions(overrides);
    }
    this.postQueue();
  }

  /** 送れなかった画像をタブの入力欄へ戻す。空きが無くて戻せなかったものがあれば、その説明を返す。 */
  private returnImages(images: readonly Attachment[]): string {
    if (images.length === 0) return '';
    const lost = images.filter((item) => 'reason' in this.box.add(item.name, toDataUrl(item)));
    this.post({ type: 'attachments', items: this.box.snapshot() });
    return lost.length === 0
      ? ''
      : `入力欄に空きが無いため、画像を戻せませんでした（${lost.map((item) => item.name).join('、')}）。添付し直してください。`;
  }

  /**
   * 応答を止めて、止まったらこの1件を送る（Issue #2400）。ACPの取消は通知で、取消を求めただけでは
   * 止まったか分からないので、送るのは`session/prompt`の応答が返った後（`send`のfinally）にする。
   */
  private async interruptWith(
    state: State,
    message: Extract<Action, { type: 'send' }>,
  ): Promise<ListControlOutcome> {
    if (this.interruptNext)
      throw new Error('割り込みの指示がもう1件待っています。送られてから次を送ってください。');
    // 止める前に確かめる。送れない指示のために応答を止めない
    this.checkSend(state, message);
    this.interruptNext = message;
    try {
      await this.handle({ type: 'stop' });
    } catch (e) {
      this.interruptNext = undefined;
      throw e;
    }
    // 防御のための分岐。停止の要求は待たずに返り、応答の終わりはCLIからの入出力を待つので、
    // この間にfinallyが控えを取り出すことは通常ない
    if (this.interruptNext !== message) return 'sent';
    if (!this.stopping) {
      this.interruptNext = undefined;
      throw new Error('応答を止められませんでした。タブを確かめてください。');
    }
    this.post({ type: 'status', text: '一覧からの割り込みを受けました。止まったら送ります。' });
    this.manager.onSessionsChanged?.();
    return 'interrupting';
  }

  /**
   * 応答が終わったときに、割り込みの1件を取り出す（1回だけ）。CLIとの接続が切れていれば送らず、
   * 本文をタブの入力欄へ戻す。
   */
  private takeInterrupt(acp: Acp): Extract<Action, { type: 'send' }> | undefined {
    const message = this.interruptNext;
    if (!message) return undefined;
    this.interruptNext = undefined;
    if (this.live && this.acp === acp && !this.abort.signal.aborted && this.endpoint()?.process)
      return message;
    this.post({ type: 'insert', text: message.text });
    this.post({
      type: 'error',
      text: 'CLIとの接続が切れたため、割り込みの指示を入力欄に戻しました。',
    });
    return undefined;
  }

  /** 割り込みの1件を送る。待ち行列は残し、この1件の後に続ける。 */
  private sendInterrupt(state: State, acp: Acp, message: Extract<Action, { type: 'send' }>): void {
    void this.send(state, acp, message, 'list').catch((error) => {
      this.post({ type: 'insert', text: message.text });
      this.continueQueue(state, acp, false);
      this.post({ type: 'error', text: reason(error) });
    });
  }

  /** ローカルのモデルで動く会話なら、使用中の判定に渡す形（Issue #2434）。 */
  localUse(endpoints: readonly LocalInferenceEndpoint[]): SharedLocalSession | undefined {
    if (!this.isLocal) return undefined;
    const plan = this.localPlan ?? (this.source.kind === 'new' ? this.source.local : undefined);
    const choice = this.localChoice();
    const localBaseUrl =
      plan?.launch.endpoint.baseUrl ??
      endpoints.find((endpoint) => endpoint.id === choice?.endpointId)?.baseUrl;
    return {
      provider: 'antigravity',
      threadId: this.messagingId,
      title: this.panel.title,
      activity: this.turns ? 'running' : 'idle',
      ...(localBaseUrl === undefined ? {} : { localBaseUrl }),
      ...(choice === undefined ? {} : { modelId: choice.modelId }),
    };
  }

  summary(windowId: string): SessionSummary | undefined {
    if (
      !this.live ||
      !this.registration ||
      this.isLocal ||
      !trusted(this.cwd) ||
      !readSessionMessagingEnabled()
    )
      return;
    const provider = 'antigravity';
    return {
      ref: formatSessionTarget({ windowId, provider, threadId: this.messagingId }),
      provider,
      title: this.panel.title,
      cwd: this.cwd,
      activity: this.turns ? 'busy' : 'idle',
      sameWindow: true,
    };
  }

  async receiveMessage(text: string) {
    const available = () =>
      this.live &&
      !this.isLocal &&
      trusted(this.cwd) &&
      this.registration &&
      readSessionMessagingEnabled() &&
      !this.locked &&
      !this.turns &&
      !this.stopping &&
      !this.automation.loop.running &&
      !this.pendingPermissions;
    const generation = this.generation;
    if (!available()) return { ok: false, error: '会話が使用中か連携が無効です。' };
    const choice = await vscode.window.showWarningMessage(
      '別の会話から届いた内容をAntigravityへ送信しますか？',
      { modal: true, detail: this.panel.title + '\n' + this.cwd + '\n\n' + text },
      '今回だけ送信',
    );
    if (!choice || !available() || generation !== this.generation || !this.state || !this.acp)
      return { ok: false, error: '送信が取り消されました。' };
    const { model, mode } = this.state;
    // send_messageは受付時に返す。応答終了まで待つと、会話間で相互に待つ可能性がある。
    void this.send(this.state, this.acp, { type: 'send', model, mode, text }, 'automatic').catch(
      (e) => this.post({ type: 'error', text: reason(e) }),
    );
    return { ok: true };
  }

  disconnectMessaging() {
    this.registration?.dispose();
    this.registration = undefined;
    if (this.state?.messaging) {
      this.state.messaging = false;
      this.post({ type: 'state', state: this.state });
    }
  }

  private servers(caps: Fields) {
    if (this.source.kind !== 'new' || !this.source.messaging) return [];
    // 会話間連携は、ローカルの会話の内容を他の会話（クラウドのモデル）へ渡せてしまう
    if (this.localPlan) throw new Error('ローカルのモデルの会話では、会話間連携を使えません。');
    if (
      !this.manager.messaging ||
      !readSessionMessagingEnabled() ||
      record(caps.mcpCapabilities).http !== true
    )
      throw new Error('会話間連携の設定とCLIのHTTP MCP対応を確認してください。');
    check(this.cwd);
    // CLIはsession/newの応答を返す前にMCPへ接続するため、タブ固有のIDで先に束縛する。
    this.registration = this.manager.messaging.register('antigravity');
    this.registration.bind(this.messagingId);
    return [
      { name: MESSAGING_MCP_SERVER_NAME, type: 'http', url: this.registration.url, headers: [] },
    ];
  }
  private state?: State;
  private readonly box = new AttachmentBox();
  /** 次の送信だけの任意指示の指定（Issue #2340）。保存しない。 */
  private requestInstructions: RequestInstructionOverrides = {};
  private readonly abort = new AbortController();
  private hasTurnOutput = false;
  private readonly content = new ConversationContent((event) => {
    if (
      this.turns &&
      (event.type === 'image' || (event.type === 'chunk' && event.role !== 'user'))
    ) {
      this.hasTurnOutput = true;
      this.noteAnswered();
    }
    this.post(event);
  });
  private readonly automation = new Automation(
    async (text) => {
      try {
        const state = this.state;
        if (!state || !this.live || this.turns || !this.acp)
          throw new Error('ループを続行できません。');
        await this.send(
          state,
          this.acp,
          { type: 'send', text, model: state.model, mode: state.mode },
          'automatic',
        );
      } catch (e) {
        this.post({ type: 'error', text: reason(e) });
        throw e;
      }
    },
    (event) => this.post(event),
  );
  private readonly queue: (Extract<Action, { type: 'queue' }> & PendingDelivery)[] = [];
  /** 復元点の記録と会話の復元が読む項目（Issue #2419・#2429）。 */
  private readonly restoreTrack = new AntigravityRestoreTrack();
  /** 会話詳細に出すやり取りと、ツールの時間（Issue #2712）。 */
  private readonly turnLog = new AntigravityTurnLog();
  private childRecords = this.childRecordsIn(homedir());
  /** agyのHOME。ローカルの会話では、会話ごとの隔離HOMEになる。 */
  private agyHome = homedir();
  /** 画面に出している、保存先の空きの警告。 */
  private storageWarning = '';
  /** 空きを測った回数。後から始めた測定の結果だけを使う。 */
  private storageChecks = 0;
  private checkpoints: WorkspaceCheckpoints | undefined;
  private queueId = 0;
  /** 項目idの接頭辞。番号はタブごとに1から振るので、別のタブが積んだ項目と区別する。 */
  private readonly queueKey = `${randomUUID()}:`;
  /** 届かなかった項目。直近`MAX_CANCELLED_QUEUED`件だけ持つ。 */
  private cancelledQueue: ReconcileChatState['cancelledQueued'] = [];
  /** CLIへ渡す途中の項目。届いたか、届かずに終わったかが決まるまで持つ。 */
  private deliveries: readonly PendingDelivery[] = [];
  /** 今の応答を始めた依頼。別の応答の通知で、渡す前の項目を届いたことにしないために分ける。 */
  private requested: PendingDelivery | undefined;
  /**
   * 一覧から割り込みで受けた次の1件（Issue #2400）。停止を求めた後、`session/prompt`の応答で
   * 止まったのを確かめてから1回だけ送る。待ち行列の指示より先に送り、待ち行列はそのまま残す。
   */
  private interruptNext: Extract<Action, { type: 'send' }> | undefined;
  private handedOff = false;
  private started = false;
  private locked = false;
  /** モデル・実行モードを設定した経路（Issue #2405）。 */
  private settingTrail: AgySettingTrail = EMPTY_SETTING_TRAIL;
  /** 自動圧縮のしきい値（Issue #2720）。タブのメモリだけに持つ。 */
  private readonly compaction = new AgyCompaction();
  /** 会話から変更中の実行モード。CLIがその変更を通知で返しても、CLIの変更として記録しない。 */
  private modeInFlight: string | undefined;
  private turns = 0;
  private reportTurn: ReturnType<typeof captureHtmlReportTurn> | undefined;
  private generation = 0;
  private readonly notifyUnread: ReturnType<UnreadNotifications['bind']> | undefined;
  readonly mcp = new McpActivity();
  /** 最後に届いた`available_commands_update`の名前（Issue #2404）。接続のたびに捨てる。 */
  private availableCommands: string[] | undefined;
  /** 拡張機能がこの接続の`session/new`・`session/load`で渡したMCPサーバーの名前（Issue #2404）。 */
  private injectedMcp: string[] = [];
  private readonly questions = new ChatQuestions((event) => {
    this.post(event);
    // 質問が増えたか減ったかを、一覧の「入力待ち」へ伝える（Issue #2877）
    this.manager.onSessionsChanged?.();
  });
  /** 確認画面を開いている承認。閉じるまで残る。 */
  private readonly permissions = new Map<
    string,
    { generation: number; summary: string; createdAt: number }
  >();
  private get pendingPermissions(): number {
    return this.permissions.size;
  }
  private readonly runSpans = new AcpRunSpans((p) => p.sessionId === this.sessionId);
  private stopping = false;
  private live = false;
  private draft: string;
  /** 起動画面から始める間だけ入る（Issue #2653）。 */
  private launchDeadline: LaunchDeadline | undefined;
  private launched: ((sessionId: string) => void) | undefined;
  /** 担当CLIの交代（Issue #2428）で使う、発言とツールの控え。 */
  readonly transcript = new TakeoverTranscript();
  /**
   * 交代先として開いた会話の段階（Issue #2428）。`receiving`は隔離の中で受領を待つ間、
   * `prepared`は隔離を外して開き直してから担当が移るまで。どちらの間も送信と承認を断る。
   */
  private takeoverPhase: TakeoverPhase | undefined;
  /** 受領の依頼を送る呼び出しの間だけ立てる。 */
  private takeoverDelivering = false;
  /** 終わったターンの数と、最後のターンが失敗したか。受領の照合に使う。 */
  private turnEnds = 0;
  private lastTurnFailed = false;
  constructor(
    readonly panel: vscode.WebviewPanel,
    readonly cwd: string,
    private readonly source: Source,
    draft: string,
    private readonly manager: AntigravityChats,
    private readonly uri: vscode.Uri,
  ) {
    this.draft = draft;
    this.takeoverPhase = source.takeover;
    this.compaction.setThreshold(source.compactThreshold);
    if (source.kind === 'load') this.sessionId = source.sessionId;
    trackWebviewInputFocus(panel);
    const unread = manager.unreadNotifications;
    this.notifyUnread = unread?.bind(panel, 'antigravity', cwd, () =>
      this.live ? this.sessionId : undefined,
    );
    let wasVisible = panel.visible;
    panel.onDidChangeViewState(() => {
      if (!wasVisible && panel.visible && !unread?.moving(panel)) unread?.clear(panel);
      wasVisible = panel.visible;
      if (panel.active) this.activeSequence = nextActivePanelSequence();
    });
    const web = panel.webview;
    const dist = vscode.Uri.joinPath(uri, 'dist');
    web.options = { enableScripts: true, localResourceRoots: [dist] };
    web.onDidReceiveMessage((value: unknown) => {
      const message = action(value);
      if (!message) return;
      void this.handle(message).catch((e) => {
        if (message.type === 'send' || message.type === 'queue')
          this.post({ type: 'insert', text: message.text });
        this.post({ type: 'error', text: reason(e) });
      });
    });
    const nonce = randomBytes(16).toString('hex');
    const script = web.asWebviewUri(vscode.Uri.joinPath(dist, 'antigravity.js'));
    web.html = `<!doctype html><html lang="ja"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${chatCsp(web.cspSource, nonce)}">
 <style>${chatStyles()}
 .row {display:flex;flex-wrap:wrap;gap:6px;align-items:center}
 .row select {max-width:100%;color:var(--vscode-dropdown-foreground);background:var(--vscode-dropdown-background);padding:4px}
 .row button,#log button {padding:4px 8px!important;width:auto!important}
 #log img,#composer img {max-width:100%;max-height:40vh;display:block}
 .answer {border:1px solid var(--vscode-focusBorder);padding:8px;margin-bottom:8px}
 .answer pre {white-space:pre-wrap;overflow-wrap:anywhere}
 .answer .choices,.answer .actions {display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}
 .answer button {width:auto!important}
 .answer button[aria-pressed=true] {outline:2px solid var(--vscode-focusBorder);font-weight:bold}
 .answer kbd {display:none}
 .answer input {width:100%;box-sizing:border-box;background:var(--vscode-input-background);color:var(--vscode-input-foreground)}
 #composer img{max-height:52px}
 .loopPlan {width:100%;display:grid;grid-template-columns:1fr 1fr;gap:6px}
 .loopPlan label {display:grid;gap:2px;min-width:0}
 .loopPlan textarea,.loopPlan input {box-sizing:border-box;width:100%;min-width:0;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,transparent);padding:4px}
 .loopPlan textarea {height:3.5em;min-height:0}
 .loopPlan input[type=number] {width:6em}
 #composer {max-height:70vh;overflow:auto}
 .queued-list {max-height:6em;overflow:auto}
 .queued-list span {flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
 .body {white-space:pre-wrap;overflow-wrap:anywhere}
 .notice {color:var(--vscode-errorForeground);max-height:8em;overflow:auto}
 .muted {color:var(--vscode-descriptionForeground)}
 .quote-preview {margin:6px 0;padding:6px 8px;border:1px solid var(--vscode-focusBorder,var(--vscode-panel-border));border-radius:4px}
 .quote-preview .quote-source {margin:0 0 4px;overflow-wrap:anywhere}
 .quote-preview .quote-question {display:flex;gap:6px;align-items:center}
 .quote-preview .quote-question input {flex:1;min-width:0;background:var(--vscode-input-background);color:var(--vscode-input-foreground)}
 .quote-preview .quote-excerpt {margin:6px 0;max-height:30vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-family:var(--vscode-editor-font-family,monospace)}
 .quote-preview .notice {color:var(--vscode-descriptionForeground)}
 .quote-preview .error {color:var(--vscode-errorForeground)}
 .quote-preview .quote-actions {display:flex;gap:6px}
 .quote-preview button {width:auto!important}
 </style></head><body><script nonce="${nonce}" src="${script}"></script></body></html>`;
  }
  dispose() {
    this.abort.abort();
    for (const item of this.deliveries) this.settleDelivery(item, false);
    this.checkpoints?.dispose();
    this.advisor?.dispose();
    this.disconnectMessaging();
    this.automation.loop.stop('manual');
    this.live = false;
    this.acp?.dispose();
    this.jail?.dispose();
  }
  /** 文書レビューの会話を始める。開けなければ例外を投げる。 */
  async startReview(): Promise<AntigravityReadOnlySession> {
    this.started = true;
    this.beforeReady = [];
    this.historyTitle = this.panel.title;
    try {
      await this.connect();
    } catch (e) {
      const text = reason(e);
      throw text.includes(loginHint) ? new AntigravityUnavailableError(loginHint) : e;
    }
    if (!this.review || !this.live) throw new Error('会話を開く途中でタブが閉じられた');
    return this.review;
  }
  /** 戻した会話を開き、使える状態になるまで待つ（Issue #2429）。開けなければ例外を投げる。 */
  async startRestored(): Promise<void> {
    this.started = true;
    this.beforeReady = [];
    this.historyTitle = this.panel.title;
    try {
      await this.connect();
    } catch (e) {
      const text = reason(e);
      throw new Error(text.includes(loginHint) ? loginHint : text);
    }
    if (!this.live || !this.sessionId) throw new Error('会話を開く途中でタブが閉じられました。');
    if (this.draft) this.post({ type: 'insert', text: this.draft });
  }

  /**
   * 担当CLIの交代先として会話を開き、使える状態になったらIDを返す（Issue #2428）。
   * 開けなければ例外を投げる。
   */
  async startTakeover(): Promise<string> {
    this.started = true;
    this.beforeReady = [];
    this.historyTitle = this.panel.title;
    try {
      await this.connect();
    } catch (e) {
      const text = reason(e);
      throw new Error(text.includes(loginHint) ? loginHint : text);
    }
    if (!this.live || !this.sessionId) throw new Error('会話を開く途中でタブが閉じられた');
    this.post({
      type: 'status',
      text:
        this.takeoverPhase === 'receiving'
          ? '担当CLIの交代先です。受領を確かめるまで、ファイルの変更・コマンド・MCPは使えず、送信もできません。'
          : '受領を確かめました。担当が移るまで送信できません。',
    });
    return this.sessionId;
  }

  /** 交代先の受領で使う実行モード。編集・コマンド・MCPの前に必ず承認を求めるものに固定する。 */
  private async prepareTakeover(state: State, acp: Acp): Promise<void> {
    if (!state.modes.some((m) => m.id === REVIEW_MODE))
      throw new Error('承認を求める実行モード（' + REVIEW_MODE + '）がこの会話にありません');
    await acp.request('session/set_mode', { sessionId: this.sessionId, modeId: REVIEW_MODE });
    state.mode = REVIEW_MODE;
    this.noteSettings(
      state,
      recordSetting(this.settingTrail, 'mode', { origin: 'takeover', value: REVIEW_MODE }),
    );
  }

  /** 担当CLIの交代（Issue #2428）で、この会話へ送らせない理由。 */
  private takeoverRefusal(): string | undefined {
    if (this.takeoverDelivering) return undefined;
    if (this.takeoverPhase !== undefined)
      return '引き継ぎの受領を待っているため、この会話にはまだ送れません';
    return this.sessionId
      ? this.manager.takeoverOwners?.refusal({ provider: 'antigravity', sessionId: this.sessionId })
      : undefined;
  }

  /** 交代元として使うときの形（Issue #2428）。 */
  takeoverSource(): TakeoverSource {
    return {
      cwd: this.cwd,
      items: () => this.transcript.items(),
      blocked: () => this.takeoverBlocked(),
    };
  }

  /**
   * ファイル編集の操作前・操作後を復元点として保存する（Issue #2419）。agyはファイルを直接書くが、
   * 編集の通知は書き込みの前に届く。記録の失敗で会話を止めないよう、例外はログに残して続ける。
   */
  private observeCheckpoints(): void {
    if (!this.live || this.reviewSource) return;
    try {
      const errors = (this.checkpoints ??= new WorkspaceCheckpoints()).observe(
        this.cwd,
        { items: this.restoreTrack.items(), busy: this.turns > 0 },
        Date.now(),
      );
      for (const message of errors)
        this.manager.log.warn(`復元点を記録できませんでした: ${message}`);
    } catch (e) {
      this.manager.log.warn(`復元点を記録できませんでした: ${reason(e)}`);
    }
  }

  /** 会話とファイルをまとめて戻す対象（Issue #2429）。接続していなければ`undefined`。 */
  restoreSource(): RestoreSource | undefined {
    if (!this.live || !this.sessionId || !trusted(this.cwd)) return undefined;
    const { cwd } = this;
    const unselectable = 'この発言の直前では会話を分岐できません';
    const unforkable = 'このCLIでは会話を途中から分岐できません';
    const pointOf = (id: string) => this.restoreTrack.pointOf(id);
    const problemOf = (id: string): string | undefined => {
      const point = pointOf(id);
      if (point === undefined) return unselectable;
      if (point.kind !== 'fork') return undefined;
      if (!this.state) return '会話の接続を待っています。つながってから戻してください';
      return this.state.fork ? undefined : unforkable;
    };
    return {
      cwd,
      items: () => this.restoreTrack.items(),
      blocked: () => this.restoreBlocked(),
      stateOf: (id) =>
        verifiedState(
          this.checkpoints?.stateOf(id, Date.now()),
          this.restoreTrack.originsOf(id),
          cwd,
          (hash) => this.checkpoints?.bodyOf(hash),
        ),
      bodyOf: (hash) => this.checkpoints?.bodyOf(hash),
      selectable: (id) => problemOf(id) === undefined,
      check: (id) => Promise.resolve(problemOf(id)),
      branch: (id) => {
        const problem = problemOf(id);
        const point = pointOf(id);
        if (problem !== undefined || point === undefined)
          return Promise.reject(new Error(`${problem ?? unselectable}。`));
        const state = this.state;
        if (point.kind === 'first')
          return Promise.resolve({
            open: () => this.openNext(state ? inheritedFrom(state) : {}, point.text),
          });
        const sessionId = this.sessionId;
        // 分岐はagyが写した履歴の上で作るため、開くタブの中で行う。失敗すればファイルは元へ返る
        return Promise.resolve({
          open: () =>
            this.manager.openRestored(
              cwd,
              {
                kind: 'fork',
                sessionId,
                at: point.messageId,
                ...(state ? inheritedFrom(state) : {}),
              },
              point.text,
            ),
        });
      },
    };
  }

  /** 今は戻せない理由。 */
  private restoreBlocked(): string | undefined {
    if (!this.live || !this.sessionId) return 'この会話は接続していません';
    if (this.reviewSource) return '文書レビューの会話は戻せません';
    if (this.takeoverPhase !== undefined) return '受領を待っている会話は戻せません';
    if (this.rootGrants.length)
      return '追加したリポジトリは分岐した会話へ引き継げません。外してから戻してください';
    if (this.reopening || this.locked || this.stopping || this.openingLocal)
      return '会話を開き直しているか、止めている途中です。終わってから戻してください';
    if (this.automation.loop.running) return 'ループの実行中です。止めてから戻してください';
    if (this.pendingPermissions || this.questions.size)
      return '承認か質問への回答を待っています。答えてから戻してください';
    if (this.turns) return '応答中です。終わるか中断してから戻してください';
    if (this.queue.length || this.interruptNext !== undefined)
      return '送信待ちの指示があります。送るか取り消してから戻してください';
    return undefined;
  }

  /**
   * 途中から分岐した会話の履歴を読み込み、選んだ位置で切れたかを確かめる（Issue #2429）。
   * agyが指定を無視すると全体を写すので、最後の応答のIDで見分ける。
   */
  private async loadRestoredFork(
    acp: Acp,
    sessionId: string,
    at: string,
    mcpServers: readonly unknown[],
  ): Promise<Fields> {
    const loaded = await acp.request('session/load', {
      cwd: this.cwd,
      mcpServers,
      sessionId,
      ...additionalDirectoriesOf(this.rootGrants),
    });
    if (this.abort.signal.aborted) return loaded;
    const last = this.restoreTrack.lastMessageId();
    if (last !== at)
      throw new Error(
        `分岐した会話の履歴が、選んだ発言の直前と一致しませんでした（最後の応答: ${last ?? 'なし'}、指定: ${at}）。Antigravityの版で分岐の指定が変わった可能性があります。`,
      );
    return loaded;
  }

  /** 交代元が区切りまで進んでいない理由。 */
  private takeoverBlocked(): string | undefined {
    if (!this.live || !this.sessionId) return 'この会話は接続していません';
    if (this.reviewSource) return '文書レビューの会話は交代できません';
    if (this.isLocal) return localTransferMessage('takeover');
    if (this.takeoverPhase !== undefined) return '受領を待っている会話は交代できません';
    if (this.rootGrants.length)
      return '追加したリポジトリは交代先へ引き継げません。外してから交代してください';
    if (this.reopening || this.locked || this.stopping)
      return '会話を開き直しているか、止めている途中です。終わってから交代してください';
    if (this.automation.loop.running) return 'ループの実行中です。止めてから交代してください';
    if (this.pendingPermissions || this.questions.size)
      return '承認か質問への回答を待っています。答えてから交代してください';
    if (this.turns) return '応答中です。終わるか中断してから交代してください';
    if (this.queue.length || this.interruptNext !== undefined)
      return '送信待ちの指示があります。送るか取り消してから交代してください';
    return undefined;
  }

  /** 交代先の受領を確かめるための状態。接続が切れていれば`undefined`。 */
  receiptState(): ChatState | undefined {
    if (!this.live) return undefined;
    return {
      ...initialChatState,
      busy: this.turns > 0,
      turnFailed: this.lastTurnFailed,
      turnCompletionSeq: this.turnEnds,
      items: this.transcript.items(),
    };
  }

  /** 受領の依頼を1回だけ送る。応答の終わりは待たず、結果は`receiptState`で見る。 */
  deliverTakeover(text: string): void {
    const { state, acp } = this;
    if (!state || !acp || !this.live) throw new Error('交代先の会話に接続していません');
    const message = { type: 'send' as const, text, model: state.model, mode: state.mode };
    // 拒否を外すのは、送れるかの確認と送信の開始が同期で進む間だけ
    this.takeoverDelivering = true;
    const endsBefore = this.turnEnds;
    let sent: Promise<unknown>;
    try {
      this.checkSend(state, message);
      sent = this.send(state, acp, message, 'automatic');
    } finally {
      this.takeoverDelivering = false;
    }
    void sent.catch((e: unknown) => {
      // ターンを始める前に失敗したら、受領を待つ側が期限まで待たないよう、失敗したターンとして数える
      if (this.turnEnds === endsBefore && !this.turns) {
        this.turnEnds++;
        this.lastTurnFailed = true;
      }
      this.post({ type: 'error', text: reason(e) });
    });
  }

  /** 動いているagyが終わると解決する。agyに接続していなければ`undefined`。 */
  get agyExited(): Promise<unknown> | undefined {
    return this.acp?.exited;
  }

  /** 隔離を外して開き直すため、タブを閉じてagyの終了を待つ。終わらなければ例外。 */
  async closeForTakeover(): Promise<void> {
    if (this.turns || this.pendingPermissions || this.questions.size)
      throw new Error('交代先の応答が終わっていません');
    const exited = this.acp?.exited;
    this.panel.dispose();
    if (exited && !(await settlesWithin(exited, REOPEN_EXIT_WAIT_MS)))
      throw new Error('交代先のAntigravityが終わらないため、開き直せませんでした');
  }

  /** 担当が移った。送信と承認を受け付ける。 */
  activateTakeover(): void {
    this.takeoverPhase = undefined;
    // 受領中は残していないので、担当が移った時点の値を残す（Issue #2882）
    if (this.live && this.state) this.saveSettings(this.state);
    this.post({ type: 'status', text: '担当がこの会話へ移りました。続きの指示を送れます。' });
    this.activity();
  }

  /** 交代先を止める。agyが終わったことを確かめられたら真。 */
  async stopTakeover(): Promise<boolean> {
    // 止めた後の会話は、交代の記録（`void`）が送信を断る
    this.takeoverPhase ??= 'prepared';
    const acp = this.acp;
    if (!acp) return true;
    const exited = acp.exited;
    acp.dispose();
    return settlesWithin(exited, REOPEN_EXIT_WAIT_MS * 2);
  }

  /** 起動画面から始める会話を開き、使える状態になったらIDを返す（Issue #2653）。 */
  async startLaunch(): Promise<string> {
    this.started = true;
    this.beforeReady = [];
    if (this.draft) this.post({ type: 'insert', text: this.draft });
    let deadline: LaunchDeadline | undefined;
    try {
      return await new Promise<string>((resolve, reject) => {
        this.abort.signal.addEventListener('abort', () =>
          reject(new Error('会話を開く途中でタブが閉じられました。')),
        );
        deadline = this.launchDeadline = new LaunchDeadline(LAUNCH_TIMEOUT_MS, () =>
          reject(new Error('時間内にAntigravityの会話を始められませんでした。')),
        );
        this.launched = resolve;
        this.connect().then(
          () => reject(new Error('会話を始められませんでした。')),
          (e: unknown) => {
            // ログインが要るときは、CLIの出力を除いて手順の案内だけを起動画面へ返す
            const text = reason(e);
            reject(new Error(text.includes(loginHint) ? loginHint : text));
          },
        );
      });
    } finally {
      deadline?.clear();
      this.launchDeadline = undefined;
      this.launched = undefined;
    }
  }
  /**
   * 起動画面の指定を会話へ適用する。選び直しが取り消されたら例外を投げる。選び直しを求めない
   * ときは指定のまま適用し、使えない指定なら`restoreHandoffSettings`が例外を投げる。
   */
  private async applyLaunch(state: State, acp: Acp, launch: AntigravityLaunch): Promise<void> {
    if (!state.models.length) throw new Error('会話で利用できるモデルがありません。' + loginHint);
    const choose = () => resolveSidebarSettings(state, launch, this.abort.signal);
    const target = launch.canChoose
      ? await (this.launchDeadline?.pauseWhile(choose) ?? choose())
      : { model: launch.model || state.model, mode: launch.mode || state.mode };
    if (this.abort.signal.aborted) return;
    if (!target) throw new Error('モデルか実行モードの選び直しが取り消されました。');
    // 「既定」の中身はCLIの設定しだいなので、会話から届いた値で確かめる。届かなければ断る
    if (
      !launch.canChoose &&
      launch.allowAnyMode !== true &&
      (!target.mode || !isBrowserAgyMode(target.mode))
    )
      throw new Error(
        'ブラウザーから始められるのは、実行モードがPlanかDefaultの会話だけです。「既定」で始められないときは、どちらかを選んでください。',
      );
    check(this.cwd);
    await this.applyRequested(acp, state, 'launch', launch, target);
    check(this.cwd);
  }
  /** レビューの依頼を受ける口を作る。モデルとモードを固定できなければ例外を投げる。 */
  private async prepareReview(state: State, acp: Acp, modelId: string): Promise<void> {
    if (!state.models.some((m) => m.id === modelId))
      throw new Error('会話で使えるモデルの一覧に' + modelId + 'が無い');
    const { sessionId } = this;
    await acp.request('session/set_model', { sessionId, modelId });
    state.model = modelId;
    this.noteSettings(
      state,
      recordSetting(this.settingTrail, 'model', { origin: 'review', value: modelId }),
    );
    await acp.request('session/set_mode', { sessionId, modeId: REVIEW_MODE });
    state.mode = REVIEW_MODE;
    this.noteSettings(
      state,
      recordSetting(this.settingTrail, 'mode', { origin: 'review', value: REVIEW_MODE }),
    );
    this.review = new AntigravityReadOnlySession({
      sessionId,
      mode: () => state.mode,
      blocked: () => {
        if (!this.live) return '会話が閉じられた';
        if (!trusted(this.cwd)) return '作業フォルダーが信頼済みでなくなった';
        if (this.turns || this.stopping) return '利用者の発言に応答中';
        return findPermissionGrant(homedir());
      },
      prompt: async (text) => {
        const result = await this.send(
          state,
          acp,
          { type: 'send', text, model: state.model, mode: state.mode },
          'automatic',
        );
        const usage = record(result?.usage);
        return {
          stopReason: str(result?.stopReason),
          totalTokens: typeof usage.totalTokens === 'number' ? usage.totalTokens : undefined,
        };
      },
      cancel: () => {
        if (!this.turns || !this.live || this.stopping) return;
        this.stopping = true;
        this.activity();
        acp.cancel(sessionId);
      },
    });
  }
  /**
   * ターンの利用量を渡す（期間別の集計、Issue #2432）。`session/prompt`の応答の`usage`は、
   * agy 1.6.1で1ターン分と実測済み（`agyTurnTokens`、Issue #2426）。応答が無い・読めないターン
   * （失敗や中断）は利用量を渡さず、ターンがあったことだけを欠測として数える。
   */
  private reportTurnUsage(sessionId: string, usage?: unknown): void {
    const model = this.state?.model || 'unknown';
    const row = modelUsageFromTokens(model, agyTurnTokens(usage));
    emitTurnUsage({
      cli: 'antigravity',
      account: 'agy-default',
      conversation: sessionId,
      turnId: randomUUID(),
      at: Date.now(),
      status: row === undefined ? 'missing' : 'final',
      models: row === undefined ? [] : [row],
    });
  }

  private post(event: Event) {
    if (this.abort.signal.aborted) return;
    // 読み込み直後の履歴の終端には操作IDを付けない。
    if (event.type === 'end' && this.generation)
      event = { ...event, operationId: String(this.generation) };
    if (this.beforeReady) {
      this.beforeReady.push(event);
      return;
    }
    void this.panel.webview.postMessage(event);
  }
  insert(text: string) {
    this.panel.reveal();
    if (this.started) this.post({ type: 'insert', text });
    else this.draft += text;
  }
  private activity() {
    this.post({ type: 'activity', busy: this.turns > 0, locked: this.locked || this.stopping });
    this.manager.onSessionsChanged?.();
  }
  /**
   * 会話に足したリポジトリを引いて確かめ直し、読み取り専用のものがあれば隔離を用意する
   * （Issue #2420）。履歴・分岐・タブの復元で開いた会話でも守れるよう、既にある会話の分は
   * 開き方によらず記録から引く（Issue #2776）。
   */
  private async prepareRoots(): Promise<void> {
    const { source } = this;
    let roots: readonly PinnedRoot[] | undefined;
    try {
      roots =
        source.kind === 'new'
          ? source.roots
          : await this.manager.sessionRoots?.resolve(source.sessionId);
    } catch (e) {
      // 記録を一時的に確かめられない失敗では、外して開かせない。待てば元の指定で開ける
      if (!(e instanceof ForkParentsUnsupportedError)) throw e;
      await this.openUnverifiedOrThrow(e);
      return;
    }
    try {
      const guard = await prepareRootGuard(roots ?? [], this.cwd, this.manager.sessionRoots);
      this.roots = guard.roots;
      this.rootGrants = guard.grants;
      this.protectedPaths = guard.protectedPaths;
      this.jail = guard.jail;
    } catch (e) {
      await this.dropRootsOrThrow(e);
    }
  }
  /**
   * 分岐元を読めないVS Codeでは、利用者が選べば、足したリポジトリを外して続ける（Issue #2859）。
   * 選ばなければ`error`を投げる。`dropRootsOrThrow`と違い、外したことを記録しない。
   */
  private async openUnverifiedOrThrow(error: ForkParentsUnsupportedError): Promise<void> {
    if (this.abort.signal.aborted) throw error;
    const choice = await vscode.window.showWarningMessage(
      'この会話に、引き継ぐべきリポジトリがあるかを確かめられません。',
      {
        modal: true,
        detail: `${error.message}。\n\n「${DROP_ROOTS}」を選ぶと、分岐元から引き継ぐリポジトリがあっても、付けずに会話を開きます。読み取り専用の守りも付きません。\n\n記録は変えないので、この会話に分岐元があれば、VS Codeを更新して開き直すと付きます。ただし、この会話からの引き継ぎや「ここから分岐」、最初の時点へ戻す操作で作った会話には、更新した後も付きません。`,
      },
      DROP_ROOTS,
    );
    if (choice !== DROP_ROOTS) throw error;
    this.roots = [];
    this.rootGrants = [];
    this.protectedPaths = [];
    this.rootsUnverified = true;
  }
  /**
   * 足したリポジトリを守れないとき、利用者が外すと選べば外して続ける。選ばなければ`error`を投げる。
   * 外す画面は会話を開かないと使えないので、ここで選べないと会話を二度と開けなくなる。
   */
  private async dropRootsOrThrow(error: unknown): Promise<void> {
    if (this.source.kind === 'new' || this.abort.signal.aborted) throw error;
    const choice = await vscode.window.showWarningMessage(
      'この会話に足したリポジトリを、足したときの条件で開けません。',
      {
        modal: true,
        detail: `${reason(error)}\n\n「${DROP_ROOTS}」を選ぶと、足したリポジトリをすべて外して会話を開きます。読み取り専用の守りも無くなります。`,
      },
      DROP_ROOTS,
    );
    if (choice !== DROP_ROOTS) throw error;
    this.roots = [];
    this.rootGrants = [];
    this.protectedPaths = [];
    this.rootsDropped = true;
  }
  /**
   * Gitのリモートをagyから隠す隔離を用意する（Issue #2762）。隠せないまま始めると、agyがリモートへ
   * つなごうとして会話が止まるので、隔離を使えなければ始めない。
   */
  private async hideGitRemotes(gitMasks: readonly GitMask[]): Promise<void> {
    if (!gitMasks.length) return;
    const problem = await findRootJailProblem(this.protectedPaths, gitMasks);
    if (problem !== undefined)
      throw new Error(
        `${problem}。リモートのあるGitリポジトリでローカルのモデルの会話を始めるには、bwrap（bubblewrap）が要ります。`,
      );
    this.jail = createRootJail(this.protectedPaths, gitMasks);
  }
  /**
   * 会話の推論先を決める（Issue #2671）。ローカルの会話なら照合を済ませた推論先、クラウドの会話なら
   * `undefined`。ローカルの会話を照合できなければ、クラウドで開かずに例外を投げる。
   */
  private async prepareLocalPlan(): Promise<AntigravityLocalPlan | undefined> {
    const { source } = this;
    if (source.kind === 'new') return source.local;
    const sessions = this.manager.local;
    if (!sessions) return undefined;
    const prepared = await sessions.prepareExisting(
      source.sessionId,
      source.kind,
      this.abort.signal,
    );
    if (!prepared.ok) throw new Error(prepared.message);
    return prepared.local;
  }

  private async connect() {
    const file = executable();
    const review = this.reviewSource;
    await this.mcp.captureSettings(this.cwd);
    if (this.abort.signal.aborted) return;
    check(this.cwd);
    const sessions = this.manager.local;
    const local = (this.localPlan = await this.prepareLocalPlan());
    // 分岐のために写した履歴は、会話を記録するまで持ち主がいない
    let recorded = this.source.kind === 'load';
    const discardHome = (home: string | undefined) => {
      if (recorded || home === undefined || !sessions) return;
      sessions.discardHome(home).catch((e: unknown) => {
        this.manager.log.warn(`ローカルの会話の隔離HOMEを片付けられませんでした: ${reason(e)}`);
      });
    };
    if (this.abort.signal.aborted) {
      discardHome(local?.homeDir);
      return;
    }
    const receiving = this.takeoverPhase === 'receiving';
    if (local && (review || receiving)) {
      discardHome(local.homeDir);
      throw new Error('ローカルのモデルの会話は、この開き方に対応していません。');
    }
    // 交代先は受領まで、レビューと同じ隔離に入れ、MCPの設定も隠す（Issue #2428）
    if (review || receiving) this.jail = createReviewJail(homedir(), this.cwd, receiving);
    else {
      try {
        await this.prepareRoots();
      } catch (e) {
        discardHome(local?.homeDir);
        throw e;
      }
      if (this.abort.signal.aborted) {
        discardHome(local?.homeDir);
        return;
      }
    }
    let current: Acp | undefined;
    let runtime: AgyLocalRuntime | undefined;
    const closeRuntime = () => {
      const opened = runtime;
      runtime = undefined;
      if (!opened) return;
      opened.close().then(
        () => discardHome(opened.homeDir),
        (e: unknown) => {
          this.manager.log.warn(`ローカルの会話の変換を閉じられませんでした: ${reason(e)}`);
        },
      );
    };
    const events: ConstructorParameters<typeof Acp>[2] = {
      update: (p) => {
        if (this.sessionId && p.sessionId !== this.sessionId) return;
        const raw = record(p.update);
        // agyはGeminiの文脈の上限を返す。ローカルの会話では推論先の上限に置き換える（Issue #2671）
        const u =
          raw.sessionUpdate === 'usage_update' && this.localPlan
            ? { ...raw, size: this.localPlan.launch.contextTokens }
            : raw;
        this.review?.observe(u);
        if (this.turns && ANSWER_STARTED_UPDATES.has(str(u.sessionUpdate)))
          this.settleDelivery(this.requested, true);
        if (str(u.title) && u.sessionUpdate === 'session_info_update' && !review) {
          this.panel.title = this.historyTitle = 'Antigravity · ' + str(u.title).slice(0, 60);
          this.noteForHistory();
        }
        if (this.state && u.sessionUpdate === 'current_mode_update') {
          if (this.state.mode !== str(u.currentModeId)) {
            this.automation.invalidateHandoff();
            if (this.turns || this.automation.loop.running) this.automation.interrupt();
            // 開始時の指定と会話からの変更は、自分の`set_mode`への通知なので記録しない
            if (this.live && this.modeInFlight !== str(u.currentModeId))
              this.noteSettings(
                this.state,
                recordSetting(this.settingTrail, 'mode', {
                  origin: 'cliNotice',
                  value: str(u.currentModeId),
                }),
              );
            // 接続の途中に届く値は、残した設定を適用する前の既定なので残さない（Issue #2882）
            if (this.live && this.modeInFlight !== str(u.currentModeId))
              this.saveSettings({ mode: str(u.currentModeId) });
          }
          this.state.mode = str(u.currentModeId);
          // 画面は`state`が届くと操作できるようになるので、使える状態になるまで送らない（Issue #2882）
          if (this.live) this.post({ type: 'state', state: this.state });
          this.manager.onSessionsChanged?.();
        }
        // 履歴の失敗はログに残し、現在の操作のエラーとしては通知しない。
        const replay = !this.state && this.source.kind !== 'new';
        if (
          this.live &&
          this.turns &&
          (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') &&
          str(u.toolCallId) &&
          ['completed', 'failed', 'cancelled'].includes(str(u.status))
        )
          this.questions.cancel(str(u.toolCallId));
        if (this.live && this.turns && !this.stopping && this.mcp.update(u))
          this.manager.onMcpChanged?.();
        // 接続し直したあとに、前の接続の遅れた通知を新しい接続の控えへ入れない
        if (u.sessionUpdate === 'available_commands_update' && (!current || this.acp === current)) {
          this.availableCommands = rows(u.availableCommands)
            .map((c) => str(c.name))
            .filter((name) => name !== '')
            .slice(0, MAX_AVAILABLE_COMMANDS);
          // しきい値を指定できるかが変わる（Issue #2720）
          this.manager.onSessionsChanged?.();
        }
        if (!replay) this.compaction.noteUpdate(u);
        if (!replay && u.sessionUpdate === 'usage_update') this.autoModel()?.noteUpdate(u);
        this.automation.update(u, this.turns > 0, replay);
        this.content.update(u, replay);
        this.transcript.update(u);
        this.restoreTrack.update(u, replay);
        this.turnLog.update(u, replay);
        if (!replay) this.observeCheckpoints();
      },
      question: async (p) => {
        if (this.takeoverPhase) {
          this.transcript.approval('質問');
          return { action: 'cancel' };
        }
        if (
          review ||
          !this.live ||
          !this.turns ||
          this.stopping ||
          p.sessionId !== this.sessionId ||
          !trusted(this.cwd)
        )
          return { action: 'cancel' };
        const generation = this.generation;
        const result = await this.turnLog.wait(p, () => this.questions.ask(p));
        if (generation === this.generation && this.turns && record(result).action !== 'accept')
          this.automation.interrupt();
        return result;
      },
      permission: async (p) => {
        if (review) return this.review?.deny(p);
        // 交代先は受領して担当が移るまで、何も許さない（Issue #2428）
        if (this.takeoverPhase) {
          this.transcript.approval(str(record(p.toolCall).title) || 'ツール');
          return str(rows(p.options).find((o) => o.kind === 'reject_once')?.optionId) || undefined;
        }
        const gen = this.generation;
        if (!this.turns || this.stopping || p.sessionId !== this.sessionId) return undefined;
        // 読み取り専用のリポジトリへの書き込みは、利用者に尋ねる前に断る（Issue #2420）
        const blocked = findReadOnlyWrite(p, this.cwd, this.rootGrants);
        if (blocked !== undefined) {
          this.post({
            type: 'status',
            text: `読み取り専用のリポジトリへの書き込みを断りました: ${blocked}`,
          });
          this.automation.interrupt();
          return str(rows(p.options).find((o) => o.kind === 'reject_once')?.optionId) || undefined;
        }
        const permissionId = randomUUID();
        this.permissions.set(permissionId, {
          generation: gen,
          summary: str(record(p.toolCall).title) || '操作の承認を待っています',
          createdAt: Date.now(),
        });
        this.manager.onSessionsChanged?.();
        let choice;
        try {
          choice = await this.turnLog.wait(record(p.toolCall), () => permission(p));
        } catch (e) {
          if (gen === this.generation) this.automation.interrupt();
          throw e;
        } finally {
          this.permissions.delete(permissionId);
          this.manager.onSessionsChanged?.();
        }
        if (!this.live || !this.turns || this.stopping || gen !== this.generation) return undefined;
        if (
          !choice ||
          !rows(p.options).some((o) => o.kind === 'allow_once' && o.optionId === choice)
        )
          this.automation.interrupt();
        return choice;
      },
      closed: (text) => {
        closeRuntime();
        this.questions.cancel();
        this.turnLog.settle();
        this.review?.closed(text);
        // 切断後のタブが再開を妨げないよう、履歴の控えを残してIDを解放する。
        // パネルを閉じた場合はonDidDisposeで既に保存している。
        const ended = this.live ? this.endpoint() : undefined;
        this.live = false;
        this.sessionId = '';
        if (ended) this.manager.onSessionEnded?.(ended);
        this.manager.onSessionsChanged?.();
        this.advisor?.dispose();
        this.disconnectMessaging();
        this.automation.loop.stop('failed');
        this.post({ type: 'fatal', text });
      },
    };
    if (local) {
      if (!sessions) throw new Error('ローカル推論の会話の記録先がありません');
      try {
        // 推論先の失敗・推論先以外への接続を検出したら、agyを止めて理由を画面に出す
        const repositories = [this.cwd, ...this.rootGrants.map((grant) => grant.realPath)];
        runtime = await sessions.start(local, file, repositories, (message, canResume) =>
          current?.dispose(describeLocalFailure(message, canResume)),
        );
        this.childRecords = this.childRecordsIn(runtime.homeDir);
        this.agyHome = runtime.homeDir;
        if (runtime.warning !== undefined) {
          this.manager.log.warn(runtime.warning);
        }
      } catch (e) {
        discardHome(local.homeDir);
        throw e;
      }
      try {
        await this.hideGitRemotes(runtime.gitMasks);
      } catch (e) {
        closeRuntime();
        throw e;
      }
      if (this.abort.signal.aborted) {
        closeRuntime();
        return;
      }
    }
    let acp: Acp;
    try {
      acp =
        this.acp =
        current =
          new Acp(
            file,
            this.cwd,
            this.runSpans.wrap(events),
            nestWraps(runtime?.wrap, this.jail?.wrap),
          );
    } catch (e) {
      closeRuntime();
      throw e;
    }
    this.availableCommands = undefined;
    this.injectedMcp = [];
    const caps = await acp.initialize();
    const { source, cwd } = this;
    if (source.kind === 'load' && !caps.loadSession)
      throw new Error('このCLIでは履歴を再開できません。');
    this.rootsSupported = Boolean(record(caps.sessionCapabilities).additionalDirectories);
    if (this.rootGrants.length && !this.rootsSupported)
      await this.dropRootsOrThrow(new Error('このCLIでは会話にリポジトリを追加できません。'));
    if (this.abort.signal.aborted) return;
    // 助言役はクラウドのモデルなので、ローカルの会話には付けない
    this.advisor = await openAntigravityAdvisor(
      !review &&
        !local &&
        this.takeoverPhase !== 'receiving' &&
        record(caps.mcpCapabilities).http === true,
      cwd,
      () => {
        if (
          !this.live ||
          !this.state ||
          !this.turns ||
          this.stopping ||
          !trusted(cwd) ||
          this.automation.loop.running ||
          this.acp !== acp
        )
          return;
        return {
          sessionId: this.sessionId,
          revision: this.generation,
          model: this.state.model,
        };
      },
      () => this.abort.signal.aborted,
    );
    if (this.abort.signal.aborted) return;
    const mcpServers = [...this.servers(caps), ...(this.advisor?.acpServers() ?? [])];
    const result = await acp.request('session/' + source.kind, {
      cwd,
      mcpServers,
      ...(source.kind === 'new' ? {} : { sessionId: source.sessionId }),
      ...(source.kind === 'fork' && source.at !== undefined ? forkAtMeta(source.at) : {}),
      ...additionalDirectoriesOf(this.rootGrants),
    });
    if (this.abort.signal.aborted) return;
    // 渡せたサーバーだけを控える。要求が失敗・中断したときに、起動予定へ出さないため
    this.injectedMcp = mcpServers.map((server) => server.name);
    const id = source.kind === 'load' ? source.sessionId : str(result.sessionId);
    if (
      !id.trim() ||
      (result.sessionId !== undefined && result.sessionId !== id) ||
      (source.kind === 'fork' && id === source.sessionId)
    )
      throw new Error('会話IDを取得できませんでした。');
    this.sessionId = id;
    // 内容を送る前に、ローカルの会話であることを記録する。記録できなければ始めない
    if (local && runtime && !recorded) {
      await sessions?.record(id, local, runtime.homeDir);
      recorded = true;
    }
    // 同じく、足したリポジトリも内容を送る前に記録する（Issue #2776）
    // 分岐先は空でも記録する。後で分岐元に足したものを、分岐先が引き継がないように
    if (
      this.rootsDropped ||
      (source.kind === 'fork' && !this.rootsUnverified) ||
      (source.kind === 'new' && this.roots.length)
    ) {
      await this.manager.saveRoots(id, this.roots);
      if (this.abort.signal.aborted) return;
    }
    // 途中からの分岐では続けて履歴を読み込むので、今の値はその応答から取る
    let opened = result;
    if (source.kind === 'fork' && source.at !== undefined) {
      opened = { ...result, ...(await this.loadRestoredFork(acp, id, source.at, mcpServers)) };
      if (this.abort.signal.aborted) return;
    }
    const models = record(opened.models),
      modes = record(opened.modes);
    const state: State = (this.state = {
      cwd,
      sessionId: id,
      messaging: !!this.registration,
      sendOn: readChatSendOnConfig(),
      markdown: readChatRenderMarkdownConfig(),
      instructionHint: this.requestInstructionView().hint,
      autoHandoff: source.autoHandoff ?? readAutoHandoffEnabled(),
      autoApprove: source.autoApprove ?? readAutoHandoffAutoApprove(),
      model: str(models.currentModelId),
      mode: str(modes.currentModeId),
      models: rows(models.availableModels)
        .map((m) => ({ id: str(m.modelId), name: str(m.name), description: str(m.description) }))
        .filter((m) => m.id),
      modes: rows(modes.availableModes)
        .map((m) => ({ id: str(m.id), name: str(m.name), description: str(m.description) }))
        .filter((m) => m.id),
      cliOnly: [],
      fork: Boolean(record(caps.sessionCapabilities).fork),
      image: record(caps.promptCapabilities).image === true,
    });
    const branchedFrom = source.kind === 'fork' ? source.sessionId : source.branchedFrom;
    if (branchedFrom !== undefined) state.branchedFrom = branchedFrom;
    if (local) {
      // CLIが示すのはクラウドのモデル名。実際に答えるのは照合したローカルのモデルだけ
      const { modelId, endpoint, acceptsImages } = local.launch;
      state.model = modelId;
      state.models = [{ id: modelId, name: `${modelId}（ローカル）`, description: endpoint.label }];
      state.image = state.image && acceptsImages === true;
      state.local = describeAntigravityLocal(local.launch, cwd);
    }
    this.noteSettings(
      state,
      startTrail(
        source.kind === 'new' ? 'cliDefault' : 'restored',
        state,
        local ? localModelOrigin(source) : undefined,
      ),
    );
    const continuation = source.kind === 'new' ? source.continuation : undefined;
    if (source.kind === 'new' && source.sidebar) {
      const target = await resolveSidebarSettings(state, source.sidebar, this.abort.signal);
      if (this.abort.signal.aborted) return;
      if (!target) {
        this.panel.dispose();
        return;
      }
      check(cwd);
      await this.applyRequested(acp, state, 'sidebar', source.sidebar, target);
    }
    // 担当の交代で開き直した会話は、担当が移るまで何も残していない
    const isPlainLoad = source.kind === 'load' && !source.settings;
    let notes: string[] | undefined = [];
    if (isPlainLoad && !this.takeoverPhase) {
      notes = await this.restoreSaved(state, acp);
      if (this.abort.signal.aborted) return;
      if (!notes) {
        this.panel.dispose();
        return;
      }
    }
    if (source.settings) {
      // 同じ値で始められなければ例外にする（Planの会話から、編集できる会話を黙って始めない）。
      // ローカルのモデルは照合した1つに固定し、経路は上で記録した
      const { model, mode } = source.settings;
      await this.applyRequested(
        acp,
        state,
        source.kind === 'load' ? 'reopened' : 'branch',
        { model: local ? '' : model, mode },
        { model: local ? state.model : model, mode },
      );
      if (this.abort.signal.aborted) return;
    }
    if (source.kind === 'new' && continuation) {
      delete source.continuation;
      try {
        await this.applyRequested(acp, state, 'handoff', continuation, continuation);
      } catch (e) {
        this.post({ type: 'insert', text: continuation.text });
        throw e;
      }
    }
    const launch = source.kind === 'new' ? source.launch : undefined;
    if (launch) await this.applyLaunch(state, acp, launch);
    if (review) await this.prepareReview(state, acp, review.modelId);
    if (receiving) await this.prepareTakeover(state, acp);
    if (this.abort.signal.aborted) return;
    // 選択欄を出している間に切れ、CLIへの要求が無いまま進むことがある。切れたタブを使える状態に戻さない
    if (!acp.running) throw new Error('会話を開く途中で、Antigravity CLIとの接続が切れました。');
    this.live = true;
    // 残した値の無い会話を読み込んだときの既定は、利用者が選んだ値ではないので残さない
    if (!isPlainLoad) this.saveSettings(state);
    // 履歴にあった編集は記録しない。ここで記録器に今の項目を見せておく
    this.observeCheckpoints();
    this.manager.onSessionsChanged?.();
    this.post({ type: 'state', state });
    this.post({ type: 'end' });
    for (const text of notes) this.post({ type: 'chunk', role: 'tool', title: '前回の設定', text });
    this.launched?.(id);
    if (launch?.prompt.trim()) {
      const { model, mode } = state;
      // 送れなければ、本文はsendが入力欄へ戻す
      void this.send(
        state,
        acp,
        { type: 'send', text: launch.prompt, model, mode },
        'queued',
      ).catch((e) => {
        this.post({ type: 'insert', text: launch.prompt });
        this.post({ type: 'error', text: reason(e) });
      });
    }
    if (continuation) {
      if (continuation.claim(id)) {
        void this.send(
          state,
          acp,
          {
            type: 'send',
            text: continuation.text,
            model: continuation.model,
            mode: continuation.mode,
          },
          'automatic',
          continuation.reportRequest,
        ).catch((e) => {
          this.post({ type: 'insert', text: continuation.text });
          this.post({ type: 'error', text: reason(e) });
        });
      } else {
        this.post({
          type: 'status',
          text: '引き継ぎ元の状態が変わったため、自動送信を中止しました。',
        });
      }
    }
    if (!state.models.length)
      this.post({
        type: 'error',
        text: '会話で利用できるモデルがありません。' + loginHint,
      });
    // 一覧との照合は隔離の外でagyを動かす。モデルを固定したレビューの会話・交代先・ローカルの会話には要らない
    if (review || this.takeoverPhase || local) return;
    try {
      const all = await cliModels(file, cwd, this.abort.signal);
      state.cliOnly = [...all]
        .filter(([key]) => !state.models.some((m) => m.id === key))
        .map(([id, name]) => ({ id, name, description: 'ACPでは選択できません' }));
      if (state.cliOnly.length) this.post({ type: 'state', state });
    } catch {
      this.post({
        type: 'error',
        text: 'agy modelsとの照合に失敗しました。ACPの一覧を表示しています。',
      });
    }
  }
  private async handle(m: Action) {
    check(this.cwd);
    const { type } = m;
    if (type === 'ready' && this.beforeReady) {
      const events = this.beforeReady;
      this.beforeReady = undefined;
      for (const event of events) this.post(event);
      return;
    }
    if (type === 'ready' && !this.started) {
      this.started = true;
      if (this.draft) this.post({ type: 'insert', text: this.draft });
      try {
        await this.connect();
      } catch (e) {
        // CLI起動前に失敗するとclosedは呼ばれない。
        this.sessionId = '';
        this.acp?.dispose();
        this.advisor?.dispose();
        this.disconnectMessaging();
        this.post({
          type: 'fatal',
          text:
            (reason(e).includes(loginHint)
              ? loginHint
              : this.source.kind === 'new' && this.source.messaging
                ? '会話間連携を開始できませんでした。'
                : reason(e)) + ' 対処後にタブを開き直してください。',
        });
      }
      return;
    }
    if (type === 'preview') return this.content.preview(this.state?.sessionId ?? this.sessionId);
    if (type === 'save') return this.content.save(m.index);
    if (type === 'review') {
      const target = await vscode.window.showQuickPick(
        [
          '未コミットの変更',
          '現在のブランチとベースブランチの差分',
          '直近のコミット',
          '入力欄で指定した対象',
        ],
        { title: 'レビュー対象', placeHolder: '依頼文を挿入します。送信前に編集できます。' },
      );
      if (target && this.live)
        this.post({
          type: 'insert',
          text: target + 'をレビューし、不具合と修正案を優先順に示してください。',
        });
      return;
    }
    if (type === 'options') return this.options();
    if ((type === 'skill' || type === 'personal') && this.live) {
      const text =
        type === 'personal'
          ? await pickPersonalInstruction()
          : await pickSkill(vscode.Uri.joinPath(this.uri, 'resources', 'skills-plugin').fsPath);
      if (text && this.live && trusted(this.cwd)) this.post({ type: 'insert', text });
      return;
    }
    if (type === 'account') return this.manager.showAccount?.();
    if (type === 'history') return this.manager.history(this.cwd);
    if (type === 'new') return this.openNext({});
    const state = this.state,
      acp = this.acp;
    if (
      (type === 'send' || type === 'queue') &&
      (!this.live || !state || !acp || this.locked || this.stopping)
    )
      throw new Error('送信できませんでした。接続と設定を確認してください。');
    if (!state || !acp || !this.live) return;
    if (this.review) {
      if (type === 'send' || type === 'queue') {
        if (this.review.busy) throw new Error('文書レビューの応答が終わってから送ってください。');
      } else if (REVIEW_BLOCKED_ACTIONS.has(type)) {
        this.post({ type: 'state', state });
        throw new Error('文書レビューの会話では、この操作を使えません。');
      }
    }
    const sessionId = this.sessionId;
    if (type === 'answer') {
      if (this.turns && !this.stopping) this.questions.submit(m.id, m.submission);
      return;
    }
    if (type === 'stop' && this.turns && !this.stopping) {
      this.automation.interrupt();
      this.advisor?.interrupt();
      this.stopping = true;
      this.questions.cancel();
      this.activity();
      acp.cancel(sessionId);
      return;
    }
    if (this.locked || this.stopping) return;
    const loop = this.automation.loop;
    if (type === 'branch' || type === 'restore') {
      const generation = this.generation;
      const current = () =>
        this.live &&
        trusted(this.cwd) &&
        !this.turns &&
        !loop.running &&
        !this.pendingPermissions &&
        this.generation === generation;
      if (!current()) throw new Error('応答とループの終了を待ってください。');
      const refusal = this.manager.rootsRefusal(sessionId, this.roots);
      if (refusal !== undefined) throw new Error(refusal);
      if (type === 'branch')
        return this.openNext(
          {
            ...inheritedFrom(state),
            branchedFrom: sessionId,
            ...(this.roots.length ? { roots: this.roots } : {}),
          },
          m.text,
        );
      const edit = this.content.edit(m.index);
      if (!edit) throw new Error('戻せるのは直近20件の変更です。');
      return restoreEdit(this.cwd, edit, current);
    }
    if (type === 'handoff' || type === 'recap') {
      if (this.turns || this.pendingPermissions || loop.running)
        throw new Error('応答とループの終了を待ってください。');
      // 空文字は依頼文なしで回答のみを記録する。自動生成した申し送りは保存しない。
      if (type === 'handoff') return this.handoff(state, this.automation.manualHandoff(), true, '');
      return this.send(
        state,
        acp,
        { type: 'send', text: RECAP_INSTRUCTION, model: state.model, mode: state.mode },
        'automatic',
      );
    }
    if (type === 'queue') {
      if (!this.turns || loop.running || this.box.snapshot().length)
        throw new Error('通常の応答中に、添付のない指示だけを待機できます。');
      if (m.model !== state.model || m.mode !== state.mode)
        throw new Error('モデルとモードを選択し直してください。');
      // 一覧からの発言は、入力欄の指定を使わないよう空の指定を持って届く
      this.enqueue({ ...m, overrides: m.overrides ?? this.takeInstructions(m.text) });
      return;
    }
    if (type === 'unqueue') {
      const index = this.queue.findIndex((item) => item.id === m.index);
      if (index >= 0) this.returnQueued(this.queue.splice(index, 1));
      return;
    }
    if (type === 'autoHandoff' || type === 'autoApprove') {
      if (state[type] !== m.enabled) this.automation.invalidateHandoff();
      state[type] = m.enabled;
      if (type === 'autoHandoff' && !m.enabled) this.handedOff = false;
      this.post({ type: 'state', state });
      return;
    }
    if (type === 'startLoop') {
      if (this.turns || this.pendingPermissions || loop.running)
        throw new Error('応答とループの終了を待ってください。');
      if (this.box.snapshot().length) throw new Error('ループ開始前に添付を外してください。');
      if (record(m.plan).goal) {
        // 達成判定は別のCLI（クラウドのモデル）へ会話の内容を渡す
        if (this.isLocal)
          throw new Error(
            'ローカルの会話では、内容を外部へ送らないよう、ループの達成判定を使えません。',
          );
        this.locked = true;
        this.activity();
        try {
          const goal = await confirmGoal(record(m.plan).goal, this.manager.log, (text) =>
            this.post({ type: 'chunk', role: 'tool', text }),
          );
          if (goal && this.live && trusted(this.cwd) && !this.turns && !loop.running)
            this.automation.start(m.plan, goal);
        } finally {
          this.locked = false;
          this.activity();
        }
      } else this.automation.start(m.plan);
      return;
    }
    if (type === 'stopLoop') {
      loop.stop('manual');
      return;
    }
    if (type === 'pauseLoop' || type === 'resumeLoop') {
      if (type === 'pauseLoop') loop.pause();
      else loop.resume();
      this.automation.report();
      return;
    }
    if (type === 'fork' && state.fork && !this.turns && !loop.running)
      return this.manager.open(this.cwd, { kind: 'fork', sessionId, ...inheritedFrom(state) });
    if (type === 'cli' && state.cliOnly.some((c) => c.id === m.id)) {
      const terminal = vscode.window.createTerminal({
        name: 'Antigravity',
        cwd: this.cwd,
        shellPath: executable(),
        shellArgs: ['--model', str(m.id)],
      });
      terminal.show();
      return;
    }
    if (type === 'attach' || type === 'remove' || type === 'paste') {
      if (type === 'attach') await this.pickFiles();
      else if (type === 'paste') this.add(m.name, m.url);
      else if (type === 'remove') this.box.remove(m.id);
      this.post({ type: 'attachments', items: this.box.snapshot() });
    } else if (type === 'mode' || type === 'model') {
      if (this.turns || loop.running) {
        this.activity();
        return;
      }
      await this.changeSetting(state, acp, type, m.id, m.fromList ? 'list' : 'conversation');
    } else if (type === 'send') {
      if (this.turns && this.compaction.running) {
        // 圧縮の応答と混ざらないよう、圧縮の後に送る（Issue #2720）
        if (this.box.snapshot().length)
          throw new Error('圧縮の途中です。画像を付けた指示は、終わってから送ってください。');
        // ループの途中の発言と同じく、利用者の指示を優先してループを止める
        loop.noteUserAction();
        this.enqueue({ ...m, type: 'queue', overrides: this.takeInstructions(m.text) });
        return;
      }
      this.automation.interrupt();
      const overrides = this.takeInstructions(m.text);
      await this.sendChosen(state, acp, { ...m, overrides }, 'manual');
    }
  }
  private async options() {
    const engineering = readChatLoopEngineeringConfig().enabled;
    const summary = readChatTurnSummaryConfig().enabled;
    const prosCons = readChatProsConsConfig().enabled;
    const { actions } = this.requestInstructionView();
    const toggle = (on: boolean) => (on ? 'を無効にする' : 'を有効にする');
    const selected = await vscode.window.showQuickPick(
      [
        {
          label: 'ループエンジニアリング' + toggle(engineering),
          run: () => setChatLoopEngineeringEnabled(!engineering),
        },
        { label: 'ターン要約' + toggle(summary), run: () => setChatTurnSummaryEnabled(!summary) },
        { label: 'メリデメ説明' + toggle(prosCons), run: () => setChatProsConsEnabled(!prosCons) },
        ...REQUEST_INSTRUCTION_KEYS.map((key) => {
          const { label, value } = actions[key];
          return {
            label,
            run: async () => {
              this.requestInstructions = setRequestInstruction(
                this.requestInstructions,
                key,
                value,
              );
              this.postSettings();
            },
          };
        }),
        {
          label: this.registration
            ? 'このタブの会話間連携を切断'
            : '会話間連携を有効にした新しい会話',
          run: async () => {
            if (this.registration) return this.disconnectMessaging();
            if (!this.manager.messaging || !readSessionMessagingEnabled())
              throw new Error(
                'agent.sessions.messagingを有効にしてウィンドウを再読み込みしてください。',
              );
            const answer = await vscode.window.showWarningMessage(
              '会話間連携を有効にした新しいタブを開きますか？',
              {
                modal: true,
                detail:
                  'このタブの名前と作業場所が同じウィンドウの他の会話に表示されます。AIは他のウィンドウを含む会話を一覧し、メッセージや質問を送信できます。連携は新しいタブだけで有効です。',
              },
              '新規タブで有効にする',
            );
            if (answer && this.live) this.manager.open(this.cwd, { kind: 'new', messaging: true });
          },
        },
        {
          label: '拡張機能の設定',
          run: () => vscode.commands.executeCommand('codex.controlPanel.focus'),
        },
        {
          label: 'Mission Controlを開く',
          run: () => vscode.commands.executeCommand('agent.missionControl.open'),
        },
        { label: 'Forge Hubを開く', run: () => vscode.commands.executeCommand('agent.forgeHub') },
        {
          label: 'ワークフローViewを開く',
          run: () => vscode.commands.executeCommand('agent.workflows.view'),
        },
      ],
      { title: 'その他の操作', placeHolder: '要約とメリデメ説明は3種類の会話で共通です' },
    );
    if (selected && this.live) {
      await selected.run();
      this.postSettings();
    }
  }

  private requestInstructionView(): RequestInstructionView {
    return describeRequestInstructions(this.requestInstructions, readRequestInstructionConfigs());
  }

  /** 入力欄の発言を受け付けたときに、依頼単位の指定を取って使い切る（Issue #2340）。 */
  private takeInstructions(text: string): RequestInstructionOverrides {
    // 指示を足さない入力では、指定を次の依頼まで残す
    if (!isOrdinaryRequest(text)) return {};
    const taken = this.requestInstructions;
    this.requestInstructions = {};
    this.postInstructionHint();
    return taken;
  }

  /** 送れずに本文を入力欄へ戻すとき、使った指定も戻す。 */
  private giveBackInstructions(taken: RequestInstructionOverrides | undefined): void {
    if (taken === undefined) return;
    this.requestInstructions = restoreRequestInstructions(this.requestInstructions, taken);
    this.postInstructionHint();
  }

  private postInstructionHint(): void {
    if (!this.state) return;
    this.state.instructionHint = this.requestInstructionView().hint;
    if (this.live) this.post({ type: 'instructionHint', text: this.state.instructionHint });
  }

  postSettings() {
    if (!this.state) return;
    this.state.sendOn = readChatSendOnConfig();
    this.state.markdown = readChatRenderMarkdownConfig();
    this.state.instructionHint = this.requestInstructionView().hint;
    if (this.live) this.post({ type: 'state', state: this.state });
  }

  private async pickFiles() {
    const files = await pickAttachmentFiles(this.cwd);
    if (!files) return;
    if (files.paths.length)
      this.insert(files.paths.map((p) => '@' + JSON.stringify(p)).join(' ') + ' ');
    for (const item of files.attachments) this.add(item.name, item.dataUrl);
    for (const text of files.skipped) this.post({ type: 'error', text });
  }

  /**
   * 「新しい会話」と「ここから分岐」で、この会話から新しい会話を開く（Issue #2676）。ローカルの
   * 会話なら、同じ推論先とモデルを照合し直してローカルの会話として開く。照合できなければ、外部の
   * モデルで開かずに理由を例外で返す。
   */
  private async openNext(
    next: {
      settings?: Pick<State, 'model' | 'mode'>;
      branchedFrom?: string;
      roots?: readonly PinnedRoot[];
    } & Partial<Preferences>,
    draft = '',
  ): Promise<void> {
    if (!this.isLocal) {
      this.manager.open(this.cwd, { kind: 'new', ...next }, draft);
      return;
    }
    if (this.openingLocal)
      throw new Error('ローカルの推論先を確かめています。終わってから押し直してください。');
    const sessions = this.manager.local;
    const choice = this.localChoice();
    if (!sessions || !choice)
      throw new Error(
        'ローカルの会話ですが、推論先を確かめられないため、新しい会話を開きません。起動画面から推論先を選んでください。',
      );
    this.openingLocal = true;
    try {
      const prepared = await sessions.prepareNew(choice, this.abort.signal);
      // 照合の間にタブを閉じたら、新しい会話も開かない
      if (this.abort.signal.aborted) return;
      if (!prepared.ok) throw new Error(prepared.message);
      const local = prepared.local;
      if (!local) throw new Error('ローカルの推論先を照合できないため、新しい会話を開きません。');
      // モデルは照合した1つに固定される。分岐元の`state.model`をCLIへ渡さない
      const settings = next.settings && { model: local.launch.modelId, mode: next.settings.mode };
      this.manager.open(
        this.cwd,
        { kind: 'new', ...next, ...(settings ? { settings } : {}), local },
        draft,
      );
    } finally {
      this.openingLocal = false;
    }
  }

  /** この会話の推論先とモデル。接続前や再開の照合に失敗したタブでは、記録から取る。 */
  private localChoice(): LocalInferenceChoice | undefined {
    const plan = this.localPlan ?? (this.source.kind === 'new' ? this.source.local : undefined);
    if (plan) return { endpointId: plan.launch.endpoint.id, modelId: plan.launch.modelId };
    const stored = this.sessionId ? this.manager.local?.selectionOf(this.sessionId) : undefined;
    return stored && { endpointId: stored.endpointId, modelId: stored.modelId };
  }

  /** 開始時の指定を適用し、適用できた設定の経路を記録する。途中で失敗しても届いた分は記録する。 */
  private async applyRequested(
    acp: Acp,
    state: State,
    origin: 'launch' | 'sidebar' | 'branch' | 'handoff' | 'reopened',
    requested: Pick<State, 'model' | 'mode'>,
    target: Pick<State, 'model' | 'mode'>,
  ): Promise<void> {
    try {
      await restoreHandoffSettings(acp, state, target);
    } finally {
      this.noteSettings(state, recordReached(this.settingTrail, origin, requested, target, state));
    }
  }

  /**
   * 残した設定を、読み込んだ会話へ適用する（Issue #2882）。会話に示す注記を返す。実行モードの
   * 選び直しが取り消されたら`undefined`。
   */
  private async restoreSaved(state: State, acp: Acp): Promise<string[] | undefined> {
    const store = this.manager.sessionSettings;
    const saved = store?.get(state.sessionId);
    if (!saved) return store?.isUnreadableFor(state.sessionId) ? [UNREADABLE_SETTINGS_NOTE] : [];
    // ローカルの会話のモデルは、照合した1つに固定する
    const wanted = this.localPlan ? { ...saved, model: '' } : saved;
    const restored = await restoreSavedSettings(acp, state, wanted);
    let trail = this.settingTrail;
    for (const key of ['model', 'mode'] as const)
      if (restored[key])
        trail = recordSetting(trail, key, {
          origin: 'saved',
          value: wanted[key],
          ...(restored[key] === 'applied' ? {} : { ignored: 'この会話では使えない' }),
        });
    this.noteSettings(state, trail);
    if (restored.mode !== 'unavailable') return restored.notes;
    this.post({
      type: 'status',
      text: '前回の実行モードを使えません。選び直すまで送信できません。',
    });
    // 選んだモードもCLIが断ったら、もう一度選ばせる
    let failed = wanted.mode;
    for (;;) {
      const mode = await pickMode(this.panel.title, failed, state.modes, this.abort.signal);
      if (!mode) return undefined;
      check(this.cwd);
      const picked = await restoreSavedSettings(acp, state, { model: '', mode });
      if (picked.mode === 'applied') {
        this.noteSettings(
          state,
          recordSetting(this.settingTrail, 'mode', { origin: 'repick', value: mode }),
        );
        this.saveSettings({ mode });
        return restored.notes;
      }
      failed = mode;
    }
  }

  /**
   * 使っているモデルと実行モードを、開き直すときのために残す（Issue #2882）。文書レビューと、担当の
   * 交代を受領するまでの値は一時的に固定したものなので残さない。
   */
  private saveSettings({ model, mode }: Partial<AgySessionSettings>): void {
    if (!this.sessionId || this.reviewSource || this.takeoverPhase) return;
    this.manager.sessionSettings
      ?.save(this.sessionId, { model: this.localPlan ? '' : (model ?? ''), mode: mode ?? '' })
      .catch((e: unknown) => {
        const text = describeSaveFailure(e);
        this.manager.log.warn(text);
        this.post({ type: 'error', text });
      });
  }

  /** 設定の経路を差し替え、画面へ送る状態の採用経路を作り直す。送るのは呼び出し側。 */
  private noteSettings(state: State, trail: AgySettingTrail): void {
    this.settingTrail = trail;
    state.origins = settingOrigins(trail);
  }

  private async changeSetting(
    state: State,
    acp: Acp,
    type: 'mode' | 'model',
    value: string,
    origin: 'conversation' | 'list' | 'autoModel',
  ) {
    const sessionId = this.sessionId;
    // ローカルの会話のモデルは、照合した1つに固定する（CLIへ別のモデル名を渡さない）
    if (
      (type === 'model' && this.localPlan) ||
      !(type === 'model' ? state.models : state.modes).some((o) => o.id === value)
    ) {
      this.activity();
      return;
    }
    // 手で選んだモデルを次の依頼でも保つため、自動選択を解除する（Issue #2426）
    if (type === 'model' && origin !== 'autoModel')
      void this.autoModel()?.runner.changedByHand(value);
    this.automation.invalidateHandoff();
    this.locked = true;
    this.activity();
    try {
      if (type === 'model') await acp.request('session/set_model', { sessionId, modelId: value });
      else {
        this.modeInFlight = value;
        await acp.request('session/set_mode', { sessionId, modeId: value });
      }
      state[type] = value;
      this.noteSettings(state, recordSetting(this.settingTrail, type, { origin, value }));
      this.saveSettings({ [type]: value });
    } catch (e) {
      // 自動選択の切り替えをCLIが断ったときは、接続が続いていれば元のモデルのままと分かる。
      // 今のモデルを空にせず、送信の照合が空の値で外れないようにする（Issue #2426）
      if (origin === 'autoModel' && this.acp === acp && this.live) throw e;
      state[type] = '';
      this.noteSettings(
        state,
        recordSetting(this.settingTrail, type, { origin: 'failed', value: '' }),
      );
      throw e;
    } finally {
      this.modeInFlight = undefined;
      this.locked = false;
      this.post({ type: 'state', state });
      this.activity();
    }
  }

  private postQueue() {
    this.post({ type: 'queue', items: this.queue.map(({ id, text }) => ({ id, text })) });
    this.manager.onSessionsChanged?.();
  }

  private continueQueue(state: State, acp: Acp, success: boolean) {
    if (!this.queue.length) return;
    if (!success || !this.automation.canSendQueued) {
      // 後から出した文が残る。レビュー指摘があれば、その案内を優先する
      this.post({ type: 'status', text: '待機中の指示を送らず入力欄に戻しました。' });
      this.returnQueued(this.queue.splice(0));
      return;
    }
    const item = this.queue.shift();
    if (!item) return;
    this.deliveries = [...this.deliveries, item];
    this.postQueue();
    void this.send(state, acp, { ...item, type: 'send' }, 'queued', undefined, [], item)
      .then((result) => this.settleDelivery(item, result !== undefined))
      .catch((error: unknown) => {
        this.settleDelivery(item, false);
        this.post({ type: 'insert', text: item.text });
        this.continueQueue(state, acp, false);
        this.post({ type: 'error', text: reason(error) });
      });
  }

  private async handoff(state: State, handoff: Handoff, manual = false, reportRequest?: string) {
    // 引き継ぎ先はクラウドのモデルで始まる新しいタブなので、ローカルの会話の内容を渡さない
    if (this.isLocal) {
      this.post({
        type: 'status',
        text: 'ローカルの会話では、内容を外部へ送らないよう、新しいタブへの引き継ぎを使えません。',
      });
      return false;
    }
    const { model, mode, autoApprove, autoHandoff } = state;
    const current = () =>
      this.live &&
      (manual || state.autoHandoff) &&
      state.autoApprove === autoApprove &&
      !this.turns &&
      handoff.isCurrent() &&
      state.model === model &&
      state.mode === mode &&
      !this.locked &&
      !this.automation.loop.running &&
      !!trusted(this.cwd);
    if (handoff.confirm || !autoApprove) {
      const choice = await vscode.window.showInformationMessage(
        '同じモデルとモードの新しいAntigravityタブへ引き継ぎますか？',
        { modal: true, detail: handoff.text },
        '引き継ぐ',
      );
      if (choice !== '引き継ぐ') return false;
    }
    if (!current()) return false;
    const refusal = this.manager.rootsRefusal(this.sessionId, this.roots);
    if (refusal !== undefined) {
      this.post({ type: 'status', text: refusal });
      return false;
    }
    this.manager.open(this.cwd, {
      kind: 'new',
      autoHandoff,
      autoApprove,
      ...(this.roots.length ? { roots: this.roots } : {}),
      continuation: {
        model,
        mode,
        text: handoff.text,
        reportRequest,
        claim: (id) => {
          if (!current() || (!manual && this.handedOff)) return false;
          linkReportSession('antigravity', this.sessionId, 'antigravity', id);
          if (!manual) this.handedOff = true;
          return true;
        },
      },
    });
    this.post({
      type: 'status',
      text: '引き継ぎ先を開きました。送信結果は新しいタブで確認してください。',
    });
    return true;
  }

  /** 送れるかを確かめる。送れないときは、呼び出し元が戻す本文に合わせて依頼単位の指定も戻す。 */
  private checkSend(state: State, m: Extract<Action, { type: 'send' }>): void {
    try {
      this.assertSendable(state, m);
    } catch (e) {
      this.giveBackInstructions(m.overrides);
      throw e;
    }
  }

  /** 送れない状態なら、理由の文で例外にする。 */
  private assertSendable(state: State, m: Extract<Action, { type: 'send' }>): void {
    check(this.cwd);
    const refusal = this.takeoverRefusal() ?? this.manager.rootsRefusal(this.sessionId, this.roots);
    if (refusal !== undefined) throw new Error(refusal);
    if (m.model !== state.model || m.mode !== state.mode || !hasUsableSettings(state))
      throw new Error('モデルとモードを選択し直してください。');
    // レビューの後に利用者が続ける質問も、許可が足されていれば送らない
    const grant = this.reviewSource ? findPermissionGrant(homedir()) : undefined;
    if (grant !== undefined) throw new Error(grant);
  }

  /**
   * `list`は一覧からの送信（Issue #2654）で、`manual`と違いタブの入力欄の画像を使わず、
   * 一覧から届いた`listImages`を送る（Issue #2717）。`compact`は、しきい値で頼む圧縮（Issue #2720）。
   */
  private async send(
    state: State,
    acp: Acp,
    m: Extract<Action, { type: 'send' }>,
    source: 'manual' | 'list' | 'queued' | 'automatic' | 'compact' = 'manual',
    handoffRequest?: string,
    listImages: readonly Attachment[] = [],
    delivery?: PendingDelivery,
  ): Promise<Fields | undefined> {
    this.checkSend(state, m);
    if (!this.turns) this.requested = delivery;
    const images = source === 'manual' ? this.box.take() : listImages;
    this.transcript.sent(m.text);
    this.restoreTrack.sent(m.text, this.turns > 0);
    this.turnLog.sent(m.text, images.length);
    const sessionId = this.sessionId;
    // コマンドの引数や、ループ・引き継ぎで組み立てた本文は変更しない。
    const ordinary = source !== 'automatic' && isOrdinaryRequest(m.text);
    const text = ordinary
      ? appendRequestInstructions(m.text, m.overrides ?? {}, readRequestInstructionConfigs())
      : m.text;
    const previousImages = this.content.imageCount;
    const prompt: Fields[] = [
      { type: 'text', text },
      ...images.map((i) => ({ type: 'image', data: i.data, mimeType: i.mediaType })),
    ];
    if (!this.turns) {
      this.generation++;
      this.hasTurnOutput = false;
      if (!this.answered) this.firstPrompt = m.text;
      this.reportTurn = captureHtmlReportTurn();
      if (source === 'compact') this.automation.beginCompaction();
      else this.automation.begin(text, source === 'automatic');
    }
    const reportTurn = this.reportTurn;
    const request = ordinary ? m.text : handoffRequest;
    const reportRequest =
      request === undefined || request.trimStart().startsWith('[HTML報告の仕上げ]')
        ? undefined
        : reportTurn?.includeRequest()
          ? request
          : '';
    let completed = false;
    let hasFailed = false;
    let usageReported = false;
    const reportUsage = (usage?: unknown): void => {
      if (usageReported) return;
      usageReported = true;
      this.reportTurnUsage(sessionId, usage);
    };
    this.turns++;
    this.observeCheckpoints();
    this.runSpans.begin();
    this.activity();
    this.post({ type: 'sent', text, images: images.length });
    if (source === 'manual') this.post({ type: 'attachments', items: [] });
    void this.checkStorage();
    try {
      const result = await acp.request('session/prompt', { sessionId, prompt });
      reportUsage(result.usage);
      this.autoModel()?.noteTurnEnd(result.usage);
      completed = result.stopReason === 'end_turn';
      if (source === 'compact') this.noteCompaction(this.compaction.settle(result));
      if (!completed) this.automation.interrupt();
      const usage = record(result.usage);
      if (typeof usage.totalTokens === 'number')
        this.post({ type: 'usage', text: usage.totalTokens + ' tokens' });
      if (
        result.stopReason === 'end_turn' &&
        text.includes('generate_image') &&
        previousImages === this.content.imageCount
      ) {
        this.post({
          type: 'status',
          text: '画像データは届いていません。保存先が表示されたら「生成画像を開く」でファイルを選んでください。',
        });
      }
      if (result.stopReason !== 'end_turn')
        this.post({ type: 'status', text: '終了理由 ' + str(result.stopReason) });
      return result;
    } catch (e) {
      if (this.abort.signal.aborted) return undefined;
      hasFailed = true;
      reportUsage();
      this.autoModel()?.noteTurnEnd(undefined);
      if (this.turns > 1) this.automation.interrupt();
      const lost = this.returnImages(images);
      if (source === 'automatic' || source === 'compact') throw e;
      // finallyで後続の待機指示を戻す前に、送信できなかった本文を戻す。
      // 届いた後のレビュー指摘は送信済みとして記録してあるので、戻すと二重の送信を招く
      const isDeliveredReview = delivery?.isReview === true && !this.deliveries.includes(delivery);
      if (!isDeliveredReview) this.post({ type: 'insert', text: m.text });
      this.giveBackInstructions(m.overrides);
      const notice = isDeliveredReview ? REVIEW_DELIVERED_NOTICE : '';
      this.post({ type: 'error', text: [reason(e), lost, notice].filter(Boolean).join('\n') });
    } finally {
      this.turns--;
      // 応答の途中で空きが無くなることも、空くこともある
      void this.checkStorage();
      if (completed) this.answered = true;
      this.noteForHistory();
      this.observeCheckpoints();
      this.runSpans.end(hasFailed ? 'error' : completed ? 'ok' : 'incomplete');
      if (!this.turns) {
        this.turnEnds++;
        this.lastTurnFailed = hasFailed || !completed;
        this.mcp.endTurn();
        this.turnLog.settle();
        this.advisor?.endTurn();
        const success =
          completed &&
          this.live &&
          !this.stopping &&
          !this.pendingPermissions &&
          !this.questions.size;
        this.questions.endTurn();
        // レビューの終わりは、文書レビューの側が7観点まとめて知らせる
        // 圧縮は利用者が待つ応答ではないので、未読として知らせない
        if (success && this.hasTurnOutput && !this.review?.busy && source !== 'compact')
          this.notifyUnread?.({ kind: 'end', id: String(this.generation) });
        this.stopping = false;
        this.post({ type: 'end' });
        // finishは履歴へ応答を移してから継続の要否を決める。
        const response = this.automation.reportAnswer;
        // ローカルの会話は引き継ぎを必ず断るので、自動の引き継ぎを動かさない（Issue #2677）
        let isCompactionChecked = source === 'compact';
        const compactFirst = (handoffStarted = false) => {
          isCompactionChecked = true;
          return this.compactAtThreshold(state, acp, { success, handoffStarted });
        };
        const next = this.automation.finish(
          success,
          state.autoHandoff && !this.handedOff && !this.queue.length && !this.isLocal,
          compactFirst,
        );
        const record = () => {
          if (
            success &&
            response &&
            !this.queue.length &&
            this.automation.canSendQueued &&
            !this.automation.loop.running &&
            !this.automation.hasUnfinishedPlan &&
            reportTurn?.enabled() &&
            reportRequest !== undefined
          ) {
            // ACPには復元可能なターン番号がない。実送信の完了時だけIDを発行し、
            // 履歴再生や画面更新では報告しない。
            reportChat({
              provider: 'antigravity',
              sessionId,
              turnId: randomUUID(),
              request: reportTurn.includeRequest() ? reportRequest : '',
              response,
            });
          }
        };
        if (!next) record();
        const interrupt = this.takeInterrupt(acp);
        if (interrupt) this.sendInterrupt(state, acp, interrupt);
        else this.continueQueue(state, acp, success);
        // 圧縮のターンの使用量は圧縮前のままなので、次の応答が終わってから見る
        if (!isCompactionChecked) compactFirst(next !== undefined);
        if (next)
          void this.handoff(
            state,
            next,
            false,
            reportTurn?.enabled() && reportRequest !== undefined ? '' : undefined,
          )
            .then((started) => {
              if (!started && this.live && !this.turns && next.isCurrent()) record();
            })
            .catch((e) => this.post({ type: 'error', text: reason(e) }));
      }
      this.activity();
    }
  }
  /**
   * 会話の保存先の空きを測り、ほとんど無ければ画面に警告を出す（Issue #2850）。次に測って空いていれば消す。
   * 送信は止めない。
   */
  private async checkStorage(): Promise<void> {
    const check = ++this.storageChecks;
    const text = (await lowStorageWarning(this.agyHome)) ?? '';
    if (check !== this.storageChecks || text === this.storageWarning) return;
    this.storageWarning = text;
    if (text !== '') this.manager.log.warn(text);
    this.post({ type: 'storage', text });
  }
  private add(name: string, url: string) {
    if (!this.state?.image) {
      this.post({ type: 'error', text: 'このCLIは画像入力に対応していません。' });
      return;
    }
    const result = this.box.add(name, url);
    if ('reason' in result) this.post({ type: 'error', text: result.reason });
  }
}
